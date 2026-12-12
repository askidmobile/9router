import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dbg } from "../utils/debugLog.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { abortableDelay, createUpstreamTimeoutError, isUpstreamTimeoutError, throwIfAborted } from "../utils/abort.js";
import { sanitizeUpstreamBody } from "../utils/error.js";

/**
 * BaseExecutor - Base class for provider executors
 */
export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true) {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      // Anthropic-compatible providers use x-api-key header
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
    } else {
      // Standard Bearer token auth for other providers
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  // Override in subclass for provider-specific transformations
  transformRequest(model, body, stream, credentials) {
    return body;
  }

  getRequestTimeoutMs(model, body) {
    return this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS;
  }

  getDispatcherTimeouts(model, body) {
    return {};
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  // Override in subclass for provider-specific refresh
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    // parseUpstreamError prefers this message over its own extraction, so it has
    // to be the READABLE form — not the raw body. Two shapes matter here:
    //   JSON  { error: { message } }  → that message, not the serialized object
    //   HTML  interstitials           → the page's own title, never the markup
    const contentType = response?.headers?.get?.("content-type") || "";
    const raw = typeof bodyText === "string" ? bodyText.trim() : "";
    if (raw && /^[[{]/.test(raw)) {
      try {
        const json = JSON.parse(raw);
        const structured = json?.error?.message ?? json?.message ?? json?.error;
        if (typeof structured === "string" && structured.trim()) {
          return { status: response.status, message: structured.trim() };
        }
      } catch { /* truncated or non-JSON despite the first character */ }
    }
    const message = sanitizeUpstreamBody(raw, contentType);
    // The HTTP status may differ from the status printed in an edge page.
    const stated = /^(\d{3})\b/.exec(message)?.[1];
    const prefix = stated && Number(stated) !== response.status ? `HTTP ${response.status} from the edge: ` : "";
    return { status: response.status, message: message ? prefix + message : `HTTP ${response.status}` };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, requestPolicy, providerOverrides = null, directFetch = null, retryBudget = null }) {
    throwIfAborted(signal);
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};
    const forceFreshSocketByUrl = {};

    // Merge default retry config with provider-specific config
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };

    // Schedule retry via retryConfig[statusKey]. Returns true when caller should `urlIndex--; continue`
    // response (optional) lets a subclass hook compute a dynamic delay (e.g. antigravity Retry-After).
    const tryRetry = async (urlIndex, statusKey, reason, response = null) => {
      throwIfAborted(signal);
      const retryCap = Number.isFinite(requestPolicy?.maxRetries) ? requestPolicy.maxRetries : Infinity;
      if (retryCap <= 0 || retryBudget?.remaining <= 0) return false;
      const allowedStatuses = requestPolicy?.retryStatuses;
      if (allowedStatuses && !allowedStatuses.includes(statusKey)) return false;
      const { attempts, delayMs } = resolveRetryEntry(retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= Math.min(attempts, retryCap)) return false;
      // Hook: subclass may derive delay from the response (headers/body). null → skip retry, use fallback.
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs);
        throwIfAborted(signal);
        if (dynamic === false) return false; // hook vetoes retry (e.g. Retry-After too long)
        if (dynamic != null) waitMs = dynamic;
      }
      const retryAfter = response?.headers?.get?.("retry-after");
      if (retryAfter) {
        const retryAt = Number.isFinite(Number(retryAfter))
          ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
        if (Number.isFinite(retryAt)) waitMs = Math.max(waitMs, retryAt - Date.now());
      }
      // Do not spend the remaining member window waiting for a retry.
      const deadlineAtMs = requestPolicy?.deadlineAtMs;
      if (Number.isFinite(deadlineAtMs) && Date.now() + waitMs >= deadlineAtMs) return false;
      if (retryBudget) retryBudget.remaining--;
      retryAttemptsByUrl[urlIndex]++;
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      await response?.body?.cancel?.().catch(() => {});
      await abortableDelay(waitMs, signal);
      return !Number.isFinite(deadlineAtMs) || Date.now() < deadlineAtMs;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      throwIfAborted(signal);
      const url = this.buildUrl(model, stream, urlIndex, credentials);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      const headers = this.buildHeaders(credentials, stream, url, model, transformedBody);
      // User per-provider override wins over registry headers (blocked names filtered at the API)
      if (providerOverrides?.headers) Object.assign(headers, providerOverrides.headers);

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      // Subclass may answer locally instead of sending (e.g. a request the upstream
      // already refused recently — same answer, zero upstream calls).
      if (this.beforeUpstreamFetch) {
        const local = await this.beforeUpstreamFetch(transformedBody, { model, body, stream, credentials, url });
        if (local) return { response: local, url, headers, transformedBody };
      }

      // Abort if upstream doesn't return response headers within connection timeout
      const connectCtrl = new AbortController();
      const cappedTimeoutMs = requestPolicy?.headersTimeoutMs
        ? Math.min(this.getRequestTimeoutMs(model, transformedBody), requestPolicy.headersTimeoutMs)
        : this.getRequestTimeoutMs(model, transformedBody);
      const timeoutFloorMs = Number.isSafeInteger(requestPolicy?.headersTimeoutFloorMs)
        && requestPolicy.headersTimeoutFloorMs > 0 ? requestPolicy.headersTimeoutFloorMs : 0;
      const remainingMs = Number.isFinite(requestPolicy?.deadlineAtMs)
        ? Math.max(1, requestPolicy.deadlineAtMs - Date.now()) : Infinity;
      const timeoutMs = Math.min(Math.max(cappedTimeoutMs, timeoutFloorMs), remainingMs);
      const connectTimer = setTimeout(() => connectCtrl.abort(createUpstreamTimeoutError("fetch connect timeout")), timeoutMs);
      const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;

      try {
        const bodyStr = JSON.stringify(transformedBody);
        // Declarative edge cap (registry transport.quirks.maxRequestBodyBytes): some
        // upstreams refuse an oversized body in transit, so the answer is an opaque
        // edge error instead of a provider one. Reject it here with the exact
        // serialized size, before the request is sent or billed. 413 is request-scoped,
        // so a Combo member is skipped rather than frozen.
        const bodyLimitBytes = this.config?.quirks?.maxRequestBodyBytes;
        if (Number.isFinite(bodyLimitBytes) && bodyLimitBytes > 0) {
          const bodyBytes = Buffer.byteLength(bodyStr);
          if (bodyBytes > bodyLimitBytes) {
            const mb = (bytes) => (bytes / 1_000_000).toFixed(1);
            return {
              response: new Response(
                `${this.provider} rejects request bodies over ${mb(bodyLimitBytes)} MB; this one is ${mb(bodyBytes)} MB.`,
                { status: HTTP_STATUS.PAYLOAD_TOO_LARGE, headers: { "content-type": "text/plain" } }
              ),
              url,
              headers,
              transformedBody,
            };
          }
        }
        const fetchT0 = Date.now();
        dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | connectTimeout=${timeoutMs}ms`);
        const dispatcherTimeouts = this.getDispatcherTimeouts(model, transformedBody);
        if (timeoutFloorMs) {
          dispatcherTimeouts.headersTimeout = Math.max(dispatcherTimeouts.headersTimeout || 0, timeoutFloorMs);
        }
        const effectiveProxyOptions = forceFreshSocketByUrl[urlIndex]
          ? { ...(proxyOptions || {}), forceFreshSocket: true }
          : proxyOptions;
        const response = await proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: mergedSignal,
          // The dispatcher has its own timeout; a longer abort timer alone
          // cannot allow queued inference to wait beyond that limit.
          ...dispatcherTimeouts,
          // Protocol adapters that need their own transport (opencode's TLS
          // fingerprint) override the direct path; proxies still take priority.
          ...(directFetch ? { directFetch } : {}),
        }, effectiveProxyOptions);
        clearTimeout(connectTimer);
        throwIfAborted(signal);
        const ct = response.headers?.get?.("content-type") || "";
        const cl = response.headers?.get?.("content-length") || "?";
        dbg("FETCH", `${this.provider.toUpperCase()} ← ${response.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);

        // Subclass may veto any further retry/fallback (e.g. a per-request budget on
        // upstream 429s), in which case this response goes back to the caller as-is.
        const retryAllowed = this.beforeUpstreamRetry
          ? await this.beforeUpstreamRetry(response, { model, body, credentials, urlIndex, transformedBody })
          : true;

        // An edge interstitial (Cloudflare challenge, nginx error page) can
        // arrive with a 2xx status and an HTML body. It carries no completion,
        // so hand it to the 502 retry/fallback policy — retiring the account
        // here is wrong, and the markup must never reach the translator.
        if (response.ok && /^text\/html\b/i.test(response.headers?.get?.("content-type") || "")) {
          if (retryAllowed && await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, "html interstitial", response)) { urlIndex--; continue; }
          if (retryAllowed && this.shouldRetry(HTTP_STATUS.BAD_GATEWAY, urlIndex)) {
            log?.debug?.("RETRY", `html interstitial on ${url}, trying fallback ${urlIndex + 1}`);
            lastStatus = HTTP_STATUS.BAD_GATEWAY;
            continue;
          }
          const bodyText = await response.text().catch(() => "");
          const page = sanitizeUpstreamBody(bodyText, "text/html");
          const message = page ? `Edge HTML page instead of a completion: ${page}` : `HTTP ${response.status} from the edge`;
          dbg("FETCH", `${this.provider.toUpperCase()} ✖ html interstitial: ${message}`);
          return {
            response: new Response(JSON.stringify({ error: { message } }), {
              status: HTTP_STATUS.BAD_GATEWAY,
              headers: { "content-type": "application/json" },
            }),
            url,
            headers,
            transformedBody,
          };
        }

        if (retryAllowed && await tryRetry(urlIndex, response.status, `status ${response.status}`, response)) {
          // A 502 from an edge is typically a poisoned keep-alive socket — retry fresh.
          if (response.status === HTTP_STATUS.BAD_GATEWAY) forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (retryAllowed && this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          continue;
        }

        return { response, url, headers, transformedBody };
      } catch (error) {
        clearTimeout(connectTimer);
        // Caller cancellation may carry Error, TimeoutError, or a primitive
        // reason. It must never enter provider network retries or URL fallback.
        throwIfAborted(signal);
        // Our own connect timer always wins the classifier: the reason it aborted with is the
        // only reliable marker of "this request was too slow". A transport wrapper (strictProxy)
        // can hand back a different Error object, and undici may report a plain AbortError, so
        // the signal — not the caught error — decides.
        const isConnectTimeout = connectCtrl.signal.aborted;
        const failure = isConnectTimeout ? connectCtrl.signal.reason : error;
        lastError = failure;
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${failure.name}: ${failure.message}${isConnectTimeout || isUpstreamTimeoutError(failure) ? " (connect timeout)" : ""}`);
        // Connect timeout is internal — convert to retryable network error, don't propagate AbortError
        if (failure.name === "AbortError" && !isConnectTimeout) throw failure;

        // Map network/fetch exceptions to 502 retry config; force a fresh socket on retry
        // so a silently-dropped keep-alive socket is never reused from the pool.
        if (await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, `network "${failure.message}"`)) {
          forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw failure;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;
