/**
 * Metric 面板：指标偏好表单与草稿。
 * 
 *  * 职责边界：fillMetricPanel 按 metricChoices 渲染偏好分组；metricPreference
 *  * 汇总 localStorage 持久化偏好与 metricDrafts 草稿；bindMetricPreferences 接线
 *  * 输入与同意勾选（workspace/layout 在加载期经命名空间调用一次）。
 *  * 不负责：指标计算（由主进程/回放侧产出）。
 *  * 主要使用方：boot.js（Metric 页签注册）、workspace/layout.js。
 * @requires core.namespace, core.dom, core.state
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { appState } = UI.require(UI.core, "state", ["appState"]);
  // 目录级命名空间由本模块创建。
  UI.panels = UI.panels || {};
  UI.panels.metric = UI.panels.metric || {};
/**
 * 渲染 Metric 页签：按 metricChoices 的分组渲染偏好复选组，
 * 状态行回显当前草稿的提示信息。
 * @param {Element} panel Metric 页签分区容器
 * @returns {void}
 */
function fillMetricPanel(panel) {
  const state = metricPreference();
  panel.querySelector("[data-metric-groups]").replaceChildren(
    ...metricChoices.map(([name, options]) => {
      const group = rowTemplate("metricGroupTemplate").cloneNode(true);
      group.setAttribute("aria-label", name);
      group.querySelector("h3").textContent = name;
      group.querySelector(".metric-consent-options").replaceChildren(
        ...options.map(([id, label]) => {
          const row = rowTemplate("metricRowTemplate").cloneNode(true);
          const input = row.querySelector("input");
          input.dataset.metricChoice = id;
          input.checked = state.selected.includes(id);
          row.querySelector("span").textContent = label;
          return row;
        }),
      );
      return group;
    }),
  );
  panel.querySelector("#metricConsentStatus").textContent = state.message;
}

const metricChoices = [
  [
    "User",
    [
      ["totalUsers", "Total Users"],
      ["activeUsers", "Active Users"],
    ],
  ],
  [
    "Execution",
    [
      ["totalExecution", "Total Execution"],
      ["durationPerExecution", "Duration Per Execution"],
      ["totalSuccessExecution", "Total Success Execution"],
      ["clicksPerExecution", "Clicks Per Execution"],
      ["autoClicksPerExecution", "Auto Clicks Per Execution"],
    ],
  ],
];
const metricDrafts = new Map();
/**
 * 取当前 Flow 的偏好草稿（localStorage 惰性读取 + 缓存）。saved 是落盘快照、
 * selected 是编辑中的选择；保存成功后 saved 追平 selected。
 * @returns {{saved: string[], selected: string[], message: string}} 偏好草稿
 */
function metricPreference() {
  // 同意状态按活动 Flow 隔离，并缓存在当前渲染器会话中；
  // 只有首次读取该 Flow 的偏好草稿时才访问 localStorage。
  if (!metricDrafts.has(appState.activeFlowKey)) {
    let saved = [];
    try {
      const data = JSON.parse(
        localStorage.getItem("taskflow-metric-consent:" + appState.activeFlowKey) ||
          "null",
      );
      saved = Array.isArray(data?.metrics)
        ? data.metrics.filter((id) =>
            metricChoices.some((group) =>
              group[1].some((option) => option[0] === id),
            ),
          )
        : [];
    } catch {}
    const allIds = metricChoices.flatMap((group) => group[1]).map(([id]) => id);
    const selected = saved.length ? [...saved] : [...allIds];
    metricDrafts.set(appState.activeFlowKey, {
      saved: [...saved],
      selected: [...selected],
      message: "",
    });
  }
  return metricDrafts.get(appState.activeFlowKey);
}

/**
 * 绑定 Metric 偏好表单：勾选即时写草稿，提交时经 localStorage 持久化；
 * 提交按钮只在与落盘快照有实际差异时可用（sync/changed 比对）。
 * @returns {void}
 */
function bindMetricPreferences() {
  const form = byId("metricConsent");
  if (!form) return;
  const state = metricPreference(),
    /**
     * 草稿与落盘快照是否存在差异（决定提交按钮可用性）。
     * @returns {boolean} 有差异为 true
     */
    changed = () =>
      metricChoices
        .flatMap((group) => group[1])
        .some(
          ([id]) => state.selected.includes(id) !== state.saved.includes(id),
        );
  /**
   * 按差异刷新提交按钮可用态（勾选变化与保存成功后都走这里）。
   * @returns {void}
   */
  const sync = () => {
    byId("metricSubmit").disabled = !changed();
  };
  form.onchange = () => {
    state.selected = [
      ...form.querySelectorAll("[data-metric-choice]:checked"),
    ].map((input) => input.dataset.metricChoice);
    state.message = "";
    byId("metricConsentStatus").textContent = "";
    sync();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!changed()) return;
    try {
      localStorage.setItem(
        "taskflow-metric-consent:" + appState.activeFlowKey,
        JSON.stringify({
          metrics: state.selected,
          updatedAt: new Date().toISOString(),
        }),
      );
      state.saved = [...state.selected];
      state.message = "Preferences saved.";
    } catch {
      state.message = "Unable to save preferences. Please try again.";
    }
    byId("metricConsentStatus").textContent = state.message;
    sync();
  };
  sync();
}

// Reference 对象归当前查看的录制项所有；占位导出（.xls/.md）已随 simplify-reference-rules 移除，
// Download 打包仅含对象附件与持久化文件行。

  // 模块叶子；目录级命名空间 UI.panels.metric 由本模块创建。
  UI.panels.metric.metricPanel = { fillMetricPanel, metricPreference, bindMetricPreferences };
})(window.FlowLinkUI = window.FlowLinkUI || {});
