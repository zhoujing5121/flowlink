/**
 * AI 面板：聊天区、快捷动作挂载点、pending 决议块的渲染与发送/停止接线。
 * 
 *  * 职责边界：renderAIPanel 是 AI 面板的编排渲染（进度分组、Refine 表单与 chips、
 *  * pending Confirm / Discard、附件 chips、@ 提及接线），每次渲染末尾发出
 *  * workspace:rendered；ensureAssistantData 保证录制项的聊天草稿结构；
 *  * appendAIMessage / logAiChat 负责消息追加与审计落盘；submitAssistantMessage
 *  * 接线发送按钮（运行中变为停止）；prewarmPiOnce 在面板首开时预热 Pi 会话。
 *  * 不负责：快捷动作的语义（ai-quick-actions）、建议与合并管线（ai-advice /
 *  * ai-generation）、@ 提及候选（ai-mentions）、pending 差异计算与决议（pending-update）。
 *  * 循环依赖：pane 是 ai/ 的第一个模块，兄弟模块在其后加载——pane 对它们的调用
 *  * 经 UI.ai 根在调用期取属性（design D5 补充）；兄弟模块则加载期 require pane。
 *  * 主要使用方：workspace/layout.js 与 recording/recording-list.js（渲染触发，
 *  * 经命名空间调用期取用）、panels/test（AI 接管消息转接）。
 * @requires core.namespace, core.dom, core.state, host, panels.process.model, panels.test.runController, panels.test.testPanel, recording.groupRecording, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate, escapeHTML, setIconHidden } = UI.require(UI.core, "dom", [
    "byId",
    "rowTemplate",
    "escapeHTML",
    "setIconHidden",
  ]);
  const { appState, recordingSession, currentAssistantItem } = UI.require(UI.core, "state", [
    "appState",
    "recordingSession",
    "currentAssistantItem",
  ]);
  const { renderSummaryWorkspace, bindAssistantResize } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace", "bindAssistantResize"]);
  const { ensureProcessGroups } = UI.require(UI.panels.process, "model", ["ensureProcessGroups"]);
  const { beginGroupRecording } = UI.require(UI.recording, "groupRecording", ["beginGroupRecording"]);
  const { testProgressGroups, testStepNode, testGroupStatus } = UI.require(UI.panels.test, "testPanel", [
    "testProgressGroups",
    "testStepNode",
    "testGroupStatus",
  ]);
  const { runAiAssistedTest, stopFlowlinkTest } = UI.require(UI.panels.test, "runController", [
    "runAiAssistedTest",
    "stopFlowlinkTest",
  ]);
  const host = UI.require(UI, "host");
  // ai-pane 是 ai/ 目录的第一个模块：创建目录命名空间根；对兄弟模块（快捷动作、
  // 提及、建议、pending）的调用发生在渲染/事件运行期，经根取属性（design D5 补充）。
  const aiModules = UI.ai = UI.ai || {};
/**
 * 当前 AI 会话上下文项：聚焦项已分析（有流程材料）用聚焦项，否则回退操作
 * 指南（guideAssistant）——分析前的提问挂在指南会话里。
 * @returns {object} 会话上下文录制项
 */
function currentAssistantContext() {
  const item = currentAssistantItem();
  return item?.analyzed ? item : recordingSession().guideAssistant;
}

/**
 * 保证录制项的会话数据结构（messages/draft）：按「项 id + 是否 Test 页」
 * 分键，Test 页对话独立（回放诊断等消息不与其他页互通）；仅首个非 Test
 * 对话继承项上遗留的 chat（chatScopeClaimed 防重复领取）。返回的会话对象
 * 同时回写 item.chat / item.chatDraft 引用，其余模块直读 item 即可。
 * @param {object} item 录制项或指南项
 * @returns {object} 会话数据（{messages, draft}）
 */
