// Связь импорт/экспорт после мерджа: для каждого относительного и алиасного импорта проверяем,
// что модуль существует и экспортирует все импортируемые имена. Склейка конфликтов легко теряет
// строку экспорта или переименовывает импорт — на node --check это не видно.
//
//   node scripts/qa/merge/import-export-audit.mjs        # из корня репозитория, нужны node_modules
//
// Проверяются open-sse/ и src/; пакеты, JSON и CommonJS-файлы пропускаются. «Модуль не найден» —
// справочно: в апстриме есть давние импорты "../config/index.js", которых нет в репозитории
// (сравнить с master до мерджа). Код возврата 1 — если какое-то имя не экспортируется или файл
// не разобрался. Нужен @babel/parser из зависимостей репозитория.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const root = process.cwd();
let parser;
try {
  parser = createRequire(path.join(root, "package.json"))("@babel/parser");
} catch {
  console.error("@babel/parser не найден в зависимостях репозитория — выполните npm install");
  process.exit(2);
}

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(full, out); }
    else if (/\.(js|jsx|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
};
const files = ["open-sse", "src"].flatMap((dir) => (fs.existsSync(path.join(root, dir)) ? walk(path.join(root, dir)) : []));

const info = new Map();
const parse = (file) => {
  if (info.has(file)) return info.get(file);
  const src = fs.readFileSync(file, "utf8");
  // CommonJS-файл (module.exports / require без ESM-синтаксиса) не разбираем на экспорты.
  const rec = { exports: new Set(), stars: [], cjs: /\bmodule\.exports\b|\brequire\(/.test(src) && !/^\s*import[\s{(]|^\s*export\s/m.test(src) };
  info.set(file, rec);
  try {
    const ast = parser.parse(src, { sourceType: "module", plugins: ["jsx"], errorRecovery: true });
    for (const node of ast.program.body) {
      if (node.type === "ExportDefaultDeclaration") rec.exports.add("default");
      else if (node.type === "ExportNamedDeclaration") {
        if (node.source) { for (const spec of node.specifiers) rec.exports.add(spec.exported?.name ?? spec.exported?.value); continue; }
        if (node.declaration) {
          if (node.declaration.type === "VariableDeclaration") {
            for (const decl of node.declaration.declarations) {
              if (decl.id.type === "Identifier") rec.exports.add(decl.id.name);
              else if (decl.id.type === "ObjectPattern") for (const prop of decl.id.properties) if (prop.value) rec.exports.add(prop.value.name || prop.value.left?.name);
            }
          } else if (node.declaration.id) rec.exports.add(node.declaration.id.name);
          for (const spec of node.specifiers || []) if (spec.exported) rec.exports.add(spec.exported.name || spec.exported.value);
        } else for (const spec of node.specifiers) rec.exports.add(spec.exported.name || spec.exported.value);
      } else if (node.type === "ExportAllDeclaration") {
        if (node.exported) rec.exports.add(node.exported.name); else rec.stars.push(node.source.value);
      }
    }
  } catch { /* файл с синтаксической ошибкой не даст и экспортов — это видно в списке */ }
  return rec;
};
const EXTENSIONS = ["", ".js", ".jsx", ".mjs", ".cjs", "/index.js", "/index.jsx"];
const resolve = (from, spec) => {
  let base = null;
  if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else if (spec.startsWith("@/")) base = path.join(root, "src", spec.slice(2));
  else if (spec.startsWith("open-sse/")) base = path.join(root, spec);
  else if (spec.startsWith("@open-sse/")) base = path.join(root, "open-sse", spec.slice(10));
  else return null; // пакет
  for (const ext of EXTENSIONS) { const candidate = base + ext; if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate; }
  return false;
};
const allExports = (file, seen = new Set()) => {
  const names = new Set(parse(file).exports);
  for (const star of parse(file).stars) {
    const target = resolve(file, star);
    if (target && !seen.has(target)) { seen.add(target); for (const name of allExports(target, seen)) names.add(name); }
  }
  return names;
};

let checks = 0;
const missingFiles = [], missingNames = [], unparsed = [];
for (const file of files) {
  let ast;
  try { ast = parser.parse(fs.readFileSync(file, "utf8"), { sourceType: "module", plugins: ["jsx"] }); }
  catch (err) { unparsed.push(`${path.relative(root, file)}: ${String(err.message).slice(0, 80)}`); continue; }
  for (const node of ast.program.body) {
    const names = [];
    if (node.type === "ImportDeclaration") {
      if (node.importKind === "type") continue;
      for (const spec of node.specifiers) {
        if (spec.type === "ImportDefaultSpecifier") names.push("default");
        else if (spec.type === "ImportSpecifier" && spec.importKind !== "type") names.push(spec.imported.name || spec.imported.value);
      }
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      for (const spec of node.specifiers) { const name = spec.local?.name ?? spec.local?.value; if (name) names.push(name); }
    } else if (node.type === "ExportAllDeclaration") names.push(node.exported ? (node.exported.name || node.exported.value) : "*");
    else continue;
    // JSON-модуль (обычно package.json) импортируется по default без разбора на экспорты.
    if (/\.json$/.test(node.source.value)) continue;
    const target = resolve(file, node.source.value);
    if (target === null) continue;
    checks++;
    if (target === false) { missingFiles.push(`${path.relative(root, file)} → ${node.source.value}`); continue; }
    if (parse(target).cjs) continue;
    const exported = allExports(target);
    for (const name of names) if (name !== "*" && !exported.has(name)) missingNames.push(`${path.relative(root, file)} → ${node.source.value}: ${name}`);
  }
}
console.log(`модулей: ${files.length}; проверено импортов: ${checks}; не разобрано: ${unparsed.length}`);
console.log(`модуль не найден: ${missingFiles.length}`);
for (const line of missingFiles.slice(0, 20)) console.log(`   ${line}`);
console.log(`имя не экспортируется: ${missingNames.length}`);
for (const line of missingNames.slice(0, 30)) console.log(`   ${line}`);
for (const line of unparsed.slice(0, 8)) console.log(`   не разобран: ${line}`);
process.exitCode = missingNames.length || unparsed.length ? 1 : 0;
