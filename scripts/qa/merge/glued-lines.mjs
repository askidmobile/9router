// Скан «склеенных» строк после ручного разрешения конфликтов слияния: замена блока может съесть
// перевод строки, и две инструкции остаются в одной строке. node --check и ESLint такое пропускают,
// а читается код неверно; заодно видно ссылку на переменную, которую переименовала вторая сторона.
//
//   node scripts/qa/merge/glued-lines.mjs <коммит>        # из корня репозитория; сканирует файлы,
//                                                        # изменённые относительно <коммит>
//
// Ложные срабатывания — штатные однострочники («if (x) { const y = 1; return y; }»): их немного,
// они узнаются глазами. Код возврата всегда 0.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const [ref = "HEAD"] = process.argv.slice(2);
const repo = process.cwd();
const files = execFileSync("git", ["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=AM", ref], { cwd: repo, encoding: "utf8" })
  .split("\n").filter((file) => /\.(m?js|jsx|ts|tsx)$/.test(file));

// «;» и два пробела перед началом выражения — так не форматируют; «}» и два пробела — закрылась
// скобка и в той же строке началась новая инструкция.
const AFTER_SEMICOLON = /;[ \t]{2,}(?=[A-Za-z_$!([])/;
const AFTER_BRACE = /\}[ \t]{2,}(?=[A-Za-z_$!([])/;
const KEYWORD_AFTER = /;[ \t]+(if|for|while|switch|return|throw|const|let|var|await|try|console)\b/;

let hits = 0;
for (const file of files) {
  const full = path.join(repo, file);
  if (!fs.existsSync(full)) continue;
  fs.readFileSync(full, "utf8").split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
    for (const [name, pattern] of [["после ;", AFTER_SEMICOLON], ["после }", AFTER_BRACE], ["ключевое слово после ;", KEYWORD_AFTER]]) {
      if (pattern.test(line)) {
        hits += 1;
        console.log(`${file}:${index + 1}  [${name}]  ${trimmed.slice(0, 190)}`);
        break;
      }
    }
  });
}
console.log(`\nфайлов просканировано: ${files.length}, подозрительных строк: ${hits}`);
