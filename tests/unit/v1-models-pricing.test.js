// FR-003: pricing в каталоге /v1/models — формат OpenRouter (строки, USD за
// токен), поле опускается при неизвестной цене. Харнесс как в
// v1-models-combo-context.test.js: мок @/lib/localDb, buildModelsList напрямую.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

// Стаб pricingRepo: резолвер отвечает по таблице "provider|model".
// enabled=false имитирует модуль без экспорта createPriceResolver.
const pricingFx = vi.hoisted(() => ({
  enabled: true,
  createCalls: 0,
  table: new Map(),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));
vi.mock("@/lib/db/repos/pricingRepo.js", () => ({
  get createPriceResolver() {
    if (!pricingFx.enabled) return undefined;
    return async () => {
      pricingFx.createCalls += 1;
      return (provider, model) =>
        pricingFx.table.get(`${provider}|${model}`) || { pricing: null, source: null };
    };
  },
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const LLM = ["llm"];
const rate = (input, output, extra = {}) => ({ input, output, ...extra });
const tableSet = (provider, model, pricing, source = "pricing") => {
  pricingFx.table.set(`${provider}|${model}`, { pricing, source });
};
const byId = (models, id) => models.find((m) => m.id === id);

beforeEach(() => {
  pricingFx.enabled = true;
  pricingFx.createCalls = 0;
  pricingFx.table.clear();
  db.getProviderConnections.mockResolvedValue([]);
  db.getCombos.mockResolvedValue([]);
  db.getCustomModels.mockResolvedValue([]);
  db.getModelAliases.mockResolvedValue({});
});

describe("/v1/models pricing (FR-003)", () => {
  it("attaches OpenRouter pricing to a provider model with stored rates", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["gpt-4o"] } },
    ]);
    tableSet("openai", "gpt-4o", rate(2, 10, { cached: 0.5, cache_creation: 2.5 }));

    const models = await buildModelsList(LLM);
    expect(byId(models, "openai/gpt-4o").pricing).toEqual({
      prompt: "0.000002",
      completion: "0.00001",
      input_cache_read: "0.0000005",
      input_cache_write: "0.0000025",
    });
  });

  it("falls back to the input rate for cache fields when the tariff omits them", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["gpt-x-test"] } },
    ]);
    tableSet("openai", "gpt-x-test", rate(2, 10));

    const models = await buildModelsList(LLM);
    const pricing = byId(models, "openai/gpt-x-test").pricing;
    expect(pricing.input_cache_read).toBe(pricing.prompt);
    expect(pricing.input_cache_write).toBe(pricing.prompt);
  });

  it("finds a node price by UUID when the entry key is the prefix; UUID wins over models.dev", async () => {
    db.getProviderConnections.mockResolvedValue([
      {
        id: "n1",
        provider: "uuid-node-1",
        isActive: true,
        providerSpecificData: { prefix: "relayfast", enabledModels: ["relayfast/gpt-6.2-sol"] },
      },
    ]);
    tableSet("uuid-node-1", "gpt-6.2-sol", rate(2, 10), "pricing");
    tableSet("relayfast", "gpt-6.2-sol", rate(3, 12), "models.dev");

    const models = await buildModelsList(LLM);
    expect(byId(models, "relayfast/gpt-6.2-sol").pricing).toEqual({
      prompt: "0.000002",
      completion: "0.00001",
      input_cache_read: "0.000002",
      input_cache_write: "0.000002",
    });
  });

  it("publishes all-zero strings for a free model", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["free-model-x"] } },
    ]);
    tableSet("openai", "free-model-x", { input: 0, output: 0 });

    const models = await buildModelsList(LLM);
    expect(byId(models, "openai/free-model-x").pricing).toEqual({
      prompt: "0",
      completion: "0",
      input_cache_read: "0",
      input_cache_write: "0",
    });
  });

  it("prices a combo with its first member that has a known price", async () => {
    db.getCombos.mockResolvedValue([
      { name: "Team", models: ["noprefix-free", "priced/paid"] },
    ]);
    tableSet("priced", "paid", rate(1, 2));

    const models = await buildModelsList(LLM);
    expect(byId(models, "Team").pricing).toEqual({
      prompt: "0.000001",
      completion: "0.000002",
      input_cache_read: "0.000001",
      input_cache_write: "0.000001",
    });
  });

  it("resolves a nested combo to the first priced leaf", async () => {
    db.getCombos.mockResolvedValue([
      { name: "Inner", models: ["x/y"] },
      { name: "Coding", models: ["Inner", "other/z"] },
    ]);
    tableSet("x", "y", rate(4, 8));

    const models = await buildModelsList(LLM);
    expect(byId(models, "Coding").pricing).toEqual({
      prompt: "0.000004",
      completion: "0.000008",
      input_cache_read: "0.000004",
      input_cache_write: "0.000004",
    });
  });

  it("omits pricing for a combo cycle", async () => {
    db.getCombos.mockResolvedValue([
      { name: "A", models: ["B"] },
      { name: "B", models: ["A"] },
    ]);

    const models = await buildModelsList(LLM);
    expect(byId(models, "A")).not.toHaveProperty("pricing");
    expect(byId(models, "B")).not.toHaveProperty("pricing");
  });

  it("prices an alias entry through its target model", async () => {
    db.getModelAliases.mockResolvedValue({ "my-gpt": "openai/gpt-4o" });
    tableSet("openai", "gpt-4o", rate(2, 10, { cached: 0.5 }));

    const models = await buildModelsList(LLM);
    expect(byId(models, "my-gpt").pricing).toEqual({
      prompt: "0.000002",
      completion: "0.00001",
      input_cache_read: "0.0000005",
      input_cache_write: "0.000002",
    });
  });

  it("omits the pricing field when no rate is known", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["unpriced-model"] } },
    ]);

    const models = await buildModelsList(LLM);
    const entry = byId(models, "openai/unpriced-model");
    expect(entry).not.toHaveProperty("pricing");
    expect(entry.owned_by).toBe("openai");
  });

  it("keeps every other field byte-identical when the resolver is unavailable", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["gpt-4o"] } },
    ]);
    db.getCombos.mockResolvedValue([{ name: "Team", models: ["openai/gpt-4o"] }]);
    db.getModelAliases.mockResolvedValue({ "my-gpt": "openai/gpt-4o" });
    tableSet("openai", "gpt-4o", rate(2, 10, { cached: 0.5, cache_creation: 2.5 }));

    const withPricing = await buildModelsList(LLM);
    pricingFx.enabled = false;
    const withoutPricing = await buildModelsList(LLM);
    pricingFx.enabled = true;

    // Без резолвера ни у одной записи нет pricing, остальные поля на месте.
    for (const entry of withoutPricing) expect(entry).not.toHaveProperty("pricing");
    expect(withPricing.length).toBe(withoutPricing.length);

    // С резолвером меняется только добавление pricing — остальные поля те же.
    const stripped = withPricing.map((entry) => {
      const copy = { ...entry };
      delete copy.pricing;
      return copy;
    });
    expect(stripped).toEqual(withoutPricing);
    expect(byId(withPricing, "openai/gpt-4o")).toHaveProperty("pricing");
  });

  it("formats small rates without exponent notation", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["tiny-price"] } },
    ]);
    tableSet("openai", "tiny-price", rate(0.1, 0.001035));

    const models = await buildModelsList(LLM);
    expect(byId(models, "openai/tiny-price").pricing).toEqual({
      prompt: "0.0000001",
      completion: "0.000000001035",
      input_cache_read: "0.0000001",
      input_cache_write: "0.0000001",
    });
  });

  it("prices a duplicated id with the winning (first) entry's rates", async () => {
    db.getProviderConnections.mockResolvedValue([
      {
        id: "n1",
        provider: "uuid-node-1",
        isActive: true,
        providerSpecificData: { prefix: "shared", enabledModels: ["shared/m"] },
      },
      {
        id: "n2",
        provider: "uuid-node-2",
        isActive: true,
        providerSpecificData: { prefix: "shared", enabledModels: ["shared/m"] },
      },
    ]);
    tableSet("uuid-node-1", "m", rate(2, 10));
    tableSet("uuid-node-2", "m", rate(5, 20));

    const models = await buildModelsList(LLM);
    const entries = models.filter((m) => m.id === "shared/m");
    expect(entries).toHaveLength(1);
    expect(entries[0].pricing.prompt).toBe("0.000002");
    expect(entries[0].pricing.completion).toBe("0.00001");
  });

  it("creates the price resolver once per request regardless of entry count", async () => {
    db.getProviderConnections.mockResolvedValue([
      {
        id: 1,
        provider: "openai",
        isActive: true,
        providerSpecificData: { enabledModels: ["gpt-4o", "gpt-4.1", "o3"] },
      },
    ]);

    const models = await buildModelsList(LLM);
    expect(models.length).toBeGreaterThan(1);
    expect(pricingFx.createCalls).toBe(1);
  });

  it("formats rates from the source digits: no binary noise, no exponent, no zeroing", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: 1, provider: "openai", isActive: true, providerSpecificData: { enabledModels: ["r600", "r-tiny", "r-big", "r-absurd"] } },
    ]);
    tableSet("openai", "r600", rate(600, 240));
    tableSet("openai", "r-tiny", rate(1e-10, 1e-7));
    tableSet("openai", "r-big", rate(1e6, 1e6));
    tableSet("openai", "r-absurd", rate(1e21, 1));

    const models = await buildModelsList(LLM);
    // toFixed(20) даёт здесь двоичный шум (0.00059999999999999995).
    expect(byId(models, "openai/r600").pricing.prompt).toBe("0.0006");
    expect(byId(models, "openai/r600").pricing.completion).toBe("0.00024");
    // toFixed(15) обнулил бы такую ставку.
    expect(byId(models, "openai/r-tiny").pricing.prompt).toBe("0.0000000000000001");
    expect(byId(models, "openai/r-tiny").pricing.completion).toBe("0.0000000000001");
    expect(byId(models, "openai/r-big").pricing.prompt).toBe("1");
    // Тариф выше 1 USD за токен — не цена.
    expect(byId(models, "openai/r-absurd")).not.toHaveProperty("pricing");
  });

  it("resolves a slash-less combo member through a model alias, then as a bare model id", async () => {
    db.getCombos.mockResolvedValue([
      { name: "Aliased", models: ["my-gpt", "other/paid"] },
      { name: "Bare", models: ["bare-model-x", "other/paid"] },
    ]);
    db.getModelAliases.mockResolvedValue({ "my-gpt": "openai/gpt-4o" });
    tableSet("openai", "gpt-4o", rate(2, 10));
    tableSet(null, "bare-model-x", rate(4, 8));

    const models = await buildModelsList(LLM);
    expect(byId(models, "Aliased").pricing.prompt).toBe("0.000002");
    expect(byId(models, "Bare").pricing.prompt).toBe("0.000004");
  });

  it("prices a node whose prefix collides with the combo marker by its UUID", async () => {
    db.getProviderConnections.mockResolvedValue([
      {
        id: "n1",
        provider: "uuid-node-1",
        isActive: true,
        providerSpecificData: { prefix: "combo", enabledModels: ["combo/m"] },
      },
    ]);
    tableSet("uuid-node-1", "m", rate(2, 10));

    const models = await buildModelsList(LLM);
    const entry = byId(models, "combo/m");
    expect(entry.owned_by).toBe("combo");
    expect(entry.pricing.prompt).toBe("0.000002");
  });
});
