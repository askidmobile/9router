// Отчёт о состоянии инстанса (тестовой копии или прода) по dashboard API и базе: каталог,
// подключения, комбо, возможности, квоты по подключениям, схема базы. Только чтение — единственная
// запись, временный ключ шлюза, делается в копии; для прода она пропускается.
//
//   ssh <хост> "docker exec -i -e ROLE=<copy|prod> <контейнер> node --input-type=module -" \
//     < scripts/qa/report.mjs > report-<метка>.json
//
// Секреты не печатает: ключи и токены остаются в памяти процесса. Сравнение отчётов разных
// инстансов — compare-reports.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const ROLE = process.env.ROLE || "copy";
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const BASE = `http://127.0.0.1:${process.env.PORT || 20128}`;
const report = { role: ROLE, base: BASE };

const cliToken = () => {
  const machineId = fs.readFileSync(path.join(DATA_DIR, "machine-id"), "utf8").trim();
  const secret = fs.readFileSync(path.join(DATA_DIR, "auth", "cli-secret"), "utf8").trim();
  return crypto.createHash("sha256").update(machineId + "9r-cli-auth" + secret).digest("hex").slice(0, 16);
};
const TOK = cliToken();

async function call(method, route, { body, auth = "cli", key = null, timeoutMs = 60000 } = {}) {
  const headers = {};
  if (auth === "cli") headers["x-9r-cli-token"] = TOK;
  if (auth === "bearer" && key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const started = Date.now();
  try {
    const res = await fetch(BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, ms: Date.now() - started, json, text, headers: res.headers };
  } catch (err) {
    return { status: 0, ms: Date.now() - started, json: null, text: "", headers: new Headers(), error: err.message };
  }
}
const countBy = (items, fn) => items.reduce((acc, item) => { const k = fn(item); acc[k] = (acc[k] || 0) + 1; return acc; }, {});
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

(async () => {
  const health = await call("GET", "/api/health", { auth: "none" });
  report.health = { status: health.status, body: health.text.slice(0, 80) };

  // На проде ничего не создаём: ключ шлюза нужен только копиям.
  let key = null;
  if (ROLE !== "prod") {
    const made = await call("POST", "/api/keys", { body: { name: `qa-report-${crypto.randomBytes(4).toString("hex")}` } });
    key = made.json?.key || null;
    report.tempKey = { created: Boolean(key), status: made.status };
  }

  // Шлюз: каталог моделей. Если ключ не требуется, сработает и без него.
  const modelsRes = key ? await call("GET", "/v1/models", { auth: "bearer", key }) : await call("GET", "/v1/models", { auth: "none" });
  const models = Array.isArray(modelsRes.json?.data) ? modelsRes.json.data : [];
  report.gatewayModels = {
    status: modelsRes.status,
    total: models.length,
    withPricing: models.filter((m) => m.pricing && Object.keys(m.pricing).length > 0).length,
    withContext: models.filter((m) => Number(m.context_length) > 0).length,
    fields: models[0] ? Object.keys(models[0]).sort() : [],
    byOwner: countBy(models, (m) => String(m.owned_by)),
    ids: models.map((m) => m.id).sort(),
  };

  const catalog = await call("GET", "/api/models/catalog");
  const catalogJson = catalog.json && typeof catalog.json === "object" ? catalog.json : {};
  const catalogRows = Array.isArray(catalogJson.models) ? catalogJson.models : [];
  const providerEntries = catalogRows.flatMap((r) => (Array.isArray(r.providers) ? r.providers : []));
  report.catalog = {
    status: catalog.status,
    fields: Object.keys(catalogJson).sort(),
    totals: catalogJson.totals ?? null,
    providers: Object.keys(catalogJson.providers || {}).length,
    activeProviders: Object.values(catalogJson.providers || {}).filter((p) => p?.active).length,
    models: catalogRows.length,
    rowFields: catalogRows[0] ? Object.keys(catalogRows[0]).sort() : [],
    entryFields: providerEntries[0] ? Object.keys(providerEntries[0]).sort() : [],
    entries: providerEntries.length,
    entriesWithPricing: providerEntries.filter((e) => e && e.pricing && Object.keys(e.pricing).length > 0).length,
    // Хеш содержимого: различается между инстансами только временем снимка и живыми котировками
    // провайдеров (pricingSource.source === "provider") — само число цен сверять по source.
    contentHash: hash([catalogJson.providers, catalogRows]),
  };

  const custom = await call("GET", "/api/models/custom");
  const customRows = Array.isArray(custom.json?.models) ? custom.json.models : [];
  report.customModels = {
    status: custom.status,
    total: customRows.length,
    fields: customRows[0] ? Object.keys(customRows[0]).sort() : [],
    byProvider: countBy(customRows, (r) => String(r.providerAlias)),
    byKind: countBy(customRows, (r) => String(r.type ?? r.kind ?? "llm")),
    withCaps: customRows.filter((r) => r.caps && Object.keys(r.caps).length > 0).length,
    catalogOnly: customRows.filter((r) => r.catalogOnly).length,
    contentHash: hash(customRows),
    // Сохранённые имена — вход подстановки имён в селекторе (withSavedCatalogNames); имя модели не секрет.
    renamed: customRows.filter((r) => r.name && r.name !== r.id).map((r) => ({ providerAlias: r.providerAlias, id: r.id, name: r.name, type: r.type ?? r.kind ?? "llm" })),
  };

  const combos = await call("GET", "/api/combos");
  const comboRows = Array.isArray(combos.json?.combos) ? combos.json.combos : [];
  report.combos = {
    status: combos.status,
    total: comboRows.length,
    llm: comboRows.filter((c) => (c.kind ?? "llm") === "llm").map((c) => c.name),
    nonLlm: comboRows.filter((c) => (c.kind ?? "llm") !== "llm").map((c) => `${c.name}:${c.kind}`),
  };

  const nodes = await call("GET", "/api/provider-nodes");
  const nodeRows = Array.isArray(nodes.json?.nodes) ? nodes.json.nodes : [];
  report.providerNodes = { status: nodes.status, total: nodeRows.length, names: nodeRows.map((n) => n.name || n.id).sort() };

  const providers = await call("GET", "/api/providers");
  const providerRows = Array.isArray(providers.json?.connections) ? providers.json.connections : [];
  const activeRows = providerRows.filter((p) => p.isActive);
  report.providers = {
    status: providers.status,
    total: providerRows.length,
    active: activeRows.length,
    byAuthType: countBy(providerRows, (p) => String(p.authType)),
    withApiKey: providerRows.filter((p) => Boolean(p.apiKey)).length,
    withAccessToken: providerRows.filter((p) => Boolean(p.accessToken)).length,
    withRefreshToken: providerRows.filter((p) => Boolean(p.refreshToken)).length,
    withLastError: providerRows.filter((p) => Boolean(p.lastError)).length,
    byErrorCode: countBy(providerRows.filter((p) => p.lastError), (p) => String(p.errorCode ?? "null")),
    byTestStatus: countBy(providerRows, (p) => String(p.testStatus ?? "null")),
    activeByProvider: countBy(activeRows, (p) => p.provider),
    // Порядок и состав активных подключений — вход таблицы квот.
    activeIdsHash: hash(activeRows.map((p) => `${p.id}:${p.provider}`).sort()),
  };

  const disabled = await call("GET", "/api/models/disabled");
  const disabledMap = disabled.json?.disabled && typeof disabled.json.disabled === "object" ? disabled.json.disabled : {};
  report.disabledModels = {
    status: disabled.status,
    providers: Object.keys(disabledMap).length,
    total: Object.values(disabledMap).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0),
    contentHash: hash(disabledMap),
  };

  const usageProviders = await call("GET", "/api/usage/providers");
  report.usageProviders = {
    status: usageProviders.status,
    providers: (usageProviders.json?.providers || []).map((p) => p.id).sort(),
  };

  // Данные квот по каждому активному подключению: то, что читает таблица ProviderLimits.
  // На проде не запрашиваются: лишние обращения к провайдерам там ни к чему.
  if (ROLE !== "prod") {
    const usage = [];
    const queue = activeRows.map((p) => p.id);
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        const res = await call("GET", `/api/usage/${id}`, { timeoutMs: 60000 });
        const body = res.json;
        // quotas — объект с именованными ключами («Balance (USD)», «Session (5h)»…), не массив.
        const quotas = body && typeof body === "object" && body.quotas && typeof body.quotas === "object" && !Array.isArray(body.quotas) ? body.quotas : null;
        usage.push({
          id,
          status: res.status,
          fields: body && typeof body === "object" ? Object.keys(body).sort() : [],
          quotaKeys: quotas ? Object.keys(quotas).sort() : [],
          quotasHash: quotas ? hash(quotas) : null,
        });
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    usage.sort((a, b) => a.id.localeCompare(b.id));
    report.usagePerConnection = {
      total: usage.length,
      statuses: countBy(usage, (u) => String(u.status)),
      withQuotas: usage.filter((u) => u.quotaKeys.length > 0).length,
      quotaKeys: usage.reduce((sum, u) => sum + u.quotaKeys.length, 0),
      shapeFields: [...new Set(usage.flatMap((u) => u.fields))].sort(),
      rows: usage,
    };
  }

  const stats = await call("GET", "/api/usage/stats");
  const numeric = (obj, keys) => Object.fromEntries(keys.filter((k) => obj && typeof obj[k] === "number").map((k) => [k, obj[k]]));
  report.usageStats = {
    status: stats.status,
    fields: stats.json && typeof stats.json === "object" ? Object.keys(stats.json).sort() : [],
    totals: numeric(stats.json, ["totalRequests", "totalPromptTokens", "totalCompletionTokens", "totalCachedTokens", "totalCost"]),
    providersInBreakdown: stats.json?.byProvider ? Object.keys(stats.json.byProvider).length : null,
  };

  const SAFE_SETTINGS = ["requireApiKey", "comboStrategy", "fallbackStrategy", "quotaVisibility", "outboundProxyEnabled", "catalogSyncProviders", "rtkEnabled", "cavemanEnabled"];
  const settings = await call("GET", "/api/settings");
  report.settings = {
    status: settings.status,
    fields: settings.json && typeof settings.json === "object" ? Object.keys(settings.json).sort() : [],
    flags: Object.fromEntries(SAFE_SETTINGS.filter((k) => settings.json && k in settings.json).map((k) => [k, settings.json[k]])),
  };

  const caps = await call("GET", "/api/models/caps");
  const capsJson = caps.json && typeof caps.json === "object" ? caps.json : {};
  report.caps = {
    status: caps.status,
    counts: Object.fromEntries(Object.entries(capsJson).map(([k, v]) => [k, v && typeof v === "object" ? Object.keys(v).length : typeof v])),
    contentHash: hash(capsJson),
  };

  // Схема базы: не данные, а имена объектов и хеш SQL — миграция при старте была бы видна.
  const db = new Database(path.join(DATA_DIR, "db", "data.sqlite"), { readonly: true });
  const schema = db.prepare("select type, name, sql from sqlite_master where name not like 'sqlite_%' order by type, name").all();
  const meta = db.prepare("select * from _meta").all();
  report.db = {
    objects: schema.map((s) => `${s.type}:${s.name}`),
    schemaHash: crypto.createHash("sha256").update(schema.map((s) => s.sql || "").join("\n")).digest("hex").slice(0, 16),
    meta: meta.map((m) => `${m.key}=${m.value}`),
    connections: db.prepare("select count(*) as n from providerConnections").get().n,
    usageRows: db.prepare("select count(*) as n from usageHistory").get().n,
    kvKeys: db.prepare("select count(*) as n from kv").get().n,
  };
  db.close();

  process.stdout.write(JSON.stringify(report));
})().catch((err) => {
  process.stdout.write(JSON.stringify({ ...report, fatal: err.message }));
  process.exit(1);
});
