/**
 * 图标资源：面板动作图标与流程组卡片 favicon。
 *
 * 职责边界：只放图标标记与图标 URL 的派生函数，不操作 DOM、不预加载图片。
 * 主要使用方：panels/process（流程组卡片），以及过渡期的 app.js。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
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
