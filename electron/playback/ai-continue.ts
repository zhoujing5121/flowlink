/**
 * playback:aiContinue 的编排：参数校验后的接管启动流程（Reference 闸门 →
 * startAiTakeover 装配 → fire-and-forget + 进度事件）。
 *
 * 函数体从 main.ts 的 aiContinue handler 原样搬迁（3.5，含参数校验——3.8 起
 * handler 只剩薄委托）；进度事件与 lastRun 写入策略保持不变。
 */
import { session, type BrowserWindow } from 'electron'

import { loadFlow, type Flow } from '../../engine/schema/src/index.js'
import { aiTakeoverInProgress, startAiTakeover, type StartAiTakeoverDeps } from '../ai/ai-takeover.js'
import { getPiProxyOptions, getPromptTemplates, getTakeoverModelConfig } from '../ai/pi-agent.js'
import type { BrowserTabs } from '../browser/browser-tabs.js'
import type { EngineBridge } from '../browser/engine-bridge.js'
import { EVENTS } from '../ipc/channels.js'
import { gateReferenceVariables } from '../reference/reference-persistence.js'
import type { TaskStore } from '../tasks/task-store.js'

export interface AiContinueDeps {
	getTabs(): BrowserTabs
	getEngine(): EngineBridge | undefined
	getWindow(): BrowserWindow
	getTaskStore(): TaskStore
	getArtifactsRoot(): string
	/** 录制进行中门（录制协调器 isActive）。 */
	isRecordingActive(): boolean
	/** 接管现场辅助（takeover-evidence 提供的同签名实现）。 */
	evaluateTakeoverGate: NonNullable<StartAiTakeoverDeps['evaluateGateCondition']>
	captureEvidence: NonNullable<StartAiTakeoverDeps['captureEvidence']>
	waitForUserOperation: NonNullable<StartAiTakeoverDeps['waitForUserOperation']>
}

export interface AiContinueOptions {
	taskCode: string
	recordingId: string
	fromStepIndex: number
	/** remaining=接管剩余全部（缺省）；single=AI 单步接管（只执行失败的那一步）。 */
	mode?: 'remaining' | 'single'
	variables?: Record<string, string>
	failureSummary?: string
}

/** 创建 aiContinue 编排器（校验 + Reference 闸门 + startAiTakeover 装配）。 */
export function createAiContinue(deps: AiContinueDeps): {
	aiContinue(opts: AiContinueOptions): Promise<{ started: boolean }>
} {
	/**
	 * playback:aiContinue 全流程：参数校验 → 冲突门（回放/录制/接管互斥）→
	 * Reference 闸门 → fire-and-forget 启动接管，进度经 aiStep/aiDone 事件推送；
	 * lastRun 仅由全量接管（remaining）收尾写入。
	 */
	async function aiContinue(opts: AiContinueOptions): Promise<{ started: boolean }> {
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
		if (deps.isRecordingActive()) throw new Error('录制会话进行中，无法接管')
		const engine = deps.getEngine()
		if (!engine) throw new Error('引擎未就绪（CDP 连接失败）')
		const store = deps.getTaskStore()
		await store.list()
		const task = store.get(opts.taskCode)
		const recordingMeta = task?.recordings.find((item) => item.id === opts.recordingId)
		if (!recordingMeta) throw new Error(`Recording not found: ${opts.recordingId}`)
		const flow: Flow = await loadFlow(recordingMeta.flowFile)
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
				artifactsRoot: deps.getArtifactsRoot(),
				modelConfig: getTakeoverModelConfig(),
				templates: getPromptTemplates().takeover,
				proxy: getPiProxyOptions(),
				resolveSystemProxy: (url) => session.defaultSession.resolveProxy(url),
				evaluateGateCondition: deps.evaluateTakeoverGate,
				waitForUserOperation: ({ stepId, prompt, signal }) =>
					deps.waitForUserOperation({ stepId, prompt, signal }),
				captureEvidence: deps.captureEvidence,
				onStep: (event) => {
					if (!deps.getWindow().isDestroyed())
						deps.getWindow().webContents.send(EVENTS.playbackAiStep, {
							...event,
							taskCode: opts.taskCode,
							recordingId: opts.recordingId,
						})
				},
				onDone: (result) => {
					if (!deps.getWindow().isDestroyed())
						deps.getWindow().webContents.send(EVENTS.playbackAiDone, {
							...result,
							taskCode: opts.taskCode,
							recordingId: opts.recordingId,
						})
					// lastRun 只由全量接管（remaining）收尾写入：single 是 assisted
					// 循环的中间态，最终态由循环结束时的成功 resume 或回退全量接管落。
					if (takeoverMode === 'remaining') {
						void store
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
			if (!deps.getWindow().isDestroyed())
				deps.getWindow().webContents.send(EVENTS.playbackAiDone, {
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
	}

	return { aiContinue }
}
