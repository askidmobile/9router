import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { isKeyExpired } from "@/shared/utils/keyLimits.js";

// OpenAI-compatible error body that Anthropic SDKs also parse (`type: "error"`).
export function keyLimitResponse(status, type, code, message, retryAfterSec) {
  const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "x-should-retry": "false" };
  if (retryAfterSec) headers["retry-after"] = String(retryAfterSec);
  return new Response(JSON.stringify({ type: "error", error: { type, code, message } }), { status, headers });
}

export function expiredKeyResponse() {
  return keyLimitResponse(401, "authentication_error", "key_expired", "API key has expired.");
}

// Вызывается только после отказа авторизации. Для неизвестного или отключённого
// ключа оставляем обычный ответ маршрута и не раскрываем данные ключа.
export async function getExpiredKeyResponse(apiKey) {
  if (!apiKey) return null;
  const record = await getApiKeyByKey(apiKey);
  return record?.isActive && isKeyExpired(record) ? expiredKeyResponse() : null;
}
