# FlowLink

FlowLink 是一个面向 Windows 的桌面自动化工具，用于录制浏览器操作流程、将其保存为结构化的动作轨迹，并通过 Playwright 回放。项目基于 Electron，录放能力由本地引擎提供，并通过 Chrome DevTools Protocol（CDP）附着到嵌入式 WebContentsView。

## 功能

- 在 Electron 应用中录制浏览器操作
- 创建任务档案，并为每个任务保存多条录制
- 回放包含步骤、断言、变量和等待的流程
- 录制标签页打开/切换和手动导航，并将录制的文本输入参数化到 Reference
- 将 HTML5 拖拽录制为可回放的 drag 步骤；SSO/登录跳转自动识别并录制为可选步骤，回放时若跳转已自行发生则自动跳过
- 在 Process 中编辑分组、手动等待和基于断言的条件分支（每次回放每组最多访问三次）
- 通过原生 Electron 视图打开回放标签页，并在每次进入 Test 时提供全新的单标签浏览器
- 采集元素证据、截图、对话框、下载、标签页及 iframe 上下文
- 通过候选定位器、指纹和多级解析定位元素；录放两端统一「可见元素中唯一」语义，隐藏模板副本不再把语义命中拖成歧义失败，仅剩结构选择器的步骤在录制当场标记待复核
- 重新录制流程并查看执行产物
- 重录或插入流程节点前回放所需前缀步骤，并从回放后的浏览器状态继续录制
- 将任务和录制持久化到 Electron 用户数据目录
- 打包成 Windows x64 ZIP

## 环境要求

- Windows x64
- Node.js 20 或更高版本
- npm
- Electron 与 Playwright 依赖已通过 `package-lock.json` 安装

## 安装与运行

```powershell
npm install
npm run start
```

开发模式会打开 Electron DevTools：

```powershell
npm run dev
```

以上命令都会运行 `scripts/start.mjs`——纯 Node 启动器（先构建再启动 Electron），在任意 shell（包括 agent 与非 PowerShell 终端）中都能正常工作，支持 `--dev`、`--pi-system-proxy`、`--pi-proxy=<url>` 参数（兼容旧拼写 `-Dev`/`-PiSystemProxy`/`-PiProxy`）。Windows 下启动器会尽力把当前控制台的代码页切换为 UTF-8（仅影响当前控制台会话），中文诊断日志在终端和重定向输出中都不会乱码。

构建会生成：

- `dist/main.js` 和 `dist/main.js.map`
- `dist/pi-agent-worker.js` 及其 map
- `dist/preload.cjs` 和 `dist/preload.cjs.map`
- `dist/renderer-vendor.js` / `dist/renderer-vendor.css`（渲染层 vendor 包）
- `dist/rrweb-inject.js` 与 `dist/rrweb-replay.css`（录屏采集/回放）

录制器从 `engine/recorder/capture/capture.js` 加载采集脚本。

```powershell
npm run build
```

## 打包 Windows 应用

```powershell
npm run package
```

打包脚本会打包出：

- `release\FlowLink\` — 应用目录；`FlowLink.exe` 免安装直接运行。应用数据（任务、Flow、产物、日志）写在 `%APPDATA%\flowlink\`，不在应用目录里。
- `release\FlowLink-Windows-x64.zip` — 分发包；解压即得同样的 `FlowLink\` 目录。

打包脚本会校验可执行体、Electron 运行时文件（含其自带的 `ffmpeg.dll` 媒体库）与运行期按磁盘读取的资源在位；缺失时停止打包。

## 快速使用

1. 创建或选择任务。
2. 输入 HTTP 或 HTTPS 起始网址。
3. 开始录制。
4. 在嵌入式浏览器中执行操作。
5. 停止录制，保存 flow 和 artifacts。如果没有捕获到步骤，停止时会要求确认，并直接退出而不生成录制。
6. 运行录制，在嵌入式浏览器中回放。原生标签页创建及其首次导航会合并为一个 `openTab` 动作回放。
7. 查看截图、步骤结果、下载内容和执行日志。

在 Process 中，流程以流程图呈现：分组卡片（仍是编辑单元——点选、组菜单、步骤右键 Modify/Break）自动布局并绘制真实连线（实线顺延、带「是/否」标签的条件分支、虚线回跳）；AI 融合多个录制时按来源分成独立链并按来源着色；回放状态会叠加在同一张图上（步骤状态点、组卡描边、走过的边高亮、未走的分支淡化）。可以在已保存的流程中添加分组和手动步骤。条件必须是分组的最后一步，并跳转到已有分组；用户操作等待会暂停回放，直到用户选择 Continue。录制的文本输入和单选下拉框会作为变量显示在 Reference 中（回放前可修改取值），密码值会作为 secret 处理。

录制包含登录段时，其 `REFINED…` 孪生流程会把它重构为「网关分组 + 容忍式登录分组」：网关条件检查目标页标志元素，已登录的回放直接跳到业务步骤；登录分组里的凭据步骤带可选标记，不适用时自动跳过（例如 SSO 记住会话、只需点选账号的场景）。登录未走通时仍会在收尾断言处失败，不会静默继续。

删除录制时会一并删除对应的 Flow 和录制产物；删除任务时会删除其全部录制及文件；新建任务尚未保存就关闭时，会丢弃该草稿中生成的录制。

## 目录结构

```text
electron/               Electron 主进程（装配、IPC、各域协调器）与 Preload
renderer/               桌面界面：命名空间 IIFE 模块，由 renderer/index.html 声明加载顺序，
                        入口 renderer/boot.js；每个业务域目录自带同名样式表
