/**
 * Instruction 字段管线：行文本刷新、编辑应用与步骤级动作。
 * 
 *  * 职责边界：applyInstructionFieldEdit / instructionInputValue /
 *  * applyInstructionFieldValue 把输入框改动写进步骤对象（防抖落盘经 persist）；
 *  * rebuildStepAssertion / rebuildStepExpect 按行状态重建断言与期望；
 *  * updateInstructionRowTexts 落盘成功后原地刷新行文本；restoreInstructionRows /
 *  * showInstructionRowError 处理失败回滚与行内报错；toggleInstructionExecution、
 *  * moveInstructionStep、deleteInstructionStep 是步骤级动作（执行方式切换、
 *  * 上下移、删除，均走校验落盘，失败回滚）。
 *  * 不负责：面板与抽屉渲染（panel）、防抖台账（persist）。
 *  * 主要使用方：instruction-panel.js、shared-ui/step-editor.js（经命名空间调用期取用）。
 * @requires core.namespace, core.dom, core.state, panels.instruction.instructionPersist, panels.process.graph, panels.process.model, sharedUi.notifications, workspace.layout, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { currentAssistantItem } = UI.require(UI.core, "state", ["currentAssistantItem"]);
  const { processStepLabel, executableFlowSteps } = UI.require(UI.workspace, "stepFormat", [
    "processStepLabel",
    "executableFlowSteps",
  ]);
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const { flattenFlowSteps } = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);
  const {
    ensureProcessGroups,
    parentListForFlatId,
    persistProcessFlow,
    syncProcessFlowPresentation,
    rebuildItemTestFlow,
    clearDanglingBranchRefs,
  } = UI.require(UI.panels.process, "model", [
    "ensureProcessGroups",
    "parentListForFlatId",
    "persistProcessFlow",
    "syncProcessFlowPresentation",
    "rebuildItemTestFlow",
    "clearDanglingBranchRefs",
  ]);
  const { instructionEditable, instructionStepEntry, mutateInstructionStep, scheduleInstructionPersist, flushInstructionEdits } = UI.require(
    UI.panels.instruction,
    "instructionPersist",
    ["instructionEditable", "instructionStepEntry", "mutateInstructionStep", "scheduleInstructionPersist", "flushInstructionEdits"],
  );
  // 先加载方持有后加载方的命名空间根（design D5 补充）：panel 在本模块之后加载，
  // 行刷新里的抽屉重建经它在调用期取用。
  const instructionModules = UI.panels.instruction = UI.panels.instruction || {};
/** 落盘成功后原地刷新行文本（不整页重渲染，避免打断正在进行的输入）。 */
function updateInstructionRowTexts(item) {
  if (currentAssistantItem() !== item || item.resultTab !== "Instruction") return;
  const panel = byId("summaryResultPanel");
  if (!panel) return;
  const flat = flattenFlowSteps(item.processFlow?.steps || []);
  const groups = ensureProcessGroups(item);
  panel.querySelectorAll(".instruction-step").forEach((row) => {
    const entry = flat.entries[Number(row.dataset.stepIndex)];
    if (!entry) return;
    row.querySelector(".step-row-text").textContent = processStepLabel(
      entry.step,
      entry.index,
      groups,
    );
    row.classList.remove("is-dirty");
    const error = row.querySelector(".instruction-step-error");
    if (error) {
      error.hidden = true;
      error.textContent = "";
    }
  });
}

/** 落盘失败后：恢复受影响行的文本与抽屉输入框，并显示行内错误。 */
function restoreInstructionRows(item, state, message) {
  if (currentAssistantItem() !== item || item.resultTab !== "Instruction") return;
  const panel = byId("summaryResultPanel");
  if (!panel) return;
  const flat = flattenFlowSteps(item.processFlow.steps);
  const groups = ensureProcessGroups(item);
  for (const key of state.fields.keys()) {
    const index = flat.entries.find((e) => e.flattenedStepId === key)?.index;
    if (index === undefined) continue;
    const row = panel.querySelector(
      `.instruction-step[data-step-index="${index}"]`,
    );
    const entry = flat.entries[index];
    if (!row || !entry) continue;
    row.querySelector(".step-row-text").textContent = processStepLabel(
      entry.step,
      index,
      groups,
    );
    row.classList.remove("is-dirty");
    const fields = row.querySelector(".step-detail-fields");
    if (fields.dataset.built)
      instructionModules.instructionPanel.renderInstructionDrawer(fields, item, entry, flat);
    showInstructionRowError(row, "保存失败，已还原编辑前内容：" + message);
  }
}

