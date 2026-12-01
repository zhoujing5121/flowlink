/**
 * 渲染层过渡期的全局放行清单（openspec: refactor-module-decoupling-and-layout，第 4 阶段）。
 *
 * 渲染层正在从"经典脚本共享全局作用域"迁往 FlowLinkUI 命名空间模块。迁移期间有两类
 * 名字在单个文件里没有声明、运行时却确实存在，需要向 ESLint no-undef 显式放行：
 *
 * 1. classicRendererGlobals——仍在全局作用域的经典脚本之间互相引用的顶层名：
 *    bridge.js 引用 app.js 的顶层函数/变量。
 * 2. 模块文件顶部的 legacy-global 标记（紧贴 IIFE 之前的一行块注释，形如
 *    "legacy-global: 名字, 名字"）——已迁出的模块对仍在 app.js / bridge.js 里的函数的
 *    引用（设计 D6 的"可见迁移债务"）。
 *
 * 两份清单都必须与文件的实际未定义引用完全一致（scripts/lint-budget.mjs 校验）：
 * 多一个名字会掩盖真正的 no-undef（拼错的标识符、已不存在的全局名），少一个则 lint 失败。
 * 模块清单直接从标记生成，改标记即生效；经典脚本清单手工维护，函数迁出后要及时删除。
 *
 * 入口收口后 app.js / bridge.js 删除、legacy-global 归零，本文件随之删除，
 * 由 tests/architecture/renderer-structure.test.mjs 禁止再次出现。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

/** 仍是经典脚本（共享全局作用域）的渲染层文件，路径相对仓库根。 */
export const classicRendererFiles = [
  "renderer/app.js",
  "renderer/bridge.js",
];

/**
 * 经典脚本之间的跨文件全局名，按文件列出。
 * `reference` 不是跨文件名：bindReferenceFiles 的一段兜底分支引用了未声明的标识符
 * （该分支被前置的 `dialog.__referenceAttachmentState ||` 短路，实际不会求值）。
 * 这是既有问题，留待 Reference 面板拆分时处理，这里只为保持 lint 可通过而放行。
 */
export const classicRendererGlobals = {
  "renderer/app.js": ["reference"],
  "renderer/bridge.js": ["appendAIMessage", "hydrateProcessFlow", "rebuildItemTestFlow"],
};

/** 递归列出 renderer/ 下全部 .js 文件（assets/ 除外），路径相对仓库根、正斜杠分隔。 */
function listRendererScripts(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "assets") out.push(...listRendererScripts(full));
    } else if (entry.name.endsWith(".js")) out.push(path.relative(repoRoot, full).replaceAll("\\", "/"));
  }
  return out.sort();
}

/** 不含 classicRendererFiles 的渲染层脚本，即 FlowLinkUI 模块文件。 */
export function rendererModuleFiles() {
  return listRendererScripts(path.join(repoRoot, "renderer")).filter(
    (file) => !classicRendererFiles.includes(file),
  );
}

const LEGACY_MARKER = /\/\*\s*legacy-global:\s*([^*]*?)\*\//g;

/**
 * 模块文件 → 其顶部 legacy-global 标记里列出的名字（排序后的副本）。
 * 没有标记或标记为空的文件不出现在结果里。
 * @returns {Map<string, string[]>}
 */
export function moduleLegacyGlobals() {
  const byFile = new Map();
  for (const file of rendererModuleFiles()) {
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    const names = [];
    for (const match of text.matchAll(LEGACY_MARKER))
      for (const name of match[1].split(",")) {
        const trimmed = name.trim();
        if (trimmed) names.push(trimmed);
      }
    if (names.length) byFile.set(file, [...new Set(names)].sort());
  }
  return byFile;
}
