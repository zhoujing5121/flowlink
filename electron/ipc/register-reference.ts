/**
 * Reference 域 IPC：目录下发、即时/全量校验、上传文件持久化、删除与
 * 下载 URL/附件字节。业务逻辑（含防逃逸守卫）在 reference/reference-files.ts。
 * 注：flow:addReferenceFile / flow:removeReferenceFile 两个通道名属历史命名，
 * 功能归属本域。
 */
import { ipcMain } from 'electron'

import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'

/** 注册 Reference 域全部通道（目录/校验/文件持久化/读取）。 */
export function registerReferenceIpc(deps: IpcDeps): void {
	const { referenceFiles } = deps

	/** 类型目录 + 显示映射的唯一来源（渲染层不复制映射表） */
	ipcMain.handle(INVOKE_CHANNELS.reference.catalog, () => referenceFiles.catalog())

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
			return referenceFiles.validateObject(opts)
		},
	)

	/** 全量校验（回放前干跑）：返回 Mandatory 缺失清单与解析后值表 */
	ipcMain.handle(
		INVOKE_CHANNELS.reference.validateAll,
		(_event, opts: { objects: unknown[]; values?: Record<string, string> }) => {
			if (!opts || !Array.isArray(opts.objects)) throw new Error('校验请求无效')
			return referenceFiles.validateAll(opts)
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
			return referenceFiles.addFile(opts)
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
			return referenceFiles.removeFile(opts)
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
			return referenceFiles.fileUrl(opts)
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
			return referenceFiles.attachmentBytes(opts)
		},
	)
}