function ensureAssistantData(item) {
  const state = recordingSession();
  state.aiConversations ??= new Map();
  // Replay（Test）标签页使用独立对话：录制项的聊天按标签页拆分，
  // Replay 中的消息（如回放诊断）不与其他标签页的对话互通。
  const replay = item !== state.guideAssistant && item?.resultTab === "Test";
  const key =
    (item === state.guideAssistant
      ? "guide"
      : String(item.recordingId || item.id || "current")) +
    (replay ? "-replay" : "");
  let conversation = state.aiConversations.get(key);
  if (!conversation) {
    // 仅首个对话继承 item 上已有的聊天；其余标签页从空白开始，避免共享同一数组。
    const inherit = !replay && !item.chatScopeClaimed;
    item.chatScopeClaimed = true;
    conversation = {
      messages: inherit && Array.isArray(item.chat) ? item.chat : [],
      draft:
        inherit && typeof item.chatDraft === "string" ? item.chatDraft : "",
    };
    state.aiConversations.set(key, conversation);
  }
  item.steps ??= [];
  item.chat = conversation.messages;
  item.chatDraft = conversation.draft;
  return conversation;
}

/**
 * 写聊天草稿：会话对象与 item 双写（会话是真源，item.chatDraft 供渲染直读）。
 * @param {object} item 录制项或指南项
 * @param {string} draft 草稿文本
 * @returns {void}
 */
function setAssistantDraft(item, draft) {
  const conversation = ensureAssistantData(item);
  conversation.draft = draft;
  item.chatDraft = draft;
}

/**
 * 附件 id 列表 → 录制项数组：显式传入 id 时按传入解析，否则取会话的
 * aiAttachments；去重并剔除已不存在的项。
 * @param {string[]|null} [ids] 附件 id 列表（缺省读 state.aiAttachments）
 * @returns {object[]} 附件对应的录制项
 */
function aiAttachmentItems(ids) {
  const state = recordingSession();
  const list = Array.isArray(ids) ? ids : state.aiAttachments || [];
  const resolved = [];
  for (const id of list) {
    const item = (state.items || []).find((entry) => (entry.recordingId || entry.id) === id);
    if (item && !resolved.includes(item)) resolved.push(item);
  }
  return resolved;
}

/**
 * 渲染输入框下方的附件 chips（@名称 + 移除按钮）；无附件隐藏容器。
 * @returns {void}
 */
function renderAttachmentChips() {
  const state = recordingSession();
  const box = byId("assistantAttachments");
  if (!box) return;
  const items = aiAttachmentItems();
  box.replaceChildren(
    ...items.map((item) => {
      const chip = rowTemplate("attachmentChipTemplate").cloneNode(true);
      chip.querySelector("[data-chip-name]").textContent = "@" + item.name;
      const remove = chip.querySelector("[data-attachment-remove]");
      remove.dataset.attachmentRemove = item.recordingId || item.id;
      remove.setAttribute(
        "aria-label",
        "Remove attachment " + item.name,
      );
      return chip;
    }),
  );
  box.hidden = items.length === 0;
  box.onclick = (e) => {
    const remove = e.target.closest("[data-attachment-remove]");
    if (!remove) return;
    state.aiAttachments = (state.aiAttachments || []).filter((id) => id !== remove.dataset.attachmentRemove);
    renderAttachmentChips();
  };
}

let aiPrewarmFired = false;
/**
 * AI 面板一打开就请求主进程预热 Pi（SDK 导入 + 运行时缓存）；只发一次，
 * 之后的首条消息只剩会话创建与网络往返。
 * @returns {void}
 */
function prewarmPiOnce() {
  if (aiPrewarmFired) return;
  aiPrewarmFired = true;
  host.ai?.prewarm?.().catch(() => {});
}

/**
 * AI 面板的编排渲染：开合与聚焦态、Refine 表单（DOM 只建一次，勾选态存
 * state）、pending 决议块、Test 步骤进度/失败快捷块、聊天区重建与发送键
 * 三态（发送 / Stop test / Stop generation）、输入与键盘事件接线。每次渲染
 * 末尾发 workspace:rendered；面板关闭时只同步容器显隐后即返回。
 * @returns {void}
 */
