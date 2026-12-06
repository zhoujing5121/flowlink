/**
 * 应用级轻提示（notice 条）。
 *
 * 职责边界：只负责提示条的创建与自动消失；不决定何时提示、提示什么文案。
 * 不负责需要用户确认的对话框（见 shared-ui/dialogs.js）。
 * 主要使用方：panels/*、ai/ 的业务流程，以及过渡期的 app.js / bridge.js。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 应用级轻提示：普通信息（info）6 秒后自动消失，警告（warn）需手动关闭；
   * 宿主容器缺失时在 body 下补建。返回节点便于调用方提前移除。
   * @param {string|number} message 提示文本（非字符串按 String() 展示）
   * @param {string} [kind="info"] "info" 或 "warn"
   * @returns {HTMLElement} 提示条节点
   */
  function showFlowlinkNotice(message, kind = "info") {
    let host = document.getElementById("flowlinkNotices");
    if (!host) {
      host = document.createElement("div");
      host.id = "flowlinkNotices";
      document.body.appendChild(host);
    }
    const notice = document.createElement("div");
    notice.className = `flowlink-notice ${kind === "warn" ? "warn" : "info"}`;
    notice.setAttribute("role", kind === "warn" ? "alert" : "status");
    const text = document.createElement("span");
    text.textContent = String(message ?? "");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "flowlink-notice-close";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "×";
    close.onclick = () => notice.remove();
    notice.append(text, close);
    host.appendChild(notice);
    if (kind !== "warn") setTimeout(() => notice.remove(), 6000);
    return notice;
  }

  UI.sharedUi = UI.sharedUi || {};
  UI.sharedUi.notifications = { showFlowlinkNotice };
})(window.FlowLinkUI = window.FlowLinkUI || {});
