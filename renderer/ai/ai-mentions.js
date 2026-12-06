/**
 * AI 聊天的 @ 提及：候选计算、选择器 UI 与文档级事件绑定。
 * 
 *  * 职责边界：mentionQueryAtCaret 从输入框光标处解析 @ 前缀；mentionCandidates
 *  * 按当前会话的录制项生成候选；mentionOptionNode 渲染选项行；updateMentionPicker
 *  * 维护选择器的开合与键盘焦点；chooseMention 把选中项写回输入框并触发重渲染。
 *  * 不负责：聊天消息的追加与审计（ai-pane）。
 *  * 主要使用方：ai-pane.js（渲染与事件接线，经命名空间在调用期取用）。
 * @requires core.namespace, ai.aiPane, core.dom, core.state
 */

"use strict";

(function (UI) {
  const { rowTemplate, byId } = UI.require(UI.core, "dom", ["rowTemplate", "byId"]);
  const { recordingSession } = UI.require(UI.core, "state", ["recordingSession"]);
  const { setAssistantDraft, currentAssistantContext, renderAIPanel } = UI.require(UI.ai, "aiPane", [
    "setAssistantDraft",
    "currentAssistantContext",
    "renderAIPanel",
  ]);
const mentionPickerState = { open: false, items: [], active: 0, tokenStart: 0, caret: 0 };

/**
 * 按查询串过滤当前会话的录制项为 @ 候选（无查询给全部，小写包含匹配，最多 8 条）。
 * @param {string} query @ 后的已输入文本
 * @returns {object[]} 候选录制项数组
 */
function mentionCandidates(query) {
  const state = recordingSession();
  const q = String(query || "").toLowerCase();
  return (state.items || [])
    .filter((item) => item.name && (!q || String(item.name).toLowerCase().includes(q)))
    .slice(0, 8);
}

/**
 * 从输入框光标处解析 @ 提及前缀：光标前紧邻 `(^|\s)@词` 即命中。
 * 选区非折叠（selectionStart ≠ selectionEnd）时返回 null——用户在拖选时不该弹候选。
 * @param {HTMLTextAreaElement|null} input 聊天输入框
 * @returns {{tokenStart: number, query: string, caret: number}|null} 命中信息；未命中为 null
 */
function mentionQueryAtCaret(input) {
  if (!input) return null;
  const caret = input.selectionStart ?? input.value.length;
  if (caret !== input.selectionEnd) return null;
  const before = input.value.slice(0, caret);
  const match = before.match(/(^|\s)@([\w.\-À-ɏ㐀-鿿]*)$/u);
  if (!match) return null;
  return { tokenStart: caret - match[2].length - 1, query: match[2], caret };
}

/**
 * 渲染单条 @ 候选行（mentionOptionTemplate）：名称 + Refined/Record 徽章，
 * 高亮态取 mentionPickerState.active。
 * @param {object} item 候选录制项
 * @param {number} index 候选序号（写进 data-mention-index 供点击命中）
 * @returns {Element} 候选行节点（未挂载）
 */
function mentionOptionNode(item, index) {
  const option = rowTemplate("mentionOptionTemplate").cloneNode(true);
  const active = index === mentionPickerState.active;
  option.classList.toggle("active", active);
  option.dataset.mentionIndex = index;
  option.setAttribute("aria-selected", String(active));
  option.querySelector(".mention-name").textContent = item.name;
  const badge = item.summary ? "Refined" : item.recorded ? "Record" : "";
  option.querySelector(".mention-badge.refined").hidden = badge !== "Refined";
  option.querySelector(".mention-badge.record").hidden = badge !== "Record";
  return option;
}

/**
 * 维护 @ 选择器开合与候选：按光标处查询刷新候选列表，键盘焦点重置到首项；
 * 无命中即收起。每次输入事件调用。
 * @param {HTMLTextAreaElement} input 聊天输入框
 * @returns {void}
 */
function updateMentionPicker(input) {
  const picker = byId("mentionPicker");
  if (!picker) return;
  const at = mentionQueryAtCaret(input);
  const items = at ? mentionCandidates(at.query) : [];
  mentionPickerState.open = items.length > 0;
  mentionPickerState.items = items;
  mentionPickerState.active = 0;
  if (at) {
    mentionPickerState.tokenStart = at.tokenStart;
    mentionPickerState.caret = at.caret;
  }
  picker.hidden = !mentionPickerState.open;
  if (mentionPickerState.open) {
    picker.replaceChildren(
      ...items.map((item, index) => mentionOptionNode(item, index)),
    );
    picker.setAttribute("aria-expanded", "true");
  } else {
    picker.replaceChildren();
    picker.setAttribute("aria-expanded", "false");
  }
}

/**
 * 收起 @ 选择器并清空候选状态（选中候选、Esc、面板重渲染都会走到）。
 * @returns {void}
 */
function closeMentionPicker() {
  mentionPickerState.open = false;
  mentionPickerState.items = [];
  mentionPickerState.active = 0;
  const picker = byId("mentionPicker");
  if (picker) {
    picker.hidden = true;
    picker.replaceChildren();
    picker.setAttribute("aria-expanded", "false");
  }
}

/**
 * 选中候选：录制 id 进 aiAttachments（去重），从输入框删除 @ 词元，
 * 关选择器、重渲染并把光标恢复到删除处（便于继续输入）。
 * @param {object} item 被选中的录制项
 * @returns {void}
 */
function chooseMention(item) {
  const state = recordingSession();
  const id = item.recordingId || item.id;
  state.aiAttachments ??= [];
  if (!state.aiAttachments.includes(id)) state.aiAttachments.push(id);
  const input = byId("assistantInput");
  if (input) {
    input.value = input.value.slice(0, mentionPickerState.tokenStart) + input.value.slice(mentionPickerState.caret);
    setAssistantDraft(currentAssistantContext(), input.value);
  }
  const caret = mentionPickerState.tokenStart;
  closeMentionPicker();
  renderAIPanel();
  const restored = byId("assistantInput");
  if (restored) {
    restored.focus();
    try {
      restored.setSelectionRange(caret, caret);
    } catch {
      /* textarea 支持.setSelectionRange；防御性忽略 */
    }
  }
}

/**
 * 绑定选择器的点击选择：picker DOM 随面板重建，renderAIPanel 每次渲染后
 * 调用，用 onclick 覆盖绑定，不产生重复监听。
 * @returns {void}
 */
function bindMentionPicker() {
  const picker = byId("mentionPicker");
  if (!picker) return;
  picker.onclick = (e) => {
    const option = e.target.closest("[data-mention-index]");
    if (!option) return;
    const item = mentionPickerState.items[Number(option.dataset.mentionIndex)];
    if (item) chooseMention(item);
  };
}


  // 模块叶子。
  UI.ai.aiMentions = { mentionCandidates, mentionQueryAtCaret, mentionOptionNode, updateMentionPicker, closeMentionPicker, chooseMention, bindMentionPicker };
})(window.FlowLinkUI = window.FlowLinkUI || {});
