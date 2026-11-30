/**
 * 回放会话协调器：Test 运行、前缀回放（节点重录）、停止与人工步骤确认等待。
 *
 * 函数体从 main.ts 原样搬迁（3.5）：会话状态（playPromise/abort 控制器/
 * 人工确认等待表）归本工厂；浏览器标签页、引擎、窗口、任务存储经 deps 注入。
 * AI 接管的编排由 playback/ai-continue.ts 承接（经 deps 注入 waitForUserOperation）。
 */
import type { BrowserWindow } from 'electron'
import type { Page } from 'playwright-core'

import { flattenSteps, playOnPage, prefixSteps, type RunResult } from '../../engine/executor/src/index.js'
import { loadFlow, makeId, parseFlow, type Flow, type Step } from '../../engine/schema/src/index.js'
import { aiTakeoverInProgress, abortAiTakeover } from '../ai/ai-takeover.js'
import type { BrowserTabs } from '../browser/browser-tabs.js'
import type { EngineBridge } from '../browser/engine-bridge.js'
import { EVENTS } from '../ipc/channels.js'
import { gateReferenceVariables } from '../reference/reference-persistence.js'
import type { TaskStore } from '../tasks/task-store.js'
import { perf } from '../infra/perf.js'
import { setTimeout as sleep } from 'node:timers/promises'

export interface PlaybackCoordinatorDeps {
	getTabs(): BrowserTabs
	getEngine(): EngineBridge | undefined
	getWindow(): BrowserWindow
	getTaskStore(): TaskStore
	getArtifactsRoot(): string
}

export interface PlaybackRunOptions {
	taskCode: string
	recordingId: string
	variables?: Record<string, string>
	/** AI 单步接管成功后的续跑起点（扁平下标）：>0 时保留浏览器现场、不重置标签页。 */
	resumeFromStepIndex?: number
}

export interface PlaybackPrefixOptions {
	taskCode: string
	recordingId: string
	stepCount: number
}

export interface PlaybackCoordinator {
	/** playback:runPrefix 的业务逻辑（前缀回放 + 原生 tabId 映射收集）。 */
	runPrefix(opts: PlaybackPrefixOptions): Promise<unknown>
	/** playback:run 的业务逻辑（完整 Test 运行，含 Reference 闸门与 lastRun 写入）。 */
	run(opts: PlaybackRunOptions): Promise<RunResult>
	/** playback:continueUserOperation 的业务逻辑。 */
	continueUserOperation(token: string): boolean
	/** playback:stop 的业务逻辑（AI 接管优先中止，其次 abort 回放）。 */
	stop(): Promise<boolean>
	/** 等待在途回放收尾（无在途时立即返回；错误吞掉，与原 waitForIdleSessions 一致）。 */
	whenIdle(): Promise<void>
	/** 回放主循环进行中（playPromise 存在；browser-tabs 的附着/空闲门用）。 */
	isPlaying(): boolean
	/** 供 AI 接管等待人工确认复用（playback:userOperation 通道）。 */
	waitForUserOperation(opts: { stepId: string; prompt: string; signal?: AbortSignal }): Promise<void>
}

