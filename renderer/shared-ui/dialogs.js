/**
 * 模板化对话框：分组命名、提示、危险操作确认、工作区确认。
 *
 * 职责边界：只负责 <dialog> 的创建、定位、焦点与关闭，并把结果 resolve 给调用方；
 * 文案与是否调用由各功能区决定。不使用原生 prompt/alert/confirm（与新 UI 不一致，
 * 且无法做内联校验）。confirmWorkspaceAction 是唯一带宿主交互的对话框：原生浏览器
 * 视图会盖住它，显示前后要隐藏 / 恢复该视图（经 UI.host.browser）。
 * 主要使用方：panels/process、panels/instruction、panels/reference、tasks/、recording/。
 * @requires core.namespace, core.dom, core.state, host.hostApi
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { recordingSession } = UI.require(UI.core, "state", ["recordingSession"]);
  const host = UI.require(UI, "host");

  // 分组命名 / 通用提示统一走模板化 <dialog>：原生 prompt/alert 与新 UI 不一致，
  // 且无法做内联校验。showModal 自带焦点圈定；Enter 提交、Esc 走 cancel。
  function showProcessGroupDialog({ title = "Group name", name = "" } = {}) {
    return new Promise((resolve) => {
      const dialog = rowTemplate("processGroupDialogTemplate").cloneNode(true);
      const form = dialog.querySelector("form");
      dialog.querySelector("[data-group-dialog-title]").textContent = title;
      const input = form.elements.groupName;
      input.value = name;
      const error = dialog.querySelector(".process-step-error");
      const finish = (value) => {
        dialog.close();
        dialog.remove();
        resolve(value);
      };
      dialog.oncancel = (event) => {
        event.preventDefault();
        finish(null);
      };
      dialog.querySelector("[data-group-dialog-cancel]").onclick = () =>
        finish(null);
      form.onsubmit = (event) => {
        event.preventDefault();
        const label = input.value.trim();
        if (!label) {
          error.hidden = false;
          error.textContent = "Group name cannot be empty.";
          return;
        }
        finish(label);
      };
      document.body.appendChild(dialog);
      dialog.showModal();
      input.focus();
      input.select();
    });
  }

  function showWorkspaceNotice(message) {
    return new Promise((resolve) => {
      const dialog = rowTemplate("noticeDialogTemplate").cloneNode(true);
      dialog.querySelector("[data-notice-message]").textContent = message;
      const ok = dialog.querySelector("[data-notice-ok]");
      const finish = () => {
        dialog.close();
        dialog.remove();
        resolve();
      };
      dialog.oncancel = (event) => {
        event.preventDefault();
        finish();
      };
      ok.onclick = finish;
      document.body.appendChild(dialog);
      dialog.showModal();
      ok.focus();
    });
  }

  // 危险操作确认（替代 window.confirm）：模板化 <dialog>，Esc/cancel 均视为拒绝。
  function showConfirmDialog(message, { confirmLabel = "OK" } = {}) {
    return new Promise((resolve) => {
      const dialog = rowTemplate("confirmDialogTemplate").cloneNode(true);
      dialog.querySelector("[data-confirm-message]").textContent = message;
      const confirm = dialog.querySelector("[data-confirm-ok]");
      confirm.textContent = confirmLabel;
      const finish = (value) => {
        dialog.close();
        dialog.remove();
        resolve(value);
      };
      dialog.oncancel = (event) => {
        event.preventDefault();
        finish(false);
      };
      confirm.onclick = () => finish(true);
      dialog.querySelector("[data-confirm-cancel]").onclick = () =>
        finish(false);
      document.body.appendChild(dialog);
      dialog.showModal();
      confirm.focus();
    });
  }

  /**
   * 节点变更和破坏性操作共用的确认步骤（Record 则直接开始录制）。
   * 原生浏览器视图（WebContentsView）覆盖在渲染器之上、会盖住对话框：显示确认框前先
   * 隐藏它，确认结束后强制重新上报矩形把它恢复到正确位置。隐藏失败不阻断确认流程。
   * @param {string} message 确认文案
   * @returns {Promise<boolean>} 用户选择 Yes 为 true；Cancel、Esc 为 false；对话框已打开时直接返回 false
   */
  async function confirmWorkspaceAction(message) {
    await host.browser.hide().catch(() => undefined);
    try {
      return await showWorkspaceConfirmation(message);
    } finally {
      host.browser.reportBounds(true);
    }
  }

  // 确认框本体：打开 #actionConfirmDialog、定位到当前工作区（抽屉、Profile 或 Design 面板）
  // 并等待用户选择；焦点在关闭后还给触发确认的控件。
  function showWorkspaceConfirmation(message) {
    const dialog = byId("actionConfirmDialog"),
      trigger = document.activeElement;
    if (dialog.open) return Promise.resolve(false);
    byId("actionConfirmMessage").textContent = message;
    return new Promise((resolve) => {
      const finish = (value) => {
        dialog.close();
        dialog.oncancel = null;
        if (trigger?.isConnected) trigger.focus();
        resolve(value);
      };
      byId("actionConfirmCancel").onclick = () => finish(false);
      byId("actionConfirmYes").onclick = () => finish(true);
      dialog.oncancel = (e) => {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      };
      dialog.showModal();
      const state = recordingSession();
      let region = state.workspaceElement;
      if (!region || region.hidden || region.getBoundingClientRect().width <= 0) {
        region = !byId("designPanel").hidden
          ? byId("designPanel")
          : !byId("profilePanel").hidden
            ? byId("profilePanel")
            : byId("drawer");
      }
      if (!region || region.getBoundingClientRect().width <= 0)
        region = document.body;
      const bounds = region.getBoundingClientRect();
      dialog.style.width =
        Math.min(640, Math.max(400, bounds.width - 64), innerWidth - 48) + "px";
      const box = dialog.getBoundingClientRect();
      dialog.style.inset = "auto";
      dialog.style.margin = "0";
      dialog.style.left =
        Math.max(
          24,
          Math.min(
            innerWidth - box.width - 24,
            bounds.left + (bounds.width - box.width) / 2,
          ),
        ) + "px";
      dialog.style.top =
        Math.max(
          24,
          Math.min(
            innerHeight - box.height - 24,
            bounds.top + (bounds.height - box.height) / 2,
          ),
        ) + "px";
      byId("actionConfirmCancel").focus();
    });
  }

  UI.sharedUi = UI.sharedUi || {};
  UI.sharedUi.dialogs = {
    showProcessGroupDialog,
    showWorkspaceNotice,
    showConfirmDialog,
    confirmWorkspaceAction,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
