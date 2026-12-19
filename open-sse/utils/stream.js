import { translateResponse, initState } from "../translator/index.js";
import { FORMATS } from "../translator/formats.js";
import { PROVIDERS } from "../config/providers.js";
import { liftReasoningAliases } from "../translator/concerns/reasoning.js";
import { appendRequestLog } from "@/lib/usageDb.js";
import { extractUsage, mergeUsage, hasValidUsage, estimateUsage, logUsage, addBufferToUsage, filterUsageForFormat, COLORS } from "./usageTracking.js";
import { parseSSELine, hasValuableContent, fixInvalidId, formatSSE, ensureStreamToolCallIds } from "./streamHelpers.js";
import { restoreToolNames } from "./opencodeFingerprint.js";
import { getOpenAIResponsesEventName, isOpenAIResponsesTerminalEvent, formatIncompleteOpenAIResponsesStreamFailure } from "./responsesStreamHelpers.js";
import { dbg, isDebugEnabled } from "./debugLog.js";
import { createResponseMetadata } from "./responseMetadata.js";
import { createRepetitionGuard } from "./repetitionGuard.js";
import { LOOP_GUARD_ENABLED, LOOP_GUARD_LINE_MIN_CHARS, LOOP_GUARD_REPEATS } from "../config/runtimeConfig.js";
import { isJsonOutputRequested } from "../translator/concerns/textToolCalls.js";

import { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER } from "./sseConstants.js";

export { COLORS, formatSSE };
export { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER };

// sharedEncoder is stateless — safe to share across streams
const sharedEncoder = new TextEncoder();

/**
 * Stream modes
 */
const STREAM_MODE = {
  TRANSLATE: "translate",    // Full translation between formats
  PASSTHROUGH: "passthrough" // No translation, normalize output, extract usage
};

// Upper bound on the deferred response.completed wait: a chat->responses stream
// that saw finish_reason without usage must not hold the client's terminal event
// forever when the upstream stalls with no usage trailer and no [DONE].
const PENDING_COMPLETION_FLUSH_MS = 3000;
const CLAUDE_MESSAGE_STOP = "message_stop";

/**
 * Create unified SSE transform stream
 * @param {object} options
 * @param {string} options.mode - Stream mode: translate, passthrough
 * @param {string} options.targetFormat - Provider format (for translate mode)
 * @param {string} options.sourceFormat - Client format (for translate mode)
 * @param {string} options.provider - Provider name
 * @param {object} options.reqLogger - Request logger instance
 * @param {string} options.model - Model name
 * @param {string} options.connectionId - Connection ID for usage tracking
 * @param {object} options.body - Request body (for input token estimation)
 * @param {function} options.onStreamComplete - Callback when stream completes (content, usage)
 * @param {string} options.apiKey - API key for usage tracking
 */
