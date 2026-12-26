import { extractReasoningText } from "../concerns/reasoning.js";
import { parseTextToolCalls } from "../concerns/textToolCalls.js";
import { extractTextContent } from "../formats/gemini.js";
import { CLAUDE_STOP, OPENAI_FINISH, ROLE, RESPONSES_ITEM } from "../schema/index.js";
import { RESPONSES_NAMESPACES, RESPONSES_TOOL } from "../schema/blocks.js";

function extractCustomToolInput(value) {
  if (typeof value !== "string") return typeof value?.input === "string" ? value.input : JSON.stringify(value ?? {});
  if (!value) return value;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed?.input === "string" ? parsed.input : value;
  } catch {
    return value;
  }
}

export function responsesToolCall(callId, name, args, customToolNames, toolNameMap, toolNamespaces = null) {
  const identity = toolNameMap?.get(RESPONSES_NAMESPACES)?.get(name);
  const namespace = identity?.namespace || toolNamespaces?.get(name);
  const custom = identity ? identity.type === RESPONSES_TOOL.CUSTOM : customToolNames?.has(name);
  return {
    type: custom ? RESPONSES_ITEM.CUSTOM_TOOL_CALL : RESPONSES_ITEM.FUNCTION_CALL,
    id: `${custom ? "ctc" : "fc"}_${callId}`,
    call_id: callId,
    name: identity?.name ?? name,
    ...(namespace && { namespace }),
    ...(custom
      ? { input: extractCustomToolInput(args) }
      : { arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) }),
  };
}

export function responsesToolCalls(calls, customToolNames, toolNameMap, toolNamespaces = null) {
  if (!Array.isArray(calls) || !calls.length) return [];
  const custom = Array.isArray(customToolNames) ? new Set(customToolNames) : customToolNames;
  return calls.map(call => {
    const fn = call.function || {};
    const name = toolNameMap?.get(fn.name) || fn.name || "";
    return responsesToolCall(call.id || "", name, fn.arguments, custom, toolNameMap, toolNamespaces);
  });
}

export function responsesStatusFromFinishReason(finishReason) {
  if (finishReason === OPENAI_FINISH.LENGTH || finishReason === CLAUDE_STOP.MAX_TOKENS) {
    return { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  }
  if (finishReason === OPENAI_FINISH.CONTENT_FILTER) {
    return { status: "incomplete", incomplete_details: { reason: "content_filter" } };
  }
  return { status: "completed", incomplete_details: null };
}

/** Inverse of responsesStatusFromFinishReason, for Responses upstream -> Chat client. */
export function finishReasonFromIncompleteReason(reason) {
  if (reason === "max_output_tokens") return OPENAI_FINISH.LENGTH;
  if (reason === "content_filter") return OPENAI_FINISH.CONTENT_FILTER;
  return null;
}

/** Convert a completed Chat Completions JSON body into Responses API JSON. */
export function openAICompletionToResponses(responseBody, customToolNames = null, toolNamespaces = null, preserveJsonOutput = false, toolNameMap = null) {
  const choice = responseBody?.choices?.[0];
  if (!choice) return responseBody;

  // Both arrive as serializable arrays across the OpenAI pivot; the streaming
  // path rebuilds them in stream.js, and calling Map/Set methods on the raw
  // arrays here threw "c?.get is not a function" for every namespaced Codex
  // tool call on the non-streaming route.
  const customNames = customToolNames instanceof Set ? customToolNames : new Set(customToolNames || []);
  const namespaces = toolNamespaces instanceof Map ? toolNamespaces : new Map(toolNamespaces || []);

  const message = choice.message || {};
  const output = [];
  const reasoning = extractReasoningText(message);
  if (reasoning) {
    output.push({
      type: RESPONSES_ITEM.REASONING,
      summary: [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: reasoning }],
    });
  }

  // Models on free aggregator routes may print their tool call as XML text
  // instead of emitting structured tool_calls. Recover it so Responses clients
  // (Codex) execute the call instead of rendering the markup as an answer.
  const rawText = extractTextContent(message.content);
  const parsedText = parseTextToolCalls(rawText, preserveJsonOutput);
  const structuredCalls = message.tool_calls || [];
  const text = parsedText.text;
  if (text) {
    output.push({
      type: RESPONSES_ITEM.MESSAGE,
      role: ROLE.ASSISTANT,
      content: [{ type: RESPONSES_ITEM.OUTPUT_TEXT, text, annotations: [] }],
    });
  }

  output.push(...responsesToolCalls(structuredCalls, customNames, toolNameMap, namespaces));

  if (structuredCalls.length === 0) {
    for (const [index, call] of parsedText.calls.entries()) {
      const callId = `call_text${index}_${Date.now().toString(36)}`;
      output.push(responsesToolCall(callId, call.name, call.arguments, customNames, toolNameMap, namespaces));
    }
  }

  const usage = responseBody.usage || {};
  const completion = responsesStatusFromFinishReason(choice.finish_reason);
  return {
    id: `resp_${responseBody.id || ""}`.replace(/^resp_chatcmpl-/, "resp_"),
    object: "response",
    created_at: responseBody.created || Math.floor(Date.now() / 1000),
    model: responseBody.model || "unknown",
    ...completion,
    background: false,
    error: null,
    output,
    usage: {
      input_tokens: usage.prompt_tokens || usage.input_tokens || 0,
      output_tokens: usage.completion_tokens || usage.output_tokens || 0,
      total_tokens: usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
    },
  };
}
