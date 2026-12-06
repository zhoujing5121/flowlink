/**
 * REFINED pending：暂存通知的水合、差异描述与 Confirm / Discard 决议。
 * 
 *  * 职责边界：hydratePendingUpdate 从磁盘读未决议 pending（文件是事实源，读失败
 *  * 按无 pending 处理避免重渲染死循环）；computeProposalDiff 按字段级签名对比
 *  * 当前 Flow 与提案；describePendingChanges 生成中文变更清单；confirmPendingUpdate
 *  * 经 host.flow.confirmPending 校验 baseVersion 落盘（version+1、历史快照兜底），
 *  * discardPendingUpdate 直接删除暂存；两者都刷新水合并重渲染。
 *  * 不负责：pending 的生成与暂存（ai-generation 的 stagePending 段）、AI 面板
 *  * 决议块的渲染（ai-pane）。
 *  * 主要使用方：ai-pane.js（决议块与快捷提示）。
 * @requires core.namespace, ai.aiPane, core.state, host, panels.process.graph, panels.process.model, panels.reference.referenceFiles, sharedUi.notifications, workspace.layout
 */

"use strict";

(function (UI) {
  const { appState } = UI.require(UI.core, "state", ["appState"]);
  const host = UI.require(UI, "host");
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const { rebuildItemTestFlow, hydrateProcessFlow } = UI.require(UI.panels.process, "model", [
    "rebuildItemTestFlow",
    "hydrateProcessFlow",
  ]);
  const { flattenFlowSteps } = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);
  const { invalidateReferenceVariables } = UI.require(UI.panels.reference, "referenceFiles", [
    "invalidateReferenceVariables",
  ]);
  const { appendAIMessage, renderAIPanel } = UI.require(UI.ai, "aiPane", ["appendAIMessage", "renderAIPanel"]);
/**
 * 从磁盘水合未决议 pending（文件是事实源）：读失败按无 pending 处理但仍
 * 置 pendingLoaded=true——渲染层的按需水合只在 pendingLoaded=false 时触发，
 * 不置位会每次渲染死循环重试。
 * @param {object} item 目标录制项
 * @returns {Promise<boolean>} 水合已执行（含读失败）为 true；缺 recordingId/flowFile 为 false
 */
async function hydratePendingUpdate(item) {
  if (!item?.recordingId || !item.flowFile) return false;
    const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  item.pendingLoading = true;
  try {
    const pending = await host.flow.loadPending({
      taskCode,
      recordingId: item.recordingId,
    });
    item.pendingUpdate = pending && pending.flow ? pending : null;
    return true;
  } catch (error) {
    console.error("[ai] 待确认更新读取失败：", error);
    item.pendingUpdate = null;
    return true;
  } finally {
    item.pendingLoaded = true;
    item.pendingLoading = false;
  }
}

/** 提案差异比较字段：label/expect/settle/isOptional/timeout/execution 与
 * 各类值字段（value/key/url/assertion/…）。刻意不含 target 候选证据——
 * 再水化/重锚定会微调候选顺序，属于生成管线噪声，不视为业务修改。 */
const PROPOSAL_DIFF_FIELDS = [
  "kind", "label", "execution", "isOptional", "timeout", "settle", "expect",
  "value", "key", "url", "assertion", "trueStepId", "falseStepId",
  "into", "prop", "attr", "ms", "condition", "files", "action", "promptText",
  "code", "index", "button", "clickCount", "modifiers", "position", "clear",
  "to", "delta",
];

/**
 * 单步骤的字段级签名（PROPOSAL_DIFF_FIELDS 投影后 JSON 序列化）：签名相同
 * 即认为步骤未变。
 * @param {object} step 步骤对象
 * @returns {string} 签名串
 */
function proposalStepSignature(step) {
  const picked = {};
  for (const field of PROPOSAL_DIFF_FIELDS) {
    if (step && field in step) picked[field] = step[field];
  }
  return JSON.stringify(picked);
}

/** 提案差异：以扁平 stepId + 顶层组 id 对齐。返回
 * {added, removed, changed, groupAdded, groupRemoved, groupChanged}（均为 Set）。
 * @param {object|null} currentFlow 当前正式 Flow
 * @param {object|null} proposalFlow 提案（待确认）Flow
 * @returns {{added: Set<string>, removed: Set<string>, changed: Set<string>, groupAdded: Set<string>, groupRemoved: Set<string>, groupChanged: Set<string>}} 差异集合
 */
function computeProposalDiff(currentFlow, proposalFlow) {
  const currentFlat = flattenFlowSteps(currentFlow?.steps || []);
  const proposalFlat = flattenFlowSteps(proposalFlow?.steps || []);
  /**
   * 扁平步骤 → id 映射（差异对齐键）。
   * @param {object} flat flattenFlowSteps 的结果
   * @returns {Map<string, object>} flattenedStepId → step
   */
  const stepsById = (flat) =>
    new Map(flat.entries.map((entry) => [entry.flattenedStepId, entry.step]));
  const currentSteps = stepsById(currentFlat);
  const proposalSteps = stepsById(proposalFlat);
  const added = new Set();
  const removed = new Set();
  const changed = new Set();
  for (const [id, step] of proposalSteps) {
    const before = currentSteps.get(id);
    if (!before) added.add(id);
    else if (proposalStepSignature(step) !== proposalStepSignature(before))
      changed.add(id);
  }
  for (const id of currentSteps.keys()) if (!proposalSteps.has(id)) removed.add(id);
  // 分组收集覆盖全部层级（嵌套组增删改名同样进变更清单；id 全 Flow 唯一）。
  /**
   * 递归收集全部层级的分组（id → group），分组增删改名以此对齐。
   * @param {object|null} flow Flow 对象
   * @returns {Map<string, object>} 分组 id → 分组步骤
   */
  const groupsOf = (flow) => {
    const map = new Map();
    /**
     * 先序遍历步骤列表收集分组（嵌套组同样进映射）。
     * @param {object[]} list 步骤列表
     * @returns {void}
     */
    const walk = (list) => {
      for (const step of list || []) {
        if (step?.kind !== "group") continue;
        map.set(step.id, step);
        walk(step.steps);
      }
    };
    walk(flow?.steps || []);
    return map;
  };
  const currentGroups = groupsOf(currentFlow);
  const proposalGroups = groupsOf(proposalFlow);
  const groupAdded = new Set();
  const groupRemoved = new Set();
  const groupChanged = new Set();
  for (const [id, group] of proposalGroups) {
    const before = currentGroups.get(id);
    if (!before) {
      groupAdded.add(id);
      continue;
    }
    if ((group.label || "") !== (before.label || "")) groupChanged.add(id);
  }
  for (const id of currentGroups.keys())
    if (!proposalGroups.has(id)) groupRemoved.add(id);
  // 组内任一步骤差异（或组被增删）→ 该组卡描黄（同 id 内容有变化）。
  /**
   * 组内任一步骤差异 → 该组记入 groupChanged（组自身没改但内容变了也要进
   * 变更清单）。
   * @param {object} flat flattenFlowSteps 的结果
   * @param {Set<string>} idSet 差异步骤 id 集合
   * @returns {void}
   */
  const markGroupChangedByStep = (flat, idSet) => {
    for (const entry of flat.entries) {
      const gid = entry.groupId;
      if (!gid || groupAdded.has(gid) || groupRemoved.has(gid) || groupChanged.has(gid))
        continue;
      if (idSet.has(entry.flattenedStepId)) groupChanged.add(gid);
    }
  };
  markGroupChangedByStep(currentFlat, new Set([...removed, ...changed]));
  markGroupChangedByStep(proposalFlat, new Set([...added, ...changed]));
  return { added, removed, changed, groupAdded, groupRemoved, groupChanged };
}

/**
 * pending 来源 → 展示文案（AI 面板决议块 tooltip 用）。
 * @param {string} source 暂存来源（takeover-repair / refine）
 * @returns {string} 中文来源文案
 */
function pendingSourceText(source) {
  return source === "takeover-repair" ? "AI 接管后自动修复" : "AI 面板 Refine";
}

/** pending 变更清单文本：相对正式版本的分组增删改名、步骤增删改（带步骤名），
 * 网关/分支变化（condition 步骤的增删改）单列。复用 computeProposalDiff 对齐。
 * @param {object|null} currentFlow 当前正式 Flow
 * @param {object|null} pendingFlow 待确认 Flow
 * @returns {string} 多行中文清单；无差异为空串
 */
function describePendingChanges(currentFlow, pendingFlow) {
  const diff = computeProposalDiff(currentFlow, pendingFlow);
  /**
   * 扁平步骤 → id 映射（清单里展示名取自这里）。
   * @param {object|null} flow Flow 对象
   * @returns {Map<string, object>} flattenedStepId → step
   */
  const flatStepsOf = (flow) =>
    new Map(
      flattenFlowSteps(flow?.steps || []).entries.map((entry) => [
        entry.flattenedStepId,
        entry.step,
      ]),
    );
  const currentSteps = flatStepsOf(currentFlow);
  const pendingSteps = flatStepsOf(pendingFlow);
  /**
   * 步骤/分组的展示名：label → kind → 兜底（id 或传入 fallback）。
   * @param {object|null} step 步骤或分组对象
   * @param {string} fallback 展示名兜底（通常是 id）
   * @returns {string} 展示名
   */
  const nameOf = (step, fallback) =>
    String(step?.label || step?.kind || fallback || "").trim() || fallback || "";
  /**
   * 递归收集全部层级的分组（同 computeProposalDiff 内的实现）。
   * @param {object|null} flow Flow 对象
   * @returns {Map<string, object>} 分组 id → 分组步骤
   */
  const groupsOf = (flow) => {
    const map = new Map();
    /**
     * 先序遍历步骤列表收集分组。
     * @param {object[]} list 步骤列表
     * @returns {void}
     */
    const walk = (list) => {
      for (const step of list || []) {
        if (step?.kind !== "group") continue;
        map.set(step.id, step);
        walk(step.steps);
      }
    };
    walk(flow?.steps || []);
    return map;
  };
  const currentGroups = groupsOf(currentFlow);
  const pendingGroups = groupsOf(pendingFlow);

  const lines = [];
  if (diff.groupAdded.size)
    lines.push(
      "新增分组：" +
        [...diff.groupAdded].map((id) => nameOf(pendingGroups.get(id), id)).join("、"),
    );
  if (diff.groupRemoved.size)
    lines.push(
      "删除分组：" +
        [...diff.groupRemoved].map((id) => nameOf(currentGroups.get(id), id)).join("、"),
    );
  const renamed = [...diff.groupChanged]
    .map((id) => {
      const before = currentGroups.get(id);
      const after = pendingGroups.get(id);
      if (!before || !after || (before.label || "") === (after.label || "")) return null;
      return `${nameOf(before, id)} → ${nameOf(after, id)}`;
    })
    .filter(Boolean);
  if (renamed.length) lines.push("分组改名：" + renamed.join("、"));

  /**
   * id 集合 → 顿号分隔的展示名串（condition 步骤剔除——网关变化单列）。
   * @param {Set<string>} ids 步骤 id 集合
   * @param {Map<string, object>} from 取展示名的步骤映射
   * @returns {string} 名称串；无条目为空串
   */
  const listNames = (ids, from) =>
    [...ids]
      .filter((id) => from.get(id)?.kind !== "condition")
      .map((id) => nameOf(from.get(id), id))
      .filter(Boolean)
      .join("、");
  if (diff.added.size) {
    const text = listNames(diff.added, pendingSteps);
    if (text) lines.push("新增步骤：" + text);
  }
  if (diff.removed.size) {
    const text = listNames(diff.removed, currentSteps);
    if (text) lines.push("删除步骤：" + text);
  }
  if (diff.changed.size) {
    const text = listNames(diff.changed, pendingSteps);
    if (text) lines.push("修改步骤：" + text);
  }
  const conditionChanges = [];
  for (const id of diff.added)
    if (pendingSteps.get(id)?.kind === "condition")
      conditionChanges.push(`新增「${nameOf(pendingSteps.get(id), id)}」`);
  for (const id of diff.removed)
    if (currentSteps.get(id)?.kind === "condition")
      conditionChanges.push(`移除「${nameOf(currentSteps.get(id), id)}」`);
  for (const id of diff.changed)
    if (pendingSteps.get(id)?.kind === "condition")
      conditionChanges.push(`调整「${nameOf(pendingSteps.get(id), id)}」`);
  if (conditionChanges.length)
    lines.push("网关/分支变化：" + conditionChanges.join("；"));
  return lines.join("\n");
}

/** Confirm：主进程校验 baseVersion → 存历史快照 → version+1 覆盖正式 Flow →
 * 清 pending 与标记。成功后重载 processFlow（Test/Process/Instruction 随之刷新）。
 * @param {object} item 目标录制项
 * @returns {Promise<void>}
 */
async function confirmPendingUpdate(item) {
  if (!item?.recordingId || item.pendingResolving) return;
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  item.pendingResolving = true;
  renderAIPanel();
  try {
    const flow = await host.flow.confirmPending({
      taskCode,
      recordingId: item.recordingId,
    });
    item.pendingUpdate = null;
    item.pendingLoaded = true;
    item.lastTakeover = null;
    item.selectedGroup = null;
    item.processFlow = null;
    item.processFlowLoaded = false;
    item.processFlowError = "";
    invalidateReferenceVariables(item);
    await hydrateProcessFlow(item);
    rebuildItemTestFlow(item);
    showFlowlinkNotice(`已确认，流程更新为 v${flow?.version ?? ""}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(`确认失败：${message}`, "warn");
    appendAIMessage(
      item,
      "assistant",
      `待确认版本未能确认：${message}\n\n若因生成后有新的修改生效，请重新发起一次生成（新的待确认版本会基于最新流程）。`,
    );
  } finally {
    item.pendingResolving = false;
    renderSummaryWorkspace();
  }
}

/** Discard：删 pending 文件与标记，流程保持当前版本。
 * @param {object} item 目标录制项
 * @returns {Promise<void>}
 */
async function discardPendingUpdate(item) {
  if (!item?.recordingId || item.pendingResolving) return;
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  item.pendingResolving = true;
  renderAIPanel();
  try {
    await host.flow.discardPending({
      taskCode,
      recordingId: item.recordingId,
    });
    item.pendingUpdate = null;
    item.pendingLoaded = true;
    showFlowlinkNotice("已丢弃待确认更新，流程保持当前版本");
  } catch (error) {
    showFlowlinkNotice(
      `丢弃失败：${error instanceof Error ? error.message : String(error)}`,
      "warn",
    );
  } finally {
    item.pendingResolving = false;
    renderSummaryWorkspace();
  }
}


  // 模块叶子。
  UI.ai.pendingUpdate = { hydratePendingUpdate, pendingSourceText, confirmPendingUpdate, discardPendingUpdate };
})(window.FlowLinkUI = window.FlowLinkUI || {});
