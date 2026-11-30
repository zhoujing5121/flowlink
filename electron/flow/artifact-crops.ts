/**
 * 只读 artifacts 通道（recording:artifactsPath）：Instruction 目标查看器的
 * crop 截图清单。crop.ref 的路径白名单校验（禁止绝对路径 / 越界）在主进程
 * 完成，渲染端不拼路径；sidecar（screencast 整帧 + 裁剪矩形）一并返回。
 * 函数体从 main.ts 原样搬迁（3.6）。
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import { loadFlow } from '../../engine/schema/src/index.js'
import type { RecordingMeta, TaskStore } from '../tasks/task-store.js'

export interface ArtifactCropsDeps {
	getTaskStore(): TaskStore
}

export interface ArtifactCrop {
	stepId: string
	url: string
	rect?: { x: number; y: number; width: number; height: number }
	frame?: { width: number; height: number }
}

/** 创建 artifacts 只读通道（任务存储注入；本模块不写任何文件）。 */
export function createArtifactCrops(deps: ArtifactCropsDeps): {
	artifactsPath(opts: { taskCode: string; recordingId: string }): Promise<{ artifactsDir: string; crops: ArtifactCrop[] }>
} {
	/**
	 * crop 清单：递归 Flow 步骤收集带 crop 的 stepId，白名单校验后生成 file:// URL；
	 * sidecar（version 1 的矩形元数据）一并返回。整体读取失败只记日志、返回空清单。
	 */
	async function artifactsPath(opts: {
		taskCode: string
		recordingId: string
	}): Promise<{ artifactsDir: string; crops: ArtifactCrop[] }> {
		const recordingMeta = deps
			.getTaskStore()
			.get(opts.taskCode)?.recordings.find((item) => item.id === opts.recordingId)
		if (!recordingMeta) throw new Error('找不到该录制')
		// crop 可能带 sidecar（screencast 采集的整帧 + 裁剪矩形）：rect/frame
		// 一并返回，渲染端 CSS 裁剪显示；无 sidecar 的（旧数据/回退路径真裁剪）无 rect。
		const crops: ArtifactCrop[] = []
		try {
			const flow = await loadFlow(recordingMeta.flowFile)
			const root = resolve(recordingMeta.artifactsDir)
			/** 递归收集（含嵌套 group）；相对路径越界的 crop 直接跳过。 */
			const collect = async (steps: unknown[]) => {
				for (const raw of steps || []) {
					const step = raw as {
						id?: unknown
						steps?: unknown[]
						target?: { crop?: { ref?: unknown } }
					}
					if (Array.isArray(step.steps)) {
						await collect(step.steps)
						continue
					}
					const ref = step.target?.crop?.ref
					if (typeof step.id !== 'string' || typeof ref !== 'string' || !ref) continue
					const abs = resolve(root, ref)
					const rel = relative(root, abs)
					if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
					const crop: ArtifactCrop = {
						stepId: step.id,
						url: `file:///${abs.split(sep).map(encodeURIComponent).join('/')}`,
					}
					try {
						const sidecar = JSON.parse(await readFile(`${abs}.json`, 'utf8')) as {
							version?: number
							x?: unknown
							y?: unknown
							width?: unknown
							height?: unknown
							frameWidth?: unknown
							frameHeight?: unknown
						}
						if (
							sidecar.version === 1 &&
							[sidecar.x, sidecar.y, sidecar.width, sidecar.height, sidecar.frameWidth, sidecar.frameHeight]
								.every((n) => typeof n === 'number' && n >= 0)
						) {
							crop.rect = {
								x: sidecar.x as number,
								y: sidecar.y as number,
								width: sidecar.width as number,
								height: sidecar.height as number,
							}
							crop.frame = {
								width: sidecar.frameWidth as number,
								height: sidecar.frameHeight as number,
							}
						}
					} catch {
						/* 无 sidecar（旧数据/回退路径）：按整图显示 */
					}
					crops.push(crop)
				}
			}
			await collect(flow.steps as unknown[])
		} catch (error) {
			console.error(`[artifacts] 读取 crop 失败: ${(error as Error).message}`)
		}
		return { artifactsDir: recordingMeta.artifactsDir, crops }
	}

	return { artifactsPath }
}
