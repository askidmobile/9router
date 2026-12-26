// Live model metadata for CodeBuddy CN/intl.
//
// The gateway's /v3/config payload is the authoritative catalog: it publishes
// every model's maxInputTokens/maxOutputTokens, image/reasoning/tool support,
// reasoning.canDisableThinking and supportedEfforts. Static tables drift, so
// this resolver refreshes the catalog per account (short TTL) and writes the
// parsed metadata into a global store that capabilities.js / thinkingLevels.js
// read synchronously through the server-installed source hooks.

import { createHash } from "node:crypto";
import {
  getCodeBuddyLegacyPublishedModels,
  getCodeBuddyLegacyAliases,
  isCodeBuddyChatModel,
  normalizeCodeBuddyModel as normalizeLiveCodeBuddyModel,
  normalizeCodeBuddyModelId,
  normalizeCodeBuddyProvider,
} from "../providers/codebuddyCatalog.js";
import codebuddyCn from "../providers/registry/codebuddy-cn.js";
import codebuddyIntl from "../providers/registry/codebuddy-intl.js";

const TTL_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 128;
const REQUEST_TIMEOUT_MS = 8000;
const GLOBAL_STORE_KEY = "__9rCodeBuddyLiveMetadata";

const PROVIDER_CONFIG = {
  "codebuddy-cn": {
    url: "https://copilot.tencent.com/v3/config",
    oauth: codebuddyCn.oauth,
    refreshDomain: "copilot.tencent.com",
    headers: {
      "X-Product": "SaaS",
      "User-Agent": "CLI/2.108.1 CodeBuddy/2.108.1",
      "X-IDE-Type": "CLI",
      "X-IDE-Name": "CLI",
      "x-requested-with": "XMLHttpRequest",
      "x-codebuddy-request": "1",
      Accept: "application/json",
    },
  },
  "codebuddy-intl": {
    url: "https://www.codebuddy.ai/v3/config",
    oauth: codebuddyIntl.oauth,
    refreshDomain: "www.codebuddy.ai",
    headers: {
      "X-Product": "SaaS",
      "User-Agent": "IDE/2.108.1 CodeBuddy/2.108.1",
      "X-IDE-Type": "IDE",
      "X-IDE-Name": "IDE",
      "x-requested-with": "XMLHttpRequest",
      "x-codebuddy-request": "1",
      Accept: "application/json",
    },
  },
};

