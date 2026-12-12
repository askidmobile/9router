import { beforeEach, describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const { execute, getPricing, createPriceResolver } = vi.hoisted(() => ({ execute: vi.fn(), getPricing: vi.fn(), createPriceResolver: vi.fn() }));
vi.mock("@/lib/db/repos/pricingRepo.js", () => ({ getPricing, createPriceResolver }));
vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: provider => ({
    noAuth: provider !== "codex",
    refreshCredentials: async () => ({ accessToken: "renewed" }),
    execute: options => execute(provider, options),
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  recordModelOutcome: vi.fn(),
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest() {}, logRawRequest() {}, logTargetRequest() {},
    logProviderResponse() {}, logConvertedResponse() {}, logError() {},
  }),
}));

const { recordModelOutcome } = await import("@/lib/usageDb.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { handleComboChat } = await import("../../open-sse/services/combo.js");
const { transformToOllama } = await import("../../open-sse/utils/ollamaTransform.js");
const { augmentModelsWithCapacityAdapter } = await import("../../open-sse/services/capacityAdapter.js");

const log = { debug() {}, info() {}, warn() {}, error() {} };
const usage = { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 };
const completion = model => ({
  id: "chatcmpl-test", object: "chat.completion", ...(model ? { model } : {}),
  choices: [{ index: 0, message: { role: "assistant", content: "Привет" }, finish_reason: "stop" }], usage,
});
const chunk = (delta, model, finish = null) => ({
  id: "chatcmpl-test", object: "chat.completion.chunk", ...(model ? { model } : {}),
  choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage } : {}),
});
const sse = frames => frames.map(frame => typeof frame === "string"
  ? `data: ${frame}\n\n`
  : `${frame.type ? `event: ${frame.type}\n` : ""}data: ${JSON.stringify(frame)}\n\n`).join("");
const frames = text => text.split("\n").filter(line => line.startsWith("data:") && !line.includes("[DONE]"))
  .map(line => JSON.parse(line.slice(5).trim()));

function respond(payload, { format = FORMATS.OPENAI, stream = false, sentModel, split = false, holdOpen = false } = {}) {
  execute.mockImplementationOnce(async (_provider, options) => {
    const bytes = new TextEncoder().encode(stream ? payload : JSON.stringify(payload));
    const body = holdOpen ? new ReadableStream({ start(controller) { controller.enqueue(bytes); } }) : split ? new ReadableStream({
      start(controller) {
        // Split UTF-8 and JSON tokens across reads, including the model name.
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }) : bytes;
    return {
      response: new Response(body, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } }),
      responseFormat: format,
      transformedBody: { ...options.body, ...(sentModel ? { model: sentModel } : {}) },
    };
  });
}

function request({ provider = "openai-compatible-primary", model = "gpt-4o", format = FORMATS.OPENAI, stream = false, messages = [{ role: "user", content: "hello" }], providerPrefix } = {}) {
  const body = format === FORMATS.OPENAI_RESPONSES
    ? { model, input: "hello", stream }
    : { model, messages, stream, max_tokens: 32 };
  return handleChatCore({
    body, modelInfo: { provider, model },
    credentials: providerPrefix ? { providerSpecificData: { prefix: providerPrefix } } : {},
    log,
    sourceFormatOverride: format,
    clientRawRequest: { endpoint: "/v1/test", body: { ...body, model: "user-alias" }, headers: {} },
  });
}

// Резоллер-снимок в духе Phase 1: сохранённая карта цен → source "pricing",
// остальное — «цены нет». Отдельные тесты подменяют его через mockResolvedValue.
const defaultResolver = async () => {
  const prices = await getPricing();
  return (provider, id) => prices[provider]?.[id]
    ? { pricing: prices[provider][id], source: "pricing" }
    : { pricing: null, source: null };
};

beforeEach(() => {
  execute.mockReset();
  getPricing.mockReset();
  getPricing.mockResolvedValue({ "openai-compatible-primary": { "gpt-4o": { input: 2, output: 4 } } });
  createPriceResolver.mockReset();
  createPriceResolver.mockImplementation(defaultResolver);
});

