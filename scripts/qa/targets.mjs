// Прицельный повтор заданных моделей: по несколько попыток, с запасом токенов и полным текстом
// ошибки. Нужен, когда общий прогон (live.mjs) дал расхождение между копиями: чаще всего это
// чередование участников комбо или исчерпанный лимит токенов, и несколько попыток это показывают.
// Только для копий: создаёт временный ключ шлюза.
//
//   ssh <хост> "docker exec -i -e ATTEMPTS=3 <контейнер> node --input-type=module - <модель>[:max_tokens] …" \
//     < scripts/qa/targets.mjs > targets-<метка>.json
//
// Модель — id из каталога шлюза или имя комбо. Секреты не печатает.
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = `http://127.0.0.1:${process.env.PORT || 20128}`;
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const ATTEMPTS = Number(process.env.ATTEMPTS || 3);
const PROMPT = "Reply with the single word: pong";
const targets = process.argv.slice(2).map((arg) => {
  const [model, maxTokens] = arg.split(/:(?=\d+$)/);
  return { model, maxTokens: maxTokens ? Number(maxTokens) : 128 };
});
const short = (value, n) => String(value ?? "").replace(/\s+/g, " ").slice(0, n);

const machineId = fs.readFileSync(`${DATA_DIR}/machine-id`, "utf8").trim();
const secret = fs.readFileSync(`${DATA_DIR}/auth/cli-secret`, "utf8").trim();
const TOK = crypto.createHash("sha256").update(machineId + "9r-cli-auth" + secret).digest("hex").slice(0, 16);

const emit = (value) => { process.stdout.write(JSON.stringify(value)); };
if (!targets.length) { emit({ fatal: "укажите хотя бы одну модель: <модель>[:max_tokens]" }); process.exit(2); }

try {
  const made = await fetch(`${BASE}/api/keys`, { method: "POST", headers: { "x-9r-cli-token": TOK, "content-type": "application/json" }, body: JSON.stringify({ name: `qa-targets-${crypto.randomBytes(4).toString("hex")}` }) });
  const key = (await made.json())?.key;
  const out = [];
  for (const target of targets) {
    const attempts = [];
    for (let i = 0; i < ATTEMPTS; i++) {
      const started = Date.now();
      try {
        const res = await fetch(`${BASE}/v1/chat/completions`, {
          method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: target.model, messages: [{ role: "user", content: PROMPT }], max_tokens: target.maxTokens }),
          signal: AbortSignal.timeout(120000),
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        const content = json?.choices?.[0]?.message?.content;
        attempts.push({
          status: res.status, ms: Date.now() - started,
          ok: res.status === 200 && typeof content === "string" && content.trim().length > 0,
          text: short(content, 30), finish: json?.choices?.[0]?.finish_reason ?? null,
          usage: json?.usage ? `${json.usage.prompt_tokens}/${json.usage.completion_tokens}` : null,
          provider: json?.provider ?? null, source: json?.usage?.cost_details?.source ?? null,
          headerProvider: res.headers.get("x-9router-provider"), headerModel: res.headers.get("x-9router-model"),
          error: res.status === 200 ? null : short(json?.error?.message ?? text, 260),
        });
      } catch (err) {
        attempts.push({ status: 0, ms: Date.now() - started, ok: false, error: `${err.name}: ${short(err.message, 120)}` });
      }
    }
    out.push({ model: target.model, attempts });
  }
  emit(out);
} catch (err) {
  emit({ fatal: `${err.name}: ${err.message}` });
  process.exit(1);
}
