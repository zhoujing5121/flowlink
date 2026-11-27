/**
 * 启动环境装配：必须在任何其他模块副作用之前执行的进程级开关与日志环境。
 *
 * 模块加载即生效（main.ts 的第一条 import），早于 whenReady 与任何 worker 创建：
 * - CDP 随机端口：Playwright connectOverCDP 附着内嵌浏览器的前提；
 * - FLOWLINK_LOG_DIR/FILE：应用公共日志目录与本次启动的日志文件（worker 线程
 *   经环境变量继承，与主进程写同一个文件）；
 * - DO_NOT_TRACK：不出网遥测的通用约定开关。
 */
import { app } from 'electron'
import { join } from 'node:path'

import { appLog, appLogFields, startupLogFileName } from '../infra/app-logger.js'

/* 应用公共日志：与录制数据同主目录（userData/flowlink/logs/flowlink-<启动时间戳>.log），
 * 每次启动生成新文件，旧文件保留。在模块加载即设置（早于 whenReady 与任何 worker 创建），
 * 启动 perf 计时也能落盘；完整路径经 FLOWLINK_LOG_FILE 传递，worker 线程创建时
 * 继承该环境变量，与主进程写同一个文件。 */
process.env.FLOWLINK_LOG_DIR = join(app.getPath('userData'), 'flowlink', 'logs')
process.env.FLOWLINK_LOG_FILE = join(process.env.FLOWLINK_LOG_DIR, startupLogFileName())
appLog('info', 'app', appLogFields({ logFile: process.env.FLOWLINK_LOG_FILE, configDir: join(app.getAppPath(), 'config') }))

/* Electron CDP：Playwright connectOverCDP 的前提 */
app.commandLine.appendSwitch('remote-debugging-port', '0')

process.env.DO_NOT_TRACK ||= '1'
