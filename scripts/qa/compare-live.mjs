// Сравнение двух прогонов live.mjs: копия на новом образе против копии на образе прода.
// Вердикт (ok и статус) по одной и той же цели обязан совпасть; «кто ответил» из участников
// комбо, число токенов и стоимость — могут различаться.
//
//   node scripts/qa/compare-live.mjs <live-новая.json> <live-базовая.json>
import fs from "node:fs";

const [newFile, baseFile] = process.argv.slice(2);
if (!newFile || !baseFile) { console.error("нужно два файла: <live-новая.json> <live-базовая.json>"); process.exit(2); }
const n = JSON.parse(fs.readFileSync(newFile, "utf8"));
const b = JSON.parse(fs.readFileSync(baseFile, "utf8"));
for (const [name, run] of [["новая", n], ["базовая", b]]) {
  if (run.fatal) { console.error(`прогон «${name}» оборвался: ${run.fatal}`); process.exit(1); }
}
const byKey = (rows, key) => new Map((rows || []).map((r) => [r[key], r]));
const result = (row) => row?.result || row || {};

const costInfo = (r) => {
  const usage = r.usage ?? r.lastUsage ?? null;
  if (!usage) return "usage: нет";
  return `usage ${usage.prompt_tokens ?? usage.input_tokens ?? "?"}/${usage.completion_tokens ?? usage.output_tokens ?? "?"}`
    + (usage.cost !== undefined ? `, cost ${usage.cost}` : ", cost —")
    + (usage.cost_details?.source ? ` (${usage.cost_details.source})` : "");
};
const verdict = (r) => (r.ok ? "OK" : `FAIL ${r.status}${r.error ? `: ${String(r.error).slice(0, 110)}` : ""}`);

console.log("== 1. Связность подключений (test-batch all)");
console.log(`   новая: ${JSON.stringify(n.connectivity?.summary)} | базовая: ${JSON.stringify(b.connectivity?.summary)}`);
{
  const base = byKey(b.connectivity?.rows, "connectionId");
  let sameRows = 0;
  const diffs = [];
  for (const row of n.connectivity?.rows || []) {
    const other = base.get(row.connectionId);
    if (other && other.valid === row.valid && other.statusCode === row.statusCode) sameRows += 1;
    else diffs.push(`   ${row.provider}: valid ${other?.valid} → ${row.valid}, код ${other?.statusCode} → ${row.statusCode} | база: ${String(other?.error).slice(0, 90)} | новая: ${String(row.error).slice(0, 90)}`);
  }
  console.log(`   одинаково: ${sameRows} из ${(n.connectivity?.rows || []).length}`);
  for (const line of diffs) console.log(line);
  const failing = (n.connectivity?.rows || []).filter((r) => !r.valid);
  const unsupported = failing.filter((r) => /not supported/i.test(r.error || "")).length;
  console.log(`   не прошли в новой копии (${failing.length}), из них «Test not supported» (нет пробы): ${unsupported}`);
}

const compareRows = (title, rowsN, rowsB, key) => {
  const base = byKey(rowsB, key);
  console.log(`\n== ${title}`);
  let okN = 0, sameN = 0;
  for (const row of rowsN || []) {
    const r = result(row);
    if (r.ok) okN += 1;
    const otherRow = base.get(row[key]);
    const other = result(otherRow);
    const equal = otherRow && other.ok === r.ok && other.status === r.status;
    if (equal) sameN += 1;
    console.log(`   ${equal ? "=" : "≠"} ${row[key]}: новая ${verdict(r)} (${r.ms} мс; ${costInfo(r)}; P/M ${r.provider ?? "-"}/${r.model ?? "-"}; cost-hdr ${r.cost ?? "-"})`);
    if (!equal) console.log(`        база: ${verdict(other)} (${other.ms} мс; ${costInfo(other)})`);
  }
  console.log(`   успешно в новой копии: ${okN} из ${(rowsN || []).length}; совпало с базовой: ${sameN}`);
};

compareRows("2. Пробы типизированных моделей (/api/models/test)", n.modelTests, b.modelTests, "model");
compareRows("3. /v1/chat/completions JSON — по модели на провайдера", n.chatJson, b.chatJson, "request");
compareRows("4. /v1/chat/completions стрим", n.chatStream, b.chatStream, "request");

console.log("\n== 5. Форматы Anthropic и Responses (новая копия; под ней базовая)");
for (const [label, block, baseBlock, usageOf] of [
  ["/v1/messages JSON", n.anthropic?.json, b.anthropic?.json, (r) => r.usage],
  ["/v1/messages стрим", n.anthropic?.stream, b.anthropic?.stream, (r) => r.lastMessageDeltaUsage],
  ["/v1/responses JSON", n.responses?.json, b.responses?.json, (r) => r.usage],
  ["/v1/responses стрим", n.responses?.stream, b.responses?.stream, (r) => r.completedUsage],
]) {
  const model = label.includes("messages") ? n.anthropic?.request : n.responses?.request;
  const describe = (r) => `${r?.ok ? "OK" : `FAIL ${r?.status}`} ${JSON.stringify(usageOf(r || {}))?.slice(0, 260)}`;
  console.log(`   ${label} [${model ?? "?"}]: новая ${describe(block)}\n        база  ${describe(baseBlock)}`);
}

compareRows("6. Комбо", n.combos, b.combos, "name");
