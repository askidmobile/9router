// Эталон md5 всех файлов каталога в заданном коммите — в формате строки md5sum ("md5  путь").
// Сверяется с контейнером, чтобы доказать, что прод собран из нужного коммита:
//
//   node scripts/qa/git-md5.mjs <коммит> [каталог=open-sse] > ref.md5        # из корня репозитория
//   ssh <хост> "docker exec <контейнер> sh -c 'cd /app && find open-sse -type f | LC_ALL=C sort | xargs md5sum'" > img.md5
//   diff <(LC_ALL=C sort -k2 ref.md5) <(LC_ALL=C sort -k2 img.md5) && echo совпадают
//
// Читает блобы через `git cat-file --batch` одним процессом.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";

const [rev, dir = "open-sse"] = process.argv.slice(2);
if (!rev) { console.error("нужен коммит: node scripts/qa/git-md5.mjs <коммит> [каталог]"); process.exit(2); }
const repo = process.cwd();
const tree = execFileSync("git", ["-c", "core.quotepath=false", "ls-tree", "-r", "-z", rev, "--", dir], { cwd: repo, encoding: "utf8" });
const blobs = tree.split("\0").filter(Boolean).map((line) => {
  const [meta, file] = line.split("\t");
  const [mode, type, sha] = meta.split(" ");
  return { mode, type, sha, file };
}).filter((entry) => entry.type === "blob");

const batch = spawnSync("git", ["cat-file", "--batch"], { cwd: repo, input: blobs.map((entry) => entry.sha).join("\n") + "\n", maxBuffer: 1024 * 1024 * 512 });
if (batch.status !== 0) { console.error(batch.stderr.toString()); process.exit(1); }

// Поток «cat-file --batch»: "<sha> blob <size>\n<байты>\n" — записи в порядке запроса.
const out = [];
let offset = 0;
for (const entry of blobs) {
  const newline = batch.stdout.indexOf(10, offset);
  const size = Number(batch.stdout.subarray(offset, newline).toString().split(" ")[2]);
  const body = batch.stdout.subarray(newline + 1, newline + 1 + size);
  out.push(`${crypto.createHash("md5").update(body).digest("hex")}  ${entry.file}`);
  offset = newline + 1 + size + 1;
}
out.sort();
process.stdout.write(out.join("\n") + "\n");
process.stderr.write(`файлов: ${out.length}\n`);
