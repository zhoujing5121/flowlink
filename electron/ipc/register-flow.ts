/**
 * Flow 域 IPC：读取、人工步骤更新与 REFINED 单线演进的 pending 决议
 * （stage/load/confirm/discard/directUpdate）。业务逻辑在 flow/ 三模块。
 */
import { ipcMain } from 'electron'

import type { AttachmentUpload } from '../reference/reference-persistence.js'
import { saveVariablesWithAttachments } from '../reference/reference-persistence.js'
import { loadFlow, type Flow } from '../../engine/schema/src/index.js'
import { PENDING_SOURCES } from '../flow/flow-pending.js'
import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'

/** 注册 Flow 域全部通道（读取/变量/步骤/pending 决议）。 */
export function registerFlowIpc(deps: IpcDeps): void {
	const { taskStore, flowRepository, flowPending } = deps

	/* ---------- Flow 读取（分析页用） ---------- */
	ipcMain.handle(INVOKE_CHANNELS.flow.load, async (_e, flowFile: string) => {
		const flow: Flow = await loadFlow(flowFile)
		return flow
	})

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
			return flowRepository.updateSteps(recordingMeta, opts.steps)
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
			return flowPending.stagePending(opts)
		},
	)

	ipcMain.handle(
		INVOKE_CHANNELS.flow.loadPending,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('待确认更新读取请求无效')
			}
			await taskStore.list()
			const recordingMeta = flowPending.findRecording(opts.taskCode, opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			return flowPending.readPending(recordingMeta)
		},
	)

	ipcMain.handle(
		INVOKE_CHANNELS.flow.confirmPending,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('待确认更新确认请求无效')
			}
			return flowPending.confirmPending(opts.taskCode, opts.recordingId)
		},
	)

	ipcMain.handle(
		INVOKE_CHANNELS.flow.discardPending,
		async (_event, opts: { taskCode: string; recordingId: string }) => {
			if (!opts || typeof opts.taskCode !== 'string' || typeof opts.recordingId !== 'string') {
				throw new Error('待确认更新丢弃请求无效')
			}
			return flowPending.discardPending(opts.taskCode, opts.recordingId)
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
			const recordingMeta = flowPending.findRecording(opts.taskCode, opts.recordingId)
			if (!recordingMeta) throw new Error('找不到该录制')
			return flowPending.directUpdate(recordingMeta, opts.flow, opts.summary)
		},
	)
}
