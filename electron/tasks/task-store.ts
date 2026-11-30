/**
 * 任务存储：FlowLink 的任务（= 列表里的一行流程）持久化在 userData/flowlink/tasks.json。
 * 每个任务挂多条录制（RecordingMeta），录制指向引擎产出的 flow JSON 与 artifacts 目录。
 * 原子写（tmp + rename），读失败按空库处理（不阻塞应用启动）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface TaskVersion {
	name: string
	enabled: boolean
}

export interface RecordingLastRun {
	ok: boolean
	at: string
	pass?: number
	fail?: number
	/** AI 接管（browser-use）完成时标记，附一句结果摘要。 */
	aiAssisted?: boolean
	summary?: string
}

export interface RecordingMeta {
	id: string
	name: string
	/** flow JSON 的绝对路径 */
	flowFile: string
	/** 该 flow 的 artifacts 根目录（绝对路径） */
	artifactsDir: string
	/** 视频帧捕获目录（绝对路径）；独立于 recorder 写入的 Flow artifacts */
	captureDir?: string
	/** rrweb DOM 事件录制目录（绝对路径）；旧录制为空，Record 标签页回退到 webm/帧目录回放 */
	rrwebDir?: string
	createdAt: string
	steps: number
	videoFile?: string
	posterFile?: string
	frames?: string[]
	stepScreenshots?: string[]
	lastRun?: RecordingLastRun
	/** 是否由 AI 细化（REFINED）生成 */
	isRefined?: boolean
	/**
	 * 未决议的 pending 更新标记（REFINED 单线演进）：
	 * AI 针对该 REFINED 记录生成的修改落在 artifacts/<flowId>/pending.json，
	 * 用户在 AI 面板 Confirm/Discard 前，此标记与 pending 文件同生同灭。
	 * 文件是唯一事实源；标记仅供列表/检测快速判断。
	 */
	pendingUpdate?: { at: string; source: string }
}

export interface Task {
	code: string
	name: string
	description: string
	serviceLines: string[]
	versions: TaskVersion[]
	version: string
	category: string
	status: string
	enabled: boolean
	recordings: RecordingMeta[]
	createdAt: string
	updatedAt: string
}

export type TaskProfilePatch = Pick<
	Task,
	'code' | 'name' | 'description' | 'serviceLines' | 'versions' | 'version' | 'category' | 'status' | 'enabled'
>

interface TasksFile {
	tasks: Task[]
}

export class TaskStore {
	private tasks = new Map<string, Task>()
	private loaded = false
	private loadPromise?: Promise<void>

	/** 注入 tasks.json 的绝对路径；文件内容延迟到首个读/写操作时才加载。 */
	constructor(private readonly file: string) {}

	/** 只加载一次，并让并发的首次读取共享同一个 Promise 与数据快照。 */
	private async ensureLoaded(): Promise<void> {
		if (this.loaded) return
		this.loadPromise ??= (async () => {
			try {
				const raw = JSON.parse(await readFile(this.file, 'utf8')) as TasksFile
				for (const task of raw.tasks ?? []) {
					if (task && typeof task.code === 'string') {
						this.tasks.set(task.code, {
							...task,
							recordings: task.recordings ?? [],
							serviceLines: task.serviceLines ?? ['', '', '', ''],
						})
					}
				}
			} catch {
				/* 首次启动 / 文件损坏：按空库处理 */
			} finally {
				this.loaded = true
			}
		})()
		await this.loadPromise
	}

	/** 内存快照整体覆盖写回 tasks.json；所有变更方法收口于此，保证磁盘上永远只有完整文件。 */
	private async persist(): Promise<void> {
		// 临时文件与目标文件放在同一目录，确保 rename 不跨文件系统；
		// 读取方因此不会看到只写入一半的任务 JSON。
		const data: TasksFile = { tasks: await this.list() }
		await mkdir(dirname(this.file), { recursive: true })
		const tmp = `${this.file}.tmp`
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
		await rename(tmp, this.file)
	}

	/** 返回全部任务（按 code 排序）；首次调用触发惰性加载，读失败按空库处理。 */
	async list(): Promise<Task[]> {
		await this.ensureLoaded()
		// 固定排序可让界面渲染和测试结果保持稳定。
		return [...this.tasks.values()].sort((a, b) => a.code.localeCompare(b.code))
	}

	/** 列表/概览用的轻量读取：剥掉 recordings 大数组，只保留 recordingCount。 */
	async listMetadata(): Promise<Array<Omit<Task, 'recordings'> & { recordingCount: number }>> {
		const tasks = await this.list()
		return tasks.map(({ recordings, ...task }) => ({
			...task,
			recordingCount: recordings.length,
		}))
	}

	/** 同步查询内存缓存；需要触发初始化时，应先调用 list()。 */
	get(code: string): Task | undefined {
		return this.tasks.get(code)
	}

	/** 新建或整体更新 Profile 字段（ recordings 不动） */
	async upsertProfile(patch: TaskProfilePatch): Promise<Task> {
		await this.ensureLoaded()
		const now = new Date().toISOString()
		const existing = this.tasks.get(patch.code)
		const task: Task = existing
			? { ...existing, ...patch, updatedAt: now }
			: { ...patch, recordings: [], createdAt: now, updatedAt: now }
		this.tasks.set(task.code, task)
		await this.persist()
		return task
	}

	/** 只移除任务元数据；调用方负责先清理该任务拥有的文件。 */
	async remove(code: string): Promise<void> {
		await this.ensureLoaded()
		this.tasks.delete(code)
		await this.persist()
	}

	/** 录制停止后登记一条录制；任务还不存在（没保存过 Profile）时先补一个壳 */
	async addRecording(code: string, recording: RecordingMeta): Promise<Task> {
		await this.ensureLoaded()
		const now = new Date().toISOString()
		const task =
			this.tasks.get(code) ??
			({
				code,
				name: '',
				description: '',
				serviceLines: ['', '', '', ''],
				versions: [{ name: 'v1.0.0', enabled: false }],
				version: 'v1.0.0',
				category: '',
				status: 'Ready',
				enabled: false,
				recordings: [],
				createdAt: now,
				updatedAt: now,
			} satisfies Task)
		task.recordings.push(recording)
		task.updatedAt = now
		this.tasks.set(code, task)
		await this.persist()
		return task
	}

	/** 只移除一条录制的元数据；调用方负责先清理该录制拥有的文件。 */
	async removeRecording(code: string, recordingId: string): Promise<Task | undefined> {
		await this.ensureLoaded()
		const task = this.tasks.get(code)
		if (!task) return undefined
		task.recordings = task.recordings.filter((item) => item.id !== recordingId)
		task.updatedAt = new Date().toISOString()
		await this.persist()
		return task
	}

	/** 仅更新已存在的录制；任务或录制 ID 不存在时不执行修改。 */
	async patchRecording(
		code: string,
		recordingId: string,
		patch: Partial<RecordingMeta>,
	): Promise<void> {
		await this.ensureLoaded()
		const task = this.tasks.get(code)
		const recording = task?.recordings.find((item) => item.id === recordingId)
		if (!recording) return
		Object.assign(recording, patch)
		await this.persist()
	}
}
