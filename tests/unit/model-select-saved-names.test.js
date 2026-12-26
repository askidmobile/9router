// Contract of the fork: a name the user saved for a catalog model (a customModels entry
// with the same provider, ID and kind) is what the picker shows. Upstream substitutes
// such names for Qoder only, so a merge can drop the general substitution unnoticed.
import { describe, expect, it } from "vitest";
import { buildModelGroups, catalogModelsByProvider } from "@/shared/utils/selectableModels.js";

const providerAlias = "ollama-local";
const connection = { provider: providerAlias, isActive: true };
const model = (provider, id, type = "llm", name = id) => ({ providerAlias: provider, id, type, name });

function pickModels(kindFilter, options = {}) {
  return buildModelGroups({ connections: [connection], kindFilter, ...options })[providerAlias]?.models ?? [];
}

const catalogModel = { id: "catalog-model", name: "Catalog Model" };

describe("saved names of catalog models in the model picker", () => {
  it("shows the saved name instead of the catalog name and keeps the model addressable", () => {
    const models = pickModels(null, {
      liveModels: { [providerAlias]: [catalogModel, { id: "untouched", name: "Untouched" }] },
      customModels: [model(providerAlias, "catalog-model", "llm", "Моя модель")],
    });

    expect(models.map(({ id, name, value }) => ({ id, name, value }))).toEqual([
      { id: "catalog-model", name: "Моя модель", value: `${providerAlias}/catalog-model` },
      { id: "untouched", name: "Untouched", value: `${providerAlias}/untouched` },
    ]);
  });

  it("applies the saved name in a typed picker as well", () => {
    const models = pickModels("stt", {
      liveModels: { [providerAlias]: [{ id: "catalog-speech", name: "Catalog Speech", kind: "stt" }] },
      customModels: [model(providerAlias, "catalog-speech", "stt", "Моя речь")],
    });

    expect(models.map((item) => item.name)).toEqual(["Моя речь"]);
  });

  it("keeps the catalog name when the saved entry has another kind", () => {
    const models = pickModels(null, {
      liveModels: { [providerAlias]: [catalogModel] },
      customModels: [model(providerAlias, "catalog-model", "stt", "Модель речи")],
    });

    expect(models.map((item) => item.name)).toEqual(["Catalog Model"]);
  });

  it("keeps the catalog name when the saved entry belongs to another provider", () => {
    const models = pickModels(null, {
      liveModels: { [providerAlias]: [catalogModel] },
      customModels: [model("another-provider", "catalog-model", "llm", "Чужое имя")],
    });

    expect(models.map((item) => item.name)).toEqual(["Catalog Model"]);
  });

  it("keeps the catalog name when the saved entry carries no name of its own", () => {
    const models = pickModels(null, {
      liveModels: { [providerAlias]: [catalogModel] },
      customModels: [model(providerAlias, "catalog-model")],
    });

    expect(models.map((item) => item.name)).toEqual(["Catalog Model"]);
  });
});

it("сохраняет явный выбор обоих подключений при синхронизации одного каталога", () => {
  const connections = ["a", "b"].map(id => ({ ...connection, providerSpecificData: { enabledModels: [id] } }));
  const catalogs = new Map([[providerAlias, { models: [{ id: "a" }, { id: "c" }] }]]);
  const liveModels = catalogModelsByProvider(catalogs, connections);
  const models = pickModels(null, { connections, liveModels, customModels: [model(providerAlias, "a", "llm", "Своя")] });
  expect(models.map(m => m.id).sort()).toEqual(["a", "b"]);
  expect(models.find(m => m.id === "a")?.name).toBe("Своя");
  expect(pickModels(null, { connections, liveModels, disabledModels: { [providerAlias]: ["*"] } })).toEqual([]);
});

it("не добавляет в селектор новые модели из синхронизации поверх ручного списка", () => {
  const connections = [{ provider: "openrouter", isActive: true }];
  const customModels = [model("openrouter", "manual", "llm", "Моя модель"),
    { ...model("openrouter", "import-only"), catalogOnly: true }];
  const catalogs = new Map([["openrouter", { models: [{ id: "manual" }, { id: "import-only" }, { id: "new" }] }]]);
  const liveModels = catalogModelsByProvider(catalogs, connections, customModels);
  const group = buildModelGroups({ connections, customModels, liveModels }).openrouter;
  expect(group.models.find(m => m.id === "manual")?.name).toBe("Моя модель");
  expect(group.models.map(m => m.id)).not.toContain("import-only");
  expect(group.models.map(m => m.id)).not.toContain("new");
});
