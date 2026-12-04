/**
 * FlowLink IPC Bridge（渲染层拆分进行中的过渡文件）。
 *
 * 渲染层正按功能区迁往 window.FlowLinkUI 命名空间模块，本文件只剩尚未迁出的部分：
 *  - 启动：加载 Process Landscape 与任务列表（入口收口时迁入 boot.js）。
 *  - ai:pending 通知的界面刷新（pending 状态与 Confirm / Discard 属 AI 域，随 4.11
 *    迁 ai/）。Test 的运行、停止、AI Continue、辅助循环与修复回跑已于 4.9 迁
 *    panels/test/run-controller.js；playback:* 事件接线随迁。
 *
 * 原先"运行时替换 app.js 顶层函数绑定"的做法已移除。本文件随各功能区迁出逐步消化，
 * 入口收口时删除。
 */
;(function () {
	// 过渡期桥接（渲染层拆分进行中）：preload API 与已迁出到 FlowLinkUI 的模块经此取用。
	const UI = window.FlowLinkUI
	const host = UI.host
	const F = host.ipc.preloadApi()
	const appState = UI.core.state.appState
	const $ = UI.core.dom.byId
	const { recordingSession } = UI.core.state
	const { renderSummaryWorkspace } = UI.require(UI.workspace, 'layout', ['renderSummaryWorkspace'])
	const serviceLevels = UI.require(UI.tasks, 'serviceLevels')
	const taskList = UI.require(UI.tasks, 'taskList')
	if (!F) {
		console.error('[bridge] window.flowlink 不可用——preload 未加载？')
		return
	}

	// ---- 启动：加载 Process Landscape 与任务列表（入口收口时迁入 boot.js）----
	void F.processLandscape.load()
		.then((tree) => {
			serviceLevels.setProcessLandscape(tree)
			$('profileSave').disabled = false
		})
		.catch((err) => {
			console.error('[bridge] 加载 Process Landscape 失败：', err)
			serviceLevels.setProcessLandscapeError(err.message)
		})

	/** REFINED 单线演进：pending 暂存通知（主进程 flow:stagePending 成功后广播）。
	 * AI 面板据此重新检测 pending 并显示 Confirm / Discard 快捷块。 */
	F.on('ai:pending', (event) => {
		if (!event || typeof event !== 'object') return
		const taskCode = event.taskCode || appState.activeFlowKey
		const state = recordingSession(taskCode)
		const item = state.items.find((entry) => entry.recordingId === event.recordingId)
		if (item) item.pendingLoaded = false
		UI.sharedUi.notifications.showFlowlinkNotice('已生成待确认的流程更新，可在 AI 面板 Confirm / Discard')
		if (appState.activeFlowKey === taskCode && typeof renderSummaryWorkspace === 'function') {
			renderSummaryWorkspace()
		}
	})

	taskList.loadTasksFromStore()
})()
