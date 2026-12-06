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

function mentionCandidates(query) {
  const state = recordingSession();
  const q = String(query || "").toLowerCase();
  return (state.items || [])
    .filter((item) => item.name && (!q || String(item.name).toLowerCase().includes(q)))
    .slice(0, 8);
}

function mentionQueryAtCaret(input) {
  if (!input) return null;
  const caret = input.selectionStart ?? input.value.length;
  if (caret !== input.selectionEnd) return null;
  const before = input.value.slice(0, caret);
  const match = before.match(/(^|\s)@([\w.\-À-ɏ㐀-鿿]*)$/u);
  if (!match) return null;
  return { tokenStart: caret - match[2].length - 1, query: match[2], caret };
}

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
