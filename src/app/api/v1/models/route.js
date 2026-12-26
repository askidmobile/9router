import { selectedModelIds } from "@/shared/utils/modelSelection";
import { withProxyContext } from "open-sse/utils/proxyContext.js";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  FREE_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases, getSettings } from "@/lib/localDb";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider, selectCatalogAccount, supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getCapsOverrides, getCapsMetadata } from "@/lib/db/index.js";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { capCommandCodeOutput, capabilitiesFromServiceKind, getCapabilitiesForModel, getConservativeComboCapabilities } from "open-sse/providers/capabilities.js";
import { applyComboCapOverrides } from "@/shared/utils/comboHealth";
import { getThinkingLevels, getComboThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Qoder shares one live resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the provider id so qoderModels picks the right region's
// catalog endpoint.
async function resolveQoderLiveModels(conn, provider) {
  const result = await resolveQoderModels({
    provider,
    accessToken: conn.accessToken,
    // PAT (pt-...) connections keep the token in apiKey; without it the live
    // catalog silently fails and /v1/models falls back to the static list.
    apiKey: conn.apiKey,
    refreshToken: conn.refreshToken,
    email: conn.email,
    displayName: conn.displayName,
    providerSpecificData: conn.providerSpecificData || {}
  });
  // Visible + hidden (enable:false) catalog keys — chat routes all of them.
  const models = routableQoderModels(result);
  if (!models.length) return null;
  return { models: models.map((m) => ({ id: m.id, name: m.name })) };
}

// Combo seats use UI aliases; the model registry also has transport aliases.
// Capability overrides and catalog limits are keyed by provider id.
const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

const OPENCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const OPENCODE_ERROR_TTL_MS = 30 * 1000;
const OPENCODE_FETCH_TIMEOUT_MS = 4000;
let opencodeModelsCache = { result: null, expiresAt: 0 };
let opencodeModelsInflight = null;

export function resetOpencodeModelsCache() {
  opencodeModelsCache = { result: null, expiresAt: 0 };
  opencodeModelsInflight = null;
}

async function fetchOpencodeLiveModels() {
  const now = Date.now();
  if (opencodeModelsCache.expiresAt > now) {
    return opencodeModelsCache.result;
  }
  if (opencodeModelsInflight) return opencodeModelsInflight;

  opencodeModelsInflight = (async () => {
    try {
      const res = await fetch("https://opencode.ai/zen/v1/models", {
        headers: { "x-opencode-client": "desktop" },
        cache: "no-store",
        signal: AbortSignal.timeout(OPENCODE_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
        return opencodeModelsCache.result;
      }
      const data = await res.json();
      const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
      const KNOWN_FREE = new Set(["big-pickle"]);
      const DEAD = new Set(["deepseek-v4-flash-free"]);
      const models = raw
        .filter((m) => {
          const id = m?.id || m?.name;
          if (typeof id !== "string") return false;
          return id.endsWith("-free") || KNOWN_FREE.has(id);
        })
        .filter((m) => !DEAD.has(m?.id || m?.name))
        .map((m) => {
          const id = m.id || m.name;
          const caps = {};
          if (m.limit?.context) caps.contextWindow = m.limit.context;
          if (m.limit?.output) caps.maxOutput = m.limit.output;
          if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
          if (m.capabilities?.tools?.supported) caps.tools = true;
          return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
        });
      const result = models.length ? { models } : null;
      opencodeModelsCache = { result, expiresAt: Date.now() + OPENCODE_CACHE_TTL_MS };
      return result;
    } catch {
      opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
      return opencodeModelsCache.result;
    } finally {
      opencodeModelsInflight = null;
    }
  })();

  return opencodeModelsInflight;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
const codeBuddyLiveResolver = (providerId) => async (conn) => {
  installCodeBuddyMetadataSource();
  const result = await resolveCodeBuddyModels(conn, providerId, {
    log: console,
    onCredentialsRefreshed: async (refreshed) => {
      await updateProviderCredentials(conn.id, {
        ...refreshed,
        existingProviderSpecificData: conn.providerSpecificData || {},
      });
    },
  });
  return result?.models?.length ? { models: result.models } : null;
};

const LIVE_MODEL_RESOLVERS = {
  "codebuddy-cn": codeBuddyLiveResolver("codebuddy-cn"),
  "codebuddy-intl": codeBuddyLiveResolver("codebuddy-intl"),
  minimax: (conn) => resolveMiniMaxModels(conn),
  opencode: () => fetchOpencodeLiveModels(),
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => resolveQoderLiveModels(conn, "qoder"),
  "qoder-cn": async (conn) => resolveQoderLiveModels(conn, "qoder-cn"),
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  // CommandCode's catalog is public and account-independent, so no per-connection
  // credentials are needed — the connection only has to exist and be active.
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    if (!result?.models?.length) return null;
    return { models: result.models.map(({ id, name }) => ({ id, name })) };
  },
};

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between 9router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  // Decision models (e.g. oc/jev-1.13-free) only speak /v1/systemone. Listing
  // them as LLMs makes clients pick them for chat, where the upstream rejects
  // the protocol with 400 ModelProtocolUnsupported.
  systemone: "systemone",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// Тариф из pricingRepo — конечное неотрицательное число, USD за 1M токенов.
// Верхняя граница — явный мусор, а не цена (1 USD за токен).
const isUsdPerMillion = (rate) => typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1e6;

// Формат OpenRouter (спека D-003): строка, USD за токен, без экспоненты.
// Десятичная точка сдвигается на 6 разрядов влево по 15 значащим цифрам
// исходного тарифа: toFixed даёт экспоненту на больших числах, двоичный шум
// на 20 знаках (600 → 0.00059999999999999995) и «0» на мелких ставках.
// Хвостовые нули срезаются, 0 остаётся "0" («бесплатно», а не «цена неизвестна»).
const formatTokenRate = (rate) => {
  if (rate === 0) return "0";
  const [coeff, expPart] = rate.toPrecision(15).toLowerCase().split("e");
  const exp = (expPart ? Number(expPart) : 0) - 6;
  const negative = coeff.startsWith("-");
  const body = negative ? coeff.slice(1) : coeff;
  const dot = body.indexOf(".");
  const decimals = dot === -1 ? 0 : body.length - dot - 1;
  const allDigits = dot === -1 ? body : body.slice(0, dot) + body.slice(dot + 1);
  const point = allDigits.length - decimals + exp;
  const digits = allDigits.replace(/0+$/, "") || "0";
  let out;
  if (point <= 0) out = "0." + "0".repeat(-point) + digits;
  else if (point >= digits.length) out = digits + "0".repeat(point - digits.length);
  else out = digits.slice(0, point) + "." + digits.slice(point);
  return (negative ? "-" : "") + out;
};

// Поля OpenRouter, которые читают клиенты (спека D-003, D-011): кэш-поля
// считаются ровно как в calculateCostFromTokens (cached ?? input,
// cache_creation ?? input), иначе цена по каталогу разойдётся с usage.cost.
// Невалидный входной/выходной тариф — поле pricing не добавляется вовсе
// (не "0", не null, не "-1").
const toOpenRouterPricing = (rates) => {
  if (!isUsdPerMillion(rates?.input) || !isUsdPerMillion(rates.output)) return null;
  const cacheRead = isUsdPerMillion(rates.cached) ? rates.cached : rates.input;
  const cacheWrite = isUsdPerMillion(rates.cache_creation) ? rates.cache_creation : rates.input;
  return {
    prompt: formatTokenRate(rates.input),
    completion: formatTokenRate(rates.output),
    input_cache_read: formatTokenRate(cacheRead),
    input_cache_write: formatTokenRate(cacheWrite),
  };
};

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 9router instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  let comboStrategies = {};
  try {
    combos = await getCombos();
    comboStrategies = (await getSettings())?.comboStrategies || {};
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let registeredModels = [];
  let customModels = [];
  try {
    registeredModels = await getCustomModels();
    customModels = registeredModels.filter(model => model.catalogOnly !== true);
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }

  let capsOverrides = {};
  try {
    capsOverrides = await getCapsOverrides();
  } catch (e) {
    console.log("Could not fetch caps overrides");
  }
  const isProviderDisabled = (alias) =>
    Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes("*");
  const isDisabled = (alias, modelId) =>
    Array.isArray(disabledByAlias[alias]) &&
    (disabledByAlias[alias].includes("*") || disabledByAlias[alias].includes(modelId));

  let savedModels = {};
  try {
    const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
    for (const entry of catalogs.values()) {
      if (entry.routable?.length) {
        const visible = new Set(entry.models.map((m) => m.id));
        for (const id of entry.routable) {
          if (!visible.has(id)) entry.models.push({ id });
        }
      }
    }
    savedModels = catalogModelsByProvider(catalogs, connections, registeredModels, disabledByAlias);
  } catch (error) {
    console.warn("[models] Failed to load saved catalogs", error.name);
  }

  // FR-003: один резолвер цены на запрос — снимок после загрузчиков, до
  // построения записей. Импорт прямой (не через barrel @/lib/db/index.js):
  // часть тестов отдаёт barrel частичным моком. Без резолвера записи
  // строятся как сегодня — поле pricing просто не добавляется.
  let resolvePrice = null;
  try {
    const pricingRepo = await import("@/lib/db/repos/pricingRepo.js");
    if (typeof pricingRepo.createPriceResolver === "function") {
      resolvePrice = await pricingRepo.createPriceResolver();
    }
  } catch {
    // Нет доступа к ценам (моки, standalone) — каталог без pricing.
  }

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include no-auth free providers (e.g. opencode) so their models are exposed in /v1/models
  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (provider?.noAuth && !activeConnectionByProvider.has(id)) {
      activeConnectionByProvider.set(id, {
        id: "noauth",
        provider: id,
        isActive: true,
      });
    }
  }

  const models = [];

  // Цель цены для каждой записи — внутренние ключи, известные в момент
  // построения (не выведенные из owned_by постфактум). Ключ — id записи;
  // первая запись выигрывает, как и в дедупе ниже.
  const priceTargets = new Map();
  const recordPriceTarget = (entryId, target) => {
    if (entryId && !priceTargets.has(entryId)) priceTargets.set(entryId, target);
  };

  // Map compatible-node prefixes (combo member prefix) → their UUID
  // providerId, so override keys stored under the providerId resolve when
  // the combo lists the user-facing prefix (e.g. oc-zen → openai-compatible-chat-...).
  const prefixToProviderIds = new Map();
  for (const conn of connections) {
    const prefix = conn?.providerSpecificData?.prefix;
    if (prefix && typeof prefix === "string") {
      if (!prefixToProviderIds.has(prefix)) prefixToProviderIds.set(prefix, []);
      prefixToProviderIds.get(prefix).push(conn.provider);
    }
  }
  const aliasCandidates = (provider, model) => {
    const keys = [];
    // Registry aliases (exp, cbai, ds, …) are legal combo spellings while caps
    // overrides are keyed by provider id — resolve the token first, or the
    // member silently falls back to the static pattern guess.
    const providerId = ALIAS_TO_PROVIDER_ID[provider] || provider;
    if (providerId !== provider) keys.push(`${providerId}|${model}`);
    for (const id of prefixToProviderIds.get(provider) || []) keys.push(`${id}|${model}`);
    return keys;
  };

  // Build a per-model caps map (fullModel → caps) so combo conservative caps
  // prefer real upstream limits (live catalog + overrides) over the static
  // pattern table, which misguesses many newer models (e.g. stealth/ox-alpha).
  const modelCaps = new Map();
  const recordCaps = (fullModel, provider, model) => {
    if (!fullModel) return;
    const overrideKeys = [`${provider}|${model}`, ...aliasCandidates(provider, model)];
    let override = null;
    for (const k of overrideKeys) { if (capsOverrides[k]) { override = capsOverrides[k]; break; } }
    const base = getCapabilitiesForModel(provider, model) || {};
    modelCaps.set(fullModel, { ...base, ...(override || {}) });
  };
  for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
    const providerId = (Object.entries(PROVIDER_ID_TO_ALIAS).find(([, a]) => a === alias) || [alias])[0];
    // Extra registry aliases (exp, cbai, ds, …) are valid combo spellings too;
    // register the same caps under them so a member written that way keeps the
    // catalog limits instead of falling back to the static pattern table.
    const extraTokens = Object.entries(ALIAS_TO_ID)
      .filter(([token, id]) => id === providerId && token !== alias)
      .map(([token]) => token);
    for (const m of providerModels) {
      recordCaps(`${alias}/${m.id}`, providerId, m.id);
      for (const token of extraTokens) {
        if (!modelCaps.has(`${token}/${m.id}`)) modelCaps.set(`${token}/${m.id}`, modelCaps.get(`${alias}/${m.id}`));
      }
    }
  }
  for (const conn of connections) {
    const prefix = conn?.providerSpecificData?.prefix;
    if (prefix) for (const m of (conn?.providerSpecificData?.enabledModels || [])) {
      if (typeof m === "string") recordCaps(`${prefix}/${m}`, conn.provider, m);
    }
  }

  // Resolve nested combo references (slash-less members that are themselves
  // combos) to their own conservative caps — with a cycle guard.
  const comboByName = new Map(combos.map((c) => [c.name, c]));
  const resolveNestedCombo = (name, seen = new Set()) => {
    const nested = comboByName.get(name);
    if (!nested || seen.has(name)) return null;
    seen.add(name);
    return getConservativeComboCapabilities(
      Array.isArray(nested.models) ? nested.models : [],
      capsOverrides,
      { nestedResolver: (n) => resolveNestedCombo(n, seen), aliasCandidates, modelCaps },
    );
  };

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  // Caps are filled in a second pass after per-model caps are fully resolved
  // (live catalogs + overrides), so combos inherit real upstream limits.
  const comboEntries = [];
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    }
    comboEntries.push({ entry, combo });
  }

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = ALIAS_TO_PROVIDER_ID[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isDisabled(alias, model.id) || isDisabled(providerId, model.id)) continue;
        const override = capsOverrides[`${alias}|${model.id}`] || capsOverrides[`${providerId}|${model.id}`];
        const staticCaps = { ...(getCapabilitiesForModel(providerId, model.id) || {}), ...(override || {}) };
        const entry = {
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
        };
        if (staticCaps.contextWindow) entry.context_length = staticCaps.contextWindow;
        if (staticCaps.maxOutput) entry.max_completion_tokens = staticCaps.maxOutput;
        entry.capabilities = staticCaps;
        const thinkingLevels = getThinkingLevels(providerId, model.id, staticCaps);
        if (thinkingLevels?.length) entry.thinking_levels = thinkingLevels;
        recordPriceTarget(entry.id, { providerId, alias, modelId: model.id });
        models.push(entry);
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      recordPriceTarget(`${providerAlias}/${modelId}`, { alias: providerAlias, modelId });
      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      if (!providerMatchesKinds(providerId, kindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      // Skip providers disabled via the "*" wildcard sentinel before running
      // any live catalog fetch (including noAuth providers such as opencode).
      if (isProviderDisabled(outputAlias) || isProviderDisabled(staticAlias) || isProviderDisabled(providerId)) {
        continue;
      }
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      const selected = selectedModelIds(connections.filter(connection => connection.provider === providerId), [outputAlias, staticAlias, providerId]);
      let enabledModels = selected ? [...selected] : null;
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels);
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        providerModels.map((m) => [m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveById = new Map();

      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              enabledModels.filter(
                (modelId) => typeof modelId === "string" && modelId.trim() !== "",
              ),
            ),
          )
        : providerModels.map((model) => model.id);

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const candidates = connections.filter((c) => c.provider === providerId);
      if (isCompatibleProvider && !hasExplicitEnabledModels && !rawModelIds.length && !customModelIds.length && !skipDynamicFetch) {
        const account = selectCatalogAccount(candidates.filter((c) => c.apiKey && c.providerSpecificData?.baseUrl));
        if (account) {
          const proxy = await resolveConnectionProxyConfig(account.providerSpecificData || {}, providerId);
          rawModelIds = await withProxyContext(proxy, () => fetchCompatibleModelIds(account));
        }
      }

      // Явный выбор (включая пустой) важнее общего каталога и автоматического обнаружения.
      const scheduled = globalThis.__routerModelSync && supportsLiveCatalog(conn);
      const liveResolver = scheduled || Object.hasOwn(savedModels, providerId) ? null : LIVE_MODEL_RESOLVERS[providerId];
      const saved = savedModels[providerId];
      const preferLive = ["commandcode", "minimax", "codebuddy-cn", "codebuddy-intl", "opencode"].includes(providerId);
      if (saved?.length || (!hasExplicitEnabledModels && liveResolver && (preferLive || (!providerModels.length && !customModelIds.length)))) {
        try {
          let live = saved?.length ? { models: saved } : null;
          if (!live) {
            const account = selectCatalogAccount(candidates) || (conn.noAuth || !candidates.length ? conn : null);
            if (account) {
              const proxy = await resolveConnectionProxyConfig(account.providerSpecificData || {}, providerId);
              live = await withProxyContext(proxy, () => liveResolver(account));
            }
          }
          if (live?.models?.length) {
            if (!hasExplicitEnabledModels) rawModelIds = live.models.map((m) => m.id);
            liveModelKindById = new Map(
              live.models
                .filter((m) => m?.id)
                .map((m) => {
                  // Live catalogs often omit `type`. Keep a known non-LLM
                  // static classification (e.g. oc/jev-1.13-free is
                  // systemone-only) instead of treating every live id as chat.
                  const staticKind = staticModelKindById.get(m.id);
                  return [m.id, staticKind && staticKind !== LLM_KIND ? staticKind : modelKind(m)];
                })
            );
            liveById = new Map(live.models.map((m) => [m.id, m]));
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = hasExplicitEnabledModels ? Array.from(new Set(modelIds)) : Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId) || isDisabled(staticAlias, modelId) || isDisabled(providerId, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // User overrides (models.dev import / manual edits) win over static & live caps
        const override = capsOverrides[`${outputAlias}|${modelId}`]
          || capsOverrides[`${staticAlias}|${modelId}`]
          || capsOverrides[`${providerId}|${modelId}`];
        const liveModel = liveById.get(modelId);
        const liveCaps = Array.isArray(liveModel?.capabilities) ? null : liveModel?.capabilities;
        const serviceCaps = capabilitiesFromServiceKind(customKind || liveKind);
        let staticCaps = null;
        if (!liveCaps && !serviceCaps && kind === LLM_KIND) {
          staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
        }
        const caps = {
          ...(liveCaps || serviceCaps || staticCaps),
          ...(kind === LLM_KIND && Number.isFinite(liveModel?.contextLength) && { contextWindow: liveModel.contextLength }),
          ...(kind === LLM_KIND && Number.isFinite(liveModel?.maxOutputTokens) && { maxOutput: liveModel.maxOutputTokens }),
          ...(kind === LLM_KIND && typeof liveModel?.isVL === "boolean" && { vision: liveModel.isVL }),
          ...(kind === LLM_KIND && typeof liveModel?.isReasoning === "boolean" && { reasoning: liveModel.isReasoning }),
          ...override,
        };
        if (Object.keys(caps).length) model.capabilities = capCommandCodeOutput(providerId, caps);
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = model.capabilities?.contextWindow;
          let maxOutput = model.capabilities?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if ((!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) && !staticCaps) {
            staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = staticCaps.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = staticCaps.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          // Selectable reasoning levels (the set the dashboard picker shows) so clients
          // can build their effort selector from the gateway instead of keeping a
          // per-model table. Omitted when the model has no reasoning.
          const thinkingLevels = getThinkingLevels(providerId, modelId, caps);
          if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
        }
        recordPriceTarget(model.id, { providerId, alias: outputAlias, modelId });
        models.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        models.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        models.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }
    }
  }

  // Model aliases exposed as top-level model entries
  if (kindFilter.includes(LLM_KIND)) {
    for (const [alias, targetModel] of Object.entries(modelAliases || {})) {
      if (!alias || typeof alias !== "string" || !targetModel) continue;
      const aliasEntry = {
        id: alias,
        object: "model",
        owned_by: "alias",
      };
      const [targetProvider, targetId] = targetModel.includes("/")
        ? [targetModel.slice(0, targetModel.indexOf("/")), targetModel.slice(targetModel.indexOf("/") + 1)]
        : [null, targetModel];
      if (targetProvider && targetId) {
        const targetOverride = capsOverrides[`${targetProvider}|${targetId}`];
        const targetCaps = { ...(getCapabilitiesForModel(targetProvider, targetId) || {}), ...(targetOverride || {}) };
        if (Number.isFinite(targetCaps.contextWindow)) aliasEntry.context_length = targetCaps.contextWindow;
        if (Number.isFinite(targetCaps.maxOutput)) aliasEntry.max_completion_tokens = targetCaps.maxOutput;
        if (Object.keys(targetCaps).length > 0) aliasEntry.capabilities = targetCaps;
      }
      models.push(aliasEntry);
    }
  }

  // Enrich modelCaps with the now-fully-resolved per-model caps (live
  // catalogs + overrides), then compute combo caps in a second pass so
  // combos inherit real upstream limits instead of static-pattern guesses.
  const resolvedModelIds = new Set();
  for (const m of models) {
    if (!m?.id || !m.id.includes("/") || m.owned_by === "combo" || m.owned_by === "alias") continue;
    // The public list below keeps the first entry for duplicate IDs. Keep the
    // same capability record here; otherwise a later connection sharing the
    // prefix can make a Combo look text-only while /v1/models exposes the
    // first (vision-capable) entry for that exact ID.
    if (resolvedModelIds.has(m.id)) continue;
    resolvedModelIds.add(m.id);
    if (m.capabilities) modelCaps.set(m.id, m.capabilities);
  }
  for (const { entry, combo } of comboEntries) {
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      models.push(entry);
      continue;
    }
    const comboModelsList = Array.isArray(combo.models) ? combo.models : [];
    const comboCaps = applyComboCapOverrides(getConservativeComboCapabilities(comboModelsList, capsOverrides, {
      nestedResolver: (n) => resolveNestedCombo(n),
      aliasCandidates,
      modelCaps,
    }), comboStrategies[combo.name]);
    if (comboCaps) {
      entry.capabilities = comboCaps;
      if (Number.isFinite(comboCaps.contextWindow)) entry.context_length = comboCaps.contextWindow;
      if (Number.isFinite(comboCaps.maxOutput)) entry.max_completion_tokens = comboCaps.maxOutput;
      // Same `thinking_levels` contract as a plain model: the set every member
      // serves, so auto-configured clients pick a level the whole combo honours.
      const thinkingLevels = comboCaps.reasoning
        ? getComboThinkingLevels(comboModelsList, capsOverrides, { nestedModels: (n) => comboByName.get(n)?.models, aliasCandidates })
        : [];
      if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) entry.thinking_levels = thinkingLevels;
    }
    models.push(entry);
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  // FR-003: один enrichment-проход после дедупа — записи с известной ценой
  // получают pricing в формате OpenRouter. Без чтений БД на запись: резолвер —
  // снимок на запрос. Комбо — первый по порядку член с ценой (спека D-002),
  // рекурсивно во вложенных комбо с guard от циклов.
  if (resolvePrice) {
    // Первый непустой тариф: сохранённая цена ищется по внутреннему id
    // (для нод — UUID ноды), затем по алиасу/префиксу записи.
    const priceForTarget = (target) => {
      if (!target?.modelId) return null;
      const providers = target.providerId && target.alias && target.alias !== target.providerId
        ? [target.providerId, target.alias]
        : [target.providerId ?? target.alias ?? null];
      for (const provider of providers) {
        const hit = resolvePrice(provider, target.modelId);
        if (hit?.pricing) return hit;
      }
      return null;
    };
    // "prefix/model": префикс ноды → UUID (первый по списку — тарифы разных
    // нод не смешиваем); нет в карте — префикс сам выступает провайдером.
    const priceForSplitId = (fullId) => {
      const cut = fullId.indexOf("/");
      if (cut < 0) return priceForTarget({ providerId: null, alias: null, modelId: fullId });
      const prefix = fullId.slice(0, cut);
      const nodeIds = prefixToProviderIds.get(prefix);
      return priceForTarget({
        providerId: nodeIds?.length ? nodeIds[0] : prefix,
        alias: prefix,
        modelId: fullId.slice(cut + 1),
      });
    };
    const comboPricing = (members, seen) => {
      if (!Array.isArray(members)) return null;
      for (const member of members) {
        if (typeof member !== "string" || member.length === 0) continue;
        if (!member.includes("/")) {
          // Член без "/": имя вложенного комбо, модельный алиас или голое имя
          // модели — в том же порядке, как их разрешает чат.
          if (seen.has(member)) continue;
          if (comboByName.has(member)) {
            seen.add(member);
            const nested = comboPricing(comboByName.get(member)?.models, seen);
            if (nested) return nested;
            continue;
          }
          const aliasTarget = modelAliases[member];
          const aliased = typeof aliasTarget === "string" ? priceForSplitId(aliasTarget) : priceForTarget({ modelId: member });
          if (aliased) return aliased;
          continue;
        }
        const hit = priceForSplitId(member);
        if (hit) return hit;
      }
      return null;
    };
    for (const entry of dedupedModels) {
      let hit = null;
      // Цель известна в момент построения записи — ей и пользуемся; публичный
      // owned_by только выводится из префикса (нода с префиксом "combo" —
      // не комбо).
      const target = priceTargets.get(entry.id);
      if (target) {
        hit = priceForTarget(target);
      } else if (entry.owned_by === "combo") {
        hit = comboPricing(comboByName.get(entry.id)?.models, new Set([entry.id]));
      } else if (entry.owned_by === "alias") {
        const aliasTarget = modelAliases[entry.id];
        if (typeof aliasTarget === "string") hit = priceForSplitId(aliasTarget);
      } else if (entry.id.includes("/")) {
        hit = priceForSplitId(entry.id);
      }
      const pricing = hit ? toOpenRouterPricing(hit.pricing) : null;
      if (pricing) entry.pricing = pricing;
    }
  }

  let metadata = {};
  try { metadata = await getCapsMetadata(); } catch { /* Older test adapters can omit provenance. */ }
  for (const model of dedupedModels) {
    const slash = model.id.indexOf("/");
    const provider = slash < 0 ? null : model.id.slice(0, slash);
    const id = slash < 0 ? model.id : model.id.slice(slash + 1);
    const observed = metadata[`${provider}|${id}`] || {};
    const combo = slash < 0 ? combos.find(combo => combo.name === model.id) : null;
    model.capability_sources = Object.fromEntries(Object.keys(model.capabilities || {}).map(field => {
      if (observed[field]) return [field, observed[field]];
      if (combo) {
        const memberSources = combo.models.map(member => {
          const cut = member.indexOf("/");
          return metadata[`${member.slice(0, cut)}|${member.slice(cut + 1)}`]?.[field];
        });
        const dates = memberSources.map(info => info?.updatedAt).filter(Boolean).sort();
        return [field, { source: "combo", updatedAt: dates.at(-1) || null,
          verified: memberSources.length > 0 && memberSources.every(info => info?.verified === true), members: combo.models }];
      }
      return [field, { source: "registry", updatedAt: null, verified: false }];
    }));
    if (Number.isFinite(model.capabilities?.maxOutput)) model.max_output_tokens = model.capabilities.maxOutput;
    if (Array.isArray(model.capabilities?.reasoningLevels)) model.reasoning_levels = model.capabilities.reasoningLevels;
  }
  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    // Detect cross-instance recursive /models fetch (another 9router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const keyAccess = await getKeyAccessContext(request);
    if (keyAccess?.denied) return keyAccess.denied;
    const data = await filterModelsListForKey(
      keyAccess,
      await buildModelsList([LLM_KIND], { skipDynamicFetch })
    );
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
