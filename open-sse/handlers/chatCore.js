import { withProxyContext } from "../utils/proxyContext.js";
import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { applyProviderThinking, applyThinking, extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache, addDefaultThinking } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, OPENAI_CHAT_TOOL_LIMIT, TOKEN_SAVER_HEADER } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail, recordModelOutcome } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { reconcileToolHistory, formatToolRepairs, findToolHistoryAnomalies } from "../translator/concerns/toolCall.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { injectCustomPrompt } from "../rtk/customPrompt.js";
import { applyReaAllow } from "../translator/concerns/systemPrompt.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { resolveGeminiServiceTier } from "../utils/geminiModels.js";
import { isUpstreamTimeoutError, throwIfAborted } from "../utils/abort.js";
import { validateComboUpstreamResponse } from "../utils/comboUpstream.js";
import { captureProviderQuota } from "../services/usage/rateLimits.js";
import { captureReasoning, prepareReasoningInput } from "../services/codexThinkingStore.js";
import {
  captureSignedTurns, cleanChatMessage, completeImportedToolHistory, isolateThinkingBlocks, prepareSignedTurns, reasoningScope,
} from "../services/thoughtSignatureStore.js";
import { captureClaudeThinking, prepareClaudeTurns } from "../services/claudeThinkingStore.js";

