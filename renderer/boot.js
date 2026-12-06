/**
 * 渲染层入口：结果页签注册与应用启动（4.12 入口收口，接替已删除的 app.js / bridge.js）。
 *
 * 职责边界：把六页签注册进工作区页签注册表（填充函数来自各 panels/<页签>/ 模块）、
 * 触发任务列表的初始渲染、拉取 Process Landscape 填充 Service Level 级联、订阅
 * ai:pending 通知刷新 AI 面板。本文件是 index.html 脚本清单的最后一项——全部业务
 * 模块均已加载，这里的初始化调用是入口的职责（D6：boot.js 接替 app.js 末尾的
 * 初始化调用与顶层事件绑定），不受"加载即执行只绑定回调"约定的约束。
 * 不负责：任何页签的内容渲染（各 panels/<页签>/ 的填充函数）、页签切换逻辑
 * （workspace/layout）、preload 事件的转发本体（host/ipc）。
 * 主要使用方：index.html（脚本清单最后一项，无消费方）。
 * @requires core.namespace, core.dom, core.state, host, panels.instruction.instructionPanel, panels.metric.metricPanel, panels.process.panel, panels.record.recordPanel, panels.reference.referencePanel, panels.test.testPanel, sharedUi.notifications, tasks.serviceLevels, tasks.taskList, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { appState, recordingSession } = UI.require(UI.core, "state", ["appState", "recordingSession"]);
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const serviceLevels = UI.require(UI.tasks, "serviceLevels");
  const taskList = UI.require(UI.tasks, "taskList", ["loadTasksFromStore", "render"]);
  const host = UI.require(UI, "host");
  const { fillProcessPanel } = UI.require(UI.panels.process, "panel", ["fillProcessPanel"]);
  const { fillInstructionPanel } = UI.require(UI.panels.instruction, "instructionPanel", ["fillInstructionPanel"]);
  const { fillReferencePanel } = UI.require(UI.panels.reference, "referencePanel", ["fillReferencePanel"]);
  const { fillMetricPanel } = UI.require(UI.panels.metric, "metricPanel", ["fillMetricPanel"]);
  const { resetTestExecutionStatus } = UI.require(UI.panels.test, "testPanel", ["resetTestExecutionStatus"]);
  const { fillRecordPanel } = UI.require(UI.panels.record, "recordPanel", ["fillRecordPanel"]);
  const preload = host.ipc.preloadApi();

  // ---- 结果页签注册（各填充函数已迁出至 panels/<页签>/，注册是入口的职责）----
  UI.workspace.tabs.register({ id: "Process", fill: fillProcessPanel });
  UI.workspace.tabs.register({ id: "Instruction", fill: fillInstructionPanel });
  UI.workspace.tabs.register({ id: "Reference", fill: fillReferencePanel });
  UI.workspace.tabs.register({ id: "Metric", fill: fillMetricPanel });
  // Test 页签的内容是静态分区，没有填充函数；只在离开或进入时复位执行状态。
  UI.workspace.tabs.register({ id: "Test", reset: resetTestExecutionStatus });
  UI.workspace.tabs.register({ id: "Record", fill: fillRecordPanel });

  // ---- 启动：任务列表初始渲染 + Process Landscape 填充 Service Level 级联 ----
  taskList.render();
  void preload.processLandscape.load()
    .then((tree) => {
      serviceLevels.setProcessLandscape(tree);
      byId("profileSave").disabled = false;
    })
    .catch((err) => {
      console.error("[boot] 加载 Process Landscape 失败：", err);
      serviceLevels.setProcessLandscapeError(err.message);
    });

  /** REFINED 单线演进：pending 暂存通知（主进程 flow:stagePending 成功后广播）。
   * AI 面板据此重新检测 pending 并显示 Confirm / Discard 快捷块。 */
  preload.on("ai:pending", (event) => {
    if (!event || typeof event !== "object") return;
    const taskCode = event.taskCode || appState.activeFlowKey;
    const state = recordingSession(taskCode);
    const item = state.items.find((entry) => entry.recordingId === event.recordingId);
    if (item) item.pendingLoaded = false;
    showFlowlinkNotice("已生成待确认的流程更新，可在 AI 面板 Confirm / Discard");
    if (appState.activeFlowKey === taskCode) {
      renderSummaryWorkspace();
    }
  });

  taskList.loadTasksFromStore();
})(window.FlowLinkUI = window.FlowLinkUI || {});
