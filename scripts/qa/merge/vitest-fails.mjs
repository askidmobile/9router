// Список упавших тестов из JSON-отчёта vitest — по файлам, с первой строкой ошибки.
// Список FAIL сравнивать с базой, снятой на коммите ДО правок: регресс — всё, что сверх неё.
//
//   cd tests && ./node_modules/.bin/vitest run --reporter=default --reporter=json --outputFile.json=/tmp/vitest.json
//   node scripts/qa/merge/vitest-fails.mjs /tmp/vitest.json [базовый-список.txt]
//
// Со вторым аргументом — файл, где по строке перечислены известные падения «файл :: тест»
// (вывод этого же скрипта на базовом коммите с флагом LIST_ONLY=1); печатает, что упало сверх базы.
import fs from "node:fs";

const [file, baselineFile] = process.argv.slice(2);
if (!file) { console.error("нужен путь к JSON-отчёту vitest"); process.exit(2); }
const report = JSON.parse(fs.readFileSync(file, "utf8"));

const files = [];
for (const result of report.testResults || []) {
  const failed = (result.assertionResults || []).filter((test) => test.status === "failed");
  // Файл, упавший целиком (ошибка импорта или хука), тестов в отчёте не имеет.
  if (result.status === "failed" && failed.length === 0) {
    files.push({ name: result.name, tests: [], suiteError: (result.message || "").split("\n").slice(0, 6).join("\n") });
    continue;
  }
  if (failed.length > 0) files.push({ name: result.name, tests: failed, suiteError: "" });
}
files.sort((a, b) => a.name.localeCompare(b.name));

const names = [];
for (const item of files) {
  const rel = item.name.replace(/^.*\/tests\//, "");
  for (const test of item.tests) names.push(`${rel} :: ${test.fullName}`);
}

if (process.env.LIST_ONLY === "1") {
  process.stdout.write(names.join("\n") + "\n");
  process.exit(0);
}

let total = 0;
for (const item of files) {
  const rel = item.name.replace(/^.*\/tests\//, "");
  total += item.tests.length;
  console.log(`\n## ${rel} — упавших тестов: ${item.tests.length}`);
  if (item.suiteError) console.log(item.suiteError.split("\n").map((line) => `   [suite] ${line.slice(0, 300)}`).join("\n"));
  for (const test of item.tests) {
    const message = (test.failureMessages || []).join("\n").split("\n").filter(Boolean);
    const head = message.find((line) => /Error|expected|Snapshot/.test(line)) || message[0] || "";
    console.log(`   - [${test.fullName.slice(0, 150)}]\n       ${head.slice(0, 300)}`);
  }
}
console.log(`\nИтого файлов с падениями: ${files.length}, упавших тестов: ${total}`);
console.log(`Сводка отчёта: файлов ${(report.testResults || []).length}, тестов ${report.numTotalTests}, прошло ${report.numPassedTests}, упало ${report.numFailedTests}`);

if (baselineFile) {
  const baseline = new Set(fs.readFileSync(baselineFile, "utf8").split("\n").map((line) => line.trim()).filter(Boolean));
  const extra = names.filter((name) => !baseline.has(name));
  const gone = [...baseline].filter((name) => !names.includes(name));
  console.log(`\nСверх базы (${baseline.size}): ${extra.length}`);
  for (const name of extra) console.log(`   + ${name}`);
  console.log(`Больше не падает: ${gone.length}`);
  for (const name of gone) console.log(`   - ${name}`);
  if (extra.length) process.exitCode = 1;
}