function showInstructionRowError(row, message) {
  const error = row?.querySelector(".instruction-step-error");
  if (!error) return;
  error.hidden = false;
  error.textContent = message;
}

/** 输入事件入口：把输入框的值写入步骤对象并安排防抖落盘。 */
function applyInstructionFieldEdit(input) {
  const row = input.closest(".instruction-step");
  const item = currentAssistantItem();
  if (!row || !instructionEditable(item)) return;
  const error = row.querySelector(".instruction-step-error");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  const field = input.dataset.stepField;
  const state = mutateInstructionStep(
    item,
    Number(row.dataset.stepIndex),
    field,
    (step) => {
      applyInstructionFieldValue(step, field, row, item);
    },
  );
  if (!state) return;
  row.classList.add("is-dirty");
  scheduleInstructionPersist(item);
}

function instructionInputValue(row, field) {
  const first = row.querySelector(`[data-step-field="${field}"]`);
  if (!first) return "";
  if (first.type === "checkbox") {
    if (field === "modifiers")
      return [...row.querySelectorAll('[data-step-field="modifiers"]')]
        .filter((box) => box.checked)
        .map((box) => box.value);
    return first.checked;
  }
  return first.value;
}

/** 字段 → 步骤对象的写入规则。UI 只做基本类型约束；跨字段契约由 flow:updateSteps 的 parseFlow 校验兜底。 */
function applyInstructionFieldValue(step, field, row, item) {
  const raw = instructionInputValue(row, field);
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  const trimmed = text.trim();
  const intOr = (value, fallback) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? n : fallback;
  };
  switch (field) {
    case "label":
      if (trimmed) step.label = trimmed;
      else delete step.label;
      break;
    case "url":
      if (trimmed) step.url = trimmed;
      else if (step.kind !== "navigate") delete step.url;
      break;
    case "value":
      step.value = text;
      break;
    case "valueLines": {
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length) step.value = lines.length > 1 ? lines : lines[0];
      break;
    }
    case "files": {
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length) step.files = lines;
      break;
    }
    case "clear":
      step.clear = raw === true;
      break;
    case "key":
      if (trimmed) step.key = trimmed;
      break;
    case "modifiers":
      if (Array.isArray(raw) && raw.length) step.modifiers = raw;
      else delete step.modifiers;
      break;
    case "button":
      step.button = ["left", "right", "middle"].includes(text)
        ? text
        : "left";
      break;
    case "clickCount": {
      const n = intOr(text, 1);
      if (n >= 1 && n <= 3) step.clickCount = n;
      break;
    }
    case "timeout":
      if (!trimmed) delete step.timeout;
      else {
        const n = intOr(text, 0);
        if (n > 0) step.timeout = n;
      }
      break;
    case "isOptional":
      if (raw === true) step.isOptional = true;
      else delete step.isOptional;
      break;
    case "execution":
      if (text === "manual") step.execution = "manual";
      else delete step.execution;
      break;
    case "waitCondition":
      if (
        ["element", "networkIdle", "timeout", "userOperation"].includes(text)
      ) {
        step.condition = text;
        if (text !== "timeout") delete step.ms;
        if (text !== "userOperation") delete step.prompt;
      }
      break;
    case "ms":
      if (!trimmed) delete step.ms;
      else {
        const n = intOr(text, -1);
        if (n >= 0) step.ms = n;
      }
      break;
    case "prompt":
      if (trimmed) step.prompt = trimmed;
      else delete step.prompt;
      break;
    case "dialogAction":
      step.action = text === "dismiss" ? "dismiss" : "accept";
      break;
    case "dialogPromptText":
      if (trimmed) step.promptText = trimmed;
      else delete step.promptText;
      break;
    case "tabIndex":
      if (!trimmed) {
        if (step.kind === "closeTab") delete step.index;
        break;
      }
      {
        const n = intOr(text, -1);
        if (n >= 0) step.index = n;
      }
      break;
    case "into":
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) step.into = trimmed;
      break;
    case "prop":
      if (["text", "value", "attr"].includes(text)) {
        step.prop = text;
        if (text !== "attr") delete step.attr;
      }
      break;
    case "attr":
      if (trimmed && step.prop === "attr") step.attr = trimmed;
      else delete step.attr;
      break;
    case "scrollTo":
      if (text === "top" || text === "bottom") step.to = text;
      else delete step.to;
      break;
    case "deltaX":
    case "deltaY": {
      const x = String(instructionInputValue(row, "deltaX") ?? "").trim();
      const y = String(instructionInputValue(row, "deltaY") ?? "").trim();
      if (!x && !y) delete step.delta;
      else {
        const delta = {};
        if (x) delta.x = intOr(x, 0);
        if (y) delta.y = intOr(y, 0);
        step.delta = delta;
      }
      break;
    }
    case "settleNetworkIdle":
    case "settleDomQuietMs":
    case "settleMaxMs": {
      const networkIdle =
        instructionInputValue(row, "settleNetworkIdle") === true;
      const domText = String(
        instructionInputValue(row, "settleDomQuietMs") ?? "",
      ).trim();
      const maxText = String(
        instructionInputValue(row, "settleMaxMs") ?? "",
      ).trim();
      const next = {};
      if (networkIdle) next.networkIdle = true;
      if (domText) {
        const n = intOr(domText, 0);
        if (n >= 100 && n <= 5000) next.domQuietMs = n;
      }
      if (maxText) {
        const n = intOr(maxText, 0);
        if (n >= 500 && n <= 30000) next.maxMs = n;
      }
      if (Object.keys(next).length) step.settle = next;
      else delete step.settle;
      break;
    }
    case "assertionKind":
    case "assertionEquals":
    case "assertionContains":
      rebuildStepAssertion(step, row);
      break;
    case "expectKind":
    case "expectParam":
      rebuildStepExpect(step, row);
      break;
    case "trueStepId":
      if (text) step.trueStepId = text;
      else delete step.trueStepId;
      break;
    case "falseStepId":
      if (text) step.falseStepId = text;
      else delete step.falseStepId;
      break;
    case "targetRef": {
      const flat = flattenFlowSteps(item.processFlow.steps);
      const source = text !== "" ? flat.steps[Number(text)] : undefined;
      if (source?.target) step.target = structuredClone(source.target);
      break;
    }
  }
}

