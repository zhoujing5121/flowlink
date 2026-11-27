/**
 * IPC 通道名的唯一来源：invoke 通道与事件白名单的集中常量。
 *
 * 主进程 ipcMain.handle / webContents.send 与 preload 的 ipcRenderer.invoke /
 * on 白名单都从这里取值，两侧不再各自手写字符串字面量——通道名就是渲染层
 * 与主进程之间的协议契约，改名必须同步更新 tests/architecture/snapshots/ipc-channels.json
 * 并说明理由。分组与排列对应 preload 的 API 分组（apiShape），测试据此比对快照。
 */

/** invoke 通道：按 preload 的 API 分组组织（键名 = preload 的方法名，分组顺序同 preload）。 */
export const INVOKE_CHANNELS = {
	tasks: {
		list: 'tasks:list',
		saveProfile: 'tasks:saveProfile',
		remove: 'tasks:delete',
		getRecordings: 'tasks:getRecordings',
		removeRecording: 'tasks:removeRecording',
	},
	processLandscape: {
		load: 'processLandscape:load',
	},
	recording: {
		start: 'recording:start',
		stop: 'recording:stop',
		navigate: 'recording:navigate',
		goBack: 'recording:goBack',
		goForward: 'recording:goForward',
		reload: 'recording:reload',
		currentUrl: 'recording:currentUrl',
		loadRrweb: 'recording:loadRrweb',
		artifactsPath: 'recording:artifactsPath',
		persistMerged: 'recording:persistMerged',
	},
	playback: {
		run: 'playback:run',
		continueUserOperation: 'playback:continueUserOperation',
		runPrefix: 'playback:runPrefix',
		aiContinue: 'playback:aiContinue',
		stop: 'playback:stop',
	},
	pi: {
		status: 'pi:status',
		prewarm: 'pi:prewarm',
		stop: 'pi:stop',
		prompt: 'pi:prompt',
		logChat: 'ai:logChat',
		promptTemplates: 'pi:promptTemplates',
		generateFlow: 'pi:generateFlow',
		repairFlow: 'pi:repairFlow',
	},
	flow: {
		load: 'flow:load',
		updateVariables: 'flow:updateVariables',
		updateSteps: 'flow:updateSteps',
		stagePending: 'flow:stagePending',
		loadPending: 'flow:loadPending',
		confirmPending: 'flow:confirmPending',
		discardPending: 'flow:discardPending',
		directUpdate: 'flow:directUpdate',
	},
	reference: {
		catalog: 'reference:catalog',
		validateObject: 'reference:validateObject',
		validateAll: 'reference:validateAll',
		addFile: 'flow:addReferenceFile',
		removeFile: 'flow:removeReferenceFile',
		fileUrl: 'reference:fileUrl',
		attachmentBytes: 'reference:attachmentBytes',
	},
	browser: {
		setBounds: 'browser:setBounds',
		hide: 'browser:hide',
		restart: 'browser:restart',
		createTab: 'browser:createTab',
		switchTab: 'browser:switchTab',
		closeTab: 'browser:closeTab',
	},
} as const

/** 事件通道（主进程 webContents.send 用；与白名单同一份取值）。 */
export const EVENTS = {
	recordingStep: 'recording:step',
	recordingDone: 'recording:done',
	recordingError: 'recording:error',
	browserError: 'browser:error',
	playbackStep: 'playback:step',
	playbackDone: 'playback:done',
	playbackError: 'playback:error',
	playbackUserOperation: 'playback:userOperation',
	playbackAiStep: 'playback:aiStep',
	playbackAiDone: 'playback:aiDone',
	browserUrlChanged: 'browser:urlChanged',
	browserLoading: 'browser:loading',
	browserTabOpened: 'browser:tabOpened',
	aiPending: 'ai:pending',
} as const

/** 事件白名单：渲染层只允许订阅这些通道（preload 的 on() 据此把关）。 */
export const EVENT_WHITELIST = [
	EVENTS.recordingStep,
	EVENTS.recordingDone,
	EVENTS.recordingError,
	EVENTS.browserError,
	EVENTS.playbackStep,
	EVENTS.playbackDone,
	EVENTS.playbackError,
	EVENTS.playbackUserOperation,
	EVENTS.playbackAiStep,
	EVENTS.playbackAiDone,
	EVENTS.browserUrlChanged,
	EVENTS.browserLoading,
	EVENTS.browserTabOpened,
	EVENTS.aiPending,
] as const

export type EventChannel = (typeof EVENT_WHITELIST)[number]
