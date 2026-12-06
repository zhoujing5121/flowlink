/**
 * 录制启停：Import 开始录制、Stop 收尾，以及主进程 recording:* 事件的界面处理。
 *
 * 职责边界：负责录制会话的状态机（ready / recording / done）与 pending 项的提交：
 * 引擎返回 Flow 后才把录制项加入素材列表；空录制走独立的丢弃路径。
 * 分组重录的落地属于 recording/group-recording.js；浏览器怎么到达起始页属于 browser-session.js。
 * 循环依赖：分组重录的收尾 finishGroupRecording 在本模块之后加载，经命名空间在调用期解析
 * （原有的 typeof 存在性判断保留）。
 * 主要使用方：recording/*、tasks/profile-drawer.js（关闭抽屉时结束录制）。
 * @requires core.namespace, core.dom, core.format, core.state, host, recording, recording.browserSession, recording.browserToolbar, sharedUi.dialogs, workspace.layout, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { appState, recordingSession, activeBrowserPage, syncBrowserSession } = UI.require(UI.core, "state", ["appState", "recordingSession", "activeBrowserPage", "syncBrowserSession"]);
  const host = UI.require(UI, "host");
  const { confirmWorkspaceAction } = UI.require(UI.sharedUi, "dialogs", ["confirmWorkspaceAction"]);
  const workspaceLayout = UI.require(UI.workspace, "layout");
  const stepFormat = UI.require(UI.workspace, "stepFormat");
  const { validatedRecordingURL, navigateRecordingBrowser, resetRecordingForNewSession } = UI.require(UI.recording, "browserSession", ["validatedRecordingURL", "navigateRecordingBrowser", "resetRecordingForNewSession"]);
  const { updateBrowserChrome } = UI.require(UI.recording, "browserToolbar", ["updateBrowserChrome"]);
  const recordingModules = UI.require(UI, "recording");
  const { generatedRecordingName } = UI.require(UI.core, "format", ["generatedRecordingName"]);

  const EMPTY_RECORDING_MESSAGE =
    'No steps have been recorded. A recording without steps will not be saved. Stop recording?'

  /**
   * Import 开始录制：若地址栏草稿与当前页面不同，新录制应先导航到草稿地址；
   * 导航成功后才能重置录制状态，避免失败时丢失当前会话。既有录制项不在
   * 这一步删除（复用第一个标签页）。
   * @returns {Promise<void>}
   */
  async function prepareRecording() {
    // 若地址栏草稿与当前页面不同，新录制应先导航到草稿地址；
    // 导航成功后才能重置录制状态，避免失败时丢失当前会话。
    const state = recordingSession();
    if (state.stage === "recording") return;
    // 新一轮录制前先整理原生浏览器会话；既有录制项不在这一步删除。
    await resetRecordingForNewSession();
    const page = syncBrowserSession();
    if (page.draftURL.trim() && page.draftURL !== page.url) {
      const url = validatedRecordingURL(page.draftURL);
      if (!url) {
        byId("recordingAddress")?.setCustomValidity("Enter a valid URL.");
        byId("recordingAddress")?.reportValidity();
        return;
      }
      await navigateRecordingBrowser(url);
    }
    // 只有地址校验和必要导航均成功后，才切换到录制状态并清空旧 pending。
    state.hasStartedRecording = true;
    state.pending = null;
    state.focused = null;
    state.view = "browser";
    startBrowserRecording();
    if (!page.url) byId("recordingAddress").focus();
  }

  /**
   * 开始录制：必要时先把浏览器导航到起始地址，再调 IPC recording:start。
   * 必须等浏览器导航完成后才能开始录制；启动失败撤销尚未完成的录制状态。
   * @param {{preservePage?: boolean}} [options] 分组录制经前缀回放抵达目标
   *   页面后传 preservePage，保留当前页面不再重复导航
   * @returns {Promise<void>}
   */
  async function startBrowserRecording(options = {}) {
    // 必须等浏览器导航完成后才能开始录制。分组录制在前缀回放抵达目标页面后，
    // 可通过 preservePage 保留当前页面，不再重复导航。
    const state = recordingSession()
    if (state.stage === 'recording') return
    const page = activeBrowserPage()
    const draftUrl = validatedRecordingURL(page.draftURL)
    if (!options.preservePage && draftUrl && draftUrl !== page.url) {
      try {
        await navigateRecordingBrowser(draftUrl)
      } catch {
        return
      }
    }
    syncBrowserSession()

    const startUrl = state.url || page.draftURL
    if (!validatedRecordingURL(startUrl)) {
      byId('recordingAddress')?.focus()
      return
    }

    if (!state.pending?.reRecordTarget)
      state.pending = {
        url: state.url,
        actions: [],
        checked: false,
        analyzed: false,
        resultTab: 'Process',
        startedAt: Date.now(),
      }
    state.stage = 'recording'
    state.view = 'browser'
    workspaceLayout.ensureRecordingLayout()
    updateBrowserChrome()

    /* 启动真实录制 */
    const taskCode = appState.currentFlow?.code || appState.activeFlowKey
    try {
      const result = await host.recording.start({
        taskCode,
        startUrl,
        preservePage: options.preservePage === true,
      })
      // IPC 返回前 Stop 或取消可能已改变阶段；过期的启动结果不得覆盖新状态。
      if (result?.reason === 'cancelled' || state.stage !== 'recording') return
      console.log('[bridge] 录制已启动')
    } catch (err) {
      console.error('[bridge] 录制启动失败：', err)
      if (state.stage !== 'recording') return
      // 启动失败时撤销尚未完成的录制状态，并重绘可再次操作的工作区。
      state.pending = null
      state.stage = 'ready'
      workspaceLayout.renderRecordingWorkspace()
    }
  }

  /**
   * 停止录制：调 IPC recording:stop，引擎返回 Flow 后才把 pending 提交为录制项
   * （同时停止引擎录制和渲染器媒体；空捕获走独立的非阻塞路径，避免媒体停止
   * 失败把界面卡在录制状态）。分组重录的捕获经 pending.groupId 转交
   * finishGroupRecording 落地。
   * @param {{skipEmptyConfirmation?: boolean}} [options] 抽屉关闭路径传
   *   skipEmptyConfirmation 跳过空录制确认（那一步已确认过关闭）
   * @returns {Promise<void>}
   */
  async function finishBrowserRecording(options = {}) {
    // 同时停止引擎录制和渲染器媒体，但只有引擎返回 Flow 后才提交录制项。
    // 空捕获走独立的非阻塞路径，避免媒体停止失败时把界面卡在录制状态。
    const state = recordingSession()
    if (state.stage !== 'recording' || !state.pending || state.pending.finishing) return
    const pending = state.pending
    if (!options.skipEmptyConfirmation && !(pending.actions || []).length) {
      if (!(await confirmWorkspaceAction(EMPTY_RECORDING_MESSAGE))) return
      if (state.stage !== 'recording' || state.pending !== pending) return
    }
    pending.finishing = true
    updateBrowserChrome()
    const discardWithoutSteps = !(pending.actions || []).length
    const engineStop = host.recording.stop(discardWithoutSteps ? { discard: true } : undefined)
    engineStop.catch(() => undefined)
    if (discardWithoutSteps) {
      // 空录制的 Stop 刻意采用 fire-and-forget：浏览器收尾出错也不能
      // 让用户一直困在录制状态。
      exitEmptyRecording(state, pending)
      return
    }
    try {
      const result = await engineStop
      if (result?.reason === 'empty') {
        exitEmptyRecording(state, pending)
        return
      }
      if (!result?.recording) {
        // 引擎未返回录制的兜底路径：没有媒体可组装（旧媒体管线已删除）。
        const mediaResult = { videoURL: '', rrwebDir: '', screenshots: [] }
        const fallbackSteps = (pending.actions || []).map((action) => {
          if (action.type === 'click') return `点击【${action.target || '目标'}】`
          if (action.type === 'input') return `在【${action.target || '输入框'}】中填写：${action.value || ''}`
          if (action.type === 'navigate') return `打开 ${action.url || ''}`
          if (action.type === 'tab-open') return '打开新标签页'
          if (action.type === 'tab-switch') return '切换标签页'
          if (action.type === 'tab-close') return '关闭标签页'
          return action.type || '操作'
        }).filter(Boolean)
        if (!fallbackSteps.length) {
          exitEmptyRecording(state, pending)
          return
        }
        if (pending.groupId && state.items) {
          const target = state.items.find((entry) => entry.id === pending.reRecordTarget)
          if (target) {
            pending.recordedSteps = fallbackSteps
            pending.recordedDetails = fallbackSteps.map((text, index) => ({
              type: index === 0 ? 'open' : 'action',
              target: text,
              value: '',
              tab: 1,
              url: state.url || '',
            }))
            pending.recordedFlowSteps = []
            pending.media = mediaResult
            if (typeof recordingModules.groupRecording.finishGroupRecording === 'function') {
              await recordingModules.groupRecording.finishGroupRecording(state, pending, target)
              return
            }
          }
        }
        const number = ++appState.recordingSequence
        const item = pending
        item.id = item.id || `recording-${Date.now().toString(36)}-${number}`
        item.name = item.name || generatedRecordingName()
        item.url = state.url
        item.steps = fallbackSteps
        item.stepDetails = fallbackSteps.map((text, index) => ({
          type: index === 0 ? 'open' : 'action',
          target: text,
          value: '',
          tab: 1,
          url: state.url || '',
        }))
        item.processGroups = stepFormat.buildGroupsFromSteps([])
        item.analyzed = true
        item.recorded = true
        item.resultTab = 'Process'
        item.media = mediaResult
        const fallbackScreenshots = item.media.screenshots || []
        fallbackScreenshots.splice(item.steps.length)
        while (fallbackScreenshots.length < item.steps.length) {
          fallbackScreenshots.push({
            image: '',
            name: `Screenshot-${String(fallbackScreenshots.length + 1).padStart(2, '0')}.png`,
          })
        }
        fallbackScreenshots.forEach((s, i) => {
          s.name = `Screenshot-${String(i + 1).padStart(2, '0')}.png`
          if (!s.image) s.image = ''
        })
        state.items.push(item)
        state.focused = item.id
        state.pending = null
        state.stage = 'done'
        state.view = 'analysis'
        state.allExplicit = false
        host.browser.hide()
        workspaceLayout.renderRecordingWorkspace()
        // 停录后零自动 AI：不再自动调用 recording-complete 分析（round5）。
        return
      }

      /* 加载 flow JSON 获取真实步骤 */
      let flowSteps = []
      let flow = null
      try {
        flow = await host.flow.load(result.recording.flowFile)
        flowSteps = flow.steps || []
      } catch (err) {
        console.error('[bridge] 加载 flow 失败：', err)
      }

      const number = ++appState.recordingSequence
      const item = pending
      item.id = result.recording.id
      item.name = result.recording.name || generatedRecordingName()
      item.url = state.url
      item.flowFile = result.recording.flowFile
      item.artifactsDir = result.recording.artifactsDir
      item.recordingId = result.recording.id
      const recordedScreenshots = (result.recording.stepScreenshots || result.recording.frames || [])
        .slice(0, flowSteps.length)
        .map((filePath, index) => ({
          image: `file:///${String(filePath).replace(/\\/g, '/')}`,
          name: `Step-${String(index + 1).padStart(2, '0')}.png`,
        }))
      // 步骤截图不用空占位补齐到步数；无截图时 Record 页显示空态说明。
      item.media = {
        // 旧录制（webm 落盘）经 videoFile 回放；新录制走 rrwebDir 的 DOM 事件回放。
        videoURL: result.recording.videoFile
          ? `file:///${String(result.recording.videoFile).replace(/\\/g, '/')}`
          : '',
        rrwebDir: result.recording.rrwebDir || '',
        screenshots: recordedScreenshots,
        posterFile: result.recording.posterFile || '',
      }
      // 行文本统一走 stepFormat 的 processStepLabel（优先 step.label，与
      // Instruction/Process 同源）；打开结果页时 hydrateProcessFlow →
      // syncProcessFlowPresentation 会再对齐，消除两套文本来源。
      // item.stepDetails 不在此处写入：需要时由 ensureStepDetails 从 item.steps 兜底推导。
      item.steps = flowSteps.map((step, index) => (
        typeof stepFormat.processStepLabel === 'function' ? stepFormat.processStepLabel(step, index) : stepFormat.flowStepToText(step)
      ))
      item.processGroups = stepFormat.buildGroupsFromSteps(flowSteps)
      item.analyzed = true
      item.recorded = true
      delete item.finishing

      if (pending.groupId && state.items) {
        const target = state.items.find((entry) => entry.id === pending.reRecordTarget)
        if (target) {
          pending.recordedSteps = flowSteps.map(stepFormat.flowStepToText)
          pending.recordedDetails = flowSteps.map(stepFormat.flowStepToDetail)
          pending.recordedFlowSteps = flowSteps
          if (typeof recordingModules.groupRecording.finishGroupRecording === 'function') {
            pending.media = item.media
            await recordingModules.groupRecording.finishGroupRecording(state, pending, target)
            return
          }
        }
      }

      state.items.push(item)
      if (appState.currentFlow) {
        appState.currentFlow.recordingCount = Math.max(
          appState.currentFlow.recordingCount || 0,
          state.items.filter((entry) => entry.recordingId).length,
        )
      }
      state.focused = item.id
      state.pending = null
      state.stage = 'done'
      item.resultTab = 'Process'
      state.view = 'analysis'
      state.allExplicit = false
      host.browser.hide()
      state.browserElement.hidden = true
      workspaceLayout.renderRecordingWorkspace()
      // 停录后零自动 AI：不再自动调用 recording-complete 分析（round5）。
    } catch (err) {
      console.error('[bridge] 停止录制失败：', err)
      state.pending = null
      state.stage = 'done'
      workspaceLayout.renderRecordingWorkspace()
    }
  }

  /**
   * 明确丢弃没有步骤的捕获，不将其加入录制列表；普通录制和节点（分组）重录
   * 分别恢复到适当的浏览器/分析视图。
   * @param {object} state 录制会话状态
   * @param {object} pending 被丢弃的捕获状态
   * @returns {void}
   */
  function exitEmptyRecording(state, pending) {
    // 明确丢弃没有步骤的捕获，不将其加入录制列表。
    // 普通录制和节点录制分别恢复到适当的浏览器/分析视图。
    const reRecordTarget = pending?.reRecordTarget
    delete pending.finishing
    if (state.pending === pending) state.pending = null
    state.stage = reRecordTarget ? 'done' : 'ready'
    state.view = reRecordTarget ? 'analysis' : 'browser'
    state.focused = reRecordTarget || null
    state.allExplicit = false
    if (reRecordTarget) {
      host.browser.hide()
      if (state.browserElement) state.browserElement.hidden = true
    }
    workspaceLayout.renderRecordingWorkspace()
    updateBrowserChrome()
  }

  // ---- 主进程事件订阅（模块加载时注册；处理器只在事件到达时引用其他符号）----

  /** 录制步骤流 → 更新 pending 计数 */
  host.on('recording:step', (step) => {
    // 这里只维护轻量操作计数，供界面回退和空录制判断使用；
    // 完整的规范步骤以引擎持久化的 Flow 为准。
    const state = recordingSession()
    if (state.pending && state.stage === 'recording') {
      state.pending.actions.push({ type: step.kind })
      /* 实时更新录制列表里的步骤数（如果有 UI 元素显示） */
    }
  })

  /** 录制完成 */
  host.on('recording:done', ({ recording }) => {
    console.log('[bridge] 录制完成事件：', recording)
  })

  /** 录制错误 */
  host.on('recording:error', ({ message }) => {
    console.error('[bridge] 录制错误：', message)
    const state = recordingSession()
    if (state.stage === 'recording') {
      state.pending = null
      state.stage = 'ready'
      workspaceLayout.renderRecordingWorkspace()
      alert('录制失败：' + message)
    }
  })

  UI.recording = UI.recording || {};
  UI.recording.recordingControls = {
    prepareRecording,
    startBrowserRecording,
    finishBrowserRecording,
    EMPTY_RECORDING_MESSAGE,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
