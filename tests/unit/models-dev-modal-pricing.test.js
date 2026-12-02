// Модальный индекс цен models.dev (спека 2026-12-02-openrouter-cost-usage,
// FR-002): резервная цена для членов комбо без собственного тарифа.
//
// Фиксируемое поведение:
// - базовый id модели — подстрока после последнего "/", сравнение без учёта
//   регистра (в каталоге модели бывают и "vendor/model", и "model");
// - пара (input, output) участвует, только если оба поля — конечные
//   неотрицательные числа; кривые записи (NaN, строки, отрицательные,
//   Infinity, отсутствие поля) пропускаются целиком;
// - мода по паре среди всех провайдеров; (0,0) исключается при наличии
//   платных записей; (0, paid) остаётся; все нулевые → { input: 0, output: 0 };
// - при равенстве частот — большая input, при равенстве и её — меньшая output
//   (стабильный порядок независимо от обхода объекта);
// - cached (из cache_read) и cache_creation (из cache_write) — модальное
//   значение внутри победившей группы (при равенстве — большее); если поля
//   нет ни у одной записи группы — ключа в результате нет;
// - ключ модели и raw.id могут расходиться — берётся raw.id || key;
// - getModelsDevPriceLookup (сети нет — getCatalog не вызывается никогда):
//   горячий путь отдаёт построенный индекс без обращений к БД в окне
//   VERSION_TTL_MS; по истечении окна читается только малый ключ fetchedAt
//   (readStoredFetchedAt), каталог перечитывается ровно при смене версии,
//   причём перед этим сбрасывается memCache (invalidateStoredCatalogCache);
//   пустой кеш запоминается на окно MISS_TTL_MS — null-lookup без обращений
//   к БД; конкурентные вызовы делят один промис; любая ошибка → null-lookup
//   без throw, состояние не ломается.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state = {
    version: 0,        // что отдаёт readStoredFetchedAt (0 — версии/кеша нет)
    catalog: null,     // что отдаёт peekCatalog как каталог
    failVersion: null, // ошибка чтения малого ключа fetchedAt
    failPeek: null,    // ошибка чтения каталога
  };
  let versionCalls = 0;
  let peekCalls = 0;
  let invalidateCalls = 0;
  let networkCalls = 0;
  return {
    state,
    get versionCalls() {
      return versionCalls;
    },
    get peekCalls() {
      return peekCalls;
    },
    get invalidateCalls() {
      return invalidateCalls;
    },
    get networkCalls() {
      return networkCalls;
    },
    resetCounters() {
      versionCalls = 0;
      peekCalls = 0;
      invalidateCalls = 0;
      networkCalls = 0;
    },
    readStoredFetchedAt: async () => {
      versionCalls += 1;
      if (state.failVersion) throw state.failVersion;
      return state.version;
    },
    peekCatalog: async () => {
      peekCalls += 1;
      if (state.failPeek) throw state.failPeek;
      return state.catalog
        ? { catalog: state.catalog, fetchedAt: state.version }
        : { catalog: null, fetchedAt: 0 };
    },
    invalidateStoredCatalogCache: () => {
      invalidateCalls += 1;
    },
    // Сетевой getCatalog не должен вызываться никогда — только кеш.
    getCatalog: async () => {
      networkCalls += 1;
      throw new Error("getCatalog must not be called from modalPricing");
    },
  };
});

vi.mock("../../src/lib/modelsDev/index.js", () => ({
  readStoredFetchedAt: () => h.readStoredFetchedAt(),
  peekCatalog: () => h.peekCatalog(),
  invalidateStoredCatalogCache: () => h.invalidateStoredCatalogCache(),
  getCatalog: () => h.getCatalog(),
}));

import {
  buildModalPriceIndex,
  getModelsDevPriceLookup,
  VERSION_TTL_MS,
  MISS_TTL_MS,
  __resetForTests,
} from "../../src/lib/modelsDev/modalPricing.js";

