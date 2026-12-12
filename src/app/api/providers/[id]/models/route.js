import { withProxyContext } from "open-sse/utils/proxyContext.js";
import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { GEMINI_CONFIG, ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";
import { refreshGoogleToken, refreshCodexToken, updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveOllamaLocalHost } from "open-sse/config/providers.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { getRegistryEntry, deriveModelsEndpoint, fetchViaDerivedEndpoint, parseOpenAIStyleModels, getStaticProviderModels } from "@/lib/providerModels/deriveModelsEndpoint.js";
import { resolveGeminiModels } from "@/lib/providerModels/geminiModels.js";
import { resolveAntigravityModels } from "@/lib/providerModels/antigravityModels.js";
import { resolveCopilotModels } from "@/lib/providerModels/copilotModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { NOUS_MODELS_URL, normalizeNousModels } from "open-sse/services/nous.js";
import { ORCAROUTER_MODELS_URL } from "open-sse/config/orcarouter.js";
import { normalizeOrcaRouterModels } from "open-sse/services/orcarouter.js";
import { resolveRespanModels } from "open-sse/services/respan.js";
import { resolveUnorouterModels } from "open-sse/services/unorouter.js";
import { resolveQubaxModels } from "open-sse/services/qubax.js";
import { normalizeNumesModels } from "open-sse/services/numes.js";
import { resolveRefuselessModels } from "open-sse/services/refuseless.js";
import { withLiveCache } from "@/lib/providerModels/liveCache.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import codexProvider from "open-sse/providers/registry/codex.js";

// A vendor that never answers must not hold the dashboard open. Resolvers get
// their own per-provider timeouts; these cover the two direct compatible fetches.
const MODEL_LIST_TIMEOUT_MS = 20_000;
// Unit tests drive this route to verify the per-provider resolvers (fresh fetch,
// token rotation, timeouts) and expect every call to reach upstream; the cache
// itself is covered by provider-live-cache.test.js.
const MODEL_LIST_CACHE_TTL_MS = process.env.NODE_ENV === "test" ? 0 : 60_000;
/**
 * Fill in what the provider omitted, in the field names the pickers already read.
 *
 * Live catalogs are inconsistent: commandcode reports isVL / isReasoning /
 * contextLength, cursor and zed report almost nothing. Consumers that seed a
 * model's capabilities (CLI-tool cards) otherwise fall back to a text-only,
 * non-reasoning default for every live model. The local registry already knows
 * most of it, so only fill gaps and never overwrite what the provider said.
 */
const withModelCapabilities = (provider, models) => {
  if (!Array.isArray(models)) return [];

  return models.map((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (!id) return model;

    const caps = getCapabilitiesForModel(provider, id);
    // A catalog that publishes its own effort set knows better than the static tables.
    const published = Array.isArray(model.thinking_levels) ? model.thinking_levels : null;
    const levels = published?.length ? published : getThinkingLevels(provider, id);

    return {
      ...model,
      contextLength: model.contextLength ?? caps.contextWindow,
      // MiniMax advertises its own output limit per model; without it the
      // generic rule hides the value the catalogue reports.
      ...(provider === "minimax" ? { maxOutputTokens: model.maxOutputTokens ?? caps.maxOutput } : {}),
      isVL: model.isVL ?? caps.vision,
      isReasoning: model.isReasoning ?? caps.reasoning,
      ...(Array.isArray(levels) && levels.length > 0 ? { thinking_levels: levels } : {}),
    };
  });
};

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

// Model discovery must identify as the same Codex CLI version as inference.
const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${codexProvider.transport.cliVersion}`;

const parseGeminiCliModels = (data) => {
  if (Array.isArray(data?.models)) {
    return data.models
      .map((item) => {
        const id = item?.id || item?.model || item?.name;
        if (!id) return null;
        return { id, name: item?.displayName || item?.name || id };
      })
      .filter(Boolean);
  }

  if (data?.models && typeof data.models === "object") {
    return Object.entries(data.models)
      .filter(([, info]) => !info?.isInternal)
      .map(([id, info]) => ({
        id,
        name: info?.displayName || info?.name || id,
      }));
  }

  return [];
};

const appendCodexReviewModels = (models) => models.flatMap((model) => {
  const id = model?.id || model?.slug || model?.model || model?.name;
  if (!id) return [];
  const name = model?.display_name || model?.displayName || model?.name || id;
  const normalized = { ...model, id, name };
  const isChatModel = (model?.type || "llm") !== "image" && !id.toLowerCase().includes("embed");
  if (!isChatModel || id.endsWith("-review")) return [normalized];
  return [
    normalized,
    {
      ...normalized,
      id: `${id}-review`,
      name: `${name} Review`,
      upstreamModelId: id,
      quotaFamily: "review",
    },
  ];
});

const parseCodexModels = (data) => appendCodexReviewModels(parseOpenAIStyleModels(data));

const createOpenAIModelsConfig = (url) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: parseOpenAIStyleModels
});

const normalizeRoutedNousModels = (data) => normalizeNousModels(data).map((model) => ({
  ...model,
  // Live upstream IDs include a vendor namespace (for example,
  // stepfun/step-5-preview:free). Prefix the owning 9router provider so Basic
  // Chat does not parse that namespace as the provider itself.
  id: `nous/${model.id}`,
  upstreamModelId: model.id,
}));

// Generic custom resolver for OAuth providers that need refresh-on-401 + token persist.
// Receives a `fetchFn(token)` and returns parsed models or throws.
const buildOAuthResolver = ({ refreshFn, fetchFn, parseFn, errorLabel }) => async (connection) => {
  const { accessToken, refreshToken } = connection;
  if (!accessToken) {
    return { error: "No valid token found", status: 401 };
  }
  let warning;
  try {
    let response = await fetchFn(accessToken, connection);
    if (!response.ok && (response.status === 401 || response.status === 403) && refreshToken) {
      const refreshed = await refreshFn(connection);
      if (refreshed?.accessToken) {
        await updateProviderCredentials(connection.id, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || refreshToken,
          expiresIn: refreshed.expiresIn,
        });
        connection.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
        response = await fetchFn(refreshed.accessToken, connection);
      }
    }
    if (response.ok) {
      const data = await response.json();
      const models = parseFn(data);
      if (models.length > 0) return { models };
    } else {
      const errorText = await response.text();
      warning = `${errorLabel}: ${response.status} ${errorText}`;
      console.log(`${errorLabel} (falling back to static):`, errorText);
    }
  } catch (error) {
    warning = `${errorLabel}: ${error.message}`;
    console.log(`${errorLabel} (falling back to static):`, error.message);
  }
  return { models: [], warning };
};

// Qoder shares one resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the connection's provider so qoderModels picks the right
// region's catalog endpoint, and the ids keep the provider prefix.
function buildQoderModelsResolver(providerId) {
  return {
    customResolver: async (connection) => {
      const credentials = {
        provider: providerId,
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        refreshToken: connection.refreshToken,
        email: connection.email,
        displayName: connection.displayName,
        providerSpecificData: connection.providerSpecificData || {},
      };
      let warning;
      try {
        const result = await resolveQoderModels(credentials, { forceRefresh: true });
        if (result?.models?.length) {
          // Route through the same resolver /v1/models uses so the import dialog
          // offers every key the chat endpoint accepts — including catalog
          // entries upstream flags enable:false (hidden in the IDE picker only;
          // verified live that they still stream) and the Sonus/Cantus pair that
          // the per-account catalog omits but the executor serves statically.
          const metaById = new Map(result.models.map((m) => [m.id, m]));
          return {
            models: routableQoderModels(result).map((m) => {
              const meta = metaById.get(m.id) || {};
              return {
                // Use the canonical "<providerId>/<key>" id so the dashboard
                // surfaces the same identifier the chat router expects.
                id: `${providerId}/${m.id}`,
                name: m.name || meta.name,
                contextLength: meta.contextLength,
                isVL: meta.isVL,
                isReasoning: meta.isReasoning,
                maxOutputTokens: meta.maxOutputTokens,
                description: meta.description || "",
                hidden: m.hidden === true,
              };
            }),
          };
        }
        warning = "Qoder returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Qoder models: ${error.message}`;
        console.log("Failed to fetch Qoder models dynamically, falling back to static:", error.message);
      }
      return { models: [], warning };
    },
  };
}

