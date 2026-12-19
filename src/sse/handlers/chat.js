import { getExpiredKeyResponse } from "@/lib/auth/keyLimitResponse.js";
import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelReasoningCaps } from "@/lib/modelReasoning.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities, clampComboMaxOutput } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { resolveGeminiServiceTier, splitGeminiModelId } from "open-sse/utils/geminiModels.js";
import { LOCAL_CAPACITY_HEADER } from "open-sse/config/runtimeConfig.js";
import { GEMINI_FLEX_SUFFIX } from "open-sse/config/gemini.js";
import { runComboModelExecution } from "open-sse/services/comboExecution.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { deriveSessionAffinityKey } from "../services/sessionAffinity.js";
import { withSlotRelease, releaseConnectionSlot } from "../services/connectionConcurrency.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null, requestOptions = {}) {
  if (request.signal?.aborted) return errorResponse(499, "Request aborted");
  let body;
  try {
    body = await request.json();
  } catch {
    if (request.signal?.aborted) return errorResponse(499, "Request aborted");
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return await getExpiredKeyResponse(apiKey) ?? errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);
  const rootExecution = Number.isSafeInteger(requestOptions?.comboRequestTimeoutFloorMs)
    && requestOptions.comboRequestTimeoutFloorMs > 0
    ? { comboRequestTimeoutFloorMs: requestOptions.comboRequestTimeoutFloorMs } : {};

  // Time-of-day slot schedules evaluate against one snapshot taken at request
  // entry, so smart-router latency cannot flip a schedule boundary mid-request.
  const requestNowMs = Date.now();

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        signal: request.signal,
        handleSingleModel: (b, m, isPanel, execution = {}) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, {
            ...rootExecution, ...execution, combo: true, visitedCombos: [modelStr],
            comboNowMs: requestNowMs,
          });
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
        timePriority: comboStrategies[modelStr]?.timePriority,
        nowMs: requestNowMs,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      skipCooldown: true,
      signal: request.signal,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, {
          ...rootExecution, combo: true, visitedCombos: [modelStr],
          comboMaxOutput: comboStrategies[modelStr]?.maxOutput,
          comboNowMs: requestNowMs,
        }),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
      timePriority: comboStrategies[modelStr]?.timePriority,
      nowMs: requestNowMs,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      skipCooldown: true,
      signal: request.signal,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        // Only configured adapter additions belong to Combo recovery. The
        // explicitly requested original model retains its direct-request policy.
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, {
          ...rootExecution, combo: adapterAdded.includes(m), visitedCombos: [],
        }),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, { ...rootExecution, requestedModel: contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null });
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, execution = {}) {
  if (execution.signal && execution.signal !== request?.signal) {
    request = { url: request?.url, headers: request?.headers, signal: execution.signal };
  }
  if (request?.signal?.aborted) return errorResponse(499, "Request aborted");
  if (execution.comboMaxOutput) clampComboMaxOutput(body, execution.comboMaxOutput);
  const modelInfo = execution.resolvedModelInfo || await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      if (execution.visitedCombos?.includes(modelStr)) return errorResponse(400, "Circular Combo reference");
      const nestedExecution = { ...execution, combo: true, visitedCombos: [...(execution.visitedCombos || []), modelStr] };
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          signal: request?.signal,
          handleSingleModel: (b, m, isPanel, panelExecution = {}) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { ...nestedExecution, ...panelExecution });
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
          timePriority: comboStrategies[modelStr]?.timePriority,
          nowMs: nestedExecution.comboNowMs,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        skipCooldown: true,
        signal: request?.signal,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, nestedExecution),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
        timePriority: comboStrategies[modelStr]?.timePriority,
        nowMs: nestedExecution.comboNowMs,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  if (provider === "gemini") {
    const tier = resolveGeminiServiceTier(model, body);
    // A client-side tier conflict must not enter account fallback or lock a
    // working API key as if Google had rejected the credentials.
    if (tier.error) return errorResponse(HTTP_STATUS.BAD_REQUEST, tier.error);
  }

  if (execution.combo && !execution.guarded) {
    const flex = provider === "gemini" && resolveGeminiServiceTier(model, body).serviceTier === "flex";
    const variant = flex ? splitGeminiModelId(model) : null;
    const healthModel = flex ? variant.baseModelId + GEMINI_FLEX_SUFFIX + variant.modelId.slice(variant.baseModelId.length) : model;
    return runComboModelExecution({
      provider, model: healthModel, body, flex, signal: request?.signal, log,
      requestTimeoutFloorMs: execution.comboRequestTimeoutFloorMs,
      execute: (signal, requestPolicy) => handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, {
        ...execution, guarded: true, signal, requestPolicy, resolvedModelInfo: modelInfo,
      }),
    });
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors). Session affinity keeps
  // each conversation on one account (upstream prompt cache); per-account
  // concurrent slots spill overflow to the next account once the first is full.
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;
  const sessionAffinityKey = deriveSessionAffinityKey(body, modelStr);

  while (true) {
    if (request?.signal?.aborted) return errorResponse(499, "Request aborted");
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      requestedModel: execution.requestedModel || model,
      trackConcurrency: true,
      sessionAffinityKey,
      affinitySignal: request?.signal,
      // In a combo, don't starve fallback to the next member on a busy provider.
      affinityQueueMs: execution.combo ? 5_000 : undefined,
    });
    if (request?.signal?.aborted) {
      if (credentials?._slotAcquired) releaseConnectionSlot(credentials.connectionId);
      return errorResponse(499, "Request aborted");
    }

    // Every account of this provider is at its concurrent-request cap, or out
    // of its local per-minute budget (see open-sse/services/localRateLimit.js).
    if (credentials?.allBusy) {
      const requestedMs = Number.parseInt(credentials.retryAfterMs, 10);
      const retryAfter = new Date(
        Date.now() + (Number.isSafeInteger(requestedMs) && requestedMs > 0 ? requestedMs : 10_000)
      ).toISOString();
      if (credentials.localRateLimited) {
        log.warn("CHAT", `[${provider}/${model}] all accounts at their local rate limit`);
        return unavailableResponse(
          HTTP_STATUS.SERVICE_UNAVAILABLE,
          `[${provider}/${model}] All accounts at their local requests/tokens-per-minute limit`,
          retryAfter,
          "retry after a few seconds",
          { ...lastHeaders, [LOCAL_CAPACITY_HEADER]: "1" }
        );
      }
      log.warn("CHAT", `[${provider}/${model}] all accounts busy (per-account concurrent limit)`);
      return unavailableResponse(
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        `[${provider}/${model}] All accounts at their concurrent-request limit`,
        retryAfter,
        "retry after a few seconds",
        { ...lastHeaders, [LOCAL_CAPACITY_HEADER]: "1" }
      );
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // The slot is held from selection until the upstream response finishes
    // (release rides the response body via withSlotRelease) or the attempt fails.
    let slotRelease = credentials._slotAcquired
      ? () => releaseConnectionSlot(credentials.connectionId)
      : null;
    try {
    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    if (request?.signal?.aborted) return errorResponse(499, "Request aborted");

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      signal: request?.signal,
      requestPolicy: execution.requestPolicy,
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      modelReasoningCaps: await getModelReasoningCaps(provider, model),
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    if (request?.signal?.aborted || result.status === 499) return errorResponse(499, "Request aborted");
    if (result.success) {
      const released = credentials._slotAcquired
        ? withSlotRelease(result.response, credentials.connectionId, request?.signal)
        : result.response;
      slotRelease = null;
      return released;
    }
    // Explicit provider policy failures (e.g. OrcaRouter's free-access gate)
    // cannot recover after an invented account cooldown. Preserve the error.
    if (result.retryable === false) return result.response;
    // A malformed user request cannot be repaired by rotating credentials.
    // Transport/server failures belong to the Combo's provider+model circuit;
    // don't multiply a 45-second network timeout by the number of accounts.
    if (execution.combo && ([400, 408, 413, 422].includes(result.status) || result.status >= 500)) {
      return result.response;
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs || null;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }
    if (request?.signal?.aborted) return errorResponse(499, "Request aborted");

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
    } finally {
      slotRelease?.();
    }
  }
}

