/**
 * FlowLink 主进程（装配层）。
 *
 * 职责：
 * 1. 以 --remote-debugging-port=0 启动，EngineBridge 通过 CDP 附着 Playwright 到内嵌浏览器
 * 2. 装配窗口（shell）、内嵌浏览器（browser）、录制/回放会话与各域 IPC handler
 * 3. 持有录制/回放会话状态与 Flow 持久化；页面执行与数据持久化由引擎负责
 *
 * shell/startup-env 必须是第一条 import：其模块加载期副作用（CDP 开关、
 * 日志环境）先于其他模块体与 worker 创建生效。
 * esbuild 直接打包本地 TS 源码；capture.js 作为 engine 下的静态资源随包分发。
 */
import './shell/startup-env.js'
import { app, ipcMain, session } from 'electron'
import { EVENTS, INVOKE_CHANNELS } from './ipc/channels.js'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

import { TaskStore, type RecordingMeta, type TaskProfilePatch } from './tasks/task-store.js'
import { EngineBridge } from './browser/engine-bridge.js'
import { createBrowserTabs, type BrowserTabs } from './browser/browser-tabs.js'
import { createRecordingCoordinator } from './recording/recording-coordinator.js'
import { createMainWindow, getMainWindow, loadAndShow, openDevToolsIfConfigured, waitForCdpPort } from './shell/main-window.js'
import { disposePiWorker, getGenerationSkills, getPromptTemplates, getPiProxyOptions, getTakeoverModelConfig, piStatus, prewarmPi, runPiPrompt } from './ai/pi-agent.js'
import { aiTakeoverInProgress, abortAiTakeover, startAiTakeover, type GateEvaluation, type TakeoverEvidence, type TakeoverEvidenceNode, type TakeoverEvidencePage } from './ai/ai-takeover.js'
import { perf, perfSinceAppStart } from './infra/perf.js'
import { elementKey, generateRefinedFlow, projectFlows, type ReanchorEntry } from './ai/ai-refine.js'
import { gateReferenceVariables, saveVariablesWithAttachments, type AttachmentUpload } from './reference/reference-persistence.js'
import { EmptyRecordingError, recordOnPage, writeFlowForgeArchive, resolveSystem, type CaptureTab, type HostCaptureEvent, type RecordResult } from '../engine/recorder/src/index.js'
import { evaluateAssertion, flattenSteps, playOnPage, prefixSteps, type RunResult, type VerifyDeps } from '../engine/executor/src/index.js'
import { resolve as resolveElement } from '../engine/resolver/src/index.js'
import {
	REFERENCE_TYPES,
	REFERENCE_FILE_EXTENSIONS,
	TYPE_DISPLAY,
	isInsideDirectory,
	planReferenceFileTarget,
	referenceTypeFromFileName,
	resolveAttachmentPath,
	validateReferences,
} from '../engine/reference/src/index.js'
import { loadFlow, parseFlow, saveFlow, makeId, VariableSchema, type Assertion, type Candidate, type ElementRef } from '../engine/schema/src/index.js'
import { attachRrwebPage, recordRrwebActivation, startRrwebRecording, stopRrwebRecording, type RrwebPageSeed } from './rrweb/rrweb-capture.js'
import { appLog, appLogFields } from './infra/app-logger.js'
import type { Flow, Step } from '../engine/schema/src/index.js'
import type { Page } from 'playwright-core'

const __dirname = dirname(fileURLToPath(import.meta.url))

/** 生成结果结构摘要（日志诊断用）：steps=N 只是顶层数组长度，业务分组是嵌套的 kind:'group' 步骤。 */
type StructureStep = { kind?: string; label?: string; steps?: StructureStep[] }
function describeFlowStructure(steps: StructureStep[]): string {
	const groups: string[] = []
	let totalActions = 0
	const walk = (list: StructureStep[]): void => {
		for (const step of list) {
			if (step.kind === 'group') {
				groups.push(step.label ?? '(unlabeled)')
				walk(step.steps ?? [])
			} else {
				totalActions += 1
			}
		}
	}
	walk(steps)
	return `topLevel=${steps.length} groups=[${groups.join('|')}] nestedActions=${totalActions}`
}

/* Electron CDP：Playwright connectOverCDP 的前提 */
app.commandLine.appendSwitch('remote-debugging-port', '0')

/* browser-use SDK 默认开启匿名遥测；企业环境一律关闭（SDK 侧另有 telemetry:false 双保险）。 */
process.env.DO_NOT_TRACK ||= '1'

/**
 * 主进程协调状态：Electron 持有原生浏览器视图及其显隐状态；渲染进程只
 * 能通过受限的 IPC 桥请求操作，页面执行与数据持久化仍由主进程和引擎负责。
 * 录制与回放同一时刻各自只允许一个会话；下方 Promise 与控制器用于串联
 * Stop、重启和应用退出，确保这些入口最终汇合到一致的清理流程。
 * 浏览器视图状态（browserView/browserViews/bounds/可见性）自 3.3 起归
 * browser/browser-tabs.ts 所有，本模块经 tabs 访问器读写。
 */
let taskStore: TaskStore
let engine: EngineBridge
let artifactsRoot = ''
let flowsRoot = ''

/**
 * 录制会话协调器（状态与函数体自 3.4 起归 recording/recording-coordinator.ts）。
 * 先于 tabs 创建：tabs 的 hooks 经 late-binding getter 引用本协调器。
 */
const recording = createRecordingCoordinator({
	getTabs: () => tabs,
	getEngine: () => engine,
	getWindow: () => getMainWindow()!,
	getTaskStore: () => taskStore,
	getPaths: () => ({ artifactsRoot, flowsRoot }),
})

/**
 * 内嵌浏览器协调器：函数体从本文件原样搬迁（对录制/回放的读写改为 hooks）。
 * 录制侧响应由 recording.tabsHooks 提供；回放门（isPlaying/isSessionActive）
 * 留在本文件（playPromise 属回放域，3.5 归 PlaybackCoordinator）。
 */
let tabs: BrowserTabs = createBrowserTabs({
	getWindow: () => getMainWindow()!,
	getEngine: () => engine,
	recording: {
		...recording.tabsHooks,
		isPlaying: () => Boolean(playPromise),
		isSessionActive: () => Boolean(recording.isMainLoopActive() || playPromise),
	},
	waitForIdleSessions: async () => {
		await recording.whenIdle()
		if (playPromise) await playPromise.catch(() => undefined)
	},
})

const pendingUserOperationWaits = new Map<string, () => void>()

/* ---------------- 回放会话状态 ---------------- */
let playPromise: Promise<RunResult> | null = null
let playAbortController: AbortController | null = null

/* ================================================================ */
/* 启动                                                              */
/* ================================================================ */

app.whenReady().then(async () => {
	perfSinceAppStart('startup:whenReady')
	// 先创建持久化目录，再注册可能写入这些目录的操作；随后等待 Electron
	// 分配并写入随机 CDP 端口，以便引擎桥接建立连接。
	const userData = app.getPath('userData')
	artifactsRoot = join(userData, 'flowlink', 'artifacts')
	flowsRoot = join(userData, 'flowlink', 'flows')
	await mkdir(artifactsRoot, { recursive: true })
	await mkdir(flowsRoot, { recursive: true })

	taskStore = new TaskStore(join(userData, 'flowlink', 'tasks.json'))

	registerIpc()
	await createWindow()

	/* CDP 端口就绪后再建 EngineBridge（避免 pageFor 时端口还没写出来） */
	try {
		await waitForCdpPort(userData)
		engine = new EngineBridge(userData)
		// 预热 CDP 附着与页面标记发现：后台进行，失败绝不阻塞或搞挂启动；
		// recording:start 的「引擎未就绪」守卫保持不变。
		void engine.pageFor(tabs.getActiveTabId(), tabs.getActiveView().webContents).catch(() => {})
	} catch (err) {
		console.error('[flowlink] EngineBridge 初始化失败：', (err as Error).message)
	}

})

app.on('window-all-closed', () => {
	recording.abortActive()
	app.quit()
})

app.on('before-quit', () => disposePiWorker())

/* ================================================================ */
/* 窗口 + 内嵌浏览器                                                  */
/* ================================================================ */

async function createWindow(): Promise<void> {
	/* 窗口本体（shell/main-window）→ 内嵌浏览器 surface 与监听（browser/browser-tabs）
	 * → 加载渲染层并显示 → 初始页面 → 开发工具：分段顺序与拆分前逐行一致。 */
	const win = createMainWindow()
	tabs.attachInitialSurface()
	await loadAndShow(win)
	tabs.loadInitialPage()
	openDevToolsIfConfigured(win)
}

/* ================================================================ */
/* IPC                                                              */
/* ================================================================ */

function managedDirectChild(root: string, targetPath: string, description: string): string {
	const target = resolve(targetPath)
	const rel = relative(resolve(root), target)
	if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep)) {
		throw new Error(`Refusing to remove ${description} outside its managed directory`)
	}
	return target
}

