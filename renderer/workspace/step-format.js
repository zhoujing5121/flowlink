/**
 * 步骤文本与分组推导：Flow 步骤 → 界面显示文本、标签页 / URL 分组、步骤展平入口。
 *
 * 职责边界：纯数据推导，不碰 DOM、不落盘；被 Process、Instruction、Test、录制、AI 多个
 * 功能区共用，所以放在 workspace 而不是某个面板。展平（含 flattenedStepId 标注）的唯一实现
 * 仍是 panels/process/graph/flatten.js，这里只是它的入口之一。
 * 不负责：步骤的编辑与持久化（panels/instruction、panels/process）。
 * 主要使用方：recording/*、tasks/profile-drawer.js（loadTaskDetails）、panels/*、ai/。
 * @requires core.namespace, core.state, panels.process.graph
 */

"use strict";

(function (UI) {
  const { appState } = UI.require(UI.core, "state", ["appState"]);
  // 展平的唯一实现：panels/process/graph 五个文件共享的聚合命名空间。
  const FlowGraph = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);

  /** 操作类型 → 展示文本映射：无 label 的步骤按此合成可读文本（如 REFINED 的步骤已有业务语言 label 则优先用 label） */
  const STEP_KIND_TEXT = {
    navigate: "打开页面",
    click: "点击",
    input: "填写",
    select: "选择",
    upload: "上传",
    hover: "悬停",
    key: "按键",
    scroll: "滚动",
    drag: "拖拽",
    wait: "等待",
    assert: "校验",
    condition: "条件判断",
    extract: "提取",
    dialog: "处理弹窗",
    openTab: "打开标签页",
    switchTab: "切换标签页",
    closeTab: "关闭标签页",
    script: "执行脚本",
  };

  /**
   * 步骤「说明明细」一行（Expand 卡内明细；demo 的 action 明细同款）。
   * @param {object} item 录制项（其 stepDetails 为数据源）
   * @param {number} index 步骤在 item.steps 中的下标
   * @returns {string} 已拼接的明细文本；无明细时为空串
   */
  function stepDetailText(item, index) {
    const detail = item?.stepDetails?.[index];
    if (!detail) return "";
    const parts = [];
    const kindText = STEP_KIND_TEXT[detail.type] || detail.type || "";
    if (kindText) parts.push(kindText);
    if (detail.target) parts.push(detail.target);
    if (detail.value) parts.push(`值 · ${detail.value}`);
    if (detail.url) parts.push(String(detail.url).replace(/^https?:\/\//, ""));
    return parts.join(" · ");
  }

  /**
   * 保证 item.stepDetails 与 item.steps 等长（可编辑字段遵循提供的 Steps 参考内容，
   * 数据仅保存在当前录制项中）。首次访问时按步骤文本启发式推导初值；
   * 长度不一致（新步骤插入后）整体重建，已有明细会被重置。
   * @param {object} item 录制项
   * @returns {void}
   */
  function ensureStepDetails(item) {
    UI.ai.aiPane.ensureAssistantData(item);
    if (!item.stepDetails || item.stepDetails.length !== item.steps.length)
      item.stepDetails = item.steps.map((text, index) => ({
        type:
          index === 0
            ? "打开页面"
            : /^(在|填写)/.test(text)
              ? "输入"
              : text.startsWith("选择")
                ? "选择"
                : text.startsWith("上传")
                  ? "上传"
                  : "点击",
        target: index === 0 ? item.url : text.match(/【(.*?)】/)?.[1] || "",
        value: text.match(/\{(.*?)\}/)?.[0] || "",
        url: index === 0 ? item.url || "" : "",
        tab: 1,
        role: index === 2 ? "textbox" : "link",
      }));
  }

  // 展平收敛：executableFlowSteps 只是 panels/process/graph/flatten.js 唯一实现
  // （含 flattenedStepId 标注）的入口，Test 列表、Process 图、playback 事件共用；
  // 过渡期 bridge.js 里 Test 代码的 flatFlowSteps 是同一入口的别名。
  /**
   * 展平收敛入口：executableFlowSteps 只是 panels/process/graph/flatten.js 唯一实现
   * （含 flattenedStepId 标注）的入口，Test 列表、Process 图、playback 事件共用。
   * @param {Array<object>} steps Flow 步骤树（含嵌套组）
   * @returns {Array<object>} 展平后的可执行步骤列表
   */
  function executableFlowSteps(steps) {
    return FlowGraph.flattenFlowSteps(steps).steps;
  }

  /**
   * 元素的可读标签：按可访问名 → aria-label → placeholder → name → 文本 →
   * 描述 → 标签名的优先级取第一个非空值，供步骤文本合成使用。
   * @param {{target?: object}} step 步骤对象
   * @returns {string} 元素标签；无 target 或全空为空串
   */
  function elementLabel(step) {
    const t = step.target
    if (!t) return ''
    return (
      t.observed?.accessibleName ||
      t.observed?.attributes?.['aria-label'] ||
      t.observed?.attributes?.['placeholder'] ||
      t.observed?.attributes?.['name'] ||
      t.observed?.text ||
      t.description ||
      t.observed?.tag ||
      ''
    )
  }

  /**
   * Flow 步骤 → 中文业务语句（录制摘要、Test 列表与 AI 上下文共用）；
   * 跨标签页步骤加 [Tab N] 前缀。无 label 时按 kind 合成。
   * @param {object} step Flow 步骤对象
   * @returns {string} 展示文本
   */
  function flowStepToText(step) {
    const label = elementLabel(step)
    let text
    switch (step.kind) {
      case 'navigate':
        text = `打开 ${step.url}`
        break
      case 'click':
        text = `点击【${label}】`
        break
      case 'input':
        text = `在【${label}】中填写：${step.value}`
        break
      case 'select':
        text = `在【${label}】中选择：${step.value}`
        break
      case 'key':
        text = `在【${label || '页面'}】上按 ${step.key}`
        break
      case 'hover':
        text = `悬停【${label}】`
        break
      case 'scroll':
        text = `滚动页面`
        break
      case 'switchTab':
        text = `切换到标签页 ${(step.index || 0) + 1}`
        break
      case 'openTab':
        text = `打开新标签页${step.url ? ` ${step.url}` : ''}`
        break
      case 'closeTab':
        text = `关闭标签页 ${(step.index || 0) + 1}`
        break
      case 'dialog':
        text = `${step.action === 'accept' ? '确认' : '关闭'}对话框`
        break
      case 'upload':
        text = `上传文件到【${label}】`
        break
      case 'wait':
        text = `等待页面稳定`
        break
      case 'assert':
        text = `断言【${label}】`
        break
      case 'extract':
        text = `提取【${label}】`
        break
      default:
        text = step.kind || '未知操作'
    }
    return step.page?.index > 0 ? `[Tab ${step.page.index + 1}] ${text}` : text
  }

  /**
   * Flow 步骤 → 明细对象（type/target/value/tab/url），是 stepDetailText 的
   * 结构化版本；无对应字段的值以空串占位，保证键齐全。
   * @param {object} step Flow 步骤对象
   * @returns {{type: string, target: string, value: string, tab: number, url: string}} 明细对象
   */
  function flowStepToDetail(step) {
    return {
      type: step.kind,
      target: elementLabel(step),
      value: step.value || step.key || step.url || '',
      tab: step.page?.index > 0 ? step.page.index + 1 : 1,
      url: step.url || '',
    }
  }

  /**
   * URL → 分组名用的短标签（主机名 + 非根路径）；无法解析的输入去掉协议头与
   * 尾斜杠后原样显示。
   * @param {string} url 页面地址
   * @returns {string} 短标签；空输入为空串
   */
  function urlLabel(url) {
    if (!url) return ''
    try {
      const parsed = new URL(url)
      return `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`
    } catch {
      return url.replace(/^https?:\/\//, '').replace(/\/$/, '')
    }
  }

  /**
   * 在每个标签页内按 URL 分组；切换离开后再返回相同标签页/URL 时，可形成新的节点。
   * @param {Array<object>} steps Flow 步骤列表
   * @returns {Array<{id: string, name: string, count: number, tab?: number, url?: string, key?: string}>} 连续分组；无步骤时返回单个占位组
   */
  function buildGroupsFromSteps(steps) {
    // 按页面索引分别追踪最近的 URL。若中间执行过其他步骤后才返回原标签页/URL，
    // 则开始一个新的连续分组。
    const groups = []
    let current = null
    let currentTab = 0
    const currentUrlByTab = new Map()
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]
      const tab = step.page?.index ?? 0
      if ((step.kind === 'navigate' || step.kind === 'openTab') && step.url) {
        currentUrlByTab.set(tab, step.url)
      }
      const url = currentUrlByTab.get(tab) || ''
      const key = `${tab}\n${url}`
      if (!current || current.key !== key) {
        if (current && current.count > 0) groups.push(current)
        currentTab = tab
        current = {
          id: 'group-' + (++appState.processGroupSequence),
          name: url ? `Tab ${tab + 1} · ${urlLabel(url)}` : `Tab ${tab + 1}`,
          count: 0,
          tab,
          url,
          key,
        }
      }
      current.count++
    }
    if (current && current.count > 0) groups.push(current)
    return groups.length ? groups : [{ id: 'group-1', name: '操作步骤', count: steps.length }]
  }

  /**
   * Process 画布与 Instruction 行的步骤标签：优先用户/Refine 写入的 label，
   * 否则按 kind 与目标合成；condition 步骤显示断言与是/否分支目标名。
   * @param {object} step Flow 步骤对象
   * @param {number} index 步骤下标（缺目标时的兜底序号）
   * @param {Array<object>} [groups=[]] 分组列表（condition 标签需要在全 Flow 范围内查分支目标）
   * @returns {string} 步骤标签
   */
  function processStepLabel(step, index, groups = []) {
    const target =
      step.target?.description ||
      step.target?.candidates?.[0]?.value?.name ||
      step.target?.candidates?.[0]?.value ||
      "";
    if (step.label?.trim()) return step.label.trim();
    const kindText = STEP_KIND_TEXT[step.kind] || step.kind;
    if (step.kind === "input" || step.kind === "select")
      return `${kindText} · ${target || "字段"}`;
    if (step.kind === "click" || step.kind === "hover")
      return `${kindText} · ${target || `步骤 ${index + 1}`}`;
    if (step.kind === "navigate") return `${kindText} · ${step.url}`;
    if (step.kind === "openTab") return `${kindText}${step.url ? ` · ${step.url}` : ""}`;
    if (step.kind === "switchTab") return `${kindText} ${step.index + 1}`;
    if (step.kind === "wait") {
      if (step.condition === "timeout") return `${kindText} · ${step.ms ?? 1000} 毫秒`;
      if (step.condition === "userOperation") return `${kindText} · 用户操作`;
      if (step.condition === "networkIdle") return `${kindText} · 网络空闲`;
      return `${kindText} · 元素出现${target ? ` · ${target}` : ""}`;
    }
    if (step.kind === "condition") {
      const flatSteps = executableFlowSteps(groups.flatMap((group) => group.steps || []));
      /**
       * 分支目标 id → 目标步骤的 label；找不到（如顺序继续）回退 id 或固定文案。
       * @param {string} id 目标步骤 id
       * @returns {string} 展示名
       */
      const name = (id) =>
        flatSteps.find((candidate) => candidate.id === id)?.label?.trim() ||
        id ||
        "顺序继续";
      return `${kindText} · ${step.assertion.kind} · 是 → ${name(step.trueStepId)} · 否 → ${name(step.falseStepId)}`;
    }
    return `${kindText}${target ? ` · ${target}` : ""}`;
  }

  /**
   * 深度查找分组（嵌套任意层级）。被 Process 编辑（重命名 / targetSystem
   * 标签）、shared-ui/step-editor（手动步骤与 Instruction 系统 chip）共用。
   * @param {Array<object>} steps 步骤树（顶层列表）
   * @param {string} groupId 目标组 id
   * @returns {object|null} 组步骤对象；找不到为 null
   */
  function findGroupDeep(steps, groupId) {
    for (const step of steps || []) {
      if (step?.kind !== "group") continue;
      if (step.id === groupId) return step;
      const found = findGroupDeep(step.steps, groupId);
      if (found) return found;
    }
    return null;
  }

  /**
   * 为 Flow 取下一个未占用的变量名（prefix_1、prefix_2…）。手动步骤与
   * Reference 附件变量命名共用。
   * @param {{ variables?: Array<{ name: string }> }} flow Flow 对象
   * @param {string} prefix 变量名前缀
   * @returns {string} 未占用的变量名
   */
  function nextFlowVariableName(flow, prefix) {
    const names = new Set((flow.variables || []).map((variable) => variable.name));
    let index = 1;
    while (names.has(`${prefix}_${index}`)) index++;
    return `${prefix}_${index}`;
  }

  UI.workspace = UI.workspace || {};
  UI.workspace.stepFormat = {
    STEP_KIND_TEXT,
    stepDetailText,
    ensureStepDetails,
    executableFlowSteps,
    elementLabel,
    flowStepToText,
    flowStepToDetail,
    urlLabel,
    buildGroupsFromSteps,
    processStepLabel,
    findGroupDeep,
    nextFlowVariableName,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
