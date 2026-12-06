/**
 * 分组重录与加节点：对流程组做 replace / before / after 三种重录，并把结果写回 Flow。
 *
 * 职责边界：准备阶段用前缀回放把原生浏览器带到目标组之前的状态，再开始捕获；收尾把新步骤
 * 替换或插入原 Flow 并落盘（经 panels/process/model 的 persistProcessFlow）。
 * beginNodeRecording / finishNodeRecording 是旧的"单节点重录"路径，Electron 下没有调用方。
 * 主要使用方：panels/process、panels/instruction、ai/（经 beginGroupRecording），以及录制收尾。
 * @requires core.namespace, core.dom, core.state, host, panels.process.model, recording.browserToolbar, recording.recordingControls, recording.recordingList, sharedUi.dialogs, workspace.layout, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { appState, recordingSession, activeBrowserPage, syncBrowserSession, recordingTestURL } = UI.require(UI.core, "state", ["appState", "recordingSession", "activeBrowserPage", "syncBrowserSession", "recordingTestURL"]);
  const host = UI.require(UI, "host");
  const { confirmWorkspaceAction } = UI.require(UI.sharedUi, "dialogs", ["confirmWorkspaceAction"]);
  const workspaceLayout = UI.require(UI.workspace, "layout");
  const { executableFlowSteps, ensureStepDetails } = UI.require(UI.workspace, "stepFormat", ["executableFlowSteps", "ensureStepDetails"]);
  const { updateRecordingActionButton } = UI.require(UI.recording, "browserToolbar", ["updateRecordingActionButton"]);
  const { stepDetailToFlowStep } = UI.require(UI.recording, "recordingList", ["stepDetailToFlowStep"]);
  const { startBrowserRecording } = UI.require(UI.recording, "recordingControls", ["startBrowserRecording"]);
  const {
    buildTabGroupsForItem,
    ensureProcessGroups,
    locateGroup,
    persistProcessFlow,
    rebuildItemTestFlow,
  } = UI.require(UI.panels.process, "model", [
    "buildTabGroupsForItem",
    "ensureProcessGroups",
    "locateGroup",
    "persistProcessFlow",
    "rebuildItemTestFlow",
  ]);

  /**
   * 捕获动作 → 单行展示文本（旧节点重录路径的步骤文本合成）。
   * @param {{type: string, url?: string, target?: string, value?: string}} action 捕获动作
   * @returns {string} 展示文本；不可展示的类型为空串
   */
  function capturedActionText(action) {
    if (action.type === "navigate") return action.url;
    if (action.type === "input") return `${action.target}: ${action.value}`;
    return "";
  }

  /**
   * 旧的"单节点重录"启动路径（4.2 拆分时确认 Electron 下无调用方，保留待用户
   * 决定去留）：将捕获内容路由到现有录制项，以重新录制单条指令而不是新增录制；
   * finishNodeRecording 会应用这些变更。
   * @param {object} item 目标录制项
   * @param {number} index 步骤在 item.steps 中的下标
   * @returns {void}
   */
  function beginNodeRecording(item, index) {
    // 将捕获内容路由到现有录制项，以重新录制单条指令，而不是新增录制；
    // finishNodeRecording 会应用这些变更。
    const state = recordingSession();
    state.view = "browser";
    state.aiOpen = true;
    const page = activeBrowserPage();
    page.url = item.url;
    page.draftURL = item.url;
    page.history = [item.url];
    page.historyIndex = 0;
    state.pending = {
      reRecordTarget: item.id,
      nodeIndex: index,
      actions: [],
      startedAt: Date.now(),
    };
    state.stage = "ready";
    workspaceLayout.renderRecordingWorkspace();
    startBrowserRecording();
  }

  /**
   * 旧的"单节点重录"收尾（与 beginNodeRecording 配套，同样无调用方）：
   * 没有捕获到操作时保留原步骤文本；捕获到的操作、元数据和截图槽位
   * 都在同一个节点索引处更新。
   * @param {object} state 录制会话状态（pending 携带重录目标与捕获内容）
   * @returns {void}
   */
  function finishNodeRecording(state) {
    // 没有捕获到操作时保留原步骤文本；捕获到的操作、元数据和截图槽位
    // 都在同一个节点索引处更新。
    const pending = state.pending,
      item = state.items.find((item) => item.id === pending.reRecordTarget);
    state.pending = null;
    state.stage = "done";
    if (!item) {
      state.focused = null;
      state.stage = "guide";
      workspaceLayout.renderRecordingWorkspace();
      return;
    }
    UI.ai.aiPane.ensureAssistantData(item);
    if (pending.groupId) {
      finishGroupRecording(state, pending, item);
      return;
    }
    state.focused = item.id;
    item.nodeActions ??= {};
    if (pending.media) {
      const screenshots = item.media?.screenshots
        ? [...item.media.screenshots]
        : [];
      const newScreenshots = pending.media.screenshots || [];
      screenshots.splice(pending.nodeIndex, 1, ...newScreenshots);
      while (screenshots.length < item.steps.length) {
        screenshots.push({
          image: "",
          name: `Screenshot-${String(screenshots.length + 1).padStart(2, "0")}.png`,
        });
      }
      screenshots.splice(item.steps.length);
      screenshots.forEach((s, i) => {
        s.name = `Screenshot-${String(i + 1).padStart(2, "0")}.png`;
        if (!s.image) s.image = "";
      });
      item.media = { ...(item.media || {}), screenshots };
    }
    if (pending.actions.length) {
      item.nodeActions[pending.nodeIndex] = pending.actions.map((action) => ({
        ...action,
      }));
      item.steps[pending.nodeIndex] =
        pending.actions.map(capturedActionText).filter(Boolean).join(" → ") ||
        item.steps[pending.nodeIndex];
      const lastInput = [...pending.actions]
        .reverse()
        .find((action) => action.type === "input");
      if (lastInput && item.stepDetails?.[pending.nodeIndex]) {
        const detail = item.stepDetails[pending.nodeIndex];
        detail.type = "输入";
        detail.target = lastInput.target;
        detail.value = lastInput.value;
      }
      item.nodeUpdates = true;
      item.chat.push({
        role: "assistant",
        text: `步骤 ${pending.nodeIndex + 1} 已更新。`,
      });
    } else
      item.chat.push({
        role: "assistant",
        text: `步骤 ${pending.nodeIndex + 1} 未录制到操作，保留原内容。`,
      });
    item.resultTab = "Process";
    state.view = "analysis";
    workspaceLayout.renderRecordingWorkspace();
    byId("assistantInput").focus();
  }

  /**
   * 重新录制某个流程组，或在流程组之前/之后添加录制。准备过程是受保护的
   * 多步状态转换：先恢复起始页，再经前缀回放把原生浏览器带到目标组边界，
   * 最后在回放所得的原生页面上开始捕获，不再导航离开该页面。任一准备步骤
   * 失败都清除临时捕获信息并回到分析视图（alert 提示）。
   * @param {object} item 目标录制项
   * @param {string} groupId 目标流程组 id
   * @param {string} mode "replace" 替换 / "before" 前插 / "after" 后插
   * @returns {Promise<void>}
   */
  async function beginGroupRecording(item, groupId, mode) {
    // 准备过程是受保护的多步状态转换：先恢复起始页，再回放到选定流程组的边界，
    // 最后在回放所得的原生页面上开始捕获，不再导航离开该页面。
    const state = recordingSession()
    if (state.stage === 'recording' || state.groupPreparing) return
    const group = ensureProcessGroups(item).find((g) => g.id === groupId)
    if (!group) return

    const message =
      mode === 'replace'
        ? `Re-record node ${group.number}? This will replace its recorded steps.`
        : mode === 'before'
          ? 'Add a new recording before this node?'
          : 'Add a new recording after this node?'
    if (!(await confirmWorkspaceAction(message))) return

    state.groupPreparing = true
    state.aiOpen = false
    state.view = 'browser'
    try {
      let flow = null
      if (item.flowFile) flow = await host.flow.load(item.flowFile)
      const flowSteps = flow ? executableFlowSteps(flow.steps) : []
      const boundary = group.start + (mode === 'after' ? group.count : 0)
      const stepCount = Math.min(boundary, flowSteps.length)
      let targetUrl = flow?.meta?.env?.startUrl || item.url || recordingTestURL
      if (!targetUrl || targetUrl === 'about:blank') targetUrl = recordingTestURL

      while (state.browserTabs.length > 1) {
        const extra = state.browserTabs[state.browserTabs.length - 1]
        try {
          await host.browser.closeTab(extra.nativeId || extra.id)
        } catch {}
        state.browserTabs.pop()
      }
      const page = state.browserTabs[0]
      if (!page) throw new Error('No browser page is available for group recording.')
      state.activeBrowserTab = page.id
      page.nativeId = 'browser'
      page.url = targetUrl
      page.draftURL = targetUrl
      page.history = [targetUrl]
      page.historyIndex = 0
      state.url = targetUrl
      syncBrowserSession(state)
      workspaceLayout.renderRecordingWorkspace()

      const actualUrl = await host.browser.restart(targetUrl)
      page.url = actualUrl || targetUrl
      page.draftURL = page.url
      syncBrowserSession(state)

      if (stepCount > 0) {
        // 从起始页回放到分组边界；回放失败时不启动新捕获，统一进入下方回滚路径。
        if (!item.recordingId) throw new Error('The recording needed for prefix replay is unavailable.')
        const replay = await host.playback.runPrefix({
          taskCode: appState.currentFlow?.code || appState.activeFlowKey,
          recordingId: item.recordingId,
          stepCount,
        })
        if (!replay?.ok) {
          const failed = replay?.steps?.find((step) => step.status === 'fail')
          throw new Error(failed?.error?.message || replay?.error || 'Prefix playback failed.')
        }
        const activeNativeId = replay.tabIds?.[replay.currentPageIndex ?? 0]
        if (activeNativeId) {
          // 前缀执行可能切换过标签页，开始录制前必须将 UI 活动页与引擎当前页对齐。
          const active = state.browserTabs.find((tab) => tab.nativeId === activeNativeId)
          if (!active) throw new Error('The replayed active tab is unavailable for recording.')
          state.activeBrowserTab = active.id
          await host.browser.switchTab(activeNativeId)
        }
      }

      syncBrowserSession(state)
      state.pending = {
        reRecordTarget: item.id,
        groupId,
        groupMode: mode,
        actions: [],
        startedAt: Date.now(),
      }
      state.stage = 'ready'
      state.view = 'browser'
      state.focused = item.id
      workspaceLayout.renderRecordingWorkspace()
      await startBrowserRecording({ preservePage: true })
    } catch (err) {
      console.error('[bridge] 节点重录准备失败：', err)
      // 任一准备步骤失败都清除临时捕获信息，回到原录制项的分析视图。
      state.pending = null
      state.stage = 'done'
      state.view = 'analysis'
      state.focused = item.id
      item.resultTab = 'Process'
      host.browser.hide()
      workspaceLayout.renderRecordingWorkspace()
      alert('Unable to prepare group recording: ' + (err?.message || String(err)))
    } finally {
      state.groupPreparing = false
      updateRecordingActionButton()
    }
  }

  /**
   * 分组重录收尾：同步替换或插入步骤、详情和截图范围，再根据更新后的扁平
   * 步骤序列重建分组及测试 Flow 状态。已有 processFlow 的录制走 Flow 步骤树
   * 路径（含落盘）；否则走旧的 steps/stepDetails 平行数组路径。
   * @param {object} state 录制会话状态
   * @param {object} pending 本轮捕获的临时状态（groupId/groupMode/recordedSteps 等）
   * @param {object} item 目标录制项
   * @returns {Promise<void>}
   */
  async function finishGroupRecording(state, pending, item) {
    // 同步替换或插入步骤、详情和截图范围，再根据更新后的扁平步骤序列重建分组及测试 Flow 状态。
    const groupViews = ensureProcessGroups(item);
    const group = groupViews.find((g) => g.id === pending.groupId) || groupViews.byId?.get(pending.groupId);
    if (!group) return;
    const steps =
      Array.isArray(pending.recordedSteps) && pending.recordedSteps.length
        ? pending.recordedSteps
        : pending.actions
            .map((action) =>
              action.type === "input"
                ? `在【${action.target}】中填写：${action.value}`
                : action.type === "click"
                  ? `点击【${action.target}】`
                  : action.type === "navigate"
                    ? `打开 ${action.url}`
                    : "",
            )
            .filter(Boolean);
    if (item.processFlow) {
      // 嵌套任意层级：直接定位分组所在父列表做替换/前插/后插。
      const located = locateGroup(item.processFlow.steps, pending.groupId);
      if (located && steps.length) {
        const recordedFlowSteps = Array.isArray(pending.recordedFlowSteps)
          ? pending.recordedFlowSteps
          : (pending.recordedDetails || []).map((detail, index) =>
              stepDetailToFlowStep(
                detail,
              `rerecorded-${Date.now()}-${index}`,
                (Number(detail.tab) || 1) - 1,
              ),
            );
        const oldGroup = located.group;
        let position = group.start;
        if (pending.groupMode === "replace") {
          oldGroup.steps = recordedFlowSteps;
        } else {
          const after = pending.groupMode === "after";
          const newGroup = {
            kind: "group",
            id: `group_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            label: `${after ? "After" : "Before"} ${oldGroup.label}`,
            steps: recordedFlowSteps,
          };
          located.list.splice(located.index + (after ? 1 : 0), 0, newGroup);
          if (after) position += group.count;
        }
        if (pending.media) {
          const screenshots = item.media?.screenshots || [];
          const inserted = pending.media.screenshots || [];
          const replacedCount = pending.groupMode === "replace" ? group.count : 0;
          const updated = [
            ...screenshots.slice(0, position),
            ...inserted,
            ...screenshots.slice(position + replacedCount),
          ];
          item.media = { ...(item.media || {}), screenshots: updated };
        }
        try {
          await persistProcessFlow(item);
        } catch (error) {
          item.processFlowError = error instanceof Error ? error.message : String(error);
          console.error("[process] Unable to save re-recorded group:", error);
        }
        const currentGroups = ensureProcessGroups(item);
        const selected = currentGroups.find((candidate) => candidate.start <= position && position < candidate.start + candidate.count);
        item.selectedGroup = selected?.id || item.processFlow.steps[0]?.id || null;
      }
      item.resultTab = "Process";
      state.focused = item.id;
      state.view = "analysis";
      state.stage = "done";
      state.pending = null;
      workspaceLayout.renderRecordingWorkspace();
      host.browser.hide().catch(() => undefined);
      return;
    }
    if (steps.length) {
      ensureStepDetails(item);
      let position;
      if (pending.groupMode === "replace") {
        position = group.start;
        item.steps.splice(group.start, group.count, ...steps);
        item.stepDetails.splice(
          group.start,
          group.count,
          ...(pending.recordedDetails ||
            item.stepDetails.slice(group.start, group.start + group.count)),
        );
      } else {
        const after = pending.groupMode === "after";
        position = group.start + (after ? group.count : 0);
        item.steps.splice(position, 0, ...steps);
        item.stepDetails.splice(
          position,
          0,
          ...(pending.recordedDetails ||
            steps.map((text) => ({
              type: "click",
              target: "",
              value: "",
              tab: 1,
            }))),
        );
      }
      if (pending.media) {
        const oldScreenshots = item.media?.screenshots || [];
        const newScreenshots = pending.media.screenshots || [];
        const spliceCount = pending.groupMode === "replace" ? group.count : 0;
        const updated = [
          ...oldScreenshots.slice(0, position),
          ...newScreenshots,
          ...oldScreenshots.slice(position + spliceCount),
        ];
        const finalScreenshots = updated.slice(0, item.steps.length);
        while (finalScreenshots.length < item.steps.length) {
          finalScreenshots.push({
            image: "",
            name: `Screenshot-${String(finalScreenshots.length + 1).padStart(2, "0")}.png`,
          });
        }
        finalScreenshots.forEach((s, i) => {
          s.name = `Screenshot-${String(i + 1).padStart(2, "0")}.png`;
          if (!s.image) s.image = "";
        });
        item.media = { ...(item.media || {}), screenshots: finalScreenshots };
      }
      item.processGroups = buildTabGroupsForItem(item);
      const enriched = ensureProcessGroups(item);
      const selected = enriched.find(
        (g) => g.start <= position && position < g.start + g.count,
      );
      item.selectedGroup = selected?.id || enriched[0]?.id || null;
      item.nodeUpdates = true;
      rebuildItemTestFlow(item);
    }
    item.resultTab = "Process";
    state.focused = item.id;
    state.view = "analysis";
    state.stage = "done";
    state.pending = null;
    workspaceLayout.renderRecordingWorkspace();
    host.browser.hide().catch(() => undefined);
  }

  UI.recording = UI.recording || {};
  UI.recording.groupRecording = {
    beginNodeRecording,
    finishNodeRecording,
    beginGroupRecording,
    finishGroupRecording,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
