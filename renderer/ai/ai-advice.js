/**
 * AI 建议（Analyze last failure / 自由问答）：意图解析、Pi 调用与执行决策描述。
 * 
 *  * 职责边界：parseAdviceIntent 从用户输入解析预设意图；askPiForAdvice 组装材料
 *  * （aiMaterialContext）并经 host.ai.prompt 调用 Pi，结果按意图分流——纯问答经
 *  * appendAIMessage 呈现，合并意图走 invokeAIMerge / invokeAIMergeRequest 管线；
 *  * describeExecutionDecisions 把回放决策翻译成可读文本；piPromptTemplates 缓存
 *  * 模板配置；startAIAdvice 是「分析上次失败」的入口（含AI 单步接管转接）。
 *  * 不负责：生成融合 Flow 的管线本体（ai-generation）、消息 DOM 追加（ai-pane）。
 *  * 主要使用方：ai-pane.js（按钮与发送接线，经命名空间在调用期取用）、
 *  * ai-quick-actions.js。
 * @requires core.namespace, ai.aiGeneration, ai.aiPane, core.state, host, panels.process.model, workspace.layout
 */

"use strict";

(function (UI) {
  const { appState, recordingSession, currentAssistantItem } = UI.require(UI.core, "state", [
    "appState",
    "recordingSession",
    "currentAssistantItem",
  ]);
  const host = UI.require(UI, "host");
  const { renderRecordingWorkspace } = UI.require(UI.workspace, "layout", ["renderRecordingWorkspace"]);
  const { rebuildItemTestFlow, hydrateProcessFlow } = UI.require(UI.panels.process, "model", [
    "rebuildItemTestFlow",
    "hydrateProcessFlow",
  ]);
  const {
    appendAIMessage,
    logAiChat,
    ensureAssistantData,
    setAssistantDraft,
    currentAssistantContext,
    aiAttachmentItems,
    renderAIPanel,
  } = UI.require(UI.ai, "aiPane", [
    "appendAIMessage",
    "logAiChat",
    "ensureAssistantData",
    "setAssistantDraft",
    "currentAssistantContext",
    "aiAttachmentItems",
    "renderAIPanel",
  ]);
  const { generateRefinedMaterial, isAiCancelError } = UI.require(UI.ai, "aiGeneration", [
    "generateRefinedMaterial",
    "isAiCancelError",
  ]);
  // pending-update 在本模块之后加载：经根在调用期取 describePendingChanges。
  const aiModules = UI.ai;
/**
 * 组装 AI 材料上下文：逐源加载可执行 Flow（失败回退录制摘要 steps，不阻断）
 * 并投影为纯数据数组（步骤、Flow 元信息、分组、测试结果、来源链），供
 * advice/generation 提示词 JSON 引用；sourceIndex 是 1 基序号，供模型指代来源。
 * @param {object[]|null} items 源录制项数组
 * @returns {Promise<object[]>} 投影后的材料上下文
 */
async function aiMaterialContext(items) {
  const result = [];
  for (const [index, item] of (items || []).entries()) {
    let executableFlow = null;
    if (item.flowFile) {
      try { executableFlow = await host.flow.load(item.flowFile); } catch (error) { console.warn("Could not load Flow context for AI", error); }
    }
    result.push({
      sourceIndex: index + 1,
      id: item.id,
      name: item.name,
      url: item.url,
      steps: executableFlow?.steps || item.steps,
      flowMeta: executableFlow ? { id: executableFlow.id, title: executableFlow.title, meta: executableFlow.meta, variables: executableFlow.variables } : undefined,
      stepDetails: item.stepDetails,
      processGroups: item.processGroups,
      testResults: item.testResults,
      testFlowSteps: item.testFlowSteps,
      recordingId: item.recordingId,
      sourceIds: item.sourceIds,
    });
  }
  return result;
}

/** advice 回复的意图标注解析：行级提取 `INTENT=refine|advice` 并从展示文本
 * 剥离该行（模板要求正文后另起一行输出）。提取失败返回 intent:null，
 * 调用方按 advice 呈现并追加兜底提示句。
 * @param {string} rawText Pi 原始回复文本
 * @returns {{text: string, intent: string|null}} 剥离标注后的正文与意图
 */
function parseAdviceIntent(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  // 兼容模型加 markdown 修饰/冒号/引号/句号的写法（**INTENT=refine**、INTENT: "advice".）
  const INTENT_LINE = /^[\s>*_#~-]*INTENT\s*[:=]\s*["'`]*(refine|advice)["'`]*[\s.*]*$/i;
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = lines[i].trim().match(INTENT_LINE);
    if (match) {
      lines.splice(i, 1);
      return { text: lines.join("\n").trim(), intent: match[1].toLowerCase() };
    }
  }
  return { text: String(rawText || "").trim(), intent: null };
}

let piPromptTemplatesCache = null;
/**
 * 读取 Pi 提示词模板配置（host.ai.promptTemplates），首次成功后缓存。
 * 缺失或不完整（advice.prompt / advice.defaults 缺项）直接抛错——模板是
 * advice 链路的硬依赖，静默降级只会让模型拿到残缺指令。
 * @returns {Promise<object>} 模板配置（含 advice.prompt 与 advice.defaults）
 */
async function piPromptTemplates() {
  if (piPromptTemplatesCache) return piPromptTemplatesCache;
  const bridge = host.ai;
  if (!bridge?.promptTemplates) throw new Error("FlowLink Pi prompt templates are unavailable.");
  const templates = await bridge.promptTemplates();
  if (!templates?.advice?.prompt || !templates.advice.defaults) {
    throw new Error("FlowLink Pi prompt templates are incomplete; check config/prompts.json.");
  }
  piPromptTemplatesCache = templates;
  return templates;
}

/**
 * 展开 Pi 提示词模板的 {{key}} 占位符；缺值的占位符直接抛错（模板与取值的
 * 契约由 config/prompts.json 决定，静默留空会让模型拿到残缺指令）。
 * @param {string} template 模板文本
 * @param {Record<string, string>} values 占位符取值表
 * @returns {string} 展开后的提示词
 */
function formatPiTemplate(template, values) {
  return String(template || "").replace(/\{\{(\w+)\}\}/g, (match, key) => {
    const value = values[key];
    if (typeof value !== "string") {
      throw new Error(`Pi prompt template references {{${key}}}, but no value was provided.`);
    }
    return value;
  });
}

/** 兜底提示句：模型未输出可解析的 INTENT 标注时由渲染层固定追加，保证用户
 * 永远有下一步可走（堵死“想生成却只得到建议”的循环）。 */
const ADVICE_INTENT_FALLBACK_HINT =
  "如需直接生成新版本，请明确说明或使用 Refine 表单。";

/**
 * advice 主调用：取模板、组装材料与对话历史（最近 8 条，各段截断防爆量）、
 * 经 host.ai.prompt 请求 Pi（120s 超时），原始回复先落诊断日志再解析
 * INTENT 标注。
 * @param {object} item 发起会话的助手上下文项
 * @param {object[]} sourceItems 材料来源录制项
 * @param {string} userRequest 用户请求（空给默认审查语）
 * @param {string} mode 意图提示模式（material-refinement / replay-failure 等）
 * @param {object} extraContext 失败回放等执行上下文（JSON 进提示词）
 * @returns {Promise<{text: string, intent: string|null}>} 正文与解析出的意图
 */
async function askPiForAdvice(item, sourceItems, userRequest, mode, extraContext = {}) {
  const bridge = host.ai;
  if (!bridge?.prompt) throw new Error("FlowLink Pi SDK bridge is unavailable.");
  const templates = await piPromptTemplates();
  const context = await aiMaterialContext(sourceItems?.length ? sourceItems : [item]);
  const prompt = formatPiTemplate(templates.advice.prompt, {
    mode,
    conversation: JSON.stringify((item.chat || []).slice(-8).map((message) => ({ role: message.role, text: message.text })).slice(0, 8)).slice(0, 12000),
    userRequest: userRequest || "Review this material and suggest improvements.",
    materialContext: JSON.stringify(context).slice(0, 65000),
    executionContext: Object.keys(extraContext).length ? `Execution context JSON:\n${JSON.stringify(extraContext).slice(0, 25000)}` : "",
  }).trim();
  const result = await bridge.prompt({ prompt, timeoutMs: 120000 });
  // 诊断日志：advice 原始回复（含 INTENT 标注行，展示/存储前留存证据）。
  logAiChat({ kind: "advice-raw", chars: result.text?.length || 0, raw: String(result.text || "").slice(0, 6000) });
  return parseAdviceIntent(result.text);
}

/** 执行方式判定 sidecar → 聊天展示段：人工步骤逐条给理由，自动只给汇总计数。
 * @param {object} result 生成结果（含 executionDecisions 与 flow.steps）
 * @returns {string} 追加到消息末尾的文本段；无判定为空串
 */
function describeExecutionDecisions(result) {
  const decisions = Array.isArray(result?.executionDecisions) ? result.executionDecisions : [];
  if (!decisions.length) return "";
  const labelById = new Map();
  /**
   * 递归收集全部步骤（含组内）的 id → 展示名映射，供人工步骤行显示标签。
   * @param {object[]} steps 步骤列表（group 步骤递归展开）
   * @returns {void}
   */
  const walk = (steps) => {
    for (const step of steps || []) {
      if (step.kind === "group") walk(step.steps);
      else labelById.set(step.id, step.label || step.id);
    }
  };
  walk(result.flow?.steps || []);
  const manual = decisions.filter((decision) => decision.execution === "manual");
  const automatedCount = decisions.length - manual.length;
  if (!manual.length)
    return `\n\n执行方式判定：全部 ${automatedCount} 个动作步骤判定为自动执行。`;
  const lines = manual.map((decision) => {
    const label = labelById.get(decision.stepId) || decision.stepId;
    const open =
      Array.isArray(decision.unresolvedQuestions) && decision.unresolvedQuestions.length
        ? `（待确认：${decision.unresolvedQuestions.join("；")}）`
        : "";
    return `- ${label}：${decision.reason}${open}`;
  });
  return `\n\n执行方式判定（${automatedCount} 步自动 / ${manual.length} 步人工）：\n${lines.join("\n")}`;
}

/**
 * 合并/生成/自由输入的统一入口（busy 守卫 + 管线执行 + 忙碌复位）：同一
 * 会话请求进行中直接忽略（发送键已禁用，这里兜底快捷按钮/Enter）；busy
 * 置位期间 composer 发送键切换为 Stop generation，finally 复位并重渲染。
 * @param {string} option 触发来源（merge/generate/optimize/input）
 * @param {string} prompt 用户请求文本（空时按 option 取默认语）
 * @param {object} [extra] 附加参数（forceMaterial/refinePresets/attachments 等）
 * @returns {Promise<void>}
 */
async function invokeAIMerge(option, prompt, extra = {}) {
  const item = currentAssistantContext();
  const conversation = ensureAssistantData(item);
  // 同一会话请求进行中：忽略新的触发（发送键已禁用，这里是快捷按钮/Enter 的兜底）。
  if (conversation.busy) return;
  conversation.busy = true;
  try {
    await invokeAIMergeRequest(option, prompt, extra);
  } finally {
    conversation.busy = false;
    renderAIPanel();
  }
}

/**
 * busy 守卫内的实际管线：先把用户消息（含预设/附件徽章）写入聊天并渲染；
 * forceMaterial 路径直接生成；聊天路径先经 askPiForAdvice 意图判定，
 * refine 意图续接 generateRefinedMaterial，advice/解析失败按建议呈现。
 * 各失败路径把 thinking 占位消息替换为错误文案（用户取消呈现“已停止”）。
 * @param {string} option 触发来源
 * @param {string} prompt 用户请求文本
 * @param {object} [extra] 附加参数
 * @returns {Promise<void>}
 */
async function invokeAIMergeRequest(option, prompt, extra = {}) {
  const state = recordingSession(),
    recording = currentAssistantItem(),
    item = currentAssistantContext();
  ensureAssistantData(item);
  const optionLabels = {
    merge: "Merge selected recordings",
    generate: "Generate flow from description",
    optimize: "Review and refine current material",
    input: prompt || "User request",
  };
  const userText = prompt || optionLabels[option] || option;
  // 附件只在本次消息里生效：聊天条目存 id/name 芯片，发送后即清空。
  const attachmentItems = aiAttachmentItems(extra.attachments);
  state.aiAttachments = [];
  item.chat.push({
    role: "user",
    text: userText,
    ...(Array.isArray(extra.refinePresets) && extra.refinePresets.length
      ? { presets: extra.refinePresets }
      : {}),
    ...(attachmentItems.length
      ? {
          attachments: attachmentItems.map((entry) => ({
            id: entry.recordingId || entry.id,
            name: entry.name,
          })),
        }
      : {}),
  });
  setAssistantDraft(item, "");
  renderAIPanel();
  logAiChat({
    kind: "user",
    mode: extra.forceMaterial ? "refine-form" : "chat",
    text: userText.slice(0, 1000),
    attachments: attachmentItems.map((entry) => entry.name),
  });

  // Refine 按钮/表单路径：必定生成，不经意图判定；来源 = 打开菜单时的勾选快照，
  // 快照缺失时回退 @ 附件 > 当前打开。
  if (extra.forceMaterial) {
    const refineSources = extra.refineSources?.length
      ? extra.refineSources
      : attachmentItems.length
        ? attachmentItems
        : recording?.analyzed
          ? [recording]
          : item !== state.guideAssistant && item.analyzed
            ? [item]
            : [];
    try {
      item.chat.push({ role: "assistant", text: "Pi is preparing a separate refined material. The original recording will not be overwritten…" });
      renderAIPanel();
      logAiChat({ kind: "generate-start", via: "refine-form", sources: refineSources.length });
      await generateRefinedMaterial(refineSources, userText, recording || item);
      logAiChat({ kind: "generate-ok", via: "refine-form" });
    } catch (error) {
      // 完整错误文本（含阶段+原因）随 errorDetail 透出，面板可折叠查看；
      // 用户主动停止只呈现“已停止”，不带错误详情。
      const full = error instanceof Error ? error.message : String(error);
      logAiChat({
        kind: "generate-error",
        via: "refine-form",
        cancel: isAiCancelError(error),
        error: full.slice(0, 2000),
      });
      appendAIMessage(
        item,
        "assistant",
        isAiCancelError(error)
          ? "已停止生成。"
          : "Could not create refined material — 展开查看完整错误详情。",
        ...(isAiCancelError(error) ? [] : [{ errorDetail: full }]),
      );
    }
    return;
  }

  // 聊天路径：意图判定并入 advice 调用（本地不做关键字正则判定）。
  // advice 上下文来源：@ 附件 > 当前打开的录制。
  const chatSources = attachmentItems.length
    ? attachmentItems
    : recording?.analyzed
      ? [recording]
      : item !== state.guideAssistant && item.analyzed
        ? [item]
        : [];
  /**
   * 替换最后一条 assistant 占位消息（"Pi is reviewing…"）为新文案并重渲染；
   * 占位不在（已被替换或被清空）时改为追加新消息。
   * @param {string} text 新文案
   * @returns {void}
   */
  const replaceLast = (text) => {
    const last = item.chat[item.chat.length - 1];
    if (last?.role === "assistant" && last.text.startsWith("Pi is reviewing")) {
      last.text = text;
      delete last.thinking;
    } else item.chat.push({ role: "assistant", text });
    renderAIPanel();
  };
  try {
    item.chat.push({
      role: "assistant",
      text: "Pi is reviewing the recording evidence…",
      thinking: true,
    });
    renderAIPanel();
    const { text: answer, intent } = await askPiForAdvice(
      item,
      chatSources,
      userText,
      state.aiTaskMode || (recording?.resultTab === "Test" ? "replay-failure" : "material-refinement"),
      state.aiFailureContext || {},
    );
    logAiChat({ kind: "advice-verdict", intent: intent || "(none)" });
    if (intent === "refine") {
      // 生成来源匹配：@ 引用 > 当前打开；两者皆无 → AI 列出候选录制名请用户 @ 回复。
      const refineTargets = attachmentItems.length
        ? attachmentItems
        : recording?.analyzed && recording.recordingId
          ? [recording]
          : null;
      if (!refineTargets) {
        const saved = (state.items || []).filter((entry) => entry.recordingId);
        replaceLast(
          saved.length
            ? `${answer}\n\n可以直接生成新版本。请 @ 引用要细化的录制后重发：\n${saved
                .map((entry) => "- @" + entry.name)
                .join("\n")}`
            : "当前任务还没有已保存的可回放录制，暂无可细化的对象。请先完成录制并分析。",
        );
        return;
      }
      replaceLast(`${answer}\n\n正在按上述意见生成新版本…`);
      try {
        logAiChat({ kind: "generate-start", via: "chat-intent", sources: refineTargets.length });
        await generateRefinedMaterial(refineTargets, userText, recording || item);
        logAiChat({ kind: "generate-ok", via: "chat-intent" });
      } catch (error) {
        const full = error instanceof Error ? error.message : String(error);
        logAiChat({
          kind: "generate-error",
          via: "chat-intent",
          cancel: isAiCancelError(error),
          error: full.slice(0, 2000),
        });
        appendAIMessage(
          item,
          "assistant",
          isAiCancelError(error)
            ? "已停止生成。"
            : "Could not create refined material — 展开查看完整错误详情。",
          ...(isAiCancelError(error) ? [] : [{ errorDetail: full }]),
        );
      }
      return;
    }
    // advice（含解析失败回退）：解析失败时固定追加兜底提示句。
    replaceLast(
      intent === "advice"
        ? answer
        : `${answer}\n\n${ADVICE_INTENT_FALLBACK_HINT}`,
    );
  } catch (error) {
    // 占位的 thinking 消息一并被替换，避免面板停留在 Thinking 动画；
    // 用户主动停止只呈现“已停止”。
    replaceLast(isAiCancelError(error)
      ? "已停止生成。"
      : `Pi could not respond: ${error instanceof Error ? error.message : String(error)}. Check Pi model/provider configuration and try again.`);
  }
}

/**
 * 「Analyze last failure」等显式建议入口：校验来源归属与会话时效后，切焦点、
 * 开 AI 面板，按模式取默认提示词（或调用方给的 reason）发起 advice 请求，
 * 剥离 INTENT 标注后按建议呈现（不做 refine 分流）。会话已切换时只把消息
 * 留在源录制项的聊天里，绝不动当前会话的焦点/面板/渲染。
 * @param {{mode?: string, items?: object[], reason?: string, failureContext?: object}} [params]
 *   入口参数：mode 决定默认提示词与意图模式，items 为来源录制项
 * @returns {Promise<void>}
 */
async function startAIAdvice({ mode, items, reason, failureContext } = {}) {
  const state = recordingSession();
  // 失败回放的诊断可能在用户关闭本 taskflow、切到新的 taskflow 之后才返回；
  // recordingSession() 会解析成新会话。会话守卫：只有发起时的会话仍是当前会话
  // 才允许改焦点/打开 AI 面板/触发渲染，否则只把消息留在源录制项的聊天里。
  /**
   * 会话守卫：只有发起时的会话仍是当前会话才允许改焦点/开面板/触发渲染
   * （失败回放的诊断可能在用户切到其他 taskflow 后才返回）。
   * @returns {boolean} 仍是发起时的会话为 true
   */
  const stillCurrent = () => recordingSession() === state;
  const sources = (items || []).filter(Boolean);
  if (!sources.length) return;
  const item = sources[0];
  // 失败回放的诊断可能在用户已切到其他 taskflow 后才触发/返回：此时
  // recordingSession() 解析成新会话，而 sources 属于旧会话。只把消息留在源
  // 录制项的聊天里，绝不改当前会话的焦点/AI 面板/渲染。
  const ownsSource = state.items.includes(item) || item === state.guideAssistant;
  if (!ownsSource || !stillCurrent()) {
    (item.chat ??= []).push({
      role: "assistant",
      text: "Replay diagnosis arrived after this taskflow was closed; reopen it to review.",
    });
    return;
  }
  state.aiTaskMode = mode || "material-refinement";
  state.aiFailureContext = failureContext || {};
  state.focused = sources[0].id;
  state.view = "analysis";
  state.stage = state.stage === "recording" ? "done" : state.stage;
  state.aiOpen = true;
  ensureAssistantData(item);
  renderRecordingWorkspace();
  renderAIPanel();
  const templates = await piPromptTemplates();
  const adviceDefaults = templates.advice.defaults;
  const prompt = reason || (mode === "recording-complete"
    ? adviceDefaults.recordingComplete
    : mode === "replay-failure"
      ? adviceDefaults.replayFailure
      : adviceDefaults.materialRefinement);
  item.chat.push({ role: "assistant", text: "Pi is analyzing the recording evidence…" });
  if (stillCurrent()) renderAIPanel();
  try {
    // 显式建议入口（预设/失败诊断）：剥离 INTENT 标注行后按建议呈现，不做 refine 分流。
    const { text: answer } = await askPiForAdvice(item, sources, prompt, state.aiTaskMode, failureContext || {});
    const last = item.chat[item.chat.length - 1];
    if (last?.role === "assistant" && last.text.startsWith("Pi is analyzing")) last.text = answer;
    else item.chat.push({ role: "assistant", text: answer });
  } catch (error) {
    const last = item.chat[item.chat.length - 1];
    const message = isAiCancelError(error)
      ? "已停止生成。"
      : `Pi could not analyze this material: ${error instanceof Error ? error.message : String(error)}. Check Pi model/provider configuration and try again.`;
    if (last?.role === "assistant" && last.text.startsWith("Pi is analyzing")) last.text = message;
    else item.chat.push({ role: "assistant", text: message });
  }
  if (stillCurrent()) renderAIPanel();
}

// AI 分析统一由用户显式触发：「Analyze last failure」预设项（replay-failure 模式）。
// 停录后零自动 AI：bridge 停录路径不再调用 recording-complete 模式（round5）。
window.startFlowLinkAIAdvice = startAIAdvice;

/**
 * 中文/阿拉伯数字步骤序号解析（“步骤 3”“第三步”→ 0 基下标）。本模块叶子
 * 未导出它、全仓亦无调用方；保留待用户决定去留，新代码不要引用。
 * @param {string} text 用户输入文本
 * @returns {number|null} 0 基步骤下标；解析失败为 null
 */
function requestedStep(text) {
  const m =
    text.match(
      /(?:步骤|节点|结点|step)\s*(?:第\s*)?([0-9零〇一二两三四五六七八九十]+)/i,
    ) ||
    text.match(
      /第\s*([0-9零〇一二两三四五六七八九十]+)\s*(?:步|个?节点|个?结点)/,
    );
  if (!m) return null;
  if (/^\d+$/.test(m[1])) return Number(m[1]) - 1;
  const digits = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  const parts = m[1].split("十");
  const n =
    parts.length === 2
      ? (parts[0] ? digits[parts[0]] : 1) * 10 +
        (parts[1] ? digits[parts[1]] : 0)
      : digits[m[1]];
  return Number.isFinite(n) ? n - 1 : null;
}


  // 模块叶子。
  UI.ai.aiAdvice = { aiMaterialContext, parseAdviceIntent, askPiForAdvice, describeExecutionDecisions, startAIAdvice, invokeAIMerge, invokeAIMergeRequest };
})(window.FlowLinkUI = window.FlowLinkUI || {});