// Каталог в форме models.dev: { "<providerId>": { name, models: { "<key>": raw } } }.
function catalogOf(modelsByProvider) {
  const catalog = {};
  for (const [provider, models] of Object.entries(modelsByProvider)) {
    catalog[provider] = { name: provider, models };
  }
  return catalog;
}

function model(cost, id) {
  const entry = { cost };
  if (id !== undefined) entry.id = id;
  return entry;
}

beforeEach(() => {
  __resetForTests();
  h.state.version = 0;
  h.state.catalog = null;
  h.state.failVersion = null;
  h.state.failPeek = null;
  h.resetCounters();
});

describe("buildModalPriceIndex — мода по паре (input, output)", () => {
  it("уникальная пара отдаётся как есть", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      prov: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
    }));
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 10 });
  });

  it("мода по частоте среди всех провайдеров каталога", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
      b: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
      c: { "gpt-x": model({ input: 5, output: 20 }, "gpt-x") },
    }));
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 10 });
  });

  it("равенство частот — большая input", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 1, output: 50 }, "m") },
      b: { m: model({ input: 3, output: 50 }, "m") },
    }));
    expect(lookup("m")).toEqual({ input: 3, output: 50 });
  });

  it("равенство частот и input — меньшая output", () => {
    // Порядок провайдеров не должен влиять: полный компаратор
    // (частота ↓, input ↑, output ↑) даёт единственного победителя.
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 3, output: 20 }, "m") },
      b: { m: model({ input: 3, output: 10 }, "m") },
      c: { m: model({ input: 3, output: 10 }, "m") },
    }));
    expect(lookup("m")).toEqual({ input: 3, output: 10 });
  });

  it("пара (0,0) исключается, если есть хоть одна платная запись", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 0, output: 0 }, "m") },
      b: { m: model({ input: 0, output: 0 }, "m") },
      c: { m: model({ input: 0, output: 0 }, "m") },
      d: { m: model({ input: 2, output: 10 }, "m") },
    }));
    expect(lookup("m")).toEqual({ input: 2, output: 10 });
  });

  it("пара (0, paid) остаётся кандидатом моды", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 0, output: 5 }, "m") },
      b: { m: model({ input: 0, output: 5 }, "m") },
      c: { m: model({ input: 1, output: 1 }, "m") },
    }));
    expect(lookup("m")).toEqual({ input: 0, output: 5 });
  });

  it("все записи нулевые → { input: 0, output: 0 }", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 0, output: 0 }, "m") },
      b: { m: model({ input: 0, output: 0 }, "m") },
    }));
    expect(lookup("m")).toEqual({ input: 0, output: 0 });
  });
});

describe("buildModalPriceIndex — кривые записи", () => {
  it("NaN, строки, отрицательные, Infinity и отсутствие поля пропускаются", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: {
        bad1: model({ input: NaN, output: 10 }, "bad1"),
        bad2: model({ input: 1, output: "10" }, "bad2"),
        bad3: model({ input: -1, output: 10 }, "bad3"),
        bad4: model({ output: 10 }, "bad4"),
        bad5: model({ input: 1 }, "bad5"),
        bad6: model({ input: Infinity, output: 1 }, "bad6"),
        bad7: null,
        bad8: { id: "bad8" },
        ok: model({ input: 4, output: 8 }, "ok"),
      },
    }));
    expect(lookup("bad1")).toBeNull();
    expect(lookup("bad2")).toBeNull();
    expect(lookup("bad3")).toBeNull();
    expect(lookup("bad4")).toBeNull();
    expect(lookup("bad5")).toBeNull();
    expect(lookup("bad6")).toBeNull();
    expect(lookup("bad7")).toBeNull();
    expect(lookup("bad8")).toBeNull();
    expect(lookup("ok")).toEqual({ input: 4, output: 8 });
  });

  it("кривая запись не отдаёт моду своей частотой", () => {
    const catalog = catalogOf({
      a: { m: model({ input: 2, output: 10 }, "m") },
      // Строка вместо числа — запись не считается; если бы считалась,
      // пара (2,10) выиграла бы частотой 2:1.
      b: { m: model({ input: "2", output: 10 }, "m") },
      c: { m: model({ input: 5, output: 20 }, "m") },
    });
    // Частоты равны — побеждает большая input.
    expect(buildModalPriceIndex(catalog).lookup("m")).toEqual({ input: 5, output: 20 });
  });
});

