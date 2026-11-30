/**
 * Pi（AI 底座）域 IPC：状态/预热/停止、一次问答、提示词模板与聊天诊断日志。
 * skills 的生成入口接线在 ai/flow-generation.ts；本文件的 prompt 入口不带
 * skills（工作流助手不启用 Pi 工具，生成材料由 FlowLink 自行校验落盘）。
 */
import { ipcMain } from 'electron'
import { mkdir } from 'node:fs/promises'

import { disposePiWorker, getPromptTemplates, piStatus, prewarmPi, runPiPrompt } from '../ai/pi-agent.js'
import { appLog, appLogFields } from '../infra/app-logger.js'
import type { GenerateFlowOptions, RepairFlowOptions } from '../ai/flow-generation.js'
import { INVOKE_CHANNELS } from './channels.js'
import type { IpcDeps } from './context.js'

/** 注册 Pi 域全部通道（含 generate/repair 的薄委托；skills 接线只在 flow-generation）。 */
export function registerAiIpc(deps: IpcDeps): void {
	const { flowGeneration } = deps

	/* ---------- Pi：从已保存录制生成细化的新 Flow（校验后返回，不落盘） ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.pi.generateFlow,
		async (_event, opts: GenerateFlowOptions) => flowGeneration.generateFlow(opts),
	)

	/* ---------- Pi：AI 接管后的一键流程修复（带失败与接管证据重跑细化，返回步骤提案不落盘） ---------- */
	ipcMain.handle(
		INVOKE_CHANNELS.pi.repairFlow,
		async (_event, opts: RepairFlowOptions) => flowGeneration.repairFlow(opts),
	)

	ipcMain.handle(INVOKE_CHANNELS.pi.status, async () => piStatus())
	ipcMain.handle(INVOKE_CHANNELS.pi.prewarm, () => prewarmPi())
	/** 用户主动停止：拒绝所有挂起的 Pi 请求并终止 worker，下次请求自动重建。 */
	ipcMain.handle(INVOKE_CHANNELS.pi.stop, () => disposePiWorker('Pi request cancelled by user'))
	ipcMain.handle(INVOKE_CHANNELS.pi.prompt, async (_event, opts: { prompt: string; timeoutMs?: number }) => {
		if (!opts || typeof opts.prompt !== 'string') throw new Error('Pi request is invalid')
		// Keep the agent's workspace inside FlowLink's own workflow/artifact directory.
		// This workflow assistant has no Pi tools enabled; FlowLink validates and persists any generated material itself.
		const { flowsRoot } = deps.getPaths()
		await mkdir(flowsRoot, { recursive: true })
		const result = await runPiPrompt({ prompt: opts.prompt, cwd: flowsRoot, timeoutMs: opts.timeoutMs })
		if (!result.ok) throw new Error(result.error || 'Pi agent request failed')
		return { text: result.text }
	})
	/** 提示词模板下发：渲染层 AI 面板组装建议请求时使用（config/prompts.json）。 */
	ipcMain.handle(INVOKE_CHANNELS.pi.promptTemplates, () => getPromptTemplates())
	/** AI 面板聊天诊断日志：渲染层送来的结构化事件（用户消息/advice 原文与意图判定/
	 * 生成开始与结果）写入应用日志 ai-chat 模块；序列化失败不影响聊天。 */
	ipcMain.handle(INVOKE_CHANNELS.pi.logChat, (_event, payload: unknown) => {
		try {
			appLog('info', 'ai-chat', JSON.stringify(payload))
		} catch {
			/* 非可序列化负载只记类型 */
			appLog('info', 'ai-chat', String((payload as { kind?: unknown })?.kind ?? 'unserializable'))
		}
	})
}
