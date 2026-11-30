/**
 * 流程全景（process landscape）只读加载：应用资源目录的 full.json 原样下发。
 * 函数体从 main.ts 原样搬迁（3.7）。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'

/** 读取 process_landscape/full.json（结构由资源文件决定，这里不做形状假设）。 */
export async function loadProcessLandscape(): Promise<unknown> {
	return JSON.parse(
		await readFile(join(app.getAppPath(), 'process_landscape', 'full.json'), 'utf8'),
	)
}
