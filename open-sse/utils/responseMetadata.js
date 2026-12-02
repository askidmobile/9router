import { getModelUpstreamId, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { MODEL_FALLBACK, RESPONSES_ITEM } from "../translator/schema/index.js";
import { RESPONSE_METADATA_HEADERS } from "../config/responseMetadata.js";
import { PROVIDERS } from "../config/providers.js";
import { getPricingForModel } from "../providers/pricing.js";
import { extractUsage, mergeUsage, hasValidUsage, stripContextBuffer } from "./usageTracking.js";
import { calculateResponseCost } from "./responseCost.js";

const modelId = (value) => typeof value === "string" && value.trim() && value !== MODEL_FALLBACK ? value : null;

// resolvePricing может вернуть Rates (как раньше), снимок Phase 1
// { pricing, source } или null/undefined — приводим к одному виду.
const toRate = value => {
  if (!value || typeof value !== "object") return null;
  if ("pricing" in value || "source" in value) {
    if (!value.pricing) return null;
    return { pricing: value.pricing, source: value.source === "models.dev" ? "models.dev" : "pricing" };
  }
  return { pricing: value, source: "pricing" };
};

function responseEnvelope(payload) {
  // Translators may wrap SSE events as { event, data }. Only visit protocol
  // envelopes, never message content, tool arguments, or arbitrary metadata.
  const data = payload?.event && payload.data ? payload.data : payload;
  return data?.response || (data?.type === "message_start" ? data.message : data);
}

/** Per-attempt identity: observe raw upstream data before lossy translation. */
export function createResponseMetadata({ provider, model, translatedBody, finalBody, resolvePricing = id => getPricingForModel(provider, id), providerLabel = null, estimateCost = false } = {}) {
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const internalModelPrefixes = PROVIDERS[provider]?.quirks?.internalModelPrefixes || [];
  const unlabelledCostCurrency = PROVIDERS[provider]?.quirks?.unlabelledCostCurrency;
  let actualModel = modelId(finalBody?.model) || modelId(translatedBody?.model)
    || (model ? stripThinkingSuffix(getModelUpstreamId(alias, model)) : null);
  // Prices belong to the configured route (including free/subscription
  // namespaces), even when upstream reports a paid vendor's model revision.
  const pricingModel = model ? stripThinkingSuffix(model) : actualModel;
  let rawUsage = null;
  // Приоритет цены: своя/статическая цена по любому из двух id (настроенная
  // модель или модель, названная апстримом), и только затем резервная models.dev.
  const resolveRate = () => {
    const ids = [...new Set([pricingModel, actualModel].filter(id => modelId(id)))];
    const tiers = ids.map(id => toRate(resolvePricing(id)));
    return tiers.find(rate => rate?.pricing && rate.source !== "models.dev")
      || tiers.find(rate => rate?.pricing) || null;
  };
  // Пригодный сырой usage или явный счёт апстрима (конечный неотрицательный,
  // включая cost: 0).
  const rawValid = () => !!rawUsage && (hasValidUsage(rawUsage)
    || (Number.isFinite(rawUsage.cost) && rawUsage.cost >= 0));
  const cost = usageForEstimate => {
    if (unlabelledCostCurrency) return calculateResponseCost();
    const rate = resolveRate();
    // Оценка подменяет сырой usage только по opt-in и только нашу (estimated);
    // иначе прежнее правило — сырой usage как есть: нулевые заглушки дают 0,
    // кэш-токены тарифицируются и при нулевых input/output.
    const base = rawValid() ? rawUsage
      : estimateCost && usageForEstimate?.estimated === true ? stripContextBuffer(usageForEstimate)
      : rawUsage;
    return calculateResponseCost(base, rate?.pricing, { source: rate?.source });
  };
  const assignCost = envelope => {
    const usage = envelope.usage || envelope.usageMetadata;
    // Estimated client counters still need an explicit unavailable price when
    // upstream sent no usage. Non-token units (e.g. credits) stay untouched.
    if (usage && (extractUsage({ usage }) || usage.input_tokens !== undefined || rawUsage?.cost !== undefined)) Object.assign(usage, cost(usage));
  };

  const assignIdentity = (envelope) => {
    envelope.provider = providerLabel || provider;
    envelope.model = actualModel || null;
    assignCost(envelope);
    return envelope;
  };

  return {
    observe(payload) {
      const envelope = responseEnvelope(payload);
      const reportedModel = modelId(envelope?.modelVersion) || modelId(envelope?.model);
      if (reportedModel && !internalModelPrefixes.some(prefix => reportedModel.startsWith(prefix))) actualModel = reportedModel;
      const upstreamUsage = envelope?.usage || envelope?.usageMetadata;
      const extracted = extractUsage(payload?.event ? payload.data : payload);
      if (extracted || upstreamUsage) {
        const counts = extracted || upstreamUsage;
        rawUsage = mergeUsage(rawUsage, {
          ...counts,
          ...(upstreamUsage?.cost !== undefined ? { cost: upstreamUsage.cost, cost_details: upstreamUsage.cost_details } : {}),
          ...(upstreamUsage?.completion_tokens_details ? { completion_tokens_details: upstreamUsage.completion_tokens_details } : {}),
          ...(upstreamUsage?.output_tokens_details ? { output_tokens_details: upstreamUsage.output_tokens_details } : {}),
        });
      }
    },
    cost,
    apply(payload) {
      if (!provider) return payload;
      const envelope = responseEnvelope(payload);
      if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || envelope.error) return payload;
      const isCompletion = Array.isArray(envelope.choices) || Array.isArray(envelope.candidates) || envelope.usage && envelope.type
        || envelope.object === "response" || envelope.object === "response.compaction" || envelope.type === RESPONSES_ITEM.MESSAGE
        || envelope !== payload && (envelope.id || envelope.status);
      if (isCompletion) {
        // This identifies the route selected by 9router, including a custom
        // provider node. An upstream aggregator's private routing is unknown.
        assignIdentity(envelope);
        if (actualModel) {
          envelope.model = actualModel;
          if (Array.isArray(envelope.candidates)) envelope.modelVersion = actualModel;
        }
      }
      return payload;
    },
    applyJson(payload) {
      if (!provider || !payload || typeof payload !== "object" || Array.isArray(payload) || payload.error) return payload;
      return assignIdentity(payload);
    },
    headers(existing) {
      const headers = new Headers(existing);
      const exposed = new Set((headers.get("Access-Control-Expose-Headers") || "").split(",").map(value => value.trim()).filter(Boolean));
      for (const [key, value] of Object.entries({ provider: providerLabel || provider, model: actualModel, cost: rawUsage ? cost().cost : null })) {
        if (value === null || value === undefined || value === "") continue;
        // Model IDs are normally ASCII. Encode unusual IDs instead of letting
        // non-ByteString characters or control bytes break an otherwise valid response.
        headers.set(RESPONSE_METADATA_HEADERS[key], /^[\x20-\x7e]+$/.test(String(value)) ? String(value) : encodeURIComponent(value));
        exposed.add(RESPONSE_METADATA_HEADERS[key]);
      }
      if (exposed.size) headers.set("Access-Control-Expose-Headers", [...exposed].join(", "));
      return headers;
    },
  };
}