// Provider models endpoints configuration
const PROVIDER_MODELS_CONFIG = {
  qubax: {
    customResolver: async connection => {
      try {
        const result = await resolveQubaxModels(connection);
        if (result.models.length) return result;
      } catch (error) {
        return { models: getStaticProviderModels("qubax"), warning: `Failed to fetch Qubax AI models: ${error.message}` };
      }
      return { models: getStaticProviderModels("qubax"), warning: "Qubax AI returned no live models; falling back to static catalog." };
    },
  },
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json", "x-api-version": "1.0.0" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || [],
  },
  // OAuth (sk-ant-oat) token: Bearer + oauth beta header. Live list lets new
  // Claude models show up without waiting for a 9router release.
  claude: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Anthropic-Beta": "oauth-2025-04-20",
      "Content-Type": "application/json"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => (data.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id }))
  },
  gemini: {
    customResolver: resolveGeminiModels,
  },
  codex: {
    customResolver: buildOAuthResolver({
      refreshFn: (conn) => refreshCodexToken(conn.refreshToken),
      fetchFn: (token) => fetch(CODEX_MODELS_URL, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": `Bearer ${token}`,
          "originator": "codex_cli_rs"
        }
      }),
      parseFn: parseCodexModels,
      errorLabel: "Failed to fetch Codex models"
    })
  },
  antigravity: {
    customResolver: resolveAntigravityModels,
  },
  github: {
    customResolver: resolveCopilotModels,
  },
  openai: createOpenAIModelsConfig("https://api.openai.com/v1/models"),
  openrouter: createOpenAIModelsConfig("https://openrouter.ai/api/v1/models"),
  orcarouter: {
    ...createOpenAIModelsConfig(ORCAROUTER_MODELS_URL),
    parseResponse: (data) => normalizeOrcaRouterModels(data).map((model) => ({
      ...model,
      id: `orcarouter/${model.id}`,
      upstreamModelId: model.id,
    })),
  },
  // Respan publishes a paginated POST listing, not GET /models — a custom
  // resolver walks the pages. Ids already carry the `vendor/model` namespace,
  // so they are prefixed to keep Basic Chat from parsing it as the provider.
  respan: {
    customResolver: async (connection) => {
      let warning;
      try {
        const result = await resolveRespanModels(connection);
        if (result.models.length) {
          return {
            models: result.models.map((model) => ({
              ...model,
              id: `respan/${model.id}`,
              upstreamModelId: model.id,
            })),
          };
        }
        warning = "Respan returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Respan models: ${error.message}`;
        console.log("Failed to fetch Respan models dynamically, falling back to static:", error.message);
      }
      return { models: [], warning };
    },
  },
  // UnoRouter merges a public pricing catalog with /v1/models; Refuseless
  // reshapes its lineup (off→none reasoning levels, static prices).
  unorouter: {
    customResolver: async (connection) => {
      try {
        const result = await resolveUnorouterModels(connection);
        if (result.models.length) return { models: result.models };
        return { models: getStaticProviderModels("unorouter"), warning: "UnoRouter returned no live models; falling back to static catalog." };
      } catch (error) {
        console.log("Failed to fetch UnoRouter models dynamically, falling back to static:", error.message);
        return { models: getStaticProviderModels("unorouter"), warning: `Failed to fetch UnoRouter models: ${error.message}` };
      }
    },
  },
  refuseless: {
    customResolver: async (connection) => {
      try {
        const result = await resolveRefuselessModels(connection);
        if (result.models.length) return { models: result.models };
        return { models: getStaticProviderModels("refuseless"), warning: "Refuseless returned no live models; falling back to static catalog." };
      } catch (error) {
        console.log("Failed to fetch Refuseless models dynamically, falling back to static:", error.message);
        return { models: getStaticProviderModels("refuseless"), warning: `Failed to fetch Refuseless models: ${error.message}` };
      }
    },
  },
  nous: {
    ...createOpenAIModelsConfig(NOUS_MODELS_URL),
    parseResponse: normalizeRoutedNousModels,
  },
  // CommandCode's catalog URL needs no auth, but the route's token guard above
  // still requires a configured connection, so an empty key cannot enumerate it.
  commandcode: {
    customResolver: async () => {
      const result = await resolveCommandCodeModels();
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("commandcode"),
        warning: "CommandCode returned no live models; falling back to static catalog.",
      };
    },
  },
  minimax: {
    customResolver: async (conn) => (await resolveMiniMaxModels(conn)) ?? {
      models: getStaticProviderModels("minimax"),
      warning: "MiniMax returned no live models; falling back to static catalog.",
    },
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Content-Type": "application/json"
    },
    authHeader: "x-api-key",
    parseResponse: (data) => data.data || []
  },

  alicode: {
    url: "https://coding.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alicode-intl": {
    url: "https://coding-intl.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alims-intl": {
    url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "volcengine-ark": createOpenAIModelsConfig("https://ark.cn-beijing.volces.com/api/coding/v3/models"),
  byteplus: createOpenAIModelsConfig("https://ark.ap-southeast.bytepluses.com/api/coding/v3/models"),

  // OpenAI-compatible API key providers
  deepseek: createOpenAIModelsConfig("https://api.deepseek.com/models"),
  groq: createOpenAIModelsConfig("https://api.groq.com/openai/v1/models"),
  xai: createOpenAIModelsConfig("https://api.x.ai/v1/models"),
  mistral: createOpenAIModelsConfig("https://api.mistral.ai/v1/models"),
  perplexity: createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  "perplexity-agent": createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  together: createOpenAIModelsConfig("https://api.together.xyz/v1/models"),
  fireworks: createOpenAIModelsConfig("https://api.fireworks.ai/inference/v1/models"),
  cerebras: createOpenAIModelsConfig("https://api.cerebras.ai/v1/models"),
  cohere: createOpenAIModelsConfig("https://api.cohere.ai/v1/models"),
  nebius: createOpenAIModelsConfig("https://api.studio.nebius.ai/v1/models"),
  siliconflow: createOpenAIModelsConfig("https://api.siliconflow.com/v1/models"),
  hyperbolic: createOpenAIModelsConfig("https://api.hyperbolic.xyz/v1/models"),
  ollama: createOpenAIModelsConfig("https://ollama.com/api/tags"),
  // ollama-local: url resolved dynamically below via providerSpecificData.baseUrl
  nanobanana: createOpenAIModelsConfig("https://api.nanobananaapi.ai/v1/models"),
  chutes: createOpenAIModelsConfig("https://llm.chutes.ai/v1/models"),
  nvidia: createOpenAIModelsConfig("https://integrate.api.nvidia.com/v1/models"),
  synthetic: createOpenAIModelsConfig("https://api.synthetic.new/openai/v1/models"),
  assemblyai: createOpenAIModelsConfig("https://api.assemblyai.com/v1/models"),
  "vercel-ai-gateway": createOpenAIModelsConfig("https://ai-gateway.vercel.sh/v1/models"),
  // OpenAI-compatible aggregators.
  numes: {
    ...createOpenAIModelsConfig(getRegistryEntry("numes").modelsFetcher.url),
    parseResponse: (data) => normalizeNumesModels(data).map(model => ({
      ...model,
      // Basic Chat needs the router prefix; Import Models stores the upstream slug.
      id: `numes/${model.id}`,
      upstreamModelId: model.id,
    })),
  },
  tokenharbor: createOpenAIModelsConfig("https://tokenharbor.ai/v1/models"),
  dahl: createOpenAIModelsConfig("https://inference.dahl.global/v1/models"),
  atria: createOpenAIModelsConfig("https://api.atria-asi.ai/v1/models"),
  agnes: createOpenAIModelsConfig("https://apihub.agnes-ai.com/v1/models"),
  bai: createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  // The gateway has no /models; the catalog is the CLI package's product.json.
  // A custom resolver keeps the connection key away from that public CDN.
  "codebuddy-intl": {
    customResolver: async () => {
      try {
        const { models } = await resolveCodeBuddyModels();
        if (models.length) return { models };
      } catch (error) {
        console.log("Failed to fetch CodeBuddy product.json, falling back to static:", error.message);
        return {
          models: getStaticProviderModels("codebuddy-intl"),
          warning: `Failed to fetch CodeBuddy catalog: ${error.message}`,
        };
      }
      return { models: [], warning: "CodeBuddy catalog is empty" };
    },
  },
  kimchi: {
    customResolver: async (connection) => {
      const result = await resolveKimchiModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console });
      if (result?.models?.length) {
        return { models: result.models };
      }
      return {
        models: getStaticProviderModels("kimchi"),
        warning: "Kimchi returned no live models; falling back to static catalog.",
      };
    }
  },
  cursor: {
    customResolver: async (connection) => {
      const result = await resolveCursorModels({
        accessToken: connection.accessToken,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cursor"),
        warning: "Cursor returned no live models; falling back to static catalog.",
      };
    },
  },
  // Zed has no static catalog by design (live /models only) — same cursor
  // direct pattern: resolve with the connection's own credentials (never
  // exposed to the browser), return rich metadata, drop disabled entries.
  // Empty/failure yields an explicit warning, never a silent zero list.
  zed: {
    customResolver: async (connection) => {
      try {
        const result = await resolveZedModels({
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        }, { config: ZED_HOSTED_CONFIG, forceRefresh: true });
        const models = (result?.models || [])
          .filter((m) => m && !m.isDisabled)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            provider: m.provider,
            contextLength: m.contextLength,
            contextLengthInMaxMode: m.contextLengthInMaxMode,
            maxOutputTokens: m.maxOutputTokens,
            supportsTools: m.supportsTools,
            supportsImages: m.supportsImages,
            supportsThinking: m.supportsThinking,
            supportsDisablingThinking: m.supportsDisablingThinking,
            supportsFastMode: m.supportsFastMode,
            supportsServerSideCompaction: m.supportsServerSideCompaction,
            supportedEffortLevels: m.supportedEffortLevels || [],
            supportsStreamingTools: m.supportsStreamingTools,
            supportsParallelToolCalls: m.supportsParallelToolCalls,
          }));
        if (models.length > 0) return { models };
        return { models: [], warning: "Zed returned no live models." };
      } catch (error) {
        console.log("Failed to fetch Zed models dynamically:", error.message);
        return { models: [], warning: `Failed to fetch Zed models: ${error.message}` };
      }
    },
  },

  // Custom resolvers (non-OpenAI-shaped APIs / token-refresh flows)
  kiro: {
    customResolver: async (connection) => {
      const credentials = {
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        providerSpecificData: connection.providerSpecificData || {}
      };
      let warning;
      try {
        const result = await resolveKiroModels(credentials, {
          log: console,
          onCredentialsRefreshed: async (refreshed) => {
            if (refreshed?.accessToken) {
              await updateProviderCredentials(connection.id, {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken || connection.refreshToken,
                expiresIn: refreshed.expiresIn,
              });
              connection.accessToken = refreshed.accessToken;
              if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
            }
          }
        });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              upstreamModelId: m.upstreamModelId,
              contextLength: m.contextLength,
              rateMultiplier: m.rateMultiplier,
              capabilities: m.capabilities,
              description: m.description
            }))
          };
        }
        warning = "Kiro returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Kiro models: ${error.message}`;
        console.log("Failed to fetch Kiro models dynamically, falling back to static:", error.message);
      }
      return { models: [], warning };
    }
  },
  qoder: buildQoderModelsResolver("qoder"),
  "qoder-cn": buildQoderModelsResolver("qoder-cn"),
  "gemini-cli": {
    customResolver: buildOAuthResolver({
      refreshFn: (conn) => refreshGoogleToken(conn.refreshToken, GEMINI_CONFIG.clientId, GEMINI_CONFIG.clientSecret),
      fetchFn: (token, conn) => {
        const projectId = conn.projectId || conn.providerSpecificData?.projectId;
        const body = projectId ? { project: projectId } : {};
        return fetch(GEMINI_CLI_MODELS_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "User-Agent": "google-api-nodejs-client/9.15.1",
            "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1"
          },
          body: JSON.stringify(body)
        });
      },
      parseFn: parseGeminiCliModels,
      errorLabel: "Failed to fetch Gemini CLI models"
    })
  },
  "grok-cli": {
    customResolver: async (connection) => {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const result = await resolveGrokCliModels({
        ...connection,
        connectionId: connection.id,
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
          await updateProviderCredentials(connection.id, {
            ...refreshed,
            existingProviderSpecificData: connection.providerSpecificData || {},
          });
        },
      });
      if (result.models.length) return result;
      return {
        models: getStaticProviderModels("grok-cli"),
        warning: result.warning || "Grok CLI returned no live models; using static catalog.",
      };
    },
  },
  clinepass: {
    customResolver: async (connection) => {
      const result = await resolveClinepassModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("clinepass"),
        warning: "ClinePass returned no live models; falling back to static catalog.",
      };
    },
  },
  // Cline uses the full public catalog; ClinePass uses the subscription bucket.
  // Keep cline-pass/* ids scoped to ClinePass connections.
  cline: {
    customResolver: async (connection) => {
      const result = await resolveClineModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cline"),
        warning: "Cline returned no live models; falling back to static catalog.",
      };
    },
  },
  "ollama-local": {
    customResolver: async (connection) => {
      const url = `${resolveOllamaLocalHost(connection)}/api/tags`;
      const response = await fetch(url, {
        method: "GET",
        headers: { "Content-Type": "application/json" }
      });
      if (!response.ok) {
        const errorText = await response.text();
        console.log("Error fetching models from ollama-local:", errorText);
        return { error: `Failed to fetch models: ${response.status}`, status: response.status };
      }
      const data = await response.json();
      return { models: parseOpenAIStyleModels(data) };
    }
  },
  "cloudflare-ai": {
    customResolver: async (connection) => {
      const accountId = connection.providerSpecificData?.accountId;
      if (!accountId) {
        return { error: "Missing Cloudflare Account ID", status: 400 };
      }
      const token = connection.apiKey || connection.accessToken;
      if (!token) {
        return { error: "No API token found", status: 401 };
      }
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/models/search`;
      try {
        const response = await fetch(url, {
          method: "GET",
          headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" }
        });
        if (!response.ok) {
          const errorText = await response.text();
          console.log(`Cloudflare models search failed (${response.status}):`, errorText);
          return {
            models: getStaticProviderModels("cloudflare-ai"),
            warning: `Cloudflare models search failed (${response.status}); using static catalog.`
          };
        }
        const data = await response.json();
        // Cloudflare /ai/models/search returns { result: [{ id: <uuid>, name: "@cf/...", description, type, task }] }.
        // `name` is the real model id used for inference (/ai/run/<name>); `id` is an internal UUID.
        // `task` is frequently null, so kind is derived from the model name (image keywords) or type field.
        const raw = Array.isArray(data?.result) ? data.result : (Array.isArray(data) ? data : []);
        const IMAGE = /flux|stable-diffusion|dreamshaper|sdxl|phoenix|lucid|sd-v|imagen/i;
        // Skip embeddings, TTS, STT, classification, translation, guard, audio-turn-detection, reranker.
        const SKIP = /bge-|embedding|plamo-embedding|aura-|melotts|whisper|nova-|deepgram\/flux|pipecat|smart-turn|resnet|distilbert|m2m100|indictrans|llama-guard|reranker|image-classif|speech|asr/i;
        const prettyName = (m) => {
          const parts = String(m.name || "").replace(/^@cf\//, "").split("/");
          const last = parts[parts.length - 1];
          return last
            .replace(/-(fp8|awq|fast|instruct|it|chat|hf|lora)$/gi, " $1")
            .replace(/[-_]/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase())
            .trim() || m.name;
        };
        const models = raw
          .filter((m) => m && typeof m.name === "string" && m.name.startsWith("@cf/"))
          .filter((m) => !SKIP.test(m.name))
          .map((m) => {
            const isImage = IMAGE.test(m.name) || m?.task?.id === "image-generation" || m?.type === "image-generation";
            return {
              id: m.name,
              name: prettyName(m),
              kind: isImage ? "image" : "llm",
              description: m.description || ""
            };
          });
        if (models.length) return { models };
        return {
          models: getStaticProviderModels("cloudflare-ai"),
          warning: "Cloudflare returned no chat/image models; using static catalog."
        };
      } catch (error) {
        console.log("Cloudflare models search error:", error.message);
        return {
          models: getStaticProviderModels("cloudflare-ai"),
          warning: `Failed to fetch Cloudflare models: ${error.message}`
        };
      }
    }
  }
};

/**
 * GET /api/providers/[id]/models - Get models list from provider.
 *
 * Successful listings are cached for a minute and concurrent misses share one
 * upstream call; ?refresh=1 forces a fresh read (see liveCache.js). Failures are
 * never cached, and an expired listing is served when the refresh fails.
 */
export async function GET(request, { params }) {
  const { id } = await params;
  // Tolerate test doubles that call the handler without a real Request.
  const url = request?.url ? new URL(request.url) : null;

  // The capability probe is a local registry check; caching it adds nothing.
  if (url?.searchParams.get("check") === "1") return resolveModelsResponse(request, { params });

  const load = async () => {
    const res = await resolveModelsResponse(request, { params });
    // Real route handlers answer with a Response; unit tests stub
    // NextResponse.json with a plain `{ body, status }`. Support both so the
    // cache wrapper never changes the handler's contract.
    if (typeof res?.json === "function" && typeof res?.status === "number") {
      return { body: await res.json().catch(() => ({})), status: res.status };
    }
    return { body: res?.body ?? res ?? {}, status: res?.status ?? 200 };
  };

  try {
    const result = MODEL_LIST_CACHE_TTL_MS > 0
      ? await withLiveCache(
          `provider-models:${id}`,
          load,
          { ttlMs: MODEL_LIST_CACHE_TTL_MS, refresh: url?.searchParams.get("refresh") === "1" },
        )
      : { ...(await load()), cached: false };

    if (result.status !== 200) return NextResponse.json(result.body, { status: result.status });
    // A fresh read is indistinguishable from the pre-cache response; freshness
    // metadata only appears when the cached copy answered.
    if (!result.cached) return NextResponse.json(result.body);
    return NextResponse.json({
      ...result.body,
      cachedAt: result.cachedAt,
      cached: true,
      stale: result.stale,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

async function resolveModelsResponse(request, { params }) {
  try {
    const { id } = await params;
    let connection = await getProviderConnectionById(id);

    // No connection with this id — allow provider-level access for noAuth
    // providers (e.g. opencode free): the id may be a registry provider id.
    // Their endpoints need no credentials, so a pseudo-connection suffices.
    if (!connection) {
      const entry = getRegistryEntry(id);
      if (entry?.transport?.noAuth && deriveModelsEndpoint(entry)) {
        connection = { id: null, provider: id, apiKey: null, accessToken: null, providerSpecificData: {} };
      }
    }

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    // Lightweight capability probe (?check=1) — no upstream call. Lets the UI
    // decide whether to show the "Import Models" button for this provider.
    if (new URL(request.url).searchParams.get("check") === "1") {
      if (isOpenAICompatibleProvider(connection.provider) || isAnthropicCompatibleProvider(connection.provider)) {
        const hasBaseUrl = !!connection.providerSpecificData?.baseUrl;
        return NextResponse.json({
          supported: hasBaseUrl,
          ...(hasBaseUrl ? {} : { reason: "No base URL configured for compatible provider" }),
        });
      }
      if (PROVIDER_MODELS_CONFIG[connection.provider]) {
        return NextResponse.json({ supported: true });
      }
      if (deriveModelsEndpoint(getRegistryEntry(connection.provider))) {
        return NextResponse.json({ supported: true });
      }
      return NextResponse.json({
        supported: false,
        reason: `Provider ${connection.provider} does not support models listing`,
      });
    }

    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {}, connection.provider);
    return await withProxyContext(proxyConfig, async () => {
    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
        signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
        signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    const config = PROVIDER_MODELS_CONFIG[connection.provider];
    if (!config) {
      const endpoint = deriveModelsEndpoint(getRegistryEntry(connection.provider));
      if (!endpoint) {
        return NextResponse.json(
          { error: `Provider ${connection.provider} does not support models listing` },
          { status: 400 }
        );
      }
      const result = await fetchViaDerivedEndpoint(endpoint, connection);
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: result.models,
        ...(result.warning ? { warning: result.warning } : {})
      });
    }

    // Config-driven custom resolver path (OAuth refresh, non-OpenAI shape, etc.)
    if (typeof config.customResolver === "function") {
      const result = await config.customResolver(connection);
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 500 });
      }
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, result.models),
        ...(result.warning ? { warning: result.warning } : {})
      });
    }

    // Get auth token
    const token = connection.providerSpecificData?.copilotToken || connection.accessToken || connection.apiKey;
    if (!token) {
      return NextResponse.json({ error: "No valid token found" }, { status: 401 });
    }

    // Build request URL
    let url = config.url;
    if (config.authQuery) {
      url += `?${config.authQuery}=${token}`;
    }

    // Build headers
    const headers = { ...config.headers };
    if (config.authHeader && !config.authQuery) {
      headers[config.authHeader] = (config.authPrefix || "") + token;
    }

    // Make request
    const fetchOptions = {
      method: config.method,
      headers
    };

    if (config.body && config.method === "POST") {
      fetchOptions.body = JSON.stringify(config.body);
    }

    const response = await fetch(url, fetchOptions);

    if (!response.ok) {
      const errorText = await response.text();
      console.log(`Error fetching models from ${connection.provider}:`, errorText);
      return NextResponse.json(
        { error: `Failed to fetch models: ${response.status}` },
        { status: response.status }
      );
    }

    const data = await response.json();
    const models = config.parseResponse(data);

    return NextResponse.json({
      provider: connection.provider,
      connectionId: connection.id,
      models: withModelCapabilities(connection.provider, models)
    });
    });
  } catch (error) {
    console.log("Error fetching provider models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}
