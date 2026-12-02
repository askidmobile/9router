// FR-010: Claude-клиент (sourceFormat = CLAUDE) получает реальный usage
// апстрима в финальном message_delta, когда OpenAI-совместимый апстрим шлёт
// usage отдельным кадром-трейлером {"choices":[],"usage":{...}} ПОСЛЕ
// finish-кадра.
//
// До правки openai-to-claude.js отбрасывал кадр без choices[0], поэтому
// терминал уходил с нашей оценкой (estimated: true, вход +2000 буфера), а
// реальный usage до клиента не доходил (только в журнал через mergeUsage).
// Теперь маркер завершения finish-кадра держится короткое окно
// (PENDING_COMPLETION_FLUSH_MS): содержимое кадра уходит сразу, терминал —
// при появлении трейлера, по [DONE]/EOF/таймеру/ошибке, как раньше по оценке.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
}));

import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { createResponseMetadata } from "../../open-sse/utils/responseMetadata.js";

const enc = new TextEncoder();
const DONE = "data: [DONE]\n\n";
const sse = (data) => `data: ${JSON.stringify(data)}\n\n`;

const contentChunk = (text) => ({ id: "chatcmpl-1", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
const finishChunk = () => ({ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
const finishWithUsage = () => ({
  id: "chatcmpl-1",
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127, prompt_tokens_details: { cached_tokens: 40 } },
});
const usageTrailer = () => ({
  id: "chatcmpl-1",
  choices: [],
  usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127, prompt_tokens_details: { cached_tokens: 40 } },
});
// Нулевая заглушка usage (так отвечает, например, Nebius без include_usage):
// трейлер есть, счётчиков в нём нет.
const zeroTrailer = () => ({
  id: "chatcmpl-1",
  choices: [],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
});
const toolCallChunk = () => ({
  id: "chatcmpl-1",
  choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "exec", arguments: "" } }] }, finish_reason: null }],
});

// sink.text — то, что клиент уже получил (для проверок «до трейлера»).
async function readAll(reader, sink = null) {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (sink) sink.text = text;
  }
  const full = text + decoder.decode();
  if (sink) sink.text = full;
  return full;
}

function claudeEvents(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const raw = line.slice(6).trim();
    if (!raw || raw === "[DONE]") continue;
    try { out.push(JSON.parse(raw)); } catch { /* не JSON */ }
  }
  return out;
}

function eventTypes(events) {
  return events.map((e) => e.type);
}

// id сообщения рождается от Date.now() — нормализуем для побайтовых сравнений.
const normalizeMsgId = (text) => text.replace(/"id":"msg_\d+"/, '"id":"msg_x"');
// created_at у Responses — Date.now()/1000, тоже нормализуем.
const normalizeCreatedAt = (text) => text.replaceAll(/"created_at":\d+/g, '"created_at":0');

async function startStream({ targetFormat = FORMATS.OPENAI, sourceFormat = FORMATS.CLAUDE, responseMetadata, passthrough = false, onCut = null, body = { model: "test-model" } } = {}) {
  let source;
  const input = new ReadableStream({ start(c) { source = c; } });
  const completions = [];
  const onComplete = vi.fn((_payload, usage) => { completions.push(usage); });
  const stream = passthrough
    ? createPassthroughStreamWithLogger(null, null, null, "conn", body, onComplete)
    : createSSETransformStreamWithLogger(
        targetFormat, sourceFormat, null, null, null, "test-model", "conn", body,
        onComplete, null, null, null, null, null, responseMetadata, onCut,
      );
  const reader = input.pipeThrough(stream).getReader();
  // Фоновый дренаж с первого кадра: без ожидающего read() pipe упирается в
  // backpressure readable и кадры не доходят до transform между advance.
  const received = { text: "" };
  const textPromise = readAll(reader, received);
  const send = (frame) => { source.enqueue(enc.encode(typeof frame === "string" ? frame : sse(frame))); };
  return { source, reader, send, completions, onComplete, textPromise, received };
}

