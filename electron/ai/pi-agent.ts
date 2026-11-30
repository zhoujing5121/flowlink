/**
 * FlowLink Pi Coding Agent SDK integration.
 * Pi runs in a worker thread; the renderer only receives bounded prompt/result
 * IPC. Workflow changes must be explicitly applied after schema validation.
 */

import { app, session } from "electron";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { perfSinceAppStart } from "../infra/perf.js";
import {
	appendAgentsKnowledge,
	createBuiltInPiConfigSource,
	type PiSkillConfig,
} from "./pi-config.js";
import { appLog, appLogFields } from "../infra/app-logger.js";
import type { PromptTemplates } from "./prompts.js";

export interface PiPromptOptions {
  prompt: string;
  cwd: string;
  timeoutMs?: number;
  /** 内置 Skills（生成模式）：仅在 pi:generateFlow / pi:repairFlow 路径传入；advice/takeover/prewarm 不传。 */
  skills?: PiSkillConfig[];
}

export interface PiPromptResult {
  ok: boolean;
  text: string;
  error?: string;
}

interface PiSettings {
  provider?: string;
  model?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  timeoutMs?: number;
}

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const DEFAULT_PROVIDER = "opencode-go";
const DEFAULT_MODEL = "kimi-k3";
interface PiWorkerResponse {
  type: "prompt-result";
  id: number;
  ok: boolean;
  text?: string;
  error?: string;
}

interface PiWorkerProxyRequest {
  type: "resolve-proxy";
  requestId: number;
  url: string;
}

type PiWorkerMessage = PiWorkerResponse | PiWorkerProxyRequest;

interface PendingPiRequest {
  resolve: (response: PiWorkerResponse) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

let piWorker: Worker | undefined;
let nextPiRequestId = 0;
const pendingPiRequests = new Map<number, PendingPiRequest>();

/** 应用内置 config/ 目录（prompts.json、AGENTS.md、skills/ 的唯一来源根）。 */
function getConfigDirectory(): string {
  return path.join(app.getAppPath(), "config");
}

/** Pi 提示词模板（config/prompts.json）：主进程生成管线与渲染层建议共用。 */
export function getPromptTemplates(): PromptTemplates {
  return createBuiltInPiConfigSource(getConfigDirectory()).loadPrompts();
}

/** 生成会话的内置 Skills（config/skills/&lt;name&gt;/SKILL.md）：非法/超预算配置显式抛错。 */
export function getGenerationSkills(): PiSkillConfig[] {
  return createBuiltInPiConfigSource(getConfigDirectory()).loadSkills();
}

/** Pi 凭据文件路径：开发期放项目 config/，打包后放 userData——凭据不进应用包。 */
function getAuthPath(): string {
  // Development: keep the credentials file in the project.
  // Packaged application: keep credentials outside the application bundle.
  return app.isPackaged
    ? path.join(app.getPath("userData"), "pi-auth.json")
    : path.join(getConfigDirectory(), "pi-auth.json");
}

/** Pi 设置文件（provider/model/thinkingLevel/timeoutMs）路径。 */
function getSettingsPath(): string {
  return path.join(getConfigDirectory(), "pi-settings.json");
}

/**
 * 读取并归一 pi-settings.json：文件缺失用默认值；字段非法或越界逐项回落默认
 * （thinkingLevel 白名单校验、timeoutMs 钳制在 5s–600s）；JSON 解析失败抛错。
 */
function readSettings(): Required<PiSettings> {
  const defaults: Required<PiSettings> = {
    provider: DEFAULT_PROVIDER,
    model: DEFAULT_MODEL,
    thinkingLevel: "medium",
    timeoutMs: 120_000,
  };

  const settingsPath = getSettingsPath();

  if (!existsSync(settingsPath)) {
    return defaults;
  }

  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as PiSettings;

    const validLevels = ["off", "low", "medium", "high"] as const;
    const thinkingLevel = validLevels.includes(
      parsed.thinkingLevel as (typeof validLevels)[number],
    )
      ? parsed.thinkingLevel!
      : defaults.thinkingLevel;

    return {
      provider:
        typeof parsed.provider === "string" && parsed.provider.trim()
          ? parsed.provider.trim()
          : defaults.provider,
      model:
        typeof parsed.model === "string" && parsed.model.trim()
          ? parsed.model.trim()
          : defaults.model,
      thinkingLevel,
      timeoutMs:
        Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs! >= 5_000
          ? Math.min(parsed.timeoutMs!, 600_000)
          : defaults.timeoutMs,
    };
  } catch {
    throw new Error(`Cannot parse Pi settings file: ${settingsPath}`);
  }
}

export interface TakeoverModelConfig {
  provider: string;
  model: string;
  baseUrl?: string;
  apiKey: string;
}

