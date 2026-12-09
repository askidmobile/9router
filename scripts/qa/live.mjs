// Живые пробы через шлюз тестовой копии: связность всех активных подключений, по одной модели
// на провайдера (JSON и стрим), форматы Anthropic и Responses, все комбо LLM. Только для копий:
// создаёт временный ключ шлюза.
//
//   ssh <хост> "docker exec -i -e LIVE_PROVIDERS=<a,b,…> <контейнер> node --input-type=module -" \
//     < scripts/qa/live.mjs > live-<метка>.json
//
// Переменные (все необязательные):
//   LIVE_PROVIDERS      проверять только этих провайдеров (по умолчанию — все из каталога шлюза)
//   LIVE_SKIP           пропустить провайдеров, по умолчанию combo (комбо проверяются отдельно)
//   LIVE_MAX_PROVIDERS  потолок числа провайдеров, по умолчанию 60
//   LIVE_STREAM_COUNT   сколько рабочих моделей дополнительно проверить стримом, по умолчанию 6
//   LIVE_MAX_COMBOS     сколько комбо LLM проверить, по умолчанию все
//
// Секреты не печатает; тело ответа не печатает — только статус, usage, стоимость и короткий текст.
// Одна и та же модель в разных копиях должна давать одинаковый вердикт: участники комбо
// чередуются, поэтому «кто ответил» и число токенов могут различаться, а ok/status — нет.
// Сравнение двух прогонов — compare-live.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || "/app/data";
const BASE = `http://127.0.0.1:${process.env.PORT || 20128}`;
const PROMPT = "Reply with the single word: pong";
// Меньше нельзя: рассуждающие модели при 32 токенах отвечают пустым контентом при HTTP 200.
const MAX_TOKENS = 96;
const list = (name) => (process.env[name] || "").split(",").map((s) => s.trim()).filter(Boolean);
const ONLY = list("LIVE_PROVIDERS");
const SKIP = new Set(process.env.LIVE_SKIP === undefined ? ["combo"] : list("LIVE_SKIP"));
const MAX_PROVIDERS = Number(process.env.LIVE_MAX_PROVIDERS || 60);
const STREAM_COUNT = Number(process.env.LIVE_STREAM_COUNT || 6);
const MAX_COMBOS = Number(process.env.LIVE_MAX_COMBOS || Infinity);

const cliToken = () => {
  const machineId = fs.readFileSync(path.join(DATA_DIR, "machine-id"), "utf8").trim();
  const secret = fs.readFileSync(path.join(DATA_DIR, "auth", "cli-secret"), "utf8").trim();
  return crypto.createHash("sha256").update(machineId + "9r-cli-auth" + secret).digest("hex").slice(0, 16);
};
const TOK = cliToken();
const out = {};

async function request(route, { method = "POST", body, auth = "bearer", key = null, timeoutMs = 120000 } = {}) {
  const headers = {};
  if (auth === "cli") headers["x-9r-cli-token"] = TOK;
  if (auth === "bearer" && key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const started = Date.now();
  try {
    const res = await fetch(BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, ms: Date.now() - started, res };
  } catch (err) {
    return { status: 0, ms: Date.now() - started, res: null, error: `${err.name}: ${err.message}` };
  }
}
const metaHeaders = (res) => {
  if (!res) return {};
  const pick = (name) => res.headers.get(name);
  return { provider: pick("x-9router-provider"), model: pick("x-9router-model"), cost: pick("x-9router-cost"), contentType: (pick("content-type") || "").split(";")[0] };
};
const textOf = (json) => json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? null;
const short = (value, n = 60) => (typeof value === "string" ? value.replace(/\s+/g, " ").slice(0, n) : value);

// Разбор SSE: кадры usage, finish_reason, был ли [DONE], ошибки.
function readSse(text) {
  const frames = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
    if (!data.length) continue;
    const payload = data.join("\n");
    if (payload === "[DONE]") { frames.push({ done: true }); continue; }
    try { frames.push(JSON.parse(payload)); } catch { frames.push({ raw: payload.slice(0, 80) }); }
  }
  return frames;
}

