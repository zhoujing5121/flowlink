/**
 * 录制文件删除的受管路径守卫：删除只允许落在 artifacts/flows 的受管子目录内，
 * 名称/ID 形状必须由本应用生成。函数体从 main.ts 原样搬迁（3.6）。
 */
import { basename, join, relative, resolve, sep } from 'node:path'
import { rm } from 'node:fs/promises'

import type { RecordingMeta } from '../tasks/task-store.js'

export interface RecordingFilesDeps {
	getPaths(): { artifactsRoot: string; flowsRoot: string }
}

/** 校验 targetPath 是 root 的**直接**子路径（防越界/防嵌套逃逸），返回绝对路径。 */
function managedDirectChild(root: string, targetPath: string, description: string): string {
	const target = resolve(targetPath)
	const rel = relative(resolve(root), target)
	if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep)) {
		throw new Error(`Refusing to remove ${description} outside its managed directory`)
	}
	return target
}

/** 创建录制文件删除器（paths 注入；守卫拒绝一切非受管路径）。 */
export function createRecordingFiles(deps: RecordingFilesDeps): {
	removeRecordingFiles(recording: RecordingMeta): Promise<void>
} {
	/**
	 * 级联删除一条录制的全部产物：artifacts 目录、Flow 文件（+.bak/+.raw.json）、
	 * rrweb 捕获目录（含旧 PNG 帧序列）。任何形状不符立即抛错、不删任何内容。
	 */
	async function removeRecordingFiles(recording: RecordingMeta): Promise<void> {
		const { artifactsRoot, flowsRoot } = deps.getPaths()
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

	return { removeRecordingFiles }
}
