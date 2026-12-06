/**
 * AI 快捷动作条：Refine 预设 chips、Analyze last failure 与 Refine 表单提交。
 * 
 *  * 职责边界：REFINE_PRESETS 定义快捷动作集合；renderRefineChips 按状态渲染
 *  * chips（按需出现）；analyzeLastFailure 组装「分析上次失败」的建议请求；
 *  * submitRefineOptions 收集 Refine 表单并进入合并管线（经 advice 的
 *  * invokeAIMerge / generation 的 generateRefinedMaterial）。
 *  * 不负责：聊天消息呈现（ai-pane）、建议管线本体（ai-advice / ai-generation）。
 *  * 主要使用方：ai-pane.js（渲染与事件接线）。
 * @requires core.namespace, ai.aiAdvice, ai.aiGeneration, core.dom, core.state
 */

"use strict";

(function (UI) {
  const { rowTemplate, byId } = UI.require(UI.core, "dom", ["rowTemplate", "byId"]);
  const { recordingSession, currentAssistantItem } = UI.require(UI.core, "state", ["recordingSession", "currentAssistantItem"]);
  const { startAIAdvice, invokeAIMerge } = UI.require(UI.ai, "aiAdvice", [
    "startAIAdvice",
    "invokeAIMerge",
  ]);
  const { generateRefinedMaterial } = UI.require(UI.ai, "aiGeneration", ["generateRefinedMaterial"]);
const REFINE_PRESETS = [
  "Group steps into labeled stages",
  "Remove redundant or accidental steps",
  "Add stability waits around page transitions",
  "Add assertions for key outcomes",
  "Move repeated text inputs into Reference variables",
];

/**
 * 已勾选预设 → 可移除 chips（局部刷新，不触发面板重渲染）：勾选态存
 * state.aiRefinePresetIndices，chip 的 × 移除后只回调本函数刷新。
 * @param {HTMLElement} quickHost 快捷动作区容器
 * @param {object} state 当前录制会话状态
 * @returns {void}
 */
function renderRefineChips(quickHost, state) {
  const chipsHost = quickHost.querySelector("[data-refine-chips]");
  if (!chipsHost) return;
  const indices = state.aiRefinePresetIndices || [];
  chipsHost.hidden = !indices.length;
  chipsHost.replaceChildren(
    ...indices.map((index) => {
      const chip = rowTemplate("chatChipTemplate").cloneNode(true);
      chip.textContent = REFINE_PRESETS[index];
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "chip-remove";
      remove.setAttribute("aria-label", "Remove preset " + REFINE_PRESETS[index]);
      remove.textContent = "×";
      remove.onclick = () => {
        state.aiRefinePresetIndices = (state.aiRefinePresetIndices || []).filter(
          (i) => i !== index,
        );
        const input = quickHost.querySelector(
          `input[data-refine-preset="${index}"]`,
        );
        if (input) input.checked = false;
        renderRefineChips(quickHost, state);
      };
      chip.appendChild(remove);
      return chip;
    }),
  );
}

/**
 * Test 失败预设项「Analyze last failure」：点击才把失败上下文发给 AI
 * （replay-failure 模式，复用模板的 replayFailure 默认文案）；无失败结果时静默。
 * @returns {void}
 */
function analyzeLastFailure() {
  const recording = currentAssistantItem();
  if (!recording) return;
  const results = recording.testResults || [];
  const failedSteps = results
    .map((result, index) => ({ index, ...(result || {}) }))
    .filter((entry) => entry.status === "fail");
  if (!failedSteps.length) return;
  void startAIAdvice({
    mode: "replay-failure",
    items: [recording],
    failureContext: { ok: false, failedSteps, allResults: results },
  });
}

/**
 * Refine 表单提交：勾选预设 + 自由文本组装多行结构化指令（每勾选项一行
 * “- <preset>”，空行后自由文本；全空给兜底指令），来源快照一次性使用后清空，
 * 经 invokeAIMerge(forceMaterial) 进入必生成管线。
 * @returns {void}
 */
function submitRefineOptions() {
  const state = recordingSession();
  // 勾选态存在 state（aiRefinePresetIndices），DOM 重建不丢；提交时组装
  // 多行结构化指令：每勾选项一行 “- <preset>”，空行后跟自由文本。
  const presets = (state.aiRefinePresetIndices || [])
    .map((index) => REFINE_PRESETS[index])
    .filter(Boolean);
  const freeText = byId("refineFreeText")?.value.trim() || "";
  const instruction =
    [
      presets.length ? presets.map((preset) => `- ${preset}`).join("\n") : "",
      freeText,
    ]
      .filter(Boolean)
      .join("\n\n") ||
    "Sanitize and structure the selected material(s) into labeled stages, removing redundant or accidental steps.";
  state.aiMode = undefined;
  state.aiRefineFormBuilt = false;
  // 提交时的显式来源：打开菜单时的勾选快照（一次性使用后清空）。
  const refineSources = state.aiRefineSources || [];
  state.aiRefineSources = [];
  invokeAIMerge("input", instruction, {
    forceMaterial: true,
    refinePresets: presets,
    refineText: freeText,
    refineSources,
  });
}

  // 模块叶子。
  UI.ai.aiQuickActions = { REFINE_PRESETS, renderRefineChips, analyzeLastFailure, submitRefineOptions };
})(window.FlowLinkUI = window.FlowLinkUI || {});
