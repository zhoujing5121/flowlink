/**
 * 打包脚本：产出 Windows 可分发包。
 *
 * 职责边界：
 *   - 依赖 `npm run build` 先行（package.json 的 package 脚本已串联），这里只做
 *     「electron-packager 程序化调用 → 目录定名 → 完整性校验 → ZIP 归档」；
 *   - node_modules 不走 packager 的 prune（npm prune 在本仓库的 overrides/嵌套
 *     lock 结构下不可靠），改为按「生产闭包顶层白名单」机械过滤：白名单在打包时
 *     由 `npm ls --omit=dev` 只读计算，保证与 lockfile 同步；构建期已打进 dist/
 *     bundle 的三个渲染层依赖（x6/dagre/rrweb）从白名单剔除；
 *   - asar 关闭：应用在运行期按相对路径读盘（capture.js、rrweb-inject.js、config/、
 *     process_landscape/），主进程 ESM 的 external 说明符也按真实目录解析
 *     （`../node_modules/@browser_use/pi/...`），散目录布局避免 asar 的解析边界。
 *
 * 不负责：构建本身（build.mjs）、开发态启动（scripts/start.mjs）、产物签名。
 *
 * 关于 ffmpeg.dll：它是 Electron 运行时自带的媒体解码库（Chromium 依赖），与本项目
 * 无关、也无法移除；打包只校验它在位作为运行时完整性检查，不因其产生任何特殊产物。
 */
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { packager } from '@electron/packager'

const here = fileURLToPath(new URL('.', import.meta.url))
const outDir = join(here, 'release')
const zipPath = join(outDir, 'FlowLink-Windows-x64.zip')

/**
 * 打包进应用包的顶层条目白名单（应用目录 resources/app/ 的第一层）。
 * 白名单之外的顶层内容（docs、tests、openspec、scratch 目录、根 Markdown 等）
 * 一律不进入分发包；新增运行期需要随包分发的顶层目录时在此登记。
 */
const RUNTIME_TOP_LEVEL = new Set([
	'package.json',
	'dist',
	'renderer',
	'config',
	'process_landscape',
	'resources',
	'engine',
	'node_modules',
])

/**
 * 构建期已整体打进 dist/ bundle 的渲染层依赖：dist/renderer-vendor.js、
 * dist/rrweb-inject.js 与 dist/rrweb-replay.css 覆盖它们的全部运行期用途，
 * node_modules 里无需再带一份。若未来出现运行期 require 它们的代码，需回到这里豁免。
 */
const BUNDLED_ONLY = new Set([
	'@antv/x6',
	'@dagrejs/dagre',
	'@dagrejs/graphlib',
	'rrweb',
	'@rrweb/types',
	'@rrweb/utils',
])

/**
 * 主进程 external 直接引用的生产依赖，必须出现在白名单中；缺失说明依赖树被
 * 改动过而白名单计算失效，打包立即失败而不是产出跑不起来的包。
 */
const REQUIRED_PACKAGES = [
	'zod',
	'undici',
	'playwright-core',
	'@browser_use/pi',
	'@earendil-works/pi-coding-agent',
]

/**
 * 计算随包分发的 node_modules 顶层包名集合（生产闭包提升到顶层的部分）。
 *
 * 用 `npm ls --omit=dev --all --parseable` 只读枚举生产依赖树，取「仓库
 * node_modules 根下第一跳」的包名（scope 算一个包）；再剔除 BUNDLED_ONLY。
 * 嵌套在保留包内部的 node_modules 整体随包保留，因此无需逐包展开传递闭包。
 *
 * 注意：npm ls 不会改动 lockfile 或 node_modules（只读校验），在本仓库的
 * overrides/嵌套依赖结构下是安全的；若它报树结构错误则直接中止，避免用
 * 不完整的闭包打包。
 *
 * @returns {Promise<Set<string>>} 顶层包名集合（scope 为 "@scope/pkg" 形式）
 */
async function computeRuntimePackages() {
	const result = spawnSync('npm ls --omit=dev --all --parseable', {
		cwd: here,
		shell: true,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
	})
	if (result.status !== 0) {
		throw new Error(
			`npm ls --omit=dev failed (${result.status}); dependency closure is unknown, refusing to package.\n`
			+ (result.stderr || result.stdout || ''),
		)
	}
	const runtimePackages = new Set()
	for (const line of result.stdout.split(/\r?\n/)) {
		const normalized = line.replace(/\\/g, '/')
		const marker = '/node_modules/'
		const start = normalized.indexOf(marker)
		if (start === -1) continue
		let rest = normalized.slice(start + marker.length)
		if (rest === '') continue
		// 只取第一跳；嵌套依赖（含第二个 node_modules 段）随其顶层宿主包整体保留。
		if (rest.startsWith('@')) {
			const segments = rest.split('/')
			if (segments.length < 2) continue
			rest = segments[0] + '/' + segments[1]
		} else if (rest.includes('/')) {
			continue
		}
		runtimePackages.add(rest)
	}
	for (const bundled of BUNDLED_ONLY) {
		runtimePackages.delete(bundled)
	}
	for (const required of REQUIRED_PACKAGES) {
		if (!runtimePackages.has(required)) {
			throw new Error(`Production closure is missing required runtime package: ${required}`)
		}
	}
	return runtimePackages
}