engine/
  schema/               Flow JSON Schema、迁移、解析与校验
  recorder/             页面采集脚本、事件合流、流程规划与登录态
  resolver/             元素候选与 frame 解析
  reference/            Reference 对象类型、校验与标签
  executor/             回放、自愈、产物、标签页、对话框与下载
tests/                  Node 测试套件（engine、electron、renderer、架构契约）
scripts/                启动器与维护工具（build.mjs / package.mjs 在仓库根目录）
config/                 运行期配置（Pi 设置、提示词、模型、技能）
resources/              打包图标
release/                打包产物目录
dist/                   生成的构建产物
```

详细说明请阅读 [架构文档](docs/architecture.md)、[贡献指南](CONTRIBUTING.md) 和 [Agent 开发指令](AGENTS.md)。

## 持久化数据

Electron 用户数据目录中的状态位于：

```text
<userData>\flowlink\tasks.json
<userData>\flowlink\flows\*.json
<userData>\flowlink\artifacts\<flowId>\...
```

回放产物采用以下结构：

```text
artifacts\<flowId>\runs\<runId>\
  result.json
  <stepIndex>\before.png
  <stepIndex>\after.png
  <stepIndex>\snapshot.json
  <stepIndex>\log.txt
```

## 安全说明

- Preload 只向渲染进程暴露受控的 `window.flowlink` API。
- 地址栏和 IPC 导航仅接受 HTTP、HTTPS。
- 密码类型输入必须使用 `{{variable}}` 模板，禁止明文写入 flow。
- 登录态包含 Cookie 和 local storage 凭据，不得提交到仓库。
- 产物和下载文件名会经过路径清洗。
- 内嵌页面的新窗口请求会被重定向到当前浏览器视图。

## 当前状态

校验已自动化：运行 `npm run build`、`npx tsc --noEmit`、`npm run lint`（ESLint，jsdoc 规则为 error）与 `npm test`（`tests/` 下的 Node 测试套件，含架构契约测试）。改动完成后跑全套，并为新的引擎行为补充针对性测试。

## Pi AI 助手（可选）

FlowLink 按需加载 Pi SDK，不会在应用启动时初始化。Pi 的服务商和模型配置位于 `config/pi-settings.json`，开发环境凭据位于 `config/pi-auth.json`。对于兼容 OpenAI 的企业内部服务，将 provider 设置为 `custom`，把 `config/models.example.json` 复制为 `config/models.json`，并在其中填写服务地址和准确的模型 ID；凭据文件中的 provider 键也使用 `custom`。这样企业服务商 ID 和服务地址只保存在本地 `models.json`，不会出现在 Pi settings 中。`config/models.json` 和 API 密钥文件已从 Git 跟踪中排除。所有 Pi 提示词——会话系统提示词、自动细化与按指令生成的提示词、AI 面板建议提示词——统一在 `config/prompts.json` 中以 `{{占位符}}` 模板维护；生成类提示词要求按业务阶段分组（2–6 个带标签的顶层组），且步骤描述使用非技术用户能看懂的日常语言。

启动时可以为 Pi 配置代理：打包版使用 `FlowLink.exe --pi-system-proxy` 解析 Windows 系统代理/PAC，或使用 `FlowLink.exe --pi-proxy=http://127.0.0.1:7890` 指定代理。开发环境可运行 `npm start -- --pi-system-proxy` 或 `npm start -- --pi-proxy "http://127.0.0.1:7890"`（PowerShell 拼写 `-PiSystemProxy`/`-PiProxy` 同样可用）。显式代理优先于系统代理；支持 `http`、`https` 和 `socks5`。也可继续使用 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY` 环境变量。以上设置只影响 Pi 请求，不会配置内嵌 Chromium 浏览器的网络代理。不要提交带认证信息的代理 URL。

AI 助手面板提供录制后建议、回放失败诊断，并支持用 `@` 提及当前任务的录制来发起请求。选中已分析的录制并点击 Refine，可选择预设优化项并补充说明后生成细化材料；录制停止后也会自动生成一份 `REFINED…` 孪生录制（在 `config/pi-settings.json` 中设置 `autoRefine: false` 可关闭）。所有细化结果都以新录制保存，原始录制保持不变。Test 运行失败后，AI 面板还提供「AI Continue」：辅助循环重跑程序回放，失败时只把失败的那一步交给附着在内嵌浏览器上的 browser-use agent（保留失败现场，步骤带 AI 徽标、密钥全程脱敏、域名受录制证据约束、随时可停），完成后从下一步续跑程序回放；每次测试至多 6 次单步介入，同一步两次未完成即停止，没有全量接管入口。接管本身不修改源录制。
