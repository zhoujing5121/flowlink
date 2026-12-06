/**
 * Test 运行控制器：运行/停止、AI Continue、AI 接管辅助循环与修复回跑，
 * 以及 playback:* 事件的进度接线（design D6 的 bridge §6，4.9 自 bridge.js 迁入）。
 *
 * 职责边界：runFlowlinkTest / stopFlowlinkTest / aiContinueFlowlinkTest /
 * runAiAssistedTest / aiRepairFlowAfterTakeover 是 Test 的五个入口（原经 window
 * 全局暴露，现为本模块公共 API）；preload.on('playback:*') 把流式结果应用到运行中的
 * 录制项（stepId 精确对齐、assisted 循环中段不收尾、Skipped 仅来自引擎 skip 事件）。
 * 修复回跑按录制来源分线：REFINED 直接 version+1 落盘（历史快照兜底），原始
 * Record 另存 REPAIRED- 全新录制。
 * 不负责：Test 页签的进度渲染（test-panel.js）、ai:pending 通知（boot.js）、
 * 启动加载（boot.js）。
 * 主要使用方：tasks/task-list.js 与 workspace/layout.js（列表 Run / 进入 Test 自动
 * 运行，经 panels 根在调用期取用）、ai/ai-pane.js（停止与单步接管按钮）。
 * @requires core.namespace, core.dom, core.state, panels.process.graph, panels.process.model, workspace.layout
 */

"use strict";


