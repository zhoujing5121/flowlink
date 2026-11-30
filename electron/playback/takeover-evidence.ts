/**
 * AI 接管的现场辅助：页面枚举、网关本地求值、证据抓取。
 *
 * 全部为无状态纯编排（页面附着依赖由 createTakeoverEvidence 注入）；
 * 只在 agent 运行间隙调用（不与 agent 的 CDP 会话并发操作同一页面）。
 * 函数体从 main.ts 原样搬迁（3.5）。
 */
import type { Page } from 'playwright-core'

import { evaluateAssertion, type VerifyDeps } from '../../engine/executor/src/index.js'
import { resolve as resolveElement } from '../../engine/resolver/src/index.js'
import type { Assertion, ElementRef } from '../../engine/schema/src/index.js'
import type { GateEvaluation, TakeoverEvidence, TakeoverEvidenceNode, TakeoverEvidencePage } from '../ai/ai-takeover.js'
import type { BrowserTabs } from '../browser/browser-tabs.js'
import type { EngineBridge } from '../browser/engine-bridge.js'

export interface TakeoverEvidenceDeps {
	getTabs(): BrowserTabs
	getEngine(): EngineBridge | undefined
}

export interface TakeoverEvidenceApi {
	/** 接管现场可用的 Playwright 页面（活动标签页优先，去重、容忍个别附着失败）。 */
	attachedTakeoverPages(): Promise<Page[]>
	/** 网关 condition 本地求值（见实现注释）。 */
	evaluateTakeoverGate(assertion: Assertion, target: ElementRef | undefined): Promise<GateEvaluation | null>
	/** 接管证据抓取（见实现注释）。 */
	captureTakeoverEvidence(): Promise<TakeoverEvidence | null>
}

/** 创建接管现场辅助（页面附着依赖注入；全部为运行间隙调用的只读操作）。 */
export function createTakeoverEvidence(deps: TakeoverEvidenceDeps): TakeoverEvidenceApi {
	/** 接管现场可用的 Playwright 页面（活动标签页优先，去重、容忍个别附着失败）。 */
	async function attachedTakeoverPages(): Promise<Page[]> {
		const pages: Page[] = []
		const seen = new Set<Page>()
		/** 附着单个标签页（失败跳过、按 Page 去重）。 */
		const tryAdd = async (tabId: string): Promise<void> => {
			const view = deps.getTabs().getView(tabId)
			if (!view || view.webContents.isDestroyed()) return
			try {
				const page = await deps.getEngine()!.pageFor(tabId, view.webContents)
				if (!seen.has(page)) {
					seen.add(page)
					pages.push(page)
				}
			} catch {
				/* 单个标签页附着失败不影响其余页面 */
			}
		}
		await tryAdd(deps.getTabs().getActiveTabId())
		for (const tabId of [...deps.getTabs().getViews()].map(([id]) => id)) {
			if (tabId !== deps.getTabs().getActiveTabId()) await tryAdd(tabId)
		}
		return pages
	}

	/**
	 * 网关 condition 本地求值（执行器同款 evaluateAssertion + resolver 解析）。
	 * 逐页尝试：任一页面命中即视为 matches（登录网关语义 = 目标页元素在任一打开的
	 * 标签页上可见）；所有页面都无法给出确定答案时返回 null（接管保守线性继续）。
	 */
	async function evaluateTakeoverGate(
		assertion: Assertion,
		target: ElementRef | undefined,
	): Promise<GateEvaluation | null> {
		try {
			const pages = await attachedTakeoverPages()
			if (!pages.length) return null
			let definitive = false
			for (const page of pages) {
				const verifyDeps: VerifyDeps = {
					page,
					timeoutMs: 5_000,
					log: () => {},
					resolveTarget: (ref, opts) =>
						resolveElement(ref, {
							page,
							log: () => {},
							options: {
								requireVisible: opts?.requireVisible ?? false,
								allowAi: false,
								elementWaitMs: opts?.elementWaitMs ?? 1_500,
							},
						}),
					pollResolveMs: 1_000,
				}
				try {
					const outcome = await evaluateAssertion(verifyDeps, assertion, target)
					definitive = true
					if (outcome.matches) return outcome
				} catch {
					/* 该页面导航中/不可评估：换下一页 */
				}
			}
			return definitive
				? { matches: false, note: `${assertion.kind} did not match on any open page` }
				: null
		} catch {
			return null
		}
	}

	/** 证据采集用的页面脚本：交互元素摘要（不读任何输入值，secret 不可能进入证据）。 */
	const TAKEOVER_EVIDENCE_SCRIPT = `(() => {
		const nodes = []
		const selector = 'a[href], button, input, select, textarea, [role], [data-testid], [data-test-id], [aria-label]'
		for (const el of document.querySelectorAll(selector)) {
			if (nodes.length >= 40) break
			const tag = el.tagName.toLowerCase()
			let role = el.getAttribute('role')
			if (!role) {
				if (tag === 'a') role = 'link'
				else if (tag === 'button') role = 'button'
				else if (tag === 'select') role = 'combobox'
				else if (tag === 'textarea') role = 'textbox'
				else if (tag === 'input') {
					const type = (el.getAttribute('type') || 'text').toLowerCase()
					role = type === 'button' || type === 'submit' ? 'button' : type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : 'textbox'
				}
			}
			const name = String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || (el.labels && el.labels[0] ? el.labels[0].textContent : '') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
			const testid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || ''
			const text = String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
			const id = el.id || ''
			if (!role && !name && !testid && !text) continue
			nodes.push({ tag, ...(role ? { role } : {}), ...(name ? { name } : {}), ...(testid ? { testid } : {}), ...(text && text !== name ? { text } : {}), ...(id ? { id } : {}) })
		}
		return nodes
	})()`

	/**
	 * 接管证据抓取：当前打开页面的交互元素摘要（活动页优先，页数与节点数有上限）。
	 * 只在 agent 运行间隙调用（不与 agent 的 CDP 会话并发操作同一页面）。
	 */
	async function captureTakeoverEvidence(): Promise<TakeoverEvidence | null> {
		try {
			const pages = await attachedTakeoverPages()
			const out: TakeoverEvidencePage[] = []
			for (const page of pages.slice(0, 5)) {
				try {
					const url = page.url()
					if (!/^https?:/i.test(url)) continue
					const nodes = (await page.evaluate(TAKEOVER_EVIDENCE_SCRIPT)) as TakeoverEvidenceNode[]
					if (!Array.isArray(nodes) || !nodes.length) continue
					let title = ''
					try {
						title = await page.title()
					} catch {
						/* 标题拿不到不影响证据 */
					}
					out.push({ url, title, nodes })
				} catch {
					/* 页面导航中：跳过 */
				}
			}
			return out.length ? { pages: out } : null
		} catch {
			return null
		}
	}

	return { attachedTakeoverPages, evaluateTakeoverGate, captureTakeoverEvidence }
}