/** AI 接管（browser-use）的模型配置：provider/model 走 pi-settings，密钥走 pi-auth。 */
export function getTakeoverModelConfig(): TakeoverModelConfig {
  const settings = readSettings();
  const authPath = getAuthPath();
  if (!existsSync(authPath)) {
    throw new Error(`Pi credentials file not found: ${authPath}.`);
  }
  let auth: Record<string, unknown>;
  try {
    auth = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    throw new Error(`Pi credentials file is not valid JSON: ${authPath}`);
  }
  const credential = auth[settings.provider] as { type?: string; key?: string } | undefined;
  if (
    !credential ||
    typeof credential.key !== "string" ||
    !credential.key.trim() ||
    credential.key.includes("PASTE_YOUR_")
  ) {
    throw new Error(
      `No usable API key was found for provider "${settings.provider}" in ${authPath}.`,
    );
  }
  let baseUrl: string | undefined;
  if (settings.provider === "custom") {
    const modelsPath = path.join(getConfigDirectory(), "models.json");
    try {
      const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { baseUrl?: string }>;
      };
      baseUrl = parsed.providers?.custom?.baseUrl;
    } catch {
      /* falls through to the explicit error below */
    }
    if (!baseUrl) {
      throw new Error(`Provider "custom" needs a baseUrl in ${modelsPath}.`);
    }
  }
  return { provider: settings.provider, model: settings.model, baseUrl, apiKey: credential.key };
}

/** 校验指定 provider 在 pi-auth.json 里已有可用 API key；缺失/非 JSON/占位模板（PASTE_YOUR_）都抛可操作错误。 */
function validateAuthFile(provider: string): void {
  const authPath = getAuthPath();

  if (!existsSync(authPath)) {
    throw new Error(
      `Pi credentials file not found: ${authPath}. ` +
        "Create pi-auth.json and configure the API key for the selected provider.",
    );
  }

  let auth: Record<string, unknown>;

  try {
    auth = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    throw new Error(`Pi credentials file is not valid JSON: ${authPath}`);
  }

  const credential = auth[provider] as
    | { type?: string; key?: string }
    | undefined;

  if (
    !credential ||
    credential.type !== "api_key" ||
    typeof credential.key !== "string" ||
    !credential.key.trim() ||
    credential.key.includes("PASTE_YOUR_")
  ) {
    throw new Error(
      `No usable API key was found for provider "${provider}" ` +
        `in ${authPath}. Check the provider name and key.`,
    );
  }
}

type PiProxyOptions =
  | { mode: "environment" }
  | { mode: "system" }
  | { mode: "explicit"; url: string };

export type { PiProxyOptions };

/** 解析启动参数里的 Pi 代理模式（--pi-proxy=<URL> / --pi-system-proxy / 环境变量默认）。 */
export function getPiProxyOptions(): PiProxyOptions {
  const explicitArg = process.argv.find((arg) => arg.startsWith("--pi-proxy="));
  if (explicitArg !== undefined) {
    const url = explicitArg.slice("--pi-proxy=".length).trim();
    if (!url) throw new Error("--pi-proxy requires a proxy URL.");
    return { mode: "explicit", url };
  }
  if (process.argv.includes("--pi-proxy")) {
    throw new Error("Use --pi-proxy=<URL> to specify a Pi proxy.");
  }
  if (process.argv.includes("--pi-system-proxy")) return { mode: "system" };
  return { mode: "environment" };
}

/** worker 崩溃/退出/超时的统一收尾：拒绝全部挂起请求并重置 piWorker（仅当仍是该 worker，避免误伤新实例）。 */
function rejectPiWorkerRequests(worker: Worker, error: Error): void {
  if (piWorker !== worker) return;
  piWorker = undefined;
  for (const [id, request] of pendingPiRequests) {
    clearTimeout(request.timer);
    request.reject(error);
    pendingPiRequests.delete(id);
  }
}

/**
 * 惰性创建 Pi worker（单例）：空闲时 unref 允许进程退出；message 路由挂起请求，
 * pending 清空后再次 unref；error/exit 统一走 rejectPiWorkerRequests 收尾。
 */
function getPiWorker(): Worker {
  if (piWorker) return piWorker;

  perfSinceAppStart("pi:worker-spawned");
  const worker = new Worker(new URL("./pi-agent-worker.js", import.meta.url));
  piWorker = worker;
  worker.unref();
  worker.on("message", (response: PiWorkerMessage) => {
    if (response.type === "resolve-proxy") {
      void resolvePiSystemProxy(worker, response);
      return;
    }
    const request = pendingPiRequests.get(response.id);
    if (!request) return;
    clearTimeout(request.timer);
    pendingPiRequests.delete(response.id);
    appLog(
      response.ok ? "info" : "error",
      "pi-agent",
      appLogFields({
        req: response.id,
        ok: response.ok,
        textChars: response.ok ? (response.text ?? "").length : undefined,
        error: response.ok ? undefined : (response.error ?? "").slice(0, 200),
      }),
    );
    request.resolve(response);
    if (pendingPiRequests.size === 0) worker.unref();
  });
  worker.on("error", (error) => rejectPiWorkerRequests(worker, error));
  worker.on("exit", (code) => {
    if (piWorker !== worker) return;
    rejectPiWorkerRequests(
      worker,
      new Error(`Pi worker exited unexpectedly (code ${code})`),
    );
  });
  return worker;
}