async function removeRecordingFiles(recording: RecordingMeta): Promise<void> {
	const directories = new Set<string>()
	const files = new Set<string>()
	const artifactDir = managedDirectChild(artifactsRoot, recording.artifactsDir, 'recording artifacts')
	if (basename(artifactDir) !== recording.id) {
		throw new Error('Refusing to remove recording artifacts with a mismatched ID')
	}
	directories.add(artifactDir)

	const flowFile = managedDirectChild(flowsRoot, recording.flowFile, 'Flow file')
	// makeId 生成 recording_<ts>_<rand>（下划线），普通录制为 <ts>-<taskCode>；
	// 两种都由本应用生成，删除守卫都要放行。
	if (!/^(?:\d+-[\w-]+|recording[-_][\w-]+)\.json$/i.test(basename(flowFile))) {
		throw new Error('Refusing to remove a Flow file with an invalid generated name')
	}
	files.add(flowFile)
	files.add(`${flowFile}.bak`)
	files.add(flowFile.replace(/\.json$/i, '.raw.json'))

	const captureDirs = [recording.captureDir].filter((path): path is string => !!path)
	for (const frame of recording.frames ?? []) {
		const framePath = resolve(frame)
		const rel = relative(resolve(artifactsRoot), framePath)
		const parts = rel.split(sep)
		if (
			parts.length === 4 &&
			parts[0].startsWith('recording-') &&
			parts[1] === 'record' &&
			parts[2] === 'video' &&
			/^frame-\d+\.png$/i.test(parts[3])
		) {
			captureDirs.push(join(artifactsRoot, parts[0]))
		}
	}
	for (const captureDir of new Set(captureDirs)) {
		const managedDir = managedDirectChild(artifactsRoot, captureDir, 'recording capture')
		if (!basename(managedDir).startsWith('recording-')) {
			throw new Error('Refusing to remove an invalid recording capture directory')
		}
		directories.add(managedDir)
	}

	for (const directory of directories) await rm(directory, { recursive: true, force: true })
	for (const file of files) await rm(file, { force: true })
}

/** 把（已通过 schema 校验的）细化 Flow 保存为一条全新的 isRefined 录制；永不覆盖已有录制。 */
async function persistMergedFlow(taskCode: string, flow: Flow, name: string): Promise<RecordingMeta> {
	const recordingId = makeId('recording')
	const artifactsDir = join(artifactsRoot, recordingId)
	const flowFile = join(flowsRoot, `${recordingId}.json`)
	await mkdir(artifactsDir, { recursive: true })
	await saveFlow(flow, flowFile)
	const recording: RecordingMeta = {
		id: recordingId,
		name,
		flowFile,
		artifactsDir,
		createdAt: new Date().toISOString(),
		steps: flow.steps.length,
		posterFile: '',
		frames: [],
		stepScreenshots: [],
		isRefined: true,
	}
	await taskStore.addRecording(taskCode, recording)
	return recording
}

/* ================================================================ */
/* REFINED 单线演进：pending 暂存（Confirm/Discard 决议）与生效前快照 */
/* ================================================================ */

/** pending 文件（artifacts/<flowId>/pending.json）的单槽数据形状。 */
interface FlowPending {
	version: 1
	createdAt: string
	source: 'refine' | 'takeover-repair'
	/** 完整且已通过 parseFlow 校验的 Flow。 */
	flow: Flow
	summary: string
	risks: string[]
	/** 生成 pending 时正式 Flow 的 version；Confirm 时必须与当前 version 一致。 */
	baseVersion: number
}

const PENDING_SOURCES = ['refine', 'takeover-repair'] as const

function pendingPathOf(recording: RecordingMeta): string {
	return join(recording.artifactsDir, 'pending.json')
}

/** 原子写小 JSON（tmp + rename；临时文件与目标同目录保证 rename 原子性）。 */
async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
	await mkdir(dirname(file), { recursive: true })
	const tmp = `${file}.tmp`
	await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
	await rename(tmp, file)
}

/** 读 pending：文件不存在/损坏时返回 null（文件是唯一事实源，标记仅作提示）。 */
async function readPending(recording: RecordingMeta): Promise<FlowPending | null> {
	try {
		const raw = JSON.parse(await readFile(pendingPathOf(recording), 'utf8')) as FlowPending
		if (
			!raw ||
			typeof raw !== 'object' ||
			raw.version !== 1 ||
			!raw.flow ||
			typeof raw.flow !== 'object' ||
			typeof raw.baseVersion !== 'number'
		) {
			return null
		}
		return raw
	} catch {
		return null
	}
}

interface FlowHistoryEntry {
	version: number
	at: string
	source: 'human' | 'refine-apply' | 'repair-apply'
	summary: string
}

/**
 * 生效前历史快照：把即将被覆盖的完整旧版 Flow 存入
 * artifacts/<flowId>/history/v<N>-<ts>.json，并维护 index.json 条目表。
 * 只存不用（无查看 UI）；任何写失败只记日志，绝不阻塞流程生效主流程。
 */
async function writeFlowHistorySnapshot(
	recording: RecordingMeta,
	flowBefore: Flow,
	source: FlowHistoryEntry['source'],
	summary: string,
): Promise<void> {
	try {
		const dir = join(recording.artifactsDir, 'history')
		const now = new Date()
		const pad = (value: number) => String(value).padStart(2, '0')
		const ts =
			`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
			`-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
		await writeJsonAtomic(join(dir, `v${flowBefore.version}-${ts}.json`), flowBefore)
		const indexFile = join(dir, 'index.json')
		let entries: FlowHistoryEntry[] = []
		try {
			const parsed = JSON.parse(await readFile(indexFile, 'utf8')) as { entries?: unknown }
			if (Array.isArray(parsed?.entries)) {
				entries = parsed.entries.filter(
					(entry): entry is FlowHistoryEntry =>
						!!entry &&
						typeof entry === 'object' &&
						typeof (entry as { version?: unknown }).version === 'number' &&
						typeof (entry as { at?: unknown }).at === 'string',
				)
			}
		} catch {
			/* 首次写入或 index 损坏：从空表重建 */
		}
		entries.push({ version: flowBefore.version, at: now.toISOString(), source, summary })
		await writeJsonAtomic(indexFile, { version: 1, entries })
	} catch (error) {
		console.warn(`[flowlink] 历史快照写入失败（忽略，不阻塞流程生效）: ${(error as Error).message}`)
	}
}

/**
 * 流程生效内核（Confirm 决议与接管修复直落盘共用）：生效前历史快照 →
 * version+1 + parseFlow 完整校验 → 覆盖正式 Flow（.bak 备份）。返回新版 Flow。
 */
async function persistFlowUpdate(
	recording: RecordingMeta,
	flow: Flow,
	source: FlowHistoryEntry['source'],
	summary: string,
): Promise<Flow> {
	const current = await loadFlow(recording.flowFile)
	await writeFlowHistorySnapshot(recording, current, source, summary)
	const updated = parseFlow({ ...flow, version: current.version + 1 }, recording.flowFile, { strict: true })
	await saveFlow(updated, recording.flowFile, { backup: true })
	return updated
}

async function attachPlaybackPages(): Promise<Page[]> {
	// 按原生标签页 Map 的顺序提供初始页面；回放期间新建的标签页则由
	// EngineBridge 与 openPage 回调另外建立映射。
	const seedPages: Page[] = []
	for (const [tabId, view] of tabs.getViews()) {
		try {
			seedPages.push(await engine.pageFor(tabId, view.webContents))
		} catch (err) {
			console.warn(`[flowlink] 回放时附着标签页 ${tabId} 失败：`, (err as Error).message)
		}
	}
	if (!seedPages.length) throw new Error('没有可用的内嵌浏览器标签页用于回放')
	return seedPages
}

/* ---------------- AI 接管辅助：页面枚举 / 网关求值 / 证据抓取 ---------------- */

/** 接管现场可用的 Playwright 页面（活动标签页优先，去重、容忍个别附着失败）。 */
async function attachedTakeoverPages(): Promise<Page[]> {
	const pages: Page[] = []
	const seen = new Set<Page>()
	const tryAdd = async (tabId: string): Promise<void> => {
		const view = tabs.getView(tabId)
		if (!view || view.webContents.isDestroyed()) return
		try {
			const page = await engine.pageFor(tabId, view.webContents)
			if (!seen.has(page)) {
				seen.add(page)
				pages.push(page)
			}
		} catch {
			/* 单个标签页附着失败不影响其余页面 */
		}
	}
	await tryAdd(tabs.getActiveTabId())
	for (const tabId of [...tabs.getViews()].map(([id]) => id)) {
		if (tabId !== tabs.getActiveTabId()) await tryAdd(tabId)
	}
	return pages
}

/**
 * 网关 condition 本地求值（执行器同款 evaluateAssertion + resolver 解析）。
 * 逐页尝试：任一页面命中即视为 matches（登录网关语义 = 目标页元素在任一打开的
 * 标签页上可见）；所有页面都无法给出确定答案时返回 null（接管保守线性继续）。
 */
