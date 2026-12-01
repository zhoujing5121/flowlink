// ESLint 按设计 D12 接入：no-undef 守渲染层拆分，jsdoc 规则守注释规范。
// 注：项目 typescript 为 7.x 原生编译器（无 JS API），typescript-eslint 不可用，
// TS 文件改用 @babel/eslint-parser 做纯语法解析（D12 不要求 type-aware 规则）。
import globals from "globals";
import jsdocPlugin from "eslint-plugin-jsdoc";
import babelParser from "@babel/eslint-parser";
import { classicRendererGlobals, moduleLegacyGlobals } from "./scripts/renderer-legacy-globals.mjs";

// JSDoc 存在性：覆盖 D11 列出的构造——具名函数、类方法、对象方法、
// 赋给具名常量的函数表达式/箭头函数。行内匿名回调不要求。
const jsdocExistence = {
  "jsdoc/require-jsdoc": [
    "warn",
    {
      contexts: [
        "FunctionDeclaration",
        "MethodDefinition",
        "Property[method=true]",
        "PropertyDefinition > ArrowFunctionExpression",
        "VariableDeclaration[kind='const'] > VariableDeclarator > ArrowFunctionExpression",
        "VariableDeclaration[kind='const'] > VariableDeclarator > FunctionExpression",
      ],
    },
  ],
};

// 渲染层 JS 额外强制类型标签（D12）。
const jsdocWithTypes = {
  ...jsdocExistence,
  "jsdoc/require-param": "warn",
  "jsdoc/require-param-type": "warn",
  "jsdoc/require-returns": "warn",
  "jsdoc/require-returns-type": "warn",
};

// 过渡期放行（渲染层拆分期间）：清单与生成规则见 scripts/renderer-legacy-globals.mjs。
// 经典脚本只放行各自清单里的跨文件全局名，模块文件只放行各自顶部 legacy-global 标记里的
// 名字——不再对全部渲染层文件统一放行，新模块里引用了不存在的全局名会在 lint 期暴露。
// scripts/lint-budget.mjs 校验两份清单与文件的实际未定义引用完全一致。
const legacyByModuleFile = moduleLegacyGlobals();
const writableGlobals = (names) => Object.fromEntries(names.map((name) => [name, "writable"]));
const transitionalGlobalConfigs = [
  ...Object.entries(classicRendererGlobals).map(([file, names]) => ({
    files: [file],
    languageOptions: { globals: writableGlobals(names) },
  })),
  ...[...legacyByModuleFile].map(([file, names]) => ({
    files: [file],
    languageOptions: { globals: writableGlobals(names) },
  })),
];

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "release/**",
      "ui_prototype/**",
      "docs/**",
      "openspec/**",
      "scratch-css-snapshot/**",
      "renderer/assets/**",
    ],
  },
  {
    files: ["tests/**/*.{js,mjs,cjs}", "scripts/**/*.mjs", "build.mjs", "package.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "no-undef": "error",
    },
  },
  {
    files: ["engine/**/*.ts", "electron/**/*.ts"],
    languageOptions: {
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: { parserOpts: { plugins: ["typescript"] } },
        sourceType: "module",
        ecmaVersion: "latest",
      },
    },
    plugins: { jsdoc: jsdocPlugin },
    rules: { ...jsdocExistence },
  },
  {
    files: ["renderer/**/*.js"],
    ignores: ["renderer/assets/**"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
        FlowLinkUI: "writable",
      },
    },
    plugins: { jsdoc: jsdocPlugin },
    rules: {
      "no-undef": "error",
      ...jsdocWithTypes,
    },
  },
  {
    files: ["engine/recorder/capture/capture.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...globals.browser },
    },
    plugins: { jsdoc: jsdocPlugin },
    rules: {
      "no-undef": "error",
      ...jsdocExistence,
    },
  },
  ...transitionalGlobalConfigs,
];
