// Модальный индекс цен models.dev: резервная цена для членов комбо без
// собственного тарифа (спека 2026-12-02-openrouter-cost-usage, FR-002).
//
// Строится по кешу каталога (peekCatalog, без сети) и отдаёт синхронный
// lookup по базовому id модели. Тарифы — USD за 1M токенов, форма
// результата как у normalizeModel: { input, output, cached?, cache_creation? }.
// Актуальность индекса сверяется по малому ключу fetchedAt не чаще раза в
// VERSION_TTL_MS: тёплый memCache index.js сам не показывает обновление
// кеша, сделанное другим процессом (дашбордом), — при смене версии кеш
// сбрасывается и каталог перечитывается.

import { invalidateStoredCatalogCache, peekCatalog, readStoredFetchedAt } from "./index.js";

// Верхняя граница тарифа — USD за 1M токенов. Самые дорогие модели каталога
// стоят сотни долларов за миллион; всё, что выше, — испорченная запись, а не
// цена, и в моде не участвует (иначе выброс выигрывал бы при равенстве частот
// и улетал в стоимость ответа и журнала).
const MAX_RATE_PER_MILLION = 10000;

// Валидный тариф — конечное число в [0, MAX_RATE_PER_MILLION]. Записи с
// NaN/строками/отрицательными/Infinity в (input, output) в моде не участвуют;
// отсутствующие поля нулями не подменяются.
function isValidRate(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_RATE_PER_MILLION;
}

// Базовый id — подстрока после последнего "/"; сравнение без учёта регистра:
// в каталоге модели бывают и "vendor/model", и "model".
function baseModelId(modelId) {
  const raw = String(modelId ?? "");
  const slash = raw.lastIndexOf("/");
  const base = slash >= 0 ? raw.slice(slash + 1) : raw;
  return base.toLowerCase();
}

