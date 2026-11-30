/**
 * Flow 仓储：细化录制落盘、生效前历史快照与人工步骤更新的持久化内核。
 *
 * 函数体从 main.ts 原样搬迁（3.6）：paths 与任务存储经 deps 注入；
 * 永不改写调用方持有的数据，全部写入走 parseFlow/saveFlow 校验路径。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { loadFlow, makeId, parseFlow, saveFlow, type Flow } from '../../engine/schema/src/index.js'
import type { RecordingMeta, TaskStore } from '../tasks/task-store.js'

export interface FlowRepositoryDeps {
	getTaskStore(): TaskStore
	getPaths(): { artifactsRoot: string; flowsRoot: string }
}

export interface FlowHistoryEntry {
	version: number
	at: string
	source: 'human' | 'refine-apply' | 'repair-apply'
	summary: string
}

export interface FlowRepository {
	/** 把（已通过 schema 校验的）细化 Flow 保存为一条全新的 isRefined 录制；永不覆盖已有录制。 */
	persistMergedFlow(taskCode: string, flow: Flow, name: string): Promise<RecordingMeta>
	/** 生效前历史快照（见实现注释）。 */
	writeFlowHistorySnapshot(recording: RecordingMeta, flowBefore: Flow, source: FlowHistoryEntry['source'], summary: string): Promise<void>
	/** 流程生效内核（Confirm 决议与接管修复直落盘共用）。 */
	persistFlowUpdate(recording: RecordingMeta, flow: Flow, source: FlowHistoryEntry['source'], summary: string): Promise<Flow>
	/** 人工步骤编辑生效：历史快照 → version+1 全量校验 → 覆盖正式 Flow。 */
	updateSteps(recording: RecordingMeta, steps: unknown[]): Promise<Flow>
}

/** 原子写小 JSON（tmp + rename；临时文件与目标同目录保证 rename 原子性）。无状态，pending 模块共用。 */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
	await mkdir(dirname(file), { recursive: true })
	const tmp = `${file}.tmp`
	await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
	await rename(tmp, file)
}

/** 创建 Flow 仓储（paths/任务存储注入；写入全部走校验路径）。 */
export function createFlowRepository(deps: FlowRepositoryDeps): FlowRepository {
	/** 把（已通过 schema 校验的）细化 Flow 保存为一条全新的 isRefined 录制；永不覆盖已有录制。 */
	async function persistMergedFlow(taskCode: string, flow: Flow, name: string): Promise<RecordingMeta> {
		const recordingId = makeId('recording')
		const { artifactsRoot, flowsRoot } = deps.getPaths()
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
		await deps.getTaskStore().addRecording(taskCode, recording)
		return recording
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
			/** 时间戳各字段补零到两位，保证 v<N>-<ts>.json 文件名按时间可排序。 */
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

	/**
	 * 人工步骤编辑生效：历史快照 → version+1 全量校验 → 覆盖正式 Flow。
	 * steps 以 unknown[] 接收——合法性由 parseFlow 整体把关，这里不做形状假设。
	 */
	async function updateSteps(recording: RecordingMeta, steps: unknown[]): Promise<Flow> {
		const flow = await loadFlow(recording.flowFile)
		// 人工编辑生效前先存旧版历史快照（只存不用；写失败不阻塞保存）。
		await writeFlowHistorySnapshot(recording, flow, 'human', 'Manual edit (Process/Instruction)')
		const updated = parseFlow(
			{
				...flow,
				version: flow.version + 1,
				steps,
			},
			recording.flowFile,
			{ strict: true },
		)
		await saveFlow(updated, recording.flowFile, { backup: true })
		return updated
	}

	return { persistMergedFlow, writeFlowHistorySnapshot, persistFlowUpdate, updateSteps }
}
