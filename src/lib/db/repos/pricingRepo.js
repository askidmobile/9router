import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";
import { bumpCatalogRevision } from "../helpers/revision.js";
import { setPricingMeta, getPricingMeta, clearPricingMeta, pricingSourceRank } from "./pricingMetaRepo.js";
import { getModelsDevPriceLookup } from "../../modelsDev/modalPricing.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

let cache = { value: null, expiresAt: 0 };

function invalidate() {
  cache = { value: null, expiresAt: 0 };
}

async function getUserPricing() {
  return await pricingKv.getAll();
}

export async function getPricing() {
  const now = Date.now();
  if (cache.value && cache.expiresAt > now) return cache.value;

  const userPricing = await getUserPricing();
  const { PROVIDER_PRICING } = await import("open-sse/providers/pricing.js");
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  cache = { value: merged, expiresAt: now + CACHE_TTL_MS };
  return merged;
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const userPricing = await getUserPricing();
  if (provider) {
    // Saved prices are keyed by the ALIAS the dashboard writes (see
    // getProviderAlias() consumers), while callers hand us the registry id the
    // request pipeline uses — `requesty` vs `req`, `github` vs `gh`. Without
    // this second lookup a saved price is invisible to exactly the providers
    // whose id and alias differ, and the journal falls back to a static rate.
    const { PROVIDER_ID_TO_ALIAS } = await import("open-sse/config/providerModels.js");
    const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
    if (userPricing[provider]?.[model]) return userPricing[provider][model];
    if (alias !== provider && userPricing[alias]?.[model]) return userPricing[alias][model];
  }
  // Ступень «цена models.dev из синхронизируемого каталога» (апстрим v0.5.128,
  // getCatalogPricing) сюда не перенесена: порядок цены в форке задаёт
  // createPriceResolver() ниже — сохранённая → статические таблицы → models.dev.
  // Журнал, попадающий сюда без готовой стоимости, не должен ставить models.dev
  // выше статики.
  const { getPricingForModel: resolveConst } = await import("open-sse/providers/pricing.js");
  return resolveConst(provider, model);
}

// Atomic merge inside transaction (per-provider read-modify-write).
//
// `options` records provenance for every model written in this batch
// (`{ source, updatedAt, url }`). It is optional so the existing call sites keep
// working; without it the numbers are still stored, they just stay unattributed.
export async function updatePricing(pricingData, options = {}) {
  const db = await getAdapter();

  // Provenance ranks gate the numbers too, not just the label: a models.dev
  // import must not replace rates a provider's own catalog published, or the
  // dashboard would show provider numbers under a models.dev label (or worse,
  // models.dev numbers labelled as the provider's).
  let data = pricingData;
  if (options.source) {
    const existing = await getPricingMeta();
    data = {};
    for (const [provider, models] of Object.entries(pricingData)) {
      const kept = {};
      for (const [model, pricing] of Object.entries(models || {})) {
        const previous = existing[provider]?.[model];
        if (previous && pricingSourceRank(previous.source) > pricingSourceRank(options.source)) continue;
        kept[model] = pricing;
      }
      if (Object.keys(kept).length) data[provider] = kept;
    }
    if (Object.keys(data).length === 0) {
      invalidate();
      return await getUserPricing();
    }
  }

  db.transaction(() => {
    for (const [provider, models] of Object.entries(data)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = pricing;
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
  });
  invalidate();
  if (options.source) {
    // Only models that actually landed get a new provenance record.
    for (const [provider, models] of Object.entries(data)) {
      await setPricingMeta(provider, Object.keys(models || {}), options);
    }
  }
  bumpCatalogRevision();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
  });
  invalidate();
  await clearPricingMeta(provider || null, model || null);
  bumpCatalogRevision();
  return await getUserPricing();
}

export async function resetAllPricing() {
  await pricingKv.clear();
  invalidate();
  await clearPricingMeta();
  bumpCatalogRevision();
  return {};
}