/** 断言三元组（类型 + 期望值 + 包含文本）→ step.assertion；缺必需值时保持原值不动。 */
function rebuildStepAssertion(step, row) {
  const kind = String(instructionInputValue(row, "assertionKind") ?? "");
  if (!kind) {
    delete step.assertion;
    return;
  }
  const equals = String(
    instructionInputValue(row, "assertionEquals") ?? "",
  ).trim();
  const contains = String(
    instructionInputValue(row, "assertionContains") ?? "",
  ).trim();
  if (kind === "text") {
    const assertion = { kind: "text" };
    if (equals) assertion.equals = equals;
    if (contains) assertion.contains = contains;
    step.assertion = assertion;
  } else if (kind === "value") {
    if (equals) step.assertion = { kind: "value", equals };
  } else if (kind === "count") {
    const n = Math.round(Number(equals));
    if (Number.isInteger(n) && n >= 0)
      step.assertion = { kind: "count", equals: n };
  } else if (kind === "visible" || kind === "hidden") {
    step.assertion = { kind };
  }
}

/** 期望结果（类型 + 参数）→ step.expect；元素类期望复用步骤自身的元素证据。 */
function rebuildStepExpect(step, row) {
  const kind = String(instructionInputValue(row, "expectKind") ?? "");
  if (!kind) {
    delete step.expect;
    return;
  }
  const param = String(
    instructionInputValue(row, "expectParam") ?? "",
  ).trim();
  if (kind === "urlChange") {
    if (param) step.expect = { kind: "urlChange", pattern: param };
  } else if (kind === "domSignature") {
    if (param) step.expect = { kind: "domSignature", hash: param };
  } else if (kind === "download") {
    step.expect = param
      ? { kind: "download", filenamePattern: param }
      : { kind: "download" };
  } else if (kind === "textChange") {
    const target =
      step.expect?.kind === "textChange" ? step.expect.target : step.target;
    if (param && target)
      step.expect = {
        kind: "textChange",
        target: structuredClone(target),
        to: param,
      };
  } else if (kind === "elementVisible" || kind === "elementHidden") {
    const target =
      step.expect?.kind === kind ? step.expect.target : step.target;
    if (target)
      step.expect = { kind, target: structuredClone(target) };
  }
}
async function toggleInstructionExecution(item, flatIndex) {
  // 先落盘防抖中的编辑：flush 成功会以服务端返回的 steps 替换引用，
  // 步骤查找必须在 flush 之后做。
  await flushInstructionEdits(item);
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return;
  const step = found.entry.step;
  if (["wait", "assert", "condition"].includes(step.kind)) return;
  const snapshot = structuredClone(item.processFlow.steps);
  if (step.execution === "manual") delete step.execution;
  else step.execution = "manual";
  try {
    await persistProcessFlow(item);
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlow = { ...item.processFlow, steps: snapshot };
    item.processFlowError =
      error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(
      "切换执行方式失败：" + item.processFlowError,
      "warn",
    );
    renderSummaryWorkspace();
  }
}

