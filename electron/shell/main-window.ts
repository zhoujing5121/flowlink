/**
 * 主窗口：BrowserWindow 的创建、加载、显示与 CDP 端口等待。
 *
 * 只负责窗口本体；内嵌浏览器的 surface 与监听属于 browser/browser-tabs.ts，
 * 由 main.ts 的 createWindow 编排（顺序与拆分前完全一致）。窗口实例归本模块
 * 所有，其他模块经 getMainWindow() 取用（isDestroyed 判断留在调用方，保持
 * 拆分前的守卫形状）。
 */
import { app, BrowserWindow } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { prewarmPi } from '../ai/pi-agent.js'
import { perfSinceAppStart } from '../infra/perf.js'

let mainWindow: BrowserWindow

/** 当前主窗口实例（窗口创建前调用会得到 undefined——调用方按拆分前的时序使用）。 */
export function getMainWindow(): BrowserWindow | undefined {
	return mainWindow
}

/** 创建主窗口（尺寸/安全设置/preload 路径原样保留；不加载页面）。 */
export function createMainWindow(): BrowserWindow {
	mainWindow = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 1100,
		minHeight: 700,
		show: false,
		title: 'FlowLink',
		icon: join(app.getAppPath(), 'resources', 'icon.ico'),
		autoHideMenuBar: true,
		webPreferences: {
			preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: false,
		},
	})
	return mainWindow
}

/** 加载渲染层页面、显示窗口，并安排一次空闲预热（时序与拆分前一致）。 */
export async function loadAndShow(win: BrowserWindow): Promise<void> {
	await win.loadFile(join(app.getAppPath(), 'renderer', 'index.html'))
	perfSinceAppStart('startup:loadFile-done')
	win.show()
	perfSinceAppStart('startup:shown')
	// 窗口出现后约 1.5s 的空闲里预热 Pi（SDK 导入 + 运行时缓存）；
	// AI 面板打开时渲染层也会经 pi:prewarm 触发，先到先得，重复调用是无害空转。
	setTimeout(() => void prewarmPi().catch(() => {}), 1500)
}

/** 开发模式下给渲染层开独立 DevTools（仅 --dev / NODE_ENV=development）。 */
export function openDevToolsIfConfigured(win: BrowserWindow): void {
	if (process.argv.includes('--dev') || process.env.NODE_ENV === 'development') {
		win.webContents.openDevTools({ mode: 'detach' })
	}
}

/** 有界轮询 Electron 异步生成的端口文件，超时后明确报告启动失败。 */
export async function waitForCdpPort(userDataDir: string): Promise<number> {
	for (let attempt = 0; attempt < 80; attempt++) {
		try {
			const raw = await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8')
			const port = Number(raw.split('\n')[0]?.trim())
			if (Number.isInteger(port) && port > 0) return port
		} catch {
			/* 文件还没写出来 */
		}
		await sleep(100)
	}
	throw new Error('CDP 端口未就绪：DevToolsActivePort 文件在 8 秒内未出现')
}
