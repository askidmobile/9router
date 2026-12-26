import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body })),
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  getDisabledModels: vi.fn(),
  getCapsOverrides: vi.fn(),
  readProviderCatalogs: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: { json: mocks.jsonResponse },
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
}));

vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  readProviderCatalogs: mocks.readProviderCatalogs,
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: mocks.getDisabledModels,
}));

vi.mock("@/lib/db/index.js", () => ({
  getCapsOverrides: mocks.getCapsOverrides,
}));

const { GET, buildModelsList } = await import("../../src/app/api/v1/models/route.js");

describe("GET /v1/models — caps overrides and model aliases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderConnections.mockResolvedValue([
      { id: "conn-1", provider: "openai", apiKey: "sk-test", isActive: true },
    ]);
    mocks.getCombos.mockResolvedValue([]);
    mocks.getCustomModels.mockResolvedValue([]);
    mocks.getModelAliases.mockResolvedValue({});
    mocks.getDisabledModels.mockResolvedValue({});
    mocks.getCapsOverrides.mockResolvedValue({});
    mocks.readProviderCatalogs.mockResolvedValue(new Map());
  });

  it("при фоновом обновлении дополняет данные выбранных моделей без изменения состава", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { provider: "groq", isActive: true }, { provider: "openrouter", isActive: true },
    ]);
    mocks.getDisabledModels.mockResolvedValue({ groq: ["old-disabled"] });
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "openrouter", id: "saved" },
      { providerAlias: "openrouter", id: "discovered", catalogOnly: true },
    ]);
    const read = async () => (await (await GET(new Request("http://localhost/v1/models"))).json()).data
      .filter(m => ["groq", "openrouter"].includes(m.owned_by));
    const before = (await read()).map(m => m.id).sort();
    expect(before).toContain("groq/llama-3.3-70b-versatile");
    mocks.readProviderCatalogs.mockResolvedValue(new Map([
      ["groq", { models: [{ id: "only-in-feed" }] }],
      ["openrouter", { models: [{ id: "saved", contextLength: 43210 }, { id: "discovered" }, { id: "new" }] }],
    ]));
    const after = await read();
    expect(after.map(m => m.id).sort()).toEqual(before);
    expect(after.find(m => m.id === "openrouter/saved").context_length).toBe(43210);
  });

  it.each([false, true])("сохраняет тип явно включённой модели изображений, в ответе провайдера — %s", async (inFeed) => {
    const id = "gpt-image-2.6";
    mocks.getProviderConnections.mockResolvedValue([{
      provider: "openai", isActive: true, providerSpecificData: { enabledModels: [id, "gpt-4o"] },
    }]);
    mocks.getCustomModels.mockResolvedValue([{ providerAlias: "openai", id, type: "image" }]);
    const models = [{ id: "gpt-4o" }];
    if (inFeed) models.push({ id });
    mocks.readProviderCatalogs.mockResolvedValue(new Map([["openai", { models }]]));
    const chat = (await buildModelsList(["llm"])).filter(m => m.owned_by === "openai");
    expect(chat.map(m => m.id)).toEqual(["openai/gpt-4o"]);
    expect((await buildModelsList(["image"])).map(m => m.id)).toContain(`openai/${id}`);
  });

  it("does not expose catalog-only rows or merge them into explicit selections", async () => {
    mocks.getProviderConnections.mockResolvedValue([{provider:"requesty",isActive:true,providerSpecificData:{enabledModels:["req/chosen"]}}]);
    mocks.getCustomModels.mockResolvedValue([{providerAlias:"req",id:"chosen"},{providerAlias:"req",id:"available",catalogOnly:true},{providerAlias:"req",id:"other"}]);
    const response=await GET(new Request("http://localhost:20128/v1/models"));
    const result=await response.json();expect(result.data.filter(m=>m.owned_by==='req').map(m=>m.id)).toEqual(['req/chosen']);
    mocks.getProviderConnections.mockResolvedValue([{provider:"requesty",isActive:true,providerSpecificData:{enabledModels:[]}}]);
    const empty=await (await GET(new Request("http://localhost:20128/v1/models"))).json();
    expect(empty.data.filter(m=>m.owned_by==='req')).toEqual([]);
  });
  it("applies capability overrides to context_length and capabilities in /v1/models", async () => {
    mocks.getCapsOverrides.mockResolvedValue({
      "openai|gpt-4o": { contextWindow: 500000, maxOutput: 32000, reasoning: true },
    });

    const response = await GET(new Request("http://localhost:20128/v1/models"));
    const data = await response.json();
    const model = data.data.find((m) => m.id === "openai/gpt-4o");

    expect(model).toBeTruthy();
    expect(model.context_length).toBe(500000);
    expect(model.max_completion_tokens).toBe(32000);
    expect(model.capabilities.reasoning).toBe(true);
  });

  it("exposes configured model aliases as top-level models in /v1/models", async () => {
    mocks.getModelAliases.mockResolvedValue({
      "my-custom-gpt4": "openai/gpt-4o",
    });
    mocks.getCapsOverrides.mockResolvedValue({
      "openai|gpt-4o": { contextWindow: 250000 },
    });

    const response = await GET(new Request("http://localhost:20128/v1/models"));
    const data = await response.json();
    const aliasModel = data.data.find((m) => m.id === "my-custom-gpt4");

    expect(aliasModel).toBeTruthy();
    expect(aliasModel.owned_by).toBe("alias");
    expect(aliasModel.context_length).toBe(250000);
  });

  it("computes conservative minimum context and capabilities for combos", async () => {
    mocks.getCombos.mockResolvedValue([
      {
        id: "combo-1",
        name: "test-combo",
        models: ["openai/gpt-4o", "anthropic/claude-3-haiku-20240307"],
      },
    ]);
    mocks.getCapsOverrides.mockResolvedValue({
      "openai|gpt-4o": { contextWindow: 128000, maxOutput: 4096, vision: true, tools: true },
      "anthropic|claude-3-haiku-20240307": { contextWindow: 200000, maxOutput: 4096, vision: false, tools: true },
    });

    const response = await GET(new Request("http://localhost:20128/v1/models"));
    const data = await response.json();
    const combo = data.data.find((m) => m.id === "test-combo");

    expect(combo).toBeTruthy();
    expect(combo.owned_by).toBe("combo");
    // Minimum context window (min(128k, 200k) = 128k)
    expect(combo.context_length).toBe(128000);
    // Intersection of boolean capabilities (vision is false because haiku has false)
    expect(combo.capabilities.vision).toBe(false);
    // Tools is true because both support tools
    expect(combo.capabilities.tools).toBe(true);
  });

  it("uses capabilities from the same duplicate model entry exposed by /v1/models", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      {
        id: "conn-primary",
        provider: "codebuddy-cn",
        apiKey: "sk-primary",
        isActive: true,
        providerSpecificData: {
          prefix: "shared",
          enabledModels: ["deepseek-v4.1-flash"],
        },
      },
      {
        id: "conn-secondary",
        provider: "openai-compatible-chat-secondary",
        apiKey: "sk-secondary",
        isActive: true,
        providerSpecificData: {
          prefix: "shared",
          enabledModels: ["deepseek-v4.1-flash"],
        },
      },
    ]);
    mocks.getCombos.mockResolvedValue([
      {
        id: "combo-vision",
        name: "vision-combo",
        models: ["shared/deepseek-v4.1-flash"],
      },
    ]);

    const response = await GET(new Request("http://localhost:20128/v1/models"));
    const data = await response.json();
    const direct = data.data.find((m) => m.id === "shared/deepseek-v4.1-flash");
    const combo = data.data.find((m) => m.id === "vision-combo");

    expect(direct.capabilities.vision).toBe(true);
    expect(combo.capabilities.vision).toBe(true);
  });
});