describe("buildModalPriceIndex — базовый id модели", () => {
  it("срезает префикс провайдера и сравнивает без учёта регистра", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { "vendor/gpt-x": model({ input: 2, output: 10 }, "vendor/gpt-x") },
      b: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
      c: { "GPT-X": model({ input: 3, output: 12 }, "GPT-X") },
    }));
    // "vendor/gpt-x" и "gpt-x" — одна базовая запись: пара (2,10)×2 против (3,12)×1.
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 10 });
    expect(lookup("VENDOR/GPT-X")).toEqual({ input: 2, output: 10 });
    expect(lookup("GPT-X")).toEqual({ input: 2, output: 10 });
    expect(lookup("other/gpt-x")).toEqual({ input: 2, output: 10 });
  });

  it("ключ модели и raw.id могут расходиться — берётся raw.id || key", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { "display-key": { id: "realid/gpt-x", cost: { input: 1, output: 2 } } },
      b: { "gpt-x": model({ input: 1, output: 2 }, "gpt-x") },
    }));
    // Обе записи сводятся к базовому id "gpt-x": пара (1,2)×2.
    expect(lookup("gpt-x")).toEqual({ input: 1, output: 2 });
    expect(lookup("realid/gpt-x")).toEqual({ input: 1, output: 2 });
    // Сам ключ каталога при живом raw.id не участвует.
    expect(lookup("display-key")).toBeNull();
  });

  it("без raw.id используется ключ записи", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { "gpt-x": { cost: { input: 1, output: 2 } } },
    }));
    expect(lookup("gpt-x")).toEqual({ input: 1, output: 2 });
  });

  it("пустой или неизвестный id → null", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 1, output: 2 }, "m") },
    }));
    expect(lookup("nope")).toBeNull();
    expect(lookup("nope/m")).not.toBeNull(); // префикс не мешает
    expect(lookup("")).toBeNull();
    expect(lookup(null)).toBeNull();
    expect(lookup(undefined)).toBeNull();
  });
});

describe("buildModalPriceIndex — cached/cache_creation", () => {
  it("мода cache-полей внутри победившей группы; при равенстве — большее", () => {
    const catalog = catalogOf({
      a: { m: { id: "m", cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } } },
      b: { m: { id: "m", cost: { input: 2, output: 10, cache_read: 0.1 } } },
      c: { m: { id: "m", cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 9 } } },
      d: { m: model({ input: 2, output: 10 }, "m") }, // без cache-полей
    });
    const { lookup } = buildModalPriceIndex(catalog);
    // Победившая группа — все записи с парой (2,10). cached: 0.1×2 против
    // 0.2×1 → 0.1; cache_creation: 2.5 и 9 по разу → большее, 9.
    expect(lookup("m")).toEqual({ input: 2, output: 10, cached: 0.1, cache_creation: 9 });
  });

  it("нет cache-полей ни у одной записи победившей группы — ключей нет", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { m: model({ input: 2, output: 10 }, "m") },
      b: { m: model({ input: 2, output: 10 }, "m") },
    }));
    expect(lookup("m")).toEqual({ input: 2, output: 10 });
    expect(lookup("m")).not.toHaveProperty("cached");
    expect(lookup("m")).not.toHaveProperty("cache_creation");
  });

  it("cache-поля проигравших пар не попадают в результат", () => {
    const catalog = catalogOf({
      a: { m: { id: "m", cost: { input: 1, output: 3, cache_read: 99 } } },
      b: { m: model({ input: 2, output: 10 }, "m") },
      c: { m: model({ input: 2, output: 10 }, "m") },
    });
    expect(buildModalPriceIndex(catalog).lookup("m")).toEqual({ input: 2, output: 10 });
  });

  it("кривое cache-значение (строка) пропускается", () => {
    const catalog = catalogOf({
      a: { m: { id: "m", cost: { input: 2, output: 10, cache_read: "0.1" } } },
      b: { m: { id: "m", cost: { input: 2, output: 10, cache_read: 0.3 } } },
    });
    expect(buildModalPriceIndex(catalog).lookup("m")).toEqual({ input: 2, output: 10, cached: 0.3 });
  });
});

