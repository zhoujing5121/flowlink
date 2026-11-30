/**
 * 录制域 IPC：导航类（地址栏/前进/后退/刷新）、启停、只读 artifacts 与
 * rrweb 录制加载。录制事件记录经录制协调器；浏览器操作经 tabs 协调器。
 */
import { ipcMain } from 'electron'

import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'

/** 注册录制域全部通道（导航/启停/只读 artifacts/rrweb 加载）。 */
export function registerRecordingIpc(deps: IpcDeps): void {
	const { tabs, recording, rrwebReader, artifactCrops } = deps

	/* ---------- 内嵌浏览器：导航 ---------- */
	ipcMain.handle(INVOKE_CHANNELS.recording.navigate, async (_e, url: string, tabId?: string) => {
		const normalized = tabs.normalizeHttpUrl(url)
		const resolvedTabId = tabId || tabs.getActiveTabId()
		const view = tabs.getView(resolvedTabId) ?? tabs.getActiveView()
		recording.noteNavigationIntent('userNavigateRequested', resolvedTabId, normalized, view.webContents.getTitle(), view.webContents.getURL())
		await view.webContents.loadURL(normalized)
		return view.webContents.getURL()
	})
	ipcMain.handle(INVOKE_CHANNELS.recording.goBack, (_e, tabId?: string) => {
		const resolvedTabId = tabId || tabs.getActiveTabId()
		const view = tabs.getView(resolvedTabId) ?? tabs.getActiveView()
		recording.noteNavigationIntent('historyBackRequested', resolvedTabId, view.webContents.getURL(), view.webContents.getTitle())
		view.webContents.goBack()
		return true
	})
	ipcMain.handle(INVOKE_CHANNELS.recording.goForward, (_e, tabId?: string) => {
		const resolvedTabId = tabId || tabs.getActiveTabId()
		const view = tabs.getView(resolvedTabId) ?? tabs.getActiveView()
		recording.noteNavigationIntent('historyForwardRequested', resolvedTabId, view.webContents.getURL(), view.webContents.getTitle())
		view.webContents.goForward()
		return true
	})
	ipcMain.handle(INVOKE_CHANNELS.recording.reload, (_e, tabId?: string) => {
		const resolvedTabId = tabId || tabs.getActiveTabId()
		const view = tabs.getView(resolvedTabId) ?? tabs.getActiveView()
		recording.noteNavigationIntent('reloadRequested', resolvedTabId, view.webContents.getURL(), view.webContents.getTitle())
		view.webContents.reload()
		return true
	})
	ipcMain.handle(INVOKE_CHANNELS.recording.currentUrl, () => tabs.getActiveView().webContents.getURL())

	/* ---------- 录制启停 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.recording.start,
		async (_e, opts: { taskCode: string; startUrl: string; preservePage?: boolean }) =>
			recording.start(opts),
	)

	ipcMain.handle(INVOKE_CHANNELS.recording.stop, (_e, options?: { discard?: boolean }) =>
		recording.stop(options),
	)

	/** 读取一段 rrweb 录制（manifest + 各标签页事件流）供 Record 标签页回放。
	 * 目录必须位于 artifacts 管辖的 recording-<id> / record / rrweb 内，防路径注入。 */
	ipcMain.handle(
		INVOKE_CHANNELS.recording.loadRrweb,
		async (_event, dir: string) => rrwebReader.loadRrweb(dir),
	)

	/**
	 * 只读 artifacts 通道：Instruction 目标查看器需要 crop 截图的 file:// URL。
	 * 返回该录制的 artifacts 根与「stepId → crop 截图 URL」列表；crop.ref 的
	 * 路径白名单校验（禁止绝对路径 / 越界）在主进程完成，渲染端不拼路径。
	 */
	ipcMain.handle(
		INVOKE_CHANNELS.recording.artifactsPath,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('Artifacts request is invalid')
			}
			return artifactCrops.artifactsPath(opts)
		},
	)
}
