/**
 * Instruction 持久化管线：防抖编辑台账与落盘冲刷。
 * 
 *  * 职责边界：instructionPending 按 item.id 隔离待落盘编辑（taskCode 编辑时快照、
 *  * snapshots 供失败回滚）；mutateInstructionStep 记录快照后原地变更步骤对象；
 *  * flushInstructionEdits 防抖 500ms 经 persistProcessFlow（flow:updateSteps 校验落盘），
 *  * 失败用快照原地写回并内联报错；flushAllInstructionEdits 在抽屉/页签切换与
 *  * beforeunload 时冲刷全部未保存编辑。旧的「本地草稿伪 target 重建测试流」路径
 *  * 已删除——编辑直接读写 processFlow.steps，不破坏录制证据链。
 *  * 不负责：字段应用的语义（fields）、面板渲染与抽屉（panel）。
 *  * 循环依赖：fields 在本模块之后加载，flush 成功/失败后的行刷新经
 *  * UI.panels.instruction 命名空间在调用期取其 updateInstructionRowTexts /
 *  * restoreInstructionRows（design D5 补充）。
 *  * 主要使用方：instruction-fields.js、shared-ui/step-editor.js（bindStepEditor 转接）、
 *  * panels/process/editing.js（落盘前冲刷）、workspace/layout.js（切换时冲刷）。
 * @requires core.namespace, core.state, panels.process.graph, panels.process.model, sharedUi.notifications
 */

"use strict";

(function (UI) {
  const { appState, recordingSession } = UI.require(UI.core, "state", ["appState", "recordingSession"]);
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { flattenFlowSteps } = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);
  const { persistProcessFlow, syncProcessFlowPresentation, rebuildItemTestFlow } = UI.require(
    UI.panels.process,
    "model",
    ["persistProcessFlow", "syncProcessFlowPresentation", "rebuildItemTestFlow"],
  );
  // 先加载方持有后加载方的命名空间根（design D5 补充）。
  const instructionModules = UI.panels.instruction = UI.panels.instruction || {};

/** 按 item.id 隔离的待落盘编辑：taskCode 在编辑时快照（防切换 Flow 后落错任务）；snapshots 供失败回滚。 */
const instructionPending = new Map();

/**
 * Instruction 行当前是否可编辑：需要已水合的 processFlow 与已持久化的录制，
 * 且不在录制 / 准备 / Test 回放中（回放期间编辑会与回放前缀错位）。
 * @param {object|null} item 录制项
 * @returns {boolean} 可编辑为 true
 */
function instructionEditable(item) {
  const state = recordingSession();
  return Boolean(
    item?.processFlow &&
      item.recordingId &&
      state.stage !== "recording" &&
      state.stage !== "preparing" &&
      !item.testRunning &&
      state.playbackInFlight !== true,
  );
}

/**
 * 扁平行下标 → 展平条目与展平结果（字段管线定位步骤对象用）。
 * @param {object} item 录制项（需已有 processFlow）
 * @param {string|number} flatIndex 行的扁平下标
 * @returns {{entry: object, flat: object}|null} 条目与展平结果；越界/无 Flow 为 null
 */
function instructionStepEntry(item, flatIndex) {
  if (!item?.processFlow?.steps) return null;
  const flat = flattenFlowSteps(item.processFlow.steps);
  const entry = flat.entries[Number(flatIndex)];
  return entry ? { entry, flat } : null;
}

/**
 * 记录快照后原地变更步骤对象；返回该 item 的待落盘状态（未找到步骤时返回 null）。
 * 快照按 flattenedStepId 只记首次（编辑过程中的连续修改共享同一份回滚点）；
 * taskCode 在首次编辑时快照，防止落盘前切换 Flow 后写错任务。
 * @param {object} item 录制项
 * @param {string|number} flatIndex 行的扁平下标
 * @param {string} field 字段名（记入 edited 集合，失败回滚后定位受影响行）
 * @param {(step: object) => void} mutate 原地变更回调
 * @returns {object|null} 待落盘状态；未找到步骤为 null
 */
function mutateInstructionStep(item, flatIndex, field, mutate) {
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return null;
  const { entry } = found;
  const key = entry.flattenedStepId;
  let state = instructionPending.get(item.id);
  if (!state) {
    state = {
      timer: 0,
      taskCode: appState.currentFlow?.code || appState.activeFlowKey,
      snapshots: new Map(),
      fields: new Map(),
    };
    instructionPending.set(item.id, state);
  }
  if (!state.snapshots.has(key))
    state.snapshots.set(key, structuredClone(entry.step));
  mutate(entry.step);
  const edited = state.fields.get(key) || new Set();
  edited.add(field);
  state.fields.set(key, edited);
  return state;
}

/**
 * 重置该 item 的 500ms 防抖计时（连续输入只保留最后一次）。
 * @param {object} item 录制项
 * @returns {void}
 */
function scheduleInstructionPersist(item) {
  const state = instructionPending.get(item.id);
  if (!state) return;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => void flushInstructionEdits(item), 500);
}

/**
 * 冲刷该 item 的全部待落盘编辑：经 persistProcessFlow（flow:updateSteps 校验落盘）
 * 成功后刷新行文本；失败用快照原地写回步骤对象（引用不变，派生视图持有同一
 * 对象）、恢复展示并由 fields 恢复行显示与内联报错。
 * @param {object} item 录制项
 * @returns {Promise<void>}
 */
async function flushInstructionEdits(item) {
  const state = instructionPending.get(item?.id);
  if (!state) return;
  clearTimeout(state.timer);
  instructionPending.delete(item.id);
  try {
    await persistProcessFlow(item, state.taskCode);
    instructionModules.fields.updateInstructionRowTexts(item);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    item.processFlowError = message;
    // 快照原地写回步骤对象（引用不变，testFlowSteps 等派生持有同一对象）。
    const flat = flattenFlowSteps(item.processFlow.steps);
    for (const [key, snapshot] of state.snapshots) {
      const entry = flat.entries.find((e) => e.flattenedStepId === key);
      if (!entry) continue;
      for (const name of Object.keys(entry.step)) delete entry.step[name];
      Object.assign(entry.step, snapshot);
    }
    syncProcessFlowPresentation(item);
    void rebuildItemTestFlow(item);
    instructionModules.fields.restoreInstructionRows(item, state, message);
    showFlowlinkNotice("保存步骤修改失败：" + message, "warn");
  }
}


/**
 * 冲刷全部 item 的未保存编辑：页签切换、抽屉关闭与 beforeunload 时调用，
 * 防止防抖中的编辑丢失。台账里找不到对应 item 的孤儿条目直接清除。
 * @returns {void}
 */
function flushAllInstructionEdits() {
  const state = recordingSession();
  for (const id of [...instructionPending.keys()]) {
    const item = state.items.find((entry) => entry.id === id);
    if (item) void flushInstructionEdits(item);
    else instructionPending.delete(id);
  }
}
window.addEventListener("beforeunload", flushAllInstructionEdits);

  // Instruction 域的模块叶子（目录级命名空间 UI.panels.instruction 由 persist 创建）。
  UI.panels.instruction.instructionPersist = { instructionPending, instructionEditable, instructionStepEntry, mutateInstructionStep, scheduleInstructionPersist, flushInstructionEdits, flushAllInstructionEdits };
})(window.FlowLinkUI = window.FlowLinkUI || {});
