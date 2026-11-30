/**
 * 录制会话协调器：录制状态机（启动/停止/丢弃）、rrweb 海报与标签页登记、
 * recording:start|stop 的业务逻辑唯一归属。
 *
 * 函数体从 main.ts 原样搬迁（3.4）：闭包变量改为工厂内私有状态；对浏览器
 * 标签页（tabs）、引擎、窗口、任务存储与工件/Flow 根目录的访问经 deps 注入。
 * 供 browser-tabs 的 hooks 调用的录制侧响应集中在 tabsHooks。
 */
import type { BrowserWindow } from 'electron'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright-core'

import { EmptyRecordingError, recordOnPage, resolveSystem, writeFlowForgeArchive, type CaptureTab, type HostCaptureEvent, type RecordResult } from '../../engine/recorder/src/index.js'
import type { RecordingMeta } from '../tasks/task-store.js'
import type { TaskStore } from '../tasks/task-store.js'
import { startRrwebRecording, stopRrwebRecording, attachRrwebPage, recordRrwebActivation, type RrwebPageSeed } from '../rrweb/rrweb-capture.js'
import type { BrowserTabs } from '../browser/browser-tabs.js'
import type { EngineBridge } from '../browser/engine-bridge.js'
import { perf } from '../infra/perf.js'
import { EVENTS, INVOKE_CHANNELS } from '../ipc/channels.js'

export interface RecordingStopResult {
	recording: RecordingMeta | null
	reason?: string
	error?: string
}

export interface RecordingStartOptions {
	taskCode: string
	startUrl: string
	preservePage?: boolean
}

export interface RecordingCoordinatorDeps {
	getTabs(): BrowserTabs
	getEngine(): EngineBridge | undefined
	getWindow(): BrowserWindow
	getTaskStore(): TaskStore
	getPaths(): { artifactsRoot: string; flowsRoot: string }
}

export interface RecordingCoordinator {
	/** browser-tabs hooks 的录制侧响应（main.ts 装配时展开进 createBrowserTabs）。 */
	tabsHooks: {
		isActive(): boolean
		noteEvent(event: HostCaptureEvent): void
		noteTabCreated(tabId: string, url: string, title: string): void
		snapshotTab(tabId: string, url: string, title: string): void
		attachOpenedPage(tabId: string, page: Page): Promise<void>
		purgeClosedPages(): void
		noteTabActivated(tabId: string, url: string, title: string): void
		noteTabClosed(tabId: string, url: string, title: string): void
		isMainLoopActive(): boolean
		resetOpenedPages(): void
		stopActiveRecording(): Promise<void>
	}
	/** 录制任一阶段进行中（启动中 / 主循环 / 收尾）。 */
	isAnyPhaseActive(): boolean
	/** 录制启动中或主循环进行中（recStartPromise || recPromise）。 */
	isActive(): boolean
	/** recorder 主循环进行中（window-open/createTab 的附着门：启动中不算）。 */
	isMainLoopActive(): boolean
	/** 收尾 Promise 存在（browser:restart 的空闲等待用）。 */
	isStopping(): boolean
	/** 等待在途收尾结束（无收尾时立即返回；错误吞掉，与原 waitForIdleSessions 一致）。 */
	whenIdle(): Promise<void>
	/** 应用退出路径：打断进行中的录制（window-all-closed 原行为）。 */
	abortActive(): void
	/** 录制中导航类旁路事件（地址栏导航/前进/后退/刷新）。 */
	noteNavigationIntent(
		action: 'userNavigateRequested' | 'historyBackRequested' | 'historyForwardRequested' | 'reloadRequested',
		tabId: string,
		url: string,
		title: string,
		previousUrl?: string,
	): void
	/** rrweb manifest 与标签页按钮使用的标签页显示名。 */
	tabLabel(tabId: string): string
	/** recording:start 的业务逻辑。 */
	start(opts: RecordingStartOptions): Promise<{ ok: boolean; reason?: string }>
	/** recording:stop 的业务逻辑（browser:restart 的丢弃式收尾也走这里）。 */
	stop(options?: { discard?: boolean }): Promise<RecordingStopResult>
}

