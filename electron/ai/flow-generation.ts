/**
 * pi:generateFlow / pi:repairFlow 的编排：多录制投影生成细化 Flow 与
 * AI 接管后的一键修复（失败步骤 + 接管证据 + 受控重锚定注入 instruction）。
 * 返回值均为已通过 parseFlow 校验的完整 Flow，不落盘。
 * 函数体从 main.ts 原样搬迁（3.7）；任务存储与 Flow 根目录经 deps 注入。
 */
import { mkdir } from 'node:fs/promises'

import { generateRefinedFlow, type ReanchorEntry } from './ai-refine.js'
import { getGenerationSkills, getPromptTemplates, runPiPrompt } from './pi-agent.js'
import { appLog, appLogFields } from '../infra/app-logger.js'
import { INVOKE_CHANNELS } from '../ipc/channels.js'
import { loadFlow, type Flow } from '../../engine/schema/src/index.js'
import { createRepairEvidence } from './repair-evidence.js'
import type { TaskStore } from '../tasks/task-store.js'

/** 生成结果结构摘要（日志诊断用）：steps=N 只是顶层数组长度，业务分组是嵌套的 kind:'group' 步骤。 */
/** 递归结构的宽松形状（诊断摘要只关心 kind/label/嵌套）。 */
type StructureStep = { kind?: string; label?: string; steps?: StructureStep[] }
/** 递归走查步骤树，产出「顶层组/嵌套动作数」摘要（写入生成日志）。 */
function describeFlowStructure(steps: StructureStep[]): string {
	const groups: string[] = []
	let totalActions = 0
	/** 递归走查步骤树：kind:'group' 记为组（label 缺省 (unlabeled)）并下钻，其余计入叶子动作数。 */
	const walk = (list: StructureStep[]): void => {
		for (const step of list) {
			if (step.kind === 'group') {
				groups.push(step.label ?? '(unlabeled)')
				walk(step.steps ?? [])
			} else {
				totalActions += 1
			}
		}
	}
	walk(steps)
	return `topLevel=${steps.length} groups=[${groups.join('|')}] nestedActions=${totalActions}`
}

export interface GenerateFlowOptions {
	taskCode: string
	recordingIds: string[]
	instruction?: string
	conversation?: Array<{ role: string; text: string }>
}

export interface RepairFlowOptions {
	taskCode: string
	recordingId: string
	takeover?: {
		ok?: boolean
		summary?: string
		aiCompleted?: number
		failedSteps?: Array<{ stepId: string; label?: string; error?: string }>
		aiSteps?: string[]
		/** 本次接管的 artifact 目录（ai-takeover.json 所在；主进程做路径白名单校验）。 */
		artifactDir?: string
	}
}

export interface FlowGenerationDeps {
	getTaskStore(): TaskStore
	getFlowsRoot(): string
	getArtifactsRoot(): string
}

/**
 * 创建生成/修复编排器：任务存储与 Flow/artifacts 根目录经 deps 注入，便于测试替换。
 * generateFlow 面向多录制投影生成新 Flow；repairFlow 面向接管失败后的单源修复
 * （失败清单 + 接管证据 + 受控重锚定）。两者都只返回已通过 parseFlow 校验的
 * 完整 Flow，不落盘——另存为新录制由渲染层决定。
 */