/**
 * 判断一个 node_modules 内路径是否随包分发。
 *
 * @param {string} name 相对应用目录的路径：前导 "/"、正斜杠（packager 约定），
 *   如 "/node_modules/zod/package.json" 或 "/node_modules/@scope/pkg/..."
 * @param {Set<string>} runtimePackages 生产闭包顶层白名单
 * @returns {boolean} true = 保留
 */
function keepNodeModulesPath(name, runtimePackages) {
	const after = name.slice('/node_modules/'.length)
	if (after === '') return true // "/node_modules" 目录本身
	// scope 中间目录（"/node_modules/@scope"）放行，让子内容继续接受判定
	if (after.startsWith('@') && !after.slice(1).includes('/')) return true
	const segments = after.split('/')
	const packageName = segments[0].startsWith('@')
		? segments[0] + '/' + segments[1]
		: segments[0]
	return runtimePackages.has(packageName)
}

/**
 * 打包文件过滤器：返回 true 表示该路径不进入应用包。
 *
 * 规则：
 *   - 补齐 packager 在函数形态下不再叠加的默认忽略（lockfile、.git、.bin、
 *     node_gyp_bins、.o/.obj——见 copy-filter.js DEFAULT_IGNORES）；
 *   - 顶层按 RUNTIME_TOP_LEVEL 白名单；
 *   - engine/ 只保留运行期按磁盘相对路径读取的 capture.js
 *     （dist/main.js 的 import.meta.url 解析 `../engine/recorder/capture/capture.js`，
 *     其余 engine 源码已在构建期打进 dist bundle）；
 *   - node_modules 按生产闭包白名单。
 *
 * @param {string} name 相对应用目录的路径：前导 "/"、正斜杠
 * @param {Set<string>} runtimePackages 生产闭包顶层白名单
 * @returns {boolean} true = 忽略
 */
function shouldIgnore(name, runtimePackages) {
	// fs.cp 先对拷贝根本身调用过滤器（此时 name 为空串）；根被判忽略会跳过
	// 整棵树，产出空应用目录——这里必须放行。
	if (name === '') return false
	if (
		name === '/package-lock.json'
		|| name === '/.git' || name.startsWith('/.git/')
		|| name === '/node_modules/.bin' || name.startsWith('/node_modules/.bin/')
		|| name.includes('/node_gyp_bins')
		|| /\.(o|obj)$/.test(name)
	) {
		return true
	}
	const top = name.slice(1).split('/', 1)[0]
	if (top === 'node_modules') return !keepNodeModulesPath(name, runtimePackages)
	if (top === 'engine') {
		return !['/engine', '/engine/recorder', '/engine/recorder/capture', '/engine/recorder/capture/capture.js'].includes(name)
	}
	return !RUNTIME_TOP_LEVEL.has(top)
}

/**
 * 断言文件存在，缺失即中止：分发包缺任何一个运行期文件都应视为打包失败，
 * 而不是产出后在使用现场才发现。
 *
 * @param {string} path 待校验的绝对路径
 */
function assertExists(path) {
	if (!existsSync(path)) {
		throw new Error(`Packaged file is missing: ${path}`)
	}
}

/* ---------- 主流程 ---------- */

const mainEntry = join(here, 'dist', 'main.js')
const preloadEntry = join(here, 'dist', 'preload.cjs')
if (!existsSync(mainEntry) || !existsSync(preloadEntry)) {
	throw new Error('Build output missing; run `npm run build` before packaging (package script already chains it).')
}
const iconSource = join(here, 'resources', 'icon.ico')
if (!existsSync(iconSource)) {
	throw new Error(`App icon is missing: ${iconSource}`)
}

const runtimePackages = await computeRuntimePackages()

// electron-packager 固定输出 <name>-<platform>-<arch>；定名分发目录 FlowLink
// 前先清掉上一轮的同名产物，保证 rename 一定成功。
const rawAppDir = join(outDir, 'FlowLink-win32-x64')
const appDir = join(outDir, 'FlowLink')
rmSync(appDir, { recursive: true, force: true })
rmSync(zipPath, { force: true })

