/**
 * REFINED 单线演进的 pending 暂存：stage（AI 提案暂存）/ load / confirm（决议
 * 生效）/ discard（丢弃）/ directUpdate（接管修复直落盘，不产生 pending）。
 *
 * 函数体从 main.ts 原样搬迁（3.6）：任务存储、窗口事件与生效内核经 deps 注入。
 * pending 文件是唯一事实源（artifacts/<flowId>/pending.json），pendingUpdate
 * 标记仅作 UI 提示。
 */
import { rm } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'

import { loadFlow, parseFlow, type Flow } from '../../engine/schema/src/index.js'
import { EVENTS } from '../ipc/channels.js'
import type { RecordingMeta, TaskStore } from '../tasks/task-store.js'
import { writeJsonAtomic, type FlowRepository, type FlowHistoryEntry } from './flow-repository.js'

/** pending 文件（artifacts/<flowId>/pending.json）的单槽数据形状。 */
export interface FlowPending {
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

export const PENDING_SOURCES = ['refine', 'takeover-repair'] as const

export interface FlowPendingDeps {
	getTaskStore(): TaskStore
	getWindow(): BrowserWindow
	/** 生效内核（flow-repository 提供）。 */
	persistFlowUpdate: FlowRepository['persistFlowUpdate']
}

export interface StagePendingOptions {
	taskCode: string
	recordingId: string
	source: (typeof PENDING_SOURCES)[number]
	flow: unknown
	summary?: string
	risks?: string[]
}

export interface FlowPendingApi {
	findRecording(taskCode: string, recordingId: string): RecordingMeta | undefined
	pendingPathOf(recording: RecordingMeta): string
	readPending(recording: RecordingMeta): Promise<FlowPending | null>
	stagePending(opts: StagePendingOptions): Promise<{ createdAt: string; source: string; baseVersion: number; overwrote: boolean }>
	loadPending(recording: RecordingMeta): Promise<FlowPending | null>
	confirmPending(taskCode: string, recordingId: string): Promise<Flow>
	discardPending(taskCode: string, recordingId: string): Promise<boolean>
	directUpdate(recording: RecordingMeta, flow: unknown, summary?: string): Promise<Flow>
}

/** 创建 pending 决议协调器（生效内核由 flow-repository 注入）。 */
export function createFlowPending(deps: FlowPendingDeps): FlowPendingApi {
	/** pending 单槽文件位置（artifacts/<flowId>/pending.json）。 */
	function pendingPathOf(recording: RecordingMeta): string {
		return join(recording.artifactsDir, 'pending.json')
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

	/** AI 提案暂存为 pending（单槽：新 pending 覆盖旧 pending），并更新 UI 标记与事件。 */
	async function stagePending(opts: StagePendingOptions): Promise<{ createdAt: string; source: string; baseVersion: number; overwrote: boolean }> {
		const store = deps.getTaskStore()
		await store.list()
		const recordingMeta = store.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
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
		await store.patchRecording(opts.taskCode, opts.recordingId, {
			pendingUpdate: { at: createdAt, source: opts.source },
		})
		if (!deps.getWindow().isDestroyed()) {
			deps.getWindow().webContents.send(EVENTS.aiPending, {
				taskCode: opts.taskCode,
				recordingId: opts.recordingId,
				at: createdAt,
				source: opts.source,
			})
		}
		return { createdAt, source: opts.source, baseVersion: current.version, overwrote: existedBefore }
	}

	/**
	 * 确认 pending：baseVersion 校验 → 生效内核 → 清理 pending 与标记。
	 * 清理失败只记日志（Confirm 已生效，残留 pending 会被下次 Confirm 拒绝并可 Discard 兜底）。
	 */
	async function confirmPending(taskCode: string, recordingId: string): Promise<Flow> {
		const store = deps.getTaskStore()
		await store.list()
		const recordingMeta = store.get(taskCode)?.recordings.find((item) => item.id === recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')
		const pending = await readPending(recordingMeta)
		if (!pending) throw new Error('当前没有待确认的流程更新')
		const current = await loadFlow(recordingMeta.flowFile)
		if (pending.baseVersion !== current.version) {
			throw new Error(
				`待确认版本基于 v${pending.baseVersion} 生成，当前流程已是 v${current.version}（生成后有新的修改生效）。请重新生成。`,
			)
		}
		const updated = await deps.persistFlowUpdate(
			recordingMeta,
			pending.flow,
			pending.source === 'takeover-repair' ? 'repair-apply' : 'refine-apply',
			pending.summary || `Confirm ${pending.source} pending update`,
		)
		// pending 文件与标记同生同灭；清理失败只记日志（残留 pending 会因
		// baseVersion 落后被 Confirm 拒绝并提示重新生成，用户可 Discard 兜底）。
		try {
			await rm(pendingPathOf(recordingMeta), { force: true })
			await store.patchRecording(taskCode, recordingId, { pendingUpdate: undefined })
		} catch (error) {
			console.warn(`[flowlink] pending 清理失败（忽略）: ${(error as Error).message}`)
		}
		return updated
	}

	/** 丢弃 pending：删文件与 pendingUpdate 标记（无 pending 时也幂等清理）。 */
	async function discardPending(taskCode: string, recordingId: string): Promise<boolean> {
		const store = deps.getTaskStore()
		await store.list()
		const recordingMeta = store.get(taskCode)?.recordings.find((item) => item.id === recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')
		await rm(pendingPathOf(recordingMeta), { force: true })
		await store.patchRecording(taskCode, recordingId, { pendingUpdate: undefined })
		return true
	}

	/** 接管修复直落盘：不产生 pending，version+1 即刻生效（仅 REFINED 记录适用）。 */
	async function directUpdate(recording: RecordingMeta, flow: unknown, summary?: string): Promise<Flow> {
		if (!recording.isRefined) throw new Error('原始录制不适用直落盘（请走 REPAIRED- 另存路径）')
		// 先完整校验再生效；不做 baseVersion 校验（修复以最新现场为准，历史快照兜底回滚）。
		const parsed = parseFlow(flow, recording.flowFile, { strict: true })
		return deps.persistFlowUpdate(
			recording,
			parsed,
			'repair-apply' as FlowHistoryEntry['source'],
			typeof summary === 'string' && summary.trim()
				? summary
				: 'Takeover repair direct update',
		)
	}

	/** 按（任务码, 录制 ID）在任务存储里查录制元信息；不存在时返回 undefined，由调用方决定报错方式。 */
	function findRecording(taskCode: string, recordingId: string): RecordingMeta | undefined {
		return deps.getTaskStore().get(taskCode)?.recordings.find((item) => item.id === recordingId)
	}

	return {
		findRecording,
		pendingPathOf,
		readPending,
		stagePending,
		loadPending: readPending,
		confirmPending,
		discardPending,
		directUpdate,
	}
}