describe("buildModalPriceIndex — пустой каталог", () => {
  it("lookup всегда null", () => {
    expect(buildModalPriceIndex({}).lookup("anything")).toBeNull();
    expect(buildModalPriceIndex(null).lookup("anything")).toBeNull();
    expect(buildModalPriceIndex(undefined).lookup("anything")).toBeNull();
    expect(buildModalPriceIndex("garbage").lookup("anything")).toBeNull();
  });

  it("провайдер без models пропускается", () => {
    const { lookup } = buildModalPriceIndex({ broken: { name: "no models here" } });
    expect(lookup("anything")).toBeNull();
  });
});

describe("getModelsDevPriceLookup", () => {
  // Фейковые таймеры: окна VERSION_TTL_MS / MISS_TTL_MS проверяются сдвигом
  // системного времени, реальных таймеров реализация не использует.
  const BASE_TIME = 1_700_000_000_000;
  let clock = BASE_TIME;
  function tick(ms) {
    clock += ms;
    vi.setSystemTime(clock);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    clock = BASE_TIME;
    vi.setSystemTime(clock);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function cacheWith(cost) {
    h.state.version = 1000;
    h.state.catalog = catalogOf({ a: { "gpt-x": model(cost, "gpt-x") } });
  }

  it("строит lookup из кеша: малый ключ, затем каталог; сети нет", async () => {
    cacheWith({ input: 2, output: 10 });
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 10 });
    expect(lookup("vendor/gpt-x")).toEqual({ input: 2, output: 10 });
    expect(lookup("unknown")).toBeNull();
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(1);
    expect(h.invalidateCalls).toBe(1);
    expect(h.networkCalls).toBe(0);
  });

  it("горячий путь: до истечения VERSION_TTL_MS повторные вызовы не обращаются к БД", async () => {
    cacheWith({ input: 2, output: 10 });
    const first = await getModelsDevPriceLookup();
    h.resetCounters();
    tick(VERSION_TTL_MS - 1);
    const second = await getModelsDevPriceLookup();
    // Индекс уже построен и версия проверялась недавно: ни малого ключа,
    // ни каталога; перестройка создала бы новую функцию.
    expect(second).toBe(first);
    expect(h.versionCalls).toBe(0);
    expect(h.peekCalls).toBe(0);
    expect(h.invalidateCalls).toBe(0);
  });

  it("после VERSION_TTL_MS версия та же → читается только малый ключ, каталог не трогается", async () => {
    cacheWith({ input: 2, output: 10 });
    const first = await getModelsDevPriceLookup();
    h.resetCounters();
    tick(VERSION_TTL_MS);
    const second = await getModelsDevPriceLookup();
    // Версия совпала: только дешёвая проверка fetchedAt, без сброса кеша и
    // без чтения каталога; индекс не перестраивается.
    expect(second).toBe(first);
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(0);
    expect(h.invalidateCalls).toBe(0);
    // Проверка сдвигает окно доверия: ещё через TTL — снова только малый ключ.
    h.resetCounters();
    tick(VERSION_TTL_MS);
    const third = await getModelsDevPriceLookup();
    expect(third).toBe(second);
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(0);
  });

  it("после VERSION_TTL_MS версия изменилась → кеш сброшен, каталог перечитан ровно один раз", async () => {
    cacheWith({ input: 2, output: 10 });
    const first = await getModelsDevPriceLookup();
    expect(first("gpt-x")).toEqual({ input: 2, output: 10 });

    h.resetCounters();
    tick(VERSION_TTL_MS);
    h.state.version = 2000;
    h.state.catalog = catalogOf({ a: { "gpt-x": model({ input: 4, output: 20 }, "gpt-x") } });
    const second = await getModelsDevPriceLookup();
    // Версия другая: memCache сброшен, каталог перечитан один раз, индекс
    // пересобран (другая ссылка) и отдаёт новые цены.
    expect(second).not.toBe(first);
    expect(second("gpt-x")).toEqual({ input: 4, output: 20 });
    expect(h.invalidateCalls).toBe(1);
    expect(h.peekCalls).toBe(1);
    expect(h.versionCalls).toBe(1);
  });

  it("пустой кеш (версии нет): в окне MISS_TTL_MS один малый ключ на все вызовы", async () => {
    h.state.version = 0; // кеша нет
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toBeNull();
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(0); // каталог за пустой версией не читается

    h.resetCounters();
    tick(MISS_TTL_MS - 1);
    const second = await getModelsDevPriceLookup();
    // Промах запомнен: null-lookup без обращений к БД.
    expect(second).toBe(lookup);
    expect(h.versionCalls).toBe(0);
    expect(h.peekCalls).toBe(0);

    // После окна версия перепроверяется; кеш всё ещё пуст → промах продлевается.
    tick(1);
    const third = await getModelsDevPriceLookup();
    expect(third).toBe(lookup);
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(0);
  });

  it("после окна промаха появившаяся версия собирается в индекс", async () => {
    h.state.version = 0; // кеша нет
    expect((await getModelsDevPriceLookup())("gpt-x")).toBeNull();

    tick(MISS_TTL_MS);
    h.state.version = 5000;
    h.state.catalog = catalogOf({ a: { "gpt-x": model({ input: 3, output: 9 }, "gpt-x") } });
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toEqual({ input: 3, output: 9 });
    expect(h.peekCalls).toBe(1);
    expect(h.networkCalls).toBe(0);
  });

  it("кривой каталог (не объект) → null-lookup, мемоизируется на версию", async () => {
    h.state.version = 1000;
    h.state.catalog = "garbage";
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toBeNull();
    // Та же версия после TTL: nullLookup не перестраивается.
    h.resetCounters();
    tick(VERSION_TTL_MS);
    const second = await getModelsDevPriceLookup();
    expect(second).toBe(lookup);
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(0);
  });

  it("пустой каталог {} при живой версии → lookup null", async () => {
    h.state.version = 1000;
    h.state.catalog = {};
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("anything")).toBeNull();
    expect(h.networkCalls).toBe(0);
  });

  it("ошибка чтения версии → null без throw, состояние не ломается", async () => {
    h.state.failVersion = new Error("kv is broken");
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toBeNull();
    // Ошибка не запоминается: следующий вызов проверяет версию снова.
    h.state.failVersion = null;
    cacheWith({ input: 2, output: 10 });
    const recovered = await getModelsDevPriceLookup();
    expect(recovered("gpt-x")).toEqual({ input: 2, output: 10 });
  });

  it("ошибка peekCatalog → null без throw, состояние не ломается", async () => {
    h.state.version = 1000;
    h.state.failPeek = new Error("catalog read failed");
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toBeNull();
    h.state.failPeek = null;
    h.state.catalog = catalogOf({ a: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") } });
    const recovered = await getModelsDevPriceLookup();
    expect(recovered("gpt-x")).toEqual({ input: 2, output: 10 });
  });

  it("конкурентные вызовы делят один промис — версия и каталог читаются один раз", async () => {
    cacheWith({ input: 2, output: 10 });
    const p1 = getModelsDevPriceLookup();
    const p2 = getModelsDevPriceLookup();
    expect(p2).toBe(p1);
    const [l1, l2] = await Promise.all([p1, p2]);
    expect(l2).toBe(l1);
    expect(l1("gpt-x")).toEqual({ input: 2, output: 10 });
    expect(h.versionCalls).toBe(1);
    expect(h.peekCalls).toBe(1);
    expect(h.networkCalls).toBe(0);
  });

  it("getCatalog (сетевой) не вызывается ни разу ни в одном сценарии", async () => {
    cacheWith({ input: 2, output: 10 });
    await getModelsDevPriceLookup();
    tick(VERSION_TTL_MS);
    await getModelsDevPriceLookup();
    tick(VERSION_TTL_MS);
    h.state.version = 2000;
    await getModelsDevPriceLookup();
    expect(h.networkCalls).toBe(0);
  });

  it("версия есть, строки каталога нет: промах на MISS_TTL_MS, а не на VERSION_TTL_MS", async () => {
    h.state.version = 1000;
    h.state.catalog = null;
    const lookup = await getModelsDevPriceLookup();
    expect(lookup("gpt-x")).toBeNull();

    // Внутри окна промаха — без обращений к БД.
    h.resetCounters();
    tick(MISS_TTL_MS - 1);
    await getModelsDevPriceLookup();
    expect(h.versionCalls).toBe(0);

    // Через минуту версия перепроверяется; каталог появился — индекс собран.
    h.resetCounters();
    tick(1);
    h.state.catalog = catalogOf({ a: { "gpt-x": model({ input: 3, output: 9 }, "gpt-x") } });
    const fresh = await getModelsDevPriceLookup();
    expect(fresh("gpt-x")).toEqual({ input: 3, output: 9 });
    expect(h.peekCalls).toBe(1);
  });

  it("чтение, начатое до сброса кеша, вернуло старую пару «каталог, версия» → перечитывание", async () => {
    h.state.version = 2000;
    h.state.catalog = catalogOf({ a: { "gpt-x": model({ input: 4, output: 20 }, "gpt-x") } });
    const realPeek = h.peekCatalog;
    let call = 0;
    h.peekCatalog = async () => {
      call += 1;
      // Первый ответ — чтение, начатое до сброса: старый каталог под старой версией.
      if (call === 1) {
        return { catalog: catalogOf({ a: { "gpt-x": model({ input: 1, output: 1 }, "gpt-x") } }), fetchedAt: 1000 };
      }
      return realPeek();
    };
    try {
      const lookup = await getModelsDevPriceLookup();
      expect(lookup("gpt-x")).toEqual({ input: 4, output: 20 });
      expect(call).toBe(2);
    } finally {
      h.peekCatalog = realPeek;
    }
  });
});