/** 创建回放协调器：闭包持有会话状态与人工确认等待表；deps 全部延迟取值。 */
export function createPlaybackCoordinator(deps: PlaybackCoordinatorDeps): PlaybackCoordinator {
	let playPromise: Promise<RunResult> | null = null
	let playAbortController: AbortController | null = null
	const pendingUserOperationWaits = new Map<string, () => void>()

	/** 按标签页顺序附着 Playwright（附着失败的页跳过；全失败才报错）。 */
	async function attachPlaybackPages(): Promise<Page[]> {
		// 按原生标签页 Map 的顺序提供初始页面；回放期间新建的标签页则由
		// EngineBridge 与 openPage 回调另外建立映射。
		const seedPages: Page[] = []
		for (const [tabId, view] of deps.getTabs().getViews()) {
			try {
				seedPages.push(await deps.getEngine()!.pageFor(tabId, view.webContents))
			} catch (err) {
				console.warn(`[flowlink] 回放时附着标签页 ${tabId} 失败：`, (err as Error).message)
			}
		}
		if (!seedPages.length) throw new Error('没有可用的内嵌浏览器标签页用于回放')
		return seedPages
	}

	/** 宿主侧「等待用户操作/人工步骤确认」：token + playback:userOperation 事件。 */
	function hostWaitForUserOperation(opts: {
		stepId: string
		prompt: string
		signal?: AbortSignal
	}): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const token = makeId('user-operation')
			/** 等待结束的统一清理：删 token + 解除 abort 监听，恰好一次。 */
		const cleanup = (): void => {
				pendingUserOperationWaits.delete(token)
				opts.signal?.removeEventListener('abort', onAbort)
			}
			/** 取消路径：以可识别错误拒绝（执行器把人工步骤等待标记为取消）。 */
		const onAbort = (): void => {
				cleanup()
				reject(new Error('用户操作等待已取消'))
			}
			if (opts.signal?.aborted) {
				onAbort()
				return
			}
			pendingUserOperationWaits.set(token, () => {
				cleanup()
				resolve()
			})
			opts.signal?.addEventListener('abort', onAbort, { once: true })
			if (deps.getWindow().isDestroyed()) {
				cleanup()
				reject(new Error('应用窗口已关闭，无法继续用户操作等待'))
				return
			}
			deps.getWindow().webContents.send(EVENTS.playbackUserOperation, { token, stepId: opts.stepId, prompt: opts.prompt })
		})
	}

	/**
	 * 前缀回放（节点重录的前置状态准备）：截取前 N 步构造临时 Flow（剥离
	 * execution 标记按证据自动预放），重置浏览器后机械预放，并等待全部新建
	 * 页面拿到原生 tabId 映射再返回——渲染层拿 tabIds 接续重录。
	 */
	async function runPrefix(opts: PlaybackPrefixOptions): Promise<unknown> {
		if (playPromise) throw new Error('已有回放正在进行')
		const engine = deps.getEngine()
		if (!engine) throw new Error('引擎未就绪（CDP 连接失败）')
		if (!Number.isInteger(opts?.stepCount) || opts.stepCount < 0) {
			throw new Error('stepCount 必须是非负整数')
		}
		const store = deps.getTaskStore()
		const task = store.get(opts.taskCode)
		const recordingMeta = task?.recordings.find((r) => r.id === opts.recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')
		const flow = await loadFlow(recordingMeta.flowFile)
		const flattened = flattenSteps(flow.steps)
		// 限制前缀长度到实际步骤数，避免调用方传入过大索引改变切片语义。
		const stepCount = Math.min(opts.stepCount, flattened.length)
		if (stepCount === 0) {
			return {
				ok: true,
				flowId: flow.id,
				runId: '',
				steps: [],
				metrics: { totalMs: 0, passCount: 0, failCount: 0 },
			} satisfies RunResult
		}
		// 只构造并验证临时前缀 Flow；节点重录不得改写原 Flow 或其最近
		// 一次运行记录。
		// 前缀回放是机械的浏览器状态准备（为重录接续），不是 Test 运行，且未接线
		// 用户确认回调：剥离 execution 标记，一律按录制证据自动预放（含 manual 步）。
		/** 递归剥离 execution 标记（前缀预放不接线人工确认回调）。 */
		const stripExecution = (list: Step[]): Step[] =>
			list.map((step) => {
				if (step.kind === 'group') return { ...step, steps: stripExecution(step.steps) }
				const { execution, ...rest } = step as Step & { execution?: string }
				return execution === undefined ? step : (rest as Step)
			})
		const prefixFlow = parseFlow(
			{ ...flow, steps: stripExecution(prefixSteps(flow.steps, stepCount)) },
			`${recordingMeta.flowFile}#prefix-${stepCount}`,
		)
		// 前缀回放需要从 Flow 的起始 URL 重建环境；之后保持页面不刷新，
		// 录制才能直接接续回放抵达的状态。
		// 首步是 navigate 时传 navigate:false，由执行器首步 goto 做唯一导航
		// （消除 loadURL 与 goto 的双导航竞态，见 tabs.reset 注释）。
		const firstStepIsNavigate = flattened[0]?.step.kind === 'navigate'
		await deps.getTabs().reset(flow.meta.env.startUrl, firstStepIsNavigate ? { navigate: false } : {})
		const seedPages = await attachPlaybackPages()
		const tabIds = [...deps.getTabs().getViews()].map(([id]) => id)
		const registrations = new Set<Promise<void>>()
		playAbortController = new AbortController()
		playPromise = playOnPage({
			page: seedPages[0],
			pages: seedPages,
			flow: prefixFlow,
			artifactsRoot: deps.getArtifactsRoot(),
			timeoutMs: 15_000,
			stepDelayMs: 350,
			highlightSteps: true,
			stopOnFailure: true,
			skipNavigate: false,
			openPage: deps.getTabs().createNativePlaybackPage(false, (msg) => console.log(`[playback:prefix] ${msg}`)),
			onPage: (page, index) => {
				// Playwright 回调可能先于原生标签页映射登记；用有限轮询等待
				// EngineBridge 完成映射，超时则让整次前缀操作明确失败。
				if (tabIds[index]) return
				const pending = (async () => {
					for (let attempt = 0; attempt < 40; attempt++) {
						const tabId = engine.tabIdForPage(page)
						if (tabId) {
							tabIds[index] = tabId
							return
						}
						await sleep(50)
					}
					throw new Error(`回放标签页 ${index} 缺少原生 tabId 映射`)
				})()
				pending.catch(() => undefined)
				registrations.add(pending)
			},
			onLog: (msg) => console.log(`[playback:prefix:${flow.id}] ${msg}`),
		})
		try {
			const result = await playPromise
			// 等待所有新建页面都拿到原生 ID，再返回给渲染层继续节点重录。
			await Promise.all(registrations)
			return { ...result, tabIds }
		} catch (err) {
			// 即使回放失败，也收齐映射 Promise，避免后台任务跨会话残留。
			await Promise.allSettled(registrations)
			return { ok: false, error: (err as Error).message } as unknown as RunResult
		} finally {
			playPromise = null
		}
	}

	/**
	 * 完整 Test 运行：Reference 闸门 → 重置/续跑现场 → playOnPage 逐步执行 →
	 * 结果事件与 lastRun 写入（resume 失败为 assisted 循环中间态，不覆盖）。
	 */
	async function run(opts: PlaybackRunOptions): Promise<RunResult> {
		if (playPromise) throw new Error('已有回放正在进行')
		const engine = deps.getEngine()
		if (!engine) throw new Error('引擎未就绪（CDP 连接失败）')
		if (
			opts.variables !== undefined &&
			(!opts.variables ||
				typeof opts.variables !== 'object' ||
				Array.isArray(opts.variables) ||
				Object.entries(opts.variables).some(
					([name, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string',
				))
		) {
			throw new Error('回放变量无效')
		}
		if (
			opts.resumeFromStepIndex !== undefined &&
			(!Number.isInteger(opts.resumeFromStepIndex) || opts.resumeFromStepIndex < 0)
		) {
			throw new Error('resumeFromStepIndex 无效（需为非负整数）')
		}

		const store = deps.getTaskStore()
		const task = store.get(opts.taskCode)
		const recordingMeta = task?.recordings.find((r) => r.id === opts.recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')

		const flow: Flow = await loadFlow(recordingMeta.flowFile)
		/* Reference 统一校验闸门：回放启动前一次性收集全部违规（对象 label+规则+原因），
		 * 有违规以结构化错误拒绝启动；无违规把解析后值表（公式求值/大小写转换/空串填充/
		 * 附件→工件内绝对路径）传给 executor——executor 不再承担缺失失败职责（仅防御性
		 * 拒绝未知机器键模板引用）。非必填且无值/默认/公式的对象以空串注入（既定语义变化）。 */
		const gate = await gateReferenceVariables(flow.variables, opts.variables ?? {}, recordingMeta.artifactsDir)
		if (!gate.ok) {
			throw new Error(`REFERENCE_VALIDATION:${JSON.stringify(gate.issues)}`)
		}
		if (gate.injectedEmpty.length) {
			console.log(
				`[playback:${flow.id}] 空串注入对象（非必填缺失）：${gate.injectedEmpty.join(', ')}`,
			)
		}
		const resolvedVariables = gate.values
		const flattenedSteps = flattenSteps(flow.steps)
		// 续跑下标钳制到扁平长度（超界 = 全部 bypassed，执行器自然空转收尾）。
		const startCursor =
			opts.resumeFromStepIndex === undefined
				? 0
				: Math.min(opts.resumeFromStepIndex, flattenedSteps.length)

		if (startCursor > 0) {
			// AI 单步接管后的续跑：不 resetBrowserTabs——浏览器里的页面/标签页/登录
			// 状态就是 AI 执行完那一步后的现场，重置会毁掉它。执行器从 startCursor
			// 起步，之前步骤报 bypassed skip。
			console.log(`[playback:${flow.id}] resume from flat step ${startCursor + 1} (after AI single-step takeover)`)
		} else {
			// 每次完整测试均从录制声明的起始 URL 重新建页，而不是沿用用户当前浏览状态
			// （全新浏览器语义，见 tabs.reset）。
			// 首个可执行步骤是 navigate 时传 navigate:false：执行器会跳过 startUrl
			// 导航、由首步 goto 做唯一导航——不再与本函数的 loadURL 双导航在途竞争
			// （间歇 net::ERR_ABORTED 的根因）。
			const firstStepIsNavigate = flattenedSteps[0]?.step.kind === 'navigate'
			await deps.getTabs().reset(flow.meta.env.startUrl, firstStepIsNavigate ? { navigate: false } : {})
		}
		const seedPages = await attachPlaybackPages()
		// Test 运行由用户主动触发，浏览器 surface 必然位于 Test 布局。tabs.reset
		// 会隐藏视图，而渲染端的 bounds 上报有几何去重、回放期间布局不变时不会重报；
		// 这里显式恢复可见（与 createNativeBrowserTab 同语义），避免整个回放期间
		// 浏览器区域空白。
		deps.getTabs().markSurfaceVisible()

		playAbortController = new AbortController()
		playPromise = playOnPage({
			page: seedPages[0],
			pages: seedPages,
			flow,
			artifactsRoot: deps.getArtifactsRoot(),
			timeoutMs: 15_000,
			stepDelayMs: 350,
			highlightSteps: true,
			stopOnFailure: true,
			variables: resolvedVariables,
			...(startCursor > 0 ? { startCursor } : {}),
			abortSignal: playAbortController.signal,
			waitForUserOperation: ({ stepId, prompt, signal }) =>
				hostWaitForUserOperation({ stepId, prompt, signal }),
			openPage: deps.getTabs().createNativePlaybackPage(true, (msg) => console.log(`[playback:${flow.id}] ${msg}`)),
			onStep: (r) => {
				if (!deps.getWindow().isDestroyed())
					deps.getWindow().webContents.send(EVENTS.playbackStep, r)
			},
			onLog: (msg) => {
				console.log(`[playback:${flow.id}] ${msg}`)
			},
		})

		try {
			const result = await playPromise
			// 先推送最终结果，再更新持久化摘要；步骤详情仍由运行产物保存。
			if (!deps.getWindow().isDestroyed())
				deps.getWindow().webContents.send(EVENTS.playbackDone, result)

			/* 更新 lastRun。
			 * assisted 循环（渲染端 runAiAssistedTest）中的 resume 失败是中间态：
			 * 不写 lastRun（失败态已由循环的初始 run 记录），避免中间失败覆盖；
			 * resume 成功即循环终态，写最终结果。非 resume 运行照写。 */
			if (startCursor === 0 || result.ok) {
				await store.patchRecording(opts.taskCode, opts.recordingId, {
					lastRun: {
						ok: result.ok,
						at: new Date().toISOString(),
						pass: result.metrics.passCount,
						fail: result.metrics.failCount,
					},
				})
			}

			return result
		} catch (err) {
			// 执行器异常通过事件和 IPC 返回值双向通知，以兼容订阅式与请求式调用方。
			const message = (err as Error).message
			if (!deps.getWindow().isDestroyed())
				deps.getWindow().webContents.send(EVENTS.playbackError, { message })
			return { ok: false, error: message } as unknown as RunResult
		} finally {
			playPromise = null
			playAbortController = null
		}
	}

	/** 渲染层人工确认到达：按 token 唤醒等待中的 run（无效 token 返回 false）。 */
	function continueUserOperation(token: string): boolean {
		const resume = pendingUserOperationWaits.get(token)
		if (!resume) return false
		resume()
		return true
	}

	/** 停止：AI 接管进行中则先中止接管；否则 abort 回放并等其收尾。 */
	async function stop(): Promise<boolean> {
		if (aiTakeoverInProgress()) {
			await abortAiTakeover()
			return true
		}
		if (!playAbortController) return false
		playAbortController.abort()
		if (playPromise) {
			const current = playPromise
			await current.catch(() => undefined)
		}
		return true
	}

	return {
		runPrefix,
		run,
		continueUserOperation,
		stop,
		whenIdle: async () => {
			if (playPromise) await playPromise.catch(() => undefined)
		},
		isPlaying: () => Boolean(playPromise),
		waitForUserOperation: hostWaitForUserOperation,
	}
}