async function evaluateTakeoverGate(
	assertion: Assertion,
	target: ElementRef | undefined,
): Promise<GateEvaluation | null> {
	try {
		const pages = await attachedTakeoverPages()
		if (!pages.length) return null
		let definitive = false
		for (const page of pages) {
			const verifyDeps: VerifyDeps = {
				page,
				timeoutMs: 5_000,
				log: () => {},
				resolveTarget: (ref, opts) =>
					resolveElement(ref, {
						page,
						log: () => {},
						options: {
							requireVisible: opts?.requireVisible ?? false,
							allowAi: false,
							elementWaitMs: opts?.elementWaitMs ?? 1_500,
						},
					}),
				pollResolveMs: 1_000,
			}
			try {
				const outcome = await evaluateAssertion(verifyDeps, assertion, target)
				definitive = true
				if (outcome.matches) return outcome
			} catch {
				/* 该页面导航中/不可评估：换下一页 */
			}
		}
		return definitive
			? { matches: false, note: `${assertion.kind} did not match on any open page` }
			: null
	} catch {
		return null
	}
}

/** 证据采集用的页面脚本：交互元素摘要（不读任何输入值，secret 不可能进入证据）。 */
const TAKEOVER_EVIDENCE_SCRIPT = `(() => {
	const nodes = []
	const selector = 'a[href], button, input, select, textarea, [role], [data-testid], [data-test-id], [aria-label]'
	for (const el of document.querySelectorAll(selector)) {
		if (nodes.length >= 40) break
		const tag = el.tagName.toLowerCase()
		let role = el.getAttribute('role')
		if (!role) {
			if (tag === 'a') role = 'link'
			else if (tag === 'button') role = 'button'
			else if (tag === 'select') role = 'combobox'
			else if (tag === 'textarea') role = 'textbox'
			else if (tag === 'input') {
				const type = (el.getAttribute('type') || 'text').toLowerCase()
				role = type === 'button' || type === 'submit' ? 'button' : type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : 'textbox'
			}
		}
		const name = String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || (el.labels && el.labels[0] ? el.labels[0].textContent : '') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
		const testid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || ''
		const text = String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
		const id = el.id || ''
		if (!role && !name && !testid && !text) continue
		nodes.push({ tag, ...(role ? { role } : {}), ...(name ? { name } : {}), ...(testid ? { testid } : {}), ...(text && text !== name ? { text } : {}), ...(id ? { id } : {}) })
	}
	return nodes
})()`

/**
 * 接管证据抓取：当前打开页面的交互元素摘要（活动页优先，页数与节点数有上限）。
 * 只在 agent 运行间隙调用（不与 agent 的 CDP 会话并发操作同一页面）。
 */
async function captureTakeoverEvidence(): Promise<TakeoverEvidence | null> {
	try {
		const pages = await attachedTakeoverPages()
		const out: TakeoverEvidencePage[] = []
		for (const page of pages.slice(0, 5)) {
			try {
				const url = page.url()
				if (!/^https?:/i.test(url)) continue
				const nodes = (await page.evaluate(TAKEOVER_EVIDENCE_SCRIPT)) as TakeoverEvidenceNode[]
				if (!Array.isArray(nodes) || !nodes.length) continue
				let title = ''
				try {
					title = await page.title()
				} catch {
					/* 标题拿不到不影响证据 */
				}
				out.push({ url, title, nodes })
			} catch {
				/* 页面导航中：跳过 */
			}
		}
		return out.length ? { pages: out } : null
	} catch {
		return null
	}
}

/** 宿主侧「等待用户操作/人工步骤确认」：token + playback:userOperation 事件。 */
function hostWaitForUserOperation(opts: {
	stepId: string
	prompt: string
	signal?: AbortSignal
}): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const token = makeId('user-operation')
		const cleanup = (): void => {
			pendingUserOperationWaits.delete(token)
			opts.signal?.removeEventListener('abort', onAbort)
		}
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
		if (getMainWindow()!.isDestroyed()) {
			cleanup()
			reject(new Error('应用窗口已关闭，无法继续用户操作等待'))
			return
		}
		getMainWindow()!.webContents.send(EVENTS.playbackUserOperation, { token, stepId: opts.stepId, prompt: opts.prompt })
	})
}

/* ---------------- 修复链路的证据匹配与候选重锚定（Phase 4） ---------------- */

function normalizeEvidenceName(value: string | undefined): string {
	return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function describeEvidenceNode(node: TakeoverEvidenceNode): string {
	const bits = [node.tag]
	if (node.role) bits.push(`role="${node.role}"`)
	if (node.name) bits.push(`name="${node.name}"`)
	if (node.testid) bits.push(`testid="${node.testid}"`)
	if (node.id) bits.push(`id="${node.id}"`)
	if (node.text && node.text !== node.name) bits.push(`text="${node.text.slice(0, 40)}"`)
	return `<${bits.join(' ')}>`
}

/** 证据节点 → 候选（只做语义形态：testid / role+name / text；不让模型发明选择器）。 */
function reanchorCandidates(node: TakeoverEvidenceNode): Candidate[] {
	const out: Candidate[] = []
	if (node.testid) out.push({ kind: 'testid', value: node.testid, score: 0, source: 'ai' })
	if (node.role && node.name) {
		out.push({ kind: 'role', value: { role: node.role, name: node.name }, score: 0, source: 'ai' })
	} else if (node.text) {
		out.push({ kind: 'text', value: node.text.slice(0, 60), score: 0, source: 'ai' })
	}
	return out
}

/**
 * 元素证据匹配（主进程做的简单归一化比对）：
 * 想要的 role/name/tag 与证据节点比对打分，top1 超阈值才算命中；
 * 证据节点上与录制 testid 候选完全一致的直接强命中。
 */
function matchEvidenceNode(
	ref: ElementRef,
	pages: TakeoverEvidencePage[],
): { node: TakeoverEvidenceNode; url: string } | null {
	const wantRole = String(ref.fingerprint?.role ?? '').toLowerCase()
	const wantName = normalizeEvidenceName(
		ref.fingerprint?.accessibleName || ref.observed?.text || ref.description || '',
	)
	const wantTag = String(ref.observed?.tag ?? ref.fingerprint?.tag ?? '').toLowerCase()
	const recordedTestids = (ref.candidates ?? [])
		.filter((candidate) => candidate.kind === 'testid' && typeof candidate.value === 'string')
		.map((candidate) => candidate.value as string)
	let best: { node: TakeoverEvidenceNode; url: string; score: number } | null = null
	for (const page of pages) {
		for (const node of page.nodes) {
			let score = 0
			const nodeName = normalizeEvidenceName(node.name || node.text || '')
			if (wantName && nodeName) {
				if (nodeName === wantName) score += 2
				else if (nodeName.includes(wantName) || wantName.includes(nodeName)) score += 1
			}
			if (wantRole && node.role && node.role.toLowerCase() === wantRole) score += 1
			if (wantTag && node.tag === wantTag) score += 0.5
			if (node.testid && recordedTestids.includes(node.testid)) score += 3
			if (!best || score > best.score) best = { node, url: page.url, score }
		}
	}
	// 阈值 2.5：testid 一致（3）、name 精确 + role（3）、name 精确 + tag（2.5）、
	// name 包含 + role（2）不行——宁可漏报交给模型，也不误锚定。
	return best && best.score >= 2.5 ? { node: best.node, url: best.url } : null
}

interface RepairEvidence {
	/** 注入修复 instruction 的证据行。 */
	lines: string[]
	/** 元素身份键 → 前插候选（source:'ai'）。 */
	reanchor: ReanchorEntry[]
}

/**
 * 读取接管 artifact 的证据，与源流程元素库匹配：
 * 命中 → 证据行（“=> library eN”）+ 重锚定候选；未命中 → 作为新元素证据行。
 */
async function buildRepairEvidence(flowFile: string, artifactDir: string): Promise<RepairEvidence | null> {
	const dir = resolve(artifactDir)
	const rel = relative(resolve(artifactsRoot), dir)
	if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error('接管证据目录不在 artifacts 根内，拒绝读取')
	}
	const raw = JSON.parse(await readFile(join(dir, 'ai-takeover.json'), 'utf8')) as {
		steps?: Array<{
			ok?: boolean
			stepIndex?: number
			skipped?: boolean
			freeRun?: boolean
			evidencePages?: TakeoverEvidencePage[]
		}>
	}
	const flow = await loadFlow(flowFile)
	const flat = flattenSteps(flow.steps)
	const projection = projectFlows([flow])
	const libByKey = new Map(projection.library.map((entry) => [elementKey(entry.ref), entry]))
	const lines: string[] = []
	const reanchorByKey = new Map<string, Candidate[]>()
	// free-run 标记记录自身没有证据页；用汇总记录（stepIndex=-1）的最终现场兜底。
	const freeRunEvidence = (raw.steps ?? []).find(
		(record) =>
			record?.freeRun === true &&
			record.stepIndex === -1 &&
			Array.isArray(record.evidencePages) &&
			record.evidencePages.length > 0,
	)?.evidencePages
	for (const record of raw.steps ?? []) {
		if (!record?.ok || record.skipped) continue
		if (!Number.isInteger(record.stepIndex) || (record.stepIndex as number) < 0) continue
		const evidencePages =
			Array.isArray(record.evidencePages) && record.evidencePages.length
				? record.evidencePages
				: record.freeRun === true && Array.isArray(freeRunEvidence)
					? freeRunEvidence
					: null
		if (!evidencePages) continue
		const flatStep = flat[record.stepIndex as number]
		const stepRefs: ElementRef[] = []
		const step = flatStep?.step as
			| { target?: ElementRef; from?: ElementRef; to?: { target?: ElementRef }; expect?: { target?: ElementRef } }
			| undefined
		if (step?.target) stepRefs.push(step.target)
		if (step?.from) stepRefs.push(step.from)
		if (step?.to?.target) stepRefs.push(step.to.target)
		if (step?.expect?.target) stepRefs.push(step.expect.target)
		const stepLabel = flatStep?.step.label ? ` (${flatStep.step.label})` : ''
		const stepName = `step ${flatStep?.stepId ?? record.stepIndex}${stepLabel}`
		const hits = stepRefs
			.map((ref) => ({ ref, hit: matchEvidenceNode(ref, evidencePages) }))
			.filter((entry): entry is { ref: ElementRef; hit: { node: TakeoverEvidenceNode; url: string } } => !!entry.hit)
		if (!hits.length) {
			const page = evidencePages[0]!
			const sample = page.nodes
				.slice(0, 3)
				.map((node) => describeEvidenceNode(node))
				.join(' ')
			lines.push(`- ${stepName}: no library element matched; page ${page.url} showed (sample) ${sample}`)
			continue
		}
		for (const { ref, hit } of hits) {
			const libEntry = libByKey.get(elementKey(ref))
			lines.push(
				`- ${stepName}: page ${hit.url} — ${describeEvidenceNode(hit.node)}${libEntry ? ` => library ${libEntry.id}` : ''}`,
			)
			if (libEntry) {
				const candidates = reanchorCandidates(hit.node)
				if (candidates.length) {
					const key = elementKey(ref)
					const existing = reanchorByKey.get(key) ?? []
					for (const candidate of candidates) {
						if (!existing.some((item) => JSON.stringify(item) === JSON.stringify(candidate))) {
							existing.push(candidate)
						}
					}
					reanchorByKey.set(key, existing)
				}
			}
		}
	}
	return {
		lines: lines.slice(0, 60),
		reanchor: [...reanchorByKey.entries()].map(([key, candidates]) => ({ key, candidates })),
	}
}

