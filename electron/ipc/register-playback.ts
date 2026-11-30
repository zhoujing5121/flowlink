/**
 * 回放域 IPC：Test 运行、前缀回放（节点重录）、停止、人工确认到达与
 * AI 接管续跑。业务逻辑在 playback/playback-coordinator.ts 与 ai-continue.ts。
 */
import { ipcMain } from 'electron'

import type { AiContinueOptions } from '../playback/ai-continue.js'
import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'

/** 注册回放域全部通道（运行/前缀/停止/确认/AI 接管）。 */
export function registerPlaybackIpc(deps: IpcDeps): void {
	const { playback, aiContinue } = deps

	/* ---------- 节点重录：只回放已有 flow 的前缀，不写 lastRun / 测试状态 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.playback.runPrefix,
		async (_e, opts: { taskCode: string; recordingId: string; stepCount: number }) =>
			playback.runPrefix(opts),
	)

	/* ---------- 回放 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.playback.run,
		async (
			_e,
			opts: {
				taskCode: string
				recordingId: string
				variables?: Record<string, string>
				resumeFromStepIndex?: number
			},
		) => playback.run(opts),
	)

	ipcMain.handle(INVOKE_CHANNELS.playback.continueUserOperation, (_event, token: string) =>
		playback.continueUserOperation(token),
	)

	ipcMain.handle(INVOKE_CHANNELS.playback.stop, async () => playback.stop())

	/* ---------- AI 接管续跑：Test 失败后由用户触发，browser-use 附着内嵌浏览器 ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.playback.aiContinue,
		async (_e, opts: AiContinueOptions) => aiContinue.aiContinue(opts),
	)
}
