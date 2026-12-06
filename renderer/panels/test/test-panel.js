/**
 * Test 页签：运行进度按组分节渲染与执行状态复位。
 *
 * 职责边界：testProgressGroups 把 testFlowSteps/testResults 按 flattenedStepId
 * 前缀分节（组名/编号优先取 ensureProcessGroups 视图，与 Process 图一致）；
 * testStepNode 渲染单行（状态图标 + AI 徽标 + 失败详情）；testGroupStatus 聚合
 * 组节状态（fail > running > pass > 全跳过 > pending）；resetTestExecutionStatus
 * 在进入/离开 Test 页签时复位执行标记（页签注册表的 reset）。
 * 不负责：运行编排（run-controller.js）、AI 面板的进度消费（ai/ai-pane.js）。
 * 主要使用方：boot.js（页签注册）、ai/ai-pane.js（运行进度渲染）。
 * @requires core.namespace, core.dom, panels.process.model, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { rowTemplate, setIconHidden } = UI.require(UI.core, "dom", ["rowTemplate", "setIconHidden"]);
  const { ensureProcessGroups } = UI.require(UI.panels.process, "model", ["ensureProcessGroups"]);
  const { STEP_KIND_TEXT } = UI.require(UI.workspace, "stepFormat", ["STEP_KIND_TEXT"]);

const invalidateReferenceVariables = UI.panels.reference.referenceFiles.invalidateReferenceVariables;

/**
 * 步骤的展示名：label → text → 按 kind 合成（kind 文本 + URL/值/目标候选）。
 * @param {object|null} step Flow 步骤对象
 * @param {number} index 步骤下标（缺步骤时的兜底序号）
 * @returns {string} 展示名
 */
function testStepLabel(step, index) {
  if (!step) return `Step ${index + 1}`;
  if (step.label?.trim()) return step.label.trim();
  if (step.text?.trim()) return step.text.trim();
  const kindText = STEP_KIND_TEXT[step.kind] || step.kind || "操作";
  const target = step.target?.candidates?.[0]?.value;
  const targetText =
    typeof target === "string" ? target : target?.name || target?.role || "";
  const extra = step.url ? step.url : step.value || targetText || "";
  return `${kindText}${extra ? ` · ${String(extra).replace(/^(?:https?:\/\/)/, "")}` : ""}`;
}

/**
 * 渲染单个步骤行（状态图标 + AI 徽标 + 失败详情）。
 * @param {object|string} step 步骤对象或已合成的展示文本
 * @param {number} index 步骤下标
 * @param {{status?: string, ai?: boolean, error?: {message: string}}|undefined} result 回放结果
 * @returns {HTMLElement} 步骤行节点（未挂载）
 */
function testStepNode(step, index, result) {
  const status = result?.status || "pending";
  const label =
    status === "pass"
      ? "Passed"
      : status === "fail"
        ? "Failed"
        : status === "running"
          ? "Running"
          : status === "skip"
            ? "Skipped"
            : "Pending";
  const node = rowTemplate("testStepTemplate").cloneNode(true);
  node.classList.add("status-" + status);
  const icon = node.querySelector(".test-step-icon");
  icon.classList.add("status-" + status);
  icon.setAttribute("aria-label", label);
  icon.querySelectorAll("[data-status-icon]").forEach((svg) => {
    setIconHidden(svg, svg.dataset.statusIcon !== status);
  });
  node.querySelector(".test-step-name").textContent =
    typeof step === "string" ? step : testStepLabel(step, index);
  const aiBadge = node.querySelector(".test-step-ai");
  if (aiBadge) aiBadge.hidden = !result?.ai;
  node.querySelector(".test-step-status").textContent = label;
  const error = node.querySelector(".test-step-error");
  error.hidden = !result?.error?.message;
  if (result?.error?.message) error.textContent = result.error.message;
  return node;
}

/**
 * 复位录制项的执行标记（进入/离开 Test 页签时由页签注册表的 reset 调用）：
 * testRunning 清零、结果全部回到 pending（上次运行的图标不再残留）。
 * @param {object|null} item 录制项
 * @returns {void}
 */
function resetTestExecutionStatus(item) {
  if (!item) return;
  const steps = item.testFlowSteps?.length
    ? item.testFlowSteps
    : item.steps || [];
  item.testRunning = false;
  item.testResults = steps.map(() => ({ status: "pending" }));
}

/**
 * Test 进度列表按组分节：与 Process 图上的组一一对应。
 * 分组依据 flattenedStepId 前缀（顶层组 id；无前缀的连续裸步骤归入"未分组"节）；
 * 名称/编号优先取 ensureProcessGroups 视图（processFlow 已加载时）。
 * @param {object} item 录制项（testFlowSteps/testResults/processFlow）
 * @returns {Array<{key: string, rows: Array<object>, number: string, name: string}>} 分节列表
 */
function testProgressGroups(item) {
  const steps = item.testFlowSteps?.length
    ? item.testFlowSteps
    : item.steps || [];
  const labelById = new Map();
  if (item.processFlow) {
    for (const group of ensureProcessGroups(item)) labelById.set(group.id, group);
  }
  const sections = [];
  let current = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const flatId = step?.flattenedStepId || step?.id || String(i);
    const groupId = flatId.includes("/") ? flatId.split("/")[0] : "";
    const key = groupId || "__ungrouped__";
    if (!current || current.key !== key) {
      const view = labelById.get(groupId);
      current = {
        key,
        rows: [],
        number: view?.number || "",
        name: view?.name || groupId || "未分组步骤",
      };
      sections.push(current);
    }
    current.rows.push({ step, index: i, result: (item.testResults || [])[i] });
  }
  return sections;
}

/**
 * 组节聚合状态：fail > running > pass > 全跳过（分支未走） > pending。
 * @param {Array<{result?: {status?: string}}>} rows 组节的步骤行
 * @returns {string} "fail" | "running" | "pass" | "skipped" | "pending"
 */
function testGroupStatus(rows) {
  let fail = false;
  let running = false;
  let pass = false;
  let skipped = 0;
  for (const row of rows) {
    const status = row.result?.status || "pending";
    if (status === "fail") fail = true;
    else if (status === "running") running = true;
    else if (status === "pass") pass = true;
    else if (status === "skip") skipped++;
  }
  if (fail) return "fail";
  if (running) return "running";
  if (pass) return "pass";
  if (rows.length && skipped === rows.length) return "skipped";
  return "pending";
}

  // 模块叶子；目录级命名空间 UI.panels.test 由 run-controller 创建。
  UI.panels.test.testPanel = {
    resetTestExecutionStatus,
    testProgressGroups,
    testStepNode,
    testGroupStatus,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
