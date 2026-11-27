/**
 * 内嵌浏览器标签页协调器：WebContentsView 生命周期、标签页集合、渲染进程
 * 上报的 bounds/可见性，以及 browser:* IPC 的业务逻辑的唯一归属。
 *
 * 不反向依赖录制/回放：一切对录制（recordingHostEvents、recordingTabIds、
 * 附加页面、rrweb 挂接）与回放会话状态的访问都经 createBrowserTabs 注入的
 * hooks 完成；窗口由 getWindow() 延迟获取（registerIpc 先于窗口创建）。
 * 主进程装配见 main.ts；状态与函数体从 main.ts 原样搬迁（除 hooks 替换）。
 */
import { type BrowserWindow, WebContentsView } from 'electron'
import type { Page } from 'playwright-core'
import { EVENTS } from '../ipc/channels.js'
import type { HostCaptureEvent } from '../../engine/recorder/src/index.js'
import type { EngineBridge } from './engine-bridge.js'

export interface BrowserTabsHooks {
	/** 当前主窗口（窗口创建前不取值）。 */
	getWindow(): BrowserWindow
	/** 引擎桥（CDP 端口就绪前为 undefined；调用方已带守卫）。 */
	getEngine(): EngineBridge | undefined
	recording: {
		/** 录制进行中（recPromise || recStartPromise）。 */
		isActive(): boolean
		/** 回放进行中（playPromise）。window-open 附着与 browser:restart 的拒绝门用它。 */
		isPlaying(): boolean
		/** 录制/回放任一进行中（window-open 与 createTab 的附着门）。 */
		isSessionActive(): boolean
		/** 追加一条录制期旁路事件。 */
		noteEvent(event: HostCaptureEvent): void
		/** 录制进行中新建的原生标签页：登记 tabId 并记 tabCreated 事件。 */
		noteTabCreated(tabId: string, url: string, title: string): void
		/** 录制中的标签页导航快照（manifest 用；非录制 tabId 忽略）。 */
		snapshotTab(tabId: string, url: string, title: string): void
		/** 新标签页附着 rrweb（仅录制开始中）；错误已内部吞掉。 */
		attachOpenedPage(tabId: string, page: Page): Promise<void>
		/** 清理已关闭的附加录制页面。 */
		purgeClosedPages(): void
		/** 录制中切标签页：记 tabActivated 事件并触发 rrweb 激活标记（仅主循环）。 */
		noteTabActivated(tabId: string, url: string, title: string): void
		/** 录制中关闭标签页：记 tabClosed 事件（仅主循环）。 */
		noteTabClosed(tabId: string, url: string, title: string): void
		/** recorder 主循环进行中（切页/关页的事件记录门：启动中不算）。 */
		isMainLoopActive(): boolean
		/** 重置附加录制页面集合（浏览器整体重置时）。 */
		resetOpenedPages(): void
		/** browser:restart 前串行结束进行中的录制（discard，不保留半截数据）。 */
		stopActiveRecording(): Promise<void>
	}
	/** 模式切换前等待在途录制/回放收尾（避免迟到回调附着新标签页集合）。 */
	waitForIdleSessions(): Promise<void>
}

export interface BrowserTabs {
	/** 主窗口创建后调用：创建初始 surface 并挂接全部监听（createWindow 原样搬迁）。 */
	attachInitialSurface(): void
	/** 窗口显示后的初始页面加载（createWindow 原样搬迁；不阻塞窗口出现）。 */
	loadInitialPage(): void
	/** browser:setBounds 的业务逻辑（ResizeObserver 合并更新）。 */
	applyRendererBounds(rect: { x: number; y: number; width: number; height: number }): void
	/** browser:hide 的业务逻辑。 */
	hideSurface(): void
	/** browser:restart 的业务逻辑（含录制丢弃与回放拒绝门）。 */
	restart(initialUrl: string): Promise<string>
	/** browser:createTab 的业务逻辑（含录制附着）。 */
	openTab(): Promise<{ tabId: string; url: string }>
	/** browser:switchTab 的业务逻辑。 */
	activateTab(tabId: string): string
	/** browser:closeTab 的业务逻辑。 */
	closeTab(tabId: string): boolean
	/** 回放启动时显式恢复可见（渲染端 bounds 上报有几何去重，布局不变时不重报）。 */
	markSurfaceVisible(): void
	/** 模式切换前的浏览器整体重置（录制/回放/重启入口共用）。 */
	reset(startUrl: string, opts?: { navigate?: boolean; awaitLoadMs?: number }): Promise<void>
	/** 录制导航入口的 URL 归一（协议白名单校验）。 */
	normalizeHttpUrl(value: string): string
	/** Electron 回放专用开页工厂（禁止 Playwright Target.createTarget）。 */
	createNativePlaybackPage(
		activate: boolean,
		log?: (msg: string) => void,
	): (url?: string) => Promise<Page>
	/** 供录制域读取标签页视图与序号。 */
	getActiveTabId(): string
	getActiveView(): WebContentsView
	getView(tabId: string): WebContentsView | undefined
	getViews(): IterableIterator<[string, WebContentsView]>
}