const packagedDirs = await packager({
	dir: here,
	out: outDir,
	name: 'FlowLink',
	platform: 'win32',
	arch: 'x64',
	icon: iconSource,
	overwrite: true,
	// asar 关闭与 prune 关闭的理由见文件头：应用按真实磁盘相对路径读运行期文件；
	// node_modules 由本脚本按生产闭包白名单过滤，不走 npm prune。
	asar: false,
	prune: false,
	ignore: (path) => shouldIgnore(path, runtimePackages),
})

const packagedDir = packagedDirs[0]
if (!packagedDir || packagedDir !== rawAppDir) {
	throw new Error(`Unexpected packager output directory: ${packagedDir}`)
}
renameSync(rawAppDir, appDir)

/* 完整性校验：可执行体、Electron 运行时、应用入口与运行期按磁盘读取的资源。 */
assertExists(join(appDir, 'FlowLink.exe'))
// Electron 运行时自带的媒体解码库（Chromium 组件，见文件头说明）。
assertExists(join(appDir, 'ffmpeg.dll'))
const appRoot = join(appDir, 'resources', 'app')
assertExists(join(appRoot, 'dist', 'main.js'))
assertExists(join(appRoot, 'dist', 'preload.cjs'))
// 录制采集脚本：dist/main.js 按相对路径读取，必须随包在位。
assertExists(join(appRoot, 'engine', 'recorder', 'capture', 'capture.js'))
// BrowserWindow 图标按 app.getAppPath()/resources/icon.ico 读取。
assertExists(join(appRoot, 'resources', 'icon.ico'))
// Pi 运行期配置（prompts.json + AGENTS.md 领域知识 + skills/）与 Process Landscape 数据。
assertExists(join(appRoot, 'config', 'prompts.json'))
assertExists(join(appRoot, 'config', 'AGENTS.md'))
assertExists(join(appRoot, 'process_landscape', 'full.json'))
// 主进程 external 依赖按真实目录解析，抽查最深的一条嵌套链。
assertExists(join(appRoot, 'node_modules', '@browser_use', 'pi', 'package.json'))
assertExists(join(appRoot, 'node_modules', 'playwright-core', 'package.json'))

/* 清理过滤器留下的空 scope 目录壳，避免分发包里出现空目录。 */
const prunedEmptyDirs = pruneEmptyDirs(join(appRoot, 'node_modules'))

/* ZIP 归档：内含单个 FlowLink/ 目录，解压即得绿色版应用目录。 */
// 显式用 System32 的 bsdtar：GNU tar（如 MSYS 环境）会把 `E:\...zip` 的盘符
// 解析成远程主机名（"Cannot connect to E"），按 PATH 找 tar 不可靠。
const tarPath = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const zipResult = spawnSync(tarPath, ['-a', '-c', '-f', zipPath, '-C', outDir, 'FlowLink'], {
	cwd: here,
	encoding: 'utf8',
})
if (zipResult.status !== 0) {
	process.stderr.write(zipResult.stderr || zipResult.stdout || 'Failed to create the package archive.')
	process.exit(zipResult.status || 1)
}
assertExists(zipPath)

/**
 * 自底向上删除目录树里的空目录：scope 中间目录（如 @antv、@esbuild）在内容
 * 全被过滤器剔除后会残留空壳；父目录随子目录清空而可删，需迭代到底。
 *
 * @param {string} dir 目录绝对路径
 * @returns {number} 删除的空目录数量（含调用目标自身变空的情况）
 */
function pruneEmptyDirs(dir) {
	let removed = 0
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue
		removed += pruneEmptyDirs(join(dir, entry.name))
	}
	if (readdirSync(dir).length === 0) {
		rmSync(dir, { recursive: true, force: true })
		removed += 1
	}
	return removed
}

/**
 * 递归统计目录内文件总数（用于打包摘要；同步遍历，耗时秒级可接受）。
 *
 * @param {string} dir 目录绝对路径
 * @returns {number} 文件总数
 */
function countFiles(dir) {
	let total = 0
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			total += countFiles(join(dir, entry.name))
		} else if (entry.isFile()) {
			total += 1
		}
	}
	return total
}

/**
 * 递归统计目录字节数（同步遍历；应用目录几万个文件，耗时秒级，可接受）。
 *
 * @param {string} dir 目录绝对路径
 * @returns {number} 目录内全部文件的字节总数
 */
function dirSize(dir) {
	let total = 0
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const entryPath = join(dir, entry.name)
		if (entry.isDirectory()) {
			total += dirSize(entryPath)
		} else if (entry.isFile()) {
			total += statSync(entryPath).size
		}
	}
	return total
}

console.log('  app dir : release\\FlowLink\\FlowLink.exe')
console.log(`            ${countFiles(appDir)} files, ${(dirSize(appDir) / 1024 / 1024).toFixed(0)} MB, ${prunedEmptyDirs} empty dirs pruned`)
console.log(`  package : release\\FlowLink-Windows-x64.zip (${(statSync(zipPath).size / 1024 / 1024).toFixed(1)} MB)`)