(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { appState, recordingSession } = UI.require(UI.core, "state", ["appState", "recordingSession"]);
  const preload = UI.host.ipc.preloadApi();
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const { flattenFlowSteps } = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);
  const { rebuildItemTestFlow, hydrateProcessFlow } = UI.require(UI.panels.process, "model", [
    "rebuildItemTestFlow",
    "hydrateProcessFlow",
  ]);
  // ai/ 在本模块之后加载：AI 消息与「分析上次失败」经根在调用期取用（design D5 补充）。
  const aiRoot = UI.ai = UI.ai || {};
  // 目录级命名空间由本模块创建。
  UI.panels = UI.panels || {};
  UI.panels.test = UI.panels.test || {};

  // 展平收敛：与 workspace/step-format.js 的 executableFlowSteps 是同一实现（graph/flatten.js 的唯一实现，
  // 含 flattenedStepId 标注）。
  /**
   * 本模块内的展平入口（历史名沿用 bridge.js 的 flatFlowSteps）。
   * @param {Array<object>} steps Flow 步骤树
   * @returns {Array<object>} 展平后的可执行步骤
   */
  function flatFlowSteps(steps) {
    return flattenFlowSteps(steps).steps
  }

  /**
   * 当前聚焦的录制项（Test 运行的默认目标）。
   * @returns {object|null} 聚焦项；无聚焦为 null
   */
  function findTestItem() {
    const state = recordingSession()
    return state.items.find((item) => item.id === state.focused) || null
  }

  /**
   * 当前回放的归属域（发起时的 activeFlowKey + 录制项 id）。
   * 回放可能在用户关闭本 taskflow、切到另一个 taskflow 之后才结束：
   * playback:* 事件处理器若用 findTestItem() 在「当前会话」里找目标，会把
   * 旧运行的结果写到新会话的录制项上（覆盖 testResults、并对错误的录制发起
   * 失败诊断，表现为新 taskflow 布局错乱）。所有回放事件都必须先通过
   * playbackScopedItem() 校验归属。
   */
  let activePlaybackScope = null
  /**
   * 回放事件的目标录制项：先校验 activeFlowKey 未变，再要求聚焦项就是发起项；
   * 任一不满足返回 null（事件丢弃 + clearStaleRunFlag 清残留标记）。
   * @returns {object|null} 归属匹配的录制项
   */
  const playbackScopedItem = () => {
    if (!activePlaybackScope || appState.activeFlowKey !== activePlaybackScope.code) return null
    const item = findTestItem()
    return item && item.id === activePlaybackScope.itemId ? item : null
  }
  /**
   * assisted 循环（AI 单步接管编排，runAiAssistedTest）状态：循环运行期间非空。
   * playback:done / aiDone / error 处理器据此区分「循环中的中间段」与「终点」：
   * 中间段不清运行标记、不写终态、不触发 AI 诊断/修复，收尾由循环统一做。
   */
  let assistedLoop = null
  /**
   * 清掉发起录制的残留运行标记（事件迟到、会话已切换时用），
   * 避免重新打开原 taskflow 时录制项永远显示"运行中"。
   * @returns {void}
   */
  const clearStaleRunFlag = () => {
    // 迟到事件落到别的会话时，把发起录制的运行标记就地清掉，
    // 避免重新打开原 taskflow 时录制项永远显示"运行中"。
    const scope = activePlaybackScope
    if (!scope) return
    const owner = appState.recordingSessions.get(scope.code)
    const origin = owner?.items.find((entry) => entry.id === scope.itemId)
    if (origin) origin.testRunning = false
    activePlaybackScope = null
  }

  /**
   * 运行一次 Test 回放（主入口）：展平 Flow 建结果槽、置运行标记与归属域、
   * 取 Reference 变量后调 playback:run。启动失败（含 Reference 闸门拒绝）
   * 把失败落到 running 槽或转交闸门清单。
   * @param {object} item 录制项（需 recordingId；跨 taskflow 的请求被忽略）
   * @returns {Promise<void>} IPC 返回即返回；进度经 playback:* 事件推进
   */
  async function runFlowlinkTest(item) {
    // 调用回放前先显示运行状态；异步进度事件会推进步骤标记，
    // 错误则关联到当前执行的步骤。
    if (!item?.recordingId || item.testRunning) return
    const state = recordingSession()
    // 入口归属校验：迟到的调用方（如 Test 自动执行的等待）可能带着别的
    // taskflow 的录制项过来；用当前 taskflow 的 code + 旧录制 id 调 IPC
    // 会被主进程以「找不到该录制」拒绝，还会把视图拽回旧 Test 态。
    if (!state.items.includes(item)) {
      console.warn('[bridge] 忽略跨 taskflow 的测试启动请求')
      return
    }
    state.playbackInFlight = true
    const code = appState.currentFlow?.code || appState.activeFlowKey
    try {
      const flow = await preload.flow.load(item.flowFile)
      const flat = flattenFlowSteps(flow?.steps || [])
      item.testFlowSteps = flat.steps
      item.testFlowIndexById = flat.indexById
      item.testResults = item.testFlowSteps.map(() => ({ status: 'pending' }))
      item.testRunning = true
      activePlaybackScope = { code: appState.activeFlowKey, itemId: item.id }
      if (item.testFlowSteps.length) item.testResults[0] = { status: 'running' }
      item.resultTab = 'Test'
      renderSummaryWorkspace()
      const variables = await window.referenceVariablesForReplay(item)
      await preload.playback.run({ taskCode: code, recordingId: item.recordingId, variables })
    } catch (err) {
      item.testRunning = false
      state.playbackInFlight = false
      const message = err instanceof Error ? err.message : String(err)
      // Reference 闸门拒绝：回放未开始，切到 Reference 页列出全部违规
      const gateIssues = window.parseReferenceGateError?.(message)
      if (gateIssues) {
        if (item.testResults?.[0]?.status === 'running') item.testResults[0] = { status: 'pending' }
        window.showReferenceGateIssues?.(item, gateIssues)
        return
      }
      const runningIndex = item.testResults?.findIndex((result) => result.status === 'running') ?? -1
      if (runningIndex >= 0) item.testResults[runningIndex] = { status: 'fail', error: { message } }
      renderSummaryWorkspace()
    }
  }

  /**
   * 停止当前 Test：assisted 循环中只置停止信号并中止当前段（收尾由循环统一
   * 处理）；普通运行直接清标记，running 槽记为用户停止。
   * @param {object} item 运行中的录制项
   * @returns {Promise<void>}
   */
  async function stopFlowlinkTest(item) {
    if (!item?.testRunning) return
    // assisted 循环中：置停止信号并中止当前段/接管；收尾由循环统一处理
    // （中途清标记会让循环的后续段失去互斥保护）。
    const inAssistedLoop = !!(assistedLoop && assistedLoop.item === item)
    if (inAssistedLoop) assistedLoop.stopRequested = true
    try {
      await preload.playback.stop()
    } catch (err) {
      console.error('[bridge] 停止测试失败：', err)
    }
    if (inAssistedLoop) return
    item.testRunning = false
    recordingSession().playbackInFlight = false
    const runningIndex = item.testResults?.findIndex((result) => result.status === 'running') ?? -1
    if (runningIndex >= 0) item.testResults[runningIndex] = { status: 'fail', error: { message: 'Stopped by user' } }
    if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
  }

  /** AI 全量接管（次要入口）：Test 失败后从第一个失败步骤起，把剩余步骤全部交给
   * browser-use agent。默认入口是 runAiAssistedTest（单步接管 + 程序恢复循环）。
   * @param {object} item 失败的录制项
   * @returns {Promise<void>}
   */
  async function aiContinueFlowlinkTest(item) {
    if (!item?.recordingId || item.testRunning) return
    const state = recordingSession()
    const code = appState.currentFlow?.code || appState.activeFlowKey
    const results = item.testResults || []
    const failedIndex = results.findIndex((result) => result && result.status === 'fail')
    const fromStepIndex = failedIndex >= 0 ? failedIndex : 0
    try {
      item.testRunning = true
      state.playbackInFlight = true
      activePlaybackScope = { code: appState.activeFlowKey, itemId: item.id }
      renderSummaryWorkspace()
      const variables = await window.referenceVariablesForReplay(item)
      const failureSummary = results[fromStepIndex]?.error?.message || ''
      await preload.playback.aiContinue({
        taskCode: code,
        recordingId: item.recordingId,
        fromStepIndex,
        mode: 'remaining',
        variables,
        ...(failureSummary ? { failureSummary } : {}),
      })
    } catch (err) {
      item.testRunning = false
      state.playbackInFlight = false
      const message = err?.message || String(err)
      const gateIssues = window.parseReferenceGateError?.(message)
      if (gateIssues) {
        window.showReferenceGateIssues?.(item, gateIssues)
        return
      }
      renderSummaryWorkspace()
      if (typeof appendAIMessage === 'function') {
        aiRoot.aiPane.appendAIMessage(item, 'assistant', `AI takeover could not start: ${message}`)
      } else {
        console.error('[bridge] AI 接管启动失败：', message)
      }
    }
  }

  /** AI 辅助测试（默认入口）编排：程序回放 → 某步失败 → AI 单步接管该步 →
   * 成功后从下一步恢复程序回放（resume，浏览器现场保留）→ 再失败再单步，循环。
   * 界限：单轮 Test 最多 6 次单步介入；同一单步两败即停（第三轮决策：不再
   * 回退全量接管——「接管全部剩余」入口已删除，remaining 仅存底层能力）。
   * 中间段的 playback:done 不写失败 lastRun（主进程按 resume 段抑制），
   * 中间段的 playback:done 不写失败 lastRun（主进程按 resume 段抑制），
   * lastRun 与自动 repair 在循环全部结束后统一落一次。
   * @param {object} item 录制项
   * @returns {Promise<void>}
   */
  async function runAiAssistedTest(item) {
    if (!item?.recordingId || item.testRunning) return
    const state = recordingSession()
    if (state.playbackInFlight || assistedLoop || item.repairInFlight) return
    if (!state.items.includes(item)) {
      console.warn('[bridge] 忽略跨 taskflow 的 AI 辅助测试启动请求')
      return
    }
    const code = appState.currentFlow?.code || appState.activeFlowKey
    assistedLoop = { item, recordingId: item.recordingId, stopRequested: false, aiDoneResolve: null }
    item.assistedLoopActive = true
    state.playbackInFlight = true
    /** 终态收尾：running 残留步按语义归位（用户停止/异常 → fail；否则回
     *  pending，未执行步骤保持 Pending），清运行标记与归属域。
     *  @param {string|undefined} errorMessage 异常消息；undefined 表示自然结束
     *    （running 残留回 pending）
     *  @returns {void}
     */
    const finalize = (errorMessage) => {
      const interrupted = !!(assistedLoop && assistedLoop.stopRequested) || !!errorMessage
      const results = item.testResults || []
      for (let index = 0; index < results.length; index++) {
        if (results[index]?.status === 'running') {
          results[index] = interrupted
            ? { status: 'fail', error: { message: errorMessage || 'Stopped by user' } }
            : { status: 'pending' }
        }
      }
      assistedLoop = null
      item.assistedLoopActive = false
      item.testRunning = false
      state.playbackInFlight = false
      activePlaybackScope = null
    }
    let aiAssistedAny = false
    try {
      const flow = await preload.flow.load(item.flowFile)
      const flat = flattenFlowSteps(flow?.steps || [])
      item.testFlowSteps = flat.steps
      item.testFlowIndexById = flat.indexById
      item.testResults = item.testFlowSteps.map(() => ({ status: 'pending' }))
      item.testRunning = true
      item.resultTab = 'Test'
      activePlaybackScope = { code: appState.activeFlowKey, itemId: item.id }
      if (item.testFlowSteps.length) item.testResults[0] = { status: 'running' }
      renderSummaryWorkspace()
      const variables = await window.referenceVariablesForReplay(item)
      const MAX_SINGLE_INTERVENTIONS = 6

      /**
       * 从一段运行结果里找第一个 fail 步骤的扁平下标（-1 = 无失败）。
       * @param {{steps?: Array<object>, ok?: boolean, error?: string}} result 一段回放结果
       * @returns {number} 第一个失败步骤的扁平下标
       */
      const firstFailIndex = (result) => {
        for (const step of result?.steps || []) {
          if (step.status !== 'fail') continue
          const mapped = item.testFlowIndexById?.get(step.stepId)
          if (mapped !== undefined) return mapped
          const fallback = (item.testFlowSteps || []).findIndex(
            (s) => (s.flattenedStepId || s.id) === step.stepId,
          )
          if (fallback >= 0) return fallback
        }
        return -1
      }
      /** 一段运行的结果并入 testResults：pass/fail 始终写；skip 只写 pending/
       *  running 槽——bypassed 前段在早前段已真实执行过，原结果（含 AI 徽标）
       *  保留（Pending/Skipped 规约：Skipped 仅=分支未走/可选未生效）。
       * @param {{steps?: Array<object>}} result 一段回放结果
       * @returns {void}
       */
      const mergeRunResult = (result) => {
        const stepById = new Map()
        for (const step of result?.steps || []) {
          if (typeof step.stepId === 'string' && !stepById.has(step.stepId)) stepById.set(step.stepId, step)
        }
        const results = item.testResults || []
        const flowSteps = item.testFlowSteps || []
        for (let index = 0; index < flowSteps.length; index++) {
          const final = stepById.get(flowSteps[index].flattenedStepId || flowSteps[index].id)
          if (!final) continue
          if (final.status === 'fail') {
            results[index] = { status: 'fail', error: final.error }
          } else if (final.status === 'pass') {
            if (!results[index]?.ai) results[index] = { status: 'pass' }
          } else if (
            final.status === 'skip' &&
            (!results[index] || results[index].status === 'pending' || results[index].status === 'running')
          ) {
            results[index] = { status: 'skip' }
          }
        }
      }
      /**
       * 等待下一次 playback:aiDone（事件处理器 resolve；见 aiDone 处理器）。
       * @returns {Promise<object>} aiDone 事件载荷
       */
      const waitAiDone = () =>
        new Promise((resolve) => {
          assistedLoop.aiDoneResolve = resolve
        })
      /**
       * 一段程序回放：从 resumeFrom 起跑（0 = 全段），结果并入 testResults。
       * @param {number} resumeFrom 起始扁平下标
       * @returns {Promise<object>} 一段回放结果
       */
      const runPhase = async (resumeFrom) => {
        const runOpts = { taskCode: code, recordingId: item.recordingId, variables }
        if (resumeFrom > 0) runOpts.resumeFromStepIndex = resumeFrom
        const result = await preload.playback.run(runOpts)
        mergeRunResult(result)
        renderSummaryWorkspace()
        return result
      }
      /**
       * 一段 AI 接管：发起 aiContinue 并等待 aiDone 事件 resolve。
       * @param {number} fromStepIndex 接管起始扁平下标
       * @param {string} mode "single" 单步 / "remaining" 剩余全量
       * @param {string} failureSummary 失败摘要（带给 AI 的上下文）
       * @returns {Promise<object>} aiDone 事件载荷
       */
      const takeoverPhase = async (fromStepIndex, mode, failureSummary) => {
        const done = waitAiDone()
        await preload.playback.aiContinue({
          taskCode: code,
          recordingId: item.recordingId,
          fromStepIndex,
          mode,
          variables,
          ...(failureSummary ? { failureSummary } : {}),
        })
        return await done
      }

      let interventions = 0
      const attemptsByStep = new Map()
      let result = await runPhase(0)
      while (true) {
        if (assistedLoop.stopRequested) break
        const failIndex = firstFailIndex(result)
        if (failIndex < 0) {
          // 本段全部通过；若段本身异常失败（如 startUrl 打开失败，无具体
          // 步骤槽位），提示后结束——没有可接管的失败步骤。
          if (result && result.ok === false && result.error && typeof appendAIMessage === 'function') {
            aiRoot.aiPane.appendAIMessage(item, 'assistant', `本段运行异常结束：${result.error}`)
          }
          break
        }
        const attempts = (attemptsByStep.get(failIndex) || 0) + 1
        attemptsByStep.set(failIndex, attempts)
        const failureSummary = item.testResults[failIndex]?.error?.message || ''
        if (attempts >= 2) {
          // 同一单步两败即停（第三轮决策：删除「两败回退全量接管」升级）。
          // 报告该步与原因后结束循环；收尾仍走 finalize + 一次性自动 repair
          // （AI 若曾成功介入过其它步骤，修复提案/新记录链路照常触发）。
          if (typeof appendAIMessage === 'function') {
            const stepText = item.testFlowSteps?.[failIndex]?.label || `第 ${failIndex + 1} 步`
            aiRoot.aiPane.appendAIMessage(
              item,
              'assistant',
              `「${stepText}」两次 AI 单步接管均未成功（${
                failureSummary || '原因未知'
              }），辅助执行停止。可人工处理该步骤，或在 Process 面板核对后手动再次运行 Test。`,
            )
          }
          renderSummaryWorkspace()
          break
        }
        if (interventions >= MAX_SINGLE_INTERVENTIONS) {
          if (typeof appendAIMessage === 'function') {
            aiRoot.aiPane.appendAIMessage(
              item,
              'assistant',
              `本轮 AI 单步介入已达上限（${MAX_SINGLE_INTERVENTIONS} 次），辅助执行停止；剩余失败步骤请人工处理或稍后重试。`,
            )
          }
          break
        }
        interventions += 1
        if (typeof appendAIMessage === 'function') {
          aiRoot.aiPane.appendAIMessage(
            item,
            'assistant',
            `第 ${failIndex + 1} 步失败，AI 单步接管（第 ${interventions}/${MAX_SINGLE_INTERVENTIONS} 次介入）…`,
          )
        }
        renderSummaryWorkspace()
        const aiDone = await takeoverPhase(failIndex, 'single', failureSummary)
        if (assistedLoop.stopRequested) break
        if (!aiDone?.ok) continue // 单步失败（内部已含两次尝试）：回到同一步，两败即停
        aiAssistedAny = true
        result = await runPhase(failIndex + 1)
      }
      finalize(null)
      renderSummaryWorkspace()
      // 一次性触发自动 repair（AI 曾成功介入过至少一步时）：
      // 目标为 REFINED 记录 → 落盘流程更新提案；原始 Record → REPAIRED 新记录。
      if (
        aiAssistedAny &&
        item.lastTakeover?.aiCompleted > 0 &&
        !item.repairInFlight &&
        typeof window.aiRepairFlowAfterTakeover === 'function'
      ) {
        void window.aiRepairFlowAfterTakeover(item)
      }
    } catch (err) {
      const message = err?.message || String(err)
      console.error('[bridge] AI 辅助测试失败：', message)
      finalize(message)
      const gateIssues = window.parseReferenceGateError?.(message)
      if (gateIssues) window.showReferenceGateIssues?.(item, gateIssues)
      else if (typeof appendAIMessage === 'function') {
        aiRoot.aiPane.appendAIMessage(item, 'assistant', `AI-assisted test stopped: ${message}`)
      }
      renderSummaryWorkspace()
    }
  }

  /** AI 接管后的自动流程修复：带失败信息与 AI 执行证据重跑细化管线。
   * REFINED 记录 → 直接 version+1 落盘（历史快照兜底，无 pending）；
   * REFINED 记录 → 直接 version+1 落盘（历史快照兜底，无 pending）；
   * 原始 Record → REPAIRED- 另存为全新录制（原始流程不动）。
   * @param {object} item 接管过的录制项（需 lastTakeover.aiCompleted > 0）
   * @returns {Promise<void>}
   */
  async function aiRepairFlowAfterTakeover(item) {
    if (!item?.recordingId || !item.lastTakeover?.aiCompleted) return
    if (item.testRunning || recordingSession().playbackInFlight) return
    if (item.repairInFlight) return
    item.repairInFlight = true
    const code = appState.currentFlow?.code || appState.activeFlowKey
    const results = item.testResults || []
    const failedSteps = []
    for (let index = 0; index < (item.testFlowSteps?.length || 0); index++) {
      const step = item.testFlowSteps[index]
      const result = results[index]
      if (step && result?.status === 'fail')
        failedSteps.push({
          stepId: step.flattenedStepId || step.id,
          label: step.label || step.text || '',
          error: result.error?.message || '',
        })
    }
    const aiSteps = []
    for (let index = 0; index < (item.testFlowSteps?.length || 0); index++) {
      const step = item.testFlowSteps[index]
      if (results[index]?.ai && results[index].status === 'pass')
        aiSteps.push(step?.label || step?.flattenedStepId || '')
    }
    if (typeof appendAIMessage === 'function')
      aiRoot.aiPane.appendAIMessage(item, 'assistant', 'Updating the flow from the AI takeover result…')
    renderSummaryWorkspace()
    try {
      const repair = await preload.pi.repairFlow({
        taskCode: code,
        recordingId: item.recordingId,
        takeover: {
          ok: item.lastTakeover.ok,
          summary: item.lastTakeover.summary,
          aiCompleted: item.lastTakeover.aiCompleted,
          failedSteps,
          aiSteps,
          ...(item.lastTakeover.artifactDir
            ? { artifactDir: item.lastTakeover.artifactDir }
            : {}),
        },
      })
      // 分流（REFINED 单线演进）：
      // - 目标为已有 REFINED 记录（item.summary ⇔ 元数据 isRefined）：
      //   不再另存新记录，也不产生 pending——直接 version+1 落盘，
      //   历史快照兜底回滚（主进程 flow:directUpdate）。
      // - 目标为原始 Record：维持现状，REPAIRED- 另存为全新录制。
      if (item.summary) {
        const updated = await preload.flow.directUpdate({
          taskCode: code,
          recordingId: item.recordingId,
          flow: repair.flow,
          summary: repair.summary || '',
        })
        item.lastTakeover = null
        // 直落盘已生效：重载该录制的正式 Flow（Process/Test/Instruction 同步刷新）。
        item.processFlow = null
        item.processFlowLoaded = false
        item.processFlowError = ''
        await hydrateProcessFlow(item)
        rebuildItemTestFlow(item)
        if (typeof appendAIMessage === 'function') {
          aiRoot.aiPane.appendAIMessage(
            item,
            'assistant',
            `已直接更新至 v${updated?.version ?? ''}（历史快照已存）。` +
              (repair.summary ? `\n${repair.summary}` : '') +
              (repair.risks?.length ? `\nRisks: ${repair.risks.join('；')}` : ''),
          )
        }
        renderSummaryWorkspace()
        return
      }
      // 不覆盖当前录制：修复后的完整 Flow（主进程已 parseFlow 校验）另存为
      // 全新录制（persistMerged → saveFlow 落盘前再次完整校验），原始流程与
      // 本次测试结果保持原样。
      const now = new Date()
      /**
       * 两位补零（REPAIRED 名称的时间段）。
       * @param {number} value 数值
       * @returns {string} 补零后的两位文本
       */
      const pad = (value) => String(value).padStart(2, '0')
      const base =
        'REPAIRED-' +
        pad(now.getMonth() + 1) +
        pad(now.getDate()) +
        '-' +
        pad(now.getHours()) +
        pad(now.getMinutes())
      const state = recordingSession(code)
      const names = new Set(state.items.map((entry) => entry.name))
      let name = base
      for (let suffix = 2; names.has(name); suffix++) name = `${base} (${suffix})`
      const recording = await preload.recording.persistMerged({
        taskCode: code,
        flow: repair.flow,
        name,
      })
      item.lastTakeover = null
      // 强制刷新录制列表：按 recordingId 保留现有条目（测试结果与聊天
      // 都在原对象上），新条目追加进列表。
      state.detailsLoaded = false
      await UI.tasks.profileDrawer.loadTaskDetails(code, { force: true })
      if (appState.currentFlow && appState.currentFlow.code === code) {
        appState.currentFlow.recordingCount = Math.max(
          appState.currentFlow.recordingCount || 0,
          state.items.filter((entry) => entry.recordingId).length,
        )
      }
      if (typeof appendAIMessage === 'function') {
        aiRoot.aiPane.appendAIMessage(
          item,
          'assistant',
          `Created a new repaired flow: ${recording.name}. The original flow was preserved. ${repair.summary || ''}` +
            (repair.risks?.length ? `\nRisks: ${repair.risks.join('；')}` : ''),
        )
      }
      renderSummaryWorkspace()
      // ---- Phase 5 闭环：REPAIRED 生成后自动回跑一轮 Test（最多 2 轮，UI 明示轮次）----
      const newItem = state.items.find((entry) => entry.recordingId === recording.id)
      const round = (item.autoVerifyRound || 0) + 1
      if (newItem) newItem.autoVerifyRound = round
      if (newItem && round <= 2) {
        if (typeof appendAIMessage === 'function') {
          aiRoot.aiPane.appendAIMessage(
            newItem,
            'assistant',
            `自动回跑验证（第 ${round}/2 轮）：正在对修复后的流程运行一次 Test…`,
          )
        }
        renderSummaryWorkspace()
        await window.runFlowlinkTest(newItem)
        const finalResults = newItem.testResults || []
        const hasFail = finalResults.some((result) => result?.status === 'fail')
        if (typeof appendAIMessage === 'function') {
          aiRoot.aiPane.appendAIMessage(
            newItem,
            'assistant',
            hasFail
              ? `自动回跑（第 ${round}/2 轮）仍有失败步骤。可以再次点 AI Continue 接管，或直接人工处理；${round >= 2 ? '自动回跑轮次已用完，之后的 Test 请手动运行。' : '修复链会继续计数轮次。'}`
              : `自动回跑（第 ${round}/2 轮）全部通过，修复后的流程可以直接使用。`,
          )
        }
        renderSummaryWorkspace()
      } else if (typeof appendAIMessage === 'function') {
        aiRoot.aiPane.appendAIMessage(
          item,
          'assistant',
          '自动回跑轮次已达上限（2 轮），本次修复不再自动运行 Test，请手动验证。',
        )
      }
    } catch (err) {
      const message = err?.message || String(err)
      if (typeof appendAIMessage === 'function')
        aiRoot.aiPane.appendAIMessage(item, 'assistant', 'Flow update failed — 展开查看完整错误详情。', { errorDetail: message })
      renderSummaryWorkspace()
    } finally {
      item.repairInFlight = false
    }
  }

  /* ================================================================
   * 主进程事件订阅：浏览器、录制、回放、AI pending
   * ================================================================ */

  // 旧「recording:captureFrame」帧消费已删除：主进程不再有周期性截屏，
  // 录制画面由 rrweb 事件流落盘后在 Record 标签页回放。

  preload.on('playback:step', (r) => {
    // 将每条流式结果应用到正在运行的测试项：优先按 stepId 精确对齐
    // （分支跳过后执行顺序与展示顺序不一致，顺序启发式会错位），
    // 找不到时回退到顺序启发式（兼容未带 id 的旧数据/演示数据）。
    // pass 与 skip 都推进 running 标记；fail 停止推进。
    console.log('[bridge] 回放步骤：', r.stepId, r.status, r.ms + 'ms')
    const item = playbackScopedItem()
    if (!item?.testRunning) return
    const results = item.testResults || []
    let resultIndex = -1
    if (typeof r.stepId === 'string') {
      // 优先查展平时建立的 id→index 映射；找不到时回退线性查找
      // （兼容未带 id 的旧数据/演示数据）。
      resultIndex = item.testFlowIndexById?.get(r.stepId) ?? -1
      if (resultIndex < 0) {
        resultIndex = (item.testFlowSteps || []).findIndex(
          (step) => (step.flattenedStepId || step.id) === r.stepId,
        )
      }
    }
    if (resultIndex < 0) {
      const runningIndex = results.findIndex((result) => result.status === 'running')
      resultIndex = runningIndex >= 0 ? runningIndex : results.findIndex((result) => result.status === 'pending')
    }
    if (resultIndex < 0) return
    const existing = results[resultIndex]
    // 已定槽位（pass/fail/skip，含 AI 徽标）不被 skip/pass 事件覆盖：
    // assisted 续跑的 bypassed 前段在早前段已真实执行过，skip 只应落
    // pending/running 槽（Pending/Skipped 规约）；fail 始终写入（新信息）。
    const settled =
      existing && existing.status !== 'pending' && existing.status !== 'running'
    if (r.status === 'fail' || !settled) {
      results[resultIndex] =
        r.status === 'pass'
          ? { status: 'pass' }
          : r.status === 'fail'
            ? { status: 'fail', error: r.error }
            : r.status === 'skip'
              ? { status: 'skip', error: r.error }
              : { status: 'pending', error: r.error }
    }
    if (r.status === 'pass' || r.status === 'skip') {
      // 找下一个待执行槽：把 running 也算「已占」并只把 pending 提为 running，
      // 避免 assisted 续跑的 bypassed skip 突发流把后续槽级联标成 running。
      const nextIndex = results.findIndex(
        (result, index) =>
          index > resultIndex &&
          (!result || result.status === 'pending' || result.status === 'running'),
      )
      if (nextIndex >= 0 && (!results[nextIndex] || results[nextIndex].status === 'pending')) {
        results[nextIndex] = { status: 'running' }
      }
    }
    // assisted 循环中的失败是中间态（循环会决定单步接管/回退），不提前清运行标记。
    if (r.status === 'fail' && !(assistedLoop && assistedLoop.item === item)) item.testRunning = false
    // Test 面板刷新进度；停留在 Process 标签时刷新流程图的回放态叠加
    if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
  })

  preload.on('playback:userOperation', ({ token, stepId, prompt }) => {
    const host = byId('playbackUserOperation')
    const label = byId('playbackUserOperationPrompt')
    const button = byId('playbackUserOperationContinue')
    if (!host || !label || !button || typeof token !== 'string') return
    host.dataset.token = token
    label.textContent = `${stepId}: ${prompt}`
    host.title = `${stepId}: ${prompt}`
    host.hidden = false
    button.onclick = async () => {
      button.disabled = true
      try {
        const resumed = await preload.playback.continueUserOperation(token)
        if (!resumed) throw new Error('This user-operation wait is no longer active.')
        host.hidden = true
        delete host.dataset.token
      } catch (error) {
        label.textContent = error?.message || String(error)
      } finally {
        button.disabled = false
      }
    }
  })

  /** 回放完成 */
  preload.on('playback:done', (result) => {
    // 最终结果是所有步骤状态的权威来源；先将界面状态与最终结果对齐，
    // 再清除运行标记。事件只允许落回发起运行的录制项（归属域校验）。
    console.log('[bridge] 回放完成：', result.ok ? '成功' : '失败', result.metrics)
    byId('playbackUserOperation')?.setAttribute('hidden', '')
    const item = playbackScopedItem()
    if (!item) {
      clearStaleRunFlag()
      return
    }
    // assisted 循环中的段结果是中间态：结果并入（mergeRunResult）与终态清理
    // 都由循环统一做——这里不清运行标记、不发失败诊断，只刷新视图。
    if (assistedLoop && assistedLoop.item === item) {
      if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
      return
    }
    recordingSession().playbackInFlight = false
    activePlaybackScope = null
    // 先清除运行标记，再以最终步骤数组覆盖流式暂存状态，避免终态遗漏或顺序偏差。
    // 按引擎 stepId 建映射（分支跳过后 result.steps 是执行序而非展示序）。
    // 本次 run 没有结果的步骤（失败后未执行/中断）不写槽位，保持原状 Pending；
    // 只有引擎 skip 事件产生的结果才显示 Skipped（分支未走/isOptional 未生效）。
    item.testRunning = false
    const stepById = new Map()
    for (const step of result.steps || []) {
      if (typeof step.stepId === 'string' && !stepById.has(step.stepId)) stepById.set(step.stepId, step)
    }
    const flowSteps = item.testFlowSteps || []
    for (let index = 0; index < flowSteps.length; index++) {
      const final = stepById.get(flowSteps[index].flattenedStepId || flowSteps[index].id)
      if (!final) continue
      item.testResults[index] =
        final.status === 'pass'
          ? { status: 'pass' }
          : final.status === 'fail'
            ? { status: 'fail', error: final.error }
            : { status: 'skip' }
    }
    if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
    // 失败后不自动发送 AI 消息：分析改为 AI 面板快捷区「Analyze last failure」
    // 预设项，由用户点击触发（renderer/app.js analyzeLastFailure）。
  })

  /** AI 接管进度：单步完成（带 AI 徽标）或单步失败 */
  preload.on('playback:aiStep', (event) => {
    const state = recordingSession()
    const item =
      state.items.find((entry) => entry.recordingId === event.recordingId) ||
      playbackScopedItem()
    if (!item) return
    const results = item.testResults || []
    // ok 事件允许覆盖 fail 槽位：AI 单步/全量接管重做的正是程序失败的步骤，
    // 成功后要把 fail 翻转为 pass+ai（AI 徽标）；pass/skip 定局仍不覆盖
    // （迟到/重复事件防护）。!ok 事件维持只写 pending/running 槽。
    /**
     * 结果槽是否允许写入：pass/skip 定局不覆盖（迟到/重复事件防护）；
     * forOk 时 fail 槽也开放——AI 单步/全量接管重做的正是失败的步骤。
     * @param {number} index 步骤扁平下标
     * @param {boolean} forOk 是否为 ok 事件的写入
     * @returns {boolean} 可写为 true
     */
    const slotOpen = (index, forOk) =>
      Number.isInteger(index) &&
      results[index] &&
      (!results[index].status ||
        results[index].status === 'pending' ||
        results[index].status === 'running' ||
        (forOk && results[index].status === 'fail'))
    /**
     * 下一个待执行槽提为 running；running 视为已占，防突发 skip 流级联标记。
     * @param {number} fromIndex 已写入结果的槽位下标
     * @returns {void}
     */
    const advanceRunning = (fromIndex) => {
      const nextIndex = results.findIndex(
        (result, index) =>
          index > fromIndex &&
          (!result || result.status === 'pending' || result.status === 'running'),
      )
      if (nextIndex >= 0 && (!results[nextIndex] || results[nextIndex].status === 'pending')) {
        results[nextIndex] = { status: 'running' }
      }
    }
    // 事件按 stepId 对齐（展平收敛后 id→index 映射）；stepIndex 仅作旧事件回退。
    let stepIndex = -1
    if (typeof event.stepId === 'string' && item.testFlowIndexById) {
      const mapped = item.testFlowIndexById.get(event.stepId)
      if (mapped !== undefined) stepIndex = mapped
    }
    if (stepIndex < 0 && Number.isInteger(event.stepIndex)) stepIndex = event.stepIndex
    if (event.ok && event.skipped && slotOpen(stepIndex, true)) {
      // 网关路由跳过（接管前本地求值定子序列）：语义对齐执行器的分支 skip。
      results[stepIndex] = { status: 'skip' }
      advanceRunning(stepIndex)
    } else if (event.ok && event.manual && slotOpen(stepIndex, true)) {
      // manual 步骤：用户在内嵌浏览器完成并确认（无 AI 徽标）。
      results[stepIndex] = { status: 'pass', manual: true }
      advanceRunning(stepIndex)
    } else if (event.ok && slotOpen(stepIndex, true)) {
      results[stepIndex] = { status: 'pass', ai: true, ...(event.freeRun ? { freeRun: true } : {}) }
      advanceRunning(stepIndex)
    } else if (!event.ok && slotOpen(stepIndex, false)) {
      results[stepIndex] = {
        status: 'fail',
        ai: true,
        error: { message: event.error || 'AI could not complete this step' },
      }
      // assisted 循环中的单步失败是中间态（循环决定重试/回退），不提前清运行标记。
      if (!(assistedLoop && assistedLoop.item === item)) item.testRunning = false
    }
    if (event.note && typeof appendAIMessage === 'function') {
      aiRoot.aiPane.appendAIMessage(item, 'assistant', `AI: ${event.note}`)
    }
    if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
  })

  /** AI 接管结束：清运行标记并把总结写入聊天 */
  preload.on('playback:aiDone', (event) => {
    console.log('[bridge] AI 接管结束：', event.ok ? '完成' : '中止', event.summary)
    const state = recordingSession()
    const item =
      state.items.find((entry) => entry.recordingId === event.recordingId) ||
      playbackScopedItem()
    if (!item) {
      clearStaleRunFlag()
      return
    }
    const isSingle = event.mode === 'single'
    const inLoop = !!(assistedLoop && assistedLoop.item === item)
    // assisted 循环的等待器优先 resolve（循环据此决定重试单步/回退全量/续跑）。
    if (inLoop && assistedLoop.aiDoneResolve) {
      const resolve = assistedLoop.aiDoneResolve
      assistedLoop.aiDoneResolve = null
      resolve(event)
    }
    // single = assisted 循环的中间态：不清运行标记（循环还要继续）；
    // remaining（无 UI 调用方，底层能力保留）与非循环路径 = 终态：完整清理。
    if (!inLoop || !isSingle) {
      state.playbackInFlight = false
      activePlaybackScope = null
      item.testRunning = false
    }
    const results = item.testResults || []
    // 接管结束：running 的步骤不会再执行，重置回 pending（接管中断在该步）；
    // 其余未执行步骤保持 Pending——Skipped 仅表示分支未走/isOptional 未生效。
    for (let index = 0; index < results.length; index++) {
      if (results[index]?.status === 'running') results[index] = { status: 'pending' }
    }
    // 记录接管结果：aiCompleted > 0 时自动后台触发流程优化（见下方）。
    // single 模式在循环里逐次发生：槽位跨段保留，直接数 ai+pass 总数即为累计值。
    item.lastTakeover = {
      at: Date.now(),
      ok: !!event.ok,
      summary: String(event.summary || ''),
      aiCompleted: results.filter((result) => result?.ai && result.status === 'pass')
        .length,
      // 接管 artifact 目录：修复链路据此读取 ai-takeover.json 的元素证据（重锚定）；
      // single 逐次覆盖为最新一次（保留历史目录缺省时的早前值）。
      artifactDir: String(event.artifactDir || item.lastTakeover?.artifactDir || ''),
    }
    if (typeof appendAIMessage === 'function') {
      aiRoot.aiPane.appendAIMessage(
        item,
        'assistant',
        isSingle
          ? `${event.ok ? 'AI 完成了该步骤，程序回放从下一步继续。' : 'AI 未能完成该步骤。'} ${event.summary || ''}`
          : `${event.ok ? 'AI takeover completed all remaining steps.' : 'AI takeover stopped.'} ${event.summary || ''}`,
      )
    }
    // 接管有 AI 执行证据时自动在后台优化流程并写回当前录制，无需用户触发；
    // single 的中间态不触发（assisted 循环结束后统一触发一次）。
    if (
      (!inLoop || !isSingle) &&
      item.lastTakeover.aiCompleted > 0 &&
      !item.repairInFlight
    ) {
      void window.aiRepairFlowAfterTakeover(item)
    }
    if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
  })

  /** 回放错误 */
  preload.on('playback:error', ({ message }) => {
    console.error('[bridge] 回放错误：', message)
    byId('playbackUserOperation')?.setAttribute('hidden', '')
    const item = playbackScopedItem()
    if (!item?.testRunning) return
    // assisted 循环中：段执行的异常经 IPC 返回值带给循环，由循环统一收尾。
    if (assistedLoop && assistedLoop.item === item) return
    recordingSession().playbackInFlight = false
    activePlaybackScope = null
    item.testRunning = false
    const index = item.testResults.findIndex((result) => result.status === 'running')
    if (index >= 0) item.testResults[index] = { status: 'fail', error: { message } }
    // 异常终止后未执行到的步骤保持 Pending（不写任何值）；
    // Skipped 仅来自引擎 skip 事件（分支未走/isOptional 未生效）。
    if (item.resultTab === 'Test' || item.resultTab === 'Process') renderSummaryWorkspace()
    // 异常终止同样不自动发 AI 消息（「Analyze last failure」预设项按需触发）。
  })

  // 模块叶子；列表 Run / 自动运行 / 停止 / 单步接管的入口（window.* 全局已移除）。
  UI.panels.test.runController = {
    runFlowlinkTest,
    stopFlowlinkTest,
    aiContinueFlowlinkTest,
    runAiAssistedTest,
    aiRepairFlowAfterTakeover,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