function renderAIPanel() {
  // 分析后助手上下文关联到具体录制项，分析前则关联到操作指南。
  // 是否显示由当前 Design 标签页和 aiOpen 状态共同决定。
  const state = recordingSession(),
    recording = currentAssistantItem(),
    item = currentAssistantContext(),
    testTab = recording?.resultTab === "Test",
    open = appState.drawerView === "Design" && state.aiOpen;
  // refine-options 是一次性模式：面板关闭或 refine 来源快照丢失时还原为普通面板。
  if (state.aiMode === "refine-options" && (!open || !state.aiRefineSources?.length))
    state.aiMode = undefined;
  const refineOptions = state.aiMode === "refine-options";
  if (!refineOptions && state.aiRefineFormBuilt) {
    // 离开 refine 模式即丢弃表单痕迹，下次进入重新构建（勾选态同步清空）。
    state.aiRefineFormBuilt = false;
    state.aiRefinePresetIndices = [];
  }
  // 快捷菜单状态位：切页/切换工作流（上下文键变化）时复位，
  // merge/generate/optimize 只由 Refine 按钮触发出现。
  const menuContext = `${recording?.id || ""}|${state.view || ""}|${recording?.resultTab || ""}`;
  if (state.refineMenuContext !== menuContext) {
    state.refineMenuContext = menuContext;
    state.refineMenuOpen = false;
  }
  byId("drawer").classList.toggle("ai-open", !!open);
  byId("recordingAssistant").hidden = !open;
  byId("aiToggle")?.setAttribute("aria-expanded", String(!!open));
  byId("recordingAssistant").classList.toggle("has-test-steps", testTab);
  byId("executionMonitor").hidden = !testTab || !open;
  const testShell = recordingSession().workspaceElement?.querySelector(
    ".test-tab-shell",
  );
  testShell?.classList.toggle("has-visible-ai-dock", testTab && !open);
  if (!open) {
    UI.core.events.emit("workspace:rendered");
    return;
  }
  prewarmPiOnce();
  ensureAssistantData(item);
  // pending 恢复：AI 面板打开时按需查一次未决议 pending（文件是事实源，
  // 不依赖 Process 标签页）；pendingLoaded 由 ai:pending 事件与生成方置脏。
  if (
    recording?.recordingId &&
    recording.flowFile &&
    !recording.pendingLoaded &&
    !recording.pendingLoading
  ) {
    void aiModules.pendingUpdate.hydratePendingUpdate(recording).then(() => {
      if (currentAssistantItem() === recording && recordingSession().aiOpen)
        renderAIPanel();
    });
  }
  bindAssistantResize();
  byId("assistantFileName").textContent = "AI Assistant";
  byId("assistantClose").onclick = () => {
    state.aiOpen = false;
    renderAIPanel();
    byId("aiToggle")?.focus();
  };
  byId("assistantSteps").setAttribute(
    "aria-label",
    testTab ? "Test steps" : "Recording steps",
  );
  const selectedGroup =
    recording?.analyzed && state.view === "analysis"
      ? ensureProcessGroups(recording).find(
          (group) => group.id === recording.selectedGroup,
        )
      : null;
  byId("recordingAssistant").classList.toggle(
    "has-group-context",
    !!selectedGroup && !testTab,
  );
  const stepsHost = byId("assistantSteps");
  const quickHost = byId("assistantQuickActions");
  const showOptions = !!(
    state.refineMenuOpen &&
    !refineOptions &&
    !testTab &&
    !selectedGroup
  );
  stepsHost.querySelector('[data-ai-block="steps"]').hidden = !showOptions;
  stepsHost.querySelector('[data-ai-block="test"]').hidden = !testTab;
  stepsHost.querySelector('[data-ai-block="group"]').hidden = !(
    selectedGroup && !testTab
  );
  // 统一快捷区：控件保留原 id（按 id 绑定的逻辑不动），只随原区块的
  // 显隐条件在快捷区内切换对应分组。
  quickHost.querySelector('[data-quick-block="options"]').hidden = !showOptions;
  quickHost.querySelector('[data-quick-block="refine"]').hidden = !refineOptions;
  quickHost.querySelector('[data-quick-block="group"]').hidden = !(
    selectedGroup && !testTab
  );
  if (refineOptions) {
    const count = state.aiRefineSources?.length || 0;
    quickHost.querySelector(".assistant-refine-title").textContent =
      "Refine " +
      (count === 1 ? "1 selected material" : count + " selected materials");
    // 表单 DOM 只在进入 refine 模式时构建一次：输入期间任何重渲染都不重建
    // 勾选/文本 DOM（勾选态存 state，chips 局部刷新），修复“输入重置勾选”。
    if (!state.aiRefineFormBuilt) {
      state.aiRefineFormBuilt = true;
      state.aiRefinePresetIndices = [];
      const presetsHost = quickHost.querySelector("[data-refine-presets]");
      presetsHost.replaceChildren(
        ...aiModules.aiQuickActions.REFINE_PRESETS.map((preset, index) => {
          const label = rowTemplate("refinePresetTemplate").cloneNode(true);
          const input = label.querySelector("input");
          input.dataset.refinePreset = index;
          label.querySelector("span").textContent = preset;
          return label;
        }),
      );
      presetsHost.onchange = (e) => {
        const input = e.target.closest("input[data-refine-preset]");
        if (!input) return;
        const index = Number(input.dataset.refinePreset);
        const set = new Set(state.aiRefinePresetIndices || []);
        if (input.checked) set.add(index);
        else set.delete(index);
        state.aiRefinePresetIndices = [...set].sort((a, b) => a - b);
        aiModules.aiQuickActions.renderRefineChips(quickHost, state);
      };
      quickHost.querySelector("#refineFreeText").value = "";
      aiModules.aiQuickActions.renderRefineChips(quickHost, state);
    }
  }
  // 未决议 pending 快捷块：Confirm / Discard（存在时显示，来源与版本进 tooltip）。
  const pendingUpdate = recording?.pendingUpdate?.flow ? recording.pendingUpdate : null;
  const pendingBlock = quickHost.querySelector('[data-quick-block="pending"]');
  if (pendingBlock) {
    pendingBlock.hidden = !pendingUpdate;
    if (pendingUpdate) {
      const created = pendingUpdate.createdAt
        ? new Date(pendingUpdate.createdAt).toLocaleString()
        : "";
      pendingBlock.title = `${aiModules.pendingUpdate.pendingSourceText(pendingUpdate.source)} · ${created} · 基于 v${pendingUpdate.baseVersion}，确认后成为 v${pendingUpdate.baseVersion + 1}`;
    }
  }
  if (testTab) {
    const testSteps = recording?.testFlowSteps?.length
      ? recording.testFlowSteps
      : recording?.steps || [];
    const results = recording?.testResults || [];
    stepsHost.querySelector(".test-progress-heading span").textContent =
      results.filter((result) => result?.status === "pass").length +
      " / " +
      testSteps.length;
    // 修复链自动回跑轮次（REPAIRED 后自动 Test，最多 2 轮；见 panels/test/run-controller.js）
    const roundHeading = stepsHost.querySelector(".test-progress-heading");
    let roundNote = roundHeading.querySelector(".test-round-note");
    if (recording?.autoVerifyRound) {
      if (!roundNote) {
        roundNote = document.createElement("span");
        roundNote.className = "test-round-note";
        roundHeading.appendChild(roundNote);
      }
      roundNote.textContent = `· 自动回跑 ${recording.autoVerifyRound}/2`;
    } else if (roundNote) {
      roundNote.remove();
    }
    // 未决议 pending 提示（Test 侧）：本次测试基于当前版本；测试后的自动修复
    // 直接落盘（version+1）。决议入口在 AI 面板快捷区。
    let proposalNote = roundHeading.querySelector(".test-proposal-note");
    if (recording?.pendingUpdate?.flow) {
      if (!proposalNote) {
        proposalNote = document.createElement("span");
        proposalNote.className = "test-round-note test-proposal-note";
        roundHeading.appendChild(proposalNote);
      }
      proposalNote.textContent = "· 有待确认更新";
      proposalNote.title =
        "存在待确认的 AI 流程更新：本次测试基于当前正式版本；请在 AI 面板 Confirm 或 Discard（若期间发生手工编辑，Confirm 会被拒绝并要求重新生成）。";
    } else if (proposalNote) {
      proposalNote.remove();
    }
    const list = stepsHost.querySelector(".assistant-test-steps");
    stepsHost.querySelector("[data-test-empty]").hidden = !!testSteps.length;
    // 进度列表分组化：组标题行（编号+名称+组级状态）+ 组内步骤行；
    // 分支未走的组整节淡化并标 "Skipped · 分支未走"，与 Process 图上的组对应。
    list.replaceChildren(
      ...testProgressGroups(recording).map((section) => {
        const status = testGroupStatus(section.rows);
        const node = rowTemplate("testGroupTemplate").cloneNode(true);
        node.classList.add("status-" + status);
        node.querySelector(".test-group-number").textContent = section.number;
        node.querySelector(".test-group-name").textContent = section.name;
        const statusChip = node.querySelector(".test-group-status");
        const label =
          status === "pass"
            ? "✓"
            : status === "fail"
              ? "✗"
              : status === "running"
                ? "▶ Running"
                : status === "skipped"
                  ? "Skipped · 分支未走"
                  : "";
        statusChip.hidden = !label;
        statusChip.textContent = label;
        node.querySelector(".test-group-rows").replaceChildren(
          ...section.rows.map((row) =>
            testStepNode(row.step, row.index, row.result),
          ),
        );
        return node;
      }),
    );
    // Test 失败后的 AI 预设项（替代旧自动发消息 + #aiContinueTest 独立按钮）：
    // 「Analyze last failure」点击才把失败上下文发给 AI；「AI Continue」点击
    // 触发单步接管循环（runAiAssistedTest：只执行失败步后回到程序回放）。
    // 仅存在失败结果且无运行中的回放/接管时可用。
    const failureBlock = quickHost.querySelector('[data-quick-block="failure"]');
    if (failureBlock) {
      const hasFail = results.some((result) => result?.status === "fail");
      const canAssist = !!(
        recording?.recordingId &&
        hasFail &&
        !recording.testRunning &&
        !recording.assistedLoopActive &&
        !state.playbackInFlight
      );
      failureBlock.hidden = !canAssist;
    }
  } else {
    quickHost.querySelector('[data-quick-block="failure"]').hidden = true;
  }
  if (selectedGroup && !testTab)
    stepsHost.querySelector(".assistant-group-name").textContent =
      selectedGroup.number + " " + selectedGroup.name;
  if (showOptions)
    stepsHost.querySelector('[data-ai-block="steps"]').replaceChildren(
      ...item.steps.map((step, index) => {
        const node = rowTemplate("assistantStepTemplate").cloneNode(true);
        node.querySelector(".assistant-step-number").textContent =
          "Step " + (index + 1) + ":";
        node.querySelector("[data-step-text]").textContent = step;
        return node;
      }),
    );
  const continueButton = byId("refineContinue");
  if (continueButton) continueButton.onclick = aiModules.aiQuickActions.submitRefineOptions;
  // 快捷区整体在无任何可用控件时隐藏（Test 运行中等场景）。
  quickHost.hidden = !Array.from(quickHost.children).some(
    (child) => !child.hidden,
  );
  quickHost.onclick = (e) => {
    const pendingButton = e.target.closest("[data-pending-action]");
    if (pendingButton) {
      e.preventDefault();
      if (!recording?.recordingId) return;
      if (pendingButton.dataset.pendingAction === "confirm")
        void aiModules.pendingUpdate.confirmPendingUpdate(recording);
      else void aiModules.pendingUpdate.discardPendingUpdate(recording);
      return;
    }
    const failureButton = e.target.closest("[data-ai-failure]");
    if (failureButton) {
      e.preventDefault();
      if (failureButton.dataset.aiFailure === "analyze") aiModules.aiQuickActions.analyzeLastFailure();
      else if (runAiAssistedTest)
        void runAiAssistedTest(recording);
      return;
    }
    if (testTab) return;
    const option = e.target.closest("[data-ai-option]");
    if (option) {
      e.preventDefault();
      // Optimize 二级展开：进入预设勾选+自由文本表单；merge/generate 走各自现有流程。
      if (option.dataset.aiOption === "optimize") {
        state.aiMode = "refine-options";
        renderAIPanel();
      } else {
        aiModules.aiAdvice.invokeAIMerge(option.dataset.aiOption);
      }
      return;
    }
    if (selectedGroup) {
      const button = e.target.closest("[data-ai-group-insert]");
      if (button)
        beginGroupRecording(
          recording,
          selectedGroup.id,
          button.dataset.aiGroupInsert,
        );
    }
  };
  if (selectedGroup) {
    byId("assistantGroupRecord").onclick = () =>
      beginGroupRecording(recording, selectedGroup.id, "replace");
    byId("assistantGroupAdd").onclick = () => {
      const menu = byId("assistantGroupInsert");
      menu.hidden = !menu.hidden;
      byId("assistantGroupAdd").setAttribute(
        "aria-expanded",
        String(!menu.hidden),
      );
    };
  }

  byId("assistantChat").replaceChildren(
    ...item.chat.map((message) => {
      // 聊天记录只存文本 + 预设/附件徽章；Flow JSON 永不进入 transcript。
      // 等待回复中的占位消息（thinking:true）以动画指示器呈现，回复到达后被替换。
      if (message.thinking) {
        return rowTemplate("assistantThinkingTemplate").cloneNode(true);
      }
      const element = rowTemplate("assistantMessageTemplate").cloneNode(true);
      element.classList.add(message.role);
      element.setAttribute(
        "aria-label",
        message.role === "user" ? "User" : "AI",
      );
      const chipsHost = element.querySelector(".message-attachments");
      // 失败消息：完整错误文本（阶段+原因）以可折叠详情呈现，不再要求查日志。
      if (message.errorDetail) {
        const details = document.createElement("details");
        details.className = "message-error-details";
        const summary = document.createElement("summary");
        summary.textContent = message.text;
        const pre = document.createElement("pre");
        pre.textContent = message.errorDetail;
        details.append(summary, pre);
        element.insertBefore(details, element.firstChild);
      } else if (
        message.role === "user" &&
        Array.isArray(message.presets) &&
        message.presets.length
      ) {
        // 勾选项已以芯片呈现，正文剔除对应的 “- <preset>” 行避免同内容出现两次；
        // message.text 本身保留完整指令供 AI 对话历史使用。
        const presetLines = new Set(
          message.presets.map((preset) => `- ${preset}`),
        );
        const freeText = message.text
          .split("\n")
          .filter((line) => !presetLines.has(line))
          .join("\n")
          .replace(/^\n+/, "")
          .replace(/\n+$/, "");
        chipsHost.replaceChildren(
          ...message.presets.map((preset) => {
            const chip = rowTemplate("chatChipTemplate").cloneNode(true);
            chip.textContent = preset;
            return chip;
          }),
        );
        element.insertBefore(chipsHost, element.firstChild);
        if (freeText) {
          element.insertBefore(
            document.createTextNode(freeText),
            chipsHost.nextSibling,
          );
        }
      } else {
        element.insertBefore(
          document.createTextNode(message.text),
          element.firstChild,
        );
      }
      if (
        message.role === "user" &&
        Array.isArray(message.attachments) &&
        message.attachments.length
      ) {
        const attachmentsHost = element.querySelector(".message-attachments");
        if (!attachmentsHost.hasChildNodes()) {
          attachmentsHost.replaceChildren(
            ...message.attachments.map((attachment) => {
              const chip = rowTemplate("chatChipTemplate").cloneNode(true);
              chip.textContent = "@" + attachment.name;
              return chip;
            }),
          );
          element.appendChild(attachmentsHost);
        }
      }
      return element;
    }),
  );
  byId("assistantContent").scrollTop = byId("assistantContent").scrollHeight;
  renderAttachmentChips();
  aiModules.aiMentions.closeMentionPicker();
  aiModules.aiMentions.bindMentionPicker();
  byId("assistantInput").placeholder = "Ask anything...";
  byId("assistantInput").value = item.chatDraft;
  byId("assistantInput").disabled = false;
  // Test 运行中 composer 发送键兼作 Stop test；AI 请求进行中兼作 Stop generation
  // （点击中止当前 Pi 请求）。两者共用 demo 同款静态圆+方块图标。
  const testRunning = testTab && !!recording?.testRunning;
  const aiBusy = !testRunning && !!ensureAssistantData(item).busy;
  const sendButton = byId("assistantSend");
  sendButton.disabled = testRunning || aiBusy
    ? false
    : !item.chatDraft.trim();
  sendButton.onclick = testRunning
    ? () => {
        if (recording && stopFlowlinkTest)
          stopFlowlinkTest(recording);
      }
    : aiBusy
      ? () => {
          // 中止当前 Pi 请求：挂起 promise 以 cancelled 拒绝，
          // invokeAIMerge 各 catch 按“已停止”呈现。
          host.ai?.stop?.().catch(() => {});
        }
      : submitAssistantMessage;
  const sendLabel = testRunning
    ? "Stop"
    : aiBusy
      ? "Stop generation"
      : "发送";
  sendButton.setAttribute("aria-label", sendLabel);
  sendButton.title = sendLabel;
  setIconHidden(
    sendButton.querySelector("[data-send-icon]"),
    testRunning || aiBusy,
  );
  setIconHidden(
    sendButton.querySelector("[data-stop-icon]"),
    !(testRunning || aiBusy),
  );
  byId("assistantInput").oninput = (e) => {
    setAssistantDraft(item, e.target.value);
    if (!testRunning) byId("assistantSend").disabled = aiBusy || !item.chatDraft.trim();
    aiModules.aiMentions.updateMentionPicker(e.target);
  };
  byId("assistantInput").onkeydown = (e) => {
    if (aiModules.aiMentions.mentionPickerState.open && aiModules.aiMentions.mentionPickerState.items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const count = aiModules.aiMentions.mentionPickerState.items.length;
        aiModules.aiMentions.mentionPickerState.active = (aiModules.aiMentions.mentionPickerState.active + delta + count) % count;
        byId("mentionPicker").replaceChildren(
          ...aiModules.aiMentions.mentionPickerState.items.map((item, index) =>
            aiModules.aiMentions.mentionOptionNode(item, index),
          ),
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        aiModules.aiMentions.chooseMention(aiModules.aiMentions.mentionPickerState.items[aiModules.aiMentions.mentionPickerState.active]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        aiModules.aiMentions.closeMentionPicker();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitAssistantMessage();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      state.aiOpen = false;
      renderAIPanel();
      byId("aiToggle")?.focus();
    }
  };
  byId("recordingAssistant").onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      state.aiOpen = false;
      renderAIPanel();
      byId("aiToggle")?.focus();
    }
  };
  UI.core.events.emit("workspace:rendered");
}

