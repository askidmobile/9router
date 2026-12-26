import { creditBalance, toFiniteNumber, fetchWithTimeout, parseResetTime } from "./shared.js";

/**
 * OpenRouter usage — per-key limits + account credits.
 *   GET https://openrouter.ai/api/v1/key     → { data: { usage, limit,
 *   limit_reset, limit_remaining, is_free_tier, ... } }
 *   GET https://openrouter.ai/api/v1/credits → { data: { total_credits, total_usage } }
 * Docs: https://openrouter.ai/docs/api_reference/limits
 */
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
const OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits";

// OpenRouter's period counters reset on UTC calendar boundaries.
function openRouterResetAt(limitReset) {
  const now = new Date();
  const nextDay = limitReset === "weekly" ? 7 - ((now.getUTCDay() + 6) % 7) : 1;
  if (limitReset === "daily" || limitReset === "weekly") return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + nextDay)).toISOString();
  if (limitReset === "monthly") return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return null;
}

export async function getOpenRouterUsage(apiKey, proxyOptions = null) {
  if (typeof apiKey !== "string" || !apiKey.trim()) return { message: "OpenRouter API key not available. Add a key to view usage." };
  const headers = { Authorization: `Bearer ${apiKey.trim()}`, Accept: "application/json" };
  try {
    const keyRes = await fetchWithTimeout(OPENROUTER_KEY_URL, { method: "GET", headers }, 10000, proxyOptions);
    if (keyRes.status === 401 || keyRes.status === 403) return { plan: "OpenRouter", message: "OpenRouter authentication failed. Check the API key." };
    if (!keyRes.ok) return { plan: "OpenRouter", message: `OpenRouter key API error (${keyRes.status}).` };
    const keyData = (await keyRes.json().catch(() => null))?.data;
    if (!keyData || typeof keyData !== "object") return { message: "OpenRouter key data unavailable." };
    const quotas = {};
    const keyLimit = toFiniteNumber(keyData.limit, null);
    if (keyLimit !== null && keyLimit >= 0) {
      const period = ["daily", "weekly", "monthly"].includes(keyData.limit_reset) ? `_${keyData.limit_reset}` : "";
      const usage = toFiniteNumber(keyData[`usage${period}`], null);
      const byok = keyData.include_byok_in_limit ? toFiniteNumber(keyData[`byok_usage${period}`], 0) : 0;
      const remaining = toFiniteNumber(keyData.limit_remaining, null);
      const used = remaining !== null ? Math.max(0, keyLimit - remaining) : usage === null ? null : usage + byok;
      if (used !== null) quotas["Key limit (USD)"] = { used, total: keyLimit, unit: "USD", remainingPercentage: keyLimit > 0 ? Math.max(0, Math.min(100, Math.round((keyLimit - used) / keyLimit * 100))) : 0, resetAt: openRouterResetAt(keyData.limit_reset) };
    }
    const budget = keyData.effective_budget;
    const budgetLimit = toFiniteNumber(budget?.limit_usd, null);
    const spent = toFiniteNumber(budget?.spend_usd, null);
    const remaining = toFiniteNumber(budget?.remaining_usd, null);
    if (budgetLimit !== null && budgetLimit >= 0 && (spent !== null || remaining !== null)) {
      const used = spent ?? Math.max(0, budgetLimit - remaining);
      quotas["Budget (USD)"] = {
        used, total: budgetLimit, unit: "USD",
        remainingPercentage: budgetLimit > 0 ? Math.max(0, Math.min(100, (remaining ?? budgetLimit - used) / budgetLimit * 100)) : 0,
        resetAt: parseResetTime(budget.resets_at),
      };
    }
    const free = keyData.free_model_daily_requests;
    const freeLimit = toFiniteNumber(free?.limit, null);
    const freeUsed = toFiniteNumber(free?.used, null);
    const freeRemaining = toFiniteNumber(free?.remaining, null) ?? (freeLimit - freeUsed);
    if (freeLimit !== null && freeUsed !== null) quotas["Free requests/day"] = { used: freeUsed, total: freeLimit, remainingPercentage: freeLimit > 0 ? Math.max(0, Math.min(100, Math.round(freeRemaining / freeLimit * 100))) : 0, resetAt: openRouterResetAt("daily") };
    let notice;
    const creditsRes = await fetchWithTimeout(OPENROUTER_CREDITS_URL, { method: "GET", headers }, 10000, proxyOptions).catch(() => null);
    if (creditsRes?.ok) {
      const data = (await creditsRes.json().catch(() => null))?.data;
      const total = toFiniteNumber(data?.total_credits, null);
      const used = toFiniteNumber(data?.total_usage, null);
      if (total !== null && used !== null) quotas["Balance (USD)"] = creditBalance(Math.round((total - used) * 100) / 100, "USD");
      else notice = "Account balance unavailable.";
    } else notice = creditsRes?.status === 403 ? "Account balance requires reporting permission; key limits remain available." : "Account balance unavailable; key limits remain available.";
    // Put the available funds first, matching the other account cards.
    const balance = quotas["Balance (USD)"];
    if (balance) { delete quotas["Balance (USD)"]; return { plan: "OpenRouter", quotas: { "Balance (USD)": balance, ...quotas }, ...(notice ? { notice } : {}) }; }
    return Object.keys(quotas).length ? { plan: "OpenRouter", quotas, ...(notice ? { notice } : {}) } : { plan: "OpenRouter", message: notice || "No spend limits reported." };
  } catch { return { message: "OpenRouter quota data unavailable. Try refreshing later." }; }
}
