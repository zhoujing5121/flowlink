/**
 * 内嵌浏览器域 IPC：定位 / 显隐 / 标签页生命周期（业务逻辑全部在
 * browser/browser-tabs.ts，本文件只剩委托）。
 */
import { ipcMain } from 'electron'

import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'

/** 注册内嵌浏览器域全部通道（全部为 tabs 协调器委托）。 */
export function registerBrowserIpc(deps: IpcDeps): void {
	const { tabs } = deps

	ipcMain.handle(INVOKE_CHANNELS.browser.setBounds, (_e, rect: { x: number; y: number; width: number; height: number }) => {
		tabs.applyRendererBounds(rect)
	})
	ipcMain.handle(INVOKE_CHANNELS.browser.hide, () => {
		tabs.hideSurface()
	})
	ipcMain.handle(INVOKE_CHANNELS.browser.restart, async (_event, initialUrl: string) => {
		return tabs.restart(initialUrl)
	})
	ipcMain.handle(INVOKE_CHANNELS.browser.createTab, async () => {
		return tabs.openTab()
	})
	ipcMain.handle(INVOKE_CHANNELS.browser.switchTab, (_event, tabId: string) => {
		return tabs.activateTab(tabId)
	})
	ipcMain.handle(INVOKE_CHANNELS.browser.closeTab, (_event, tabId: string) => {
		return tabs.closeTab(tabId)
	})
}
