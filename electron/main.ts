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
import { createPlaybackCoordinator } from './playback/playback-coordinator.js'
import { createTakeoverEvidence } from './playback/takeover-evidence.js'
import { createAiContinue, type AiContinueOptions } from './playback/ai-continue.js'
import { createFlowRepository } from './flow/flow-repository.js'
import { createFlowPending, PENDING_SOURCES } from './flow/flow-pending.js'
import { createRecordingFiles } from './flow/recording-files.js'
import { createArtifactCrops } from './flow/artifact-crops.js'
import { registerTasksIpc } from './ipc/register-tasks.js'
import { registerBrowserIpc } from './ipc/register-browser.js'
import { registerRecordingIpc } from './ipc/register-recording.js'
import { registerPlaybackIpc } from './ipc/register-playback.js'
import { registerAiIpc } from './ipc/register-ai.js'
import { registerFlowIpc } from './ipc/register-flow.js'
import { registerReferenceIpc } from './ipc/register-reference.js'
import { createFlowGeneration, type GenerateFlowOptions, type RepairFlowOptions } from './ai/flow-generation.js'
import { createRrwebReader } from './rrweb/rrweb-reader.js'
import { createReferenceFiles } from './reference/reference-files.js'
import { loadProcessLandscape } from './tasks/process-landscape.js'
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
let playback: import('./playback/playback-coordinator.js').PlaybackCoordinator
const recording = createRecordingCoordinator({
	getTabs: () => tabs,
	getEngine: () => engine,
	getWindow: () => getMainWindow()!,
	getTaskStore: () => taskStore,
	getPaths: () => ({ artifactsRoot, flowsRoot }),
})

/**
 * 内嵌浏览器协调器：函数体从本文件原样搬迁（对录制/回放的读写改为 hooks）。
 * 录制侧响应由 recording.tabsHooks 提供；回放门经 playback 的 late-binding
 * getter（playback 在 tabs 之后创建，运行期才经 getter 取值）。
 */
let tabs: BrowserTabs = createBrowserTabs({
	getWindow: () => getMainWindow()!,
	getEngine: () => engine,
	recording: {
		...recording.tabsHooks,
		isPlaying: () => playback.isPlaying(),
		isSessionActive: () => recording.isMainLoopActive() || playback.isPlaying(),
	},
	waitForIdleSessions: async () => {
		await recording.whenIdle()
		await playback.whenIdle()
	},
})

/**
 * 回放会话协调器（3.5）：Test 运行 / 前缀回放 / 停止 / 人工确认等待。
 */
playback = createPlaybackCoordinator({
	getTabs: () => tabs,
	getEngine: () => engine,
	getWindow: () => getMainWindow()!,
	getTaskStore: () => taskStore,
	getArtifactsRoot: () => artifactsRoot,
})

/** AI 接管现场辅助与 playback:aiContinue 编排（3.5）。 */
const takeoverEvidence = createTakeoverEvidence({ getTabs: () => tabs, getEngine: () => engine })
const aiContinue = createAiContinue({
	getTabs: () => tabs,
	getEngine: () => engine,
	getWindow: () => getMainWindow()!,
	getTaskStore: () => taskStore,
	getArtifactsRoot: () => artifactsRoot,
	isRecordingActive: () => recording.isActive(),
	evaluateTakeoverGate: takeoverEvidence.evaluateTakeoverGate,
	captureEvidence: takeoverEvidence.captureTakeoverEvidence,
	waitForUserOperation: playback.waitForUserOperation,
})

/* ================================================================ */
/* 启动                                                              */
/* ================================================================ */

/** Flow 仓储与 pending 决议、录制文件删除、artifacts 只读（3.6）。 */
const flowRepository = createFlowRepository({
	getTaskStore: () => taskStore,
	getPaths: () => ({ artifactsRoot, flowsRoot }),
})
const flowPending = createFlowPending({
	getTaskStore: () => taskStore,
	getWindow: () => getMainWindow()!,
	persistFlowUpdate: flowRepository.persistFlowUpdate,
})
const recordingFiles = createRecordingFiles({ getPaths: () => ({ artifactsRoot, flowsRoot }) })
const artifactCrops = createArtifactCrops({ getTaskStore: () => taskStore })

/** 3.7：参考/任务/ai/rrweb 编排模块。 */
const flowGeneration = createFlowGeneration({
	getTaskStore: () => taskStore,
	getFlowsRoot: () => flowsRoot,
	getArtifactsRoot: () => artifactsRoot,
})
const rrwebReader = createRrwebReader({ getArtifactsRoot: () => artifactsRoot })
const referenceFiles = createReferenceFiles({ getTaskStore: () => taskStore })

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

/** 创建主窗口并完成渲染层加载、内嵌浏览器初始 surface 与开发工具开关（分段时序见内部注释）。 */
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

/* ---------------- 修复链路的证据匹配与候选重锚定（Phase 4） ---------------- */

/** 注册全部 IPC 通道：按域分册（ipc/register-<域>.ts），本函数只组装共享依赖。 */
function registerIpc(): void {
	// IPC 是渲染进程访问主进程的唯一入口。文件系统、Electron 和引擎操作
	// 均由处理器执行，preload 只公开经过筛选的窄接口。
	// 各域 handler 分册在 ipc/register-<域>.ts；本函数只做依赖装配（3.8）。
	const deps = {
		taskStore,
		tabs,
		recording,
		playback,
		aiContinue,
		flowRepository,
		flowPending,
		recordingFiles,
		artifactCrops,
		rrwebReader,
		referenceFiles,
		flowGeneration,
		getEngine: () => engine,
		getWindow: () => getMainWindow()!,
		getPaths: () => ({ artifactsRoot, flowsRoot }),
	}
	registerTasksIpc(deps)
	registerBrowserIpc(deps)
	registerRecordingIpc(deps)
	registerPlaybackIpc(deps)
	registerAiIpc(deps)
	registerFlowIpc(deps)
	registerReferenceIpc(deps)
}
