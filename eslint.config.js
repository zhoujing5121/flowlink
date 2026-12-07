// ESLint 按设计 D12 接入：no-undef 守渲染层拆分，jsdoc 规则守注释规范。
// 注：项目 typescript 为 7.x 原生编译器（无 JS API），typescript-eslint 不可用，
// TS 文件改用 @babel/eslint-parser 做纯语法解析（D12 不要求 type-aware 规则）。
import globals from "globals";
import jsdocPlugin from "eslint-plugin-jsdoc";
import babelParser from "@babel/eslint-parser";

// JSDoc 存在性：覆盖 D11 列出的构造——具名函数、类方法、对象方法、
// 赋给具名常量的函数表达式/箭头函数。行内匿名回调不要求。
const jsdocExistence = {
  "jsdoc/require-jsdoc": [
    "error",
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
  "jsdoc/require-param": "error",
  "jsdoc/require-param-type": "error",
  "jsdoc/require-returns": "error",
  "jsdoc/require-returns-type": "error",
};


export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "release/**",
      "docs/design/ui-prototype/**",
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
];
