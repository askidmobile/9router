// Резолвер цены с источником (спека 2026-12-02-openrouter-cost-usage,
// FR-002): цепочка «сохранённая цена провайдера → статические таблицы
// open-sse → модальная цена models.dev → null».
//
// Фиксируемое поведение:
// - сохранённая цена выигрывает у статической; частично сохранённый тариф
//   дополняется статическим (объединённая карта getPricing(): статические
//   PROVIDER_PRICING с наложенными сохранёнными значениями);
// - цена, сохранённая под алиасом (req), видна по id провайдера (requesty) —
//   как в requesty-apinex-providers.test.js;
// - цена ноды лежит под UUID ноды и находится по нему;
// - внутренние ранги stored/static наружу не отдаются: оба источника —
//   "pricing"; models.dev подключается, только когда своих цен нет;
// - provider пустой/не строка — поиск по карте сохранённых цен пропускается,
//   дальше сразу статика (канонические таблицы и :free от провайдера не
//   зависят) и models.dev;
// - createPriceResolver() снимает состояние один раз: цены, сохранённые
//   после создания резолвера, в его снимок не попадают;
// - resolvePricingWithSource согласован с createPriceResolver.
//
// Единицы всех тарифов — USD за 1M токенов. Для нод ключ цен — UUID ноды.
// Ограничение (документировано в JSDoc pricingRepo): memCache models.dev не
// видит внешнюю запись в SQLite до обновления кеша в процессе — tiers
// models.dev здесь управляются моком modalPricing.js.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ lookup: () => null }));

vi.mock("@/lib/modelsDev/modalPricing.js", () => ({
  getModelsDevPriceLookup: async () => h.lookup,
}));

const originalDataDir = process.env.DATA_DIR;
let dir;
let db;
let repo;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pricing-resolver-"));
  process.env.DATA_DIR = dir;
  db = await import("@/lib/db/index.js");
  await db.initDb();
  repo = await import("../../src/lib/db/repos/pricingRepo.js");
});

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(async () => {
  h.lookup = () => null;
  await db.resetAllPricing();
});