async function chat(key, model, stream) {
  const body = { model, messages: [{ role: "user", content: PROMPT }], max_tokens: MAX_TOKENS, stream };
  const { status, ms, res, error } = await request("/v1/chat/completions", { body, key });
  const head = metaHeaders(res);
  if (!res) return { status, ms, error };
  const text = await res.text();
  if (!stream) {
    const json = JSON.parse(text);
    return { status, ms, ok: status === 200 && Boolean(textOf(json)?.trim?.()), text: short(textOf(json)), usage: json.usage ?? null, provider: json.provider, model: json.model, finish: json?.choices?.[0]?.finish_reason ?? null, error: status === 200 ? null : short(json?.error?.message ?? text, 260), ...head };
  }
  const frames = readSse(text);
  const usageFrames = frames.filter((f) => f && f.usage).map((f) => f.usage);
  const finishes = frames.filter((f) => f?.choices?.[0]?.finish_reason).map((f) => f.choices[0].finish_reason);
  const content = frames.map((f) => f?.choices?.[0]?.delta?.content).filter(Boolean).join("");
  const errFrame = frames.find((f) => f && f.raw) || frames.find((f) => f?.error);
  return {
    status, ms, ok: status === 200 && content.length > 0, text: short(content), ...head,
    done: frames.some((f) => f?.done), frames: frames.length, finishes, usageFrames: usageFrames.length,
    lastUsage: usageFrames.at(-1) ?? null, error: status === 200 ? (errFrame ? JSON.stringify(errFrame).slice(0, 200) : null) : short(text, 200),
  };
}

async function messages(key, model, stream) {
  const body = { model, max_tokens: MAX_TOKENS, stream, messages: [{ role: "user", content: PROMPT }] };
  const { status, ms, res, error } = await request("/v1/messages", { body, key });
  if (!res) return { status, ms, error };
  const head = metaHeaders(res);
  const text = await res.text();
  if (!stream) {
    const json = JSON.parse(text);
    return { status, ms, ok: status === 200 && (json.content || []).some((c) => c.type === "text" && c.text), text: short((json.content || []).map((c) => c.text || "").join("")), usage: json.usage ?? null, provider: json.provider, model: json.model, ...head };
  }
  const frames = readSse(text);
  const deltas = frames.filter((f) => f?.type === "message_delta").map((f) => f.usage ?? null);
  const content = frames.filter((f) => f?.type === "content_block_delta").map((f) => f.delta?.text || "").join("");
  // lastMessageDeltaUsage — usage в финальном message_delta: контракт форка для клиентов Claude.
  return { status, ms, ok: status === 200 && content.length > 0, text: short(content), ...head, frames: frames.length, lastMessageDeltaUsage: deltas.at(-1) ?? null, messageDeltaCount: deltas.length };
}

async function responses(key, model, stream) {
  const body = { model, input: PROMPT, max_output_tokens: MAX_TOKENS + 32, stream };
  const { status, ms, res, error } = await request("/v1/responses", { body, key });
  if (!res) return { status, ms, error };
  const head = metaHeaders(res);
  const text = await res.text();
  if (!stream) {
    const json = JSON.parse(text);
    const content = (json.output || []).flatMap((item) => item.content || []).map((c) => c.text || "").join("");
    return { status, ms, ok: status === 200 && content.length > 0, text: short(content), usage: json.usage ?? null, provider: json.provider, model: json.model, ...head };
  }
  const frames = readSse(text);
  const completed = frames.find((f) => f?.type === "response.completed") || frames.find((f) => f?.type === "response.done");
  const content = frames.filter((f) => f?.type === "response.output_text.delta").map((f) => f.delta || "").join("");
  return { status, ms, ok: status === 200 && content.length > 0, text: short(content), ...head, frames: frames.length, completedUsage: completed?.response?.usage ?? null, completed: Boolean(completed) };
}