/** 组内上移/下移：condition 始终保持组尾（schema 契约）。失败还原并提示。 */
async function moveInstructionStep(item, flatIndex, delta) {
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return;
  await flushInstructionEdits(item); // 先落盘防抖中的编辑，避免结构变更与回滚快照交叉
  const { entry } = found;
  // 组内上移/下移：在直接父列表内换位（嵌套任意层级；condition 始终保持组尾）。
  const located = parentListForFlatId(
    item.processFlow.steps,
    entry.flattenedStepId,
  );
  if (!located) return;
  const list = located.list;
  const index = list.indexOf(entry.step);
  const target = index + delta;
  if (
    target < 0 ||
    target >= list.length ||
    entry.step.kind === "condition" ||
    list[target]?.kind === "condition"
  )
    return;
  const snapshot = structuredClone(item.processFlow.steps);
  const [moved] = list.splice(index, 1);
  list.splice(target, 0, moved);
  try {
    await persistProcessFlow(item);
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlow = { ...item.processFlow, steps: snapshot };
    syncProcessFlowPresentation(item);
    void rebuildItemTestFlow(item);
    item.processFlowError =
      error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(
      "移动步骤失败：" + item.processFlowError,
      "warn",
    );
    renderSummaryWorkspace();
  }
}

/** 快操作：直接删除步骤（不加确认）。删空所在组时连同空组删除，并清理
 * 指向被删步骤的 condition true/false 引用改为缺省（顺序继续，与
 * deleteProcessGroup 同款清理）；
 * 唯一组的最后一步不允许删（契约要求 Flow 至少保留一个组），保存失败用
 * 快照回滚并提示。 */
async function deleteInstructionStep(item, flatIndex) {
  // flush 成功会以服务端返回的 steps 替换引用，之后的查找都必须在 flush 之后做。
  await flushInstructionEdits(item);
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return;
  const { entry } = found;
  const steps = item.processFlow.steps;
  const located = parentListForFlatId(steps, entry.flattenedStepId);
  if (!located) return;
  const { list: parentList, chain } = located;
  // 契约：Flow 必须至少保留一个可执行步骤（嵌套下按全量叶数判断）。
  if (executableFlowSteps(steps).length <= 1) {
    showFlowlinkNotice("流程至少需要保留一个步骤，无法删除。", "warn");
    return;
  }
  const groupView = ensureProcessGroups(item).find((g) => g.id === entry.groupId);
  const numberLabel =
    groupView?.numbering?.get(entry.step.id) ||
    (groupView
      ? groupView.number + "-" + String(entry.index - groupView.start + 1).padStart(2, "0")
      : "步骤");
  const snapshot = structuredClone(steps);
  const removedIds = new Set(entry.step.id ? [entry.step.id] : []);
  parentList.splice(parentList.indexOf(entry.step), 1);
  // 删空组连带：自直接父组向上移除因此变空的祖先组（收集其内步骤 id 已含于上）。
  let removedGroupName = "";
  for (let i = chain.length - 1; i >= 0; i--) {
    const ancestor = chain[i];
    if ((ancestor.steps || []).length) break;
    const holder = i === 0 ? steps : chain[i - 1].steps;
    const at = holder.indexOf(ancestor);
    if (at >= 0) {
      holder.splice(at, 1);
      removedIds.add(ancestor.id);
      if (!removedGroupName) removedGroupName = ancestor.label || ancestor.id;
    }
  }
  clearDanglingBranchRefs(steps, removedIds);
  item.instructionStepOpen = item.instructionStepOpen.filter(
    (value) => value !== entry.flattenedStepId,
  );
  try {
    await persistProcessFlow(item);
    showFlowlinkNotice(
      removedGroupName
        ? "已删除步骤 " + numberLabel + "，所在空组已一并删除。"
        : "已删除步骤 " + numberLabel + "。",
    );
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlow = { ...item.processFlow, steps: snapshot };
    syncProcessFlowPresentation(item);
    void rebuildItemTestFlow(item);
    item.processFlowError =
      error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(
      "删除步骤失败：" + item.processFlowError,
      "warn",
    );
    renderSummaryWorkspace();
  }
}

  // Instruction 域的模块叶子（目录级命名空间 UI.panels.instruction 由 persist 创建）。
  UI.panels.instruction.instructionFields = { updateInstructionRowTexts, restoreInstructionRows, showInstructionRowError, applyInstructionFieldEdit, instructionInputValue, applyInstructionFieldValue, rebuildStepAssertion, rebuildStepExpect, toggleInstructionExecution, moveInstructionStep, deleteInstructionStep };
})(window.FlowLinkUI = window.FlowLinkUI || {});
