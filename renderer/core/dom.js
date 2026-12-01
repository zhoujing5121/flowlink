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
  // 页面级模板（index.html 底部 <template>）的克隆入口。
  const rowTemplate = (id) => document.getElementById(id).content.firstElementChild;

  // 优先在当前显示的 Design 工作区内查找 ID：每个 Flow 都有独立的录制布局副本，
  // 若直接全局查找，隐藏副本中的同名 ID 可能会遮蔽当前活动元素。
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

  const escapeHTML = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
          c
        ],
    );

  // SVG 元素没有 reflected 的 hidden IDL 属性：直接赋值只挂一个 expando 属性，
  // CSS [hidden] 选择器匹配不到，图标显隐必须走 attribute。
  function setIconHidden(element, hidden) {
    if (hidden) element.setAttribute("hidden", "");
    else element.removeAttribute("hidden");
  }

  UI.core = UI.core || {};
  UI.core.dom = { byId, rowTemplate, escapeHTML, setIconHidden };
})(window.FlowLinkUI = window.FlowLinkUI || {});