/**
 * AI 面板聊天诊断日志：经 host.ai.logChat（ai:logChat IPC）写入应用日志。
 * 只为诊断意图判定/生成链路，链路异常静默不影响聊天本身。
 * @param {object} payload 日志载荷（kind/text/error 等诊断字段）
 * @returns {void}
 */
function logAiChat(payload) {
  try {
    host.ai.logChat?.(payload);
  } catch {
    /* 日志链路异常不干扰聊天 */
  }
}

/**
 * 追加一条聊天消息并清空草稿、重渲染（extra 携带 presets/attachments/
 * thinking/errorDetail 等消息徽章字段）。
 * @param {object} item 目标录制项或指南项
 * @param {string} role 消息角色（user/assistant）
 * @param {string} text 消息文本
 * @param {object} [extra] 额外消息字段（并入消息对象）
 * @returns {void}
 */
function appendAIMessage(item, role, text, extra = {}) {
  ensureAssistantData(item);
  item.chat.push({ role, text: String(text || ""), ...extra });
  setAssistantDraft(item, "");
  renderAIPanel();
}

/**
 * 发送键 / Enter 的实际提交：请求进行中直接忽略（Enter 可绕过禁用的发送
 * 键，这里兜底），空消息忽略，其余经 invokeAIMerge("input") 进管线。
 * @returns {void}
 */
function submitAssistantMessage() {
  const item = currentAssistantContext();
  // 请求进行中不允许再发（Enter 可绕过禁用的发送键，这里兜底）。
  if (ensureAssistantData(item).busy) return;
  const message = byId("assistantInput").value.trim();
  if (!message) return;
  const state = recordingSession();
  aiModules.aiAdvice.invokeAIMerge("input", message, { attachments: state.aiAttachments });
}


  // 模块叶子；目录级命名空间 UI.ai 由本模块创建。
  UI.ai.aiPane = { currentAssistantContext, ensureAssistantData, setAssistantDraft, aiAttachmentItems, renderAttachmentChips, prewarmPiOnce, renderAIPanel, logAiChat, appendAIMessage, submitAssistantMessage };
})(window.FlowLinkUI = window.FlowLinkUI || {});