(async () => {
  const made = await request("/api/keys", { body: { name: `qa-live-${crypto.randomBytes(4).toString("hex")}` }, auth: "cli" });
  const key = (await made.res?.json())?.key || null;
  if (!key) { out.fatal = "не удалось создать временный ключ шлюза"; process.stdout.write(JSON.stringify(out)); return; }

  // По одной модели на провайдера — из каталога шлюза.
  const allModels = (await (await request("/v1/models", { method: "GET", key })).res?.json())?.data || [];
  const picks = new Map();
  for (const m of allModels) {
    const provider = String(m.owned_by ?? m.id.split("/")[0]);
    if (SKIP.has(provider) || (ONLY.length && !ONLY.includes(provider))) continue;
    if (!picks.has(provider)) picks.set(provider, m.id);
  }
  const targets = [...picks.entries()].slice(0, MAX_PROVIDERS);

  // 1. Связность всех активных подключений одним вызовом.
  const batch = await request("/api/providers/test-batch", { body: { mode: "all" }, auth: "cli", timeoutMs: 300000 });
  const batchJson = batch.res ? await batch.res.json() : null;
  out.connectivity = {
    status: batch.status,
    summary: batchJson?.summary ?? null,
    rows: (batchJson?.results || []).map((r) => ({ connectionId: r.connectionId, provider: r.provider, authType: r.authType, valid: r.valid, statusCode: r.statusCode ?? null, latencyMs: r.latencyMs, error: short(r.error, 160) })),
  };

  // 2. Речевые и прочие типизированные модели из каталога — путь /api/models/test.
  out.modelTests = [];
  const typed = allModels.map((m) => m.id).filter((id) => /tts|whisper|transcri|speech|audio/i.test(id));
  for (const id of typed.slice(0, 12)) {
    const probe = { model: id, kind: /whisper|transcri/i.test(id) ? "stt" : "tts" };
    const res = await request("/api/models/test", { body: probe, auth: "cli" });
    const json = res.res ? await res.res.json().catch(() => null) : null;
    out.modelTests.push({ ...probe, httpStatus: res.status, ok: json?.ok ?? null, latencyMs: json?.latencyMs ?? res.ms, error: short(json?.error, 200) });
  }

  // 3. По одной модели на провайдера: JSON, затем стрим на первых рабочих.
  out.chatJson = [];
  for (const [provider, id] of targets) out.chatJson.push({ request: id, provider, result: await chat(key, id, false) });
  out.chatStream = [];
  for (const { request: id, provider } of out.chatJson.filter((r) => r.result.ok).slice(0, STREAM_COUNT)) {
    out.chatStream.push({ request: id, provider, result: await chat(key, id, true) });
  }

  // 4. Форматы Anthropic и Responses на первой рабочей модели.
  const working = out.chatJson.find((r) => r.result.ok)?.request ?? targets[0]?.[1];
  if (working) {
    out.anthropic = { request: working, json: await messages(key, working, false), stream: await messages(key, working, true) };
    out.responses = { request: working, json: await responses(key, working, false), stream: await responses(key, working, true) };
  }

  // 5. Комбо LLM.
  const combosRes = await request("/api/combos", { method: "GET", auth: "cli" });
  const combos = (((await combosRes.res.json())?.combos || []).filter((c) => (c.kind ?? "llm") === "llm")).slice(0, MAX_COMBOS);
  out.combos = [];
  for (const combo of combos) {
    out.combos.push({ name: combo.name, members: (combo.models || []).length, memberList: combo.models || [], result: await chat(key, combo.name, false) });
  }

  process.stdout.write(JSON.stringify(out));
})().catch((err) => {
  process.stdout.write(JSON.stringify({ ...out, fatal: `${err.name}: ${err.message}` }));
  process.exit(1);
});