/**
 * Резолвер цены с источником (спека 2026-12-02-openrouter-cost-usage, FR-002):
 * один снимок состояния на вызов, дальше разрешение — синхронное.
 *
 * Единицы всех тарифов — USD за 1M токенов. Для нод ключ цен — UUID ноды
 * (его же используют журнал и маршрутизация). Ограничение: memCache models.dev
 * не видит внешнюю запись в SQLite до обновления кеша в процессе — новая
 * цена models.dev подхватится только после обновления кеша.
 *
 * Порядок разрешения:
 *   1. сохранённая цена: prices[provider]?.[model] ?? prices[alias]?.[model]
 *      (алиас — ключ, под которым дашборд пишет цены: requesty → req);
 *   2. статические таблицы open-sse: resolvePricing(provider, model),
 *      затем resolvePricing(alias, model);
 *   3. модальная цена models.dev по базовому id модели;
 *   4. { pricing: null, source: null }.
 *
 * Внутренние ранги ("provider-table", "free", "stored") наружу не отдаются:
 * и сохранённая, и статическая цена помечаются source: "pricing", резервная
 * models.dev — source: "models.dev".
 *
 * provider пустой или не строка — шаг 1 пропускается: карта сохранённых цен
 * ключуется провайдером, а статические канонические таблицы, :free и
 * models.dev от провайдера не зависят.
 *
 * @returns {Promise<(provider: string, model: string) => { pricing: object|null, source: "pricing"|"models.dev"|null }>}
 */
export async function createPriceResolver() {
  const prices = await getPricing();
  const modelsDev = await getModelsDevPriceLookup();
  const { resolvePricing } = await import("open-sse/providers/pricing.js");
  const { PROVIDER_ID_TO_ALIAS } = await import("open-sse/config/providerModels.js");

  // Собственное свойство карты: унаследованные Object.prototype / constructor
  // не считаются ценой (id модели приходит из запроса клиента).
  const ownPrice = (models, modelId) => (
    models && typeof models === "object" && Object.hasOwn(models, modelId) ? models[modelId] : undefined
  );
  // Пригодный тариф: калькулятору нужны и input, и output — конечные и
  // неотрицательные. Частично сохранённый тариф модели вне статической таблицы
  // и унаследованные ключи непригодны и не должны перекрывать следующую ступень.
  const usableRate = (rate) => !!rate && typeof rate === "object"
    && Number.isFinite(rate.input) && rate.input >= 0
    && Number.isFinite(rate.output) && rate.output >= 0;

  return (provider, model) => {
    const hasProvider = typeof provider === "string" && provider.length > 0;
    const alias = hasProvider ? (PROVIDER_ID_TO_ALIAS[provider] || provider) : null;

    // 1. Сохранённая цена: ключ — id провайдера или UUID ноды, вторым шагом
    // алиас, под которым дашборд пишет цены.
    if (hasProvider) {
      const byId = ownPrice(prices[provider], model);
      const saved = usableRate(byId) ? byId : ownPrice(prices[alias], model);
      if (usableRate(saved)) return { pricing: saved, source: "pricing" };
    }

    // 2. Статические таблицы (provider-table → free → model-table → pattern).
    let staticHit = resolvePricing(hasProvider ? provider : null, model).pricing;
    if (!usableRate(staticHit) && hasProvider && alias !== provider) {
      staticHit = resolvePricing(alias, model).pricing;
    }
    if (usableRate(staticHit)) return { pricing: staticHit, source: "pricing" };

    // 3. Резервная цена models.dev по базовому id модели (синхронный индекс).
    const fallback = model ? modelsDev(model) : null;
    if (fallback) return { pricing: fallback, source: "models.dev" };

    // 4. Цены нет нигде.
    return { pricing: null, source: null };
  };
}

/**
 * Разовое разрешение цены с источником; то же, что (await createPriceResolver())(provider, model).
 * См. createPriceResolver — единицы, порядок и ограничения описаны там.
 *
 * @param {string} provider - id провайдера (для нод — UUID ноды)
 * @param {string} model - id модели
 * @returns {Promise<{ pricing: object|null, source: "pricing"|"models.dev"|null }>}
 */
export async function resolvePricingWithSource(provider, model) {
  const resolver = await createPriceResolver();
  return resolver(provider, model);
}
