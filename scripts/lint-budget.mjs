/**
 * JSDoc 覆盖率棘轮（设计 D12/D13）：运行 ESLint，统计生产代码上的 jsdoc 规则
 * 警告数，与 lint-budget.json 的预算比较。预算只允许随注释回填下调，超出即失败；
 * 全部回填完成后预算归零、jsdoc 规则转 error，本脚本随之移除。
 *
 * 渲染层拆分期间（第 4 阶段）另做一项校验：过渡期全局放行清单必须精确——
 * 经典脚本的跨文件全局名与模块文件的 legacy-global 标记，都要与文件实际的未定义引用
 * 一致（清单见 scripts/renderer-legacy-globals.mjs）。清单归零后这项校验自动为空，
 * 随脚本一起移除。
 *
 * 非 jsdoc 的问题（错误与非 jsdoc 规则的警告）一律导致退出码非零。
 * 退出码含义：0 = 通过；1 = 超预算或存在其他问题；2 = ESLint 运行本身失败。
 */
import { ESLint } from "eslint";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { classicRendererGlobals, moduleLegacyGlobals } from "./renderer-legacy-globals.mjs";

const root = path.resolve(import.meta.dirname, "..");
const budgetFile = path.join(root, "lint-budget.json");

const budget = JSON.parse(readFileSync(budgetFile, "utf8"));
if (typeof budget.jsdoc !== "number" || budget.jsdoc < 0) {
  console.error(`lint-budget.json 缺少非负的 "jsdoc" 数值字段`);
  process.exit(2);
}

const eslint = new ESLint({ cwd: root });
let results;
try {
  results = await eslint.lintFiles(["."]);
} catch (err) {
  console.error("ESLint 运行失败：", err.message);
  process.exit(2);
}

const jsdocWarnings = {};
const otherProblems = [];
let jsdocCount = 0;
let fileCount = 0;
for (const r of results) {
  if (!r.messages.length) continue;
  fileCount++;
  const rel = path.relative(root, r.filePath).replaceAll("\\", "/");
  for (const m of r.messages) {
    if (m.severity === 2) {
      otherProblems.push(`${rel}:${m.line}:${m.column}  error  ${m.message} (${m.ruleId ?? "fatal"})`);
    } else if (m.ruleId?.startsWith("jsdoc/")) {
      jsdocCount++;
      jsdocWarnings[m.ruleId] = (jsdocWarnings[m.ruleId] ?? 0) + 1;
    } else {
      otherProblems.push(`${rel}:${m.line}:${m.column}  warning  ${m.message} (${m.ruleId})`);
    }
  }
}

console.log(`ESLint 扫描完成：${results.length} 个文件，${fileCount} 个含问题`);

if (otherProblems.length) {
  console.log(`\n非 jsdoc 问题（${otherProblems.length}）：`);
  for (const line of otherProblems.slice(0, 50)) console.log("  " + line);
  if (otherProblems.length > 50) console.log(`  … 其余 ${otherProblems.length - 50} 条省略`);
}

console.log(`\njsdoc 违例：${jsdocCount}（预算 ${budget.jsdoc}）`);
for (const [rule, count] of Object.entries(jsdocWarnings).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${rule}: ${count}`);
}

// ---- 过渡期全局放行清单的精确性（渲染层拆分期间）----
// 把全部过渡期全局名关掉后再扫一遍渲染层：每个文件的 no-undef 名字集合必须与它被放行的
// 名字集合完全相同。多放行会掩盖真正的未定义引用，少放行则说明依赖了已不存在的全局名。
const legacyByModuleFile = moduleLegacyGlobals();
const classicEntries = Object.values(classicRendererGlobals).reduce((sum, names) => sum + names.length, 0);
const moduleEntries = [...legacyByModuleFile.values()].reduce((sum, names) => sum + names.length, 0);
const allTransitionalNames = new Set([
  ...Object.values(classicRendererGlobals).flat(),
  ...[...legacyByModuleFile.values()].flat(),
]);
const transitionalProblems = [];
if (allTransitionalNames.size) {
  const strictEslint = new ESLint({
    cwd: root,
    overrideConfig: [
      {
        files: ["renderer/**/*.js"],
        languageOptions: {
          globals: Object.fromEntries([...allTransitionalNames].map((name) => [name, "off"])),
        },
      },
    ],
  });
  const strictResults = await strictEslint.lintFiles(["renderer/**/*.js"]);
  for (const r of strictResults) {
    const rel = path.relative(root, r.filePath).replaceAll("\\", "/");
    const undefinedNames = new Set();
    for (const m of r.messages) {
      const match = m.ruleId === "no-undef" && /^'(.+)' is not defined/.exec(m.message);
      if (match) undefinedNames.add(match[1]);
    }
    const allowedNames = new Set(classicRendererGlobals[rel] ?? legacyByModuleFile.get(rel) ?? []);
    for (const name of allowedNames)
      if (!undefinedNames.has(name))
        transitionalProblems.push(`${rel}: 已放行的 "${name}" 在该文件中不再被引用，请从清单 / legacy-global 标记中删除`);
    for (const name of undefinedNames)
      if (!allowedNames.has(name))
        transitionalProblems.push(`${rel}: "${name}" 未定义且未被放行（模块文件在顶部 legacy-global 标记中声明，或改为 UI.require）`);
  }
}

if (transitionalProblems.length) {
  console.log(`\n过渡期全局放行清单不精确（${transitionalProblems.length}）：`);
  for (const line of transitionalProblems) console.log("  " + line);
} else if (allTransitionalNames.size) {
  console.log(`\n过渡期全局放行清单精确：经典脚本 ${classicEntries} 项，模块 legacy-global 标记 ${moduleEntries} 项`);
}

let failed = false;
if (jsdocCount > budget.jsdoc) {
  console.error(`\n✗ jsdoc 违例 ${jsdocCount} 超出预算 ${budget.jsdoc}。注释只能增加不能减少；若是有意新增的缺注释代码，请先补注释再下调预算。`);
  failed = true;
} else if (jsdocCount < budget.jsdoc) {
  console.warn(`\n⚠ jsdoc 违例 ${jsdocCount} 已低于预算 ${budget.jsdoc}，请把 lint-budget.json 的 "jsdoc" 下调到 ${jsdocCount}。`);
}

if (otherProblems.length) failed = true;
if (transitionalProblems.length) failed = true;
process.exit(failed ? 1 : 0);