// Мода по числовым значениям; при равенстве частот — большее значение
// (полный порядок, итог не зависит от порядка обхода).
function modalNumber(values) {
  const counts = new Map();
  for (const value of values) {
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  let best;
  for (const [value, count] of counts) {
    if (!best || count > best.count || (count === best.count && value > best.value)) {
      best = { value, count };
    }
  }
  return best.value;
}

/**
 * Построить синхронный индекс «базовый id модели → модальная цена» по
 * каталогу models.dev.
 *
 * @param {object|null} catalog - сырой каталог models.dev
 *   ({ "<providerId>": { name, models: { "<modelId>": { id, cost: {...} } } } }).
 * @returns {{ lookup(modelId: string): object|null }} lookup возвращает
 *   { input, output, cached?, cache_creation? } (USD за 1M) или null.
 */
export function buildModalPriceIndex(catalog) {
  const groups = new Map(); // base id → записи { input, output, cached, cacheCreation }
  for (const providerEntry of Object.values(catalog || {})) {
    const models = providerEntry && typeof providerEntry === "object" ? providerEntry.models : null;
    if (!models || typeof models !== "object") continue;
    for (const [key, raw] of Object.entries(models)) {
      const entry = raw && typeof raw === "object" ? raw : null;
      const cost = entry && entry.cost && typeof entry.cost === "object" ? entry.cost : null;
      if (!cost) continue;
      const input = cost.input;
      const output = cost.output;
      if (!isValidRate(input) || !isValidRate(output)) continue;
      // Ключ модели и raw.id могут расходиться — берём raw.id || key
      // (так же делает getExactModelFallbacks).
      const modelId = (typeof entry.id === "string" && entry.id) || key;
      const base = baseModelId(modelId);
      if (!base) continue;
      let group = groups.get(base);
      if (!group) {
        group = [];
        groups.set(base, group);
      }
      group.push({
        input,
        output,
        cached: isValidRate(cost.cache_read) ? cost.cache_read : undefined,
        cacheCreation: isValidRate(cost.cache_write) ? cost.cache_write : undefined,
      });
    }
  }

  const index = new Map();
  for (const [base, records] of groups) {
    // Пары (0,0) — «бесплатно» — исключаем, если среди записей есть хоть
    // одна платная (input > 0 || output > 0); (0, paid) платной считается
    // и остаётся. Все нулевые → мода (0,0).
    const isPaid = (record) => record.input > 0 || record.output > 0;
    const candidates = records.some(isPaid) ? records.filter(isPaid) : records;

    // Мода по паре (input, output): частота ↓; при равенстве — input ↑;
    // при равенстве и её — output ↓ (меньшая). Полный порядок даёт
    // стабильный результат независимо от порядка обхода каталога.
    const pairs = new Map();
    for (const record of candidates) {
      const pairKey = `${record.input}|${record.output}`;
      pairs.set(pairKey, (pairs.get(pairKey) || 0) + 1);
    }
    let winner;
    for (const [pairKey, count] of pairs) {
      const separator = pairKey.indexOf("|");
      const input = Number(pairKey.slice(0, separator));
      const output = Number(pairKey.slice(separator + 1));
      const better = !winner
        || count > winner.count
        || (count === winner.count
          && (input > winner.input || (input === winner.input && output < winner.output)));
      if (better) winner = { input, output, count };
    }

    const rates = { input: winner.input, output: winner.output };

    // cached/cache_creation — мода внутри победившей группы (записи с той же
    // парой (input, output)); при равенстве — большее. Если поля нет ни у
    // одной записи группы — ключа в результате нет.
    const winners = candidates.filter((r) => r.input === winner.input && r.output === winner.output);
    const cachedValues = winners.map((r) => r.cached).filter((v) => v !== undefined);
    if (cachedValues.length) rates.cached = modalNumber(cachedValues);
    const cacheCreationValues = winners.map((r) => r.cacheCreation).filter((v) => v !== undefined);
    if (cacheCreationValues.length) rates.cache_creation = modalNumber(cacheCreationValues);

    index.set(base, rates);
  }

  return {
    // Отдаём копию, чтобы вызов не мог испортить общий индекс.
    lookup(modelId) {
      if (typeof modelId !== "string" || !modelId) return null;
      const rates = index.get(baseModelId(modelId));
      return rates ? { ...rates } : null;
    },
  };
}

// Lookup, всегда возвращающий null: пустой/кривой кеш или ошибка (fail-open).
function nullLookup() {
  return null;
}

// Окно доверия версии: столько времени построенный индекс отдаётся без
// обращений к БД; по истечении окна сверяется только малый ключ fetchedAt.
export const VERSION_TTL_MS = 10 * 60 * 1000;
// Окно промаха: столько времени пустой кеш (версии нет) не перепроверяется —
// запросы без своей цены не ходят в БД на каждый вызов.
export const MISS_TTL_MS = 60 * 1000;

// Мемоизация индекса по версии кеша (fetchedAt): каталог читается один раз
// на версию, версия сверяется по БД не чаще раза в VERSION_TTL_MS.
let memo = { fetchedAt: null, lookup: null };
let checkedAt = 0; // время последней успешной проверки версии
let missUntil = 0; // активное окно промаха пустого кеша (0 — не активен)
let inFlight = null;

// Догнать состояние по БД: малый ключ fetchedAt → при смене версии сброс
// memCache index.js и перечитывание каталога; при пустом кеше — окно промаха.
async function refresh(now) {
  const version = await readStoredFetchedAt();
  if (!version) {
    // Пустой кеш: null-lookup без чтения каталога; повторные проверки версии
    // гасятся окном промаха на MISS_TTL_MS.
    memo = { fetchedAt: null, lookup: nullLookup };
    checkedAt = now;
    missUntil = now + MISS_TTL_MS;
    return;
  }
  missUntil = 0;
  if (memo.lookup && memo.fetchedAt === version) {
    // Версия не изменилась: только сдвинуть окно доверия — индекс и каталог
    // не трогаем.
    checkedAt = now;
    return;
  }
  // Версия изменилась: тёплая память index.js не покажет обновление, сделанное
  // другим процессом, — сбрасываем memCache и перечитываем каталог.
  invalidateStoredCatalogCache();
  let stored = await peekCatalog();
  // Чтение, начатое до сброса (другим вызовом или getCatalog), могло завершиться
  // старой парой «каталог, версия»: сверяем версию и перечитываем один раз.
  if (!stored.catalog || stored.fetchedAt !== version) {
    invalidateStoredCatalogCache();
    stored = await peekCatalog();
  }
  if (!stored.catalog) {
    // Версия есть, строки каталога нет (кеш пишется не одним оператором или
    // повреждён): чтение дёшево, поэтому это промах на короткое окно, а не
    // версия, на которую можно опираться всё окно доверия.
    memo = { fetchedAt: null, lookup: nullLookup };
    checkedAt = now;
    missUntil = now + MISS_TTL_MS;
    return;
  }
  // Кривой, но непустой каталог (не объект) мемоизируется на версию вместе с
  // остальными: перечитывать его каждую минуту дороже, чем минуту подождать.
  memo = {
    fetchedAt: stored.fetchedAt,
    lookup: typeof stored.catalog === "object"
      ? buildModalPriceIndex(stored.catalog).lookup
      : nullLookup,
  };
  checkedAt = now;
}

/**
 * Синхронный lookup модальной цены models.dev по базовому id модели.
 *
 * Только кеш, без сети: до истечения VERSION_TTL_MS построенный индекс
 * отдаётся без обращений к БД; по истечении окна сверяется малый ключ
 * fetchedAt (readStoredFetchedAt) и только при смене версии сбрасывается
 * memCache (invalidateStoredCatalogCache) и перечитывается каталог
 * (peekCatalog). Пустой кеш запоминается на MISS_TTL_MS — в этом окне
 * отдаётся null-lookup без обращений к БД. Пустой или кривой каталог, как и
 * любая ошибка, дают lookup, всегда возвращающий null — без throw, состояние
 * не ломается. Конкурентные вызовы делят один промис (single-flight), чтобы
 * версию и каталог не читать дважды.
 *
 * @returns {Promise<(modelId: string) => object|null>}
 */
export function getModelsDevPriceLookup() {
  if (!inFlight) {
    // Single-flight: конкурентные вызовы делят один промис. Тело может
    // завершиться синхронно (горячий путь или окно промаха — без единого
    // await), поэтому сброс inFlight делается через .finally() ПОСЛЕ
    // присваивания: колбэк промиса всегда уходит в микрозадачу и не может
    // очистить inFlight раньше записи, а «вечный» resolved-промис не
    // блокирует последующие проверки версии.
    const run = (async () => {
      try {
        const now = Date.now();
        // Активное окно промаха: пустой кеш недавно проверен — без БД.
        if (now < missUntil) return memo.lookup;
        // Горячий путь: индекс построен, версия проверялась недавно — без БД.
        if (missUntil === 0 && memo.lookup && now - checkedAt < VERSION_TTL_MS) {
          return memo.lookup;
        }
        await refresh(now);
        return memo.lookup;
      } catch {
        // Fail-open: без throw; состояние не ломаем — следующий вызов
        // попробует проверить версию снова.
        return memo.lookup || nullLookup;
      }
    })();
    const settled = run.finally(() => {
      if (inFlight === settled) inFlight = null;
    });
    inFlight = settled;
  }
  return inFlight;
}

/** Тестовый хук: сбросить мемоизацию индекса (по образцу __resetCacheForTests). */
export function __resetForTests() {
  memo = { fetchedAt: null, lookup: null };
  checkedAt = 0;
  missUntil = 0;
  inFlight = null;
}
