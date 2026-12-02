import { describe, expect, it } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";

const claudeBody = () => ({ max_tokens: 32, messages: [{ role: "user", content: "Say OK" }] });

// Claude-клиент не может попросить usage-трейлер у OpenAI-апстрима, а без него
// часть апстримов (OpenAI, xAI, Respan, Nebius) расчёт токенов не присылает и
// финальный message_delta уходил с нашей оценкой. Просим сами в трансляторе.
describe("Claude → OpenAI: запрос usage для стрима", () => {
  it("просит include_usage у стримящего апстрима", () => {
    const body = claudeToOpenAIRequest("gpt-6.2-sol", claudeBody(), true);

    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("не добавляет stream_options в нестриминговый запрос", () => {
    const body = claudeToOpenAIRequest("gpt-6.2-sol", claudeBody(), false);

    expect(body.stream).toBe(false);
    expect(body).not.toHaveProperty("stream_options");
  });

  it("то же через общий вход translateRequest", () => {
    const body = translateRequest(FORMATS.CLAUDE, FORMATS.OPENAI, "gpt-6.2-sol", claudeBody(), true, null, "xai");

    expect(body.stream_options).toEqual({ include_usage: true });
  });

  // /completions у Zed и event-stream framing у Bedrock (xAI) — не
  // /v1/chat/completions: stream_options там не определён.
  it.each(["zed", "bedrock-xai"])("транспорт %s без stream_options просьбу не получает", (provider) => {
    const body = translateRequest(FORMATS.CLAUDE, FORMATS.OPENAI, "grok-4", claudeBody(), true, null, provider);

    expect(body).not.toHaveProperty("stream_options");
    expect(body.stream).toBe(true);
  });

  it("не трогает прочие поля запроса", () => {
    const source = claudeBody();
    const body = claudeToOpenAIRequest("gpt-6.2-sol", source, true);

    expect(source).toEqual(claudeBody());
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "stream", "stream_options"]);
    expect(body.model).toBe("gpt-6.2-sol");
    expect(body.messages).toEqual([{ role: "user", content: "Say OK" }]);
  });
});

// Mistral отвечает 422 extra_forbidden на неизвестные поля тела и всегда
// присылает usage в последнем кадре — просьба там не нужна и ломает запрос.
describe("stripUnsupportedParams: stream_options", () => {
  it("снимает stream_options у Mistral", () => {
    const body = claudeToOpenAIRequest("mistral-large-latest", claudeBody(), true);

    stripUnsupportedParams("mistral", "mistral-large-latest", body);

    expect(body).not.toHaveProperty("stream_options");
    expect(body.stream).toBe(true);
  });

  it.each([
    ["openai", "gpt-6.2-sol"],
    ["xai", "grok-4.7"],
    ["openai-compatible-chat-1d225e96-f573-4f58-bdbf-60dc51bceba5", "gpt-6.2-sol"],
    ["deepseek", "deepseek-v4-pro"],
  ])("оставляет stream_options провайдеру %s", (provider, model) => {
    const body = claudeToOpenAIRequest(model, claudeBody(), true);

    stripUnsupportedParams(provider, model, body);

    expect(body.stream_options).toEqual({ include_usage: true });
  });
});