describe("client response identity through chatCore", () => {
  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("reports the upstream revision for %s JSON", async format => {
    respond({ ...completion("gpt-4o-2024-08-06"), provider: "upstream-label" });
    const result = await request({ format });
    expect(result.success).toBe(true);
    const body = await result.response.json();
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(body).toMatchObject({ provider: "openai-compatible-primary", model: "gpt-4o-2024-08-06" });
  });

  it("учитывает таймаут чтения Responses один раз как 504", async () => {
    vi.useFakeTimers();
    try {
      recordModelOutcome.mockClear();
      respond('event: response.created\ndata: {"response":{"id":"test"}}\n\n', {
        format: FORMATS.OPENAI_RESPONSES, stream: true, holdOpen: true,
      });
      const pending = request({ provider: "codex", model: "gpt-5", format: FORMATS.OPENAI_RESPONSES });
      await vi.waitFor(() => expect(createPriceResolver).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toMatchObject({ success: false, status: 504 });
      expect(recordModelOutcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        provider: "codex", model: "gpt-5", status: 504, timeout: true,
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("учитывает 504 до начала потока как таймаут", async () => {
    recordModelOutcome.mockClear();
    execute.mockResolvedValueOnce({ response: Response.json({ error: { message: "Timeout" } }, { status: 504 }) });
    const result = await request({ provider: "codex", model: "gpt-5", format: FORMATS.OPENAI_RESPONSES });
    expect(result.status).toBe(504);
    expect(recordModelOutcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 504, timeout: true }));
  });

  it("после обновления токена возвращает таймаут Codex вместо прежнего 401", async () => {
    recordModelOutcome.mockClear();
    execute.mockResolvedValueOnce({ response: new Response(null, { status: 401 }) })
      .mockResolvedValueOnce({ response: Response.json({ error: { message: "Timeout" } }, { status: 504 }) });
    const result = await request({ provider: "codex", model: "gpt-5", format: FORMATS.OPENAI_RESPONSES });
    expect(execute.mock.calls.map(([, args]) => args.clientRequestedStreaming)).toEqual([false, false]);
    expect(result.status).toBe(504);
    expect(recordModelOutcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 504, timeout: true }));
  });

  it("uses the executed model when upstream omits it", async () => {
    respond(completion(), { sentModel: "deployment-model-v2" });
    const result = await request({ provider: "openai-compatible-custom", model: "configured-alias(high)" });
    expect(await result.response.json()).toMatchObject({ provider: "openai-compatible-custom", model: "deployment-model-v2" });
  });

  it("strips routing presets from the fallback model", async () => {
    respond(completion());
    const result = await request({ model: "gpt-4o(high)" });
    expect(await result.response.json()).toMatchObject({ provider: "openai-compatible-primary", model: "gpt-4o" });
  });

  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE].flatMap(format =>
    [false, true].map(stream => [format, stream])))(
    "keeps ClinePass's public model instead of its internal route for %s (stream=%s)", async (format, stream) => {
      const internalModel = "vmc/glm-5p3-contributor-fallbacks";
      respond(stream ? sse([
        chunk({ role: "assistant", content: "Привет" }, internalModel), chunk({}, internalModel, "stop"), "[DONE]",
      ]) : { success: true, data: completion(internalModel) }, { stream, split: stream });
      const result = await request({ provider: "clinepass", model: "cline-pass/glm-5.3(high)", format, stream });
      expect(result.success).toBe(true);
      expect(result.response.headers.get("x-9router-model")).toBe("cline-pass/glm-5.3");
      const text = await result.response.text();
      const events = stream ? frames(text) : [JSON.parse(text)];
      const envelopes = !stream || format === FORMATS.OPENAI ? events
        : format === FORMATS.OPENAI_RESPONSES ? events.filter(e => e.response).map(e => e.response)
          : events.filter(e => e.type === "message_start").map(e => e.message);
      expect(envelopes.length).toBeGreaterThan(0);
      for (const envelope of envelopes) expect(envelope).toMatchObject({ provider: "clinepass", model: "cline-pass/glm-5.3" });
      expect(text).toContain("Привет");
      expect(text).not.toContain(internalModel);
    });

  it.each([
    ["clinepass", "z-ai/glm-5.3-20260816"],
    ["cline", "vmc/glm-5p3-contributor-fallbacks"],
    ["openai-compatible-primary", "vmc/glm-5p3-contributor-fallbacks"],
  ])("preserves public ClinePass revisions and other providers' identity (%s, %s)", async (provider, model) => {
    respond(completion(model));
    const result = await request({ provider, model: "cline-pass/glm-5.3" });
    expect(await result.response.json()).toMatchObject({ provider, model });
  });

  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES])("preserves native Gemini modelVersion when translating to %s", async format => {
    respond({
      modelVersion: "gemini-2.5-flash-001",
      candidates: [{ content: { parts: [{ text: "Привет" }] }, finishReason: "STOP" }],
    }, { format: FORMATS.GEMINI });
    const result = await request({ provider: "gemini", model: "gemini-2.5-flash", format });
    expect(await result.response.json()).toMatchObject({ provider: "gemini", model: "gemini-2.5-flash-001" });
  });

  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("retains stream identity and content for %s", async format => {
    respond(sse([
      chunk({ role: "assistant" }, "gpt-4o-2024-08-06"),
      chunk({ content: "Привет" }), chunk({}, null, "stop"), "[DONE]",
    ]), { stream: true, split: true });
    const result = await request({ format, stream: true });
    expect(result.success).toBe(true);
    const text = await result.response.text();
    const events = frames(text);
    const envelopes = format === FORMATS.OPENAI ? events
      : format === FORMATS.OPENAI_RESPONSES ? events.filter(e => e.response).map(e => e.response)
        : events.filter(e => e.type === "message_start").map(e => e.message);
    expect(envelopes.length).toBeGreaterThan(0);
    for (const envelope of envelopes) expect(envelope).toMatchObject({ provider: "openai-compatible-primary", model: "gpt-4o-2024-08-06" });
    expect(text).toContain("Привет");
    if (format === FORMATS.OPENAI_RESPONSES) expect(events.some(e => e.type === "response.completed")).toBe(true);
  });

  it("fills in missing model on every passthrough chunk, including an unterminated tail", async () => {
    respond(sse([chunk({ role: "assistant" }), chunk({ content: "Привет" }), chunk({}, null, "stop")]).trimEnd(),
      { stream: true, sentModel: "actual-model" });
    const result = await request({ stream: true });
    const text = await result.response.text();
    for (const event of frames(text)) expect(event).toMatchObject({ provider: "openai-compatible-primary", model: "actual-model" });
    expect(text).toContain("[DONE]");
  });

  it("keeps upstream identity across Claude-to-Chat translation", async () => {
    respond(sse([
      { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-revision", content: [], usage: { input_tokens: 8, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Привет" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]), { format: FORMATS.CLAUDE, stream: true });
    const result = await request({ provider: "anthropic-compatible-test", model: "claude-alias", stream: true });
    const events = frames(await result.response.text());
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event).toMatchObject({ provider: "anthropic-compatible-test", model: "claude-revision" });
  });

  it("uses a model reported after the first frame when collecting forced Chat SSE", async () => {
    respond(sse([chunk({ role: "assistant" }), chunk({ content: "Привет" }, "actual-model"), chunk({}, null, "stop"), "[DONE]"]), { stream: true });
    const result = await request({ provider: "github", model: "gpt-4o", format: FORMATS.OPENAI_RESPONSES });
    expect(await result.response.json()).toMatchObject({ provider: "github", model: "actual-model", object: "response" });
  });

  it.each([false, true])("preserves native Responses identity (stream=%s)", async stream => {
    respond(sse([
      { type: "response.created", response: { id: "resp_test", object: "response", model: "gpt-revision", status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Привет" }] } },
      { type: "response.completed", response: { id: "resp_test", object: "response", status: "completed", usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } } },
    ]), { format: FORMATS.OPENAI_RESPONSES, stream: true });
    const result = await request({ provider: "codex", model: "gpt-5.6-terra", format: FORMATS.OPENAI_RESPONSES, stream });
    expect(result.success).toBe(true);
    if (stream) {
      const envelopes = frames(await result.response.text()).filter(e => e.response).map(e => e.response);
      expect(envelopes).toHaveLength(2);
      for (const envelope of envelopes) expect(envelope).toMatchObject({ provider: "codex", model: "gpt-revision" });
    } else {
      expect(await result.response.json()).toMatchObject({ provider: "codex", model: "gpt-revision", status: "completed" });
    }
  });

  it("does not change tool arguments containing provider/model properties", async () => {
    const args = JSON.stringify({ provider: "user-supplied", model: "user-data" });
    const body = completion("actual-model");
    body.choices[0] = { index: 0, finish_reason: "tool_calls", message: {
      role: "assistant", content: null,
      tool_calls: [{ id: "call_test", type: "function", function: { name: "lookup", arguments: args } }],
    } };
    respond(body);
    const result = await request({ format: FORMATS.OPENAI_RESPONSES });
    const output = await result.response.json();
    expect(output).toMatchObject({ provider: "openai-compatible-primary", model: "actual-model" });
    expect(output.output.find(item => item.type === "function_call").arguments).toBe(args);
  });

  it("reports identity on native Responses compaction without touching encrypted state", async () => {
    const output = [{ type: "compaction", encrypted_content: "opaque-provider-state" }];
    respond({ object: "response.compaction", model: "gpt-compaction-revision", output }, { format: FORMATS.OPENAI_RESPONSES });
    const result = await request({ provider: "openai-compatible-compaction", format: FORMATS.OPENAI_RESPONSES });
    expect(result.success).toBe(true);
    expect(await result.response.json()).toMatchObject({ provider: "openai-compatible-compaction", model: "gpt-compaction-revision", object: "response.compaction", output });
  });

  it("preserves identity through the native Ollama facade and its terminal records", async () => {
    respond(sse([chunk({ content: "Привет" }, "actual-model"), chunk({}, null, "stop"), "[DONE]"]), { stream: true });
    const result = await request({ stream: true });
    const text = await transformToOllama(result.response, "user-alias").text();
    const records = text.trim().split("\n").map(line => JSON.parse(line));
    expect(records.some(record => record.message.content === "Привет")).toBe(true);
    expect(records.some(record => record.done)).toBe(true);
    for (const record of records) expect(record).toMatchObject({ provider: "openai-compatible-primary", model: "actual-model" });
  });

  it.each([false, true])("reports the successful Combo fallback (stream=%s)", async stream => {
    execute.mockResolvedValueOnce({ response: new Response("unavailable", { status: 503 }) });
    respond(stream ? sse([chunk({ content: "Привет" }, "fallback-revision"), chunk({}, null, "stop"), "[DONE]"])
      : completion("fallback-revision"), { stream });
    const result = await handleComboChat({
      body: { model: "Coding", stream }, models: ["openai/primary", "openai-compatible-backup/fallback"],
      log, comboName: "Coding", skipCooldown: true,
      handleSingleModel: async (_body, modelStr) => {
        const [provider, model] = modelStr.split("/");
        return (await request({ provider, model, stream })).response;
      },
    });
    const envelopes = stream ? frames(await result.text()) : [await result.json()];
    expect(execute).toHaveBeenCalledTimes(2);
    for (const envelope of envelopes) expect(envelope).toMatchObject({ provider: "openai-compatible-backup", model: "fallback-revision" });
  });

  it.each([false, true])("keeps the successful ClinePass Combo member's public model (stream=%s)", async stream => {
    execute.mockResolvedValueOnce({ response: new Response("unavailable", { status: 503 }) });
    const internalModel = "vmc/glm-5p3-contributor-fallbacks";
    respond(stream ? sse([chunk({ content: "Привет" }, internalModel), chunk({}, internalModel, "stop"), "[DONE]"])
      : completion(internalModel), { stream });
    const result = await handleComboChat({
      body: { model: "Coding", stream }, models: ["openai/primary", "clinepass/cline-pass/glm-5.3"],
      log, comboName: "Coding", skipCooldown: true,
      handleSingleModel: async (_body, modelStr) => {
        const slash = modelStr.indexOf("/");
        return (await request({ provider: modelStr.slice(0, slash), model: modelStr.slice(slash + 1), stream })).response;
      },
    });
    const envelopes = stream ? frames(await result.text()) : [await result.json()];
    expect(execute).toHaveBeenCalledTimes(2);
    expect(envelopes.length).toBeGreaterThan(0);
    for (const envelope of envelopes) expect(envelope).toMatchObject({ provider: "clinepass", model: "cline-pass/glm-5.3" });
  });

  it.each([false, true])("reports the model actually selected for vision (capacity adapter=%s)", async useAdapter => {
    const body = { model: "VisionCombo", stream: true, messages: [{ role: "user", content: [
      { type: "text", text: "Describe this image" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
    ] }] };
    const models = useAdapter
      ? augmentModelsWithCapacityAdapter(["deepseek/deepseek-chat"], new Set(["vision"]), {
        capacityAdapter: { vision: { enabled: true, models: ["openai/gpt-4o"] } },
      })
      : ["deepseek/deepseek-chat", "openai/gpt-4o"];
    respond(sse([chunk({ content: "An image" }, "gpt-4o-vision-revision"), chunk({}, null, "stop"), "[DONE]"]), { stream: true });
    const result = await handleComboChat({
      body, models, log, comboName: "VisionCombo", skipCooldown: true,
      handleSingleModel: async (b, modelStr) => {
        const [provider, model] = modelStr.split("/");
        return (await request({ provider, model, stream: true, messages: b.messages })).response;
      },
    });
    const events = frames(await result.text());
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event).toMatchObject({ provider: "openai", model: "gpt-4o-vision-revision" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toBe("openai");
    expect(execute.mock.calls[0][1].body.messages[0].content).toContainEqual(body.messages[0].content[1]);
  });

  it("does not claim an executed model on an upstream error", async () => {
    execute.mockResolvedValueOnce({ response: new Response("unavailable", { status: 503 }) });
    const result = await request();
    expect(result.success).toBe(false);
    const body = await result.response.json();
    expect(body).not.toHaveProperty("provider");
    expect(body).not.toHaveProperty("model");
  });
});


describe("client-visible cost and headers", () => {
  it.each(["stop", "tool_calls"])("keeps Cline's late usage trailer without replaying its %s finish", async finish => {
    const { saveRequestUsage } = await import("@/lib/usageDb.js");
    saveRequestUsage.mockClear();
    const firstFinish = chunk({}, "z-ai/glm-5.3-flash", finish);
    delete firstFinish.usage;
    const actualUsage = {
      prompt_tokens: 20, completion_tokens: 7, total_tokens: 27,
      prompt_tokens_details: { cached_tokens: 16 },
      completion_tokens_details: { reasoning_tokens: 3 }, cost: 0.001043,
    };
    const delta = finish === "tool_calls"
      ? { tool_calls: [{ index: 0, id: "call_info", type: "function", function: { name: "info", arguments: "{}" } }] }
      : { content: "hello" };
    respond(sse([
      chunk(delta, "z-ai/glm-5.3-flash"), firstFinish,
      { ...chunk({}, "z-ai/glm-5.3-flash", finish), usage: actualUsage }, "[DONE]",
    ]), { stream: true, split: true });
    // Make the early estimate much larger than the real upstream prompt count.
    const result = await request({ provider: "clinepass", model: "cline-pass/glm-5.3-flash", stream: true,
      messages: [{ role: "user", content: "long context ".repeat(1000) }] });
    const events = frames(await result.response.text());
    expect(events.flatMap(e => e.choices || []).filter(c => c.finish_reason)).toHaveLength(1);
    expect(events.flatMap(e => e.choices || []).filter(c => c.delta?.tool_calls)).toHaveLength(finish === "tool_calls" ? 1 : 0);
    const trailer = events.findLast(e => e.usage);
    expect(trailer).toMatchObject({ provider: "clinepass", model: "z-ai/glm-5.3-flash", choices: [] });
    expect(trailer.usage).toMatchObject({
      completion_tokens: 7, cost: 0.001043,
      prompt_tokens_details: { cached_tokens: 16 },
      completion_tokens_details: { reasoning_tokens: 3 },
      cost_details: { source: "provider", estimated: false },
    });
    expect(trailer.usage).not.toHaveProperty("estimated", true);
    expect(saveRequestUsage).toHaveBeenCalledTimes(1);
    expect(saveRequestUsage.mock.calls[0][0].tokens).toMatchObject({
      prompt_tokens: 20, completion_tokens: 7, total_tokens: 27,
      cached_tokens: 16, reasoning_tokens: 3, cost: 0.001043,
      cost_details: { source: "provider", estimated: false },
    });
    expect(saveRequestUsage.mock.calls[0][0].tokens).not.toHaveProperty("estimated", true);
  });
  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("persists native Claude usage once when a client cancels at the terminal (%s)", async format => {
    const { saveRequestUsage } = await import("@/lib/usageDb.js");
    saveRequestUsage.mockClear();
    respond(sse([
      { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5.5", content: [], usage: { input_tokens: 8, output_tokens: 0, cost: 0.0123 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]), { format: FORMATS.CLAUDE, stream: true, holdOpen: true });
    const result = await request({ provider: "anthropic-compatible-test", model: "claude-haiku-5.5", format, stream: true });
    const reader = result.response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!/data: \[DONE\]|"type":"message_stop"|"type":"response.completed"|"finish_reason":"stop"/.test(text)) {
      const next = await reader.read();
      expect(next.done).toBe(false);
      text += decoder.decode(next.value, { stream: true });
    }
    await reader.cancel();
    expect(saveRequestUsage).toHaveBeenCalledTimes(1);
    expect(saveRequestUsage.mock.calls[0][0].tokens).toMatchObject({ prompt_tokens: 8, completion_tokens: 2, cost: 0.0123 });
  });
  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("persists the quoted cost once before a Combo client cancels at the Chat terminal (%s)", async format => {
    const { saveRequestUsage } = await import("@/lib/usageDb.js");
    saveRequestUsage.mockClear();
    const tail = { ...chunk({}, "gpt-4o", "stop"), usage: { ...usage, cost: 0.0123 } };
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true, holdOpen: true });
    const result = await request({ format, stream: true });
    const reader = result.response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!/data: \[DONE\]|"type":"message_stop"|"type":"response.completed"/.test(text)) {
      const next = await reader.read();
      expect(next.done).toBe(false);
      text += decoder.decode(next.value, { stream: true });
    }
    await reader.cancel();
    expect(saveRequestUsage).toHaveBeenCalledTimes(1);
    expect(saveRequestUsage.mock.calls[0][0].tokens).toMatchObject({ cost: 0.0123, cost_details: { source: "provider", estimated: false } });
  });
  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("keeps JSON and provider cost when a forced-stream provider returns JSON (%s)", async format => {
    respond({ ...completion("gpt-4o-revision"), usage: { ...usage, cost: 0.0123 } });
    const result = await request({ provider: "openai", format });
    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    const payload = await result.response.json();
    expect(payload).toMatchObject({ provider: "openai", model: "gpt-4o-revision" });
    expect(payload.usage).toMatchObject({ cost: 0.0123, cost_details: { source: "provider", estimated: false } });
    expect(Number(result.response.headers.get("x-9router-cost"))).toBeCloseTo(0.0123, 12);
  });
  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("JSON %s uses saved prices and raw counts before the context buffer", async format => {
    respond(completion("gpt-4o"));
    const result = await request({ format });
    const payload = await result.response.json();
    expect(payload.usage.cost).toBeCloseTo(0.000024, 12);
    expect(payload.usage.cost_details).toMatchObject({ currency: "USD", source: "pricing", estimated: true });
    expect(result.response.headers.get("x-9router-provider")).toBe("openai-compatible-primary");
    expect(result.response.headers.get("x-9router-model")).toBe("gpt-4o");
    expect(Number(result.response.headers.get("x-9router-cost"))).toBeCloseTo(payload.usage.cost, 12);
  });
  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])("SSE %s retains cost after filtering and translation", async format => {
    respond(sse([chunk({ role: "assistant" }, "gpt-4o"), chunk({ content: "hello" }), chunk({}, null, "stop"), "[DONE]"]), { stream: true });
    const result = await request({ format, stream: true });
    const events = frames(await result.response.text());
    const priced = events.map(e => e.response || e.message || e).filter(e => e.usage?.cost !== undefined);
    expect(priced.length).toBeGreaterThan(0);
    expect(priced.at(-1).usage.cost).toBeCloseTo(0.000024, 12);
    expect(priced.at(-1)).toMatchObject({ provider: "openai-compatible-primary", model: "gpt-4o" });
  });
  it("preserves provider-reported pricing across the lossy JSON translator", async () => {
    respond({ ...completion("gpt-4o"), usage: { ...usage, cost: 0.123, cost_details: { upstream_inference_cost: 0.1 } } });
    const result = await request({ format: FORMATS.OPENAI_RESPONSES });
    expect((await result.response.json()).usage).toMatchObject({ cost: 0.123, cost_details: { source: "provider", estimated: false, upstream_inference_cost: 0.1 } });
  });
  it.each([FORMATS.OPENAI, FORMATS.CLAUDE])("prices the estimated usage by saved rates without the context buffer (%s)", async format => {
    const tail = chunk({}, "gpt-4o", "stop");
    delete tail.usage;
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ format, stream: true });
    const events = frames(await result.response.text());
    const terminal = events.findLast(event => event.usage);
    const billable = {
      prompt_tokens: (terminal.usage.prompt_tokens ?? terminal.usage.input_tokens) - 2000,
      completion_tokens: terminal.usage.completion_tokens ?? terminal.usage.output_tokens,
    };
    expect(terminal.usage.estimated).toBe(true);
    expect(terminal.usage.cost).toBeCloseTo(billable.prompt_tokens * 2 / 1e6 + billable.completion_tokens * 4 / 1e6, 12);
    expect(terminal.usage.cost_details).toMatchObject({ source: "pricing", estimated: true });
    expect(terminal.usage.cost_details.billable_tokens)
      .toMatchObject({ prompt_tokens: billable.prompt_tokens, completion_tokens: billable.completion_tokens });
  });
  it.each([FORMATS.OPENAI, FORMATS.CLAUDE])("keeps the estimated usage unpriced when the model has no rate (%s)", async format => {
    const tail = chunk({}, "gpt-4o", "stop");
    delete tail.usage;
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ provider: "clinepass", model: "cline-pass/gpt-4o", format, stream: true });
    const events = frames(await result.response.text());
    const terminal = events.findLast(event => event.usage);
    expect(terminal?.usage).toMatchObject({ cost: null, cost_details: { source: "unavailable", estimated: false } });
  });
  it.each([FORMATS.OPENAI, FORMATS.CLAUDE])("prices the estimate when upstream sends zeroed usage placeholders (%s)", async format => {
    const tail = { ...chunk({}, "gpt-4o", "stop"), usage: { prompt_tokens: 0, completion_tokens: 0 } };
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ format, stream: true });
    const events = frames(await result.response.text());
    const terminal = events.findLast(event => event.usage);
    expect(terminal.usage.estimated).toBe(true);
    expect(terminal.usage.cost).toBeGreaterThan(0);
    expect(terminal.usage.cost_details).toMatchObject({ source: "pricing", estimated: true });
  });
  it.each([FORMATS.OPENAI, FORMATS.CLAUDE])("charges an upstream estimate on its own numbers without stripping the buffer (%s)", async format => {
    const tail = { ...chunk({}, "gpt-4o", "stop"), usage: { prompt_tokens: 37, completion_tokens: 5, estimated: true } };
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ format, stream: true });
    const events = frames(await result.response.text());
    const terminal = events.findLast(event => event.usage);
    expect(terminal.usage.cost).toBeCloseTo(37 * 2 / 1e6 + 5 * 4 / 1e6, 12);
    expect(terminal.usage.cost_details).toMatchObject({ source: "pricing", estimated: true, billable_tokens: { prompt_tokens: 37, completion_tokens: 5 } });
  });
  it("exposes the node prefix as provider in SSE frames and headers", async () => {
    respond(sse([chunk({ role: "assistant" }, "gpt-4o"), chunk({ content: "hello" }), chunk({}, null, "stop"), "[DONE]"]), { stream: true, split: true });
    const result = await request({ stream: true, providerPrefix: "relayfast" });
    expect(result.response.headers.get("x-9router-provider")).toBe("relayfast");
    const events = frames(await result.response.text());
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event).toMatchObject({ provider: "relayfast" });
  });
  it("exposes the node prefix in the Claude stream and keeps the internal id without a prefix", async () => {
    respond(sse([chunk({ role: "assistant" }, "gpt-4o"), chunk({ content: "hello" }), chunk({}, null, "stop"), "[DONE]"]), { stream: true, split: true });
    const labelled = await request({ format: FORMATS.CLAUDE, stream: true, providerPrefix: "relayfast" });
    expect(labelled.response.headers.get("x-9router-provider")).toBe("relayfast");
    // У message_start провайдер живёт в message (как и сегодня через responseEnvelope).
    const envelopes = frames(await labelled.response.text())
      .filter(e => e.type === "message_start" || e.type === "message_delta")
      .map(e => e.type === "message_start" ? e.message : e);
    expect(envelopes.length).toBeGreaterThan(0);
    for (const envelope of envelopes) expect(envelope).toMatchObject({ provider: "relayfast" });

    respond(sse([chunk({ role: "assistant" }, "gpt-4o"), chunk({ content: "hello" }), chunk({}, null, "stop"), "[DONE]"]), { stream: true, split: true });
    const plain = await request({ format: FORMATS.CLAUDE, stream: true });
    const plainEnvelopes = frames(await plain.response.text())
      .filter(e => e.type === "message_start" || e.type === "message_delta")
      .map(e => e.type === "message_start" ? e.message : e);
    for (const envelope of plainEnvelopes) expect(envelope).toMatchObject({ provider: "openai-compatible-primary" });
  });
  it("exposes the node prefix in the JSON body and provider header", async () => {
    respond(completion("gpt-4o"));
    const result = await request({ providerPrefix: "relayfast" });
    const body = await result.response.json();
    expect(body).toMatchObject({ provider: "relayfast", model: "gpt-4o" });
    expect(result.response.headers.get("x-9router-provider")).toBe("relayfast");
  });
  it("falls back to models.dev pricing with an explicit source", async () => {
    // createPriceResolver отдаёт СИНХРОННЫЙ резоллер-снимок (контракт Phase 1).
    createPriceResolver.mockResolvedValueOnce(() => ({ pricing: { input: 0.5, output: 2 }, source: "models.dev" }));
    const tail = chunk({}, "gpt-4o", "stop");
    delete tail.usage;
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ stream: true });
    const events = frames(await result.response.text());
    const terminal = events.findLast(event => event.usage);
    expect(terminal.usage.estimated).toBe(true);
    expect(terminal.usage.cost_details).toMatchObject({ source: "models.dev", estimated: true });
    const billable = { prompt_tokens: terminal.usage.prompt_tokens - 2000, completion_tokens: terminal.usage.completion_tokens };
    expect(terminal.usage.cost).toBeCloseTo(billable.prompt_tokens * 0.5 / 1e6 + billable.completion_tokens * 2 / 1e6, 12);
  });
  it("keeps source pricing when the resolver has an owned rate", async () => {
    const tail = chunk({}, "gpt-4o", "stop");
    delete tail.usage;
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ stream: true });
    const events = frames(await result.response.text());
    const terminal = events.findLast(event => event.usage);
    expect(terminal.usage.cost_details.source).toBe("pricing");
    expect(terminal.usage.estimated).toBe(true);
  });
  it("logs the estimated cost for a trailer-less stream", async () => {
    const { saveRequestUsage } = await import("@/lib/usageDb.js");
    saveRequestUsage.mockClear();
    const tail = chunk({}, "gpt-4o", "stop");
    delete tail.usage;
    respond(sse([chunk({ content: "hello" }, "gpt-4o"), tail, "[DONE]"]), { stream: true });
    const result = await request({ stream: true });
    await result.response.text();
    expect(saveRequestUsage).toHaveBeenCalledTimes(1);
    const tokens = saveRequestUsage.mock.calls[0][0].tokens;
    expect(typeof tokens.cost).toBe("number");
    expect(tokens.cost).toBeGreaterThan(0);
    expect(tokens.cost_details).toMatchObject({ source: "pricing", estimated: true });
  });
  it("keeps cache, reasoning details and the provider bill through forced Responses SSE-to-JSON", async () => {
    respond(sse([
      { type: "response.created", response: { id: "r", model: "gpt-4o", object: "response", output: [] } },
      { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } },
      { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 8, output_tokens: 2, input_tokens_details: { cached_tokens: 6 }, output_tokens_details: { reasoning_tokens: 1 }, cost: 0.07 } } },
    ]), { stream: true, format: FORMATS.OPENAI_RESPONSES });
    const result = await request({ provider: "codex", format: FORMATS.OPENAI_RESPONSES });
    expect((await result.response.json()).usage).toMatchObject({ cost: 0.07, input_tokens_details: { cached_tokens: 6 }, output_tokens_details: { reasoning_tokens: 1 } });
  });
});
