/**
 * 任务域 IPC：processLandscape 与任务 CRUD、录制删除级联。
 * handler 只做参数校验与调用协调器/仓储；校验与错误文本保持拆分前原样。
 */
import { ipcMain } from 'electron'

import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'
import { loadProcessLandscape } from '../tasks/process-landscape.js'
import type { TaskProfilePatch } from '../tasks/task-store.js'

/** 注册任务域全部通道（全景加载/CRUD/录制删除级联）。 */
export function registerTasksIpc(deps: IpcDeps): void {
	const { taskStore, recordingFiles } = deps

	ipcMain.handle(INVOKE_CHANNELS.processLandscape.load, async () => loadProcessLandscape())
	ipcMain.handle(INVOKE_CHANNELS.tasks.list, () => taskStore.listMetadata())
	ipcMain.handle(INVOKE_CHANNELS.tasks.saveProfile, (_e, patch: TaskProfilePatch) =>
		taskStore.upsertProfile(patch),
	)
	ipcMain.handle(INVOKE_CHANNELS.tasks.remove, async (_e, code: string) => {
		await taskStore.list()
		const task = taskStore.get(code)
		if (!task) return
		for (const recording of task.recordings) await recordingFiles.removeRecordingFiles(recording)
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
		await recordingFiles.removeRecordingFiles(recordingMeta)
		await taskStore.removeRecording(code, recordingId)
	})
}