function registerIpc(): void {
	// IPC 是渲染进程访问主进程的唯一入口。文件系统、Electron 和引擎操作
	// 均由处理器执行，preload 只公开经过筛选的窄接口。
	/* ---------- 任务 CRUD ---------- */
	ipcMain.handle(INVOKE_CHANNELS.processLandscape.load, async () =>
		JSON.parse(
			await readFile(join(app.getAppPath(), 'process_landscape', 'full.json'), 'utf8'),
		),
	)
	ipcMain.handle(INVOKE_CHANNELS.tasks.list, () => taskStore.listMetadata())
	ipcMain.handle(INVOKE_CHANNELS.tasks.saveProfile, (_e, patch: TaskProfilePatch) =>
		taskStore.upsertProfile(patch),
	)
	ipcMain.handle(INVOKE_CHANNELS.tasks.remove, async (_e, code: string) => {
		await taskStore.list()
		const task = taskStore.get(code)
		if (!task) return
		for (const recording of task.recordings) await removeRecordingFiles(recording)
		await taskStore.remove(code)
	})
	ipcMain.handle(INVOKE_CHANNELS.tasks.getRecordings, async (_e, code: string) => {
		await taskStore.list()
		return taskStore.get(code)?.recordings ?? []
	})
	ipcMain.handle(INVOKE_CHANNELS.tasks.removeRecording, async (_e, code: string, recordingId: string) => {
		await taskStore.list()
		const recordingMeta = taskStore.get(code)?.recordings.find((item) => item.id === recordingId)
		if (!recordingMeta) return
		await removeRecordingFiles(recordingMeta)
		await taskStore.removeRecording(code, recordingId)
	})

	/* ---------- 内嵌浏览器：定位 / 显隐（业务逻辑在 browser/browser-tabs.ts，handler 只做委托） ---------- */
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

	/** 读取一段 rrweb 录制（manifest + 各标签页事件流）供 Record 标签页回放。
	 * 目录必须位于 artifacts 管辖的 recording-<id> / record / rrweb 内，防路径注入。 */
	ipcMain.handle(INVOKE_CHANNELS.recording.loadRrweb, async (_event, dir: string) => {
		const root = resolve(artifactsRoot)
		const target = resolve(String(dir || ''))
		const rel = relative(root, target)
		const parts = typeof rel === 'string' && rel && !rel.startsWith('..') ? rel.split(sep) : []
		if (parts.length !== 3 || !parts[0].startsWith('recording-') || parts[1] !== 'record' || parts[2] !== 'rrweb') {
			throw new Error('Refusing to load an rrweb capture outside its managed directory')
		}
		const manifest = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8')) as {
			startedAt?: number
			tabs?: Array<{ tabId?: string; label?: string; file?: string }>
			activations?: unknown
		}
		const loadedTabs: Array<{ tabId: string; label: string; events: unknown[] }> = []
		for (const tab of manifest.tabs ?? []) {
			if (typeof tab.file !== 'string' || !/^[\w.-]+\.jsonl$/i.test(tab.file)) continue
			let raw = ''
			try {
				raw = await readFile(join(target, tab.file), 'utf8')
			} catch {
				continue
			}
			const events: unknown[] = []
			for (const line of raw.split('\n')) {
				const trimmed = line.trim()
				if (!trimmed) continue
				try {
					const parsed = JSON.parse(trimmed) as { event?: unknown }
					if (parsed && typeof parsed === 'object' && 'event' in parsed) events.push(parsed.event)
				} catch {
					/* 尾部残行（崩溃截断）跳过 */
				}
			}
			loadedTabs.push({
				tabId: String(tab.tabId ?? ''),
				label: String(tab.label ?? tab.tabId ?? 'Tab'),
				events,
			})
		}
		const activations = Array.isArray(manifest.activations)
			? manifest.activations.filter(
					(item): item is { ts: number; tabId: string } =>
						!!item &&
						typeof item === 'object' &&
						typeof (item as { ts?: unknown }).ts === 'number' &&
						typeof (item as { tabId?: unknown }).tabId === 'string',
				)
			: []
		return {
			startedAt: typeof manifest.startedAt === 'number' ? manifest.startedAt : 0,
			activations,
			tabs: loadedTabs,
		}
	})

	ipcMain.handle(
		INVOKE_CHANNELS.recording.persistMerged,
		async (_event, opts: { taskCode: string; flow: Flow; name: string }) =>
			persistMergedFlow(opts.taskCode, opts.flow, opts.name),
	)

	/* ---------- Pi：从已保存录制生成细化的新 Flow（校验后返回，不落盘） ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.pi.generateFlow,
		async (
			_event,
			opts: {
				taskCode: string
				recordingIds: string[]
				instruction?: string
				conversation?: Array<{ role: string; text: string }>
			},
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				!Array.isArray(opts.recordingIds) ||
				!opts.recordingIds.length ||
				opts.recordingIds.some((id) => typeof id !== 'string')
			) {
				throw new Error('Pi generateFlow request is invalid')
			}
			await taskStore.list()
			const task = taskStore.get(opts.taskCode)
			const flowFiles: string[] = []
			const sources: Array<{
				recordingId: string
				flowId: string
				title: string
				flowFile: string
			}> = []
			for (const recordingId of opts.recordingIds) {
				const recordingMeta = task?.recordings.find((item) => item.id === recordingId)
				if (!recordingMeta) throw new Error(`Recording not found: ${recordingId}`)
				flowFiles.push(recordingMeta.flowFile)
				// 溯源元数据：此处同时知道 recordingId、flowFile 与已加载 flow 的
				// id/title；生成结果的 meta.sourceFlows 记直接来源（不递归展开）。
				const sourceFlow = await loadFlow(recordingMeta.flowFile)
				sources.push({
					recordingId,
					flowId: sourceFlow.id,
					title: sourceFlow.title,
					flowFile: recordingMeta.flowFile,
				})
			}
			await mkdir(flowsRoot, { recursive: true })
			appLog('info', INVOKE_CHANNELS.pi.generateFlow, appLogFields({
				task: opts.taskCode,
				recordings: opts.recordingIds.join('|'),
				sourceTitles: sources.map((item) => item.title).join('|'),
				instruction: opts.instruction !== undefined ? String(opts.instruction).slice(0, 160) : '(none)',
				conversationTurns: Array.isArray(opts.conversation) ? opts.conversation.length : 0,
			}))
			const result = await generateRefinedFlow({
				flowFiles,
				sources,
				instruction: typeof opts.instruction === 'string' ? opts.instruction : undefined,
				conversation: Array.isArray(opts.conversation)
					? opts.conversation.filter(
							(turn): turn is { role: string; text: string } =>
								!!turn && typeof turn === 'object' && typeof (turn as { text?: unknown }).text === 'string',
						)
					: undefined,
				templates: getPromptTemplates().generation,
				runPrompt: (prompt, timeoutMs) => runPiPrompt({ prompt, cwd: flowsRoot, timeoutMs, skills: getGenerationSkills() }),
			})
			appLog(result.ok ? 'info' : 'error', INVOKE_CHANNELS.pi.generateFlow, appLogFields({
				ok: result.ok,
				title: result.ok ? result.title : undefined,
				steps: result.ok ? result.flow.steps.length : undefined,
				structure: result.ok ? describeFlowStructure(result.flow.steps) : undefined,
				error: result.ok ? undefined : (result.error ?? '').slice(0, 200),
			}))
			if (!result.ok) {
				// 完整错误文本随消息返回；detail（阶段+原因）供渲染层折叠展示。
				const error = new Error(result.error) as Error & { detail?: { stage: string; reason: string } }
				error.detail = result.detail
				throw error
			}
			return {
				flow: result.flow,
				title: result.title,
				summary: result.summary,
				rationale: result.rationale,
				risks: result.risks,
				executionDecisions: result.executionDecisions,
			}
		},
	)

	/* ---------- Pi：AI 接管后的一键流程修复（带失败与接管证据重跑细化，返回步骤提案不落盘） ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.pi.repairFlow,
		async (
			_event,
			opts: {
				taskCode: string
				recordingId: string
				takeover?: {
					ok?: boolean
					summary?: string
					aiCompleted?: number
					failedSteps?: Array<{ stepId: string; label?: string; error?: string }>
					aiSteps?: string[]
					/** 本次接管的 artifact 目录（ai-takeover.json 所在；主进程做路径白名单校验）。 */
					artifactDir?: string
				}
			},
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				(opts.takeover !== undefined &&
					(typeof opts.takeover !== 'object' || Array.isArray(opts.takeover)))
			) {
				throw new Error('Pi repairFlow request is invalid')
			}
			const takeover = opts.takeover ?? {}
			await taskStore.list()
			const task = taskStore.get(opts.taskCode)
			const recordingMeta = task?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error(`Recording not found: ${opts.recordingId}`)
			const failures = (takeover.failedSteps ?? [])
				.map(
					(step) =>
						`- step ${step.stepId}${step.label ? ` (${step.label})` : ''}: ${
							step.error || 'failed'
						}`,
				)
				.join('\n')
			const aiDone = (takeover.aiSteps ?? []).map((label) => `- ${label}`).join('\n')
			// 结构化元素证据 + 受控重锚定（Phase 4）：证据目录由渲染端从接管 artifact 传入，
			// 主进程校验路径在 artifacts 根内后读取 ai-takeover.json 并与源流程元素匹配。
			let evidenceSection = ''
			let reanchor: ReanchorEntry[] | undefined
			if (typeof takeover.artifactDir === 'string' && takeover.artifactDir.trim()) {
				const evidence = await buildRepairEvidence(recordingMeta.flowFile, takeover.artifactDir).catch(
					(error) => {
						console.warn(`[pi:repairFlow] 接管证据读取失败（忽略，继续无证据修复）: ${(error as Error).message}`)
						return null
					},
				)
				if (evidence) {
					if (evidence.reanchor.length) reanchor = evidence.reanchor
					if (evidence.lines.length) {
						evidenceSection = [
							'Structured element evidence from the AI takeover (what the live pages actually showed when the agent succeeded; "=> library eN" marks the matching library element, which is also re-anchored automatically by prepending a new high-priority "ai" candidate - keep observed evidence unchanged):',
							...evidence.lines,
						].join('\n')
					}
				}
			}
			const instruction = [
				'Repair this workflow so the next replay succeeds without AI takeover.',
				'The previous replay failed at these steps:',
				failures || '- (failure details unavailable)',
				takeover.summary
					? `An AI agent then completed the remaining steps in a live browser. Takeover summary: ${takeover.summary}`
					: '',
				aiDone
					? `Steps the AI agent completed (evidence of what actually works on the page):\n${aiDone}`
					: '',
				evidenceSection,
				'Apply the smallest set of changes that makes replay reliable: adjust verification targets following the invariants, add settle and optional transient waits (transient SSO pages get "isOptional": true with a bounded 3000-8000ms timeout so fast replays skip them; required asserts arbitrate) around the slow transitions involved in the failures, reorder or remove steps only when the evidence supports it. Never invent selectors or URLs; keep the recorded element references, variable templates, isOptional flags, and the gate-condition + tolerant sign-in structure. Keep every step that already works unchanged.',
			]
				.filter(Boolean)
				.join('\n\n')
			appLog('info', INVOKE_CHANNELS.pi.repairFlow, appLogFields({
				recording: opts.recordingId,
				instructionChars: instruction.length,
				reanchorEntries: reanchor?.length ?? 0,
			}))
			const result = await generateRefinedFlow({
				flowFiles: [recordingMeta.flowFile],
				instruction,
				templates: getPromptTemplates().generation,
				...(reanchor ? { reanchor } : {}),
				runPrompt: (prompt, timeoutMs) => runPiPrompt({ prompt, cwd: flowsRoot, timeoutMs, skills: getGenerationSkills() }),
			})
			appLog(result.ok ? 'info' : 'error', INVOKE_CHANNELS.pi.repairFlow, appLogFields({
				ok: result.ok,
				title: result.ok ? result.title : undefined,
				steps: result.ok ? result.flow.steps.length : undefined,
				structure: result.ok ? describeFlowStructure(result.flow.steps) : undefined,
				error: result.ok ? undefined : (result.error ?? '').slice(0, 200),
			}))
			if (!result.ok) {
				const error = new Error(result.error) as Error & { detail?: { stage: string; reason: string } }
				error.detail = result.detail
				throw error
			}
			return {
				// 完整已校验 Flow 一并返回：渲染层可不经拼装直接另存为新录制。
				flow: result.flow,
				steps: result.flow.steps,
				title: result.title,
				summary: result.summary,
				rationale: result.rationale,
				risks: result.risks,
				executionDecisions: result.executionDecisions,
			}
		},
	)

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

	/* ---------- 录制 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.recording.start,
		async (_e, opts: { taskCode: string; startUrl: string; preservePage?: boolean }) =>
			recording.start(opts),
	)

	ipcMain.handle(INVOKE_CHANNELS.recording.stop, (_e, options?: { discard?: boolean }) =>
		recording.stop(options),
	)

	/* ---------- 节点重录：只回放已有 flow 的前缀，不写 lastRun / 测试状态 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.playback.runPrefix,
		async (_e, opts: { taskCode: string; recordingId: string; stepCount: number }) => {
			if (playPromise) throw new Error('已有回放正在进行')
			if (!engine) throw new Error('引擎未就绪（CDP 连接失败）')
			if (!Number.isInteger(opts?.stepCount) || opts.stepCount < 0) {
				throw new Error('stepCount 必须是非负整数')
			}
			const task = taskStore.get(opts.taskCode)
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
			// （消除 loadURL 与 goto 的双导航竞态，见 resetBrowserTabs 注释）。
			const firstStepIsNavigate = flattened[0]?.step.kind === 'navigate'
			await tabs.reset(flow.meta.env.startUrl, firstStepIsNavigate ? { navigate: false } : {})
			const seedPages = await attachPlaybackPages()
			const tabIds = [...tabs.getViews()].map(([id]) => id)
			const registrations = new Set<Promise<void>>()
			playAbortController = new AbortController()
			playPromise = playOnPage({
				page: seedPages[0],
				pages: seedPages,
				flow: prefixFlow,
				artifactsRoot,
				timeoutMs: 15_000,
				stepDelayMs: 350,
				highlightSteps: true,
				stopOnFailure: true,
				skipNavigate: false,
				openPage: tabs.createNativePlaybackPage(false, (msg) => console.log(`[playback:prefix] ${msg}`)),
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
		},
	)

	/* ---------- 回放 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.playback.run,
		async (
			_e,
			opts: {
				taskCode: string
				recordingId: string
				variables?: Record<string, string>
				/** AI 单步接管成功后的续跑起点（扁平下标）：>0 时保留浏览器现场、不重置标签页。 */
				resumeFromStepIndex?: number
			},
		) => {
		if (playPromise) throw new Error('已有回放正在进行')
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

		const task = taskStore.get(opts.taskCode)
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
			// （全新浏览器语义，见 resetBrowserTabs）。
			// 首个可执行步骤是 navigate 时传 navigate:false：执行器会跳过 startUrl
			// 导航、由首步 goto 做唯一导航——不再与本函数的 loadURL 双导航在途竞争
			// （间歇 net::ERR_ABORTED 的根因）。
			const firstStepIsNavigate = flattenedSteps[0]?.step.kind === 'navigate'
			await tabs.reset(flow.meta.env.startUrl, firstStepIsNavigate ? { navigate: false } : {})
		}
		const seedPages = await attachPlaybackPages()
		// Test 运行由用户主动触发，浏览器 surface 必然位于 Test 布局。resetBrowserTabs
		// 会隐藏视图，而渲染端的 bounds 上报有几何去重、回放期间布局不变时不会重报；
		// 这里显式恢复可见（与 createNativeBrowserTab 同语义），避免整个回放期间
		// 浏览器区域空白。
		tabs.markSurfaceVisible()

		playAbortController = new AbortController()
		playPromise = playOnPage({
			page: seedPages[0],
			pages: seedPages,
			flow,
			artifactsRoot,
			timeoutMs: 15_000,
			stepDelayMs: 350,
			highlightSteps: true,
			stopOnFailure: true,
			variables: resolvedVariables,
			...(startCursor > 0 ? { startCursor } : {}),
			abortSignal: playAbortController.signal,
			waitForUserOperation: ({ stepId, prompt, signal }) =>
				hostWaitForUserOperation({ stepId, prompt, signal }),
			openPage: tabs.createNativePlaybackPage(true, (msg) => console.log(`[playback:${flow.id}] ${msg}`)),
			onStep: (r) => {
				if (!getMainWindow()!.isDestroyed())
					getMainWindow()!.webContents.send(EVENTS.playbackStep, r)
			},
			onLog: (msg) => {
				console.log(`[playback:${flow.id}] ${msg}`)
			},
		})

		try {
			const result = await playPromise
			// 先推送最终结果，再更新持久化摘要；步骤详情仍由运行产物保存。
			if (!getMainWindow()!.isDestroyed())
				getMainWindow()!.webContents.send(EVENTS.playbackDone, result)

			/* 更新 lastRun。
			 * assisted 循环（渲染端 runAiAssistedTest）中的 resume 失败是中间态：
			 * 不写 lastRun（失败态已由循环的初始 run 记录），避免中间失败覆盖；
			 * resume 成功即循环终态，写最终结果。非 resume 运行照写。 */
			if (startCursor === 0 || result.ok) {
				await taskStore.patchRecording(opts.taskCode, opts.recordingId, {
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
			if (!getMainWindow()!.isDestroyed())
				getMainWindow()!.webContents.send(EVENTS.playbackError, { message })
			return { ok: false, error: message } as unknown as RunResult
		} finally {
			playPromise = null
			playAbortController = null
		}
	})

	ipcMain.handle(INVOKE_CHANNELS.playback.continueUserOperation, (_event, token: string) => {
		const resume = pendingUserOperationWaits.get(token)
		if (!resume) return false
		resume()
		return true
	})

	ipcMain.handle(INVOKE_CHANNELS.playback.stop, async () => {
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
	})

	/* ---------- AI 接管续跑：Test 失败后由用户触发，browser-use 附着内嵌浏览器 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.playback.aiContinue,
		async (
			_e,
			opts: {
				taskCode: string
				recordingId: string
				fromStepIndex: number
				/** remaining=接管剩余全部（缺省）；single=AI 单步接管（只执行失败的那一步）。 */
				mode?: 'remaining' | 'single'
				variables?: Record<string, string>
				failureSummary?: string
			},
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				!Number.isInteger(opts.fromStepIndex) ||
				opts.fromStepIndex < 0
			) {
				throw new Error('AI takeover request is invalid')
			}
			if (opts.mode !== undefined && opts.mode !== 'remaining' && opts.mode !== 'single') {
				throw new Error('AI takeover mode is invalid')
			}
			if (
				opts.variables !== undefined &&
				(!opts.variables ||
					typeof opts.variables !== 'object' ||
					Array.isArray(opts.variables) ||
					Object.entries(opts.variables).some(
						([name, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string',
					))
			) {
				throw new Error('AI 接管变量无效')
			}
			if (playPromise) throw new Error('已有回放正在进行')
			if (recording.isActive()) throw new Error('录制会话进行中，无法接管')
			if (aiTakeoverInProgress()) throw new Error('AI 接管已在进行')
			if (!engine) throw new Error('引擎未就绪（CDP 连接失败）')
			await taskStore.list()
			const task = taskStore.get(opts.taskCode)
			const recordingMeta = task?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error(`Recording not found: ${opts.recordingId}`)
			const flow = await loadFlow(recordingMeta.flowFile)
			// Reference 统一校验闸门（与 playback:run 同源）：违规拒绝接管启动，无违规传解析后值表。
			const gate = await gateReferenceVariables(flow.variables, opts.variables ?? {}, recordingMeta.artifactsDir)
			if (!gate.ok) {
				throw new Error(`REFERENCE_VALIDATION:${JSON.stringify(gate.issues)}`)
			}
			// fire-and-forget：进度经 playback:aiStep / playback:aiDone 事件推送。
			const takeoverMode = opts.mode === 'single' ? 'single' as const : 'remaining' as const
			void startAiTakeover({
				flow,
				fromStepIndex: opts.fromStepIndex,
				mode: takeoverMode,
				variables: gate.values,
				failureSummary:
					typeof opts.failureSummary === 'string'
						? opts.failureSummary.slice(0, 2_000)
						: undefined,
				deps: {
					cdpUrl: await engine.cdpHttpEndpoint(),
					artifactsRoot,
					modelConfig: getTakeoverModelConfig(),
					templates: getPromptTemplates().takeover,
					proxy: getPiProxyOptions(),
					resolveSystemProxy: (url) => session.defaultSession.resolveProxy(url),
					evaluateGateCondition: evaluateTakeoverGate,
					waitForUserOperation: ({ stepId, prompt, signal }) =>
						hostWaitForUserOperation({ stepId, prompt, signal }),
					captureEvidence: captureTakeoverEvidence,
					onStep: (event) => {
						if (!getMainWindow()!.isDestroyed())
							getMainWindow()!.webContents.send(EVENTS.playbackAiStep, {
								...event,
								taskCode: opts.taskCode,
								recordingId: opts.recordingId,
							})
					},
					onDone: (result) => {
						if (!getMainWindow()!.isDestroyed())
							getMainWindow()!.webContents.send(EVENTS.playbackAiDone, {
								...result,
								taskCode: opts.taskCode,
								recordingId: opts.recordingId,
							})
						// lastRun 只由全量接管（remaining）收尾写入：single 是 assisted
						// 循环的中间态，最终态由循环结束时的成功 resume 或回退全量接管落。
						if (takeoverMode === 'remaining') {
							void taskStore
								.patchRecording(opts.taskCode, opts.recordingId, {
									lastRun: {
										ok: result.ok,
										at: new Date().toISOString(),
										aiAssisted: true,
										summary: result.summary,
									},
								})
								.catch((error) => {
									console.error(`[ai-takeover] lastRun 更新失败: ${(error as Error).message}`)
								})
						}
					},
				},
			}).catch((error) => {
				const message = (error as Error).message
				if (!getMainWindow()!.isDestroyed())
					getMainWindow()!.webContents.send(EVENTS.playbackAiDone, {
						ok: false,
						completed: [],
						remaining: [],
						summary: `AI takeover failed to start: ${message}`,
						artifactDir: '',
						mode: takeoverMode,
						taskCode: opts.taskCode,
						recordingId: opts.recordingId,
					})
			})
			return { started: true }
		},
	)


	/* ---------- Pi Coding Agent: AI bedrock ---------- */
	ipcMain.handle(INVOKE_CHANNELS.pi.status, async () => piStatus())
	ipcMain.handle(INVOKE_CHANNELS.pi.prewarm, () => prewarmPi())
	/** 用户主动停止：拒绝所有挂起的 Pi 请求并终止 worker，下次请求自动重建。 */
	ipcMain.handle(INVOKE_CHANNELS.pi.stop, () => disposePiWorker('Pi request cancelled by user'))
	ipcMain.handle(INVOKE_CHANNELS.pi.prompt, async (_event, opts: { prompt: string; timeoutMs?: number }) => {
		if (!opts || typeof opts.prompt !== 'string') throw new Error('Pi request is invalid')
		// Keep the agent's workspace inside FlowLink's own workflow/artifact directory.
		// This workflow assistant has no Pi tools enabled; FlowLink validates and persists any generated material itself.
		await mkdir(flowsRoot, { recursive: true })
		const result = await runPiPrompt({ prompt: opts.prompt, cwd: flowsRoot, timeoutMs: opts.timeoutMs })
		if (!result.ok) throw new Error(result.error || 'Pi agent request failed')
		return { text: result.text }
	})
	/** 提示词模板下发：渲染层 AI 面板组装建议请求时使用（config/prompts.json）。 */
	ipcMain.handle(INVOKE_CHANNELS.pi.promptTemplates, () => getPromptTemplates())
	/** AI 面板聊天诊断日志：渲染层送来的结构化事件（用户消息/advice 原文与意图判定/
	 * 生成开始与结果）写入应用日志 ai-chat 模块；序列化失败不影响聊天。 */
	ipcMain.handle(INVOKE_CHANNELS.pi.logChat, (_event, payload: unknown) => {
		try {
			appLog('info', 'ai-chat', JSON.stringify(payload))
		} catch {
			/* 非可序列化负载只记类型 */
			appLog('info', 'ai-chat', String((payload as { kind?: unknown })?.kind ?? 'unserializable'))
		}
	})

	/* ---------- Flow 读取（分析页用） ---------- */
	ipcMain.handle(INVOKE_CHANNELS.flow.load, async (_e, flowFile: string) => {
		const flow: Flow = await loadFlow(flowFile)
		return flow
	})
	/**
	 * 只读 artifacts 通道：Instruction 目标查看器需要 crop 截图的 file:// URL。
	 * 返回该录制的 artifacts 根与「stepId → crop 截图 URL」列表；crop.ref 的
	 * 路径白名单校验（禁止绝对路径 / 越界）在主进程完成，渲染端不拼路径。
	 */
	ipcMain.handle(
		INVOKE_CHANNELS.recording.artifactsPath,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string'
			) {
				throw new Error('Artifacts request is invalid')
			}
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			// crop 可能带 sidecar（screencast 采集的整帧 + 裁剪矩形）：rect/frame
			// 一并返回，渲染端 CSS 裁剪显示；无 sidecar 的（旧数据/回退路径真裁剪）无 rect。
			const crops: Array<{
				stepId: string
				url: string
				rect?: { x: number; y: number; width: number; height: number }
				frame?: { width: number; height: number }
			}> = []
			try {
				const flow = await loadFlow(recordingMeta.flowFile)
				const root = resolve(recordingMeta.artifactsDir)
				const collect = async (steps: unknown[]) => {
					for (const raw of steps || []) {
						const step = raw as {
							id?: unknown
							steps?: unknown[]
							target?: { crop?: { ref?: unknown } }
						}
						if (Array.isArray(step.steps)) {
							await collect(step.steps)
							continue
						}
						const ref = step.target?.crop?.ref
						if (typeof step.id !== 'string' || typeof ref !== 'string' || !ref) continue
						const abs = resolve(root, ref)
						const rel = relative(root, abs)
						if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
						const crop: (typeof crops)[number] = {
							stepId: step.id,
							url: `file:///${abs.split(sep).map(encodeURIComponent).join('/')}`,
						}
						try {
							const sidecar = JSON.parse(await readFile(`${abs}.json`, 'utf8')) as {
								version?: number
								x?: unknown
								y?: unknown
								width?: unknown
								height?: unknown
								frameWidth?: unknown
								frameHeight?: unknown
							}
							if (
								sidecar.version === 1 &&
								[sidecar.x, sidecar.y, sidecar.width, sidecar.height, sidecar.frameWidth, sidecar.frameHeight]
									.every((n) => typeof n === 'number' && n >= 0)
							) {
								crop.rect = {
									x: sidecar.x as number,
									y: sidecar.y as number,
									width: sidecar.width as number,
									height: sidecar.height as number,
								}
								crop.frame = {
									width: sidecar.frameWidth as number,
									height: sidecar.frameHeight as number,
								}
							}
						} catch {
							/* 无 sidecar（旧数据/回退路径）：按整图显示 */
						}
						crops.push(crop)
					}
				}
				await collect(flow.steps as unknown[])
			} catch (error) {
				console.error(`[artifacts] 读取 crop 失败: ${(error as Error).message}`)
			}
			return { artifactsDir: recordingMeta.artifactsDir, crops }
		},
	)
	ipcMain.handle(
		INVOKE_CHANNELS.flow.updateVariables,
		async (
			_event,
			opts: {
				taskCode: string
				recordingId: string
				variables: unknown[]
				attachments?: AttachmentUpload[]
			},
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				!Array.isArray(opts.variables)
			) {
				throw new Error('变量更新请求无效')
			}
			if (opts.attachments !== undefined && !Array.isArray(opts.attachments)) {
				throw new Error('附件上传列表无效')
			}
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			// Reference 元数据（label/必填/校验/活动/附件）与附件字节在同一 IPC 内、
			// 同一次版本递增落盘（原子保存：失败回滚新写文件，成功后清理孤儿旧文件）。
			const saved = await saveVariablesWithAttachments({
				flowFile: recordingMeta.flowFile,
				artifactsDir: recordingMeta.artifactsDir,
				variables: opts.variables,
				attachments: opts.attachments,
			})
			return saved.variables
		},
	)

	/* ---------- Reference：目录 / 即时校验 / 上传文件持久化 ---------- */

	/** 类型目录 + 显示映射的唯一来源（渲染层不复制映射表） */
	ipcMain.handle(INVOKE_CHANNELS.reference.catalog, () => ({
		types: REFERENCE_TYPES.map((type) => ({ value: type, display: TYPE_DISPLAY[type] })),
		fileExtensions: REFERENCE_FILE_EXTENSIONS,
	}))

	/**
	 * 编辑对话框即时校验（收缩版）：label 去重保留；表达式即时校验入口随结构化校验移除。
	 * 返回 { ok, issues }（issues 仅 label 重复类）。
	 */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.validateObject,
		(_event, opts: { objects: unknown[]; name: string }) => {
			if (!opts || !Array.isArray(opts.objects) || typeof opts.name !== 'string') {
				throw new Error('校验请求无效')
			}
			const parsed = VariableSchema.array().safeParse(opts.objects)
			if (!parsed.success) {
				throw new Error(`变量定义无效：${parsed.error.issues[0]?.message ?? 'schema 校验失败'}`)
			}
			const issues: Array<{ name: string; label: string; reason: string }> = []
			const seen = new Map<string, string>()
			for (const variable of parsed.data) {
				const label = variable.label?.trim() || variable.name
				const first = seen.get(label)
				if (first && first !== variable.name) {
					issues.push({ name: variable.name, label, reason: `label "${label}" 已被对象 ${first} 使用` })
				} else if (!first) {
					seen.set(label, variable.name)
				}
			}
			return { ok: issues.length === 0, issues: issues.filter((issue) => issue.name === opts.name) }
		},
	)

	/** 全量校验（回放前干跑）：返回 Mandatory 缺失清单与解析后值表 */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.validateAll,
		(_event, opts: { objects: unknown[]; values?: Record<string, string> }) => {
			if (!opts || !Array.isArray(opts.objects)) throw new Error('校验请求无效')
			const parsed = VariableSchema.array().safeParse(opts.objects)
			if (!parsed.success) {
				throw new Error(`变量定义无效：${parsed.error.issues[0]?.message ?? 'schema 校验失败'}`)
			}
			const values =
				opts.values && typeof opts.values === 'object' && !Array.isArray(opts.values)
					? (opts.values as Record<string, string>)
					: {}
			return validateReferences(parsed.data, values)
		},
	)

	/**
	 * 上传 Reference 文件持久化：字节经渲染层读入传入，清洗命名后写入
	 * artifacts/<recordingId>/references/，元数据入 flow.referenceFiles，版本递增。
	 */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.addFile,
		async (
			_event,
			opts: { taskCode: string; recordingId: string; name: string; data: Uint8Array },
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				typeof opts.name !== 'string' ||
				!opts.name.trim()
			) {
				throw new Error('Reference 文件上传请求无效')
			}
			const bytes =
				opts.data instanceof Uint8Array
					? opts.data
					: typeof opts.data === 'string'
						? Uint8Array.from(Buffer.from(opts.data, 'base64'))
						: undefined
			if (!bytes || !bytes.byteLength) throw new Error('Reference 文件内容为空')
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			const mappedType = referenceTypeFromFileName(opts.name)
			if (!mappedType || !(['excel', 'word', 'csv', 'md'] as const).includes(mappedType as 'excel')) {
				throw new Error(
					`不支持的文件类型 "${opts.name}"（允许：${REFERENCE_FILE_EXTENSIONS.join(' ')}）`,
				)
			}
			const type = mappedType as 'excel' | 'word' | 'csv' | 'md'
			const flow = await loadFlow(recordingMeta.flowFile)
			const referencesDir = join(recordingMeta.artifactsDir, 'references')
			const existing = await readdir(referencesDir).catch(() => [] as string[])
			const plan = planReferenceFileTarget(referencesDir, opts.name, existing)
			await mkdir(referencesDir, { recursive: true })
			await writeFile(plan.absolutePath, bytes)
			const entry = { id: makeId('ref'), name: plan.displayName, type, path: plan.relativePath }
			const updated = parseFlow(
				{
					...flow,
					version: flow.version + 1,
					referenceFiles: [...(flow.referenceFiles ?? []), entry],
				},
				recordingMeta.flowFile,
				{ strict: true },
			)
			await saveFlow(updated, recordingMeta.flowFile, { backup: true })
			return entry
		},
	)

	/** 删除 Reference 文件：删工件文件 + 元数据 + 版本递增（幂等：文件缺失不报错） */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.removeFile,
		async (_event, opts: { taskCode: string; recordingId: string; fileId: string }) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				typeof opts.fileId !== 'string'
			) {
				throw new Error('Reference 文件删除请求无效')
			}
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			const flow = await loadFlow(recordingMeta.flowFile)
			const entry = flow.referenceFiles.find((file) => file.id === opts.fileId)
			if (!entry) throw new Error('找不到该 Reference 文件')
			const referencesDir = join(recordingMeta.artifactsDir, 'references')
			const absolutePath = resolve(recordingMeta.artifactsDir, entry.path)
			// 双重防逃逸：必须同时落在工件根与 references/ 子目录内
			if (!isInsideDirectory(recordingMeta.artifactsDir, absolutePath) || !isInsideDirectory(referencesDir, absolutePath)) {
				throw new Error(`Reference 文件路径越界被拒绝：${entry.path}`)
			}
			await rm(absolutePath, { force: true })
			const updated = parseFlow(
				{
					...flow,
					version: flow.version + 1,
					referenceFiles: flow.referenceFiles.filter((file) => file.id !== opts.fileId),
				},
				recordingMeta.flowFile,
				{ strict: true },
			)
			await saveFlow(updated, recordingMeta.flowFile, { backup: true })
			return true
		},
	)

	/** 持久化文件的下载 URL：路径校验后返回 file:///（渲染层不拼路径） */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.fileUrl,
		async (_event, opts: { taskCode: string; recordingId: string; fileId: string }) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				typeof opts.fileId !== 'string'
			) {
				throw new Error('Reference 文件请求无效')
			}
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			const flow = await loadFlow(recordingMeta.flowFile)
			const entry = flow.referenceFiles.find((file) => file.id === opts.fileId)
			if (!entry) throw new Error('找不到该 Reference 文件')
			const referencesDir = join(recordingMeta.artifactsDir, 'references')
			const absolutePath = resolve(recordingMeta.artifactsDir, entry.path)
			if (!isInsideDirectory(referencesDir, absolutePath)) {
				throw new Error(`Reference 文件路径越界被拒绝：${entry.path}`)
			}
			try {
				await readFile(absolutePath)
			} catch {
				throw new Error(`Reference 文件不存在：${entry.name}`)
			}
			return `file:///${absolutePath.split(sep).map(encodeURIComponent).join('/')}`
		},
	)

	/**
	 * 读取 references/ 下的附件字节（Download 打包用）：按相对路径读取，
	 * 防逃逸（必须落在 <artifactsDir>/references/ 内）。返回 Uint8Array。
	 */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.attachmentBytes,
		async (
			_event,
			opts: { taskCode: string; recordingId: string; path: string },
		): Promise<Uint8Array> => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				typeof opts.path !== 'string' ||
				!opts.path
			) {
				throw new Error('附件读取请求无效')
			}
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			const absolutePath = resolveAttachmentPath(recordingMeta.artifactsDir, opts.path)
			return new Uint8Array(await readFile(absolutePath))
		},
	)
	ipcMain.handle(
		INVOKE_CHANNELS.flow.updateSteps,
		async (_event, opts: { taskCode: string; recordingId: string; steps: unknown[] }) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				!Array.isArray(opts.steps)
			) {
				throw new Error('Flow steps 更新请求无效')
			}
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			const flow = await loadFlow(recordingMeta.flowFile)
			// 人工编辑生效前先存旧版历史快照（只存不用；写失败不阻塞保存）。
			await writeFlowHistorySnapshot(recordingMeta, flow, 'human', 'Manual edit (Process/Instruction)')
			const updated = parseFlow({
				...flow,
				version: flow.version + 1,
				steps: opts.steps,
			}, recordingMeta.flowFile, { strict: true })
			await saveFlow(updated, recordingMeta.flowFile, { backup: true })
			return updated
		},
	)

	/* ---------- REFINED 单线演进：pending 暂存 / 读取 / 确认 / 丢弃 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.flow.stagePending,
		async (
			_event,
			opts: {
				taskCode: string
				recordingId: string
				source: (typeof PENDING_SOURCES)[number]
				flow: unknown
				summary?: string
				risks?: string[]
			},
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				typeof opts.source !== 'string' ||
				!PENDING_SOURCES.includes(opts.source as (typeof PENDING_SOURCES)[number]) ||
				!opts.flow ||
				typeof opts.flow !== 'object'
			) {
				throw new Error('待确认更新保存请求无效')
			}
			await taskStore.list()
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			// 分流守卫：pending 只面向 REFINED（isRefined）记录；原始 Record 必须走另存新纪录路径。
			if (!recordingMeta.isRefined) throw new Error('原始录制不适用待确认更新（请走另存新纪录路径）')
			const current = await loadFlow(recordingMeta.flowFile)
			// 与 saveFlow 同一约束：先完整校验再落盘；单槽设计，新 pending 覆盖旧 pending。
			const flow = parseFlow(opts.flow, pendingPathOf(recordingMeta), { strict: true })
			const existedBefore = !!(await readPending(recordingMeta))
			const createdAt = new Date().toISOString()
			const pending: FlowPending = {
				version: 1,
				createdAt,
				source: opts.source,
				flow,
				summary: typeof opts.summary === 'string' ? opts.summary : '',
				risks: Array.isArray(opts.risks)
					? opts.risks.filter((risk): risk is string => typeof risk === 'string')
					: [],
				baseVersion: current.version,
			}
			await writeJsonAtomic(pendingPathOf(recordingMeta), pending)
			await taskStore.patchRecording(opts.taskCode, opts.recordingId, {
				pendingUpdate: { at: createdAt, source: opts.source },
			})
			if (!getMainWindow()!.isDestroyed()) {
				getMainWindow()!.webContents.send(EVENTS.aiPending, {
					taskCode: opts.taskCode,
					recordingId: opts.recordingId,
					at: createdAt,
					source: opts.source,
				})
			}
			return { createdAt, source: opts.source, baseVersion: current.version, overwrote: existedBefore }
		},
	)

	ipcMain.handle(
		INVOKE_CHANNELS.flow.loadPending,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('待确认更新读取请求无效')
			}
			await taskStore.list()
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			return readPending(recordingMeta)
		},
	)

	ipcMain.handle(
		INVOKE_CHANNELS.flow.confirmPending,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('待确认更新确认请求无效')
			}
			await taskStore.list()
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			const pending = await readPending(recordingMeta)
			if (!pending) throw new Error('当前没有待确认的流程更新')
			const current = await loadFlow(recordingMeta.flowFile)
			if (pending.baseVersion !== current.version) {
				throw new Error(
					`待确认版本基于 v${pending.baseVersion} 生成，当前流程已是 v${current.version}（生成后有新的修改生效）。请重新生成。`,
				)
			}
			const updated = await persistFlowUpdate(
				recordingMeta,
				pending.flow,
				pending.source === 'takeover-repair' ? 'repair-apply' : 'refine-apply',
				pending.summary || `Confirm ${pending.source} pending update`,
			)
			// pending 文件与标记同生同灭；清理失败只记日志（残留 pending 会因
			// baseVersion 落后被 Confirm 拒绝并提示重新生成，用户可 Discard 兜底）。
			try {
				await rm(pendingPathOf(recordingMeta), { force: true })
				await taskStore.patchRecording(opts.taskCode, opts.recordingId, { pendingUpdate: undefined })
			} catch (error) {
				console.warn(`[flowlink] pending 清理失败（忽略）: ${(error as Error).message}`)
			}
			return updated
		},
	)

	ipcMain.handle(
		INVOKE_CHANNELS.flow.discardPending,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('待确认更新丢弃请求无效')
			}
			await taskStore.list()
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			await rm(pendingPathOf(recordingMeta), { force: true })
			await taskStore.patchRecording(opts.taskCode, opts.recordingId, { pendingUpdate: undefined })
			return true
		},
	)

	/* ---------- 接管修复直落盘：不产生 pending，version+1 即刻生效 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.flow.directUpdate,
		async (
			_event,
			opts: { taskCode: string; recordingId: string; flow: unknown; summary?: string },
		) => {
			if (
				!opts ||
				typeof opts.taskCode !== 'string' ||
				typeof opts.recordingId !== 'string' ||
				!opts.flow ||
				typeof opts.flow !== 'object'
			) {
				throw new Error('流程直落盘请求无效')
			}
			await taskStore.list()
			const recordingMeta = taskStore.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			if (!recordingMeta.isRefined) throw new Error('原始录制不适用直落盘（请走 REPAIRED- 另存路径）')
			// 先完整校验再生效；不做 baseVersion 校验（修复以最新现场为准，历史快照兜底回滚）。
			const flow = parseFlow(opts.flow, recordingMeta.flowFile, { strict: true })
			return persistFlowUpdate(
				recordingMeta,
				flow,
				'repair-apply',
				typeof opts.summary === 'string' && opts.summary.trim()
					? opts.summary
					: 'Takeover repair direct update',
			)
		},
	)
}