/** Resolve saved prices before streaming starts; accounting itself stays synchronous. */
export async function prepareResponseMetadata(options) {
  let resolvePricing;
  try {
    const mod = await import("@/lib/db/repos/pricingRepo.js");
    if (typeof mod.createPriceResolver === "function") {
      // Снимок цен приложения до старта потока: свой тариф → статика → models.dev.
      const resolver = await mod.createPriceResolver();
      resolvePricing = id => resolver(options.provider, id);
    } else {
      // Standalone-движок и моки с явным списком экспортов ({ getPricing }).
      const prices = await mod.getPricing();
      const alias = PROVIDER_ID_TO_ALIAS[options.provider] || options.provider;
      resolvePricing = id => prices[options.provider]?.[id]
        || prices[alias]?.[id] || getPricingForModel(options.provider, id);
    }
  } catch {
    // Standalone engine/tests can use the static catalog.
    resolvePricing = id => getPricingForModel(options.provider, id);
  }
  return createResponseMetadata({ ...options, resolvePricing });
}

// Native media streams do not pass through the chat translators. Preserve SSE
// event names/comments and only decorate complete JSON data records.
export function metadataStream(metadata) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const decorate = (record) => {
    const lines = record.split(/\r?\n/);
    const data = lines.filter(line => line.startsWith("data:"));
    if (!data.length) return record;
    try {
      const payload = JSON.parse(data.map(line => line.slice(5).replace(/^ /, "")).join("\n"));
      metadata.observe(payload);
      let inserted = false;
      return lines.flatMap(line => {
        if (!line.startsWith("data:")) return [line];
        if (inserted) return [];
        inserted = true;
        return [`data: ${JSON.stringify(metadata.applyJson(payload))}`];
      }).join("\n");
    } catch { return record; } // Includes [DONE] and non-JSON provider events.
  };
  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        controller.enqueue(encoder.encode(`${decorate(buffer.slice(0, match.index))}\n\n`));
        buffer = buffer.slice(match.index + match[0].length);
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(`${decorate(buffer)}\n\n`));
    },
  });
}

/** Decorate a successful result without decoding binary/plain-text output. */
export async function withResponseMetadata(result, options) {
  if (!result?.success || !result.response?.ok) return result;
  const metadata = options?.applyJson ? options : createResponseMetadata(options);
  const response = result.response;
  const contentType = response.headers.get("content-type")?.toLowerCase() || "";
  let body = response.body;
  let rewritten = false;
  if (contentType.includes("application/json")) {
    body = await response.text();
    try {
      const payload = JSON.parse(body);
      metadata.observe(payload);
      body = JSON.stringify(metadata.applyJson(payload));
      rewritten = true;
    } catch { /* Preserve unexpected payloads rather than corrupting their format. */ }
  } else if (contentType.includes("text/event-stream") && body) {
    body = body.pipeThrough(metadataStream(metadata));
    rewritten = true;
  }
  const headers = metadata.headers(response.headers);
  if (rewritten) {
    headers.delete("Content-Length");
    headers.delete("Content-Encoding");
    headers.delete("ETag");
  }
  return { ...result, response: new Response(body, { status: response.status, statusText: response.statusText, headers }) };
}
