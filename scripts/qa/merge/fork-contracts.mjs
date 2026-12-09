// Защищённые контракты форка на месте после мерджа апстрима (список — в AGENTS.md, раздел
// «Что мердж апстрима не должен стирать»). Для каждого символа ищется определение по всему коду
// (перенос файла не ломает проверку); отдельно показывается, какие файлы контрактов апстрим
// трогал в этом релизе — их разрешения конфликтов читают глазами.
//
//   node scripts/qa/merge/fork-contracts.mjs [<база> <upstream>]      # из корня репозитория
//
// С парой ревизий печатает, какие защищённые файлы апстрим менял между <база> и <upstream>.
// Код возврата 1 — если какой-то символ не найден или нарушен порядок цены.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const [base, upstream] = process.argv.slice(2);
const repo = process.cwd();

// Файлы, в которых живут контракты форка.
const PROTECTED_FILES = [
  "src/lib/db/repos/pricingRepo.js",
  "open-sse/utils/comboCost.js",
  "open-sse/utils/responseMetadata.js",
  "open-sse/config/responseMetadata.js",
  "open-sse/providers/capabilities.js",
  "open-sse/executors/base.js",
  "src/sse/handlers/chat.js",
  "src/shared/utils/selectableModels.js",
  "open-sse/handlers/sttCore.js",
  "open-sse/handlers/ttsCore.js",
];
// Символы, без которых контракт потерян: [имя, что означает].
const SYMBOLS = [
  ["createPriceResolver", "цена: сохранённая → статические таблицы → models.dev"],
  ["COMMANDCODE_OUTPUT_CAP", "потолок вывода Command Code"],
  ["capCommandCodeOutput", "обёртка возможностей Command Code"],
  ["getCapabilitiesForModel", "обёртка возможностей моделей"],
  ["resolveProviderAlias", "алиас провайдера в возможностях"],
  ["setCustomCapsSource", "источник объявленных возможностей кастомных моделей"],
  ["withSavedCatalogNames", "сохранённые имена моделей в селекторе"],
  ["buildStandardProviderModels", "построитель списка селектора"],
  ["isQuotaEntryDepleted", "критерий исчерпания квоты"],
  ["getQuotaAvailability", "доступность квоты"],
  ["withResponseMetadata", "метаданные ответа (provider, model, стоимость)"],
  ["resolveCatalogProfileArn", "профиль каталога Kiro"],
  ["beforeUpstreamRetry", "хук повторов перед запросом к апстриму"],
  ["MAX_RATE_LIMIT_COOLDOWN_MS", "потолок остывания после rate limit"],
];

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(m?js|jsx|ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
};
const sources = ["open-sse", "src"].flatMap((dir) => (fs.existsSync(path.join(repo, dir)) ? walk(path.join(repo, dir)) : []))
  .map((file) => ({ rel: path.relative(repo, file), src: fs.readFileSync(file, "utf8") }));

let broken = 0;
console.log("== Символы контрактов форка:");
// Определение — function/const/let/class либо метод класса или объектного литерала.
const definitionOf = (symbol) => new RegExp(`\\b(?:function|const|let|class)\\s+${symbol}\\b|^\\s*(?:export\\s+)?(?:async\\s+)?${symbol}\\s*\\([^)]*\\)\\s*\\{`, "m");
for (const [symbol, meaning] of SYMBOLS) {
  const sites = sources.filter((file) => definitionOf(symbol).test(file.src)).map((file) => file.rel);
  if (!sites.length) broken += 1;
  console.log(`  ${sites.length ? "на месте  " : "ОТСУТСТВУЕТ"} ${symbol} — ${meaning}${sites.length ? ` (${sites.slice(0, 2).join(", ")}${sites.length > 2 ? ", …" : ""})` : ""}`);
}

console.log("\n== Порядок цены в responseMetadata.js:");
const metadata = sources.find((file) => file.rel === "open-sse/utils/responseMetadata.js");
if (!metadata) { broken += 1; console.log("  файла нет"); }
else {
  const ownFirst = /rate\.source !== "models\.dev"/.test(metadata.src);
  const fallback = /source === "models\.dev"/.test(metadata.src);
  if (!ownFirst || !fallback) broken += 1;
  console.log(`  своя или статическая цена раньше models.dev: ${ownFirst}; models.dev как резервная: ${fallback}`);
}

console.log("\n== Реестр providers/registry/index.js:");
const registry = sources.find((file) => file.rel === "open-sse/providers/registry/index.js");
if (!registry) { broken += 1; console.log("  файла нет"); }
else {
  const imports = registry.src.match(/^import p\d+ from ["']\.[^"']+["'];/gm) || [];
  const entries = registry.src.match(/^\s+p\d+,\s*$/gm) || [];
  if (imports.length !== entries.length) broken += 1;
  console.log(`  импортов ${imports.length}, записей в списке ${entries.length}${imports.length === entries.length ? "" : " — РАСХОДЯТСЯ"}`);
}

if (base && upstream) {
  console.log(`\n== Защищённые файлы, которые апстрим менял между ${base} и ${upstream}:`);
  const changed = new Set(execFileSync("git", ["-c", "core.quotepath=false", "diff", "--name-only", base, upstream], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean));
  for (const file of PROTECTED_FILES) console.log(`  ${changed.has(file) ? "ИЗМЕНЁН " : "не тронут"}  ${file}`);
}
console.log(broken ? `\nПРОБЛЕМ: ${broken}` : "\nвсе контракты на месте");
process.exit(broken ? 1 : 0);
