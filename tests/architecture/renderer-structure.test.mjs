import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// renderer-structure：4.12 入口收口后的渲染层结构契约（design D13 补充、D3 边界表）。
// 校验 index.html 脚本清单是唯一的加载顺序声明：每个模块恰好出现一次；@requires
// 与实际的加载期依赖一致且顺序正确；window.flowlink 与 vendor 全局的边界；无
// legacy-global 残留、无 app.js / bridge.js。

const root = process.cwd();
const rendererDir = join(root, "renderer");
const indexHtml = readFileSync(join(rendererDir, "index.html"), "utf8");

/** 递归列出 renderer/ 下全部 .js（排除 assets/），相对 renderer/、正斜杠。 */
function listModules(dir = rendererDir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "assets") out.push(...listModules(full));
    } else if (entry.name.endsWith(".js")) {
      out.push(full.slice(rendererDir.length + 1).replaceAll("\\", "/"));
    }
  }
  return out.sort();
}

/** 路径 → 模块名：去掉 .js、各段转 camelCase（D5：shared-ui → sharedUi）。 */
function moduleName(path) {
  const segments = path.replace(/\.js$/, "").split("/").map((segment) =>
    segment.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()),
  );
  return segments.join(".");
}

/** 从 index.html 抽取渲染层脚本清单（跳过 ../dist vendor 与无 src 条目）。 */
const scriptList = [...indexHtml.matchAll(/<script src="([^"]+)"><\/script>/g)]
  .map((match) => match[1])
  .filter((src) => !src.startsWith("../"));

