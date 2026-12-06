/**
 * Metric 面板：指标偏好表单与草稿。
 * 
 *  * 职责边界：fillMetricPanel 按 metricChoices 渲染偏好分组；metricPreference
 *  * 汇总 localStorage 持久化偏好与 metricDrafts 草稿；bindMetricPreferences 接线
 *  * 输入与同意勾选（workspace/layout 在加载期经命名空间调用一次）。
 *  * 不负责：指标计算（由主进程/回放侧产出）。
 *  * 主要使用方：app.js（Metric 页签注册，过渡期别名）、workspace/layout.js。
 * @requires core.namespace, core.dom, core.state
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { appState } = UI.require(UI.core, "state", ["appState"]);
  // 目录级命名空间由本模块创建。
  UI.panels = UI.panels || {};
  UI.panels.metric = UI.panels.metric || {};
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

function bindMetricPreferences() {
  const form = byId("metricConsent");
  if (!form) return;
  const state = metricPreference(),
    changed = () =>
      metricChoices
        .flatMap((group) => group[1])
        .some(
          ([id]) => state.selected.includes(id) !== state.saved.includes(id),
        );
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
