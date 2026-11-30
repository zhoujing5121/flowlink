/**
 * rrweb 录制读取（recording:loadRrweb 逻辑）：manifest + 各标签页事件流的
 * 只读加载，供 Record 页签回放。目录白名单校验（必须位于 artifacts 管辖的
 * recording-<id>/record/rrweb 内）在本模块完成。函数体从 main.ts 原样搬迁（3.7）。
 */
import { readFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

export interface RrwebReaderDeps {
	getArtifactsRoot(): string
}

export interface RrwebLoadResult {
	startedAt: number
	activations: Array<{ ts: number; tabId: string }>
	tabs: Array<{ tabId: string; label: string; events: unknown[] }>
}

/** 创建 rrweb 读取器（artifacts 根注入；目录白名单校验在本模块）。 */
export function createRrwebReader(deps: RrwebReaderDeps): {
	loadRrweb(dir: string): Promise<RrwebLoadResult>
} {
	/**
	 * 加载一段 rrweb 录制：manifest 解析 + 各标签页 jsonl 事件流逐行容错解析
	 * （崩溃截断的尾行跳过）+ 激活标记过滤。目录越界直接拒绝。
	 */
	async function loadRrweb(dir: string): Promise<RrwebLoadResult> {
		const root = resolve(deps.getArtifactsRoot())
		const target = resolve(String(dir || ''))
		const rel = relative(root, target)
		const parts = typeof rel === 'string' && rel && !rel.startsWith('..') ? rel.split(sep) : []
		if (parts.length !== 3 || !parts[0].startsWith('recording-') || parts[1] !== 'record' || parts[2] !== 'rrweb') {
			throw new Error('Refusing to load an rrweb capture outside its managed directory')
		}
		const manifest = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8')) as {
			startedAt?: number
			tabs?: Array<{ tabId?: string; label?: string; file?: string }>
			activations?: unknown
		}
		const loadedTabs: Array<{ tabId: string; label: string; events: unknown[] }> = []
		for (const tab of manifest.tabs ?? []) {
			if (typeof tab.file !== 'string' || !/^[\w.-]+\.jsonl$/i.test(tab.file)) continue
			let raw = ''
			try {
				raw = await readFile(join(target, tab.file), 'utf8')
			} catch {
				continue
			}
			const events: unknown[] = []
			for (const line of raw.split('\n')) {
				const trimmed = line.trim()
				if (!trimmed) continue
				try {
					const parsed = JSON.parse(trimmed) as { event?: unknown }
					if (parsed && typeof parsed === 'object' && 'event' in parsed) events.push(parsed.event)
				} catch {
					/* 尾部残行（崩溃截断）跳过 */
				}
			}
			loadedTabs.push({
				tabId: String(tab.tabId ?? ''),
				label: String(tab.label ?? tab.tabId ?? 'Tab'),
				events,
			})
		}
		const activations = Array.isArray(manifest.activations)
			? manifest.activations.filter(
					(item): item is { ts: number; tabId: string } =>
						!!item &&
						typeof item === 'object' &&
						typeof (item as { ts?: unknown }).ts === 'number' &&
						typeof (item as { tabId?: unknown }).tabId === 'string',
				)
			: []
		return {
			startedAt: typeof manifest.startedAt === 'number' ? manifest.startedAt : 0,
			activations,
			tabs: loadedTabs,
		}
	}

	return { loadRrweb }
}
