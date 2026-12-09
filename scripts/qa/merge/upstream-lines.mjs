// После ручного разрешения конфликтов слияния: какие строки, добавленные апстримом, не попали
// в результат — и не остались ли маркеры конфликта. Отсутствующие строки не обязательно ошибка:
// часть апстрим меняет намеренно отбрасывается в пользу решения форка; список нужен, чтобы
// каждое отброшенное место было осознанным.
//
//   node scripts/qa/merge/upstream-lines.mjs <база> <upstream> [файлы…]     # из корня репозитория
//
// <база> — merge-base (git merge-base HEAD <upstream>), <upstream> — вливаемая ревизия.
// Без списка файлов берутся все, изменённые апстримом между <база> и <upstream>.
// Код возврата 1 — только если в файле остались маркеры конфликта.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const [base, upstream, ...only] = process.argv.slice(2);
if (!base || !upstream) { console.error("нужно: node scripts/qa/merge/upstream-lines.mjs <база> <upstream> [файлы…]"); process.exit(2); }
const git = (...args) => execFileSync("git", ["-c", "core.quotepath=false", ...args], { encoding: "utf8", maxBuffer: 1024 * 1024 * 256 });
const files = only.length ? only : git("diff", "--name-only", "--diff-filter=AM", base, upstream, "--", "*.js", "*.mjs", "*.cjs", "*.jsx", "*.ts", "*.tsx", "*.json", "*.md", "*.sh").split("\n").filter(Boolean);

let markersLeft = 0;
for (const file of files) {
  if (!fs.existsSync(file)) { console.log(`${file}\n   в рабочем дереве нет (удалён или переименован)`); continue; }
  const resolved = fs.readFileSync(file, "utf8");
  const added = git("diff", base, upstream, "--", file).split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1))
    .filter((line) => line.trim().length > 14);
  // Отброшенные пустые стороны конфликта дают дубли строк — одинаковые не считаем дважды.
  const missing = [...new Set(added.filter((line) => !resolved.includes(line)))];
  const markers = (resolved.match(/^(<<<<<<<|=======|>>>>>>>)( |\n|$)/gm) || []).length;
  markersLeft += markers;
  console.log(`${file}\n   маркеров конфликта: ${markers}; строк добавлено апстримом: ${added.length}; отсутствует в результате: ${missing.length}`);
  for (const line of missing.slice(0, 8)) console.log(`      - ${line.trim().slice(0, 120)}`);
  if (missing.length > 8) console.log(`      … ещё ${missing.length - 8}`);
}
console.log(`\nфайлов: ${files.length}; маркеров конфликта осталось: ${markersLeft}`);
process.exit(markersLeft ? 1 : 0);
