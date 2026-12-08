import { describe, expect, it, vi } from "vitest";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const syncedLimits = { contextWindow: 180000, maxOutput: 16000 };

async function modelsWithCombo(providerId, modelId, combos) {
  db.getProviderConnections.mockResolvedValue([{
    id: 1,
    provider: providerId,
    isActive: true,
    providerSpecificData: { enabledModels: [modelId] },
  }]);
  db.getCombos.mockResolvedValue(combos);
  setCatalogSource({
    getModalities: () => null,
    getLimits: (provider, model) =>
      provider === providerId && model === modelId ? syncedLimits : null,
  });
  try {
    return await buildModelsList(["llm"]);
  } finally {
    setCatalogSource(null);
  }
}

describe("/v1/models combo limits", () => {
  it("uses the catalog gateway prefix for custom connection models", async () => {
    const modelId = "glm-5-3-flash";
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "openai-compatible-custom-node",
      isActive: true,
      providerSpecificData: { prefix: "kenari", enabledModels: [modelId] },
    }]);
    db.getCombos.mockResolvedValue([]);
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => provider === "kenari" && model === modelId ? syncedLimits : null,
    });
    try {
      const models = await buildModelsList(["llm"]);
      expect(models.find((model) => model.id === `kenari/${modelId}`)).toMatchObject({
        context_length: 180000, max_completion_tokens: 16000,
      });
    } finally {
      setCatalogSource(null);
    }
  });

  it.each([
    ["ocg", "opencode-go", "mimo-v2.5"],
    ["xmtp", "xiaomi-tokenplan", "mimo-v2.5"],
    ["ps", "poolside", "custom-model"],
    ["ds", "deepseek", "deepseek-chat"],
  ])("uses the real provider for a %s UI-alias seat", async (uiAlias, providerId, modelId) => {
    const combo = { name: "ui-alias-combo", models: [`${uiAlias}/${modelId}`] };
    const models = await modelsWithCombo(providerId, modelId, [combo]);
    const published = models.find((model) => model.id === combo.name);

    expect(published).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("carries provider-scoped limits through a nested combo", async () => {
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [
      { name: "inner-combo", models: ["ocg/mimo-v2.5"] },
      { name: "outer-combo", models: ["inner-combo"] },
    ]);
    const outer = models.find((model) => model.id === "outer-combo");

    expect(outer).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("publishes Devin CLI's 200k limit for a dv combo seat", async () => {
    const models = await modelsWithCombo("devin-cli", "gpt-5.5-high", [
      { name: "devin-combo", models: ["dv/gpt-5.5-high"] },
    ]);
    const combo = models.find((model) => model.id === "devin-combo");

    expect(combo).toMatchObject({
      context_length: 200000,
      capabilities: { contextWindow: 200000 },
    });
  });

  it("resolves a combo seat written with a registry alias (exp/…) to its provider caps", async () => {
    // `exp` is an extra alias of `experiential` (registry `aliases`), not the
    // PROVIDER_MODELS key. A combo written that way must still inherit the
    // provider's real limits instead of the static pattern guess.
    const models = await modelsWithCombo("experiential", "deepseek-v4.1-flash-1017", [
      { name: "alias-combo", models: ["exp/deepseek-v4.1-flash-1017"] },
    ]);
    const published = models.find((model) => model.id === "alias-combo");

    expect(published).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("resolves a seat that carries a thinking-level override through its base model", async () => {
    // «(max)» задаёт усилие, а не модель: суффикс не должен прятать лимиты базовой
    // модели за значением по умолчанию из таблицы шаблонов.
    const models = await modelsWithCombo("deepseek", "deepseek-chat", [
      { name: "level-override-combo", models: ["ds/deepseek-chat(max)"] },
    ]);
    const published = models.find((model) => model.id === "level-override-combo");

    expect(published).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });
});