/** 剥离注释后的模块源码（避免文档示例混入静态解析）。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/(?<!:)\/\/.*$/gm, "");
}

/** 解析模块的加载期依赖：UI.require(父表达式, "名字") → 点分模块名。 */
function parseActualRequires(text, selfName) {
  const stripped = stripComments(text);
  const targets = [];
  for (const match of stripped.matchAll(/UI\.require\(([^,]+),\s*["']([^"']+)["']/g)) {
    const parent = match[1].trim();
    const segments = parent === "UI" ? [] : parent.replace(/^UI\./, "").split(".");
    segments.push(match[2]);
    targets.push(segments.join("."));
  }
  return targets;
}

/** 解析文件头 @requires 标签里的声明依赖名。 */
function parseDeclaredRequires(text) {
  const match = text.match(/@requires ([^\n*]+)/);
  if (!match) return [];
  return match[1].split(",").map((name) => name.trim()).filter(Boolean);
}

const loadOrder = scriptList.map(moduleName);
const allModules = listModules();

test("index.html 脚本清单覆盖全部模块且恰好一次", () => {
  for (const src of scriptList) {
    assert.ok(
      existsSync(join(rendererDir, src)),
      `脚本清单里的文件不存在：${src}`,
    );
  }
  const counts = {};
  for (const src of scriptList) counts[src] = (counts[src] || 0) + 1;
  const duplicates = Object.entries(counts).filter(([, n]) => n > 1);
  assert.deepEqual(duplicates, [], `脚本清单有重复条目：${JSON.stringify(duplicates)}`);
  const missing = allModules.filter((file) => !scriptList.includes(file));
  assert.deepEqual(missing, [], `模块文件未进脚本清单：${JSON.stringify(missing)}`);
  assert.deepEqual(
    scriptList.filter((src) => !allModules.includes(src)),
    [],
    "脚本清单包含 renderer/ 下不存在的模块",
  );
});

test("renderer/ 下无 app.js、bridge.js 与 legacy-global 残留", () => {
  assert.ok(!existsSync(join(rendererDir, "app.js")), "app.js 已由 boot.js 接替，不得残留");
  assert.ok(!existsSync(join(rendererDir, "bridge.js")), "bridge.js 已由 boot.js 接替，不得残留");
  for (const file of allModules) {
    const text = readFileSync(join(rendererDir, file), "utf8");
    assert.ok(!/legacy-global:/.test(text), `${file} 仍带 legacy-global 标记`);
  }
});

test("window.flowlink 只出现在 renderer/host/", () => {
  for (const file of allModules) {
    if (file.startsWith("host/")) continue;
    const text = stripComments(readFileSync(join(rendererDir, file), "utf8"));
    assert.ok(
      !/window\.flowlink/.test(text),
      `${file} 直接触碰 window.flowlink（只允许 renderer/host/）`,
    );
  }
});

test("vendor 全局边界：__flowlinkX6 / __flowlinkDagre / __flowlinkRrweb", () => {
  const allowed = {
    __flowlinkX6: (file) => /^panels\/process\/canvas\/engines\//.test(file),
    __flowlinkDagre: (file) =>
      file === "panels/process/graph/layout.js" ||
      /^panels\/process\/canvas\/engines\//.test(file),
    __flowlinkRrweb: (file) => /^panels\/record\//.test(file),
  };
  for (const file of allModules) {
    const text = readFileSync(join(rendererDir, file), "utf8");
    for (const [name, isAllowed] of Object.entries(allowed)) {
      const present = new RegExp("window\\." + name).test(text);
      if (present) {
        assert.ok(
          isAllowed(file),
          `${file} 触碰 ${name}（边界见表 design D3）`,
        );
      }
    }
  }
});

test("每个模块的 @requires 与实际加载期依赖一致且顺序正确", () => {
  for (const file of scriptList) {
    const text = readFileSync(join(rendererDir, file), "utf8");
    const stripped = stripComments(text);
    const declared = parseDeclaredRequires(text);
    const actual = parseActualRequires(text, file);
    const self = moduleName(file);
    // 加载顺序位置：聚合名（如 panels.process.graph）取目录内最早成员的位置。
    const positionOf = (name) => {
      const exact = loadOrder.indexOf(name);
      if (exact >= 0) return exact;
      const prefix = name + ".";
      const members = loadOrder
        .map((m, index) => (m.startsWith(prefix) ? index : -1))
        .filter((index) => index >= 0);
      return members.length ? Math.min(...members) : -1;
    };
    const selfPosition = loadOrder.indexOf(self);
    // 持根约定（D5 补充）：模块对某命名空间持有根（`= UI.x = UI.x || {}` /
    // `UI.x || (UI.x = {})` / `const r = UI.x;`）时，该命名空间下后加载的依赖
    // 属调用期解析，顺序检查豁免（@requires 仍须声明依赖，见下方一致性与
    // satisfiesActual 的前缀匹配）。
    const heldNamespaces = new Set();
    for (const m of stripped.matchAll(/UI\.([A-Za-z]+)\s*=\s*UI\.\1\s*(?:\|\|\s*\{\})?/g))
      heldNamespaces.add(m[1]);
    for (const m of stripped.matchAll(/UI\.([A-Za-z]+) \|\| \(UI\.\1 = \{\}\)/g))
      heldNamespaces.add(m[1]);
    for (const m of stripped.matchAll(/const \w+ = UI\.([A-Za-z]+);/g))
      heldNamespaces.add(m[1]);
    // 命名空间对象形式的依赖（UI.require(UI.host, …) / UI.require(UI.panels.process, "graph")）
    // 由任一成员满足：实际目标 a 被声明 d 覆盖 = 相等或 d 是 a 的子路径，反之亦然（D13）。
    const satisfiedDeclared = (a) =>
      declared.some((d) => d === a || d.startsWith(a + "."));
    const satisfiedActual = (d) =>
      actual.some((a) => a === d || d.startsWith(a + "."));
    for (const name of actual) {
      if (name === self) continue;
      if (
        heldNamespaces.has(name.split(".")[0]) &&
        positionOf(name) === -1
      )
        continue; // 持根调用期解析：后加载的依赖豁免顺序检查（D5 补充）
      assert.ok(
        satisfiedDeclared(name),
        `${file}: 实际加载期依赖 ${name} 未在 @requires 声明`,
      );
      const pos = positionOf(name);
      assert.ok(
        pos >= 0 && pos < selfPosition,
        `${file}: 依赖 ${name} 必须排在它之前（位置 ${pos} vs ${selfPosition}）`,
      );
    }
    for (const name of declared) {
      // 成员声明（D13）与持根调用期解析的依赖（D5 补充）豁免一致性与顺序检查：
      // 持根命名空间下的 @requires 记录的是调用期依赖，不在加载期解析。
      if (name === "core.namespace") continue;
      if (heldNamespaces.has(name.split(".")[0])) continue;
      assert.ok(
        satisfiedActual(name),
        `${file}: @requires 声明了 ${name}，但文件中没有对应的加载期依赖`,
      );
      const pos = positionOf(name);
      assert.ok(
        pos >= 0 && pos < selfPosition,
        `${file}: @requires ${name} 必须排在本模块之前`,
      );
    }
  }
});
