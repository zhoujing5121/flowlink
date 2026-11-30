/**
 * Reference 通道逻辑：目录下发、即时/全量校验、上传文件持久化、删除与
 * 下载 URL/附件字节读取。全部为任务存储之上的无状态操作（防逃逸守卫在
 * 本模块内完成）。函数体从 main.ts 原样搬迁（3.7）。
 */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

import {
	REFERENCE_FILE_EXTENSIONS,
	REFERENCE_TYPES,
	TYPE_DISPLAY,
	isInsideDirectory,
	planReferenceFileTarget,
	referenceTypeFromFileName,
	resolveAttachmentPath,
	validateReferences,
} from '../../engine/reference/src/index.js'
import { loadFlow, makeId, parseFlow, saveFlow, VariableSchema } from '../../engine/schema/src/index.js'
import type { TaskStore } from '../tasks/task-store.js'

export interface ReferenceFilesDeps {
	getTaskStore(): TaskStore
}

/** 创建 Reference 通道逻辑（任务存储注入；上传/删除走版本递增的受控写路径）。 */
export function createReferenceFiles(deps: ReferenceFilesDeps): {
	catalog(): { types: Array<{ value: string; display: string }>; fileExtensions: readonly string[] }
	validateObject(opts: { objects: unknown[]; name: string }): Promise<{ ok: boolean; issues: Array<{ name: string; label: string; reason: string }> }>
	validateAll(opts: { objects: unknown[]; values?: Record<string, string> }): Promise<unknown>
	addFile(opts: { taskCode: string; recordingId: string; name: string; data: Uint8Array }): Promise<{ id: string; name: string; type: string; path: string }>
	removeFile(opts: { taskCode: string; recordingId: string; fileId: string }): Promise<boolean>
	fileUrl(opts: { taskCode: string; recordingId: string; fileId: string }): Promise<string>
	attachmentBytes(opts: { taskCode: string; recordingId: string; path: string }): Promise<Uint8Array>
} {
	/** 编辑对话框即时校验（收缩版）：label 去重保留；表达式即时校验入口随结构化校验移除。 */
	async function validateObject(opts: { objects: unknown[]; name: string }) {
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
	}

	/** 全量校验（回放前干跑）：返回 Mandatory 缺失清单与解析后值表。 */
	async function validateAll(opts: { objects: unknown[]; values?: Record<string, string> }) {
		const parsed = VariableSchema.array().safeParse(opts.objects)
		if (!parsed.success) {
			throw new Error(`变量定义无效：${parsed.error.issues[0]?.message ?? 'schema 校验失败'}`)
		}
		const values =
			opts.values && typeof opts.values === 'object' && !Array.isArray(opts.values)
				? (opts.values as Record<string, string>)
				: {}
		return validateReferences(parsed.data, values)
	}

	/**
	 * 上传 Reference 文件持久化：字节经渲染层读入传入，清洗命名后写入
	 * artifacts/<recordingId>/references/，元数据入 flow.referenceFiles，版本递增。
	 */
	async function addFile(opts: {
		taskCode: string
		recordingId: string
		name: string
		data: Uint8Array
	}) {
		const bytes =
			opts.data instanceof Uint8Array
				? opts.data
				: typeof opts.data === 'string'
					? Uint8Array.from(Buffer.from(opts.data, 'base64'))
					: undefined
		if (!bytes || !bytes.byteLength) throw new Error('Reference 文件内容为空')
		const recordingMeta = deps
			.getTaskStore()
			.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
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
	}

	/** 删除 Reference 文件：删工件文件 + 元数据 + 版本递增（幂等：文件缺失不报错）。 */
	async function removeFile(opts: { taskCode: string; recordingId: string; fileId: string }) {
		const recordingMeta = deps
			.getTaskStore()
			.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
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
	}

	/** 持久化文件的下载 URL：路径校验后返回 file:///（渲染层不拼路径）。 */
	async function fileUrl(opts: { taskCode: string; recordingId: string; fileId: string }) {
		const recordingMeta = deps
			.getTaskStore()
			.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')
		const flow = await loadFlow(recordingMeta.flowFile)
		const entry = flow.referenceFiles.find((file) => file.id === opts.fileId)
		if (!entry) throw new Error('找不到该 Reference 文件')
		const referencesDir = join(recordingMeta.artifactsDir, 'references')
		const absolutePath = resolve(recordingMeta.artifactsDir, entry.path)
		if (!isInsideDirectory(referencesDir, absolutePath)) {
			throw new Error(`Reference 文件路径越界被拒绝：${entry.path}`)
		}
		return `file:///${absolutePath.split(sep).map(encodeURIComponent).join('/')}`
	}

	/** 读取 references/ 下的附件字节（Download 打包用）：按相对路径读取，防逃逸。 */
	async function attachmentBytes(opts: { taskCode: string; recordingId: string; path: string }) {
		const recordingMeta = deps
			.getTaskStore()
			.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')
		const absolutePath = resolveAttachmentPath(recordingMeta.artifactsDir, opts.path)
		return new Uint8Array(await readFile(absolutePath))
	}

	return {
		catalog: () => ({
			types: REFERENCE_TYPES.map((type) => ({ value: type, display: TYPE_DISPLAY[type] })),
			fileExtensions: REFERENCE_FILE_EXTENSIONS,
		}),
		validateObject,
		validateAll,
		addFile,
		removeFile,
		fileUrl,
		attachmentBytes,
	}
}
