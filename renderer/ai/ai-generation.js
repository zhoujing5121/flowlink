/**
 * AI 流程生成：Refine 合并管线的生成段（generateRefinedMaterial）。
 * 
 *  * 职责边界：generateRefinedMaterial 汇集源录制与用户请求，经 host.pi 管线生成
 *  * 融合 Flow（含 stagePending 暂存与 persistMerged 落盘两条产出路径），失败时
 *  * 恢复草稿并重渲染；isAiCancelError 识别用户主动取消（不算失败）。
 *  * 不负责：合并的入口编排与消息呈现（ai-advice / ai-quick-actions）、pending 的
 *  * 差异描述（pending-update，经命名空间在调用期取用）。
 *  * 主要使用方：ai-advice.js、ai-quick-actions.js（submitRefineOptions）。
 * @requires core.namespace, ai.aiPane, core.state, host, panels.process.model, workspace.layout
 */

"use strict";

(function (UI) {
  const { appState, recordingSession } = UI.require(UI.core, "state", ["appState", "recordingSession"]);
  const host = UI.require(UI, "host");
  const { renderRecordingWorkspace } = UI.require(UI.workspace, "layout", ["renderRecordingWorkspace"]);
  const { rebuildItemTestFlow, hydrateProcessFlow } = UI.require(UI.panels.process, "model", [
    "rebuildItemTestFlow",
    "hydrateProcessFlow",
  ]);
  const { appendAIMessage, ensureAssistantData, setAssistantDraft, renderAIPanel } = UI.require(UI.ai, "aiPane", [
    "appendAIMessage",
    "ensureAssistantData",
    "setAssistantDraft",
    "renderAIPanel",
  ]);
  // pending-update 在本模块之后加载：经根在调用期取 describePendingChanges。
  const aiModules = UI.ai;
/**
 * Refine 合并管线的生成段：主进程 generateFlow 完成投影/提示词/schema 校验后，
 * 按 sources 分流——唯一已有 REFINED 记录 → stagePending 暂存为该记录的
 * pending 更新（AI 面板 Confirm/Discard 决议）；多来源合并或原始录制 →
 * persistMerged 生成新 REFINED 条目（视图缓存全部重置，从新 flowFile 重新
 * 水化）。两条路径都把 AI 消息写入对应会话并切换焦点；失败抛给调用方呈现。
 * @param {object[]|null} sourceItems 源录制项（空则回退 parentItem）
 * @param {string} request 用户请求文本
 * @param {object|null} parentItem 发起会话的助手上下文项
 * @returns {Promise<object>} 生成结果条目（pending 目标或新 REFINED 录制项）
 */
async function generateRefinedMaterial(sourceItems, request, parentItem) {
  const sources = sourceItems?.length ? sourceItems : [parentItem].filter(Boolean);
  if (!sources.length) throw new Error("Select at least one material to refine.");
  const bridge = host.ai;
  if (!bridge?.generateFlow)
    throw new Error("FlowLink Pi generation bridge is unavailable. Run inside FlowLink with the preload API to generate refined materials.");
  const recordingIds = sources.map((source) => source.recordingId).filter(Boolean);
  if (!recordingIds.length || recordingIds.length !== sources.length)
    throw new Error("The selected material has no saved executable Flow. Advice is available, but a replayable refined material cannot be saved yet.");
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  const conversation = (parentItem?.chat || [])
    .slice(-8)
    .map((message) => ({ role: message.role, text: message.text }));
  // 投影、提示词组装、$ref 再水化与 schema 校验都在主进程完成；渲染层只传
  // 录制 id 和纯文本对话，聊天与 Flow 载荷互不沾染。
  const result = await bridge.generateFlow({ taskCode, recordingIds, instruction: request, conversation });
  // 分流（REFINED 单线演进）：唯一来源是已有 REFINED 记录时，AI 的修改暂存为
  // 该记录的 pending 更新（单槽覆盖），AI 面板 Confirm / Discard 决议；
  // 多来源合并或原始 Record → 生成新 REFINED 条目。
  if (sources.length === 1 && sources[0].summary && sources[0].recordingId) {
    const target = sources[0];
    const saved = await host.flow.stagePending({
      taskCode,
      recordingId: target.recordingId,
      source: "refine",
      flow: result.flow,
      summary: result.summary || "",
      risks: Array.isArray(result.risks) ? result.risks : [],
    });
    // 变更清单：复用 diff 函数对比正式版本与待确认版本，中文文本随消息呈现。
    let changeList = "";
    if (target.flowFile) {
      try {
        const currentFlow = await host.flow.load(target.flowFile);
        changeList = aiModules.pendingUpdate.describePendingChanges(currentFlow, result.flow);
      } catch (error) {
        console.warn("[refine] 待确认更新变更清单生成失败：", error);
      }
    }
    const proposalState = recordingSession();
    target.pendingLoaded = false;
    proposalState.focused = target.id;
    proposalState.view = "analysis";
    proposalState.stage = "done";
    proposalState.aiOpen = true;
    renderRecordingWorkspace();
    renderAIPanel();
    appendAIMessage(
      target,
      "assistant",
      `已生成待确认的新版本 v${saved.baseVersion + 1}，确认后生效` +
        (saved.overwrote ? "（已覆盖上一版未确认修改）" : "") +
        "。可在此面板 Confirm / Discard。" +
        (changeList ? `\n\n本版变更：\n${changeList}` : "") +
        `\n\n理由：\n${(Array.isArray(result.rationale) ? result.rationale : []).join("\n- ") || "见生成的步骤。"}` +
        `\n\n风险 / 需验证：\n${(Array.isArray(result.risks) ? result.risks : []).join("\n- ") || "Confirm 前建议先跑一次 Test。"}` +
        aiModules.aiAdvice.describeExecutionDecisions(result),
    );
    return target;
  }
  const flow = result.flow;
  const recording = await host.recording.persistMerged({ taskCode, flow, name: result.title || flow.title });
  const refined = {
    ...sources[0],
    id: recording.id,
    name: recording.name,
    recordingId: recording.id,
    flowFile: recording.flowFile,
    artifactsDir: recording.artifactsDir,
    url: flow.meta?.env?.startUrl || sources[0].url,
    checked: false,
    summary: true,
    recorded: false,
    analyzed: true,
    // ...sources[0] 展开会把源项（原始录制）的视图缓存一并带过来：processFlow/
    // processFlowLoaded/testResults 指向源流程，hydrateProcessFlow 因 Loaded=true
    // 直接跳过 → Process/Test 页显示的是源录制的扁平流程，生成结果被“藏”住。
    // 新条目必须全部重置，各视图改从本条目的 flowFile 重新水化。
    processFlow: null,
    processFlowLoaded: false,
    processFlowLoading: false,
    processFlowError: "",
    nodeUpdates: false,
    testResults: [],
    pendingUpdate: null,
    pendingLoaded: false,
    lastTakeover: null,
    selectedGroup: null,
    instructionExpanded: [],
    instructionStepOpen: [],
    sourceIds: sources.flatMap((source) => source.sourceIds || [source.id]),
    steps: flow.steps.map((step, index) => `${step.kind || "action"}${step.url ? ` · ${step.url}` : step.value ? ` · ${step.value}` : step.target?.candidates?.[0]?.value ? ` · ${step.target.candidates[0].value}` : ` · Step ${index + 1}`}`),
    stepDetails: sources[0].stepDetails || [],
    processGroups: undefined,
    references: [],
    referenceVariablesLoaded: false,
    referenceVariablesLoading: false,
    referenceVariablesGeneration: (sources[0].referenceVariablesGeneration || 0) + 1,
    referenceLoadError: "",
    resultTab: "Process",
    aiRationale: Array.isArray(result.rationale) ? result.rationale : [],
    aiRisks: Array.isArray(result.risks) ? result.risks : [],
  };
  const state = recordingSession();
  state.items.push(refined);
  state.focused = refined.id;
  state.view = "analysis";
  state.stage = "done";
  rebuildItemTestFlow(refined);
  renderRecordingWorkspace();
  state.aiOpen = true;
  renderAIPanel();
  appendAIMessage(refined, "assistant", `Created a new refined material: ${refined.name}. The original material was preserved.\n\nRationale:\n${refined.aiRationale.join("\n- ") || "See the generated steps."}\n\nRisks / items to verify:\n${refined.aiRisks.join("\n- ") || "Run a replay test before relying on this material."}` + aiModules.aiAdvice.describeExecutionDecisions(result));
  return refined;
}

/**
 * Pi 请求被用户主动停止（pi:stop 的拒绝消息）判定：各 catch 据此呈现“已停止”。
 * @param {unknown} error 捕获的错误（Error 实例或字符串）
 * @returns {boolean} 用户主动取消为 true
 */
function isAiCancelError(error) {
  return String(error instanceof Error ? error.message : error).includes(
    "cancelled by user",
  );
}

  // 模块叶子。
  UI.ai.aiGeneration = { generateRefinedMaterial, isAiCancelError };
})(window.FlowLinkUI = window.FlowLinkUI || {});