/** 创建录制协调器：闭包持有全部会话状态；deps 全部为取值函数（延迟解析）。 */
export function createRecordingCoordinator(deps: RecordingCoordinatorDeps): RecordingCoordinator {
	let recController: AbortController | null = null
	let recStartPromise: Promise<{ ok: boolean; reason?: string }> | null = null
	let recStopPromise: Promise<RecordingStopResult> | null = null
	let recPromise: Promise<RecordResult> | null = null
	let recStopRequested = false
	let recTaskCode = ''
	let recOutPath = ''
	let recordingCaptureRoot = ''
	let recordingPosterTimer: ReturnType<typeof setTimeout> | null = null
	let recordingPosterFile = ''
	let recordingAdditionalPages: Page[] = []
	let recordingTabIds: string[] = []
	const recordingTabSnapshots = new Map<string, { url: string; title: string }>()
	let recordingHostEvents: HostCaptureEvent[] = []

	/** 生成便于用户识别的每日名称；Flow 持久化 ID 仍负责保证唯一性。 */
	function generatedRecordingName(): string {
		const now = new Date(),
			mm = String(now.getMonth() + 1).padStart(2, "0"),
			dd = String(now.getDate()).padStart(2, "0"),
			hh = String(now.getHours()).padStart(2, "0"),
			min = String(now.getMinutes()).padStart(2, "0");
		return `RECORD-${mm}${dd}-${hh}${min}`;
	}

	/** 空录制（用户没做任何动作）按正常取消处理，不上报为错误。 */
	function isEmptyRecordingError(error: unknown): boolean {
		return error instanceof EmptyRecordingError
	}

	class RecordingStartCancelledError extends Error {
		constructor() {
			super('录制启动被 Stop 取消')
			this.name = 'RecordingStartCancelledError'
		}
	}

	/** 把任意 promise 接上 Stop 信号：abort 立即以取消错误拒绝（启动阶段可打断的关键）。 */
	function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
		if (signal.aborted) return Promise.reject(new RecordingStartCancelledError())
		return new Promise<T>((resolve, reject) => {
			/** 竞速清理：先到的一方负责移除监听，保证恰好清理一次。 */
			const cleanup = () => signal.removeEventListener('abort', onAbort)
			/** Stop 触发：以取消错误拒绝本次等待。 */
			const onAbort = () => {
				cleanup()
				reject(new RecordingStartCancelledError())
			}
			signal.addEventListener('abort', onAbort, { once: true })
			promise.then(
				(value) => {
					cleanup()
					resolve(value)
				},
				(error) => {
					cleanup()
					reject(error)
				},
			)
		})
	}

	/** 会话状态全量复位（停止/丢弃/失败路径共用；只有无在途 Promise 时调用）。 */
	function resetRecordingState(): void {
		recController = null
		recPromise = null
		recTaskCode = ''
		recOutPath = ''
		recordingCaptureRoot = ''
		recordingPosterFile = ''
		if (recordingPosterTimer) {
			clearTimeout(recordingPosterTimer)
			recordingPosterTimer = null
		}
		recordingAdditionalPages = []
		recordingTabIds = []
		recordingTabSnapshots.clear()
		recordingHostEvents = []
		recStopRequested = false
	}

	/** 启动被取消或没有记录到步骤时，清理本次会话产生的临时捕获文件。 */
	async function discardEmptyRecordingCapture(): Promise<void> {
		await stopRrwebRecording().catch(() => undefined)
		// 只删除本次会话生成的独立目录，不触碰其它录制。
		if (recordingCaptureRoot) {
			await rm(recordingCaptureRoot, { recursive: true, force: true }).catch(() => undefined)
		}
	}

	/** 标签页显示名（编号 = 录制时的标签顺序；视图已销毁时退回 manifest 快照）。 */
	function recordingTabLabel(tabId: string): string {
		const index = recordingTabIds.indexOf(tabId)
		const view = deps.getTabs().getView(tabId)
		const url =
			view && !view.webContents.isDestroyed()
				? view.webContents.getURL()
				: (recordingTabSnapshots.get(tabId)?.url || '')
		const title =
			view && !view.webContents.isDestroyed()
				? view.webContents.getTitle()
				: (recordingTabSnapshots.get(tabId)?.title || '')
		const text = (title && title !== url ? title : url) || 'Tab'
		return `Tab ${index >= 0 ? index + 1 : 1} · ${text}`.slice(0, 120)
	}

	/**
	 * 录制开始后约 1.2s 单次截取 poster（Record 列表缩略图兼容旧格式）。
	 * 单次 capturePage 不构成闪烁/点击丢失源（旧管线的问题是 800ms 周期轮询）。
	 */
	function scheduleRecordingPoster(): void {
		if (recordingPosterTimer) clearTimeout(recordingPosterTimer)
		const root = recordingCaptureRoot
		const tabId = deps.getTabs().getActiveTabId()
		recordingPosterTimer = setTimeout(() => {
			recordingPosterTimer = null
			const view = deps.getTabs().getView(tabId)
			if (!root || root !== recordingCaptureRoot || !view || view.webContents.isDestroyed()) return
			void view.webContents
				.capturePage()
				.then(async (image) => {
					const png = image.toPNG()
					if (!png.length) return
					const posterDir = join(root, 'record')
					await mkdir(posterDir, { recursive: true })
					recordingPosterFile = join(posterDir, 'poster.png')
					await writeFile(recordingPosterFile, png)
				})
				.catch(() => undefined)
		}, 1200)
	}

	/** 所有 Stop/Test reset 共用同一份收尾，避免并发删除、重复保存或旧会话复活。 */
	async function stopRecordingSession(options: { discard?: boolean } = {}): Promise<RecordingStopResult> {
		// 并发 Stop 请求共享同一个收尾 Promise，避免重复保存或删除同一份 Flow；
		// 创建该 Promise 的调用负责最终重置会话状态。
		if (recStopPromise) return recStopPromise
		const stopping = (async (): Promise<RecordingStopResult> => {
			// 先标记 Stop 并打断启动流程：导航或 CDP 附着未必能主动取消，
			// 但包装层会让本次等待立即返回，避免用户被启动阶段卡住。
			recStopRequested = true
			const starting = recStartPromise
			if (starting && !recPromise && !deps.getTabs().getActiveView().webContents.isDestroyed()) {
				deps.getTabs().getActiveView().webContents.stop()
			}
			recController?.abort()
			if (starting) await starting.catch(() => undefined)
			if (!recPromise) {
				// 尚未进入 recorder 主循环时没有 Flow 可保存，只需清理临时采集目录。
				await discardEmptyRecordingCapture()
				resetRecordingState()
				return { recording: null, reason: 'empty' }
			}

			try {
				// 等待 recorder 冲刷最后一批事件并完成 Flow 写入后，再决定保留或丢弃。
				const result = await recPromise
				if (options.discard) {
					// 浏览器重置等场景要求彻底放弃本次录制，Flow 与对应产物一起清理。
					await discardEmptyRecordingCapture()
					await rm(recOutPath, { force: true }).catch(() => undefined)
					await rm(result.artifactsDir, { recursive: true, force: true }).catch(() => undefined)
					return { recording: null, reason: 'empty' }
				}
				const captureTabs: CaptureTab[] = recordingTabIds.map((tabId, pageIndex) => {
					const view = deps.getTabs().getView(tabId)
					const url = view && !view.webContents.isDestroyed() ? view.webContents.getURL() : (recordingTabSnapshots.get(tabId)?.url || '')
					const title = view && !view.webContents.isDestroyed() ? view.webContents.getTitle() : (recordingTabSnapshots.get(tabId)?.title || '')
					const system = resolveSystem(url)
					return { tabId, pageIndex, url, title, active: tabId === deps.getTabs().getActiveTabId(), systemId: system.systemId, systemName: system.systemName }
				})
				await writeFlowForgeArchive(result.rawPath, result.flow, captureTabs, result.artifactsDir, recordingHostEvents).catch((error) => {
					console.warn('[flowlink] FlowForge evidence archive could not be written:', (error as Error).message)
				})
				// poster 单次截图到此为止；rrweb 收尾（页面停录 + 事件流 flush + 终版 manifest）。
				if (recordingPosterTimer) {
					clearTimeout(recordingPosterTimer)
					recordingPosterTimer = null
				}
				const rrweb = await stopRrwebRecording().catch(() => ({
					dir: '',
					tabCount: 0,
					eventCount: 0,
				}))
				let stepScreenshots: string[] = []
				try {
					// 录制步骤截图由 recorder 写入；读取失败不影响 Flow 保存，
					// 因为截图仅作为可选的 UI 预览资料。
					const screenshotDir = join(result.artifactsDir, 'record', 'screenshots')
					stepScreenshots = (await readdir(screenshotDir))
						.filter((name) => /^step-\d+\.png$/i.test(name))
						.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
						.map((name) => join(screenshotDir, name))
				} catch {}
				const recording: RecordingMeta = {
					id: result.flow.id,
					name: generatedRecordingName(),
					flowFile: recOutPath,
					artifactsDir: result.artifactsDir,
					captureDir: recordingCaptureRoot || undefined,
					rrwebDir: rrweb.dir || undefined,
					createdAt: result.flow.createdAt,
					steps: result.flow.steps.length,
					posterFile: recordingPosterFile,
					// 旧字段保留兼容旧数据；新录制不再产出 PNG 帧序列
					frames: [],
					stepScreenshots,
				}
				await deps.getTaskStore().addRecording(recTaskCode, recording)
				// REFINED 只来自用户在 AI 面板主动 Refine（第三轮决策：停止录屏
				// 不再自动生成细化孪生；autoRefine 设置与 ai:autoRefine 事件已移除）。
				// 先持久化元数据再发送完成事件，确保 UI 收到通知后能立即重新加载。
				if (!deps.getWindow().isDestroyed())
					deps.getWindow().webContents.send(EVENTS.recordingDone, { recording })
				return { recording }
			} catch (err) {
				if (isEmptyRecordingError(err)) {
					// 空录制是正常取消结果，不生成元数据，也不作为错误通知 UI。
					await discardEmptyRecordingCapture()
					return { recording: null, reason: 'empty' }
				}
				await stopRrwebRecording().catch(() => undefined)
				const message = (err as Error).message
				if (!deps.getWindow().isDestroyed())
					deps.getWindow().webContents.send(EVENTS.recordingError, { message })
				return { recording: null, error: message }
			} finally {
				// 所有成功、取消和失败路径都释放会话状态，避免旧 Promise 阻止下次录制。
				resetRecordingState()
			}
		})()
		recStopPromise = stopping
		try {
			return await stopping
		} finally {
			recStopPromise = null
		}
	}

	/**
	 * recording:start 的实现（RecordingCoordinator.start 背后）：附着 Playwright、
	 * 建立 rrweb 采集、再启动 recorder 主循环，启动全程可被 Stop 打断（withAbort）。
	 * 前提：无任何在途录制阶段且引擎就绪，否则抛错；副作用是写入会话状态闭包
	 * （recPromise/recStartPromise/recordingTabIds 等），启动失败时清理临时捕获
	 * 目录后原样抛出；Stop 引发的中断转换成 { ok:false, reason:'cancelled' }。
	 */
	async function startRecording(opts: RecordingStartOptions): Promise<{ ok: boolean; reason?: string }> {
		// 拒绝重入，避免共享的录制状态和输出路径被两个会话覆盖。
		if (recStartPromise || recStopPromise || recPromise) throw new Error('已有录制正在进行')
		const engine = deps.getEngine()
		if (!engine) throw new Error('引擎未就绪（CDP 连接失败）')
		const timing = perf(INVOKE_CHANNELS.recording.start)
		const { artifactsRoot, flowsRoot } = deps.getPaths()
		timing.mark('enter')

		const controller = new AbortController()
		recController = controller
		recStopRequested = false
		recTaskCode = opts.taskCode
		recOutPath = join(flowsRoot, `${Date.now()}-${opts.taskCode.replace(/[^\w-]/g, '')}.json`)

		const start = (async () => {
			/* 普通录制会重新导航以确保起点明确；分组重录已回放到目标状态，
			   必须保留当前文档及其状态，不能再次刷新。 */
			if (!opts.preservePage) {
				await deps.getTabs().reset(opts.startUrl)
				timing.mark('tabs.reset')
			}

			/* 附着 Playwright 到内嵌浏览器的 webContents */
			const page = await withAbort(
				engine.pageFor(deps.getTabs().getActiveTabId(), deps.getTabs().getActiveView().webContents),
				controller.signal,
			)
			timing.mark('pageFor-primary')
			// 先附着当前页，再附着其他已打开页；标签页顺序必须与主进程
			// browserViews 保持一致，供跨页录制和回放映射复用。
			// recordingAdditionalPages 数组实例直接交给 recorder（保持引用共享，
			// 录制中途 windowOpenHandler/browser:createTab 追加的页面也能被看到）。
			recordingAdditionalPages = []
			recordingTabIds = [deps.getTabs().getActiveTabId()]
			const seedPages: RrwebPageSeed[] = [
				{ page, tabId: deps.getTabs().getActiveTabId(), label: recordingTabLabel(deps.getTabs().getActiveTabId()) },
			]
			recordingTabSnapshots.clear()
			recordingHostEvents = []
			for (const [id, view] of deps.getTabs().getViews()) recordingTabSnapshots.set(id, { url: view.webContents.getURL(), title: view.webContents.getTitle() })
			for (const [tabId, view] of deps.getTabs().getViews()) {
				if (tabId === deps.getTabs().getActiveTabId()) continue
				try {
					const extra = await withAbort(engine.pageFor(tabId, view.webContents), controller.signal)
					recordingAdditionalPages.push(extra)
					recordingTabIds.push(tabId)
					seedPages.push({ page: extra, tabId, label: recordingTabLabel(tabId) })
				} catch (err) {
					if (controller.signal.aborted) throw err
					console.warn(`[flowlink] 标签页 ${tabId} 未能附着：`, (err as Error).message)
				}
			}
			timing.mark('pages-attached')

			// rrweb 会话先于 recorder 建立；目录策略沿用 recording-<ts> 前缀
			// （removeRecordingFiles 的清理守卫直接兼容）。取消流程不会越过它。
			recordingCaptureRoot = join(artifactsRoot, `recording-${Date.now()}`)
			recordingPosterFile = ''
			await startRrwebRecording({
				rootDir: recordingCaptureRoot,
				pages: seedPages,
				activeTabId: deps.getTabs().getActiveTabId(),
			})
			scheduleRecordingPoster()
			timing.mark('rrweb-installed')
			// 在 recorder 启动前再次检查取消，避免 Stop 与注入交错后仍开启录制。
			if (controller.signal.aborted) throw new RecordingStartCancelledError()

			recPromise = recordOnPage({
				page,
				pages: recordingAdditionalPages,
				tabIds: recordingTabIds,
				keepRaw: true,
				startUrl: opts.startUrl,
				skipNavigate: true,
				outPath: recOutPath,
				artifactsRoot,
				hostEvents: recordingHostEvents,
				stopSignal: controller.signal,
				title: generatedRecordingName(),
				onStep: (step) => {
					if (!deps.getWindow().isDestroyed())
						deps.getWindow().webContents.send(EVENTS.recordingStep, step)
				},
			})

			/* 录制在后台跑；取消/空录制是正常收尾，不作为错误提示。 */
			recPromise.catch((err: Error) => {
				if (recStopRequested || isEmptyRecordingError(err)) return
				if (!deps.getWindow().isDestroyed())
					deps.getWindow().webContents.send(EVENTS.recordingError, { message: err.message })
			})

			return { ok: true }
		})()
		recStartPromise = start
		try {
			const result = await start
			timing.mark('exit')
			return result
		} catch (err) {
			// Stop 引发的错误转换为取消结果；真正的启动错误仍原样抛给 IPC 调用方。
			if (recStopRequested || controller.signal.aborted) {
				return { ok: false, reason: 'cancelled' }
			}
			if (!recPromise) {
				await discardEmptyRecordingCapture()
				resetRecordingState()
			}
			throw err
		} finally {
			recStartPromise = null
		}
	}

	const tabsHooks = {
		isActive: () => Boolean(recStartPromise || recPromise),
		noteEvent: (event: HostCaptureEvent) => recordingHostEvents.push(event),
		noteTabCreated: (tabId: string, url: string, title: string) => {
			if (!recordingTabIds.includes(tabId)) {
				recordingTabIds.push(tabId)
				recordingHostEvents.push({ action: 'tabCreated', ts: Date.now(), tabId, url, title })
			}
		},
		snapshotTab: (tabId: string, url: string, title: string) => {
			if (recordingTabIds.includes(tabId)) recordingTabSnapshots.set(tabId, { url, title })
		},
		attachOpenedPage: async (tabId: string, page: Page) => {
			if (!recordingAdditionalPages.includes(page)) recordingAdditionalPages.push(page)
			if (recStartPromise || recPromise) {
				await attachRrwebPage({ page, tabId, label: recordingTabLabel(tabId) })
			}
		},
		purgeClosedPages: () => {
			for (let index = recordingAdditionalPages.length - 1; index >= 0; index--) {
				if (recordingAdditionalPages[index]!.isClosed()) recordingAdditionalPages.splice(index, 1)
			}
		},
		noteTabActivated: (tabId: string, url: string, title: string) => {
			recordingHostEvents.push({ action: 'tabActivated', ts: Date.now(), tabId, url, title })
			recordRrwebActivation(tabId)
		},
		noteTabClosed: (tabId: string, url: string, title: string) => {
			recordingHostEvents.push({ action: 'tabClosed', ts: Date.now(), tabId, url, title })
		},
		isMainLoopActive: () => Boolean(recPromise),
		resetOpenedPages: () => {
			recordingAdditionalPages = []
		},
		stopActiveRecording: async () => {
			if (recStartPromise || recPromise || recStopPromise) {
				await stopRecordingSession({ discard: true })
			}
		},
	}

	return {
		tabsHooks,
		isAnyPhaseActive: () => Boolean(recStartPromise || recPromise || recStopPromise),
		isActive: () => Boolean(recStartPromise || recPromise),
		isMainLoopActive: () => Boolean(recPromise),
		isStopping: () => Boolean(recStopPromise),
		whenIdle: async () => {
			if (recStopPromise) await recStopPromise.catch(() => undefined)
		},
		abortActive: () => {
			if (recController) recController.abort()
		},
		noteNavigationIntent: (action, tabId, url, title, previousUrl) => {
			if (!(recStartPromise || recPromise)) return
			recordingHostEvents.push({ action, ts: Date.now(), tabId, url, title, ...(previousUrl !== undefined ? { previousUrl } : {}) })
		},
		tabLabel: recordingTabLabel,
		start: startRecording,
		stop: stopRecordingSession,
	}
}
