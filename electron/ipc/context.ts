/**
 * IPC 注册层的共享依赖形状：register-<域>.ts 的唯一注入面。
 *
 * 稳定引用（注册时已就绪）以值传入；延迟就绪的（engine 在窗口创建与 CDP
 * 端口就绪后才建立）以取值函数传入。装配见 main.ts 的 registerIpc()。
 * 各协调器的 API 形状直接取自其工厂返回类型（单一事实源）。
 */
import type { BrowserWindow } from 'electron'

import type { EngineBridge } from '../browser/engine-bridge.js'
import type { BrowserTabs } from '../browser/browser-tabs.js'
import type { RecordingCoordinator } from '../recording/recording-coordinator.js'
import type { PlaybackCoordinator } from '../playback/playback-coordinator.js'
import type { TaskStore } from '../tasks/task-store.js'

type FlowGenerationApi = ReturnType<typeof import('../ai/flow-generation.js').createFlowGeneration>
type ArtifactCropsApi = ReturnType<typeof import('../flow/artifact-crops.js').createArtifactCrops>
type FlowPendingApi = ReturnType<typeof import('../flow/flow-pending.js').createFlowPending>
type FlowRepositoryApi = ReturnType<typeof import('../flow/flow-repository.js').createFlowRepository>
type RecordingFilesApi = ReturnType<typeof import('../flow/recording-files.js').createRecordingFiles>
type AiContinueApi = ReturnType<typeof import('../playback/ai-continue.js').createAiContinue>
type ReferenceFilesApi = ReturnType<typeof import('../reference/reference-files.js').createReferenceFiles>
type RrwebReaderApi = ReturnType<typeof import('../rrweb/rrweb-reader.js').createRrwebReader>

export interface IpcDeps {
	taskStore: TaskStore
	tabs: BrowserTabs
	recording: RecordingCoordinator
	playback: PlaybackCoordinator
	aiContinue: AiContinueApi
	flowRepository: FlowRepositoryApi
	flowPending: FlowPendingApi
	recordingFiles: RecordingFilesApi
	artifactCrops: ArtifactCropsApi
	rrwebReader: RrwebReaderApi
	referenceFiles: ReferenceFilesApi
	flowGeneration: FlowGenerationApi
	getEngine(): EngineBridge | undefined
	getWindow(): BrowserWindow
	getPaths(): { artifactsRoot: string; flowsRoot: string }
}
