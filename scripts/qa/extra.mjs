// Дополнительные пробы, которые не входят в общий прогон: квоты по подключениям, метка ноды
// в заголовках ответа, речь через проверку моделей и через шлюз.
//
//   ssh <хост> "docker exec -i -e EXTRA=<режим> <контейнер> node --input-type=module -" \
//     < scripts/qa/extra.mjs > extra-<режим>-<метка>.json
//
// Режимы EXTRA:
//   quotas           состав ключей квот по каждому активному подключению (то, что читает таблица
//                    ProviderLimits); значения не печатаются — сравнивать между копиями состав
//   node             заголовки X-9Router-* на модели каждой ноды провайдера: метка ноды — префикс
//                    ноды, а не внутренний UUID
//   speech           проба речи через /api/models/test; PROBES="<модель>:<kind>,…" обязателен,
//                    например PROBES="openai/whisper-1:stt,openai/tts-1:tts"
//   gateway-speech   запросы в /v1/audio/speech; BODIES='[{…тело запроса…}, …]' обязателен
//
// Режимы node, speech и gateway-speech — только для копий: создают временный ключ шлюза.
// Секреты не печатает.
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = "http://127.0.0.1:20128";
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const EXTRA = process.env.EXTRA || "quotas";
const short = (value, n) => String(value ?? "").replace(/\s+/g, " ").slice(0, n);
const tempName = () => `qa-extra-${crypto.randomBytes(4).toString("hex")}`;

const machineId = fs.readFileSync(`${DATA_DIR}/machine-id`, "utf8").trim();
const secret = fs.readFileSync(`${DATA_DIR}/auth/cli-secret`, "utf8").trim();
const TOK = crypto.createHash("sha256").update(machineId + "9r-cli-auth" + secret).digest("hex").slice(0, 16);

const call = async (route, { method = "GET", body, key = null, timeoutMs = 120000 } = {}) => {
  const headers = { "x-9r-cli-token": TOK };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, headers: res.headers };
};
const tempKey = async () => (await (await call("/api/keys", { method: "POST", body: { name: tempName() } })).json)?.key;
const header = (headers) => ({ provider: headers.get("x-9router-provider"), model: headers.get("x-9router-model"), cost: headers.get("x-9router-cost") });

const out = { extra: EXTRA };

if (EXTRA === "quotas") {
  const providers = (await call("/api/providers")).json.connections.filter((c) => c.isActive);
  const rows = [];
  for (const c of providers) {
    const res = await call(`/api/usage/${c.id}`, { timeoutMs: 60000 });
    const json = res.json;
    // quotas — объект с именованными ключами («Balance (USD)», «Session (5h)»…), не массив.
    const q = json?.quotas;
    const keys = Array.isArray(q) ? q.map((_, i) => String(i)) : q && typeof q === "object" ? Object.keys(q).sort() : [];
    rows.push({ id: c.id, provider: c.provider, status: res.status, fields: json && typeof json === "object" ? Object.keys(json).sort() : [], quotaKeys: keys, plan: typeof json?.plan === "string" ? short(json.plan, 40) : null, exceeded: json?.isQuotaExceeded ?? null, limitReached: json?.limitReached ?? null });
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  out.quotas = { total: rows.length, withQuotas: rows.filter((r) => r.quotaKeys.length > 0).length, quotaKeys: rows.reduce((s, r) => s + r.quotaKeys.length, 0), statuses: rows.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {}), rows };
}

if (EXTRA === "node") {
  const key = await tempKey();
  const models = (await call("/v1/models", { key })).json?.data || [];
  // Нода — префикс из /api/provider-nodes; каталог шлюза отдаёт его же как owned_by.
  const prefixes = new Set([
    ...((await call("/api/provider-nodes")).json?.nodes || []).map((n) => n.prefix),
    ...models.map((m) => String(m.owned_by)).filter((p) => p.startsWith("custom-")),
  ]);
  out.node = [];
  for (const prefix of prefixes) {
    // Первые модели ноды могут быть отключены у источника — пробуем до первого ответа.
    const candidates = models.filter((m) => m.owned_by === prefix || String(m.id).startsWith(`${prefix}/`)).map((m) => m.id).slice(0, 6);
    const tried = [];
    for (const model of candidates) {
      const res = await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with the single word: pong" }], max_tokens: 64 }), signal: AbortSignal.timeout(90000) });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      const row = { model, status: res.status, ...header(res.headers), bodyProvider: json?.provider ?? null, source: json?.usage?.cost_details?.source ?? null, error: res.status === 200 ? null : short(json?.error?.message ?? text, 130) };
      tried.push(row);
      if (res.status === 200) break;
    }
    out.node.push({ prefix, tried });
  }
}

if (EXTRA === "speech") {
  const probes = (process.env.PROBES || "").split(",").map((s) => s.trim()).filter(Boolean).map((item) => { const [model, kind] = item.split(":"); return { model, kind }; });
  if (!probes.length) { out.fatal = 'режим speech требует PROBES="<модель>:<kind>,…"'; }
  out.speech = [];
  for (const probe of probes) {
    const res = await call("/api/models/test", { method: "POST", body: probe });
    out.speech.push({ ...probe, http: res.status, ok: res.json?.ok ?? null, ms: res.json?.latencyMs ?? null, error: short(res.json?.error, 220) });
  }
}

if (EXTRA === "gateway-speech") {
  const bodies = JSON.parse(process.env.BODIES || "[]");
  if (!Array.isArray(bodies) || !bodies.length) { out.fatal = "режим gateway-speech требует BODIES='[{…}, …]'"; }
  const key = await tempKey();
  out.gatewaySpeech = [];
  for (const body of bodies) {
    const res = await fetch(`${BASE}/v1/audio/speech`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
    const type = (res.headers.get("content-type") || "").split(";")[0];
    const text = await res.text();
    const row = { format: body.response_format || "binary", status: res.status, contentType: type, bytes: Buffer.byteLength(text), ...header(res.headers) };
    if (type === "application/json") {
      let json = null; try { json = JSON.parse(text); } catch {}
      // JSON речи несёт метаданные ответа форка: provider и model.
      Object.assign(row, { fields: json && typeof json === "object" ? Object.keys(json).sort() : [], provider: json?.provider ?? null, model: json?.model ?? null, hasAudio: typeof json?.audio === "string" && json.audio.length > 0, format: json?.format ?? null, error: short(json?.error?.message ?? json?.error, 220) || null });
    } else if (res.status !== 200) row.error = short(text, 220);
    out.gatewaySpeech.push(row);
  }
}

process.stdout.write(JSON.stringify(out));
