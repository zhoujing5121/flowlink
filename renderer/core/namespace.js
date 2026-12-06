/**
 * FlowLinkUI 命名空间与加载期依赖校验。
 *
 * 职责边界：只建立 window.FlowLinkUI（各模块内的形参 UI）并提供 UI.require；
 * 不持有业务状态，也不定义任何业务函数。模块在加载期用 UI.require 解析并校验
 * 依赖，任何一项缺失立即抛错——"脚本漏加载"或"顺序错"在应用启动时就暴露，
 * 而不是等到某个功能被点到。命名刻意不叫 window.FlowLink：它与 preload 的
 * window.flowlink 只差大小写，容易写错。
 *
 * 模块形态约定：
 * - renderer/ 下每个模块是一个经典脚本：文件头 JSDoc → 顶层 "use strict" → IIFE
 *   `(function (UI) { … })(window.FlowLinkUI = window.FlowLinkUI || {})`，只在
 *   window.FlowLinkUI 的命名空间上显式导出。"use strict" 写在脚本顶层而非 IIFE 内：
 *   文件头 JSDoc 后面紧跟带括号的函数表达式时，ESLint 的 jsdoc 插件会把文件头当成
 *   该函数的注释（进而要求 @param UI），中间隔一条语句即可避免；
 * - 模块名 = 相对 renderer/ 的路径去掉 .js、各段转 camelCase，对应命名空间路径
 *   （core/dom.js → UI.core.dom，shared-ui/notifications.js → UI.sharedUi.notifications）；
 * - index.html 末尾的 <script> 列表是加载顺序的唯一声明（vendor 脚本最先）。每个模块的
 *   文件头用 requires 标签列出加载期依赖的模块名，这些模块必须排在它前面；
 * - 模块内部顺序：加载期依赖（UI.require）→ 声明 → 导出 → 加载即执行的语句（宿主事件
 *   订阅、顶层事件绑定）。加载即执行的语句里只能给回调绑定，不得同步调用其他模块；
 * - 模块之间有循环依赖时，后加载的一方经命名空间对象在调用期取用先加载的一方
 *   （如 `const recordingModules = UI.require(UI, "recording")` 后写
 *   `recordingModules.browserToolbar.updateBrowserChrome()`），不走 UI.require 的按名解析；
 * - 过渡期（渲染层拆分完成之前）：已迁出的模块若还要调用仍在 app.js 里的函数，在文件头
 *   之后用一行 legacy-global 块注释显式声明这些名字；仍留在 app.js 的代码经顶部的过渡期
 *   别名引用已迁出的符号。
 *
 * 主要使用方：renderer/ 下全部模块。本文件没有依赖，但必须是 vendor 脚本之后
 * 第一个加载的渲染层模块。
 * @requires core.namespace
 */

"use strict";

(function (root) {
  const UI = (root.FlowLinkUI = root.FlowLinkUI || {});

  /**
   * 加载期解析并校验依赖：返回模块对象本身，或从中挑出指定的导出。
   * 挑出的结果是一个只含所列导出的新对象，供解构使用；返回的模块对象则是稳定
   * 引用，调用点在运行期才查属性——用于跨功能区的公共 API 与存在循环依赖的调用。
   * 注意：可变状态不能经本函数按值解构（会拿到加载期的快照），应取持有它的对象。
   * @param {object} namespace 父命名空间对象（如 UI.core；取顶层模块时传 UI）
   * @param {string} moduleName 模块在父命名空间下的键名
   * @param {string[]} [exportNames] 需要的导出名；省略时返回整个模块对象
   * @returns {object} 省略 exportNames 时为模块对象；否则为只含所列导出的新对象
   * @throws {Error} 命名空间、模块或任一导出缺失时立即抛出
   */
  UI.require = function requireModuleExports(namespace, moduleName, exportNames) {
    if (!namespace || typeof namespace !== "object")
      throw new Error(
        `[FlowLinkUI] 依赖的命名空间不存在，无法加载模块 ${moduleName}（请检查 index.html 的脚本清单）`,
      );
    const moduleExports = namespace[moduleName];
    if (moduleExports === undefined || moduleExports === null)
      throw new Error(
        `[FlowLinkUI] 模块未加载或加载顺序错误：${moduleName}（请检查 index.html 的脚本清单）`,
      );
    if (!exportNames) return moduleExports;
    const picked = {};
    for (const exportName of exportNames) {
      if (!Object.hasOwn(moduleExports, exportName))
        throw new Error(
          `[FlowLinkUI] 模块 ${moduleName} 未导出 ${exportName}`,
        );
      picked[exportName] = moduleExports[exportName];
    }
    return picked;
  };
})(window);
