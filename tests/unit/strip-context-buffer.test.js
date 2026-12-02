import { describe, expect, it } from "vitest";
import { addBufferToUsage, estimateUsage, stripContextBuffer } from "../../open-sse/utils/usageTracking.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("stripContextBuffer", () => {
  it("снимает буфер с OpenAI-формы, возвращая исходные счётчики", () => {
    const buffered = addBufferToUsage({ prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, estimated: true });
    expect(buffered.prompt_tokens).toBe(2008);
    expect(stripContextBuffer(buffered)).toEqual({ prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, estimated: true });
  });

  it("снимает буфер с Claude-формы и не создаёт total_tokens", () => {
    const buffered = addBufferToUsage({ input_tokens: 20, output_tokens: 5, estimated: true });
    const stripped = stripContextBuffer(buffered);
    expect(stripped).toEqual({ input_tokens: 20, output_tokens: 5, estimated: true });
    expect(stripped).not.toHaveProperty("total_tokens");
  });

  it("снимает буфер с Responses-формы (input_tokens и total_tokens)", () => {
    expect(stripContextBuffer({ input_tokens: 3000, output_tokens: 7, total_tokens: 3007, estimated: true }))
      .toEqual({ input_tokens: 1000, output_tokens: 7, total_tokens: 1007, estimated: true });
  });

  it("совпадает с тем, что добавил estimateUsage", () => {
    const body = { model: "m", messages: [{ role: "user", content: "hello" }] };
    const estimate = estimateUsage(body, 100, FORMATS.OPENAI);
    const stripped = stripContextBuffer(estimate);
    expect(stripped.prompt_tokens).toBe(estimate.prompt_tokens - 2000);
    expect(stripped.completion_tokens).toBe(estimate.completion_tokens);
    expect(stripped.total_tokens).toBe(estimate.total_tokens - 2000);
  });

  it("не уходит ниже нуля", () => {
    expect(stripContextBuffer({ prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, estimated: true }))
      .toEqual({ prompt_tokens: 0, completion_tokens: 3, total_tokens: 0, estimated: true });
  });

  it("возвращает копию: исходник не мутируется, вложенные объекты не трогаются", () => {
    const original = {
      prompt_tokens: 3000, completion_tokens: 5, total_tokens: 3005, estimated: true,
      prompt_tokens_details: { cached_tokens: 1500 },
    };
    const stripped = stripContextBuffer(original);
    expect(stripped).not.toBe(original);
    expect(original.prompt_tokens).toBe(3000);
    expect(original.total_tokens).toBe(3005);
    expect(stripped.prompt_tokens_details).toBe(original.prompt_tokens_details);
  });

  it("без флага estimated возвращает копию без изменений", () => {
    const usage = { prompt_tokens: 3000, completion_tokens: 5, total_tokens: 3005 };
    const stripped = stripContextBuffer(usage);
    expect(stripped).not.toBe(usage);
    expect(stripped).toEqual(usage);
    expect(stripped.estimated).toBeUndefined();
  });

  it("не создаёт отсутствующие поля", () => {
    const stripped = stripContextBuffer({ input_tokens: 3000, estimated: true });
    expect(stripped).toEqual({ input_tokens: 1000, estimated: true });
    expect(stripped).not.toHaveProperty("prompt_tokens");
    expect(stripped).not.toHaveProperty("completion_tokens");
  });

  it("null и не-объекты возвращаются как есть", () => {
    expect(stripContextBuffer(null)).toBeNull();
    expect(stripContextBuffer(undefined)).toBeUndefined();
    expect(stripContextBuffer(42)).toBe(42);
    expect(stripContextBuffer("n/a")).toBe("n/a");
  });
});
