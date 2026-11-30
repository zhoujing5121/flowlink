/**
 * 接管修复的证据匹配与候选重锚定（Phase 4）：读取接管 artifact 的
 * ai-takeover.json 证据，与源流程元素库（Refine 投影）匹配，产出注入修复
 * instruction 的证据行与前插候选（source:'ai'）。
 * 路径白名单依赖 artifacts 根，经 createRepairEvidence 注入。
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { flattenSteps, type FlatStep } from '../../engine/executor/src/index.js'
import { loadFlow } from '../../engine/schema/src/index.js'
import { elementKey, projectFlows, type ReanchorEntry } from './ai-refine.js'
import type { Candidate, ElementRef } from '../../engine/schema/src/index.js'
import type { TakeoverEvidenceNode, TakeoverEvidencePage } from './ai-takeover.js'

export interface RepairEvidence {
	/** 注入修复 instruction 的证据行。 */
	lines: string[]
	/** 元素身份键 → 前插候选（source:'ai'）。 */
	reanchor: ReanchorEntry[]
}

export interface RepairEvidenceDeps {
	getArtifactsRoot(): string
}

/** 创建修复证据读取器（artifacts 根注入，路径白名单据此校验）。 */
export function createRepairEvidence(deps: RepairEvidenceDeps): {
	buildRepairEvidence(flowFile: string, artifactDir: string): Promise<RepairEvidence | null>
} {
/** 证据名称归一：空白折叠 + 小写（匹配比较的两侧都用它）。 */
function normalizeEvidenceName(value: string | undefined): string {
	return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 证据节点的人类可读摘要（注入 instruction 的行格式）。 */
function describeEvidenceNode(node: TakeoverEvidenceNode): string {
	const bits = [node.tag]
	if (node.role) bits.push(`role="${node.role}"`)
	if (node.name) bits.push(`name="${node.name}"`)
	if (node.testid) bits.push(`testid="${node.testid}"`)
	if (node.id) bits.push(`id="${node.id}"`)
	if (node.text && node.text !== node.name) bits.push(`text="${node.text.slice(0, 40)}"`)
	return `<${bits.join(' ')}>`
}

/** 证据节点 → 候选（只做语义形态：testid / role+name / text；不让模型发明选择器）。 */
function reanchorCandidates(node: TakeoverEvidenceNode): Candidate[] {
	const out: Candidate[] = []
	if (node.testid) out.push({ kind: 'testid', value: node.testid, score: 0, source: 'ai' })
	if (node.role && node.name) {
		out.push({ kind: 'role', value: { role: node.role, name: node.name }, score: 0, source: 'ai' })
	} else if (node.text) {
		out.push({ kind: 'text', value: node.text.slice(0, 60), score: 0, source: 'ai' })
	}
	return out
}

/**
 * 元素证据匹配（主进程做的简单归一化比对）：
 * 想要的 role/name/tag 与证据节点比对打分，top1 超阈值才算命中；
 * 证据节点上与录制 testid 候选完全一致的直接强命中。
 */
function matchEvidenceNode(
	ref: ElementRef,
	pages: TakeoverEvidencePage[],
): { node: TakeoverEvidenceNode; url: string } | null {
	const wantRole = String(ref.fingerprint?.role ?? '').toLowerCase()
	const wantName = normalizeEvidenceName(
		ref.fingerprint?.accessibleName || ref.observed?.text || ref.description || '',
	)
	const wantTag = String(ref.observed?.tag ?? ref.fingerprint?.tag ?? '').toLowerCase()
	const recordedTestids = (ref.candidates ?? [])
		.filter((candidate) => candidate.kind === 'testid' && typeof candidate.value === 'string')
		.map((candidate) => candidate.value as string)
	let best: { node: TakeoverEvidenceNode; url: string; score: number } | null = null
	for (const page of pages) {
		for (const node of page.nodes) {
			let score = 0
			const nodeName = normalizeEvidenceName(node.name || node.text || '')
			if (wantName && nodeName) {
				if (nodeName === wantName) score += 2
				else if (nodeName.includes(wantName) || wantName.includes(nodeName)) score += 1
			}
			if (wantRole && node.role && node.role.toLowerCase() === wantRole) score += 1
			if (wantTag && node.tag === wantTag) score += 0.5
			if (node.testid && recordedTestids.includes(node.testid)) score += 3
			if (!best || score > best.score) best = { node, url: page.url, score }
		}
	}
	// 阈值 2.5：testid 一致（3）、name 精确 + role（3）、name 精确 + tag（2.5）、
	// name 包含 + role（2）不行——宁可漏报交给模型，也不误锚定。
	return best && best.score >= 2.5 ? { node: best.node, url: best.url } : null
}

interface RepairEvidence {
	/** 注入修复 instruction 的证据行。 */
	lines: string[]
	/** 元素身份键 → 前插候选（source:'ai'）。 */
	reanchor: ReanchorEntry[]
}

/**
 * 读取接管 artifact 的证据，与源流程元素库匹配：
 * 命中 → 证据行（“=> library eN”）+ 重锚定候选；未命中 → 作为新元素证据行。
 */
async function buildRepairEvidence(flowFile: string, artifactDir: string): Promise<RepairEvidence | null> {
	const dir = resolve(artifactDir)
	const rel = relative(resolve(deps.getArtifactsRoot()), dir)
	if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error('接管证据目录不在 artifacts 根内，拒绝读取')
	}
	const raw = JSON.parse(await readFile(join(dir, 'ai-takeover.json'), 'utf8')) as {
		steps?: Array<{
			ok?: boolean
			stepIndex?: number
			skipped?: boolean
			freeRun?: boolean
			evidencePages?: TakeoverEvidencePage[]
		}>
	}
	const flow = await loadFlow(flowFile)
	const flat = flattenSteps(flow.steps)
	const projection = projectFlows([flow])
	const libByKey = new Map(projection.library.map((entry) => [elementKey(entry.ref), entry]))
	const lines: string[] = []
	const reanchorByKey = new Map<string, Candidate[]>()
	// free-run 标记记录自身没有证据页；用汇总记录（stepIndex=-1）的最终现场兜底。
	const freeRunEvidence = (raw.steps ?? []).find(
		(record) =>
			record?.freeRun === true &&
			record.stepIndex === -1 &&
			Array.isArray(record.evidencePages) &&
			record.evidencePages.length > 0,
	)?.evidencePages
	for (const record of raw.steps ?? []) {
		if (!record?.ok || record.skipped) continue
		if (!Number.isInteger(record.stepIndex) || (record.stepIndex as number) < 0) continue
		const evidencePages =
			Array.isArray(record.evidencePages) && record.evidencePages.length
				? record.evidencePages
				: record.freeRun === true && Array.isArray(freeRunEvidence)
					? freeRunEvidence
					: null
		if (!evidencePages) continue
		const flatStep = flat[record.stepIndex as number]
		const stepRefs: ElementRef[] = []
		const step = flatStep?.step as
			| { target?: ElementRef; from?: ElementRef; to?: { target?: ElementRef }; expect?: { target?: ElementRef } }
			| undefined
		if (step?.target) stepRefs.push(step.target)
		if (step?.from) stepRefs.push(step.from)
		if (step?.to?.target) stepRefs.push(step.to.target)
		if (step?.expect?.target) stepRefs.push(step.expect.target)
		const stepLabel = flatStep?.step.label ? ` (${flatStep.step.label})` : ''
		const stepName = `step ${flatStep?.stepId ?? record.stepIndex}${stepLabel}`
		const hits = stepRefs
			.map((ref) => ({ ref, hit: matchEvidenceNode(ref, evidencePages) }))
			.filter((entry): entry is { ref: ElementRef; hit: { node: TakeoverEvidenceNode; url: string } } => !!entry.hit)
		if (!hits.length) {
			const page = evidencePages[0]!
			const sample = page.nodes
				.slice(0, 3)
				.map((node) => describeEvidenceNode(node))
				.join(' ')
			lines.push(`- ${stepName}: no library element matched; page ${page.url} showed (sample) ${sample}`)
			continue
		}
		for (const { ref, hit } of hits) {
			const libEntry = libByKey.get(elementKey(ref))
			lines.push(
				`- ${stepName}: page ${hit.url} — ${describeEvidenceNode(hit.node)}${libEntry ? ` => library ${libEntry.id}` : ''}`,
			)
			if (libEntry) {
				const candidates = reanchorCandidates(hit.node)
				if (candidates.length) {
					const key = elementKey(ref)
					const existing = reanchorByKey.get(key) ?? []
					for (const candidate of candidates) {
						if (!existing.some((item) => JSON.stringify(item) === JSON.stringify(candidate))) {
							existing.push(candidate)
						}
					}
					reanchorByKey.set(key, existing)
				}
			}
		}
	}
	return {
		lines: lines.slice(0, 60),
		reanchor: [...reanchorByKey.entries()].map(([key, candidates]) => ({ key, candidates })),
	}
}

return { buildRepairEvidence }
}