// Прогон кадров с микроtask-паузами между ними (как в watchdog-харнессе).
async function pump({ send, source }, frames) {
  for (const frame of frames) {
    send(frame);
    await vi.advanceTimersByTimeAsync(20);
  }
  return async (close = true) => {
    if (close) source.close();
  };
}

const withFakeTimers = async (fn) => {
  vi.useFakeTimers();
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
};

// Общие проверки «терминал с реальным usage пришёл ровно один». Клиентский
// usage — как во всех транслируемых ответах: реальный вход + буфер контекста
// 2000 (80 + 2000); оценка отсутствует.
function expectRealTerminal(text, { inputTokens = 2080, outputTokens = 7 } = {}) {
  const events = claudeEvents(text);
  const deltas = events.filter((e) => e.type === "message_delta");
  const stops = events.filter((e) => e.type === "message_stop");
  expect(deltas, "ровно один message_delta").toHaveLength(1);
  expect(stops, "ровно один message_stop").toHaveLength(1);
  expect(eventTypes(events)[events.length - 1]).toBe("message_stop");
  const usage = deltas[0].usage;
  expect(usage.input_tokens).toBe(inputTokens);
  expect(usage.output_tokens).toBe(outputTokens);
  expect(usage.cache_read_input_tokens).toBe(40);
  expect(usage.estimated).toBeUndefined();
  // Контент уходит раньше терминала.
  const lines = text.split("\n");
  const textIdx = lines.findIndex((l) => l.includes("text_delta"));
  const deltaIdx = lines.findIndex((l) => l.includes('"type":"message_delta"'));
  expect(textIdx).toBeGreaterThanOrEqual(0);
  expect(deltaIdx).toBeGreaterThan(textIdx);
  return events;
}

function expectEstimatedTerminal(text) {
  const events = claudeEvents(text);
  const deltas = events.filter((e) => e.type === "message_delta");
  const stops = events.filter((e) => e.type === "message_stop");
  expect(deltas, "ровно один message_delta").toHaveLength(1);
  expect(stops, "ровно один message_stop").toHaveLength(1);
  expect(eventTypes(events)[events.length - 1]).toBe("message_stop");
  expect(deltas[0].usage.estimated).toBe(true);
  return events;
}