describe("createPriceResolver / resolvePricingWithSource", () => {
  it("сохранённая цена провайдера выигрывает у статической", async () => {
    // experiential/gpt-6-luna есть в PROVIDER_PRICING ($0.10/$0.50) —
    // сохранённые input/output перекрывают статические. Остальные ключи
    // статического тарифа остаются в объединённой карте getPricing() —
    // таково наложение, его и фиксируем.
    await db.updatePricing({ experiential: { "gpt-6-luna": { input: 9, output: 12 } } });
    const { pricing, source } = await repo.resolvePricingWithSource("experiential", "gpt-6-luna");
    expect(pricing.input).toBe(9);
    expect(pricing.output).toBe(12);
    expect(source).toBe("pricing");
    // Провайдер вне статических таблиц: возвращается ровно сохранённый объект.
    await db.updatePricing({ gateway: { "m-0": { input: 1, output: 2 } } });
    expect((await repo.resolvePricingWithSource("gateway", "m-0")).pricing)
      .toEqual({ input: 1, output: 2 });
  });

  it("частично сохранённый тариф дополняется статическим", async () => {
    // Сохранён только output — input должен прийти из статической таблицы
    // PROVIDER_PRICING (поведение объединённой карты getPricing()).
    await db.updatePricing({ experiential: { "gpt-6-luna": { output: 0.99 } } });
    const { pricing, source } = await repo.resolvePricingWithSource("experiential", "gpt-6-luna");
    expect(pricing.input).toBe(0.10);
    expect(pricing.output).toBe(0.99);
    expect(source).toBe("pricing");
  });

  it("цена, сохранённая под алиасом, находится по id провайдера (requesty → req)", async () => {
    // Дашборд пишет цены под алиасом `req`, пайплайн и журнал передают
    // id `requesty` — без алиас-фолбэка сохранённая цена невидима.
    const probe = { input: 1.25, output: 5.5 };
    await db.updatePricing({ req: { "vertex/gemini-3.8-flash": probe } });
    const { pricing, source } = await repo.resolvePricingWithSource("requesty", "vertex/gemini-3.8-flash");
    expect(pricing).toEqual(probe);
    expect(source).toBe("pricing");
  });

  it("цена ноды, сохранённая под UUID, находится по UUID", async () => {
    const nodeId = "0f8fad5b-d004-4fca-a778-d2e199e2e121";
    await db.updatePricing({ [nodeId]: { "gpt-6.2-sol": { input: 2, output: 10 } } });
    const { pricing, source } = await repo.resolvePricingWithSource(nodeId, "gpt-6.2-sol");
    expect(pricing).toEqual({ input: 2, output: 10 });
    expect(source).toBe("pricing");
  });

  it("статическая цена, когда сохранённой нет", async () => {
    // experiential/kimi-k3 есть только в PROVIDER_PRICING.
    const { pricing, source } = await repo.resolvePricingWithSource("experiential", "kimi-k3");
    expect(pricing).toEqual({ input: 3, output: 15, cached: 0.23, reasoning: 15 });
    expect(source).toBe("pricing");
  });

  it("models.dev подключается, когда своих цен нет (source 'models.dev')", async () => {
    // У модели-фиксницы нет ни своей цены, ни записи в MODEL_PRICING /
    // PATTERN_PRICING (реальный id нельзя: каноническая таблица апстрима
    // пополняется, и gpt-6.2-sol с v0.6.2 уже решается статикой) — резервная
    // цена должна прийти из models.dev.
    h.lookup = (id) => (id === "fixture-no-static-model" ? { input: 2, output: 10, cached: 0.1 } : null);
    const { pricing, source } = await repo.resolvePricingWithSource("relayfast", "fixture-no-static-model");
    expect(pricing).toEqual({ input: 2, output: 10, cached: 0.1 });
    expect(source).toBe("models.dev");

    // Приоритет: своя цена провайдера перекрывает models.dev.
    await db.updatePricing({ relayfast: { "fixture-no-static-model": { input: 7, output: 8 } } });
    const own = await repo.resolvePricingWithSource("relayfast", "fixture-no-static-model");
    expect(own).toEqual({ pricing: { input: 7, output: 8 }, source: "pricing" });
  });

  it("нет цены нигде → { pricing: null, source: null }", async () => {
    const { pricing, source } = await repo.resolvePricingWithSource("nobody", "nothing-real-xyz");
    expect(pricing).toBeNull();
    expect(source).toBeNull();
  });

  it("provider пустой → сразу статика и models.dev, карта сохранённых цен не смотрится", async () => {
    // Каноническая статическая таблица работает и без провайдера.
    const stat = await repo.resolvePricingWithSource(null, "claude-opus-4-6");
    expect(stat.source).toBe("pricing");
    expect(stat.pricing.input).toBe(5);
    expect(stat.pricing.output).toBe(25);

    // Сохранённая цена под пустым ключом не должна возвращаться: шаг по
    // карте цен для пустого provider пропускается.
    await db.updatePricing({ "": { "claude-opus-4-6": { input: 77, output: 77 } } });
    expect((await repo.resolvePricingWithSource(null, "claude-opus-4-6")).pricing.input).toBe(5);
    expect((await repo.resolvePricingWithSource("", "claude-opus-4-6")).pricing.input).toBe(5);

    // Бесплатный суффикс :free — ZERO_PRICING из статики, источник "pricing".
    const free = await repo.resolvePricingWithSource("", "any-model:free");
    expect(free.source).toBe("pricing");
    expect(free.pricing).toEqual({ input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 });

    // Своих цен нет → tiers models.dev.
    h.lookup = (id) => (id === "fixture-no-static-model" ? { input: 2, output: 10 } : null);
    const md = await repo.resolvePricingWithSource(undefined, "fixture-no-static-model");
    expect(md).toEqual({ pricing: { input: 2, output: 10 }, source: "models.dev" });

    // И совсем ничего — null/null.
    h.lookup = () => null;
    const none = await repo.resolvePricingWithSource(null, "nothing-real-xyz");
    expect(none).toEqual({ pricing: null, source: null });
  });

  it("снимок один раз: цены, сохранённые после создания резолвера, в него не попадают", async () => {
    const stale = await repo.createPriceResolver();
    expect(await stale("snapshot-gw", "late-model")).toEqual({ pricing: null, source: null });
    await db.updatePricing({ "snapshot-gw": { "late-model": { input: 5, output: 6 } } });
    // Свежий резолвер цену видит, снимок — нет.
    expect(await repo.resolvePricingWithSource("snapshot-gw", "late-model"))
      .toEqual({ pricing: { input: 5, output: 6 }, source: "pricing" });
    expect(await stale("snapshot-gw", "late-model")).toEqual({ pricing: null, source: null });
  });

  it("resolvePricingWithSource согласован с createPriceResolver", async () => {
    await db.updatePricing({ gateway: { "m-1": { input: 1, output: 2 } } });
    h.lookup = (id) => (id === "m-2" ? { input: 3, output: 4 } : null);
    const resolver = await repo.createPriceResolver();
    expect(await resolver("gateway", "m-1")).toEqual(await repo.resolvePricingWithSource("gateway", "m-1"));
    expect(await resolver("nobody", "m-2")).toEqual(await repo.resolvePricingWithSource("nobody", "m-2"));
    expect((await resolver("nobody", "m-2")).source).toBe("models.dev");
    expect(await resolver("nobody", "m-3")).toEqual({ pricing: null, source: null });
  });

  it.each(["constructor", "__proto__"])("унаследованный ключ карты (%s) ценой не считается — идёт models.dev", async (modelId) => {
    // id модели приходит из запроса; у обычных объектов такой «тариф» унаследован.
    h.lookup = (id) => (id === modelId ? { input: 5, output: 7 } : null);
    expect(await repo.resolvePricingWithSource("gateway", modelId))
      .toEqual({ pricing: { input: 5, output: 7 }, source: "models.dev" });
  });

  it("частично сохранённый тариф модели вне статической таблицы не перекрывает models.dev", async () => {
    // Калькулятору нужны input и output: тариф только с input непригоден.
    await db.updatePricing({ gateway: { "m-partial": { input: 1 } } });
    h.lookup = (id) => (id === "m-partial" ? { input: 5, output: 7 } : null);
    expect(await repo.resolvePricingWithSource("gateway", "m-partial"))
      .toEqual({ pricing: { input: 5, output: 7 }, source: "models.dev" });
  });
});