// Keep the token refresh local to this service. Importing
// tokenRefresh/providers.js here would pull the full OAuth-provider entry (and
// through it open-sse/index.js) into the instrumentation compilation, creating
// a duplicate server chunk of the executors.
async function refreshAccessToken(providerId, refreshToken, fetchImpl) {
  const cfg = PROVIDER_CONFIG[providerId];
  if (!refreshToken || !cfg?.oauth?.refreshUrl) return null;
  try {
    const response = await fetchImpl(cfg.oauth.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": cfg.oauth.userAgent,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": cfg.refreshDomain,
        "X-Refresh-Token": refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (payload?.code !== 0 || !payload?.data?.accessToken) return null;
    return {
      accessToken: payload.data.accessToken,
      refreshToken: payload.data.refreshToken || refreshToken,
      expiresIn: payload.data.expiresIn,
    };
  } catch {
    return null;
  }
}

function getStore() {
  if (!globalThis[GLOBAL_STORE_KEY]) {
    globalThis[GLOBAL_STORE_KEY] = {
      providers: new Map(),
      accounts: new Map(),
      refreshPromises: new Map(),
    };
  }
  return globalThis[GLOBAL_STORE_KEY];
}

function tokenKey(providerId, accessToken) {
  const digest = createHash("sha256").update(String(accessToken)).digest("hex").slice(0, 16);
  return `${providerId}:${digest}`;
}

function rememberAccount(key, result) {
  const accounts = getStore().accounts;
  if (accounts.size >= MAX_ACCOUNTS && !accounts.has(key)) {
    const oldest = accounts.keys().next().value;
    if (oldest !== undefined) accounts.delete(oldest);
  }
  accounts.set(key, { expiresAt: Date.now() + TTL_MS, result });
}

export function restoreCodeBuddyCatalog(providerId, entries) {
  const byModel = new Map();
  const aliasToModel = new Map();
  for (const entry of entries) {
    byModel.set(entry.id, entry);
    aliasToModel.set(entry.id, entry.id);
    for (const alias of entry.aliases) aliasToModel.set(alias, entry.id);
  }
  for (const [alias, id] of Object.entries(getCodeBuddyLegacyAliases())) {
    if (byModel.has(id)) aliasToModel.set(alias, id);
  }
  getStore().providers.set(providerId, { entries, byModel, aliasToModel });
}

function findCatalogEntry(providerId, model) {
  const store = getStore();
  let catalog = store.providers.get(providerId);
  // The intl gateway exposes the same catalog as CN; if its config endpoint
  // returns no model list, reuse the CN metadata rather than stale static data.
  if ((!catalog || catalog.byModel.size === 0) && providerId === "codebuddy-intl") {
    catalog = store.providers.get("codebuddy-cn");
  }
  if (!catalog) return null;
  const modelId = normalizeCodeBuddyModelId(model);
  if (!modelId) return null;
  const id = catalog.aliasToModel.get(modelId) || modelId;
  return catalog.byModel.get(id) || null;
}

async function fetchProductConfig(providerId, accessToken, fetchImpl, signal) {
  const cfg = PROVIDER_CONFIG[providerId];
  const response = await fetchImpl(cfg.url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...cfg.headers,
    },
    redirect: "error",
    signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response;
}

function refreshAccessTokenOnce(providerId, refreshToken, fetchImpl, customRefresh) {
  const pending = getStore().refreshPromises;
  const key = `${providerId}:${refreshToken}`;
  if (pending.has(key)) return pending.get(key);
  const promise = (async () => {
    try {
      return customRefresh
        ? await customRefresh(refreshToken)
        : await refreshAccessToken(providerId, refreshToken, fetchImpl);
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, promise);
  return promise;
}

/**
 * Fetch and cache the product-config catalog for one CodeBuddy connection.
 * Returns { models: [{ id, name }] } for chat models, or null on failure.
 */
export async function resolveCodeBuddyModels(conn, provider, options = {}) {
  if (!conn && !provider) return resolvePublishedCodeBuddyModels();
  const providerId = normalizeCodeBuddyProvider(provider || conn?.provider);
  const initialToken = conn?.accessToken || conn?.apiKey;
  if (!providerId || !initialToken) return null;

  const cfg = PROVIDER_CONFIG[providerId];
  if (!cfg) return null;

  const initialKey = tokenKey(providerId, initialToken);
  if (!options.forceRefresh) {
    const cached = getStore().accounts.get(initialKey);
    if (cached && cached.expiresAt > Date.now()) return cached.result;
  }

  const fetchImpl = options.fetchImpl || fetch;
  let accessToken = initialToken;
  let cacheKey = initialKey;

  try {
    let response = await fetchProductConfig(providerId, accessToken, fetchImpl, options.signal);
    if (!response.ok && (response.status === 401 || response.status === 403) && conn.refreshToken) {
      const refreshImpl = options.refreshImpl
        || ((refreshToken) => refreshAccessToken(providerId, refreshToken, fetchImpl));
      const refreshed = await refreshAccessTokenOnce(providerId, conn.refreshToken, fetchImpl, refreshImpl);
      if (!refreshed?.accessToken) return null;
      accessToken = refreshed.accessToken;
      cacheKey = tokenKey(providerId, accessToken);
      try {
        await options.onCredentialsRefreshed?.(refreshed);
      } catch (err) {
        options.log?.warn?.("CODEBUDDY_MODELS", `onCredentialsRefreshed failed: ${err?.message || err}`);
      }
      response = await fetchProductConfig(providerId, accessToken, fetchImpl, options.signal);
    }
    if (!response.ok) return null;

    const payload = await response.json();
    const data = payload?.data || payload;
    const rawModels = Array.isArray(data?.models) ? data.models : null;
    if (!rawModels || rawModels.length === 0) return null;

    const entries = [];
    for (const raw of rawModels) {
      if (!isCodeBuddyChatModel(raw)) continue;
      const entry = normalizeLiveCodeBuddyModel(raw);
      if (!entry) continue;
      entries.push(entry);
    }
    // Do not wipe an existing valid catalog when the response has no usable
    // chat models (e.g. only media/default entries); let the caller fall back
    // to the next connection or the static snapshot.
    if (entries.length === 0) return null;
    restoreCodeBuddyCatalog(providerId, entries);
    const models = entries.map(({ id, name }) => ({ id, name }));
    const seen = new Set(models.map((model) => model.id));
    for (const legacy of getCodeBuddyLegacyPublishedModels(providerId)) {
      if (seen.has(legacy.id)) continue;
      seen.add(legacy.id);
      models.push({ id: legacy.id, name: legacy.name });
    }
    const result = { models, metadata: entries };
    rememberAccount(cacheKey, result);
    return result;
  } catch (err) {
    options.log?.warn?.("CODEBUDDY_MODELS", `Live catalog fetch failed: ${err?.message || err}`);
    return null;
  }
}

/**
 * Dynamic capability/level metadata for the capability resolvers. Returns null
 * when no live catalog has been fetched yet, so the static snapshot is used.
 */
export function getCodeBuddyModelMetadata(provider, model) {
  const providerId = normalizeCodeBuddyProvider(provider);
  if (!providerId) return null;
  const entry = findCatalogEntry(providerId, model);
  if (!entry) return null;
  return { caps: entry.caps, thinkingLevels: entry.thinkingLevels };
}

export function clearCodeBuddyModelCache() {
  const store = globalThis[GLOBAL_STORE_KEY];
  if (!store) return;
  store.providers.clear();
  store.accounts.clear();
  store.refreshPromises.clear();
}

// CodeBuddy catalog. The gateway publishes no listing endpoint (/v2/models and
// every plausible variant answer 404 on codebuddy.ai and workbuddy.ai), but the
// CodeBuddy Code CLI ships its whole catalog as product.json on npm — with
// limits, modality flags and the per-model effort sets. The file is public: a
// plain GET needs no key, and none is ever sent to the CDN.

export const CODEBUDDY_PRODUCT_URL = "https://unpkg.com/@tencent-ai/codebuddy-code@latest/product.json";

// «default-model» / «fast-model» / … are the CLI's routing aliases, not upstream
// models: they carry no vendor of their own and the gateway answers 11102 for them.
const ROUTE_ALIAS = /-model$/;

const positiveInt = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);

/**
 * Map one product.json row into the generic catalog entry shape
 * (src/lib/providerCatalog/metadata.js:catalogMetadata reads these fields).
 * Returns null for rows that are not selectable chat models.
 */
export function normalizeCodeBuddyModel(row) {
  const id = typeof row?.id === "string" ? row.id.trim() : "";
  if (!id || ROUTE_ALIAS.test(id)) return null;

  const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
  const context = positiveInt(row.maxInputTokens) ?? positiveInt(row.contextWindow);
  const output = positiveInt(row.maxOutputTokens);
  const reasoning = row.supportsReasoning === true || row.onlyReasoning === true
    || (row.reasoning !== null && row.reasoning !== undefined);
  const canDisable = typeof row.canDisableThinking === "boolean" ? row.canDisableThinking
    : typeof row.reasoning?.canDisableThinking === "boolean" ? row.reasoning.canDisableThinking
    : row.onlyReasoning !== true;

  // «none» is 9router's picker spelling for «thinking off»; the CLI omits it
  // from supportedEfforts and toggles thinking separately.
  const efforts = Array.isArray(row.reasoning?.supportedEfforts)
    ? row.reasoning.supportedEfforts.filter((level) => typeof level === "string")
    : null;
  const levels = efforts?.length ? [...new Set([...(canDisable ? ["none"] : []), ...efforts])] : null;

  // `reasoning_levels` feeds the caps import, `thinking_levels` the import list.
  return {
    id,
    name,
    type: "text",
    ...(context ? { context_length: context, contextLength: context } : {}),
    ...(output ? { max_output_tokens: output } : {}),
    isVL: row.supportsImages === true && row.disabledMultimodal !== true,
    isReasoning: reasoning,
    capabilities: {
      vision: row.supportsImages === true && row.disabledMultimodal !== true,
      tools: row.supportsToolCall === true,
      ...(reasoning ? { reasoning: true } : {}),
    },
    ...(reasoning ? { reasoning: { mandatory: !canDisable } } : {}),
    ...(levels ? { reasoning_levels: levels, thinking_levels: levels } : {}),
    thinking_format: "openai",
  };
}

/**
 * Fetch product.json and normalize it. Never throws for a missing catalog: the
 * caller falls back to the static registry list.
 */
async function resolvePublishedCodeBuddyModels() {
  const response = await fetch(CODEBUDDY_PRODUCT_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`CodeBuddy product.json responded ${response.status}`);
  const data = await response.json();
  const models = (Array.isArray(data?.models) ? data.models : [])
    .map(normalizeCodeBuddyModel)
    .filter(Boolean);
  return { models };
}