describe("FR-010: usage-трейлер после finish для пары openai -> claude", () => {
  it("1. трейлер после finish: терминал с реальным usage, оценка не вставляется", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), usageTrailer(), DONE]);
      await close();
      const text = await stream.textPromise;

      expectRealTerminal(text);
      // Таймер удержания снят выпуском.
      expect(vi.getTimerCount()).toBe(0);
      // Журнал и onStreamComplete: сырые токены апстрима, без буфера.
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
      expect(stream.completions[0].prompt_tokens).toBe(120);
      expect(stream.completions[0].completion_tokens).toBe(7);
      expect(stream.completions[0].estimated).toBeUndefined();
    });
  });

  it("2. с estimateCost стоимость считается по реальным токенам (120 и 7, без буфера)", async () => {
    await withFakeTimers(async () => {
      const responseMetadata = createResponseMetadata({
        provider: "test", model: "m", estimateCost: true, resolvePricing: () => ({ input: 2, output: 4 }),
      });
      const stream = await startStream({ responseMetadata });
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), usageTrailer(), DONE]);
      await close();
      const text = await stream.textPromise;

      const events = expectRealTerminal(text);
      const usage = events.find((e) => e.type === "message_delta").usage;
      // (120 * 2 + 7 * 4) / 1e6 — по сырым токенам апстрима.
      expect(typeof usage.cost).toBe("number");
      expect(usage.cost).toBeCloseTo((120 * 2 + 7 * 4) / 1e6, 12);
      // Клиент не видит нашу оценку: estimated на уровне usage отсутствует.
      expect(usage.estimated).toBeUndefined();
      // Тариф — свой резолвер, не fallback models.dev.
      expect(usage.cost_details?.source).toBe("pricing");
      // cost_details.estimated в этом репозитории — маркер «стоимость
      // посчитана по токенам» (calculateResponseCost), он ставится и для
      // реального usage; признак оценки проверяется по usage.estimated.
      expect(stream.completions[0].prompt_tokens).toBe(120);
    });
  });

  it("3. [DONE] без трейлера: один терминал с оценкой", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), DONE]);
      await close();
      const text = await stream.textPromise;

      expectEstimatedTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
      expect(stream.completions[0].estimated).toBe(true);
    });
  });

  it("4. EOF без [DONE] и без трейлера: один терминал с оценкой", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      await close();
      const text = await stream.textPromise;

      expectEstimatedTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  it("5. трейлер в хвосте без завершающего \\n: реальный usage", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      // Хвост без \n: трейлер дойдёт только через flush().
      stream.send("data: " + JSON.stringify(usageTrailer()));
      await close();
      const text = await stream.textPromise;

      expectRealTerminal(text);
      expect(stream.completions[0].prompt_tokens).toBe(120);
      expect(stream.completions[0].completion_tokens).toBe(7);
    });
  });

  it("5b. трейлер с нулевыми счётчиками: терминал с оценкой, а не с нулями", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), zeroTrailer(), DONE]);
      await close();
      const text = await stream.textPromise;

      expectEstimatedTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
      expect(stream.completions[0].estimated).toBe(true);
    });
  });

  it("6. таймер окна: терминал с оценкой, поток закрыт, поздние кадры молчат", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      await close(false); // апстрим молчит: ни трейлера, ни [DONE]

      await vi.advanceTimersByTimeAsync(3000);
      const text = await stream.textPromise;
      expectEstimatedTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
      // Reader завершён: terminate() по таймеру закрыл readable штатно.
      const tail = await readAll(stream.reader);
      expect(tail).toBe("");
      // Поздние кадры не должны ничего эмитить (источник уже отменён каскадом).
      expect(() => stream.send(contentChunk("late"))).toThrow();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await readAll(stream.reader)).toBe("");
      // Таймер удержания выпущен и снят.
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("7. кадр error в окне удержания: терминал с оценкой и без event: error", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      stream.send({ error: { message: "x" } });
      await vi.advanceTimersByTimeAsync(20);
      await close();
      const text = await stream.textPromise;

      expectEstimatedTerminal(text);
      expect(text).not.toContain('"error"');
      expect(text).not.toContain("event: error");
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("8. транспортная ошибка апстрима после finish: без unhandled rejection и лишнего терминала", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      await close(false);
      stream.source.error(new Error("ECONNRESET"));

      await expect(stream.textPromise).rejects.toThrow("ECONNRESET");
      // Окно удержания истекает: release не может эмить в ошибленный поток,
      // но не должен оставить unhandled rejection.
      await vi.advanceTimersByTimeAsync(3100);
      expect(stream.onComplete).toHaveBeenCalledTimes(0);
    });
  });

  it("9. отмена клиента в окне: таймер снят, после отмены ничего не эмитится", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      await close(false);

      await stream.reader.cancel();
      expect(vi.getTimerCount()).toBe(0);
      // Дренаж закрылся вместе с потоком: терминала в выданных байтах нет.
      expect(await stream.textPromise).not.toContain("message_stop");
      expect(stream.onComplete).toHaveBeenCalledTimes(0);
    });
  });

  it("10. повторный finish после трейлера: всё ещё ровно один терминал", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), usageTrailer(), finishChunk(), DONE]);
      await close();
      const text = await stream.textPromise;

      expectRealTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  // Хвост без \n идёт не через transform, а через flush(): повторный finish
  // в нём не должен становиться вторым терминалом.
  it("10b. повторный finish в хвосте без \\n после трейлера: один терминал", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), usageTrailer()]);
      stream.send("data: " + JSON.stringify(finishChunk()));
      await close();
      const text = await stream.textPromise;

      expectRealTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  it("10c. повторный finish в хвосте без \\n до трейлера: один терминал с оценкой", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishChunk()]);
      stream.send("data: " + JSON.stringify(finishChunk()));
      await close();
      const text = await stream.textPromise;

      expectEstimatedTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  it("11. finish-кадр с текстом и аргументами tool-call: каждый фрагмент ровно один раз", async () => {
    await withFakeTimers(async () => {
      const finishWithPayload = {
        id: "chatcmpl-1",
        choices: [{
          index: 0,
          delta: { content: " tail", tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] },
          finish_reason: "stop",
        }],
      };
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("Hello"), toolCallChunk(), finishWithPayload, DONE]);
      await close();
      const text = await stream.textPromise;

      const events = claudeEvents(text);
      const texts = events.filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
        .map((e) => e.delta.text).join("");
      expect(texts).toBe("Hello tail");
      const args = events.filter((e) => e.type === "content_block_delta" && e.delta?.type === "input_json_delta")
        .map((e) => e.delta.partial_json).join("");
      expect(args).toBe('{"a":1}');
      expectEstimatedTerminal(text);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  // Удерживается только пара message_delta / message_stop: закрытие блоков и
  // аргументы tool-call уходят клиенту сразу, не ждут трейлер.
  it("11b. аргументы tool-call закрывающего кадра уходят до трейлера", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const toolFinish = {
        id: "chatcmpl-1",
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }],
      };
      const close = await pump(stream, [toolCallChunk(), toolFinish]);

      const soFar = stream.received.text;
      expect(soFar).toContain('"type":"input_json_delta"');
      expect(soFar).toContain('"type":"content_block_stop"');
      expect(soFar).not.toContain('"type":"message_delta"');
      expect(soFar).not.toContain('"type":"message_stop"');

      await pump(stream, [usageTrailer(), DONE]);
      await close();
      const text = await stream.textPromise;
      const events = claudeEvents(text);
      const args = events.filter((e) => e.delta?.type === "input_json_delta").map((e) => e.delta.partial_json).join("");
      expect(args).toBe('{"a":1}');
      expect(events.filter((e) => e.type === "content_block_stop")).toHaveLength(1);
      const terminal = events.find((e) => e.type === "message_delta");
      expect(terminal.delta.stop_reason).toBe("tool_use");
      expect(terminal.usage.input_tokens).toBe(2080);
      expect(events.filter((e) => e.type === "message_stop")).toHaveLength(1);
    });
  });

  it("14. ответ только с tool-call и нулевым трейлером: оценка у клиента и в журнале, а не нули", async () => {
    await withFakeTimers(async () => {
      const body = { model: "test-model", messages: [{ role: "user", content: "x".repeat(4000) }] };
      const stream = await startStream({ body });
      const toolFinish = {
        id: "chatcmpl-1",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      };
      const close = await pump(stream, [toolCallChunk(), toolFinish, zeroTrailer(), DONE]);
      await close();

      const events = claudeEvents(await stream.textPromise);
      const usage = events.find((e) => e.type === "message_delta").usage;
      expect(usage.estimated).toBe(true);
      expect(usage.input_tokens).toBeGreaterThan(2000);
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
      expect(stream.completions[0].estimated).toBe(true);
      // Оценка для Claude-формата — в полях input_tokens/output_tokens.
      expect(stream.completions[0].input_tokens).toBeGreaterThan(0);
    });
  });

  it("15. кадры после выпущенного терминала не дают второго терминала и среза по повторам", async () => {
    await withFakeTimers(async () => {
      const onCut = vi.fn();
      const stream = await startStream({ onCut });
      const close = await pump(stream, [contentChunk("hi"), finishChunk(), usageTrailer()]);
      // Испорченный апстрим после ответа сыплет повторяющийся текст и ещё один finish.
      const repeated = { id: "chatcmpl-1", choices: [{ index: 0, delta: { content: "x".repeat(80) }, finish_reason: null }] };
      await pump(stream, [...Array.from({ length: 40 }, () => repeated), finishChunk(), DONE]);
      await close();

      expectRealTerminal(await stream.textPromise);
      expect(onCut).not.toHaveBeenCalled();
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  it("12. usage в самом finish-кадре: удержания нет, поток побайтово как до правки", async () => {
    await withFakeTimers(async () => {
      const stream = await startStream();
      const close = await pump(stream, [contentChunk("hi"), finishWithUsage(), DONE]);
      await close();
      const text = normalizeMsgId(await stream.textPromise);

      // Буквальные ожидаемые кадры (сняты с нетронутого stream.js, 6c727fe5):
      // существующая ветка addBufferToUsage даёт вход 2080 = 80 + 2000 буфера.
      expect(text).toBe([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","model":"unknown","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":2080,"output_tokens":7,"cache_read_input_tokens":40}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(""));
      expect(stream.onComplete).toHaveBeenCalledTimes(1);
    });
  });

  it("13. passthrough OpenAI и Responses-клиент на том же входе — без изменений", async () => {
    await withFakeTimers(async () => {
      const plainFrame = (extra) => ({
        id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, ...extra,
      });
      const frames = [
        plainFrame({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
        plainFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        plainFrame({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127, prompt_tokens_details: { cached_tokens: 40 } } }),
        DONE,
      ];

      // Passthrough: байты клиента в точности как до правки (захвачены с 6c727fe5).
      const pass = await startStream({ passthrough: true });
      const closePass = await pump(pass, frames);
      await closePass();
      const passText = await pass.textPromise;
      expect(passText).toBe([
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1700000000,"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1700000000,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2006,"completion_tokens":1,"total_tokens":2007,"estimated":true}}\n\n',
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1700000000,"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":7,"total_tokens":127,"prompt_tokens_details":{"cached_tokens":40}}}\n\n',
        'data: [DONE]\n\n',
      ].join(""));

      // Responses-клиент: тот же вход, те же байты, что и до правки.
      const resp = await startStream({ targetFormat: FORMATS.OPENAI, sourceFormat: FORMATS.OPENAI_RESPONSES });
      const closeResp = await pump(resp, [contentChunk("hi"), finishChunk(), usageTrailer(), DONE]);
      await closeResp();
      const respText = normalizeCreatedAt(await resp.textPromise);
      expect(respText).toBe([
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_chatcmpl-1","object":"response","created_at":0,"status":"in_progress","background":false,"error":null,"output":[]},"sequence_number":1}\n\n',
        'event: response.in_progress\ndata: {"type":"response.in_progress","response":{"id":"resp_chatcmpl-1","object":"response","created_at":0,"status":"in_progress"},"sequence_number":2}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_resp_chatcmpl-1_0","type":"message","content":[],"role":"assistant"},"sequence_number":3}\n\n',
        'event: response.content_part.added\ndata: {"type":"response.content_part.added","item_id":"msg_resp_chatcmpl-1_0","output_index":0,"content_index":0,"part":{"type":"output_text","annotations":[],"logprobs":[],"text":""},"sequence_number":4}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_resp_chatcmpl-1_0","output_index":0,"content_index":0,"delta":"hi","logprobs":[],"sequence_number":5}\n\n',
        'event: response.output_text.done\ndata: {"type":"response.output_text.done","item_id":"msg_resp_chatcmpl-1_0","output_index":0,"content_index":0,"text":"hi","logprobs":[],"sequence_number":6}\n\n',
        'event: response.content_part.done\ndata: {"type":"response.content_part.done","item_id":"msg_resp_chatcmpl-1_0","output_index":0,"content_index":0,"part":{"type":"output_text","annotations":[],"logprobs":[],"text":"hi"},"sequence_number":7}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_resp_chatcmpl-1_0","type":"message","content":[{"type":"output_text","annotations":[],"logprobs":[],"text":"hi"}],"role":"assistant"},"sequence_number":8}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_chatcmpl-1","object":"response","created_at":0,"status":"completed","incomplete_details":null,"background":false,"error":null,"output":[{"id":"msg_resp_chatcmpl-1_0","type":"message","content":[{"type":"output_text","annotations":[],"logprobs":[],"text":"hi"}],"role":"assistant"}],"usage":{"input_tokens":120,"output_tokens":7,"total_tokens":127,"input_tokens_details":{"cached_tokens":40}}},"sequence_number":9}\n\n',
      ].join(""));
      expect(resp.onComplete).toHaveBeenCalledTimes(1);
    });
  });
});
