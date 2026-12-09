// Сравнение отчётов инстансов (report.mjs): тестовой копии на новом образе, копии на образе прода
// и — опционально — самого прода. Расхождения, которые есть и у базовой копии, — не регресс релиза.
//
//   node scripts/qa/compare-reports.mjs <новая.json> <базовая.json> [<прод.json>]
//
// Печатаются ключевые числа каждого инстанса и построчные различия разделов; разделы без
// различий не перечисляются. Отчёты содержат данные аккаунтов — не коммитить их.
import fs from "node:fs";

const [newFile, baseFile, prodFile] = process.argv.slice(2);
if (!newFile || !baseFile) { console.error("нужно два или три файла отчёта: <новая> <базовая> [<прод>]"); process.exit(2); }
const load = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const reports = { new: load(newFile), base: load(baseFile), ...(prodFile ? { prod: load(prodFile) } : {}) };

// Пути, где расхождение ожидаемо: адрес, время, счётчики живого прода, версия приложения.
const VOLATILE = [/^base$/, /\.ms$/, /^db\.(usageRows|kvKeys|connections|meta)$/, /^tempKey$/];
const fmt = (value) => JSON.stringify(value);

function diffPaths(a, b, prefix = "", out = []) {
  if (a === b) return out;
  if (VOLATILE.some((re) => re.test(prefix))) return out;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    out.push(`${prefix}: ${fmt(a)?.slice(0, 160)} → ${fmt(b)?.slice(0, 160)}`);
    return out;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.every((v, i) => fmt(v) === fmt(b[i])) && a.length === b.length) return out;
      if (a.every((v) => typeof v !== "object") && b.every((v) => typeof v !== "object")) {
        const onlyA = a.filter((v) => !b.includes(v));
        const onlyB = b.filter((v) => !a.includes(v));
        if (onlyA.length || onlyB.length) out.push(`${prefix}: только слева ${fmt(onlyA).slice(0, 300)}; только справа ${fmt(onlyB).slice(0, 300)}`);
        return out;
      }
    }
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i++) diffPaths(a[i], b[i], `${prefix}[${i}]`, out);
    return out;
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(key in a)) out.push(`${prefix}.${key}: отсутствует слева → ${fmt(b[key])?.slice(0, 160)}`);
    else if (!(key in b)) out.push(`${prefix}.${key}: ${fmt(a[key])?.slice(0, 160)} → отсутствует справа`);
    else diffPaths(a[key], b[key], `${prefix}.${key}`, out);
  }
  return out;
}

const SECTIONS = ["health", "gatewayModels", "catalog", "customModels", "combos", "providerNodes", "providers", "disabledModels", "usageProviders", "usagePerConnection", "usageStats", "settings", "caps", "db"];

console.log("== Ключевые числа ==");
for (const [name, r] of Object.entries(reports)) {
  const g = r.gatewayModels || {}, c = r.catalog || {}, p = r.providers || {}, u = r.usagePerConnection;
  console.log(
    `${name.padEnd(5)} шлюз ${g.status}: моделей ${g.total}, с ценой ${g.withPricing} | каталог: моделей ${c.models}, провайдеров ${c.providers}, записей ${c.entries}, с ценой ${c.entriesWithPricing} | `
    + `подключений ${p.total ?? "-"}/${p.active ?? "-"}, с ошибкой ${p.withLastError ?? "-"} | кастомных моделей ${r.customModels?.total ?? "-"}, переименованных ${r.customModels?.renamed?.length ?? "-"} | `
    + `комбо ${r.combos?.total ?? "-"} | нод ${r.providerNodes?.total ?? "-"} | отключено ${r.disabledModels?.total ?? "-"} | capabilities: ${fmt(r.caps?.counts)} | `
    + `квоты: подключений ${u ? `${u.withQuotas}/${u.total}` : "—"} | схема базы ${r.db?.schemaHash}`,
  );
}
console.log(`totals каталога (первый отчёт): ${fmt(reports.new.catalog?.totals)}`);
console.log(`код ошибки подключения → число (первый отчёт): ${fmt(reports.new.providers?.byErrorCode)}`);
console.log(`_meta: ${Object.entries(reports).map(([name, r]) => `${name} ${fmt(r.db?.meta)}`).join(" | ")}`);

const pairs = [["new", "base", "НОВАЯ vs БАЗОВАЯ (главное сравнение)"], ...(prodFile ? [["base", "prod", "БАЗОВАЯ vs ПРОД (снимок против живого прода)"]] : [])];
for (const [left, right, title] of pairs) {
  for (const section of SECTIONS) {
    if (reports[left][section] === undefined || reports[right][section] === undefined) continue;
    const diffs = diffPaths(reports[left][section], reports[right][section]);
    if (!diffs.length) continue;
    console.log(`\n== ${title} — ${section}: расхождений ${diffs.length}`);
    for (const line of diffs.slice(0, 40)) console.log(`   ${line.slice(0, 420)}`);
    if (diffs.length > 40) console.log(`   … ещё ${diffs.length - 40}`);
  }
}
console.log("\n(разделы без расхождений не перечислены)");
