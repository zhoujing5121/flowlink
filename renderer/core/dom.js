/**
 * DOM 小工具：按 id 取元素、模板克隆、HTML 转义、SVG 图标显隐。
 *
 * 职责边界：只放与业务无关、被多个功能区共用的 DOM 基础操作；不持有任何状态，
 * 不做事件绑定，不认识 Flow / 录制 / 任务等业务对象。
 * 主要使用方：renderer/ 下全部业务模块（经 UI.require(UI.core, "dom", [...])）。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 页面级模板（index.html 底部 <template>）的克隆入口：结构在 index.html 定义一次，
   * 各处按 id 克隆首元素使用，避免在 JS 里手写静态标记。
   * @param {string} id 模板元素 id
   * @returns {HTMLElement} 模板内容的第一个子元素（克隆件，未挂载）
   */
  const rowTemplate = (id) => document.getElementById(id).content.firstElementChild;

  /**
   * 优先在当前显示的 Design 工作区内查找 ID：每个 Flow 都有独立的录制布局副本，
   * 若直接全局查找，隐藏副本中的同名 ID 可能会遮蔽当前活动元素。
   * @param {string} id 元素 id
   * @returns {HTMLElement|null} 可见工作区内的元素；工作区找不到时回退全局查找，仍无则 null
   */
  const byId = (id) => {
    const root = document.querySelector(
      "#designPanel > .recording-layout:not([hidden])",
    );
    return (
      (root &&
        [...root.querySelectorAll("#" + CSS.escape(id))].find(
          (element) => !element.closest("[hidden]"),
        )) ||
      document.getElementById(id)
    );
  };

  /**
   * HTML 转义：任何插值进入 innerHTML / 模板字符串前必须经过这里，防止页面内容
   * 里的 < > " ' 被当成标记执行（XSS）。textContent 写入不需要它。
   * @param {unknown} s 任意值；null/undefined 按空串处理
   * @returns {string} 转义后的文本
   */
  const escapeHTML = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
          c
        ],
    );

  /**
   * SVG 元素的显隐必须走 attribute：SVGElement 没有 reflected 的 hidden IDL 属性，
   * 直接赋值只挂一个 expando 属性，CSS [hidden] 选择器匹配不到。
   * @param {Element} element 目标元素（通常为 SVG 图标）
   * @param {boolean} hidden true 置 hidden attribute，false 移除
   * @returns {void}
   */
  function setIconHidden(element, hidden) {
    if (hidden) element.setAttribute("hidden", "");
    else element.removeAttribute("hidden");
  }

  UI.core = UI.core || {};
  UI.core.dom = { byId, rowTemplate, escapeHTML, setIconHidden };
})(window.FlowLinkUI = window.FlowLinkUI || {});