/**
 * 响应 worker 的 resolve-proxy 请求：用 Electron session.resolveProxy 解析
 * Windows 系统代理规则并回传；失败也回传错误文本（worker 侧据此报错）。
 * worker 已被替换/关闭（piWorker !== worker）时结果静默丢弃。
 */
async function resolvePiSystemProxy(
  worker: Worker,
  request: PiWorkerProxyRequest,
): Promise<void> {
  try {
    const target = new URL(request.url);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new Error("Pi provider URL must use HTTP or HTTPS.");
    }
    const proxyRules = await session.defaultSession.resolveProxy(target.href);
    if (piWorker === worker) {
      worker.postMessage({
        type: "proxy-resolution-result",
        requestId: request.requestId,
        proxyRules,
      });
    }
  } catch {
    if (piWorker === worker) {
      worker.postMessage({
        type: "proxy-resolution-result",
        requestId: request.requestId,
        error: "Could not resolve the Windows system proxy for the Pi provider.",
      });
    }
  }
}

/**
 * 向 worker 发送 prompt 请求：中心组装 systemPrompt（prompts.json + AGENTS.md 领域知识），
 * 登记挂起表并设超时看门狗（超时拒绝全部请求并 terminate worker）；发送失败同步清理。
 */
function sendPiWorkerRequest(
  prompt: string,
  cwd: string,
  settings: Required<PiSettings>,
  proxy: PiProxyOptions,
  timeoutMs: number,
  skills?: PiSkillConfig[],
): Promise<PiWorkerResponse> {
  const worker = getPiWorker();
  const id = ++nextPiRequestId;
  const configSource = createBuiltInPiConfigSource(getConfigDirectory());
  // 中心 systemPrompt 组装点：prompts.json systemPrompt + 可选 AGENTS.md 领域知识段。
  const agentsKnowledge = configSource.loadAgentsKnowledge();
  const systemPrompt = appendAgentsKnowledge(
    configSource.loadPrompts().systemPrompt,
    agentsKnowledge,
  );
  appLog(
    "info",
    "pi-agent",
    appLogFields({
      req: id,
      mode: skills ? "generation" : "text",
      model: settings.model,
      promptChars: prompt.length,
      systemPromptChars: systemPrompt.length,
      agentsChars: agentsKnowledge.trim().length,
      skills: skills ? skills.map((skill) => skill.name).join("|") : "(none)",
      timeoutMs,
    }),
  );
  worker.ref();

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      appLog("error", "pi-agent", appLogFields({ req: id, error: `timed out after ${timeoutMs} ms` }));
      rejectPiWorkerRequests(worker, new Error(`Pi timed out after ${timeoutMs} ms`));
      void worker.terminate();
    }, timeoutMs);

    pendingPiRequests.set(id, { resolve, reject, timer });
    try {
      worker.postMessage({
        type: "prompt",
        id,
        prompt,
        systemPrompt,
        cwd,
        authPath: getAuthPath(),
        configDir: getConfigDirectory(),
        provider: settings.provider,
        model: settings.model,
        thinkingLevel: settings.thinkingLevel,
        proxy,
        ...(skills ? { skills } : {}),
      });
    } catch (error) {
      clearTimeout(timer);
      pendingPiRequests.delete(id);
      if (pendingPiRequests.size === 0) worker.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** 发送 prewarm 请求（只建运行时缓存，不发起 provider 请求）；不设用户可见超时，崩溃由 worker error/exit 回调收尾。 */
function sendPiWorkerPrewarm(
  settings: Required<PiSettings>,
): Promise<PiWorkerResponse> {
  const worker = getPiWorker();
  const id = ++nextPiRequestId;
  worker.ref();

  // 预热没有面向用户的超时：worker 崩溃时由 error/exit 回调统一收尾。
  return new Promise((resolve, reject) => {
    pendingPiRequests.set(id, { resolve, reject });
    try {
      worker.postMessage({
        type: "prewarm",
        id,
        authPath: getAuthPath(),
        configDir: getConfigDirectory(),
        provider: settings.provider,
        model: settings.model,
      });
    } catch (error) {
      pendingPiRequests.delete(id);
      if (pendingPiRequests.size === 0) worker.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

let piPrewarmDone = false;

/**
 * Idle prewarm: load the Pi SDK and fill the runtime cache (keyed by
 * authPath/provider/model) so the first real prompt only pays session
 * creation plus the provider round trip. Never contacts the provider;
 * Pi being unconfigured or invalid is a normal state and stays silent.
 */
export async function prewarmPi(): Promise<void> {
  if (piPrewarmDone) return;
  try {
    const settings = readSettings();
    validateAuthFile(settings.provider);
    const response = await sendPiWorkerPrewarm(settings);
    if (response.ok) piPrewarmDone = true;
  } catch {
    // Settings changes between prewarm and first prompt naturally miss the
    // runtime cache (different key) and re-create; no invalidation needed.
  }
}

/** 停止 Pi worker：拒绝全部挂起请求并 terminate（FlowLink 关闭时调用）。 */
export function disposePiWorker(reason = "Pi worker stopped because FlowLink is closing"): void {
  const worker = piWorker;
  if (!worker) return;
  rejectPiWorkerRequests(worker, new Error(reason));
  void worker.terminate();
}

/** 渲染层的 Pi 可用性探测：settings/auth 校验通过即 available；失败以 error 文本返回，不抛出。 */
export async function piStatus(): Promise<{
  available: boolean;
  integration: "sdk";
  package: string;
  error?: string;
}> {
  try {
    const settings = readSettings();
    validateAuthFile(settings.provider);

    return {
      available: true,
      integration: "sdk",
      package: PACKAGE_NAME,
    };
  } catch (error) {
    return {
      available: false,
      integration: "sdk",
      package: PACKAGE_NAME,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 传输类失败特征：连接被对端关闭/socket 中断/请求在响应前失败（非模型内容错误）。 */
const TRANSPORT_ERROR_RE =
  /other side closed|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed/i;

/** 超时类错误特征：这类失败不走传输层自动重试（重发只会再等满整个超时）。 */
function isTimeoutText(text: string): boolean {
  return /timed out|timeout/i.test(text);
}

/** 面向用户的传输失败文案：指向本地代理空闲超时排查，与模型输出无效类错误区分。 */
const TRANSPORT_ERROR_MESSAGE =
  "模型请求在传输层被中断（常见原因：本地代理空闲超时约 30 秒掐断了长请求）。" +
  "请调大本地代理的空闲/响应超时（建议 ≥300 秒）后重试。";

/** 单次 prompt 尝试：worker 的响应或抛出的异常统一归一为 PiPromptResult（不向上抛）。 */
async function sendPiPromptOnce(
  prompt: string,
  cwd: string,
  settings: Required<PiSettings>,
  proxy: PiProxyOptions,
  timeoutMs: number,
  skills?: PiSkillConfig[],
): Promise<PiPromptResult> {
  try {
    const response = await sendPiWorkerRequest(prompt, cwd, settings, proxy, timeoutMs, skills);
    return response.ok
      ? { ok: true, text: response.text || "" }
      : { ok: false, text: "", error: response.error || "Pi agent request failed" };
  } catch (error) {
    return {
      ok: false,
      text: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Pi prompt 对上入口：校验输入（空/超 10 万字符拒绝）与凭据、钳制超时，
 * 传输类失败（非超时）隔 1 秒自动重发同一 prompt 一次，仍失败返回指向
 * 本地代理空闲超时排查的可操作文案；其余错误原样以 ok:false 返回。
 */
export async function runPiPrompt(
  options: PiPromptOptions,
): Promise<PiPromptResult> {
  const prompt = String(options.prompt || "").trim();

  if (!prompt) {
    throw new Error("Pi prompt cannot be empty");
  }

  if (prompt.length > 100_000) {
    throw new Error("Pi prompt exceeds the 100,000 character limit");
  }

  try {
    const settings = readSettings();
    validateAuthFile(settings.provider);
    const proxy = getPiProxyOptions();
    const timeoutMs = Math.max(
      5_000,
      Math.min(options.timeoutMs ?? settings.timeoutMs, 600_000),
    );

    let result = await sendPiPromptOnce(prompt, options.cwd, settings, proxy, timeoutMs, options.skills);
    // 传输类失败（且非超时）：间隔 1 秒自动重发同一 prompt 一次；仍失败给出可操作文案。
    const failureText = result.error || "";
    if (!result.ok && !isTimeoutText(failureText) && TRANSPORT_ERROR_RE.test(failureText)) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      result = await sendPiPromptOnce(prompt, options.cwd, settings, proxy, timeoutMs, options.skills);
      if (!result.ok && TRANSPORT_ERROR_RE.test(result.error || "")) {
        return { ok: false, text: "", error: TRANSPORT_ERROR_MESSAGE };
      }
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      text: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