/** 创建内嵌浏览器协调器：闭包持有全部标签页状态，hooks 只进不出。 */
export function createBrowserTabs(hooks: BrowserTabsHooks): BrowserTabs {
	let browserView: WebContentsView
	const browserViews = new Map<string, WebContentsView>()
	const browserBounds = { x: 0, y: 0, width: 1, height: 1 }
	let browserBoundsTimer: ReturnType<typeof setTimeout> | null = null
	let activeBrowserTabId = 'browser'
	let browserSurfaceVisible = false

	/** 按活动页/显隐开关/bounds 有效性重算各视图可见性（导航完成与切页后调用）。 */
	function syncBrowserVisibility(): void {
		// 只有当前活动标签页、界面已启用且布局尺寸有效时才显示原生视图。
		// 是否正在加载不参与判断，避免页面导航时视图闪烁或错误显露。
		for (const view of browserViews.values()) {
			if (view.webContents.isDestroyed()) continue
			const visible =
				view === browserView &&
				browserSurfaceVisible &&
				browserBounds.width > 1 &&
				browserBounds.height > 1
			view.setVisible(visible)
		}
	}

	/**
	 * 登记标签页并挂接事件：导航/加载状态逐页转发、录制中记 tabCreated 与
	 * 重定向事件、window-open 在本协调器内开新页（不另起窗口）。
	 */
	function registerBrowserTab(tabId: string, view: WebContentsView): void {
		// 每个原生标签页都单独转发状态事件，而非只监听启动时的活动页；
		// 这样切换到后台标签页时，地址栏和加载状态也能保持同步。
		browserViews.set(tabId, view)
		if (hooks.recording.isActive()) {
			hooks.recording.noteTabCreated(tabId, view.webContents.getURL(), view.webContents.getTitle())
		}
		/** 单页导航转发：录制中的标签页同时更新 manifest 快照。 */
		const forward = (url: string): void => {
			hooks.recording.snapshotTab(tabId, url, view.webContents.getTitle())
			if (!hooks.getWindow().isDestroyed())
				hooks.getWindow().webContents.send(EVENTS.browserUrlChanged, { url, tabId })
		}
		view.webContents.on('did-navigate', (_event, url) => forward(url))
		view.webContents.on('did-navigate-in-page', (_event, url) => forward(url))
		view.webContents.on('will-redirect', (_event, url, _isInPlace, isMainFrame) => {
			if (isMainFrame && hooks.recording.isActive()) hooks.recording.noteEvent({ action: 'autoRedirect', ts: Date.now(), tabId, url, title: view.webContents.getTitle(), previousUrl: view.webContents.getURL() })
		})
		view.webContents.on('did-start-loading', () => {
			if (!hooks.getWindow().isDestroyed()) hooks.getWindow().webContents.send(EVENTS.browserLoading, { loading: true, tabId })
		})
		view.webContents.on('did-stop-loading', () => {
			if (!hooks.getWindow().isDestroyed()) hooks.getWindow().webContents.send(EVENTS.browserLoading, { loading: false, tabId })
			syncBrowserVisibility()
		})
		view.webContents.setWindowOpenHandler(({ url }) => {
			const newTabId = `tab-${Date.now()}-${browserViews.size}`
			const opened = createBrowserTab(newTabId, url)
			browserView.setVisible(false)
			browserView = opened
			activeBrowserTabId = newTabId
			hooks.getWindow().webContents.send(EVENTS.browserTabOpened, { tabId: newTabId, url })
			if (hooks.recording.isSessionActive() && hooks.getEngine()) {
				void hooks.getEngine()!.pageFor(newTabId, opened.webContents).then((page) => {
					return hooks.recording.attachOpenedPage(newTabId, page)
				}).catch((err) => {
					console.warn(`[flowlink] popup 标签页录制附着失败：`, (err as Error).message)
				})
			}
			return { action: 'deny' }
		})
	}

		/** 建视图、加入主窗口、按当前 bounds 定位并挂事件，随后导航到初始 URL。 */
	function createBrowserTab(tabId: string, initialUrl = 'https://bosch.com.cn'): WebContentsView {
		const view = new WebContentsView({ webPreferences: { sandbox: true } })
		hooks.getWindow().contentView.addChildView(view)
		view.setBounds(browserBounds)
		view.setVisible(false)
		registerBrowserTab(tabId, view)
		if (initialUrl) void view.webContents.loadURL(initialUrl).catch(() => {})
		return view
	}

	/** 创建原生浏览器标签页并立即切到它（用于回放 openTab），不等待 Playwright 附着。 */
	function createNativeBrowserTab(tabId: string, url: string, activate: boolean): WebContentsView {
		const previousView = browserView
		const view = createBrowserTab(tabId, url || 'about:blank')
		if (activate) {
			previousView?.setVisible(false)
			browserView = view
			activeBrowserTabId = tabId
			browserSurfaceVisible = true
			ensureBrowserBounds()
			syncBrowserVisibility()
			if (!hooks.getWindow().isDestroyed()) {
				hooks.getWindow().webContents.send(EVENTS.browserTabOpened, { tabId, url, active: true })
			}
		}
		return view
	}

	/** 模式切换前把内嵌浏览器还原到单一 start-URL 标签页；cookie/storage/cache 保留。
	 * 每次打开（录制 / Test / 前缀回放 / 手动重启）都视为全新浏览器会话：关闭多余
	 * 标签页并无条件重新加载起始 URL——同地址的旧页面是上一轮运行的脏状态（SPA
	 * 状态已推进、DOM 已变化），不能作为起点。preservePage 的分组重录路径不经过
	 * 本函数（前缀回放抵达的状态必须保留）。
	 *
	 * opts.navigate=false：不触发 loadURL——首个可执行步骤是 navigate 的流程把
	 * 唯一导航交给执行器首步 goto，根除「Electron loadURL 与 CDP goto 双导航
	 * 在途竞争 → 间歇 net::ERR_ABORTED」的竞态。其余调用保持默认导航，但改为
	 * 有界等待加载完成（awaitLoadMs，默认 10s；超时不失败，执行器 startUrl
	 * goto 自带 2 次重试兜底），不再 fire-and-forget 地与执行器竞争。 */
	async function resetBrowserTabs(
		initialUrl: string,
		opts?: { navigate?: boolean; awaitLoadMs?: number },
	): Promise<void> {
		// 销毁旧页面前先等待正在进行的会话收尾，避免迟到的异步回调附着到
		// 新标签页集合，或意外修改刚重建的浏览器状态。
		// 销毁旧页面前先等待正在进行的会话收尾，避免迟到的异步回调附着到
		// 新标签页集合，或意外修改刚重建的浏览器状态。
		await hooks.waitForIdleSessions()

		for (const [tabId, view] of browserViews) {
			if (view === browserView) continue
			hooks.getWindow().contentView.removeChildView(view)
			if (!view.webContents.isDestroyed()) view.webContents.close()
			hooks.getEngine()?.forget(tabId)
		}
		browserViews.clear()
		hooks.recording.resetOpenedPages()
		// 上面的销毁循环已逐个 forget；主标签页未被销毁，其缓存的 Playwright
		// Page 在 loadURL 导航后依然有效（CDP target 不变），保留它让 Record 点击
		// 时 pageFor 直接命中缓存。完整重置（browser:restart）单独调用 forgetAll。

		activeBrowserTabId = 'browser'
		if (!browserView || browserView.webContents.isDestroyed()) {
			browserView = new WebContentsView({ webPreferences: { sandbox: true } })
			browserViews.set(activeBrowserTabId, browserView)
			hooks.getWindow().contentView.addChildView(browserView)
		} else {
			browserViews.set(activeBrowserTabId, browserView)
		}
		browserView.setBounds(browserBounds)
		browserView.setVisible(false)
		browserSurfaceVisible = false
		syncBrowserVisibility()

		const startUrl = initialUrl || 'https://bosch.com.cn'
		if (opts?.navigate === false) {
			// 唯一导航由执行器首步 goto 完成（首步 navigate 的流程）；页面保持
			// 现状（about:blank 或上一会话地址），视图反正对用户隐藏。
			return
		}
		// 导航并等待完成（有界）：loadURL 的 promise 在 did-finish-load 时 resolve；
		// 失败吞掉（网络抖动等），超时不视为错误——后续 startUrl goto 有重试兜底。
		const load = browserView.webContents.loadURL(startUrl).catch(() => undefined)
		const budgetMs = Math.max(0, opts?.awaitLoadMs ?? 10_000)
		await Promise.race([load, new Promise((resolve) => setTimeout(resolve, budgetMs))])
	}

	/** Electron 回放专用开页工厂：禁止走 Playwright Target.createTarget。 */
	function createNativePlaybackPage(
		activate: boolean,
		log: (msg: string) => void = () => {},
	): (url?: string) => Promise<Page> {
		return async (url?: string): Promise<Page> => {
			// Electron 原生标签页是唯一事实来源；只有 CDP 能发现对应的
			// WebContentsView 后，才把 Playwright Page 交给执行器继续回放。
			const targetUrl = url && url !== 'about:blank' ? normalizeHttpUrl(url) : undefined
			const tabId = `tab-${Date.now()}-${browserViews.size}`
			const previousView = browserView
			const previousTabId = activeBrowserTabId
			log(`openPage: creating native tab ${tabId}${targetUrl ? ` for ${targetUrl}` : ''}`)
			const view = createNativeBrowserTab(tabId, targetUrl || 'about:blank', activate)
			try {
				const page = await hooks.getEngine()!.pageFor(tabId, view.webContents)
				log(`openPage: Playwright attached to ${tabId}`)
				return page
			} catch (err) {
				log(`openPage: failed for ${tabId}: ${(err as Error).message}`)
				browserViews.delete(tabId)
				hooks.getEngine()?.forget(tabId)
				hooks.getWindow().contentView.removeChildView(view)
				if (!view.webContents.isDestroyed()) view.webContents.close()
				if (browserView === view) {
					browserView = previousView
					activeBrowserTabId = previousTabId
					syncBrowserVisibility()
				}
				throw err
			}
		}
	}

	/** 回放期间浏览器 surface 尚未上报有效 bounds 时，用主窗口内容区兜底，避免新标签页不可见。 */
	function ensureBrowserBounds(): void {
		if (browserBounds.width > 1 && browserBounds.height > 1) return
		if (hooks.getWindow()?.isDestroyed()) return
		const content = hooks.getWindow().getContentBounds()
		browserBounds.x = 0
		browserBounds.y = 0
		browserBounds.width = Math.max(320, Math.round(content.width * 0.75))
		browserBounds.height = Math.max(240, Math.round(content.height * 0.75))
		for (const view of browserViews.values()) {
			if (view.webContents.isDestroyed()) continue
			view.setBounds(browserBounds)
		}
	}

	/** 主窗口创建后的初始 surface（创建 + 事件接线，原样搬迁自 createWindow）。 */
	function attachInitialSurface(): void {
		/* 浏览器直接嵌入主窗口内容区，不另建操作系统级子窗口。 */
		browserView = new WebContentsView({
			webPreferences: { sandbox: true },
		})
		browserViews.set(activeBrowserTabId, browserView)
		hooks.getWindow().contentView.addChildView(browserView)
		browserView.setBounds({ x: 0, y: 0, width: 1, height: 1 })
		browserView.setVisible(false)

		/* URL 变化转发给渲染进程（地址栏同步） */
		/** 初始页的 URL 变化转发（地址栏同步；录制重定向经 hooks 记事件）。 */
		const fwd = (url: string): void => {
			if (!hooks.getWindow().isDestroyed()) hooks.getWindow().webContents.send(EVENTS.browserUrlChanged, { url, tabId: activeBrowserTabId })
		}
		browserView.webContents.on('did-navigate', (_e, url: string) => fwd(url))
		browserView.webContents.on('did-navigate-in-page', (_e, url: string) => fwd(url))
		browserView.webContents.on('will-redirect', (_event, url, _isInPlace, isMainFrame) => {
			if (isMainFrame && hooks.recording.isActive()) hooks.recording.noteEvent({ action: 'autoRedirect', ts: Date.now(), tabId: activeBrowserTabId, url, title: browserView.webContents.getTitle(), previousUrl: browserView.webContents.getURL() })
		})
		browserView.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
			if (!isMainFrame || errorCode === -3) return
			if (!hooks.getWindow().isDestroyed()) {
				hooks.getWindow().webContents.send(EVENTS.browserError, { errorCode, errorDescription, url: validatedURL })
			}
		})
		browserView.webContents.on('did-start-loading', () => {
			if (!hooks.getWindow().isDestroyed()) hooks.getWindow().webContents.send(EVENTS.browserLoading, { loading: true })
		})
		browserView.webContents.on('did-stop-loading', () => {
			if (!hooks.getWindow().isDestroyed()) hooks.getWindow().webContents.send(EVENTS.browserLoading, { loading: false })
			syncBrowserVisibility()
		})

		/* 外链点击在内嵌浏览器里打开，不另起窗口 */
		browserView.webContents.setWindowOpenHandler(({ url }) => {
			const tabId = `tab-${Date.now()}-${browserViews.size}`
			const opened = createBrowserTab(tabId, url)
			browserView.setVisible(false)
			browserView = opened
			activeBrowserTabId = tabId
			hooks.getWindow().webContents.send(EVENTS.browserTabOpened, { tabId, url })
			if (hooks.recording.isSessionActive() && hooks.getEngine()) {
				void hooks.getEngine()!.pageFor(tabId, opened.webContents).then((page) => {
					return hooks.recording.attachOpenedPage(tabId, page)
				}).catch((err) => {
					console.warn(`[flowlink] popup 标签页录制附着失败：`, (err as Error).message)
				})
			}
			return { action: 'deny' }
		})
	}

	/** 窗口显示后的初始页面加载（fire-and-forget：网络失败不阻塞窗口）。 */
	function loadInitialPage(): void {
		// Don't make the first browser page's network response block the app window.
		try {
			void browserView.webContents.loadURL('https://bosch.com.cn').catch((err) => {
				console.error('[flowlink] 初始页面加载失败：', (err as Error).message)
			})
		} catch (err) {
			console.error('[flowlink] 初始页面加载失败：', (err as Error).message)
		}
	}

	/** 渲染层上报 bounds 的落地：合并更新（16ms 一帧），可见性由显式开关控制。 */
	function applyRendererBounds(rect: { x: number; y: number; width: number; height: number }): void {
		// ResizeObserver 会频繁上报尺寸；合并更新，约每帧只调整一次原生视图，
		// 同时保留由主进程显式控制的可见状态。
		browserSurfaceVisible = true
		browserBounds.x = Math.round(rect.x)
		browserBounds.y = Math.round(rect.y)
		browserBounds.width = Math.max(1, Math.round(rect.width))
		browserBounds.height = Math.max(1, Math.round(rect.height))
		if (!browserView) return
		if (browserBoundsTimer) clearTimeout(browserBoundsTimer)
		browserBoundsTimer = setTimeout(() => {
			if (!browserView || browserView.webContents.isDestroyed()) return
			for (const view of browserViews.values()) {
				view.setBounds(browserBounds)
			}
			syncBrowserVisibility()
		}, 16)
	}

	/** browser:hide：只关可见开关（bounds 保留，重开无需重报）。 */
	function hideSurface(): void {
		browserSurfaceVisible = false
		syncBrowserVisibility()
	}

	/** 回放启动时显式恢复可见并补齐兜底 bounds。 */
	function markSurfaceVisible(): void {
		browserSurfaceVisible = true
		ensureBrowserBounds()
		syncBrowserVisibility()
	}

	/** 录制导航入口的 URL 归一：补协议 + http(s) 白名单（渲染层输入不可信）。 */
	function normalizeHttpUrl(value: string): string {
		const input = String(value || '').trim()
		let normalized = input
		if (!/^https?:\/\//i.test(normalized)) {
			const usesLocalHttp = /^(localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.test(normalized)
			normalized = `${usesLocalHttp ? 'http' : 'https'}://${normalized}`
		}
		let parsed: URL
		try {
			parsed = new URL(normalized)
		} catch {
			throw new Error('请输入有效的网址')
		}
		if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
			throw new Error('只支持 http 或 https 网址')
		}
		return parsed.href
	}

	/** browser:restart：丢弃式结束录制、拒绝回放中重启、整体重置并预热附着。 */
	async function restart(initialUrl: string): Promise<string> {
		// 重启浏览器前串行结束正在进行的录制；不保留半截数据，确保测试
		// 总是从一个干净的原生标签页集合开始。
		await hooks.recording.stopActiveRecording()
		// 回放进行中不允许重启：重启会销毁回放附着的页面，把运行中的 Test 杀掉。
		// 空闲重置（打开工作区时的默认 URL 恢复）与 Test 启动存在异步竞态，
		// 必须在进程边界拒绝而不是依赖渲染层时序。
		if (hooks.recording.isPlaying()) throw new Error('回放正在进行，无法重启浏览器')
		const normalized = String(initialUrl || 'https://bosch.com.cn').trim() || 'https://bosch.com.cn'
		let startUrl = normalized
		try {
			// 重启入口也位于进程边界，因此重新验证协议，不信任渲染层输入。
			const parsed = new URL(normalized)
			if (!['http:', 'https:'].includes(parsed.protocol)) startUrl = 'https://bosch.com.cn'
			else startUrl = parsed.href
		} catch {
			startUrl = 'https://bosch.com.cn'
		}

		await resetBrowserTabs(startUrl)
		// 完整重置路径：主标签页的附着缓存也一并放弃，随后后台重新预热。
		const engine = hooks.getEngine()
		engine?.forgetAll()
		void engine?.pageFor(activeBrowserTabId, browserView.webContents).catch(() => {})
		return browserView.webContents.getURL() || startUrl
	}

	/** browser:createTab：空白新页 + 会话进行中的 Playwright/rrweb 附着。 */
	async function openTab(): Promise<{ tabId: string; url: string }> {
		const tabId = `tab-${Date.now()}-${browserViews.size}`
		createBrowserTab(tabId, 'about:blank')
		if (hooks.recording.isSessionActive() && hooks.getEngine()) {
			try {
				const view = browserViews.get(tabId)!
				const page = await hooks.getEngine()!.pageFor(tabId, view.webContents)
				await hooks.recording.attachOpenedPage(tabId, page)
			} catch (err) {
				console.warn(`[flowlink] 新标签页录制附着失败：`, (err as Error).message)
			}
		}
		return { tabId, url: browserViews.get(tabId)?.webContents.getURL() || 'https://bosch.com.cn' }
	}

	/** browser:switchTab：切换活动视图；录制中记 tabActivated + rrweb 激活。 */
	function activateTab(tabId: string): string {
		const next = browserViews.get(tabId)
		if (!next) return browserView.webContents.getURL()
		if (browserView !== next) {
			browserView.setVisible(false)
			browserView = next
			activeBrowserTabId = tabId
			if (hooks.recording.isMainLoopActive()) {
				hooks.recording.noteTabActivated(tabId, next.webContents.getURL(), next.webContents.getTitle())
			}
		}
		browserView.setBounds(browserBounds)
		browserSurfaceVisible = true
		syncBrowserVisibility()
		return browserView.webContents.getURL()
	}

	/** browser:closeTab：销毁视图与附着缓存、清理录制附加页；主标签页不可关。 */
	function closeTab(tabId: string): boolean {
		if (tabId === 'browser' || !browserViews.has(tabId)) return false
		const view = browserViews.get(tabId)!
		if (hooks.recording.isMainLoopActive()) hooks.recording.noteTabClosed(tabId, view.webContents.getURL(), view.webContents.getTitle())
		hooks.getWindow().contentView.removeChildView(view)
		view.webContents.close()
		browserViews.delete(tabId)
		hooks.getEngine()?.forget(tabId)
		hooks.recording.purgeClosedPages()
		if (activeBrowserTabId === tabId) {
			activeBrowserTabId = 'browser'
			browserView = browserViews.get('browser')!
			browserView.setBounds(browserBounds)
			syncBrowserVisibility()
		}
		return true
	}

	return {
		attachInitialSurface,
		loadInitialPage,
		applyRendererBounds,
		hideSurface,
		restart,
		openTab,
		activateTab,
		closeTab,
		markSurfaceVisible,
		reset: resetBrowserTabs,
		normalizeHttpUrl,
		createNativePlaybackPage,
		getActiveTabId: () => activeBrowserTabId,
		getActiveView: () => browserView,
		getView: (tabId: string) => browserViews.get(tabId),
		getViews: () => browserViews.entries(),
	}
}
