/**
 * 图标资源：面板动作图标与流程组卡片 favicon。
 *
 * 职责边界：只放图标标记与图标 URL 的派生函数，不操作 DOM、不预加载图片。
 * 主要使用方：panels/process（流程组卡片），以及过渡期的 app.js。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 面板动作图标（SVG path 集合）。当前无调用方（4.2 拆分时确认，保留待用户
   * 决定去留）；新代码不要引用。
   * @param {string} name 图标名（back/forward/reload/plus/close/delete/edit/up/down/export）
   * @returns {string} SVG 标记；未知名字得到空 path 的图标
   */
  function designIcon(name) {
    const paths = {
      back: "M15 4 7 12l8 8",
      forward: "m9 4 8 8-8 8",
      reload: "M19 8a8 8 0 1 0 1 8M19 3v5h-5",
      plus: "M12 4v16M4 12h16",
      close: "m5 5 14 14M19 5 5 19",
      delete: "M4 7h16M9 3h6l1 4H8l1-4ZM6 7l1 14h10l1-14M10 10v7M14 10v7",
      edit: "m4 16 11-11a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4ZM13 7l3 3",
      up: "M12 20V4M5 11l7-7 7 7",
      down: "M12 4v16M5 13l7 7 7-7",
      export: "M12 3v12m0 0 5-5m-5 5-5-5M4 17v4h16v-4",
    };
    return `<svg class="design-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${paths[name] || ""}"/></svg>`;
  }

  /**
   * 状态圆点符号：录制中实心方块、完成对勾、其余为空心圆。当前无调用方
   * （4.2 拆分时确认，保留待用户决定去留）；新代码不要引用。
   * @param {string} state 状态名（recording/done/其他）
   * @returns {string} SVG 标记
   */
  function circleSymbol(state) {
    const shape =
      state === "recording"
        ? '<rect class="recording-solid" x="7" y="7" width="10" height="10"/>'
        : state === "done"
          ? '<path d="m7 12 3 3 7-7"/>'
          : '<circle cx="12" cy="12" r="5"/>';
    return (
      '<svg class="design-action-icon ' +
      (state === "recording" ? "recording-status-icon" : "") +
      '" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="' +
      "10.5" +
      '"/>' +
      shape +
      "</svg>"
    );
  }

  const genericGroupIcon =
    "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Crect x=%221%22 y=%221%22 width=%2214%22 height=%2214%22 rx=%222%22 fill=%22none%22 stroke=%22%23838B92%22 stroke-width=%221.5%22/%3E%3Cpath d=%22M4 8h8M8 4v8%22 stroke=%22%23838B92%22 stroke-width=%221.5%22/%3E%3C/svg%3E";

  /**
   * 流程组卡片的 favicon 地址：http(s) 取 Google favicon 服务（按主机名 32px）；
   * 空地址、非 http 协议、解析失败一律回退内置占位图标（data URL），
   * 保证卡片永远有图可显。
   * @param {string} url 页面地址
   * @returns {string} 图片 URL（远程或 data URL）
   */
  function groupFaviconUrl(url) {
    if (!url || url === "about:blank")
      return genericGroupIcon;
    try {
      const parsed = new URL(url);
      if (["http:", "https:"].includes(parsed.protocol) && parsed.hostname)
        return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(parsed.hostname)}&sz=32`;
    } catch {}
    return genericGroupIcon;
  }

  UI.sharedUi = UI.sharedUi || {};
  UI.sharedUi.icons = { designIcon, circleSymbol, genericGroupIcon, groupFaviconUrl };
})(window.FlowLinkUI = window.FlowLinkUI || {});