describe("buildModalPriceIndex — границы тарифов", () => {
  it("невероятный тариф (выше MAX_RATE_PER_MILLION) не участвует в моде и не выигрывает при равенстве", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
      b: { "gpt-x": model({ input: 1e12, output: 1e12 }, "gpt-x") },
    }));
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 10 });
  });

  it("невероятный тариф кеша отбрасывается, остальные поля записи живы", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      a: { "gpt-x": model({ input: 2, output: 10, cache_read: 1e12, cache_write: 0.2 }, "gpt-x") },
    }));
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 10, cache_creation: 0.2 });
  });

  it.each([false, true])("равенство частот 1:1 по output — меньший выход (обратный порядок обхода: %s)", (reverse) => {
    const providers = {
      a: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
      b: { "gpt-x": model({ input: 2, output: 4 }, "gpt-x") },
    };
    const entries = Object.entries(providers);
    if (reverse) entries.reverse();
    const { lookup } = buildModalPriceIndex(catalogOf(Object.fromEntries(entries)));
    expect(lookup("gpt-x")).toEqual({ input: 2, output: 4 });
  });

  it("равенство частот 1:1 по input — больший вход (обратный порядок обхода)", () => {
    const { lookup } = buildModalPriceIndex(catalogOf({
      b: { "gpt-x": model({ input: 3, output: 10 }, "gpt-x") },
      a: { "gpt-x": model({ input: 2, output: 10 }, "gpt-x") },
    }));
    expect(lookup("gpt-x")).toEqual({ input: 3, output: 10 });
  });
});