export function stripContinuityFields(body) {
  if (Array.isArray(body?.messages)) body.messages = body.messages.map(cleanChatMessage);
  return body;
}

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
export async function handleChatCore({ body, modelInfo, credentials, accountChanged = false, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, clientRawRequest, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled, customPrompt, customPromptPairs, reaAllowEnabled, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, signal, requestPolicy, providerOverrides, modelReasoningCaps }) {
  if (signal?.aborted) return createErrorResult(499, "Request aborted");
  const { provider, model } = modelInfo;
  const requestStartTime = Date.now();
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat, body);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  // When the client's wire format is NOT among the model's supportedFormats, fall
  // back to the transport for the model's declared targetFormat so the URL always
  // matches the translated body. Without this, a Responses-only model (e.g. Muse
  // Spark: supportedFormats ["openai-responses"]) requested by an OpenAI client is
  // translated to the Responses body (`input`) yet POSTed to the default Chat
  // Completions URL, and upstream rejects it: "unknown parameter `input`".
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  // OpenAI caps Chat Completions at 128 tools; /responses accepts more. A client
  // with a larger catalogue (ZCode sends 179) would otherwise get a deterministic
  // 400 before the model runs. The Responses transport carries the same tools.
  const exceedsChatToolLimit = provider === "openai"
    && Array.isArray(body.tools) && body.tools.length > OPENAI_CHAT_TOOL_LIMIT
    && sourceFormat === FORMATS.OPENAI;
  const effectiveSourceTransport = exceedsChatToolLimit
    ? resolveTransport(provider, FORMATS.OPENAI_RESPONSES)
    : runtimeTransport;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? effectiveSourceTransport
    : modelTargetTransport;
  // A source-format-matched endpoint keeps the request lossless. Prefer it
  // over a model-level targetFormat, which is only the fallback for clients
  // whose wire format has no supported transport (for example MiniMax-M3:
  // OpenAI clients should stay on /chat/completions; other clients can fall
  // back to its declared Claude target).
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);
  const geminiTier = provider === "gemini" ? resolveGeminiServiceTier(model, body) : null;
  if (geminiTier?.error) return createErrorResult(HTTP_STATUS.BAD_REQUEST, geminiTier.error);

  body = applyProviderThinking(body, providerThinking?.mode);

  const upstreamModel = getModelUpstreamId(alias, model, body);

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // Cursor's translator rewrites tool_result into user text, so RTK must run on
  // the source body before translation. Every other pair translates the tool
  // shapes 1:1 — keep the post-translate pass there so those providers are
  // untouched (and a retry never re-compresses an already-compressed body).
  const preTranslateRtk = provider === "cursor"
    ? compressMessages(body, tokenSaverEnabled && rtkEnabled)
    : null;
  const preTranslateRtkLine = formatRtkLog(preTranslateRtk);
  if (preTranslateRtkLine) console.log(preTranslateRtkLine);

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;
  // OpenAI contract: absent `stream` means NON-streaming. Defaulting missing
  // `stream` to true made clients that omit the field (pi, plain curl) receive
  // SSE while waiting for JSON — appearing as an empty/stalled answer.
  let stream = providerRequiresStreaming ? true : (body.stream === true);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) credentials.rawHeaders = clientRawRequest?.headers || {};

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: undefined });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  const reasoning = reasoningScope({ provider, model: stripThinkingSuffix(upstreamModel), connectionId, credentials,
    headers: clientRawRequest?.headers, body, apiKey, sourceFormat, targetFormat, accountChanged });
  const claudeBinding = reasoning.policy.adapter === "claude" && reasoning.capture ? reasoning : null;
  body = isolateThinkingBlocks(body, reasoning);
  let translatedBody;
  let toolNameMap;
  let customToolNames;
  let toolNamespaces;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (provider === "codex") {
      const suffixThinking = {};
      applyThinking(sourceFormat, upstreamModel, suffixThinking, provider, undefined, modelReasoningCaps);
      if (suffixThinking.reasoning_effort) {
        const reasoning = translatedBody.reasoning;
        translatedBody.reasoning = {
          ...(reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) ? reasoning : {}),
          effort: suffixThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    }
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model, provider, claudeBinding);
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool, modelReasoningCaps, claudeBinding);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      throw error;
    }
    if (!translatedBody) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    toolNamespaces = translatedBody._toolNamespaces;
    delete translatedBody._toolNamespaces;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
  }
  if (Array.isArray(body.input) || sourceFormat === FORMATS.OPENAI_RESPONSES) stripContinuityFields(translatedBody);

  if (geminiTier) {
    if (geminiTier.serviceTier) translatedBody.serviceTier = geminiTier.serviceTier;
    delete translatedBody.service_tier;
  }

  // Tool normalization: MCP-equivalent built-in dedup (Claude clients) + same-name
  // dedup for DeepSeek models (upstream rejects duplicate tool names on all endpoints).
  if (Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model, messages: translatedBody.messages });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude tool schema requires `type` to be explicitly set; strict gateways (e.g., MiniMax)
  // reject legacy payloads that omit it with HTTP 400. Default to "custom" when missing.
  // Provider-scoped via quirks (shouldDefaultClaudeToolType): only gateways that declare
  // requireClaudeToolType get the explicit type. Applying it unconditionally breaks
  // Claude-format endpoints that only accept the legacy typeless tool shape — DeepSeek's
  // Anthropic-compatible endpoint 400s with "unknown variant `custom`" (#3905).
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  // RTK: compress tool_result content. Skipped when already done pre-translate.
  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  if (rtkStats?.hits?.length) xf.push(`RTK:${rtkStats.hits.length}`);

  // REA allow: strip built-in security-policy paragraphs, then inject REA guidance for every client.
  if (reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    xf.push("REAALLOW");
  }

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Keep examples out of the original request, session detection and compression.
  if (customPromptEnabled) {
    const pairs = body.previous_response_id || body.conversation ? null : customPromptPairs;
    const originalInput = translatedBody.input;
    if (injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)) {
      xf.push(`CUSTOMPROMPT:${customPrompt?.trim().length || 0}c${pairs?.length ? `+${pairs.length}pairs` : ""}`);
      // Codex derives its cache key from the first assistant turn unless given the original session.
      if (provider === "codex" && pairs?.length && originalInput !== translatedBody.input &&
          !translatedBody.prompt_cache_key && sessionSeed && sessionSeed !== connectionId) {
        translatedBody.prompt_cache_key = sessionSeed;
      }
    }
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  // Tool-history reconciliation, last step before dispatch: every token saver above
  // can reshape `messages`, and a strict OpenAI-compatible upstream validates the
  // final shape. A client that lost a turn mid-call (interrupted agent, preemption,
  // compaction inside a pair) replays a broken history until someone repairs it.
  if (!passthrough && finalFormat === FORMATS.OPENAI && Array.isArray(translatedBody.messages)) {
    const { messages: reconciled, repairs } = reconcileToolHistory(translatedBody.messages);
    if (repairs.changed) {
      translatedBody.messages = reconciled;
      const fixLine = formatToolRepairs(repairs);
      if (fixLine) xf.push(fixLine);
    }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  // Restore after prompt and tool transforms so changed history cannot match an old turn.
  if (!reasoning.codex && reasoning.policy.adapter === "responses" && Array.isArray(translatedBody.input)) {
    translatedBody = { ...translatedBody, input: prepareReasoningInput(translatedBody.input, reasoning, translatedBody) };
  } else if (claudeBinding) {
    prepareClaudeTurns(translatedBody, claudeBinding);
  } else if (!isImageGenModel) {
    prepareSignedTurns(translatedBody, reasoning);
    completeImportedToolHistory(translatedBody, reasoning);
  }
  if (targetFormat === FORMATS.CLAUDE) addDefaultThinking(translatedBody, provider, reasoning.policy);

  if (signal?.aborted) return createErrorResult(499, "Request aborted");
  const executor = getExecutor(provider);
  const pending = trackPendingRequest(model, provider, connectionId, true);
  let pendingSettled = false;
  let terminalFailed = false;
  let outcomeRecorded = false;
  // Health accounting is best-effort telemetry: neither a storage hiccup nor a
  // partial test double may fail a request that was actually served.
  const recordOutcome = (outcome) => {
    if (outcomeRecorded) return;
    outcomeRecorded = true;
    try { recordModelOutcome(outcome); } catch { /* telemetry only */ }
  };

  // Upstream: trackPendingRequest returns a handle; close it exactly once.
  // Older test doubles return undefined — keep the legacy positional call for them.
  const trackDone = (error = false) => {
    if (error) terminalFailed = true;
    if (pendingSettled) return;
    pendingSettled = true;
    if (typeof pending?.finish === "function") pending.finish(error);
    else trackPendingRequest(model, provider, connectionId, false, error);
  };

  // Success is recorded only when the response actually reached its normal end;
  // never from onFinish/disconnect, or a buffered handler's .finally on error.
  const recordSuccessOutcome = () => {
    if (terminalFailed || outcomeRecorded || signal?.aborted) return;
    recordOutcome({ provider, model, status: 200, latencyMs: Date.now() - requestStartTime });
  };
  const trackTerminal = () => {
    trackDone();
    recordSuccessOutcome();
  };
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    parentSignal: signal,
    onDisconnect: (reason) => {
      trackDone();
      if (onDisconnect) onDisconnect(reason);
    },
    onFinish: (failed) => trackDone(Boolean(failed)),
    onActivity: pending?.touch,
    onError: () => trackDone(true),
    onComplete: trackTerminal,
    log, provider, model, reqTag
  });

  let streamHandedOff = false;
  try {
    const proxyOptions = credentials?.providerSpecificData?.proxyConfig || {
      connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
      connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
      connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
      vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
      proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
      strictProxy: credentials?.providerSpecificData?.strictProxy === true,
    };

    if (proxyOptions.vercelRelayUrl) {
      const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
      const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
      log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
    } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
      let maskedProxyUrl = proxyOptions.connectionProxyUrl;
      try {
        const parsed = new URL(proxyOptions.connectionProxyUrl);
        const host = parsed.hostname || "";
        const port = parsed.port ? `:${parsed.port}` : "";
        const protocol = parsed.protocol || "http:";
        maskedProxyUrl = `${protocol}//${host}${port}`;
      } catch {
        // Keep raw if URL parsing fails
      }

      const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
      const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
      log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
    }

    if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
      const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
      log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
    }

    // Execute request
    let providerResponse, providerUrl, providerHeaders, finalBody;
    // Most executors return their registry format. Cursor AgentService is an
    // exception: it is decoded by the executor into OpenAI-compatible output.
    let providerResponseFormat = targetFormat;
    try {
      const result = await withProxyContext(proxyOptions, () => executor.execute({
        model,
        body: translatedBody,
        stream,
        clientRequestedStreaming,
        credentials,
        providerSessionId: sessionSeed,
        clientTool,
        ...(reasoning.codex && { reasoningScope: reasoning }),
        ...(claudeBinding && { claudeBinding }),
        signal: streamController.signal,
        requestPolicy,
        log,
        proxyOptions,
        providerOverrides,
      }));
      providerResponse = result.response;
      providerUrl = result.url;
      providerHeaders = result.headers;
      finalBody = result.transformedBody;
      providerResponseFormat = result.responseFormat || targetFormat;
      const renamedToolNames = takeRenamedToolNames(translatedBody);
      if (renamedToolNames?.size) {
        toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
      }
      if (requestPolicy?.strictCompletion && providerResponse.ok) {
        providerResponse = validateComboUpstreamResponse(providerResponse, {
          format: providerResponseFormat,
          // Транслятор удерживает маркер завершения за usage-трейлером: кадр
          // ошибки после finish должен дойти до него, а не уронить готовый ответ.
          holdFinish: sourceFormat === FORMATS.CLAUDE && providerResponseFormat === FORMATS.OPENAI,
        });
      }
      reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
      throwIfAborted(signal);
    } catch (error) {
      const cancelled = signal?.aborted || error?.name === "AbortError";
      // A deadline is a property of this request, not of the provider: report it as 504 so a
      // Combo member stays in rotation (isComboHealthFailure keeps 504 out of the freeze set).
      const errorStatus = isUpstreamTimeoutError(error) ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY;
      const timedOut = isUpstreamTimeoutError(error);
      trackDone(!cancelled);
      appendRequestLog({ model, provider, connectionId, status: `FAILED ${cancelled ? 499 : errorStatus}` }).catch(() => { });
      recordOutcome({
        provider, model,
        status: cancelled ? 499 : errorStatus,
        latencyMs: Date.now() - requestStartTime,
        error: error?.message || String(error),
        timeout: timedOut,
        cancelled,
      });
      saveRequestDetail(buildRequestDetail({
        provider, model, connectionId,
        latency: { ttft: 0, total: Date.now() - requestStartTime },
        tokens: { prompt_tokens: 0, completion_tokens: 0 },
        request: extractRequestConfig(body, stream),
        providerRequest: translatedBody || null,
        response: { error: error?.message || String(error), status: cancelled ? 499 : errorStatus, thinking: null },
        pxpipe: pxpipeSummary,
        status: "error"
      })).catch(() => { });

      if (cancelled) {
        return createErrorResult(499, "Request aborted");
      }
      const errMsg = formatProviderError(error, provider, model, errorStatus);
      if (log?.errorLine) {
        log.errorLine(reqTag, "✗", `ERROR ${errorStatus} · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
      }
      return createErrorResult(errorStatus, errMsg);
    }

    // Handle 401/403 - try token refresh (skip for noAuth providers)
    if (!executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
      try {
        // Mutate credentials after each successful refresh: rotating refresh_token
        // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
        // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
        // invalid_grant → auth_failed retryable=false.
        const newCredentials = await refreshWithRetry(async () => {
          throwIfAborted(signal);
          const result = await withProxyContext(proxyOptions, () => executor.refreshCredentials(credentials, log, proxyOptions));
          if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
            if (result.accessToken) credentials.accessToken = result.accessToken;
            credentials.refreshToken = result.refreshToken;
          }
          return result;
        }, 3, log);
        if (newCredentials?.accessToken || newCredentials?.copilotToken) {
          if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
          Object.assign(credentials, newCredentials);
          if (onCredentialsRefreshed) {
            try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
          }
          // A refresh already in flight may rotate a single-use token. Apply
          // and persist that result even if the caller left, then stop inference.
          throwIfAborted(signal);
          try {
            const retryResult = await withProxyContext(proxyOptions, () => executor.execute({
              model,
              body: translatedBody,
              stream,
              clientRequestedStreaming,
              credentials,
              providerSessionId: sessionSeed,
              clientTool,
              ...(reasoning.codex && { reasoningScope: reasoning }),
              ...(claudeBinding && { claudeBinding }),
              signal: streamController.signal,
              requestPolicy,
              log,
              proxyOptions,
              providerOverrides,
            }));
            providerResponse = retryResult.response;
            providerUrl = retryResult.url;
            finalBody = retryResult.transformedBody;
            providerResponseFormat = retryResult.responseFormat || targetFormat;
            if (requestPolicy?.strictCompletion && providerResponse.ok) {
              providerResponse = validateComboUpstreamResponse(providerResponse, {
                format: providerResponseFormat,
                // Транслятор удерживает маркер завершения за usage-трейлером: кадр
                // ошибки после finish должен дойти до него, а не уронить готовый ответ.
                holdFinish: sourceFormat === FORMATS.CLAUDE && providerResponseFormat === FORMATS.OPENAI,
              });
            }
          } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
        } else {
          log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
        }
      } catch (e) {
        throwIfAborted(signal);
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
      }
    }
    throwIfAborted(signal);

    await captureProviderQuota(provider, connectionId, model, providerResponse.headers).catch(() => {});

    // Provider returned error
    if (!providerResponse.ok) {
      const { statusCode, message, resetsAtMs, errorDetails } = await parseUpstreamError(providerResponse, executor)
        .finally(() => trackDone(true));
      throwIfAborted(signal);
      trackDone(true);
      appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
      recordOutcome({
        timeout: statusCode === HTTP_STATUS.GATEWAY_TIMEOUT,
        provider, model, status: statusCode,
        latencyMs: Date.now() - requestStartTime,
        error: message,
      });

      // Shape of the tool history we actually sent — the only evidence a
      // request-shape 4xx leaves behind, since the upstream body names the field
      // but not the message that broke it. Flags and indexes only: no content, no
      // tool names, no ids, so the line is safe to keep in production logs.
      const sentMessages = (finalBody || translatedBody)?.messages;
      if (Array.isArray(sentMessages)) {
        const shapeFlags = findToolHistoryAnomalies(sentMessages);
        if (shapeFlags.length > 0) {
          log?.line?.(reqTag, "⚠", `TOOLSHAPE ${statusCode} msgs=${sentMessages.length} anomalies=[${shapeFlags.join(",")}]`);
        }
      }

      saveRequestDetail(buildRequestDetail({
        provider, model, connectionId,
        latency: { ttft: 0, total: Date.now() - requestStartTime },
        tokens: { prompt_tokens: 0, completion_tokens: 0 },
        request: extractRequestConfig(body, stream),
        providerRequest: finalBody || translatedBody || null,
        response: { error: message, status: statusCode, thinking: null },
        pxpipe: pxpipeSummary,
        status: "error"
      })).catch(() => { });

      const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
      if (log?.errorLine) {
        const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
        log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}`);
      }
      reqLogger.logError(new Error(message), finalBody || translatedBody);
      return createErrorResult(statusCode, errMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers), errorDetails);
    }

    // Claude OAuth and Codex observe their own responses after handling provider-specific retries.
    if ((reasoning.capture || reasoning.trackIssuer) && !reasoning.policy.captureInExecutor && providerResponseFormat === targetFormat) {
      if (reasoning.policy.adapter === "responses") providerResponse = captureReasoning(providerResponse, reasoning);
      else if (claudeBinding) providerResponse = captureClaudeThinking(providerResponse, claudeBinding);
      else providerResponse = captureSignedTurns(providerResponse, reasoning);
    }

    // Читаемая метка ноды для тела ответа и заголовка; внутренний provider
    // (id/UUID) везде остаётся как есть — журнал, requestDetails, маршрутизация.
    // Одиночный суррогат в префиксе сорвал бы encodeURIComponent заголовка —
    // такая метка не используется.
    const nodePrefix = credentials?.providerSpecificData?.prefix;
    const providerLabel = typeof nodePrefix === "string" && nodePrefix.trim()
      && (typeof nodePrefix.isWellFormed !== "function" || nodePrefix.isWellFormed())
      ? nodePrefix.trim() : undefined;
    const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, pxpipe: pxpipeSummary, reqTag, log, signal, trackDone, requestPolicy, providerLabel };
    const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
    pending?.touch?.();

    // После успешных заголовков чтение тела ещё может закончиться ошибкой.
    // Закрываем учёт до onComplete, чтобы он не записал второй исход с кодом 200.
    const finishBufferedResponse = (result) => {
      if (result.success === false) {
        trackDone(true);
        recordOutcome({
          provider, model, status: result.status, error: result.error,
          latencyMs: Date.now() - requestStartTime,
          timeout: result.status === HTTP_STATUS.GATEWAY_TIMEOUT,
        });
      }
      streamController.handleComplete();
      return result;
    };

    // Provider forced streaming but client wants JSON
    if (!clientRequestedStreaming && (providerRequiresStreaming || providerResponseFormat === FORMATS.OPENAI_RESPONSES)) {
      const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, toolNamespaces, toolNameMap, trackDone, appendLog });
      throwIfAborted(signal);
      if (result) return finishBufferedResponse(result);
    }

    // A forced-stream provider may return JSON instead of SSE. The collector
    // above declines JSON, so retain the client's non-streaming contract here
    // rather than passing a JSON body through the SSE transformer.
    if (!stream || !clientRequestedStreaming) {
      const result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames, toolNamespaces, trackDone, appendLog });
      throwIfAborted(signal);
      return finishBufferedResponse(result);
    }

    // Streaming response
    const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
    const result = await handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent, reqLogger, toolNameMap, customToolNames, toolNamespaces, streamController, onStreamComplete, onTerminal: trackTerminal, streamDetailId, credentials });
    throwIfAborted(signal);
    streamHandedOff = result.success === true;
    return result;
  } catch (error) {
    trackDone(true);
    if (signal?.aborted) return createErrorResult(499, "Request aborted");
    throw error;
  } finally {
    if (!streamHandedOff) {
      trackDone();
      streamController.handleComplete();
    }
  }
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
