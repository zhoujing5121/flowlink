/**
 * 纯格式化函数：版本号、录制名、浏览器标签页标题等文本派生。
 *
 * 职责边界：只放无 DOM、无状态、不调用宿主的纯函数，任何功能区都可依赖；
 * 与具体面板绑定的格式化（步骤行文本、泳道标题等）留在各自的功能区。
 * 主要使用方：tasks/、recording/、workspace/，以及过渡期的 app.js。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  // 版本号统一为 vX.Y.Z；无法解析的旧值（r1/V1）在下次保存时归一为 v1.0.0。
  function nextTaskVersion(current) {
    const match = /v(\d+)\.(\d+)\.(\d+)/i.exec(String(current || ""));
    if (!match) return "v1.0.0";
    return `v${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
  }

  function taskVersionLabel(flow) {
    const rows = flow?.versions;
    return (rows?.length ? rows[rows.length - 1].name : flow?.version) || "v1.0.0";
  }

  function generatedRecordingName() {
    const now = new Date(),
      mm = String(now.getMonth() + 1).padStart(2, "0"),
      dd = String(now.getDate()).padStart(2, "0"),
      hh = String(now.getHours()).padStart(2, "0"),
      min = String(now.getMinutes()).padStart(2, "0");
    return `RECORD-${mm}${dd}-${hh}${min}`;
  }

  function browserPageLabel(page) {
    if (!page.url) return "New tab";
    try {
      return new URL(page.url).hostname;
    } catch {
      return page.url;
    }
  }

  UI.core = UI.core || {};
  UI.core.format = {
    nextTaskVersion,
    taskVersionLabel,
    generatedRecordingName,
    browserPageLabel,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