export function createFlowGeneration(deps: FlowGenerationDeps): {
	generateFlow(opts: GenerateFlowOptions): Promise<{
		flow: Flow
		title: string
		summary: string
		rationale: string[]
		risks: string[]
		executionDecisions: unknown
	}>
	repairFlow(opts: RepairFlowOptions): Promise<{
		flow: Flow
		steps: Flow['steps']
		title: string
		summary: string
		rationale: string[]
		risks: string[]
		executionDecisions: unknown
	}>
} {
	/** 接管证据读取器（artifacts 根与本模块同源）。 */
	const repairEvidence = createRepairEvidence({ getArtifactsRoot: () => deps.getArtifactsRoot() })

	/** 从已保存录制生成细化的新 Flow：投影、提示词、校验在主进程完成。 */
	async function generateFlow(opts: GenerateFlowOptions) {
		if (
			!opts ||
			typeof opts.taskCode !== 'string' ||
			!Array.isArray(opts.recordingIds) ||
			!opts.recordingIds.length ||
			opts.recordingIds.some((id) => typeof id !== 'string')
		) {
			throw new Error('Pi generateFlow request is invalid')
		}
		const taskStore = deps.getTaskStore()
		const flowsRoot = deps.getFlowsRoot()
		await taskStore.list()
		const task = taskStore.get(opts.taskCode)
		const flowFiles: string[] = []
		const sources: Array<{
			recordingId: string
			flowId: string
			title: string
			flowFile: string
		}> = []
		for (const recordingId of opts.recordingIds) {
			const recordingMeta = task?.recordings.find((item) => item.id === recordingId)
			if (!recordingMeta) throw new Error(`Recording not found: ${recordingId}`)
			flowFiles.push(recordingMeta.flowFile)
			// 溯源元数据：此处同时知道 recordingId、flowFile 与已加载 flow 的
			// id/title；生成结果的 meta.sourceFlows 记直接来源（不递归展开）。
			const sourceFlow = await loadFlow(recordingMeta.flowFile)
			sources.push({
				recordingId,
				flowId: sourceFlow.id,
				title: sourceFlow.title,
				flowFile: recordingMeta.flowFile,
			})
		}
		await mkdir(flowsRoot, { recursive: true })
		appLog('info', INVOKE_CHANNELS.pi.generateFlow, appLogFields({
			task: opts.taskCode,
			recordings: opts.recordingIds.join('|'),
			sourceTitles: sources.map((item) => item.title).join('|'),
			instruction: opts.instruction !== undefined ? String(opts.instruction).slice(0, 160) : '(none)',
			conversationTurns: Array.isArray(opts.conversation) ? opts.conversation.length : 0,
		}))
		const result = await generateRefinedFlow({
			flowFiles,
			sources,
			instruction: typeof opts.instruction === 'string' ? opts.instruction : undefined,
			conversation: Array.isArray(opts.conversation)
				? opts.conversation.filter(
						(turn): turn is { role: string; text: string } =>
							!!turn && typeof turn === 'object' && typeof (turn as { text?: unknown }).text === 'string',
					)
				: undefined,
			templates: getPromptTemplates().generation,
			runPrompt: (prompt, timeoutMs) => runPiPrompt({ prompt, cwd: flowsRoot, timeoutMs, skills: getGenerationSkills() }),
		})
		appLog(result.ok ? 'info' : 'error', INVOKE_CHANNELS.pi.generateFlow, appLogFields({
			ok: result.ok,
			title: result.ok ? result.title : undefined,
			steps: result.ok ? result.flow.steps.length : undefined,
			structure: result.ok ? describeFlowStructure(result.flow.steps) : undefined,
			error: result.ok ? undefined : (result.error ?? '').slice(0, 200),
		}))
		if (!result.ok) {
			// 完整错误文本随消息返回；detail（阶段+原因）供渲染层折叠展示。
			const error = new Error(result.error) as Error & { detail?: { stage: string; reason: string } }
			error.detail = result.detail
			throw error
		}
		return {
			flow: result.flow,
			title: result.title,
			summary: result.summary,
			rationale: result.rationale,
			risks: result.risks,
			executionDecisions: result.executionDecisions,
		}
	}

	/** AI 接管后的一键流程修复（带失败与接管证据重跑细化，返回步骤提案不落盘）。 */
	async function repairFlow(opts: RepairFlowOptions) {
		if (
			!opts ||
			typeof opts.taskCode !== 'string' ||
			typeof opts.recordingId !== 'string' ||
			(opts.takeover !== undefined &&
				(typeof opts.takeover !== 'object' || Array.isArray(opts.takeover)))
		) {
			throw new Error('Pi repairFlow request is invalid')
		}
		const takeover = opts.takeover ?? {}
		const taskStore = deps.getTaskStore()
		const flowsRoot = deps.getFlowsRoot()
		await taskStore.list()
		const task = taskStore.get(opts.taskCode)
		const recordingMeta = task?.recordings.find((item) => item.id === opts.recordingId)
		if (!recordingMeta) throw new Error(`Recording not found: ${opts.recordingId}`)
		const failures = (takeover.failedSteps ?? [])
			.map(
				(step) =>
					`- step ${step.stepId}${step.label ? ` (${step.label})` : ''}: ${
						step.error || 'failed'
					}`,
			)
			.join('\n')
		const aiDone = (takeover.aiSteps ?? []).map((label) => `- ${label}`).join('\n')
		// 结构化元素证据 + 受控重锚定（Phase 4）：证据目录由渲染端从接管 artifact 传入，
		// 主进程校验路径在 artifacts 根内后读取 ai-takeover.json 并与源流程元素匹配。
		let evidenceSection = ''
		let reanchor: ReanchorEntry[] | undefined
		if (typeof takeover.artifactDir === 'string' && takeover.artifactDir.trim()) {
			const evidence = await repairEvidence.buildRepairEvidence(recordingMeta.flowFile, takeover.artifactDir).catch(
				(error) => {
					console.warn(`[pi:repairFlow] 接管证据读取失败（忽略，继续无证据修复）: ${(error as Error).message}`)
					return null
				},
			)
			if (evidence) {
				if (evidence.reanchor.length) reanchor = evidence.reanchor
				if (evidence.lines.length) {
					evidenceSection = [
						'Structured element evidence from the AI takeover (what the live pages actually showed when the agent succeeded; "=> library eN" marks the matching library element, which is also re-anchored automatically by prepending a new high-priority "ai" candidate - keep observed evidence unchanged):',
						...evidence.lines,
					].join('\n')
				}
			}
		}
		const instruction = [
			'Repair this workflow so the next replay succeeds without AI takeover.',
			'The previous replay failed at these steps:',
			failures || '- (failure details unavailable)',
			takeover.summary
				? `An AI agent then completed the remaining steps in a live browser. Takeover summary: ${takeover.summary}`
				: '',
			aiDone
				? `Steps the AI agent completed (evidence of what actually works on the page):\n${aiDone}`
				: '',
			evidenceSection,
			'Apply the smallest set of changes that makes replay reliable: adjust verification targets following the invariants, add settle and optional transient waits (transient SSO pages get "isOptional": true with a bounded 3000-8000ms timeout so fast replays skip them; required asserts arbitrate) around the slow transitions involved in the failures, reorder or remove steps only when the evidence supports it. Never invent selectors or URLs; keep the recorded element references, variable templates, isOptional flags, and the gate-condition + tolerant sign-in structure. Keep every step that already works unchanged.',
		]
			.filter(Boolean)
			.join('\n\n')
		appLog('info', INVOKE_CHANNELS.pi.repairFlow, appLogFields({
			recording: opts.recordingId,
			instructionChars: instruction.length,
			reanchorEntries: reanchor?.length ?? 0,
		}))
		const result = await generateRefinedFlow({
			flowFiles: [recordingMeta.flowFile],
			instruction,
			templates: getPromptTemplates().generation,
			...(reanchor ? { reanchor } : {}),
			runPrompt: (prompt, timeoutMs) => runPiPrompt({ prompt, cwd: flowsRoot, timeoutMs, skills: getGenerationSkills() }),
		})
		appLog(result.ok ? 'info' : 'error', INVOKE_CHANNELS.pi.repairFlow, appLogFields({
			ok: result.ok,
			title: result.ok ? result.title : undefined,
			steps: result.ok ? result.flow.steps.length : undefined,
			structure: result.ok ? describeFlowStructure(result.flow.steps) : undefined,
			error: result.ok ? undefined : (result.error ?? '').slice(0, 200),
		}))
		if (!result.ok) {
			const error = new Error(result.error) as Error & { detail?: { stage: string; reason: string } }
			error.detail = result.detail
			throw error
		}
		return {
			// 完整已校验 Flow 一并返回：渲染层可不经拼装直接另存为新录制。
			flow: result.flow,
			steps: result.flow.steps,
			title: result.title,
			summary: result.summary,
			rationale: result.rationale,
			risks: result.risks,
			executionDecisions: result.executionDecisions,
		}
	}

	return { generateFlow, repairFlow }
}