export function createSSEStream(options = {}) {
  const {
    mode = STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider = null,
    reqLogger = null,
    toolNameMap = null,
    customToolNames = null,
    toolNamespaces = null,
    model = null,
    connectionId = null,
    body = null,
    onStreamComplete = null,
    onTerminal = null,
    apiKey = null,
    credentials = null,
    onCut = null,
    responseMetadata = createResponseMetadata({ provider, model })
  } = options;

  let buffer = "";
  let usage = null;

  // Tool-call ids already sent to the client, keyed by the tool-call index.
  // A late fragment that opens a NEW index without an id must not reach the
  // client as-is: strict OpenAI-compatible SDKs abort the turn on a
  // tool_call without a string id (#4992).
  const seenToolCallIds = new Map();

  // Per-stream decoder with stream:true to correctly handle multi-byte chars split across chunks
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const state = mode === STREAM_MODE.TRANSLATE
    ? { ...initState(sourceFormat), provider, toolNameMap, customToolNames: new Set(customToolNames || []), toolNamespaces: new Map(toolNamespaces || []), model, sessionId: credentials?._clientSessionId || null, preserveJsonOutput: isJsonOutputRequested(body) }
    : null;

  let totalContentLength = 0;
  let accumulatedContent = "";
  let accumulatedThinking = "";
  let ttftAt = null;
  let firstOutputAt = null;
  let reportedOutputTokens = null;
  const observeUsage = (reported) => {
    if (!reported || reported.estimated) return;
    const output = Number(reported?.completion_tokens ?? reported?.output_tokens);
    if (Number.isFinite(output) && output > 0) {
      reportedOutputTokens = Math.max(reportedOutputTokens || 0, output);
    }
  };
  let performanceFailed = false;
  const observeOutput = (parsed) => {
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.error || parsed.type === "error" || parsed.type === "response.failed" || parsed.type === "response.incomplete"
      || parsed.response?.status === "failed" || parsed.response?.status === "incomplete") performanceFailed = true;
    if (firstOutputAt == null && (totalContentLength > 0
      || (typeof parsed.delta === "string" && parsed.delta.length > 0)
      || parsed.delta?.partial_json
      || (Array.isArray(parsed.choices) && parsed.choices.some(choice => Array.isArray(choice?.delta?.tool_calls)
        && choice.delta.tool_calls.some(call => call?.function?.arguments))))) {
      firstOutputAt = Date.now();
    }
  };
  let sseLineCount = 0;
  let sseEmittedCount = 0;
  const eventTypeCounts = {};

  // Track Responses API event framing for same-format passthrough (codex)
  let currentOpenAIResponsesEvent = null;
  let openAIResponsesTerminalSeen = false;
  let openAIResponsesDoneSent = false;
  let streamDoneSent = false;  // track duplicate [DONE] across transform + flush
  let openAIChatFinishSeen = false;
  let passthroughFinishSeen = false;  // passthrough: duplicate finish chunks from upstream
  let passthroughDoneSent = false;    // passthrough: upstream already sent [DONE]

  let finalized = false;
  let completionFlushTimer = null;

  // FR-010: OpenAI-compatible upstreams deliver usage in a separate trailer
  // frame ({"choices":[],"usage":{...}}) AFTER the finish frame. For the
  // openai->claude pair the finish frame translates into the client terminal
  // immediately, so the trailer arrives too late. Hold ONLY the finish marker
  // briefly; the frame's payload (text/reasoning/tool-call fragments) still
  // goes out right away. All other format pairs and passthrough are untouched.
  const holdsUsageTrailer = mode === STREAM_MODE.TRANSLATE
    && targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.CLAUDE;
  let holdFrame = null;       // held parsed finish frame
  let holdController = null;
  let holdTimer = null;
  let clientTerminalSent = false;
  let clientClosed = false;   // timer fired and terminated the stream

  // Гард репитишн-коллапса. Работает только в translate-режиме и только когда
  // форматы провайдера и клиента различаются: passthrough отдаёт кадры как есть,
  // а для same-format ответа у нас нет машины событий, чтобы закрыть его
  // корректным терминалом (лучше не трогать байты вовсе).
  const loopGuard = LOOP_GUARD_ENABLED && mode === STREAM_MODE.TRANSLATE && sourceFormat !== targetFormat
    ? createRepetitionGuard({ minLineChars: LOOP_GUARD_LINE_MIN_CHARS, minRepeats: LOOP_GUARD_REPEATS })
    : null;

  // Lane quirk: upstream streams thinking under the OpenRouter aliases
  // (`reasoning` / `reasoning_details[]`) instead of reasoning_content — OpenCode
  // Free's MiMo route does. Lift it on every passthrough delta so OpenAI-shaped
  // clients, the thinking accumulation below and usage accounting see the text.
  const liftAliases = mode === STREAM_MODE.PASSTHROUGH && !!PROVIDERS[provider]?.quirks?.reasoningAliasFields;

  // Usage/logging tail, callable from transform() as well as flush(): a client that
  // closes right after the terminal event cancels the reader, and flush() never runs.
  const finalizeStream = () => {
    if (completionFlushTimer) { clearTimeout(completionFlushTimer); completionFlushTimer = null; }
    dropHold();
    if (finalized) return;
    finalized = true;
    onTerminal?.();

    const isPassthrough = mode === STREAM_MODE.PASSTHROUGH;
    let finalUsage = isPassthrough ? usage : state?.usage;

    // A released held terminal counts even without text (a tool-only answer):
    // the request did consume prompt tokens.
    if (!hasValidUsage(finalUsage) && (totalContentLength > 0 || clientTerminalSent)) {
      finalUsage = estimateUsage(body, totalContentLength, isPassthrough ? FORMATS.OPENAI : sourceFormat);
      if (isPassthrough) usage = finalUsage; else state.usage = finalUsage;
    }

    if (hasValidUsage(finalUsage)) {
      logUsage(isPassthrough ? provider : (state?.provider || targetFormat), finalUsage, model, connectionId, apiKey);
    } else {
      appendRequestLog({ model, provider, connectionId, tokens: null, status: "200 OK" }).catch(() => { });
    }

    if (onStreamComplete) {
      onStreamComplete({
        content: accumulatedContent,
        thinking: accumulatedThinking
      }, finalUsage, ttftAt, performanceFailed ? null : { firstOutputAt, outputTokens: reportedOutputTokens });
    }
  };

  // Emit the deferred response.completed now — at [DONE], or when the watchdog
  // below gives up on a usage trailer that never arrives.
  const flushPendingCompletion = (controller) => {
    const completed = translateResponse(targetFormat, sourceFormat, null, state);
    for (const item of completed || []) {
      if (item === null || item === undefined) continue;
      const output = formatSSE(responseMetadata.apply(item), sourceFormat);
      reqLogger?.appendConvertedChunk?.(output);
      controller.enqueue(sharedEncoder.encode(output));
      sseEmittedCount++;
    }
    finalizeStream();
  };

  // Drop the held finish frame without emitting (stream cut, client cancel).
  const dropHold = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    holdFrame = null;
    holdController = null;
  };

  // Single emit path for translated frames: the regular transform loop and
  // releaseHold both go through here (no duplicated loop). Usage handling is
  // the pre-existing one, so a released terminal is shaped exactly like a
  // finish frame that carried its usage: valid usage gets the client context
  // buffer, missing or zero-stub usage gets the estimate.
  //   only: "payload"  — everything except message_delta / message_stop (start of
  //                      the hold: tool blocks close, buffered arguments go out);
  //         "terminal" — only message_delta / message_stop (the release).
  //   forceEstimate — inject the estimate even when no text was seen (tool-only).
  const isClientTerminalItem = (item) => item.type === "message_delta" || item.type === "message_stop";
  const translateAndEmit = (chunk, controller, { only = null, forceEstimate = false } = {}) => {
    const translated = translateResponse(targetFormat, sourceFormat, chunk, state);
    // Native Claude/Responses/Ollama clients close on their terminal event
    // without waiting for EOF. The translator has now merged final usage.
    if (chunk?.type === "message_stop" ||
        (chunk?.type === "message_delta" && chunk.delta?.stop_reason && sourceFormat !== FORMATS.CLAUDE) ||
        (targetFormat === FORMATS.OPENAI_RESPONSES && openAIResponsesTerminalSeen) ||
        (targetFormat === FORMATS.OLLAMA && chunk?.done)) finalizeStream();

    // Log OpenAI intermediate chunks (if available)
    if (translated?._openaiIntermediate) {
      for (const item of translated._openaiIntermediate) {
        const openaiOutput = formatSSE(item, FORMATS.OPENAI);
        reqLogger?.appendOpenAIChunk?.(openaiOutput);
      }
    }

    if (translated?.length > 0) {
      for (const item of translated) {
        if (item === null || item === undefined) continue;
        if (only === "terminal" && !isClientTerminalItem(item)) continue;
        if (only === "payload" && isClientTerminalItem(item)) continue;
        // Filter empty chunks
        if (!hasValuableContent(item, sourceFormat)) {
          continue; // Skip this empty chunk
        }

        // Inject estimated usage if finish chunk has no valid usage
        const isFinishChunk = item.type === "message_delta" || item.choices?.[0]?.finish_reason;
        if (state.finishReason && isFinishChunk && !hasValidUsage(item.usage) && (totalContentLength > 0 || forceEstimate)) {
          const estimated = estimateUsage(body, totalContentLength, sourceFormat);
          item.usage = filterUsageForFormat(estimated, sourceFormat); // Filter + already has buffer
          state.usage = estimated;
        } else if (state.finishReason && isFinishChunk && state.usage) {
          // Add buffer and filter usage for client (but keep original in state.usage for logging)
          const buffered = addBufferToUsage(state.usage);
          item.usage = filterUsageForFormat(buffered, sourceFormat);
        }

        const output = formatSSE(responseMetadata.apply(item), sourceFormat);
        if (item.choices?.some(choice => choice.finish_reason != null)) openAIChatFinishSeen = true;
        reqLogger?.appendConvertedChunk?.(output);
        controller.enqueue(sharedEncoder.encode(output));
        if (item.type === CLAUDE_MESSAGE_STOP ||
            (sourceFormat === FORMATS.OPENAI_RESPONSES &&
              isOpenAIResponsesTerminalEvent(item.event, item.data ?? item))) {
          onTerminal?.();
        }
        sseEmittedCount++;
      }
    }
  };

  // The only way a held finish frame is released. The frame payload already
  // went out when the hold started, so the marker is replayed with an empty
  // delta (otherwise the content would duplicate). Finalize here — combo
  // inspectors cancel the reader as soon as they see message_stop, before
  // [DONE]; without this the usage journal and onStreamComplete are lost.
  const releaseHold = (reason, controller) => {
    if (!holdFrame) return;
    const held = holdFrame;
    dropHold();
    clientTerminalSent = true;
    const rawUsage = reason === "usage" ? state.usage : null;
    const choice = { ...held.choices[0], delta: {} };
    const frame = reason === "usage"
      ? { ...held, choices: [choice], usage: filterUsageForFormat(state.usage, FORMATS.OPENAI) }
      : { ...held, choices: [choice] };
    try {
      // Only the terminal pair: the translator's finish block would replay the
      // tool-call blocks that already went out when the hold started.
      translateAndEmit(frame, controller, { only: "terminal", forceEstimate: true });
    } finally {
      // The translator overwrote state.usage with the Claude-shaped terminal
      // usage — restore the raw upstream tokens for the journal and callback.
      if (reason === "usage" && rawUsage) state.usage = rawUsage;
    }
    finalizeStream();
  };

  // Терминальный кадр КЛИЕНТСКОГО формата для досрочного закрытия потока.
  //
  // Null-флаш транслятора отдаёт терминал не для всех пар (openai→claude,
  // claude→openai, antigravity→claude возвращают []). Поэтому сначала подаём
  // синтетический OpenAI-finish через OpenAI-плечо конвейера, а затем флашим
  // остаток: так закрываются открытые блоки/items и терминал выходит ровно один.
  const buildClientTerminal = () => {
    const frames = [];
    const pushFrame = (item) => frames.push(formatSSE(responseMetadata.apply(item), sourceFormat));

    const emit = (items) => {
      for (const item of items || []) {
        if (item !== null && item !== undefined) pushFrame(item);
      }
    };

    // Ollama и Gemini отвечают собственным терминалом — OpenAI-finish им не нужен.
    if (sourceFormat === FORMATS.OLLAMA) {
      pushFrame({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" });
      return frames.join("");
    }
    if (sourceFormat === FORMATS.GEMINI) {
      pushFrame({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] });
      return frames.join("");
    }

    // OpenAI-плечо: чанк уже в формате OpenAI, дальше translateResponse доводит
    // его до клиентского формата (responses / claude / openai).
    const syntheticFinish = {
      id: state?.responseId || "loop-guard",
      model: model || "",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    };
    emit(translateResponse(FORMATS.OPENAI, sourceFormat, syntheticFinish, state));
    emit(translateResponse(FORMATS.OPENAI, sourceFormat, null, state));

    // Chat-клиенты ждут sentinel; Responses закрываются на response.completed.
    if (sourceFormat === FORMATS.OPENAI) frames.push(SSE_DONE);
    return frames.join("");
  };

  // Обрыв деградировавшей генерации. terminate() закрывает readable штатно
  // (клиент видит обычный конец потока) и рвёт writable — каскад pipeTo
  // отменяет чтение апстрима. Ошибку бросать нельзя: она сбрасывает очередь
  // readable и клиент теряет уже поставленный терминальный кадр.
  const cutRepetitionStream = (controller, hit) => {
    dropHold(); // release the held finish marker silently, if any
    if (!hasValidUsage(state?.usage) && totalContentLength > 0) {
      // Оценка нужна ДО сборки кадра: response.completed уходит с usage, по
      // которому Codex считает окно контекста и решает про автокомпакт.
      state.usage = estimateUsage(body, totalContentLength, sourceFormat);
    }
    const terminal = buildClientTerminal();
    finalizeStream();
    try { onCut?.(hit); } catch { /* колбэк не должен ломать закрытие */ }
    if (terminal) {
      reqLogger?.appendConvertedChunk?.(terminal);
      controller.enqueue(sharedEncoder.encode(terminal));
      sseEmittedCount++;
    }
    // terminate() есть не во всех рантаймах (Cloudflare Workers его не знают).
    // Там остаётся бросить ошибку: терминал может потеряться, но поток закроется.
    if (typeof controller.terminate === "function") {
      try { controller.terminate(); } catch { /* поток уже закрыт/сломан */ }
    } else {
      throw new Error("loop guard: repetition collapse");
    }
  };

  return new TransformStream({
    transform(chunk, controller) {
      if (clientClosed) return; // timer already terminated the stream for the client
      if (!ttftAt) ttftAt = Date.now();
      const text = decoder.decode(chunk, { stream: true });
      buffer += text;
      reqLogger?.appendProviderChunk?.(text);

      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (isDebugEnabled && trimmed) {
          sseLineCount++;
          if (trimmed.startsWith("event:")) {
            const evt = trimmed.slice(6).trim();
            eventTypeCounts[evt] = (eventTypeCounts[evt] || 0) + 1;
          }
        }

        // Capture Responses API event name to preserve framing in same-format passthrough
        if (mode === STREAM_MODE.TRANSLATE && targetFormat === FORMATS.OPENAI_RESPONSES && trimmed.startsWith("event:")) {
          currentOpenAIResponsesEvent = trimmed.slice(6).trim();
        }

        // Passthrough mode: normalize and forward
        if (mode === STREAM_MODE.PASSTHROUGH) {
          let output;
          let injectedUsage = false;
          let responsesTerminal = false;

          // Dedup terminators: some upstreams (e.g. stealth/ox-alpha) send the
          // finish chunk twice and/or their own [DONE]; clients like AI SDK
          // treat anything after the first finish_reason as a protocol error.
          const isDoneLine = trimmed.startsWith("data:") && trimmed.slice(5).trim() === "[DONE]";
          if (isDoneLine && passthroughDoneSent) continue;
          if (isDoneLine) {
            passthroughDoneSent = true;
            // Upstream already sent the sentinel; flush() must not append a second one.
            streamDoneSent = true;
            // Combo/client readers may cancel as soon as they receive [DONE].
            // Persist the final observed usage before emitting that sentinel.
            finalizeStream();
          }

          if (trimmed.startsWith("data:") && trimmed.slice(5).trim() !== "[DONE]") {
            try {
              let parsed = JSON.parse(trimmed.slice(5).trim());
              observeOutput(parsed);
              responseMetadata.observe(parsed);

              const idFixed = fixInvalidId(parsed);

              // A fragment that opens a new tool-call index without an id breaks
              // strict OpenAI-compatible clients. Mint/reuse one before the
              // chunk reaches the client.
              const toolCallIdFixed = ensureStreamToolCallIds(parsed, seenToolCallIds);

              // The fingerprint pass renames a colliding caller tool to an alias
              // (read -> read_client). On this path nothing restored it, so the
              // client received a call to a tool it never declared and answered
              // "Model tried to call unavailable tool 'read_client'" (#4986).
              let toolNameRestored = false;
              if (toolNameMap?.size) {
                const restored = restoreToolNames(parsed, toolNameMap);
                if (restored !== parsed) {
                  parsed = restored;
                  toolNameRestored = true;
                }
              }

              // Ensure OpenAI-required fields are present on streaming chunks (Letta compat)
              responseMetadata.apply(parsed);
              let fieldsInjected = Boolean(provider);
              if (parsed.choices !== undefined) {
                if (!parsed.object) { parsed.object = "chat.completion.chunk"; fieldsInjected = true; }
                if (!parsed.created) { parsed.created = Math.floor(Date.now() / 1000); fieldsInjected = true; }
              }

              // Strip Azure-specific non-standard fields from streaming chunks
              if (parsed.prompt_filter_results !== undefined) {
                delete parsed.prompt_filter_results;
                fieldsInjected = true;
              }
              if (parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice.content_filter_results !== undefined) {
                    delete choice.content_filter_results;
                    fieldsInjected = true;
                  }
                }
              }

              // Alias lanes: expose thinking as reasoning_content (additive) before
              // the valuable-content check, so reasoning-only chunks survive.
              if (liftAliases && parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice?.delta) {
                    const lifted = liftReasoningAliases(choice.delta);
                    if (lifted !== choice.delta) {
                      choice.delta = lifted;
                      fieldsInjected = true;
                    }
                  }
                }
              }

              // Strip empty tool_calls arrays that break AI SDK reasoning tracking.
              // Some providers (e.g. CodeBuddy CN) include `"tool_calls": []` in
              // every streaming delta. @ai-sdk/openai-compatible checks
              // `delta.tool_calls != null` — an empty array passes this check,
              // causing premature `reasoning-end` on every chunk.
              if (parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice.delta?.tool_calls && Array.isArray(choice.delta.tool_calls) && choice.delta.tool_calls.length === 0) {
                    delete choice.delta.tool_calls;
                    fieldsInjected = true;
                  }
                }
              }

              if (!hasValuableContent(parsed, FORMATS.OPENAI)) {
                continue;
              }

              const isFinishChunk = parsed.choices?.[0]?.finish_reason;
              const duplicateFinish = isFinishChunk && passthroughFinishSeen;
              const delta = duplicateFinish ? null : parsed.choices?.[0]?.delta;
              // OpenRouter-style gateways (e.g. stealth/ox-alpha) stream
              // reasoning under `delta.reasoning`, but OpenAI-compatible
              // clients (Cursor, OpenCode, pi) expect `delta.reasoning_content`.
              // Normalize so clients render reasoning instead of an empty answer.
              // Quirk-gated (registry reasoningAliasFields): other providers
              // keep their native delta shape untouched.
              if (liftAliases && delta && typeof delta.reasoning === "string" && delta.reasoning_content === undefined) {
                delta.reasoning_content = delta.reasoning;
                delete delta.reasoning;
                fieldsInjected = true; // force output from the mutated parsed
              }
              const content = delta?.content;
              const reasoning = delta?.reasoning_content;
              if (content && typeof content === "string") {
                totalContentLength += content.length;
                accumulatedContent += content;
              }
              if (reasoning && typeof reasoning === "string") {
                totalContentLength += reasoning.length;
                accumulatedThinking += reasoning;
              }
              observeOutput(parsed);

              const extracted = extractUsage(parsed);
              observeUsage(extracted);
              if (extracted) {
                usage = mergeUsage(usage, extracted);
              }

              if (parsed?.type === CLAUDE_MESSAGE_STOP) onTerminal?.();
              responsesTerminal = isOpenAIResponsesTerminalEvent(currentOpenAIResponsesEvent, parsed) ||
                parsed.type === "message_stop" || parsed.done === true;

              const nativeReason = parsed.choices?.[0]?.native_finish_reason;
              // Detect upstream gateway errors masked as HTTP 200 (e.g. OpenRouter
              // sending finish_reason:"stop" with native_finish_reason:"network_error"
              // and empty content). Error out so the stream aborts and combo fallbacks.
              if (isFinishChunk && nativeReason && ["network_error", "error", "server_error", "timeout"].includes(nativeReason) && totalContentLength === 0) {
                controller.error(new Error(`Upstream stream failed: ${nativeReason}`));
                return;
              }
              if (duplicateFinish) {
                // Gateways can repeat the finish while attaching final usage.
                // Preserve that accounting as an OpenAI usage-only trailer;
                // replaying the finish or delta breaks clients and tool calls.
                if (!extracted) continue;
                parsed.choices = [];
                fieldsInjected = true;
              } else if (isFinishChunk) {
                passthroughFinishSeen = true;
              }
              if (isFinishChunk && !hasValidUsage(usage)) {
                const estimated = estimateUsage(body, totalContentLength, FORMATS.OPENAI);
                parsed.usage = filterUsageForFormat(estimated, FORMATS.OPENAI);
                output = `data: ${JSON.stringify(parsed)}\n`;
                // Client estimates must not pollute later real counters or DB
                // accounting. finalizeStream estimates only if none arrived.
                injectedUsage = true;
              } else if (isFinishChunk && usage) {
                const buffered = addBufferToUsage(usage);
                parsed.usage = filterUsageForFormat(buffered, FORMATS.OPENAI);
                output = `data: ${JSON.stringify(parsed)}\n`;
                injectedUsage = true;
              } else if (idFixed || fieldsInjected || toolCallIdFixed || toolNameRestored) {
                output = `data: ${JSON.stringify(parsed)}\n`;
                injectedUsage = true;
              }
              // Filtering/buffering usage above must not discard the accounting
              // derived from raw upstream tokens. Usage-only trailers count too.
              responseMetadata.apply(parsed);
              if (injectedUsage) output = `data: ${JSON.stringify(parsed)}\n`;
            } catch {
              // Skip non-JSON data lines silently — don't forward garbage to clients.
              // Upstream providers sometimes return plain-text errors (HTML, rate-limit
              // messages) in the SSE stream that would break downstream JSON decoders.
              continue;
            }
          }

          if (!injectedUsage) {
            if (line.startsWith("data:") && !line.startsWith("data: ")) {
              output = "data: " + line.slice(5) + "\n";
            } else {
              output = line + "\n";
            }
          }

          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          // Native clients close on their terminal event instead of waiting for EOF.
          if (responsesTerminal) finalizeStream();
          continue;
        }

        // Translate mode
        if (!trimmed) continue;

        const parsed = parseSSELine(trimmed, targetFormat);
        if (!parsed) continue;
        observeOutput(parsed);
        responseMetadata.observe(parsed);

        // Responses API same-format passthrough: preserve event framing + track terminal state
        const isOpenAIResponsesStream = targetFormat === FORMATS.OPENAI_RESPONSES;
        const keepsOpenAIResponsesFormat = isOpenAIResponsesStream && sourceFormat === FORMATS.OPENAI_RESPONSES;
        const openAIResponsesEventName = isOpenAIResponsesStream
          ? getOpenAIResponsesEventName(currentOpenAIResponsesEvent, parsed)
          : null;

        if (isOpenAIResponsesStream && isOpenAIResponsesTerminalEvent(openAIResponsesEventName, parsed)) {
          openAIResponsesTerminalSeen = true;
        }

        // Stop the activity indicator without closing the transport or finalizing usage early.
        if (parsed.done || parsed.type === CLAUDE_MESSAGE_STOP || openAIResponsesTerminalSeen) onTerminal?.();

        // For Ollama: done=true is the final chunk with finish_reason/usage, must translate
        // For other formats: done=true is the [DONE] sentinel, skip
        if (parsed && parsed.done && targetFormat !== FORMATS.OLLAMA) {
          // A direct Chat-to-Responses translation can defer response.completed
          // while waiting for a usage trailer. [DONE] ends that opportunity even
          // if the upstream keeps the HTTP connection open, so finish now.
          if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.OPENAI_RESPONSES &&
              state.completionPending && !state.completedSent) {
            flushPendingCompletion(controller);
          }

          // Synthesize response.failed if the Responses stream never sent a terminal event
          if (keepsOpenAIResponsesFormat && !openAIResponsesTerminalSeen) {
            performanceFailed = true;
            const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
            reqLogger?.appendConvertedChunk?.(failedOutput);
            controller.enqueue(sharedEncoder.encode(failedOutput));
            openAIResponsesTerminalSeen = true;
            sseEmittedCount++;
          }

          if (keepsOpenAIResponsesFormat && !streamDoneSent) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }
          streamDoneSent = true;
          if (keepsOpenAIResponsesFormat) openAIResponsesDoneSent = true;
          // FR-010: [DONE] closes the trailer wait window — the held terminal
          // goes out now (with real usage if the trailer made it in time).
          if (holdsUsageTrailer) releaseHold("done", controller);
          finalizeStream();
          continue;
        }

        // FR-010: the terminal is already with the client (a released hold, or a
        // finish that carried its usage). Later frames — a repeated finish, a
        // late trailer, stray deltas — must not produce a second terminal or a
        // loop-guard cut. [DONE] above still finalizes: a client may cancel right
        // at message_stop, before the sentinel is read.
        if (holdsUsageTrailer && clientTerminalSent) continue;

        // Visible assistant text of this frame, in any source format. Fed to the
        // repetition guard below; thinking and tool-call arguments are excluded
        // on purpose (their repeats are legitimate).
        let deltaText = "";

        // Claude format - content
        if (parsed.delta?.text) {
          totalContentLength += parsed.delta.text.length;
          accumulatedContent += parsed.delta.text;
          deltaText += parsed.delta.text;
        }
        // Claude format - thinking
        if (parsed.delta?.thinking) {
          totalContentLength += parsed.delta.thinking.length;
          accumulatedThinking += parsed.delta.thinking;
        }

        // Ollama native format
        if (typeof parsed.message?.content === "string" && parsed.message.content) {
          totalContentLength += parsed.message.content.length;
          accumulatedContent += parsed.message.content;
          deltaText += parsed.message.content;
        }
        if (typeof parsed.message?.thinking === "string" && parsed.message.thinking) {
          totalContentLength += parsed.message.thinking.length;
          accumulatedThinking += parsed.message.thinking;
        }
        
        // OpenAI format - content
        if (parsed.choices?.[0]?.delta?.content) {
          totalContentLength += parsed.choices[0].delta.content.length;
          accumulatedContent += parsed.choices[0].delta.content;
          deltaText += parsed.choices[0].delta.content;
        }
        // OpenAI format - reasoning
        if (parsed.choices?.[0]?.delta?.reasoning_content) {
          totalContentLength += parsed.choices[0].delta.reasoning_content.length;
          accumulatedThinking += parsed.choices[0].delta.reasoning_content;
        }
        
        // Gemini format
        if (parsed.candidates?.[0]?.content?.parts) {
          for (const part of parsed.candidates[0].content.parts) {
            if (part.text && typeof part.text === "string") {
              totalContentLength += part.text.length;
              // Check if this is thinking content
              if (part.thought === true) {
                accumulatedThinking += part.text;
              } else {
                accumulatedContent += part.text;
                deltaText += part.text;
              }
            }
          }
        }

        // Repetition collapse: the model locked onto one sentence and is emitting it
        // until the output limit. Close the stream with the client's own terminal
        // frame instead of forwarding the remaining thousands of copies.
        observeOutput(parsed);
        if (loopGuard && deltaText) {
          const hit = loopGuard.push(deltaText);
          if (hit) {
            cutRepetitionStream(controller, hit);
            return;
          }
        }

        // Extract usage
        const extracted = extractUsage(parsed);
        observeUsage(extracted);
        if (extracted) state.usage = mergeUsage(state.usage, extracted); // Keep original usage for logging

        // FR-010: hold the terminal pair while waiting for a usage trailer
        // (openai->claude only). Order is unchanged: this runs after
        // mergeUsage and before the translation below.
        if (holdsUsageTrailer) {
          if (holdFrame) {
            if (extracted) {
              // Trailer arrived: release the terminal with real usage. The
              // trailer itself still translates to null (no choices[0]).
              releaseHold("usage", controller);
              continue;
            }
            if (parsed.error) {
              // Upstream error inside the hold window: release the terminal
              // with the estimate first. The error frame itself is dropped by
              // the translator below — a completed answer must not turn into
              // a client error or a combo failover.
              releaseHold("error", controller);
            } else if (parsed.choices?.[0]?.finish_reason) {
              continue; // repeated finish while holding: one terminal only
            }
          } else if (parsed.choices?.[0]?.finish_reason && !extracted && !hasValidUsage(state.usage)) {
            // Hold ONLY the terminal pair (message_delta / message_stop). The
            // rest of the finish frame — closing blocks, buffered tool-call
            // arguments — goes out right away.
            holdFrame = parsed;
            holdController = controller;
            if (!holdTimer) {
              holdTimer = setTimeout(() => {
                holdTimer = null;
                if (!holdFrame) return;
                clientClosed = true;
                const ctl = holdController;
                try { releaseHold("timer", ctl); } catch { /* readable already closed */ }
                // Same shutdown shape as cutRepetitionStream: terminate closes
                // the readable cleanly and the pipe cascade cancels the
                // upstream, so a stalled upstream does not hold a combo slot.
                if (typeof ctl?.terminate === "function") {
                  try { ctl.terminate(); } catch { /* stream already closed/broken */ }
                }
              }, PENDING_COMPLETION_FLUSH_MS);
              holdTimer.unref?.();
            }
            translateAndEmit(parsed, controller, { only: "payload" });
            continue;
          } else if (parsed.choices?.[0]?.finish_reason) {
            // A finish that carried its usage goes out immediately, as before.
            clientTerminalSent = true;
          }
        }

        // Responses same-format passthrough: re-emit with original event framing
        if (keepsOpenAIResponsesFormat && openAIResponsesEventName) {
          const output = formatSSE(responseMetadata.apply({ event: openAIResponsesEventName, data: parsed }), sourceFormat);
          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          currentOpenAIResponsesEvent = null;
          sseEmittedCount++;
          // Responses clients (codex) close on response.completed instead of [DONE]
          if (openAIResponsesTerminalSeen) finalizeStream();
          continue;
        }

        currentOpenAIResponsesEvent = null;

        // Translate: targetFormat -> openai -> sourceFormat, then emit through
        // the shared path (releaseHold uses the same one).
        translateAndEmit(parsed, controller);

        // The completion deferral can outlive the upstream: a broken chat upstream
        // may stall after finish_reason with no usage trailer and no [DONE], holding
        // the connection open. Bound the wait so the client still gets a terminal event.
        if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.OPENAI_RESPONSES &&
            state?.completionPending && !state?.completedSent && !completionFlushTimer) {
          completionFlushTimer = setTimeout(() => {
            completionFlushTimer = null;
            if (state?.completedSent) return;
            try { flushPendingCompletion(controller); } catch { /* controller already closed */ }
          }, PENDING_COMPLETION_FLUSH_MS);
        }
      }
    },

    flush(controller) {
      const evtSummary = Object.entries(eventTypeCounts).map(([k, v]) => `${k}=${v}`).join(",") || "none";
      dbg("SSE", `flush | provider=${provider} | model=${model} | recvLines=${sseLineCount} | emitted=${sseEmittedCount} | events=[${evtSummary}]`);
      try {
        // The timer already terminated the stream for the client: no more
        // client bytes from here, only the journal/callback finalization.
        if (clientClosed) { finalizeStream(); return; }
        const remaining = decoder.decode();
        if (remaining) buffer += remaining;

        if (mode === STREAM_MODE.PASSTHROUGH) {
          // An unterminated trailing "data: [DONE]" is the upstream sentinel: don't
          // forward it raw (it would glue onto the properly framed one appended
          // below, #5592).
          const tail = buffer.trim();
          const tailIsDone = tail.startsWith("data:") && tail.slice(5).trim() === "[DONE]";
          if (!tailIsDone && buffer) {
            let output = buffer;
            const parsed = parseSSELine(buffer.trim());
            if (parsed && !parsed.done) {
              responseMetadata.observe(parsed);
              output = `data: ${JSON.stringify(responseMetadata.apply(parsed))}\n\n`;
            } else if (buffer.startsWith("data:") && !buffer.startsWith("data: ")) {
              output = "data: " + buffer.slice(5);
            }
            // Ensure the trailing SSE frame ends with a newline before the
            // [DONE] sentinel — upstreams that close without a final \n
            // would glue "...}data: [DONE]" together and break client parsers.
            if (!output.endsWith("\n")) output += "\n";
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
          }

          // IMPORTANT: In passthrough mode we still must terminate the SSE stream.
          // Some clients (e.g. OpenClaw) expect the OpenAI-style sentinel:
          //   data: [DONE]\n\n
          // Without it they can hang until timeout and trigger failover.
          // Gemini-family clients (Antigravity, Vertex, Gemini) reject this sentinel with 400 syntax errors.
          const isGeminiFamily = provider === "antigravity" || provider === "gemini" || provider === "vertex" || provider === "google-ai-plan";
          if (!streamDoneSent && !passthroughDoneSent && !isGeminiFamily) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }

          finalizeStream();
          return;
        }

        if (buffer.trim()) {
          // Same parse as the transform loop: without targetFormat this only
          // accepts "data: " lines, so an NDJSON provider (Ollama) lost whatever
          // arrived without its closing newline.
          const parsed = parseSSELine(buffer.trim(), targetFormat);
          // parseSSELine turns the SSE sentinel "data: [DONE]" into { done: true },
          // which must not be translated. An Ollama chunk also carries done:true,
          // but it is the real final chunk — it holds finish_reason and the token
          // counts — so it has to go through.
          const isDoneSentinel = parsed?.done && targetFormat !== FORMATS.OLLAMA;
          // FR-010: a repeated finish frame in the tail must not become a second
          // terminal — the held one is released right below, a released one is
          // already with the client. Its usage, if any, is merged just below.
          const repeatedFinish = holdsUsageTrailer && !!parsed?.choices?.[0]?.finish_reason
            && (!!holdFrame || clientTerminalSent);
          if (parsed && !isDoneSentinel) {
            responseMetadata.observe(parsed);
            // Same accumulation the transform loop does, so finalizeStream() can
            // log a tail chunk's tokens instead of falling back to null.
            const extracted = extractUsage(parsed);
            observeUsage(extracted);
            if (extracted) state.usage = mergeUsage(state.usage, extracted);

            if (!repeatedFinish) {
              const translated = translateResponse(targetFormat, sourceFormat, parsed, state);

              if (translated?._openaiIntermediate) {
                for (const item of translated._openaiIntermediate) {
                  const openaiOutput = formatSSE(item, FORMATS.OPENAI);
                  reqLogger?.appendOpenAIChunk?.(openaiOutput);
                }
              }

              if (translated?.length > 0) {
                for (const item of translated) {
                  if (item === null || item === undefined) continue;
                  const output = formatSSE(responseMetadata.apply(item), sourceFormat);
                  if (item.choices?.some(choice => choice.finish_reason != null)) openAIChatFinishSeen = true;
                  reqLogger?.appendConvertedChunk?.(output);
                  controller.enqueue(sharedEncoder.encode(output));
                }
              }
            }
          }
        }

        // FR-010: EOF closes the trailer wait window. A tail frame without the
        // final newline (a trailer) was merged into state.usage above, so the
        // terminal carries real usage; otherwise the estimate, exactly as before.
        if (holdsUsageTrailer) releaseHold(hasValidUsage(state.usage) ? "usage" : "eof", controller);

        const flushed = translateResponse(targetFormat, sourceFormat, null, state);

        if (flushed?._openaiIntermediate) {
          for (const item of flushed._openaiIntermediate) {
            const openaiOutput = formatSSE(item, FORMATS.OPENAI);
            reqLogger?.appendOpenAIChunk?.(openaiOutput);
          }
        }

        if (flushed?.length > 0) {
          for (const item of flushed) {
            if (item === null || item === undefined) continue;
            const output = formatSSE(responseMetadata.apply(item), sourceFormat);
            if (item.choices?.some(choice => choice.finish_reason != null)) openAIChatFinishSeen = true;
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
          }
        }

        // Synthesize response.failed if a Responses passthrough stream never reached a terminal event
        const keepsOpenAIResponsesFormat = targetFormat === FORMATS.OPENAI_RESPONSES && sourceFormat === FORMATS.OPENAI_RESPONSES;
        if (keepsOpenAIResponsesFormat && !openAIResponsesTerminalSeen) {
          performanceFailed = true;
          const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
          reqLogger?.appendConvertedChunk?.(failedOutput);
          controller.enqueue(sharedEncoder.encode(failedOutput));
          openAIResponsesTerminalSeen = true;
        }

        if (keepsOpenAIResponsesFormat && !openAIResponsesDoneSent && !streamDoneSent) {
          const doneOutput = "data: [DONE]\n\n";
          reqLogger?.appendConvertedChunk?.(doneOutput);
          controller.enqueue(sharedEncoder.encode(doneOutput));
          openAIResponsesDoneSent = true;
          streamDoneSent = true;
        }

        // A Chat finish chunk needs its own sentinel; upstream [DONE] is consumed above.
        if (sourceFormat === FORMATS.OPENAI && openAIChatFinishSeen &&
            (targetFormat !== FORMATS.OPENAI_RESPONSES || openAIResponsesTerminalSeen)) {
          reqLogger?.appendConvertedChunk?.(SSE_DONE);
          controller.enqueue(sharedEncoder.encode(SSE_DONE));
        }

        finalizeStream();
      } catch (error) {
        performanceFailed = true;
        console.log("Error in flush:", error);
        finalizeStream();
      }
    },

    // Client cancelled in the hold window (createDisconnectAwareStream calls
    // reader.cancel()): disarm the hold timer, drop the held frame. Matches
    // the pre-fix behavior of not finalizing on cancel.
    cancel() {
      dropHold();
    }
  });
}

export function createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider = null, reqLogger = null, toolNameMap = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, customToolNames = null, toolNamespaces = null, credentials = null, onTerminal = null, responseMetadata = undefined, onCut = null) {
  return createSSEStream({
    mode: STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider,
    reqLogger,
    toolNameMap,
    customToolNames,
    toolNamespaces,
    model,
    connectionId,
    body,
    onStreamComplete,
    onTerminal,
    apiKey,
    credentials,
    responseMetadata,
    onCut
  });
}

export function createPassthroughStreamWithLogger(provider = null, reqLogger = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, toolNameMap = null, onTerminal = null, responseMetadata = undefined) {
  return createSSEStream({
    mode: STREAM_MODE.PASSTHROUGH,
    provider,
    reqLogger,
    toolNameMap,
    model,
    connectionId,
    body,
    onStreamComplete,
    onTerminal,
    apiKey,
    responseMetadata
  });
}
