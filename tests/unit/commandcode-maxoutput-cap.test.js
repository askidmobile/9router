// Regression tests for #5268: advertised output cap must match the gateway cap.
// В форке общий fallback Command Code («1M/200k для каждой незарегистрированной
// модели») снят: лимиты берутся из записи провайдера, живого каталога или
// оверрайда, а неизвестная модель получает консервативный этаж. Шлюз отклоняет
// max_tokens выше 200000, поэтому объявленный maxOutput для Command Code
// ограничивается сверху, каким бы источником он ни был задан.
import { describe, expect, it } from "vitest";
import { COMMANDCODE_OUTPUT_CAP, PROVIDER_CAPABILITIES, getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

describe("Command Code output limit advertised by /v1/models", () => {
  it("keeps the narrower per-model provider entry", () => {
    const caps = getCapabilitiesForModel("commandcode", "claude-haiku-5-5");
    expect(caps.contextWindow).toBe(1000000);
    expect(caps.maxOutput).toBe(128000);
  });

  it.each(["commandcode", "cmc"])("%s/<unlisted> gets no gateway-wide 1M/200k guess", (provider) => {
    const caps = getCapabilitiesForModel(provider, "some-totally-custom-model");
    expect(caps.contextWindow).not.toBe(1000000);
    expect(caps.maxOutput).not.toBe(COMMANDCODE_OUTPUT_CAP);
  });

  it.each(["commandcode", "cmc"])("%s caps a family pattern at the gateway limit instead of advertising 384k", (provider) => {
    // The DeepSeek family pattern says 1M/384k; the Command Code gateway rejects max_tokens above 200k.
    expect(getCapabilitiesForModel(provider, "deepseek/deepseek-v4.1-flash")).toMatchObject({
      contextWindow: 1000000,
      maxOutput: COMMANDCODE_OUTPUT_CAP,
    });
  });

  it("leaves other providers on the family limit", () => {
    expect(getCapabilitiesForModel("openrouter", "deepseek/deepseek-v4.1-flash").maxOutput).toBeGreaterThan(COMMANDCODE_OUTPUT_CAP);
  });

  it("never advertises a Command Code cap above the gateway's 200k limit", () => {
    const entries = Object.entries(PROVIDER_CAPABILITIES.commandcode);
    expect(entries.length).toBeGreaterThan(0);
    for (const [model, caps] of entries) {
      if (Number.isFinite(caps.maxOutput)) expect(caps.maxOutput, model).toBeLessThanOrEqual(COMMANDCODE_OUTPUT_CAP);
    }
  });
});
