"use strict";
/*
 * FlowLink 渲染器侧的界面控制器（拆分进行中的过渡文件）。
 *
 * 渲染层正按功能区迁往 window.FlowLinkUI 命名空间模块：core/、host/、shared-ui/、
 * workspace/、tasks/、recording/ 已迁出；panels/*（Process、Instruction、Reference、
 * Metric、Test、Record）与 ai/ 仍留在本文件内，随后续任务逐个迁出，入口收口时由 boot.js
 * 接替。本文件还保留尚未迁出功能区的顶层事件绑定、结果页签的注册，以及对已迁出符号的
 * 过渡期别名（见下方"过渡期桥接"）。
 *
 * 界面只在 Electron 宿主内运行：宿主能力一律经 UI.host 调用，preload 不可用时宿主操作
 * 抛出"宿主未注册"。observed 界面状态应与已持久化的 Flow 数据分开。
 */

// ---- 过渡期桥接（渲染层拆分进行中；入口收口时随 app.js 整块删除）----
// 已迁出到 FlowLinkUI 模块的符号在 app.js 内仍按原名引用，调用点随所在函数迁出时
// 改为 UI.require。可变状态只取持有它的对象（appState），不按值取别名。
const UI = window.FlowLinkUI;
const host = UI.host;
const appState = UI.core.state.appState;
const recordingSession = UI.core.state.recordingSession;
const currentAssistantItem = UI.core.state.currentAssistantItem;
const $ = UI.core.dom.byId;
const rowTemplate = UI.core.dom.rowTemplate;
const escapeHTML = UI.core.dom.escapeHTML;
const setIconHidden = UI.core.dom.setIconHidden;
const showFlowlinkNotice = UI.sharedUi.notifications.showFlowlinkNotice;
const showProcessGroupDialog = UI.sharedUi.dialogs.showProcessGroupDialog;
const showWorkspaceNotice = UI.sharedUi.dialogs.showWorkspaceNotice;
const confirmWorkspaceAction = UI.sharedUi.dialogs.confirmWorkspaceAction;
const bindStepEditor = UI.sharedUi.stepEditor.bindStepEditor;
const showManualStepEditor = UI.sharedUi.stepEditor.showManualStepEditor;
const genericGroupIcon = UI.sharedUi.icons.genericGroupIcon;
const groupFaviconUrl = UI.sharedUi.icons.groupFaviconUrl;
const STEP_KIND_TEXT = UI.workspace.stepFormat.STEP_KIND_TEXT;
const stepDetailText = UI.workspace.stepFormat.stepDetailText;
const ensureStepDetails = UI.workspace.stepFormat.ensureStepDetails;
const executableFlowSteps = UI.workspace.stepFormat.executableFlowSteps;
const buildGroupsFromSteps = UI.workspace.stepFormat.buildGroupsFromSteps;
const processStepLabel = UI.workspace.stepFormat.processStepLabel;
const renderRecordingWorkspace = UI.workspace.layout.renderRecordingWorkspace;
const renderSummaryWorkspace = UI.workspace.layout.renderSummaryWorkspace;
const bindAssistantResize = UI.workspace.layout.bindAssistantResize;
const render = UI.tasks.taskList.render;
const beginGroupRecording = UI.recording.groupRecording.beginGroupRecording;
// Process 图数据层：graph 目录五个文件共享的聚合命名空间（原 window.FlowGraph）。
const FlowGraph = UI.panels.process.graph;
// ---- 过渡期桥接结束 ----

function testStepLabel(step, index) {
  if (!step) return `Step ${index + 1}`;
  if (step.label?.trim()) return step.label.trim();
  if (step.text?.trim()) return step.text.trim();
  const kindText = STEP_KIND_TEXT[step.kind] || step.kind || "操作";
  const target = step.target?.candidates?.[0]?.value;
  const targetText =
    typeof target === "string" ? target : target?.name || target?.role || "";
  const extra = step.url ? step.url : step.value || targetText || "";
  return `${kindText}${extra ? ` · ${String(extra).replace(/^(?:https?:\/\/)/, "")}` : ""}`;
}

function testStepNode(step, index, result) {
  const status = result?.status || "pending";
  const label =
    status === "pass"
      ? "Passed"
      : status === "fail"
        ? "Failed"
        : status === "running"
          ? "Running"
          : status === "skip"
            ? "Skipped"
            : "Pending";
  const node = rowTemplate("testStepTemplate").cloneNode(true);
  node.classList.add("status-" + status);
  const icon = node.querySelector(".test-step-icon");
  icon.classList.add("status-" + status);
  icon.setAttribute("aria-label", label);
  icon.querySelectorAll("[data-status-icon]").forEach((svg) => {
    setIconHidden(svg, svg.dataset.statusIcon !== status);
  });
  node.querySelector(".test-step-name").textContent =
    typeof step === "string" ? step : testStepLabel(step, index);
  const aiBadge = node.querySelector(".test-step-ai");
  if (aiBadge) aiBadge.hidden = !result?.ai;
  node.querySelector(".test-step-status").textContent = label;
  const error = node.querySelector(".test-step-error");
  error.hidden = !result?.error?.message;
  if (result?.error?.message) error.textContent = result.error.message;
  return node;
}

function resetTestExecutionStatus(item) {
  if (!item) return;
  const steps = item.testFlowSteps?.length
    ? item.testFlowSteps
    : item.steps || [];
  item.testRunning = false;
  item.testResults = steps.map(() => ({ status: "pending" }));
}

/**
 * Test 进度列表按组分节：与 Process 图上的组一一对应。
 * 分组依据 flattenedStepId 前缀（顶层组 id；无前缀的连续裸步骤归入"未分组"节）；
 * 名称/编号优先取 ensureProcessGroups 视图（processFlow 已加载时）。
 */
function testProgressGroups(item) {
  const steps = item.testFlowSteps?.length
    ? item.testFlowSteps
    : item.steps || [];
  const labelById = new Map();
  if (item.processFlow) {
    for (const group of ensureProcessGroups(item)) labelById.set(group.id, group);
  }
  const sections = [];
  let current = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const flatId = step?.flattenedStepId || step?.id || String(i);
    const groupId = flatId.includes("/") ? flatId.split("/")[0] : "";
    const key = groupId || "__ungrouped__";
    if (!current || current.key !== key) {
      const view = labelById.get(groupId);
      current = {
        key,
        rows: [],
        number: view?.number || "",
        name: view?.name || groupId || "未分组步骤",
      };
      sections.push(current);
    }
    current.rows.push({ step, index: i, result: (item.testResults || [])[i] });
  }
  return sections;
}

/** 组节聚合状态：fail > running > pass > 全跳过（分支未走） > pending */
function testGroupStatus(rows) {
  let fail = false;
  let running = false;
  let pass = false;
  let skipped = 0;
  for (const row of rows) {
    const status = row.result?.status || "pending";
    if (status === "fail") fail = true;
    else if (status === "running") running = true;
    else if (status === "pass") pass = true;
    else if (status === "skip") skipped++;
  }
  if (fail) return "fail";
  if (running) return "running";
  if (pass) return "pass";
  if (rows.length && skipped === rows.length) return "skipped";
  return "pending";
}

// ---- 结果页签注册（过渡期：各页签面板仍在本文件，迁出到 panels/<页签>/ 时注册语句随之迁走）----
UI.workspace.tabs.register({ id: "Process", fill: fillProcessPanel });
UI.workspace.tabs.register({ id: "Instruction", fill: fillInstructionPanel });
UI.workspace.tabs.register({ id: "Reference", fill: fillReferencePanel });
UI.workspace.tabs.register({ id: "Metric", fill: fillMetricPanel });
// Test 页签的内容是静态分区，没有填充函数；只在离开或进入时复位执行状态。
UI.workspace.tabs.register({ id: "Test", reset: resetTestExecutionStatus });
UI.workspace.tabs.register({ id: "Record", fill: fillRecordPanel });

/** Process 图：来源配色（多来源时按 meta.sourceFlows 顺序取色） */
const PROCESS_SOURCE_COLORS = [
  "#00884a",
  "#1e60c7",
  "#c77c1e",
  "#7a4fc9",
  "#0f8a8a",
];

/** 图节点 → 渲染视图：真实组走 ensureProcessGroups 视图（切分卡经 groupId 指回原组）；
 * 未分组伪组与下钻步骤卡现做（步骤卡的 heading 由调用方按编号映射补码）。 */
function graphNodeView(node, entries, viewByGroupId) {
  if (node.type === "group") return viewByGroupId.get(node.groupId || node.id) || null;
  if (node.type === "ungrouped" || node.type === "step") {
    const flowSteps = [];
    for (let i = node.firstIndex; i < node.lastIndex; i++)
      flowSteps.push(entries[i]?.step);
    return {
      id: node.id,
      name: node.label || "未分组步骤",
      label: node.label || "未分组步骤",
      index: -1,
      start: node.firstIndex,
      count: flowSteps.length,
      number: "—",
      numbering: null,
      tab: 1,
      url: "",
      flowSteps,
      branchEntries: [],
      steps: flowSteps.map((step, i) => processStepLabel(step, i)),
    };
  }
  return null;
}

/** 组卡聚合状态：有失败=红 / 全跳过=灰 / 有通过或运行中=绿，其余不描边 */
function graphNodeResultStatus(node, entries, resultByStepId) {
  let pass = false;
  let fail = false;
  let running = false;
  let seen = 0;
  let skipped = 0;
  for (let i = node.firstIndex; i < node.lastIndex; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const result = resultByStepId.get(entry.flattenedStepId);
    if (!result || !result.status || result.status === "pending") continue;
    seen++;
    if (result.status === "fail") fail = true;
    else if (result.status === "running") running = true;
    else if (result.status === "skip") skipped++;
    else pass = true;
  }
  if (!seen) return "";
  if (fail) return "fail";
  if (running || pass) return "pass";
  if (skipped) return "skip";
  return "";
}

/** 边目标是否"被进入"（有任一步骤 pass/fail/running）；哨节点由调用方特判 */
function graphNodeEntered(node, entries, resultByStepId) {
  for (let i = node.firstIndex; i < node.lastIndex; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const result = resultByStepId.get(entry.flattenedStepId);
    if (result && (result.status === "pass" || result.status === "fail" || result.status === "running"))
      return true;
  }
  return false;
}

/* ============================================================
 * Process 画布 X6 引擎层（refactor-process-canvas-x6）
 *
 * X6 经 dist/renderer-vendor.js 以 window.__flowlinkX6 进入（与 dagre 同模式），
 * 数据层 panels/process/graph/*（flattenFlowSteps/buildGraph/layoutGraph）不变，
 * X6 只消费其节点/边/坐标产出。渲染映射：
 * - 组卡/未分组伪组卡/Start/End 哨/菱形判定 = X6 HTML 节点（foreignObject
 *   承载既有卡片 DOM/CSS；builder 是 data 的纯函数 → 主画布与小地图各自实例化）；
 * - 卡片尺寸仍在布局前实测（隐藏量测宿主），layoutGraph(measure) 机制不变；
 * - 边 = 显式端点 + dagre 折线 vertices + 自定义连接器（回跳/同层为右侧外弓
 *   贝塞尔，与旧 SVG 边层同公式），不用 X6 自动路由；样式与是/否标签走 attrs；
 * - pan/zoom/fit 由 X6 变换引擎承担（translate/zoomTo 矩阵替换手写 world
 *   transform），事件接线保持既有手势（空白拖拽平移、滚轮光标缩放、按钮/键盘）。
 * ============================================================ */

/** 边样式（实线；走过加粗高亮、未走淡化 —— 与旧 .process-edge* CSS 同色值） */
const PROCESS_EDGE_STYLE = {
  base: { stroke: "#7d8a92", width: 1.6, marker: "#7d8a92" },
  taken: { stroke: "#00884a", width: 2.4, marker: "#00884a" },
  dim: { stroke: "#c3cbd1", width: 1.2, marker: "#c3cbd1" },
};

let processX6Ready = false;
function ensureProcessX6() {
  if (processX6Ready) return true;
  const X6 = window.__flowlinkX6;
  if (!X6 || !X6.Graph || !(X6.Shape && X6.Shape.HTML)) return false;
  X6.Shape.HTML.register({
    shape: "flow-card",
    html: (cell) => buildFlowCardElement(cell.getData()),
  });
  X6.Shape.HTML.register({
    shape: "flow-card-container",
    html: (cell) => buildFlowContainerElement(cell.getData()),
  });
  X6.Shape.HTML.register({
    shape: "flow-sentinel",
    html: (cell) => buildFlowSentinelElement(cell.getData()),
  });
  X6.Shape.HTML.register({
    shape: "flow-decision",
    html: (cell) => buildFlowDecisionElement(cell.getData()),
  });
  X6.Shape.HTML.register({
    shape: "flow-lane-task",
    html: (cell) => buildLaneTaskElement(cell.getData()),
  });
  X6.Shape.HTML.register({
    shape: "flow-lane-label",
    html: (cell) => buildLaneLabelElement(cell.getData()),
  });
  // 回跳/同层边：与旧 SVG 实现同公式的外弓贝塞尔（控制点向右偏 bow）。
  X6.Graph.registerConnector(
    "flow-bow",
    (sourcePoint, targetPoint, routePoints, options) => {
      const bow = options.bow || 72;
      const x1 = sourcePoint.x,
        y1 = sourcePoint.y,
        x2 = targetPoint.x,
        y2 = targetPoint.y;
      return `M ${x1} ${y1} C ${x1 + bow} ${y1}, ${x2 + bow} ${y2}, ${x2} ${y2}`;
    },
    true,
  );
  // 无 dagre 路由点的前向边：底部中心 → 顶部中心的近似垂直贝塞尔。
  X6.Graph.registerConnector(
    "flow-curve",
    (sourcePoint, targetPoint) => {
      const sx = sourcePoint.x,
        sy = sourcePoint.y,
        tx = targetPoint.x,
        ty = targetPoint.y;
      const mid = Math.max(24, (ty - sy) * 0.45);
      return `M ${sx} ${sy} C ${sx} ${sy + mid}, ${tx} ${ty - mid}, ${tx} ${ty}`;
    },
    true,
  );
  processX6Ready = true;
  return true;
}

/** 每画布一个 X6 Graph（+ MiniMap）：画布 DOM 来自 recordingLayoutTemplate 克隆，
 * 实例挂在 WeakMap 上，重渲染只重建 cells 不重建引擎。 */
const processCanvasGraphs = new WeakMap();
function ensureProcessCanvasGraph(canvas) {
  const existing = processCanvasGraphs.get(canvas);
  if (existing) return existing;
  const X6 = window.__flowlinkX6;
  const graph = new X6.Graph({
    container: canvas.querySelector(".process-canvas-x6"),
    autoResize: true,
    interacting: false,
    scaling: { min: 0.2, max: 2 },
  });
  const entry = { graph, minimap: null, world: null, viewHandler: null };
  processCanvasGraphs.set(canvas, entry);
  attachProcessMinimap(canvas, entry);
  return entry;
}

/** MiniMap 挂载：对零尺寸宿主初始化会在 zoomToFit 里产出 NaN 矩阵（实测
 * Electron 45），因此只在画布宿主已有尺寸时创建；首次有尺寸的填充时补建。 */
function attachProcessMinimap(canvas, entry) {
  if (entry.minimap) return entry.minimap;
  const host = canvas.querySelector(".process-canvas-x6");
  if (!host || !host.clientWidth || !host.clientHeight) return null;
  const X6 = window.__flowlinkX6;
  entry.minimap = new X6.MiniMap({
    container: canvas.querySelector(".process-minimap"),
    width: 176,
    height: 110,
    padding: 8,
  });
  entry.graph.use(entry.minimap);
  return entry.minimap;
}

/** 隐藏量测宿主：卡片在布局前按真实渲染实测（offsetWidth/Height），
 * 与旧实现「先渲染进 world 再量」同源同 CSS，只是量测场移出可视区。 */
let canvasMeasureHost = null;
function measureCanvasNodeElement(root) {
  if (!canvasMeasureHost) {
    canvasMeasureHost = document.createElement("div");
    canvasMeasureHost.style.cssText =
      "position:absolute;left:-100000px;top:0;width:0;height:0;overflow:visible;pointer-events:none;";
    document.body.appendChild(canvasMeasureHost);
  }
  const inner = root.firstElementChild;
  canvasMeasureHost.appendChild(root);
  const size = inner
    ? { width: inner.offsetWidth, height: inner.offsetHeight }
    : { width: root.offsetWidth, height: root.offsetHeight };
  root.remove();
  return size;
}

/** 组卡 DOM：纯函数按 data 重建（模板克隆），复用既有 .canvas-group 结构/CSS。 */
function buildFlowCardElement(data) {
  const root = document.createElement("div");
  root.className = "flow-node-body";
  const section = rowTemplate("canvasGroupCardTemplate").cloneNode(true);
  section.dataset.canvasGroup = data.groupKey;
  section.classList.toggle("selected", data.selected);
  if (data.stepCard) section.classList.add("is-step-card");
  const icon = section.querySelector(".canvas-group-icon");
  icon.src = groupFaviconUrl(data.url);
  icon.onerror = () => {
    icon.src = genericGroupIcon;
    icon.onerror = null;
  };
  const heading = section.querySelector(".canvas-group-heading");
  heading.dataset.groupSelect = data.groupKey;
  heading.setAttribute("aria-pressed", String(data.selected));
  heading.textContent = data.heading;
  // 分支徽标：该组是某个 condition 的 true/false 目标时说明"何时执行"。
  const branchBadge = section.querySelector(".canvas-group-branch");
  branchBadge.hidden = !data.branchText;
  if (data.branchText) {
    section.classList.add("branch-target");
    branchBadge.textContent = data.branchText;
  }
  // 来源着色（单来源 = 录制原色不动；多来源 = 按来源上色 + 图例）
  if (data.borderColor) {
    section.classList.add("has-source");
    section.style.borderColor = data.borderColor;
  }
  // targetSystem 标签（只读展示；编辑入口在 Instruction 组卡头）
  if (data.targetSystem) {
    const chip = document.createElement("span");
    chip.className = "canvas-group-system";
    chip.textContent = data.targetSystem;
    chip.title = "Target system";
    heading.insertAdjacentElement("afterend", chip);
  }
  // 回放态：组卡结果描边（全过=绿、有失败=红、全跳过=灰）
  if (data.status) section.classList.add("result-" + data.status);
  section.querySelector(".canvas-group-nodes").replaceChildren(
    ...(data.rows.length
      ? data.rows.map((row) => canvasStepNodeFromRow(row))
      : data.stepCard
        ? []
        : [rowTemplate("canvasEmptyStepTemplate").cloneNode(true)]),
  );
  root.appendChild(section);
  return root;
}

/** 卡内步骤行：按行描述重建。徽标表达步骤来源：REFINED 流程的步骤默认
 * Automation（AI 细化生成）、原始录制默认 Manual；manual_ 前缀 id 与显式
 * execution: manual 始终 Manual（execution 的回放语义不受此展示逻辑影响）。
 * 回放态叠加：状态点 + 结果 chip + AI 徽标（运行时数据，允许 JS 生成）。 */
function canvasStepNodeFromRow(row) {
  const step = rowTemplate("canvasStepTemplate").cloneNode(true);
  step.dataset.canvasStepIndex = row.index;
  step.querySelector("[data-step-code]").textContent = row.code;
  step.querySelector("[data-step-text]").textContent = row.text;
  if (row.condition) step.classList.add("condition-step");
  const icon = step.querySelector(".execution-mode-icon");
  icon.setAttribute("aria-label", row.manual ? "Manual" : "Automated");
  icon.title = row.manual ? "Manual" : "Automated";
  setIconHidden(icon.querySelector('[data-mode-icon="automated"]'), row.manual);
  setIconHidden(icon.querySelector('[data-mode-icon="manual"]'), !row.manual);
  const result = row.result;
  if (result && result.status && result.status !== "pending") {
    step.classList.add("status-" + result.status);
    const dot = document.createElement("span");
    dot.className = "canvas-step-dot";
    step.prepend(dot);
    const chip = document.createElement("span");
    chip.className = "canvas-step-chip";
    chip.dataset.chipStatus = result.status;
    chip.textContent =
      result.status === "pass"
        ? "✓"
        : result.status === "fail"
          ? "✗"
          : result.status === "running"
            ? "…"
            : "跳过";
    step.append(chip);
    if (result.ai) {
      const ai = document.createElement("span");
      ai.className = "canvas-step-ai";
      ai.textContent = "AI";
      ai.title = "AI takeover completed this step";
      step.append(ai);
    }
  }
  // Expand 明细行（卡内下一级）：demo 的 canvas-action-list 同款。
  if (row.details?.length) {
    const list = document.createElement("div");
    list.className = "canvas-action-list";
    for (const detail of row.details) {
      const actionRow = document.createElement("div");
      actionRow.className = "canvas-action-row";
      const code = document.createElement("span");
      code.textContent = detail.code || "";
      if (!detail.code) code.hidden = true;
      const body = document.createElement("div");
      body.className = "canvas-action-body";
      body.textContent = detail.text;
      actionRow.append(code, body);
      list.appendChild(actionRow);
    }
    step.append(list);
  }
  return step;
}

/** 容器卡（外层组卡）DOM：头部 + 空内容区——内层组卡/步骤卡是独立 X6 cell，
 * 布局后落在容器边界内（几何包含；本应用节点不可拖拽，无需 X6 embed）。 */
function buildFlowContainerElement(data) {
  const root = document.createElement("div");
  root.className = "flow-node-body";
  const section = rowTemplate("canvasGroupContainerTemplate").cloneNode(true);
  section.dataset.canvasGroup = data.groupKey;
  section.classList.toggle("selected", data.selected);
  const icon = section.querySelector(".canvas-group-icon");
  icon.src = groupFaviconUrl(data.url);
  icon.onerror = () => {
    icon.src = genericGroupIcon;
    icon.onerror = null;
  };
  const heading = section.querySelector(".canvas-group-heading");
  heading.dataset.groupSelect = data.groupKey;
  heading.setAttribute("aria-pressed", String(data.selected));
  heading.textContent = data.heading;
  if (data.targetSystem) {
    const chip = document.createElement("span");
    chip.className = "canvas-group-system";
    chip.textContent = data.targetSystem;
    chip.title = "Target system";
    heading.insertAdjacentElement("afterend", chip);
  }
  const branchBadge = section.querySelector(".canvas-group-branch");
  branchBadge.hidden = !data.branchText;
  if (data.branchText) {
    section.classList.add("branch-target");
    branchBadge.textContent = data.branchText;
  }
  if (data.status) section.classList.add("result-" + data.status);
  root.appendChild(section);
  return root;
}

/** Start/End 哨节点 DOM（.process-sentinel 药丸样式不变）。 */
function buildFlowSentinelElement(data) {
  const root = document.createElement("div");
  root.className = "flow-node-body";
  const sentinel = document.createElement("div");
  sentinel.className = "process-sentinel" + (data.end ? " end" : "");
  sentinel.dataset.sentinelNode = data.id;
  sentinel.textContent = data.label;
  root.appendChild(sentinel);
  return root;
}

/** 菱形判定节点 DOM（.process-decision clip-path 菱形样式不变）。 */
function buildFlowDecisionElement(data) {
  const root = document.createElement("div");
  root.className = "flow-node-body";
  const decision = document.createElement("div");
  decision.className = "process-decision";
  decision.dataset.decisionNode = data.id;
  decision.title = data.label;
  const text = document.createElement("span");
  text.textContent = data.label;
  decision.appendChild(text);
  if (data.status) decision.classList.add("result-" + data.status);
  root.appendChild(decision);
  return root;
}

/** 泳道任务卡 DOM：heading（编号+名称+执行方式）+ Expand 明细行（模板克隆）。 */
function buildLaneTaskElement(data) {
  const root = document.createElement("div");
  root.className = "flow-node-body";
  const section = rowTemplate("swimlaneTaskTemplate").cloneNode(true);
  if (data.groupKey) section.dataset.canvasGroup = data.groupKey;
  section.classList.toggle("selected", Boolean(data.selected));
  if (data.manual) section.classList.add("is-manual");
  if (data.status) section.classList.add("result-" + data.status);
  section.querySelector("[data-task-code]").textContent = data.code;
  section.querySelector("[data-task-text]").textContent = data.label;
  section.title = data.label;
  const icon = section.querySelector(".execution-mode-icon");
  icon.setAttribute("aria-label", data.manual ? "Manual" : "Automated");
  icon.title = data.manual ? "Manual" : "Automated";
  setIconHidden(icon.querySelector('[data-mode-icon="automated"]'), data.manual);
  setIconHidden(icon.querySelector('[data-mode-icon="manual"]'), !data.manual);
  const body = section.querySelector("[data-task-body]");
  if (data.details?.length) {
    body.hidden = false;
    for (const detail of data.details) {
      const row = rowTemplate("swimlaneDetailTemplate").cloneNode(true);
      const rowEl = row.firstElementChild;
      const codeEl = rowEl.querySelector("[data-detail-code]");
      if (detail.code) {
        codeEl.hidden = false;
        codeEl.textContent = detail.code;
      }
      rowEl.querySelector("[data-detail-text]").textContent = detail.text;
      body.appendChild(rowEl);
    }
  }
  root.appendChild(section);
  return root;
}

/** 泳道标签 DOM：列头（lane）与阶段带（band）两种形态。 */
function buildLaneLabelElement(data) {
  const root = document.createElement("div");
  root.className = "flow-node-body";
  const label = rowTemplate(
    data.band ? "swimlaneBandTemplate" : "swimlaneLaneTemplate",
  ).cloneNode(true);
  if (data.band) {
    label.querySelector("[data-band-title]").textContent = data.title;
    label.querySelector("[data-band-name]").textContent = data.name;
    label.title = data.branchLabel
      ? `分支 · ${data.branchLabel}`
      : `${data.title} ${data.name}`.trim();
  } else {
    label.querySelector("[data-lane-name]").textContent = data.name;
    label.title = data.name;
  }
  root.appendChild(label);
  return root;
}

/**
 * X6 边构造（替代旧 SVG 边层 drawProcessGraphEdges）：dagre 坐标已写回节点后
 * 调用，产出 X6 edge 元数据。几何与旧实现逐项对等：
 * - 前向边：起/终点锚定到节点边界（矩形取中心连线交点、判定取菱形顶点），
 *   中间吃 dagre 路由点画折线；标签放在首段中点；
 * - 回跳/同层：从源右缘绕到目标右缘的外弓贝塞尔（自定义连接器）；
 * - 走过的边高亮、未走的边淡化（仅在有回放结果时叠加；标签附"已走/未走"）。
 */
function buildProcessEdgeCells(graph, overlay) {
  const rectBoundary = (node, toward) => {
    const dx = toward.x - node.cx;
    const dy = toward.y - node.cy;
    if (!dx && !dy) return { x: node.cx, y: node.cy + node.height / 2 };
    const scale = Math.min(
      dx ? node.width / 2 / Math.abs(dx) : Infinity,
      dy ? node.height / 2 / Math.abs(dy) : Infinity,
    );
    return { x: node.cx + dx * scale, y: node.cy + dy * scale };
  };
  const decisionVertex = (node, toward) => {
    const dx = toward.x - node.cx;
    const dy = toward.y - node.cy;
    if (Math.abs(dy) >= Math.abs(dx))
      return {
        x: node.cx,
        y: node.cy + (dy >= 0 ? node.height / 2 : -node.height / 2),
      };
    return {
      x: node.cx + (dx >= 0 ? node.width / 2 : -node.width / 2),
      y: node.cy,
    };
  };
  const forwardEdge = (edge, from, to) =>
    Array.isArray(edge.points) &&
    edge.points.length >= 2 &&
    edge.kind !== "back" &&
    to.cy > from.cy;
  // 判断节点两个前向分支的出向分配：横向偏移更大的走侧顶点（右/左），
  // 更垂直的走底顶点；持平则"是"向下、"否"向右。
  const decisionExit = new Map();
  for (const node of graph.nodes) {
    if (node.type !== "decision") continue;
    const out = graph.edges.filter((edge) => {
      if (edge.from !== node.id) return false;
      const target = graph.nodeById.get(edge.to);
      return !!target && forwardEdge(edge, node, target);
    });
    if (out.length !== 2) continue;
    const lateralOf = (edge) =>
      Math.abs((graph.nodeById.get(edge.to)?.cx ?? node.cx) - node.cx);
    const [first, second] = out;
    const lateral =
      lateralOf(first) > lateralOf(second)
        ? first
        : lateralOf(second) > lateralOf(first)
          ? second
          : first.branch === "false"
            ? first
            : second;
    for (const edge of out) {
      if (edge !== lateral) decisionExit.set(edge, "down");
      else {
        const dx = (graph.nodeById.get(edge.to)?.cx ?? node.cx) - node.cx;
        decisionExit.set(edge, dx >= 0 ? "right" : "left");
      }
    }
  }

  const cells = [];
  for (const edge of graph.edges) {
    const from = graph.nodeById.get(edge.from);
    const to = graph.nodeById.get(edge.to);
    if (!from || !to || from.cx === undefined || to.cx === undefined) continue;

    // 回放态：目标被进入 → 高亮；运行结束仍未走 → 淡化
    let styleKey = "base";
    let suffix = "";
    if (overlay.hasResults) {
      const entered =
        to.type === "end"
          ? overlay.runFinished &&
            graphNodeEntered(from, graph.entries, overlay.resultByStepId)
          : graphNodeEntered(to, graph.entries, overlay.resultByStepId);
      if (entered) {
        styleKey = "taken";
        suffix = " · 已走";
      } else if (overlay.runFinished || to.type !== "end") {
        styleKey = "dim";
        suffix = " · 未走";
      }
    }
    const style = PROCESS_EDGE_STYLE[styleKey];

    let connector = { name: "normal" };
    let source;
    let target;
    let vertices = [];
    let labelDistance = 0.5;
    if (forwardEdge(edge, from, to)) {
      const inner = edge.points.slice(1, -1);
      const firstToward = inner[0] || edge.points[edge.points.length - 1];
      const lastToward = inner[inner.length - 1] || edge.points[0];
      let src;
      if (from.type === "decision") {
        const hint = decisionExit.get(edge);
        src =
          hint === "right"
            ? { x: from.cx + from.width / 2, y: from.cy }
            : hint === "left"
              ? { x: from.cx - from.width / 2, y: from.cy }
              : { x: from.cx, y: from.cy + from.height / 2 };
      } else {
        src = rectBoundary(from, firstToward);
      }
      const dst =
        to.type === "decision"
          ? decisionVertex(to, lastToward)
          : rectBoundary(to, lastToward);
      source = src;
      target = dst;
      vertices = inner;
      const after = inner[0] || dst;
      labelDistance = Math.hypot(after.x - src.x, after.y - src.y) / 2;
    } else if (edge.kind === "back" || to.cy <= from.cy) {
      // 回跳/同层：从源右缘绕到目标右缘的外弓虚线（现约定为实线，颜色区分待后续）
      const x1 = from.cx + from.width / 2;
      const y1 = from.cy;
      const x2 = to.cx + to.width / 2;
      const y2 = to.cy;
      const bow = 72 + Math.abs(x1 - x2) * 0.25;
      source = { x: x1, y: y1 };
      target = { x: x2, y: y2 };
      connector = { name: "flow-bow", args: { bow } };
    } else {
      source = { x: from.cx, y: from.cy + from.height / 2 };
      target = { x: to.cx, y: to.cy - to.height / 2 };
      connector = { name: "flow-curve" };
    }

    const cell = {
      shape: "edge",
      zIndex: 0,
      source,
      target,
      vertices,
      connector,
      attrs: {
        line: {
          stroke: style.stroke,
          strokeWidth: style.width,
          fill: "none",
          targetMarker: {
            name: "block",
            size: 7,
            fill: style.marker,
            stroke: style.marker,
          },
        },
      },
    };
    if (edge.label) {
      const no = edge.branch === "false";
      const dim = styleKey === "dim";
      cell.labels = [
        {
          position: { distance: labelDistance },
          attrs: {
            label: {
              text: edge.label + (overlay.hasResults ? suffix : ""),
              fill: dim ? "#98a2a9" : no ? "#8a4b00" : "#005c33",
              fontSize: 11,
              fontWeight: "700",
              textAnchor: "middle",
              textVerticalAnchor: "middle",
              pointerEvents: "none",
            },
            body: {
              fill: "#fff",
              stroke: dim ? "#c3cbd1" : no ? "#c77c1e" : "#00884a",
              strokeWidth: 1,
              rx: 8,
              ry: 8,
              ref: "label",
              refWidth: 1,
              refHeight: 1,
            },
          },
        },
      ];
    }
    cells.push(cell);
  }
  return cells;
}

/* ============================================================
 * Process 双视图（add-swimlane-and-level-views）：
 * view = flow | swimlane、level = 1..最深组级、expanded = Expand 开关、
 * drill = 下钻组链 —— 四者均为 UI 状态（挂 item，不落盘、不进 Flow JSON）。
 * 级别切换器 = 编号图例位置的可点击段（枚举 Flow 实际深度；扁平数据隐藏
 * L1、默认「下一级」）；双击分组卡下钻一级，面包屑返回；视图切换重置下钻。
 * ============================================================ */

/** 递归数叶步骤（组的扁平跨度；与 graph/flatten.js 的 countExecutable 同义）。 */
function countFlowLeaves(list) {
  let n = 0;
  for (const step of list || []) {
    if (step && step.kind === "group") n += countFlowLeaves(step.steps);
    else n += 1;
  }
  return n;
}

/** Process 视图状态解析（含下钻链守卫：任一 hop 失效即重置）。 */
function resolveProcessViewState(item, flow) {
  const view = item?.processView === "swimlane" ? "swimlane" : "flow";
  const expanded = Boolean(item?.processExpanded);
  const steps = Array.isArray(flow?.steps) ? flow.steps : null;
  const depth = steps ? FlowGraph.groupDepthOf(steps) : 0;
  // 级别段：枚举实际组级深度；扁平数据（depth ≤ 1）隐藏 L1、默认「下一级」
  //（与全量视图等价），段标注 01-01_Task。
  const segments =
    depth <= 1
      ? [{ level: 1, code: "01-01", name: "Task", flat: true }]
      : Array.from({ length: depth }, (_, i) => ({
          level: i + 1,
          code: "01" + "-01".repeat(i),
          name:
            i === 0
              ? "Activity"
              : i === 1
                ? "Task"
                : i === 2
                  ? "Action"
                  : `Level ${i + 1}`,
        }));
  const maxLevel = Math.max(1, depth);
  // 默认级别 = L1 业务总览（嵌套数据先看 Activity 粒度，符合分级查看初衷）；
  // 扁平数据 maxLevel=1，默认即步骤明细，与旧行为一致。
  const level = Math.min(
    Math.max(Number.isFinite(item?.processLevel) ? item.processLevel : 1, 1),
    maxLevel,
  );
  let drill =
    view === "flow" && Array.isArray(item?.processDrill) ? [...item.processDrill] : [];
  const hops = [];
  let node = steps;
  for (const groupId of drill) {
    const found =
      Array.isArray(node) &&
      node.find((step) => step && step.kind === "group" && step.id === groupId);
    if (!found) break;
    hops.push(found);
    node = found.steps;
  }
  if (hops.length !== drill.length) drill = drill.slice(0, hops.length);
  if (item) item.processDrill = drill;
  const numbering = flow ? FlowGraph.numberingOf(flow) : null;
  return {
    view,
    expanded,
    level,
    maxLevel,
    segments,
    drill,
    drillHops: hops,
    drillTarget: hops.length ? hops[hops.length - 1] : null,
    numbering,
  };
}

/** 工具栏填充：视图菜单 radio 态、Expand 开关、级别切换器段、下钻面包屑。 */
function fillProcessToolbar(canvas, item, state) {
  const swim = state.view === "swimlane";
  const viewLabel = canvas.querySelector("[data-process-view-label]");
  if (viewLabel) viewLabel.textContent = swim ? "Swimlane" : "Flow";
  const menu = canvas.querySelector(".process-view-menu");
  if (menu) {
    menu.hidden = true;
    menu.querySelectorAll("[data-process-view]").forEach((button) => {
      button.setAttribute(
        "aria-checked",
        String(button.dataset.processView === state.view),
      );
    });
    canvas
      .querySelector("[data-process-menu]")
      ?.setAttribute("aria-expanded", "false");
  }
  const expandBtn = canvas.querySelector("[data-process-expand]");
  if (expandBtn) {
    expandBtn.setAttribute("aria-expanded", String(state.expanded));
    expandBtn.title = state.expanded ? "Collapse action" : "Expand action";
    const label = expandBtn.querySelector("[data-process-expand-label]");
    if (label) label.textContent = state.expanded ? "Collapse" : "Expand";
    expandBtn
      .querySelector(".process-chevron")
      ?.classList.toggle("is-expanded", state.expanded);
  }
  const hierarchy = canvas.querySelector(".process-hierarchy");
  if (hierarchy) {
    hierarchy.hidden = !item?.processFlow;
    hierarchy.classList.toggle("is-legend", swim);
    hierarchy.replaceChildren(
      ...state.segments.map((segment) => {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.processLevel = String(segment.level);
        button.textContent = `${segment.code}_${segment.name}`;
        if (segment.flat) button.title = "扁平数据：当前即为步骤级明细视图";
        else
          button.title = `切换显示粒度：以 ${segment.code}_${segment.name} 层级为卡片主体（层级切换，非组序号）`;
        if (
          !swim &&
          !state.drill.length &&
          state.level === segment.level
        )
          button.setAttribute("aria-current", "true");
        return button;
      }),
    );
  }
  const breadcrumb = canvas.querySelector("[data-process-breadcrumb]");
  if (breadcrumb) {
    if (state.drill.length) {
      breadcrumb.hidden = false;
      breadcrumb.replaceChildren();
      const rootBtn = document.createElement("button");
      rootBtn.type = "button";
      rootBtn.dataset.drillCrumb = "0";
      rootBtn.textContent = "Flow";
      breadcrumb.appendChild(rootBtn);
      state.drillHops.forEach((group, index) => {
        const sep = document.createElement("span");
        sep.className = "process-breadcrumb-sep";
        sep.textContent = "›";
        breadcrumb.appendChild(sep);
        const code = state.numbering?.get(group.id) || group.id;
        const text = `${code} ${group.label || group.id}`;
        if (index === state.drillHops.length - 1) {
          const current = document.createElement("span");
          current.className = "process-breadcrumb-current";
          current.textContent = text;
          breadcrumb.appendChild(current);
        } else {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.dataset.drillCrumb = String(index + 1);
          btn.textContent = text;
          breadcrumb.appendChild(btn);
        }
      });
    } else {
      breadcrumb.hidden = true;
      breadcrumb.replaceChildren();
    }
  }
}

/** 泳道任务卡渲染数据（测量与正式填充共用）。 */
function swimlaneTaskData(task, item, laneEntries, resultByStepId, expanded) {
  const manual =
    task.type === "step" &&
    (task.step?.execution === "manual" ||
      String(task.step?.id || "").startsWith("manual_") ||
      item?.summary !== true);
  let details = null;
  if (expanded) {
    if (task.type === "group" && task.children?.length) {
      details = task.children.map((child) => ({
        code: child.code,
        text: child.label,
      }));
    } else if (task.type === "step") {
      const text = stepDetailText(item, task.firstIndex);
      if (text) details = [{ code: "", text }];
    }
  }
  return {
    groupKey: task.groupKey || "",
    selected: Boolean(task.groupKey && item?.selectedGroup === task.groupKey),
    code: task.code,
    label: task.label,
    manual,
    status: graphNodeResultStatus(task, laneEntries, resultByStepId),
    details,
  };
}

/** 泳道 X6 cells：背景列条 + 列头/阶段带标签 + 任务卡 + Start/End + 顺序/分支边。 */
function buildSwimlaneCells(lane, overlay, item, state) {
  const cells = [];
  const colX = (index) => lane.laneLeft + index * lane.columnWidth;
  const taskById = new Map(lane.tasks.map((task) => [task.id, task]));

  lane.columns.forEach((column, index) => {
    cells.push({
      shape: "rect",
      zIndex: 0,
      x: colX(index),
      y: lane.headerHeight,
      width: lane.columnWidth,
      height: Math.max(0, lane.worldHeight - lane.headerHeight),
      attrs: {
        body: {
          fill: index % 2 ? "#ffffff" : "#f8fbfa",
          stroke: "#e0e7e4",
          strokeWidth: 1,
        },
      },
    });
    cells.push({
      shape: "flow-lane-label",
      zIndex: 2,
      x: colX(index),
      y: 0,
      width: lane.columnWidth,
      height: lane.headerHeight,
      data: { name: column.name },
    });
  });
  for (const band of lane.bands) {
    cells.push({
      shape: "flow-lane-label",
      zIndex: 2,
      x: 8,
      y: band.top,
      width: lane.laneLeft - 16,
      height: Math.max(24, band.bottom - band.top),
      data: {
        band: true,
        title: band.title,
        name: band.name,
        branchLabel: band.branchLabel,
      },
    });
  }
  for (const task of lane.tasks) {
    cells.push({
      shape: "flow-lane-task",
      zIndex: 2,
      x: task.x,
      y: task.y,
      width: task.width,
      height: task.height,
      data: swimlaneTaskData(
        task,
        item,
        lane.entries,
        overlay.resultByStepId,
        state.expanded,
      ),
    });
  }

  const edgeStyleOf = (toTask) => {
    if (!overlay.hasResults) return PROCESS_EDGE_STYLE.base;
    const entered = graphNodeEntered(toTask, lane.entries, overlay.resultByStepId);
    return entered ? PROCESS_EDGE_STYLE.taken : PROCESS_EDGE_STYLE.dim;
  };
  const pushLaneEdge = (source, target, label, branch, style, vertices, connector) => {
    const cell = {
      shape: "edge",
      zIndex: 1,
      source,
      target,
      vertices: vertices || [],
      connector: connector || { name: "normal" },
      attrs: {
        line: {
          stroke: style.stroke,
          strokeWidth: style.width,
          fill: "none",
          targetMarker: {
            name: "block",
            size: 7,
            fill: style.marker,
            stroke: style.marker,
          },
        },
      },
    };
    if (label) {
      const no = branch === "false";
      const dim = style === PROCESS_EDGE_STYLE.dim;
      cell.labels = [
        {
          attrs: {
            label: {
              text: label,
              fill: dim ? "#98a2a9" : no ? "#8a4b00" : "#005c33",
              fontSize: 11,
              fontWeight: "700",
              textAnchor: "middle",
              textVerticalAnchor: "middle",
              pointerEvents: "none",
            },
            body: {
              fill: "#fff",
              stroke: dim ? "#c3cbd1" : no ? "#c77c1e" : "#00884a",
              strokeWidth: 1,
              rx: 8,
              ry: 8,
              ref: "label",
              refWidth: 1,
              refHeight: 1,
            },
          },
        },
      ];
    }
    cells.push(cell);
  };
  const laneEdge = (from, to, label, branch) => {
    const style = edgeStyleOf(to);
    const bottomOf = (task) => ({ x: task.x + task.width / 2, y: task.y + task.height });
    const topOf = (task) => ({ x: task.x + task.width / 2, y: task.y });
    const source = bottomOf(from);
    const target = topOf(to);
    if (target.y > source.y) {
      const mid = source.y + Math.max(20, (target.y - source.y) / 2);
      pushLaneEdge(source, target, label, branch, style, [
        { x: source.x, y: mid },
        { x: target.x, y: mid },
      ]);
    } else {
      // 回跳：从源右缘绕到目标右缘的外弓（与 Flow 视图回跳边同形态）
      const bow = 72 + Math.abs(source.x - target.x) * 0.25;
      pushLaneEdge(
        { x: from.x + from.width, y: from.y + from.height / 2 },
        { x: to.x + to.width, y: to.y + to.height / 2 },
        label,
        branch,
        style,
        null,
        { name: "flow-bow", args: { bow } },
      );
    }
  };
  for (const edge of lane.edges) {
    const from = taskById.get(edge.from);
    const to = taskById.get(edge.to);
    if (from && to) laneEdge(from, to, edge.label, edge.branch);
  }
  const ordered = [...lane.tasks].sort((a, b) => a.firstIndex - b.firstIndex);
  if (ordered.length) {
    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    const startStyle = overlay.hasResults
      ? graphNodeEntered(first, lane.entries, overlay.resultByStepId)
        ? PROCESS_EDGE_STYLE.taken
        : PROCESS_EDGE_STYLE.dim
      : PROCESS_EDGE_STYLE.base;
    pushLaneEdge(
      { x: lane.start.x, y: lane.start.y + 17 },
      { x: first.x + first.width / 2, y: first.y },
      null,
      null,
      startStyle,
      [{ x: lane.start.x, y: first.y - 24 }],
    );
    const endEntered =
      overlay.hasResults &&
      overlay.runFinished &&
      graphNodeEntered(last, lane.entries, overlay.resultByStepId);
    pushLaneEdge(
      { x: last.x + last.width / 2, y: last.y + last.height },
      { x: lane.end.x, y: lane.end.y - 17 },
      null,
      null,
      endEntered ? PROCESS_EDGE_STYLE.taken : PROCESS_EDGE_STYLE.base,
      [{ x: lane.end.x, y: last.y + last.height + 24 }],
    );
  }
  cells.push({
    shape: "flow-sentinel",
    zIndex: 2,
    x: lane.start.x - 44,
    y: lane.start.y - 17,
    width: 88,
    height: 34,
    data: { id: "__swim_start", end: false, label: "START" },
  });
  cells.push({
    shape: "flow-sentinel",
    zIndex: 2,
    x: lane.end.x - 44,
    y: lane.end.y - 17,
    width: 88,
    height: 34,
    data: { id: "__swim_end", end: true, label: "END" },
  });
  return cells;
}

function fillProcessPanel(panel, item) {
  const canvas = panel.querySelector(".process-canvas");
  canvas.querySelector(".canvas-view-controls").hidden = false;
  canvas.querySelector(".process-status:not(.error)").hidden =
    !item?.processFlowLoading;
  const error = canvas.querySelector(".process-status.error");
  error.hidden = !item?.processFlowError;
  if (item?.processFlowError) error.textContent = item.processFlowError;
  const groups = item ? ensureProcessGroups(item) : [];
  const flow = item?.processFlow;

  // 图模式依赖 dagre + X6（vendor 脚本）：缺失时显示明确错误而非白屏；不提供串行回退。
  const engineReady = Boolean(window.__flowlinkDagre) && ensureProcessX6();
  if ((flow || groups.length) && !engineReady) {
    error.hidden = false;
    error.textContent =
      "Process 流程图引擎未加载（dist/renderer-vendor.js 缺失或未构建）。请先运行 npm run build，再重启应用。";
  }

  // —— 视图状态（flow|swimlane × level × Expand × 下钻链；UI 状态不落盘）——
  const viewState = resolveProcessViewState(item, flow);
  fillProcessToolbar(canvas, item, viewState);

  // 回放态数据源：testResults 与 testFlowSteps 按下标对齐，再按 stepId 建映射
  const resultByStepId = new Map();
  const hasResults =
    !!item?.testFlowSteps?.length && Array.isArray(item.testResults);
  if (hasResults) {
    for (let i = 0; i < item.testFlowSteps.length; i++) {
      const step = item.testFlowSteps[i];
      const result = item.testResults[i];
      if (step?.flattenedStepId && result?.status && result.status !== "pending")
        resultByStepId.set(step.flattenedStepId, result);
    }
  }

  // —— 图模型（真实 Flow；演示数据合成为同构模型走同一渲染管线） ——
  // Flow 视图：下钻时以钻入组的子项为顶层数据（步骤卡 + 判定节点）；
  // 级别视图仅在 level < 最深组级时裁剪（buildGraph 内部裁定，≥ 时与
  // 全量视图等价）。Swimlane 视图不走 dagre 图（见下方泳道分支）。
  const demoFlow =
    !flow && groups.length
      ? {
          steps: groups.map((group) => ({
            kind: "group",
            id: group.id,
            label: group.name,
            steps: group.flowSteps?.length
              ? group.flowSteps
              : Array.from({ length: group.count || 0 }, (_, i) => ({
                  kind: "demo",
                  id: `${group.id}-demo-${i}`,
                })),
          })),
        }
      : null;
  // 下钻视图的全局对位：drill 图的扁平下标/flattenedStepId 是子树相对值，
  // 先在重打标注前捕获「步骤对象 → 全局前缀 id」映射与钻入组的全局起始叶
  // 下标（start 修正后与 buildGraph 扁平序对齐），供明细/状态/行选择换算。
  const globalFlatIdByStep = new Map();
  if (flow && Array.isArray(flow.steps)) {
    for (const entry of FlowGraph.flattenFlowSteps(flow.steps).entries)
      globalFlatIdByStep.set(entry.step, entry.flattenedStepId);
  }
  const drillStart = viewState.drillTarget
    ? (groups.byId?.get(viewState.drillTarget.id)?.start ?? 0)
    : 0;
  const drillBase = viewState.drillTarget ? drillStart : 0;
  let graph = null;
  if (viewState.view === "swimlane") {
    graph = null;
  } else if (flow || demoFlow) {
    if (viewState.drillTarget) {
      graph = FlowGraph.buildGraph(
        { ...flow, steps: viewState.drillTarget.steps },
        { level: 1, stepUnits: true },
      );
    } else {
      graph = FlowGraph.buildGraph(
        flow || demoFlow,
        viewState.level < viewState.maxLevel
          ? { level: viewState.level }
          : undefined,
      );
    }
  }
  if (viewState.drillTarget && graph) {
    // 子树相对扁平 id 重打为全局 id（entry 与步骤对象同步修复），
    // 下游回放状态聚合/行结果/行选择的查找全部回到全局体系。
    for (const entry of graph.entries) {
      const globalId = globalFlatIdByStep.get(entry.step);
      if (globalId) {
        entry.flattenedStepId = globalId;
        entry.step.flattenedStepId = globalId;
      }
    }
  }

  // —— 1. 备节点数据（组卡/容器卡/哨/菱形 → X6 HTML 节点 data；卡片 DOM 复用既有模板） ——
  // viewByGroupId 覆盖全部层级：顶层 + 嵌套组（byId 由 ensureProcessGroups 递归构建）。
  const viewByGroupId = new Map([
    ...groups.map((group) => [group.id, group]),
    ...(groups.byId ? [...groups.byId.entries()] : []),
  ]);

  // 来源着色：多来源时按 sourceFlowId 分配色板下标
  const sourceOrder = [];
  if (graph && flow?.meta?.sourceFlows?.length) {
    for (const node of graph.nodes) {
      if (
        (node.type === "group" || node.type === "ungrouped") &&
        node.sourceFlowId &&
        !sourceOrder.includes(node.sourceFlowId)
      )
        sourceOrder.push(node.sourceFlowId);
    }
  }
  const sourceMetaById = new Map(
    (flow?.meta?.sourceFlows || []).map((source) => [source.flowId, source]),
  );

  const prepared = new Map(); // node.id → { shape, data, size? }
  if (graph) {
    for (const node of graph.nodes) {
      if (node.type === "start" || node.type === "end") {
        prepared.set(node.id, {
          shape: "flow-sentinel",
          data: { id: node.id, end: node.type === "end", label: node.label },
        });
        continue;
      }
      if (node.container) {
        // 容器卡（外层组卡）：只承载头部（编号/名称/URL/targetSystem/分支徽标）；
        // 内层组卡与直接步骤卡是独立 cell，布局后几何上落在容器边界内。
        const view = graphNodeView(node, graph.entries, viewByGroupId);
        if (!view) continue;
        const branchEntries = view.branchEntries || [];
        prepared.set(node.id, {
          shape: "flow-card-container",
          data: {
            groupKey: node.id,
            selected: item.selectedGroup === node.id,
            heading: view.number + " · " + view.name,
            url: view.url,
            targetSystem: node.targetSystem,
            branchText: branchEntries.length
              ? "分支 · " +
                branchEntries
                  .map(
                    (entry) =>
                      `当「${entry.conditionLabel}」为 ${entry.whenTrue ? "是" : "否"} 时执行`,
                  )
                  .join("；")
              : "",
            status: graphNodeResultStatus(node, graph.entries, resultByStepId),
          },
        });
        continue;
      }
      if (node.type === "decision") {
        // 判断节点（菱形）：契约形态的组尾 condition 提取为独立节点，
        // 连接两个出向组；组卡不再重复显示该步骤行。
        prepared.set(node.id, {
          shape: "flow-decision",
          data: {
            id: node.id,
            label: node.label,
            status: graphNodeResultStatus(node, graph.entries, resultByStepId),
          },
        });
        continue;
      }
      const view = graphNodeView(node, graph.entries, viewByGroupId);
      if (!view) continue;
      const groupKey = node.groupId || node.id;
      const branchEntries = view.branchEntries || [];
      // 行区间：卡范围 [firstIndex, lastIndex)（扁平叶下标）映射到直接子项
      //（子项叶跨度与卡范围相交即入选——切分卡只出覆盖段；嵌套子组行显示
      // 子组编号/标签）。步骤卡（下钻视图）不重复出行，Expand 时出一行
      // 说明明细；组行在 Expand 时行下展开下一级明细行。
      const childRows = [];
      if (node.type === "step") {
        if (viewState.expanded) {
          const detailText = stepDetailText(item, node.firstIndex + drillBase);
          if (detailText)
            childRows.push({
              child: node.step,
              childFirst: node.firstIndex,
              text: detailText,
              code: "",
            });
        }
      } else {
        // 下钻视图的 node 区间是子树相对下标：全局 view.start 折算回子树
        // 原点再比（row.index/明细在 rows 映射里已 +drillBase 还原全局）。
        let leaf = (view.start || 0) - drillBase;
        const flowSteps = view.flowSteps || [];
        for (let i = 0; i < flowSteps.length; i++) {
          const child = flowSteps[i];
          if (!child || typeof child !== "object") continue;
          const span =
            child.kind === "group" ? countFlowLeaves(child.steps) : 1;
          const childFirst = leaf;
          const childLast = leaf + span;
          leaf = childLast;
          if (childLast <= node.firstIndex || childFirst >= node.lastIndex)
            continue;
          childRows.push({ child, childFirst, offset: i });
        }
      }
      const colorIndex =
        sourceOrder.length > 1 && node.sourceFlowId
          ? sourceOrder.indexOf(node.sourceFlowId)
          : -1;
      prepared.set(node.id, {
        shape: "flow-card",
        data: {
          groupKey,
          selected: item.selectedGroup === groupKey,
          heading:
            node.type === "step"
              ? (viewState.numbering?.get(node.step?.id) || "—") +
                " · " +
                (node.label || view.name)
              : view.number + " · " + view.name,
          stepCard: node.type === "step",
          url: view.url,
          targetSystem: view.targetSystem || "",
          branchText: branchEntries.length
            ? "分支 · " +
              branchEntries
                .map(
                  (entry) =>
                    `当「${entry.conditionLabel}」为 ${entry.whenTrue ? "是" : "否"} 时执行`,
                )
                .join("；")
            : "",
          borderColor:
            colorIndex >= 0
              ? PROCESS_SOURCE_COLORS[
                  colorIndex % PROCESS_SOURCE_COLORS.length
                ]
              : "",
          status: graphNodeResultStatus(node, graph.entries, resultByStepId),
          rows: childRows.map(({ child, childFirst, offset, text, code }) => {
            let details = null;
            if (viewState.expanded && child && child.kind !== "condition") {
              if (child.kind === "group") {
                const lines = (child.steps || [])
                  .filter((entry) => entry && typeof entry === "object")
                  .map((entry) => ({
                    code: viewState.numbering?.get(entry.id) || "",
                    text: entry.label?.trim() || entry.id,
                  }));
                if (lines.length) details = lines;
              } else {
                const line = stepDetailText(item, childFirst + drillBase);
                if (line) details = [{ code: "", text: line }];
              }
            }
            return {
              index: childFirst + drillBase,
              code:
                code ??
                ((child && viewState.numbering?.get(child.id)) ||
                  view.number +
                    "-" +
                    String((offset ?? 0) + 1).padStart(2, "0")),
              text:
                text ??
                (typeof offset === "number" ? view.steps[offset] : child?.label) ??
                "",
              manual:
                child?.execution === "manual" ||
                String(child?.id || "").startsWith("manual_") ||
                item.summary !== true,
              condition: child?.kind === "condition",
              result: resultByStepId.get(child?.flattenedStepId),
              details,
            };
          }),
        },
      });
    }
  }

  // —— 2/3. 布局与填充：Swimlane 视图走自算网格（buildSwimlane 实测卡高）；
  // Flow 视图走 dagre（隐藏宿主实测卡片尺寸）→ X6 节点/边填充 ——
  const minimapHost = canvas.querySelector(".process-minimap");
  const engine = engineReady ? ensureProcessCanvasGraph(canvas) : null;
  if (engine) {
    if (viewState.view === "swimlane") {
      const laneSource = flow || demoFlow;
      const lane =
        laneSource && laneSource.steps?.length
          ? FlowGraph.buildSwimlane(laneSource, (task) =>
              measureCanvasNodeElement(
                buildLaneTaskElement(
                  swimlaneTaskData(
                    task,
                    item,
                    [],
                    new Map(),
                    viewState.expanded,
                  ),
                ),
              ),
            )
          : null;
      if (lane && lane.tasks.length) {
        minimapHost.hidden = false;
        attachProcessMinimap(canvas, engine);
        engine.graph.fromJSON({
          cells: buildSwimlaneCells(
            lane,
            {
              resultByStepId,
              hasResults,
              runFinished: hasResults && !item?.testRunning,
            },
            item,
            viewState,
          ),
        });
        engine.world = {
          width: Math.max(1, lane.worldWidth),
          height: Math.max(1, lane.worldHeight),
        };
      } else {
        engine.graph.fromJSON({ cells: [] });
        engine.world = null;
        minimapHost.hidden = true;
      }
    } else if (graph && graph.nodes.length) {
      const laid = FlowGraph.layoutGraph(graph, (node) => {
        const entry = prepared.get(node.id);
        if (!entry) return undefined;
        if (!entry.size) {
          const builder =
            entry.shape === "flow-card"
              ? buildFlowCardElement
              : entry.shape === "flow-decision"
                ? buildFlowDecisionElement
                : buildFlowSentinelElement;
          entry.size = measureCanvasNodeElement(builder(entry.data));
        }
        return entry.size;
      });
      if (laid) {
        const cells = [];
        for (const node of graph.nodes) {
          const entry = prepared.get(node.id);
          // 尺寸取布局后的 node.width/height（layoutGraph 对全部节点写尺寸：
          // 组卡/菱形来自实测，哨节点来自 SENTINEL_SIZE——measure 回调只覆盖
          // 组卡/菱形，哨节点 entry 没有 size）。
          if (!entry || node.left === undefined || node.width === undefined)
            continue;
          cells.push({
            shape: entry.shape,
            id: node.id,
            // 容器垫底（0）：边与其同层但后插入画在其上，卡/哨/菱形在最上层。
            zIndex: node.container ? 0 : 1,
            x: node.left,
            y: node.top,
            width: node.width,
            height: node.height,
            data: entry.data,
          });
        }
        // —— 4. 边（含回放态叠加）—— 先亮出小地图容器并确保 MiniMap 已挂载
        //（需宿主有尺寸，NaN 防护见 attachProcessMinimap）再填充 cells。
        cells.push(
          ...buildProcessEdgeCells(graph, {
            resultByStepId,
            hasResults,
            runFinished: hasResults && !item?.testRunning,
          }),
        );
        minimapHost.hidden = false;
        attachProcessMinimap(canvas, engine);
        engine.graph.fromJSON({ cells });
        // 内容尺寸交给 bindProcessMap 的 fit()（与旧 world offset 尺寸同源）
        engine.world = {
          width: Math.max(1, graph.worldWidth),
          height: Math.max(1, graph.worldHeight),
        };
      } else {
        engine.graph.fromJSON({ cells: [] });
        engine.world = null;
        minimapHost.hidden = true;
      }
    } else {
      engine.graph.fromJSON({ cells: [] });
      engine.world = null;
      minimapHost.hidden = true;
    }
  }

  // 来源图例（画布层固定悬浮，不随平移缩放）
  canvas.querySelectorAll(".process-source-legend").forEach((node) => node.remove());
  if (sourceOrder.length > 1) {
    const legend = document.createElement("div");
    legend.className = "process-source-legend";
    for (const flowId of sourceOrder) {
      const meta = sourceMetaById.get(flowId);
      const entry = document.createElement("span");
      entry.className = "process-source-item";
      const swatch = document.createElement("i");
      swatch.className = "process-source-swatch";
      swatch.style.background =
        PROCESS_SOURCE_COLORS[sourceOrder.indexOf(flowId) % PROCESS_SOURCE_COLORS.length];
      entry.appendChild(swatch);
      entry.appendChild(
        document.createTextNode(meta?.title || flowId),
      );
      legend.appendChild(entry);
    }
    canvas.appendChild(legend);
  }

  canvas.querySelectorAll("[data-group-actions]").forEach((node) => node.remove());
  const menu = canvas.querySelector(".canvas-step-menu");
  // 按钮永不「无解释地变灰」：Flow 未加载 / 录制进行中 / 回放运行中都给出原因。
  const flowReady = Boolean(item.processFlow);
  const recordingNow = recordingSession().stage === "recording";
  const playbackActive =
    !!item.testRunning || recordingSession().playbackInFlight === true;
  const editBlockedReason = !flowReady
    ? item.processFlowError
      ? "The recorded Flow could not be loaded for this item."
      : "Loading the recorded Flow…"
    : recordingNow
      ? "Stop the recording to edit steps and groups."
      : playbackActive
        ? "Stop the running replay to edit steps and groups."
        : "";
  for (const [groupIndex, group] of groups.entries()) {
    const actions = rowTemplate("processGroupActionsTemplate").cloneNode(true);
    actions.dataset.groupActions = group.id;
    actions.hidden = item.selectedGroup !== group.id;
    const setEditState = (button, extraReason = "") => {
      // 模板可能隐藏部分操作按钮（当前 Add step / Add after / Rename / Move / Merge
      // 被注释掉）：接线必须容忍按钮缺失。此前在 null.dataset 上直接抛错，会把
      // renderSummaryWorkspace 从 fillProcessPanel 中间打断——bindProcessMap
      // （画布居中/缩放）不再执行、AI 面板不再刷新，后续每次重渲染都在同一点
      // 抛错，整个结果面板表现为卡死。
      if (!button) return;
      const reason = editBlockedReason || extraReason;
      button.disabled = Boolean(reason);
      button.title = reason;
    };
    const addStep = actions.querySelector("[data-group-add-step]");
    if (addStep) addStep.dataset.groupAddStep = group.id;
    setEditState(addStep);
    const addAfter = actions.querySelector("[data-group-add-after]");
    if (addAfter) addAfter.dataset.groupAddAfter = group.id;
    setEditState(addAfter);
    setEditState(actions.querySelector("[data-group-rename]"));
    setEditState(
      actions.querySelector('[data-group-move="up"]'),
      groupIndex === 0 ? "This is already the first group." : "",
    );
    setEditState(
      actions.querySelector('[data-group-move="down"]'),
      groupIndex === groups.length - 1 ? "This is already the last group." : "",
    );
    setEditState(
      actions.querySelector("[data-group-merge]"),
      groupIndex === groups.length - 1 ? "There is no group below to merge into." : "",
    );
    actions.querySelector("[data-group-record]").dataset.groupRecord = group.id;
    actions
      .querySelector('[data-group-insert="before"]')
      .dataset.groupId = group.id;
    actions
      .querySelector('[data-group-insert="after"]')
      .dataset.groupId = group.id;
    actions.querySelector("[data-group-delete]").dataset.groupDelete = group.id;
    canvas.insertBefore(actions, menu);
  }
}

/* ============================================================
 * Instruction：行层自然语言 + 技术抽屉（双层呈现，编辑真落盘）
 *
 * 唯一编辑管线：渲染直接读 processFlow.steps（与 Test/Process 共用
 * FlowGraph.flattenFlowSteps 的展平索引，杜绝索引漂移）；任何字段编辑
 * 改步骤对象后防抖 500ms 经 persistProcessFlow → flow:updateSteps 落盘
 * （主进程 parseFlow 校验 + .bak 备份）。失败时用编辑前快照回滚步骤、
 * 恢复输入框并内联报错。旧的「本地草稿伪 target 重建测试流」路径
 * （rebuildTestFlowFromItem）已删除——改「目标」不再破坏录制证据链。
 * ============================================================ */

/** 按 item.id 隔离的待落盘编辑：taskCode 在编辑时快照（防切换 Flow 后落错任务）；snapshots 供失败回滚。 */
const instructionPending = new Map();

function instructionEditable(item) {
  const state = recordingSession();
  return Boolean(
    item?.processFlow &&
      item.recordingId &&
      state.stage !== "recording" &&
      state.stage !== "preparing" &&
      !item.testRunning &&
      state.playbackInFlight !== true,
  );
}

function instructionStepEntry(item, flatIndex) {
  if (!item?.processFlow?.steps) return null;
  const flat = FlowGraph.flattenFlowSteps(item.processFlow.steps);
  const entry = flat.entries[Number(flatIndex)];
  return entry ? { entry, flat } : null;
}

/** 记录快照后原地变更步骤对象；返回该 item 的待落盘状态（未找到步骤时返回 null）。 */
function mutateInstructionStep(item, flatIndex, field, mutate) {
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return null;
  const { entry } = found;
  const key = entry.flattenedStepId;
  let state = instructionPending.get(item.id);
  if (!state) {
    state = {
      timer: 0,
      taskCode: appState.currentFlow?.code || appState.activeFlowKey,
      snapshots: new Map(),
      fields: new Map(),
    };
    instructionPending.set(item.id, state);
  }
  if (!state.snapshots.has(key))
    state.snapshots.set(key, structuredClone(entry.step));
  mutate(entry.step);
  const edited = state.fields.get(key) || new Set();
  edited.add(field);
  state.fields.set(key, edited);
  return state;
}

function scheduleInstructionPersist(item) {
  const state = instructionPending.get(item.id);
  if (!state) return;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => void flushInstructionEdits(item), 500);
}

async function flushInstructionEdits(item) {
  const state = instructionPending.get(item?.id);
  if (!state) return;
  clearTimeout(state.timer);
  instructionPending.delete(item.id);
  try {
    await persistProcessFlow(item, state.taskCode);
    updateInstructionRowTexts(item);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    item.processFlowError = message;
    // 快照原地写回步骤对象（引用不变，testFlowSteps 等派生持有同一对象）。
    const flat = FlowGraph.flattenFlowSteps(item.processFlow.steps);
    for (const [key, snapshot] of state.snapshots) {
      const entry = flat.entries.find((e) => e.flattenedStepId === key);
      if (!entry) continue;
      for (const name of Object.keys(entry.step)) delete entry.step[name];
      Object.assign(entry.step, snapshot);
    }
    syncProcessFlowPresentation(item);
    void rebuildItemTestFlow(item);
    restoreInstructionRows(item, state, message);
    showFlowlinkNotice("保存步骤修改失败：" + message, "warn");
  }
}

/** 组卡头 targetSystem 标签编辑：chip → 行内输入 → Enter/失焦提交（Esc 取消）。
 * 提交走 saveGroupTargetSystem（flow:updateSteps 校验落盘，失败原地回滚）。 */
function beginGroupSystemEdit(chip, item, groupId) {
  if (!groupId || chip.querySelector("input")) return;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "instruction-group-system-input";
  input.value = item.processFlow ? findGroupDeep(item.processFlow.steps, groupId)?.targetSystem || "" : "";
  input.placeholder = "目标系统（留空清除）";
  chip.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const commit = (apply) => {
    if (done) return;
    done = true;
    const value = input.value;
    restoreChipText(chip, value, apply === false);
    if (apply === false) return;
    void saveGroupTargetSystem(item, groupId, value, chip);
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      commit(false);
    }
  });
  input.addEventListener("blur", () => commit(true));
}

function restoreChipText(chip, value, cancelled) {
  const previous = chip.dataset.systemValue || "";
  const next = cancelled ? previous : value.trim();
  chip.dataset.systemValue = next;
  chip.textContent = next || "＋ 系统";
  chip.classList.toggle("empty", !next);
  chip.title = next ? "目标系统（点击编辑）" : "设置目标系统标签（可选）";
}

/** 深度查找分组（嵌套任意层级）。 */
function findGroupDeep(steps, groupId) {
  for (const step of steps || []) {
    if (step?.kind !== "group") continue;
    if (step.id === groupId) return step;
    const found = findGroupDeep(step.steps, groupId);
    if (found) return found;
  }
  return null;
}

/** 定位分组在其父列表中的位置（嵌套任意层级）：
 * 返回 { group, list, index, parent }（parent = 直接外层组，顶层为 null）。 */
function locateGroup(steps, groupId) {
  const walk = (list, parent) => {
    for (let i = 0; i < (list || []).length; i++) {
      const step = list[i];
      if (step?.kind !== "group") continue;
      if (step.id === groupId) return { group: step, list, index: i, parent };
      const found = walk(step.steps, step);
      if (found) return found;
    }
    return null;
  };
  return walk(steps, null);
}

/** flattenedStepId（l1/l2/step）→ 直接父列表与祖先组链（内层在前、顶层在后）。
 * 返回 { list, chain }；找不到返回 null。 */
function parentListForFlatId(steps, flattenedStepId) {
  const segments = String(flattenedStepId || "").split("/");
  segments.pop();
  let list = steps;
  const chain = [];
  for (const groupId of segments) {
    const next = list.find((s) => s?.kind === "group" && s.id === groupId);
    if (!next) return null;
    chain.push(next);
    list = next.steps;
  }
  return { list, chain };
}

/** targetSystem 落盘：改组对象 → persistProcessFlow（strict 契约校验）；
 * 失败回滚原值并提示。空串 = 清除标签。 */
async function saveGroupTargetSystem(item, groupId, value, chip) {
  const group = findGroupDeep(item.processFlow?.steps || [], groupId);
  if (!group) return;
  const trimmed = value.trim();
  const before = group.targetSystem;
  if (trimmed) group.targetSystem = trimmed;
  else delete group.targetSystem;
  try {
    await flushInstructionEdits(item);
    await persistProcessFlow(item);
    chip.dataset.systemValue = trimmed;
    showFlowlinkNotice(trimmed ? `目标系统标签已保存：${trimmed}` : "目标系统标签已清除");
  } catch (error) {
    if (before === undefined) delete group.targetSystem;
    else group.targetSystem = before;
    restoreChipText(chip, String(before ?? ""), false);
    showFlowlinkNotice(
      "保存目标系统标签失败：" + (error instanceof Error ? error.message : String(error)),
      "warn",
    );
  }
}

function flushAllInstructionEdits() {
  const state = recordingSession();
  for (const id of [...instructionPending.keys()]) {
    const item = state.items.find((entry) => entry.id === id);
    if (item) void flushInstructionEdits(item);
    else instructionPending.delete(id);
  }
}
window.addEventListener("beforeunload", flushAllInstructionEdits);

/** 落盘成功后原地刷新行文本（不整页重渲染，避免打断正在进行的输入）。 */
function updateInstructionRowTexts(item) {
  if (currentAssistantItem() !== item || item.resultTab !== "Instruction") return;
  const panel = $("summaryResultPanel");
  if (!panel) return;
  const flat = FlowGraph.flattenFlowSteps(item.processFlow?.steps || []);
  const groups = ensureProcessGroups(item);
  panel.querySelectorAll(".instruction-step").forEach((row) => {
    const entry = flat.entries[Number(row.dataset.stepIndex)];
    if (!entry) return;
    row.querySelector(".step-row-text").textContent = processStepLabel(
      entry.step,
      entry.index,
      groups,
    );
    row.classList.remove("is-dirty");
    const error = row.querySelector(".instruction-step-error");
    if (error) {
      error.hidden = true;
      error.textContent = "";
    }
  });
}

/** 落盘失败后：恢复受影响行的文本与抽屉输入框，并显示行内错误。 */
function restoreInstructionRows(item, state, message) {
  if (currentAssistantItem() !== item || item.resultTab !== "Instruction") return;
  const panel = $("summaryResultPanel");
  if (!panel) return;
  const flat = FlowGraph.flattenFlowSteps(item.processFlow.steps);
  const groups = ensureProcessGroups(item);
  for (const key of state.fields.keys()) {
    const index = flat.entries.find((e) => e.flattenedStepId === key)?.index;
    if (index === undefined) continue;
    const row = panel.querySelector(
      `.instruction-step[data-step-index="${index}"]`,
    );
    const entry = flat.entries[index];
    if (!row || !entry) continue;
    row.querySelector(".step-row-text").textContent = processStepLabel(
      entry.step,
      index,
      groups,
    );
    row.classList.remove("is-dirty");
    const fields = row.querySelector(".step-detail-fields");
    if (fields.dataset.built)
      renderInstructionDrawer(fields, item, entry, flat);
    showInstructionRowError(row, "保存失败，已还原编辑前内容：" + message);
  }
}

function showInstructionRowError(row, message) {
  const error = row?.querySelector(".instruction-step-error");
  if (!error) return;
  error.hidden = false;
  error.textContent = message;
}

/** 输入事件入口：把输入框的值写入步骤对象并安排防抖落盘。 */
function applyInstructionFieldEdit(input) {
  const row = input.closest(".instruction-step");
  const item = currentAssistantItem();
  if (!row || !instructionEditable(item)) return;
  const error = row.querySelector(".instruction-step-error");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  const field = input.dataset.stepField;
  const state = mutateInstructionStep(
    item,
    Number(row.dataset.stepIndex),
    field,
    (step) => {
      applyInstructionFieldValue(step, field, row, item);
    },
  );
  if (!state) return;
  row.classList.add("is-dirty");
  scheduleInstructionPersist(item);
}

function instructionInputValue(row, field) {
  const first = row.querySelector(`[data-step-field="${field}"]`);
  if (!first) return "";
  if (first.type === "checkbox") {
    if (field === "modifiers")
      return [...row.querySelectorAll('[data-step-field="modifiers"]')]
        .filter((box) => box.checked)
        .map((box) => box.value);
    return first.checked;
  }
  return first.value;
}

/** 字段 → 步骤对象的写入规则。UI 只做基本类型约束；跨字段契约由 flow:updateSteps 的 parseFlow 校验兜底。 */
function applyInstructionFieldValue(step, field, row, item) {
  const raw = instructionInputValue(row, field);
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  const trimmed = text.trim();
  const intOr = (value, fallback) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? n : fallback;
  };
  switch (field) {
    case "label":
      if (trimmed) step.label = trimmed;
      else delete step.label;
      break;
    case "url":
      if (trimmed) step.url = trimmed;
      else if (step.kind !== "navigate") delete step.url;
      break;
    case "value":
      step.value = text;
      break;
    case "valueLines": {
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length) step.value = lines.length > 1 ? lines : lines[0];
      break;
    }
    case "files": {
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length) step.files = lines;
      break;
    }
    case "clear":
      step.clear = raw === true;
      break;
    case "key":
      if (trimmed) step.key = trimmed;
      break;
    case "modifiers":
      if (Array.isArray(raw) && raw.length) step.modifiers = raw;
      else delete step.modifiers;
      break;
    case "button":
      step.button = ["left", "right", "middle"].includes(text)
        ? text
        : "left";
      break;
    case "clickCount": {
      const n = intOr(text, 1);
      if (n >= 1 && n <= 3) step.clickCount = n;
      break;
    }
    case "timeout":
      if (!trimmed) delete step.timeout;
      else {
        const n = intOr(text, 0);
        if (n > 0) step.timeout = n;
      }
      break;
    case "isOptional":
      if (raw === true) step.isOptional = true;
      else delete step.isOptional;
      break;
    case "execution":
      if (text === "manual") step.execution = "manual";
      else delete step.execution;
      break;
    case "waitCondition":
      if (
        ["element", "networkIdle", "timeout", "userOperation"].includes(text)
      ) {
        step.condition = text;
        if (text !== "timeout") delete step.ms;
        if (text !== "userOperation") delete step.prompt;
      }
      break;
    case "ms":
      if (!trimmed) delete step.ms;
      else {
        const n = intOr(text, -1);
        if (n >= 0) step.ms = n;
      }
      break;
    case "prompt":
      if (trimmed) step.prompt = trimmed;
      else delete step.prompt;
      break;
    case "dialogAction":
      step.action = text === "dismiss" ? "dismiss" : "accept";
      break;
    case "dialogPromptText":
      if (trimmed) step.promptText = trimmed;
      else delete step.promptText;
      break;
    case "tabIndex":
      if (!trimmed) {
        if (step.kind === "closeTab") delete step.index;
        break;
      }
      {
        const n = intOr(text, -1);
        if (n >= 0) step.index = n;
      }
      break;
    case "into":
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) step.into = trimmed;
      break;
    case "prop":
      if (["text", "value", "attr"].includes(text)) {
        step.prop = text;
        if (text !== "attr") delete step.attr;
      }
      break;
    case "attr":
      if (trimmed && step.prop === "attr") step.attr = trimmed;
      else delete step.attr;
      break;
    case "scrollTo":
      if (text === "top" || text === "bottom") step.to = text;
      else delete step.to;
      break;
    case "deltaX":
    case "deltaY": {
      const x = String(instructionInputValue(row, "deltaX") ?? "").trim();
      const y = String(instructionInputValue(row, "deltaY") ?? "").trim();
      if (!x && !y) delete step.delta;
      else {
        const delta = {};
        if (x) delta.x = intOr(x, 0);
        if (y) delta.y = intOr(y, 0);
        step.delta = delta;
      }
      break;
    }
    case "settleNetworkIdle":
    case "settleDomQuietMs":
    case "settleMaxMs": {
      const networkIdle =
        instructionInputValue(row, "settleNetworkIdle") === true;
      const domText = String(
        instructionInputValue(row, "settleDomQuietMs") ?? "",
      ).trim();
      const maxText = String(
        instructionInputValue(row, "settleMaxMs") ?? "",
      ).trim();
      const next = {};
      if (networkIdle) next.networkIdle = true;
      if (domText) {
        const n = intOr(domText, 0);
        if (n >= 100 && n <= 5000) next.domQuietMs = n;
      }
      if (maxText) {
        const n = intOr(maxText, 0);
        if (n >= 500 && n <= 30000) next.maxMs = n;
      }
      if (Object.keys(next).length) step.settle = next;
      else delete step.settle;
      break;
    }
    case "assertionKind":
    case "assertionEquals":
    case "assertionContains":
      rebuildStepAssertion(step, row);
      break;
    case "expectKind":
    case "expectParam":
      rebuildStepExpect(step, row);
      break;
    case "trueStepId":
      if (text) step.trueStepId = text;
      else delete step.trueStepId;
      break;
    case "falseStepId":
      if (text) step.falseStepId = text;
      else delete step.falseStepId;
      break;
    case "targetRef": {
      const flat = FlowGraph.flattenFlowSteps(item.processFlow.steps);
      const source = text !== "" ? flat.steps[Number(text)] : undefined;
      if (source?.target) step.target = structuredClone(source.target);
      break;
    }
  }
}

/** 断言三元组（类型 + 期望值 + 包含文本）→ step.assertion；缺必需值时保持原值不动。 */
function rebuildStepAssertion(step, row) {
  const kind = String(instructionInputValue(row, "assertionKind") ?? "");
  if (!kind) {
    delete step.assertion;
    return;
  }
  const equals = String(
    instructionInputValue(row, "assertionEquals") ?? "",
  ).trim();
  const contains = String(
    instructionInputValue(row, "assertionContains") ?? "",
  ).trim();
  if (kind === "text") {
    const assertion = { kind: "text" };
    if (equals) assertion.equals = equals;
    if (contains) assertion.contains = contains;
    step.assertion = assertion;
  } else if (kind === "value") {
    if (equals) step.assertion = { kind: "value", equals };
  } else if (kind === "count") {
    const n = Math.round(Number(equals));
    if (Number.isInteger(n) && n >= 0)
      step.assertion = { kind: "count", equals: n };
  } else if (kind === "visible" || kind === "hidden") {
    step.assertion = { kind };
  }
}

/** 期望结果（类型 + 参数）→ step.expect；元素类期望复用步骤自身的元素证据。 */
function rebuildStepExpect(step, row) {
  const kind = String(instructionInputValue(row, "expectKind") ?? "");
  if (!kind) {
    delete step.expect;
    return;
  }
  const param = String(
    instructionInputValue(row, "expectParam") ?? "",
  ).trim();
  if (kind === "urlChange") {
    if (param) step.expect = { kind: "urlChange", pattern: param };
  } else if (kind === "domSignature") {
    if (param) step.expect = { kind: "domSignature", hash: param };
  } else if (kind === "download") {
    step.expect = param
      ? { kind: "download", filenamePattern: param }
      : { kind: "download" };
  } else if (kind === "textChange") {
    const target =
      step.expect?.kind === "textChange" ? step.expect.target : step.target;
    if (param && target)
      step.expect = {
        kind: "textChange",
        target: structuredClone(target),
        to: param,
      };
  } else if (kind === "elementVisible" || kind === "elementHidden") {
    const target =
      step.expect?.kind === kind ? step.expect.target : step.target;
    if (target)
      step.expect = { kind, target: structuredClone(target) };
  }
}

function fillInstructionPanel(panel, item) {
  const view = panel.querySelector('[data-result-tab="Instruction"]');
  if (!view) return;
  const container = view.querySelector(".grouped-steps");
  const status = view.querySelector(".instruction-status:not(.error)");
  const errorBox = view.querySelector(".instruction-status.error");
  status.hidden = true;
  errorBox.hidden = true;
  if (!item) {
    container.replaceChildren();
    return;
  }
  ensureInstructionArtifacts(item);
  if (!item.processFlow) {
    container.replaceChildren();
    if (item.processFlowError) {
      errorBox.textContent = item.processFlowError;
      errorBox.hidden = false;
    } else if (item.processFlowLoading || (item.recordingId && item.flowFile)) {
      status.textContent = "正在加载已保存的 Flow…";
      status.hidden = false;
    } else {
      renderInstructionReadonly(container, item);
      status.textContent = "该条目尚未保存为可执行 Flow，以下为只读展示。";
      status.hidden = false;
    }
    return;
  }
  const groups = ensureProcessGroups(item);
  const flat = FlowGraph.flattenFlowSteps(item.processFlow.steps);
  item.instructionExpanded ??= [];
  item.instructionStepOpen ??= [];
  const editable = instructionEditable(item);
  // 未决议 pending 与编辑互斥提示：编辑基于当前版本直接生效；pending 基于生成时
  // 的版本对比，编辑生效（version 前进）后 Confirm 会被拒绝并要求重新生成。
  if (item.pendingUpdate?.flow) {
    status.textContent =
      "存在待确认的 AI 流程更新：此处的编辑基于当前版本直接生效；编辑生效后待确认版本将无法确认（需重新生成）。请先在 AI 面板 Confirm 或 Discard。";
    status.hidden = false;
  }
  // 递归组卡渲染：组卡按层级嵌套（内层组卡位于外层组卡内，默认折叠），
  // 直接叶子步骤行挂在所属组的卡内；编号来自 numberingOf（01/01-01/…）。
  const entryByStep = new Map(flat.entries.map((entry) => [entry.step, entry]));
  const buildStepRow = (entry, group) => {
    const step = entry.step;
    const el = rowTemplate("instructionStepTemplate").cloneNode(true);
    el.dataset.stepIndex = entry.index;
    el.querySelector(".step-row-number").textContent =
      group.numbering?.get(step.id) ||
      group.number + "-" + String(entry.index - group.start + 1).padStart(2, "0");
    el.querySelector(".step-row-text").textContent = processStepLabel(
      step,
      entry.index,
      groups,
    );
    // 徽标规则与 Process 图一致：原始录制 = Manual 来源；REFINED/AI 细化
    // = Automation；显式 execution: manual 或手动新增步骤始终 Manual。
    const manual =
      step.execution === "manual" ||
      String(step.id || "").startsWith("manual_") ||
      item.summary !== true;
    const icon = el.querySelector(".execution-mode-icon");
    icon.setAttribute("aria-label", manual ? "Manual" : "Automated");
    icon.title = manual ? "Manual" : "Automated";
    setIconHidden(icon.querySelector('[data-mode-icon="automated"]'), manual);
    setIconHidden(icon.querySelector('[data-mode-icon="manual"]'), !manual);
    const badges = el.querySelector(".step-badges");
    if (step.isOptional) badges.appendChild(instructionChip("可跳过"));
    if (step.execution === "manual")
      badges.appendChild(instructionChip("人工执行"));
    if (step.kind === "condition") el.classList.add("condition-step");
    const fields = el.querySelector(".step-detail-fields");
    const open = item.instructionStepOpen.includes(entry.flattenedStepId);
    fields.hidden = !(item.instructionExpanded.includes(group.id) || open);
    if (!fields.hidden) renderInstructionDrawer(fields, item, entry, flat);
    el.querySelector(".instruction-step-menu").disabled = !editable;
    return el;
  };
  const buildSection = (group, depth) => {
    const expanded = item.instructionExpanded.includes(group.id);
    const section = rowTemplate("instructionGroupTemplate").cloneNode(true);
    section.dataset.instructionGroup = group.id;
    section.dataset.instructionDepth = String(depth);
    section.classList.toggle("nested-group", depth > 0);
    // 内层组默认折叠（只留组卡头）；顶层保持现状（行常显，Expand 只管技术抽屉）。
    section.classList.toggle("is-collapsed", depth > 0 && !expanded);
    section.querySelector("h3").textContent = group.number + " " + group.name;
    section.querySelector(".instruction-group-tab").textContent = group.url
      ? urlBadgeText(group.url, group.tab)
      : `Tab ${group.tab}`;
    const branchEntries = group.branchEntries || [];
    const branch = section.querySelector(".instruction-group-branch");
    branch.hidden = !branchEntries.length;
    if (branchEntries.length)
      branch.textContent =
        "分支 · " +
        branchEntries
          .map(
            (entry) =>
              `当「${entry.conditionLabel}」为 ${entry.whenTrue ? "是" : "否"} 时执行`,
          )
          .join("；");
    // targetSystem 标签：展示 + 编辑入口（自由文本，经 flow:updateSteps 校验落盘）
    const systemChip = document.createElement("button");
    systemChip.type = "button";
    systemChip.className =
      "instruction-group-system" + (group.targetSystem ? "" : " empty");
    systemChip.dataset.instructionSystem = group.id;
    systemChip.textContent = group.targetSystem || "＋ 系统";
    systemChip.title = group.targetSystem
      ? "目标系统（点击编辑）"
      : "设置目标系统标签（可选）";
    systemChip.disabled = !editable;
    section.querySelector(".instruction-group-meta").appendChild(systemChip);
    const expand = section.querySelector(".instruction-expand");
    expand.dataset.instructionExpand = group.id;
    expand.setAttribute("aria-expanded", String(expanded));
    expand.querySelector("span").textContent = expanded
      ? "Collapse"
      : "Expand";
    for (const step of group.flowSteps || []) {
      if (step?.kind === "group") continue;
      const entry = entryByStep.get(step);
      if (entry) section.appendChild(buildStepRow(entry, group));
    }
    for (const child of group.groups || [])
      section.appendChild(buildSection(child, depth + 1));
    return section;
  };
  container.replaceChildren(
    ...groups.map((group) => buildSection(group, 0)),
  );
}

function instructionChip(text) {
  const chip = document.createElement("span");
  chip.className = "instruction-chip";
  chip.textContent = text;
  return chip;
}

function urlBadgeText(url, tab) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `Tab ${tab} · ${parsed.hostname}${path}`;
  } catch {
    return `Tab ${tab} · ${String(url)
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "")}`;
  }
}

/** 未保存为 Flow 的条目（演示 / 草稿）：只读行文本，不提供编辑。 */
function renderInstructionReadonly(container, item) {
  const groups = ensureProcessGroups(item);
  container.replaceChildren(
    ...groups.map((group) => {
      const section = rowTemplate("instructionGroupTemplate").cloneNode(true);
      section.dataset.instructionGroup = group.id;
      section.querySelector("h3").textContent = group.number + " " + group.name;
      section.querySelector(".instruction-group-tab").textContent = group.url
        ? urlBadgeText(group.url, group.tab)
        : `Tab ${group.tab}`;
      section.querySelector(".instruction-expand").hidden = true;
      group.steps.forEach((text, offset) => {
        const el = rowTemplate("instructionStepTemplate").cloneNode(true);
        el.dataset.stepIndex = group.start + offset;
        el.querySelector(".step-row-number").textContent =
          group.number + "-" + String(offset + 1).padStart(2, "0");
        el.querySelector(".step-row-text").textContent = text;
        el.querySelector(".instruction-step-menu").hidden = true;
        el.querySelector(".step-detail-fields")?.remove();
        el.querySelector(".instruction-step-error")?.remove();
        section.appendChild(el);
      });
      return section;
    }),
  );
}

/** 只读 artifacts（crop 截图 URL）：主进程做路径白名单校验；结果缓存在录制项上。 */
function ensureInstructionArtifacts(item) {
  if (!item || item.instructionArtifacts || item.instructionArtifactsLoading)
    return;
  if (!item.recordingId || !window.flowlink?.recording?.artifactsPath) return;
  item.instructionArtifactsLoading = true;
  window.flowlink.recording
    .artifactsPath({
      taskCode: appState.currentFlow?.code || appState.activeFlowKey,
      recordingId: item.recordingId,
    })
    .then((result) => {
      item.instructionArtifacts = result;
    })
    .catch((error) => {
      item.instructionArtifacts = { artifactsDir: "", crops: [] };
      console.error("[instruction] 加载目标截图失败:", error);
    })
    .finally(() => {
      item.instructionArtifactsLoading = false;
      if (currentAssistantItem() === item && item.resultTab === "Instruction")
        renderSummaryWorkspace();
    });
}

/** 步骤 value 的掩码：密码字段的明文输入以圆点展示，secret 变量模板串原样展示。 */
function maskedInputValue(item, step) {
  const raw = String(step.value ?? "");
  const match = raw.match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
  if (
    match &&
    (item.processFlow?.variables || []).some(
      (variable) => variable.name === match[1] && variable.secret,
    )
  )
    return { value: raw, masked: false };
  const isPassword =
    step.target?.observed?.attributes?.type?.toLowerCase() === "password";
  if (isPassword && !match) return { value: "••••••••", masked: true };
  return { value: raw, masked: false };
}

function candidateValueText(candidate) {
  const value = candidate?.value;
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object")
    return value.name || value.text || value.role || JSON.stringify(value);
  return String(value);
}

/** 技术抽屉：按 kind 输出结构化字段（字段矩阵见 docs/archive/plan-instruction-revamp.md §3.2）。 */
function renderInstructionDrawer(fieldsEl, item, entry, flat) {
  const step = entry.step;
  fieldsEl.dataset.built = "true";
  fieldsEl.replaceChildren();
  const editable = instructionEditable(item);
  const esc = (value) => escapeHTML(String(value ?? ""));
  const dis = editable ? "" : " disabled";
  const groups = item.processFlow.steps.filter(
    (candidate) => candidate?.kind === "group",
  );
  const text = (field, label, value, extra = "") =>
    `<label>${label}<input type="text" data-step-field="${field}" value="${esc(value)}"${dis}${extra}></label>`;
  const number = (field, label, value, extra = "") =>
    `<label>${label}<input type="number" data-step-field="${field}" value="${value === undefined || value === null ? "" : esc(value)}"${dis}${extra}></label>`;
  const select = (field, label, options, current) =>
    `<label>${label}<select data-step-field="${field}"${dis}>${options
      .map(
        (option) =>
          `<option value="${esc(option.value)}"${String(option.value) === String(current ?? "") ? " selected" : ""}>${esc(option.label)}</option>`,
      )
      .join("")}</select></label>`;
  const check = (field, label, checked, extra = "") =>
    `<label class="instruction-check">${label}<input type="checkbox" data-step-field="${field}"${checked ? " checked" : ""}${dis}${extra}></label>`;
  const area = (field, label, value, extra = "") =>
    `<label>${label}<textarea data-step-field="${field}" rows="3"${dis}${extra}>${esc(value)}</textarea></label>`;

  fieldsEl.insertAdjacentHTML(
    "beforeend",
    `<p class="instruction-kind-line">操作类型 · ${esc(
      STEP_KIND_TEXT[step.kind] || step.kind,
    )}${step.id ? ` <span class="instruction-step-id">#${esc(step.id)}</span>` : ""}</p>`,
  );

  const grid = [];
  switch (step.kind) {
    case "navigate":
      grid.push(
        text("url", "URL", step.url ?? "", ` required placeholder="https://…"`),
      );
      break;
    case "openTab":
      grid.push(text("url", "URL（可选）", step.url ?? ""));
      break;
    case "click":
      grid.push(
        select(
          "button",
          "鼠标按键",
          [
            { value: "left", label: "left" },
            { value: "right", label: "right" },
            { value: "middle", label: "middle" },
          ],
          step.button || "left",
        ),
      );
      grid.push(
        number("clickCount", "点击次数", step.clickCount ?? 1, ` min="1" max="3" step="1"`),
      );
      if (step.position)
        grid.push(
          `<label>点击坐标（closed shadow · 只读）<input value="${esc(
            `${step.position.x} , ${step.position.y}`,
          )}" disabled></label>`,
        );
      break;
    case "input": {
      const display = maskedInputValue(item, step);
      grid.push(
        text(
          "value",
          display.masked ? "填写内容（密码字段 · 输入新值替换）" : "填写内容",
          display.value,
          display.masked ? ` autocomplete="new-password"` : "",
        ),
      );
      grid.push(check("clear", "填前清空", step.clear !== false));
      break;
    }
    case "select":
      grid.push(
        area(
          "valueLines",
          "选项值（多选时每行一个）",
          Array.isArray(step.value) ? step.value.join("\n") : (step.value ?? ""),
        ),
      );
      break;
    case "key":
      grid.push(text("key", "按键", step.key ?? "", ` required`));
      grid.push(
        `<div class="instruction-modifiers"><span>组合键</span>${["Alt", "Control", "Meta", "Shift"]
          .map(
            (mod) =>
              `<label class="instruction-check"><input type="checkbox" data-step-field="modifiers" value="${mod}"${(step.modifiers || []).includes(mod) ? " checked" : ""}${dis}>${mod}</label>`,
          )
          .join("")}</div>`,
      );
      break;
    case "wait":
      grid.push(
        select(
          "waitCondition",
          "等待条件",
          [
            { value: "element", label: "元素出现" },
            { value: "networkIdle", label: "网络空闲" },
            { value: "timeout", label: "固定时长" },
            { value: "userOperation", label: "用户操作" },
          ],
          step.condition,
        ),
      );
      if (step.condition === "timeout")
        grid.push(number("ms", "时长（毫秒）", step.ms ?? 1000, ` min="0" step="1"`));
      if (step.condition === "userOperation")
        grid.push(text("prompt", "提示语", step.prompt ?? ""));
      break;
    case "assert":
    case "condition": {
      const assertion = step.assertion;
      const assertionKind = assertion?.kind ?? "";
      grid.push(
        select(
          "assertionKind",
          step.kind === "assert" ? "断言" : "条件判断",
          [
            { value: "", label: "（无）" },
            { value: "visible", label: "可见" },
            { value: "hidden", label: "隐藏" },
            { value: "text", label: "文本" },
            { value: "value", label: "值" },
            { value: "count", label: "数量" },
          ],
          assertionKind,
        ),
      );
      const showEquals =
        !assertionKind || ["text", "value", "count"].includes(assertionKind);
      const showContains = !assertionKind || assertionKind === "text";
      grid.push(
        `<label${showEquals ? "" : " hidden"}>${
          assertionKind === "count" ? "期望数量" : "期望值"
        }<input type="text" data-step-field="assertionEquals" value="${esc(
          assertion && "equals" in assertion ? String(assertion.equals) : "",
        )}"${dis}></label>`,
      );
      grid.push(
        `<label${showContains ? "" : " hidden"}>包含文本<input type="text" data-step-field="assertionContains" value="${esc(
          assertion?.contains ?? "",
        )}"${dis}></label>`,
      );
      if (step.kind === "condition") {
        // 分支目标 = 同 Flow 内任意已存在步骤（缺省 = 顺序继续）。
        const stepOptions = [{ value: "", label: "（缺省：顺序继续）" }];
        const collectSteps = (list) => {
          for (const candidate of list || []) {
            if (candidate?.kind === "group") collectSteps(candidate.steps);
            else if (candidate?.id && candidate.id !== step.id)
              stepOptions.push({
                value: candidate.id,
                label:
                  (candidate.label?.trim() || candidate.id) +
                  "（" +
                  candidate.kind +
                  "）",
              });
          }
        };
        collectSteps(groups.flatMap((group) => group.steps || []));
        grid.push(
          select("trueStepId", "为真跳转到", stepOptions, step.trueStepId),
        );
        grid.push(
          select("falseStepId", "为假跳转到", stepOptions, step.falseStepId),
        );
      }
      break;
    }
    case "extract":
      grid.push(text("into", "存入变量", step.into ?? "", ` placeholder="变量名"`));
      grid.push(
        select(
          "prop",
          "提取属性",
          [
            { value: "text", label: "text" },
            { value: "value", label: "value" },
            { value: "attr", label: "attr" },
          ],
          step.prop || "text",
        ),
      );
      if ((step.prop || "text") === "attr")
        grid.push(text("attr", "属性名", step.attr ?? ""));
      break;
    case "upload":
      grid.push(area("files", "文件（模板串，每行一个）", (step.files || []).join("\n")));
      break;
    case "dialog":
      grid.push(
        select(
          "dialogAction",
          "弹窗操作",
          [
            { value: "accept", label: "accept（确认）" },
            { value: "dismiss", label: "dismiss（取消）" },
          ],
          step.action,
        ),
      );
      grid.push(text("dialogPromptText", "prompt 输入（可选）", step.promptText ?? ""));
      break;
    case "switchTab":
      grid.push(
        number("tabIndex", "目标标签页序号（0 起）", step.index ?? 0, ` min="0" step="1"`),
      );
      break;
    case "closeTab":
      grid.push(
        number(
          "tabIndex",
          "标签页序号（0 起，留空 = 当前）",
          step.index ?? "",
          ` min="0" step="1"`,
        ),
      );
      break;
    case "scroll":
      grid.push(
        select(
          "scrollTo",
          "滚动到",
          [
            { value: "", label: "按偏移" },
            { value: "top", label: "顶部" },
            { value: "bottom", label: "底部" },
          ],
          step.to ?? "",
        ),
      );
      grid.push(number("deltaX", "横向偏移（px）", step.delta?.x ?? "", ` step="1"`));
      grid.push(number("deltaY", "纵向偏移（px）", step.delta?.y ?? "", ` step="1"`));
      break;
    default:
      break;
  }
  if (!["wait", "assert", "condition"].includes(step.kind))
    grid.push(
      select(
        "execution",
        "执行方式",
        [
          { value: "automated", label: "自动执行" },
          { value: "manual", label: "人工执行（回放时暂停确认）" },
        ],
        step.execution === "manual" ? "manual" : "automated",
      ),
    );
  grid.push(
    number("timeout", "校验等待上限（毫秒，可选）", step.timeout ?? "", ` min="1" step="1" placeholder="5000"`),
  );
  grid.push(check("isOptional", "可跳过（目标未出现时跳过不报错）", !!step.isOptional));

  // 目标查看器：元素证据只读展示（crop 截图 + 候选 + 指纹），不支持自由文本改定位。
  const ELEMENT_KINDS = new Set([
    "click",
    "input",
    "select",
    "hover",
    "upload",
    "extract",
    "assert",
    "condition",
    "drag",
  ]);
  if (
    ELEMENT_KINDS.has(step.kind) ||
    (["key", "scroll", "wait"].includes(step.kind) && step.target)
  )
    appendTargetViewer(fieldsEl, item, entry);

  const gridEl = document.createElement("div");
  gridEl.className = "step-field-grid";
  gridEl.innerHTML = grid.join("");
  fieldsEl.appendChild(gridEl);

  const settle = step.settle || {};
  fieldsEl.insertAdjacentHTML(
    "beforeend",
    `<fieldset class="instruction-fieldset"><legend>执行前沉降（可选）</legend><div class="step-field-grid">
      ${check("settleNetworkIdle", "等待网络空闲", !!settle.networkIdle)}
      ${number("settleDomQuietMs", "DOM 静默毫秒（100–5000）", settle.domQuietMs ?? "", ` min="100" max="5000" step="1"`)}
      ${number("settleMaxMs", "总上限毫秒（500–30000）", settle.maxMs ?? "", ` min="500" max="30000" step="1"`)}
    </div></fieldset>`,
  );
  const expect = step.expect;
  const expectParamValue = !expect
    ? ""
    : expect.kind === "urlChange"
      ? expect.pattern
      : expect.kind === "domSignature"
        ? expect.hash
        : expect.kind === "download"
          ? expect.filenamePattern
          : expect.kind === "textChange"
            ? expect.to
            : "";
  const expectParamLabel = !expect
    ? "参数"
    : expect.kind === "urlChange"
      ? "URL 模式"
      : expect.kind === "domSignature"
        ? "DOM 签名哈希"
        : expect.kind === "download"
          ? "文件名模式（可选）"
          : "变为文本";
  const showExpectParam =
    expect &&
    ["urlChange", "domSignature", "download", "textChange"].includes(expect.kind);
  fieldsEl.insertAdjacentHTML(
    "beforeend",
    `<fieldset class="instruction-fieldset"><legend>期望结果（可选）</legend><div class="step-field-grid">
      ${select(
        "expectKind",
        "类型",
        [
          { value: "", label: "（无）" },
          { value: "urlChange", label: "URL 变化" },
          { value: "elementVisible", label: "元素可见" },
          { value: "elementHidden", label: "元素隐藏" },
          { value: "textChange", label: "文本变化" },
          { value: "domSignature", label: "DOM 签名" },
          { value: "download", label: "触发下载" },
        ],
        expect?.kind ?? "",
      )}
      <label${showExpectParam ? "" : " hidden"}>${esc(expectParamLabel)}<input type="text" data-step-field="expectParam" value="${esc(
        expectParamValue,
      )}"${dis}></label>
    </div></fieldset>`,
  );
  const hint = document.createElement("p");
  hint.className = "instruction-drawer-hint";
  hint.textContent = editable
    ? "编辑自动保存到 Flow 文件（校验失败会还原并提示）。"
    : "录制或回放进行中：字段为只读。";
  fieldsEl.appendChild(hint);
}

/** 目标查看器：证据展示 + 元素库引用 + 重录该组；不可自由文本改定位。 */
function appendTargetViewer(fieldsEl, item, entry) {
  const step = entry.step;
  const ref = step.kind === "drag" ? step.from : step.target;
  const box = document.createElement("div");
  box.className = "target-viewer";
  const title = document.createElement("p");
  title.className = "target-viewer-title";
  title.textContent =
    step.kind === "drag" ? "起点目标 · 元素证据（只读）" : "目标 · 元素证据（只读）";
  box.appendChild(title);
  if (!ref) {
    const empty = document.createElement("p");
    empty.className = "target-viewer-empty";
    empty.textContent = "该步骤没有元素目标。";
    box.appendChild(empty);
  } else {
    const crop = (item.instructionArtifacts?.crops || []).find(
      (candidate) => candidate.stepId === step.id,
    );
    if (crop?.rect && crop?.frame && crop.rect.width > 0 && crop.rect.height > 0) {
      // screencast 采集的整帧 + sidecar 裁剪矩形：CSS 定位裁出元素区域显示
      const scale = Math.min(320 / crop.rect.width, 240 / crop.rect.height, 3);
      const frame = document.createElement("div");
      frame.className = "target-crop-frame";
      frame.style.width = `${Math.round(crop.rect.width * scale)}px`;
      frame.style.height = `${Math.round(crop.rect.height * scale)}px`;
      const img = document.createElement("img");
      img.src = crop.url;
      img.alt = "目标元素截图";
      img.loading = "lazy";
      img.style.width = `${Math.round(crop.frame.width * scale)}px`;
      img.style.height = `${Math.round(crop.frame.height * scale)}px`;
      img.style.left = `${-Math.round(crop.rect.x * scale)}px`;
      img.style.top = `${-Math.round(crop.rect.y * scale)}px`;
      frame.appendChild(img);
      box.appendChild(frame);
    } else if (crop) {
      const img = document.createElement("img");
      img.className = "target-crop";
      img.src = crop.url;
      img.alt = "目标元素截图";
      img.loading = "lazy";
      box.appendChild(img);
    } else {
      const none = document.createElement("p");
      none.className = "target-viewer-empty";
      none.textContent = item.instructionArtifactsLoading
        ? "目标截图加载中…"
        : "无目标截图（旧录制或 crop 缺失）。";
      box.appendChild(none);
    }
    const facts = document.createElement("dl");
    facts.className = "target-facts";
    const addFact = (term, detail) => {
      if (!detail) return;
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = detail;
      facts.append(dt, dd);
    };
    addFact("描述", ref.description);
    const fingerprint = ref.fingerprint;
    if (fingerprint)
      addFact(
        "指纹",
        [fingerprint.tag, fingerprint.role, fingerprint.accessibleName]
          .filter(Boolean)
          .join(" · ") +
          (fingerprint.stableHash
            ? ` · #${String(fingerprint.stableHash).slice(0, 8)}`
            : ""),
      );
    if (ref.observed?.shadowRootType === "closed")
      addFact("Shadow", "closed（按坐标回放）");
    addFact("邻近文本", (ref.nearbyText || []).join(" / "));
    if (facts.children.length) box.appendChild(facts);
    const list = document.createElement("ul");
    list.className = "target-candidates";
    for (const candidate of ref.candidates || []) {
      const li = document.createElement("li");
      li.textContent = `${candidate.kind} · ${candidateValueText(candidate)}${
        candidate.score != null ? ` · score ${candidate.score}` : ""
      }${candidate.source ? ` · ${candidate.source}` : ""}`;
      list.appendChild(li);
    }
    if (list.children.length) box.appendChild(list);
  }
  const actions = document.createElement("div");
  actions.className = "target-viewer-actions";
  if (instructionEditable(item) && step.kind !== "drag") {
    const refs = FlowGraph.flattenFlowSteps(item.processFlow.steps)
      .steps.map((other, index) => ({ other, index }))
      .filter(({ other }) => other?.target && other !== step);
    if (refs.length) {
      const selectEl = document.createElement("select");
      selectEl.dataset.stepField = "targetRef";
      selectEl.setAttribute("aria-label", "从元素库引用目标");
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "从元素库引用目标…";
      selectEl.appendChild(placeholder);
      for (const { other, index } of refs) {
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = `${other.kind} · ${
          other.target.description ||
          candidateValueText(other.target.candidates?.[0]) ||
          other.id
        }`;
        selectEl.appendChild(option);
      }
      actions.appendChild(selectEl);
    }
    if (item.recordingId && entry.groupId) {
      const rerecord = document.createElement("button");
      rerecord.type = "button";
      rerecord.className = "target-rerecord";
      rerecord.dataset.instructionRerecord = entry.groupId;
      rerecord.textContent = "重录这一步（替换所在组）";
      actions.appendChild(rerecord);
    }
  }
  box.appendChild(actions);
  fieldsEl.appendChild(box);
}

/** 行内编辑一句话描述：Enter/失焦保存（写 step.label 并立即落盘），Esc 取消。 */
function beginInlineLabelEdit(row, item, entry) {
  if (!instructionEditable(item)) return;
  if (row.querySelector(".instruction-label-editor")) return;
  const textEl = row.querySelector(".step-row-text");
  const editor = document.createElement("textarea");
  editor.className = "instruction-label-editor";
  editor.rows = 1;
  editor.value = entry.step.label ?? "";
  editor.placeholder = "用一句话描述这一步；留空恢复自动生成的描述";
  editor.setAttribute("aria-label", "步骤描述");
  textEl.hidden = true;
  textEl.after(editor);
  const autoSize = () => {
    editor.style.height = "auto";
    editor.style.height = Math.max(28, editor.scrollHeight) + "px";
  };
  autoSize();
  editor.oninput = autoSize;
  let done = false;
  const close = (apply) => {
    if (done) return;
    done = true;
    const value = editor.value;
    editor.remove();
    textEl.hidden = false;
    if (!apply) return;
    const state = mutateInstructionStep(
      item,
      row.dataset.stepIndex,
      "label",
      (step) => {
        if (value.trim()) step.label = value.trim();
        else delete step.label;
      },
    );
    if (state) void flushInstructionEdits(item);
  };
  editor.onblur = () => close(true);
  editor.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close(false);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      close(true);
    }
  };
  editor.focus();
}

let instructionMenuEl = null;
function onInstructionMenuKey(e) {
  if (e.key === "Escape") closeInstructionStepMenu();
}
function onInstructionMenuPointerDown(e) {
  if (instructionMenuEl && !instructionMenuEl.contains(e.target))
    closeInstructionStepMenu();
}
function closeInstructionStepMenu() {
  instructionMenuEl?.remove();
  instructionMenuEl = null;
  document.removeEventListener("keydown", onInstructionMenuKey);
  document.removeEventListener("pointerdown", onInstructionMenuPointerDown);
}

function openInstructionStepMenu(button) {
  const item = currentAssistantItem();
  const row = button.closest(".instruction-step");
  const found = item && row ? instructionStepEntry(item, row.dataset.stepIndex) : null;
  if (!found || !instructionEditable(item)) return;
  const { entry } = found;
  closeInstructionStepMenu();
  const group = item.processFlow.steps.find(
    (candidate) => candidate.kind === "group" && candidate.id === entry.groupId,
  );
  if (!group) return;
  const index = group.steps.indexOf(entry.step);
  const isCondition = entry.step.kind === "condition";
  const items = [
    { key: "edit", label: "编辑描述", disabled: false },
    {
      key: "execution",
      label:
        entry.step.execution === "manual"
          ? "切换为自动执行"
          : "切换为人工执行",
      // wait/assert/condition 自带执行语义，manual 标记对它们无意义。
      disabled: ["wait", "assert", "condition"].includes(entry.step.kind),
    },
    {
      key: "toggle",
      label: item.instructionStepOpen.includes(entry.flattenedStepId)
        ? "收起技术字段"
        : "展开技术字段",
      disabled: false,
    },
    { key: "up", label: "上移", disabled: isCondition || index <= 0 },
    {
      key: "down",
      label: "下移",
      disabled:
        isCondition ||
        index >= group.steps.length - 1 ||
        group.steps[index + 1]?.kind === "condition",
    },
    {
      key: "insert",
      label: "在此后插入步骤",
      disabled: isCondition && index === group.steps.length - 1,
    },
    { key: "delete", label: "删除步骤", disabled: false },
    {
      key: "rerecord",
      label: "重录这一步（替换所在组）",
      disabled: !item.recordingId,
    },
  ];
  const menu = document.createElement("div");
  menu.className = "instruction-menu";
  menu.setAttribute("role", "menu");
  for (const entryItem of items) {
    const buttonItem = document.createElement("button");
    buttonItem.type = "button";
    buttonItem.setAttribute("role", "menuitem");
    buttonItem.dataset.menuKey = entryItem.key;
    buttonItem.disabled = entryItem.disabled;
    buttonItem.textContent = entryItem.label;
    menu.appendChild(buttonItem);
  }
  const rect = button.getBoundingClientRect();
  document.body.appendChild(menu);
  menu.style.left =
    Math.min(window.innerWidth - menu.offsetWidth - 8, Math.max(8, rect.left)) +
    "px";
  menu.style.top = Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 4) + "px";
  instructionMenuEl = menu;
  document.addEventListener("keydown", onInstructionMenuKey);
  document.addEventListener("pointerdown", onInstructionMenuPointerDown);
  menu.onclick = (e) => {
    const target = e.target.closest("button[data-menu-key]");
    if (!target || target.disabled) return;
    closeInstructionStepMenu();
    switch (target.dataset.menuKey) {
      case "edit":
        beginInlineLabelEdit(row, item, entry);
        break;
      case "execution":
        void toggleInstructionExecution(item, entry.index);
        break;
      case "toggle":
        toggleInstructionDrawer(item, row, entry);
        break;
      case "up":
        void moveInstructionStep(item, entry.index, -1);
        break;
      case "down":
        void moveInstructionStep(item, entry.index, 1);
        break;
      case "insert": {
        // 插入目标 = 该步骤的直接父组与组内位置（嵌套任意层级）。
        const located = parentListForFlatId(
          item.processFlow.steps,
          entry.flattenedStepId,
        );
        if (located)
          showManualStepEditor(
            item,
            located.chain.at(-1)?.id || entry.groupId,
            located.list.indexOf(entry.step) + 1,
          );
        break;
      }
      case "delete":
        void deleteInstructionStep(item, entry.index);
        break;
      case "rerecord": {
        // 重录目标 = 该步骤的直接父组（嵌套任意层级）。
        const located = parentListForFlatId(
          item.processFlow.steps,
          entry.flattenedStepId,
        );
        void beginGroupRecording(
          item,
          located?.chain.at(-1)?.id || entry.groupId,
          "replace",
        );
        break;
      }
    }
  };
}

function toggleInstructionDrawer(item, row, entry) {
  const fields = row.querySelector(".step-detail-fields");
  if (!fields) return;
  const id = entry.flattenedStepId;
  const wasOpen = !fields.hidden;
  fields.hidden = wasOpen;
  if (!wasOpen && !fields.dataset.built) {
    const found = instructionStepEntry(item, row.dataset.stepIndex);
    if (found) renderInstructionDrawer(fields, item, found.entry, found.flat);
  }
  item.instructionStepOpen = wasOpen
    ? item.instructionStepOpen.filter((value) => value !== id)
    : [...item.instructionStepOpen, id];
}

/** 切换步骤执行方式（manual ⇄ 省略=automated）：录制/手动添加默认 manual、
 * Refine 由 AI 判定后，此处是用户的人工改判入口。失败回滚并提示。 */
async function toggleInstructionExecution(item, flatIndex) {
  // 先落盘防抖中的编辑：flush 成功会以服务端返回的 steps 替换引用，
  // 步骤查找必须在 flush 之后做。
  await flushInstructionEdits(item);
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return;
  const step = found.entry.step;
  if (["wait", "assert", "condition"].includes(step.kind)) return;
  const snapshot = structuredClone(item.processFlow.steps);
  if (step.execution === "manual") delete step.execution;
  else step.execution = "manual";
  try {
    await persistProcessFlow(item);
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlow = { ...item.processFlow, steps: snapshot };
    item.processFlowError =
      error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(
      "切换执行方式失败：" + item.processFlowError,
      "warn",
    );
    renderSummaryWorkspace();
  }
}

/** 组内上移/下移：condition 始终保持组尾（schema 契约）。失败还原并提示。 */
async function moveInstructionStep(item, flatIndex, delta) {
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return;
  await flushInstructionEdits(item); // 先落盘防抖中的编辑，避免结构变更与回滚快照交叉
  const { entry } = found;
  // 组内上移/下移：在直接父列表内换位（嵌套任意层级；condition 始终保持组尾）。
  const located = parentListForFlatId(
    item.processFlow.steps,
    entry.flattenedStepId,
  );
  if (!located) return;
  const list = located.list;
  const index = list.indexOf(entry.step);
  const target = index + delta;
  if (
    target < 0 ||
    target >= list.length ||
    entry.step.kind === "condition" ||
    list[target]?.kind === "condition"
  )
    return;
  const snapshot = structuredClone(item.processFlow.steps);
  const [moved] = list.splice(index, 1);
  list.splice(target, 0, moved);
  try {
    await persistProcessFlow(item);
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlow = { ...item.processFlow, steps: snapshot };
    syncProcessFlowPresentation(item);
    void rebuildItemTestFlow(item);
    item.processFlowError =
      error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(
      "移动步骤失败：" + item.processFlowError,
      "warn",
    );
    renderSummaryWorkspace();
  }
}

/** 快操作：直接删除步骤（不加确认）。删空所在组时连同空组删除，并清理
 * 指向被删步骤的 condition true/false 引用改为缺省（顺序继续，与
 * deleteProcessGroup 同款清理）；
 * 唯一组的最后一步不允许删（契约要求 Flow 至少保留一个组），保存失败用
 * 快照回滚并提示。 */
// 收集组内全部步骤 id（含嵌套组，用于删除时清理步骤级分支目标）。
function stepIdsOf(group) {
  const ids = new Set();
  const walk = (list) => {
    for (const step of list || []) {
      if (step?.kind === "group") walk(step.steps);
      else if (step?.id) ids.add(step.id);
    }
  };
  walk(group?.steps);
  return ids;
}

// 步骤级分支目标清理：指向被删步骤 id 的 trueStepId/falseStepId 改为缺省
//（顺序继续），避免悬空引用（契约校验会拒绝保存悬空目标）。
function clearDanglingBranchRefs(steps, removedIds) {
  if (!removedIds?.size) return;
  const clear = (list) => {
    for (const step of list || []) {
      if (step?.kind === "group") clear(step.steps);
      else if (step?.kind === "condition") {
        if (step.trueStepId && removedIds.has(step.trueStepId)) delete step.trueStepId;
        if (step.falseStepId && removedIds.has(step.falseStepId)) delete step.falseStepId;
      }
    }
  };
  clear(steps);
}

async function deleteInstructionStep(item, flatIndex) {
  // flush 成功会以服务端返回的 steps 替换引用，之后的查找都必须在 flush 之后做。
  await flushInstructionEdits(item);
  const found = instructionStepEntry(item, flatIndex);
  if (!found) return;
  const { entry } = found;
  const steps = item.processFlow.steps;
  const located = parentListForFlatId(steps, entry.flattenedStepId);
  if (!located) return;
  const { list: parentList, chain } = located;
  // 契约：Flow 必须至少保留一个可执行步骤（嵌套下按全量叶数判断）。
  if (executableFlowSteps(steps).length <= 1) {
    showFlowlinkNotice("流程至少需要保留一个步骤，无法删除。", "warn");
    return;
  }
  const groupView = ensureProcessGroups(item).find((g) => g.id === entry.groupId);
  const numberLabel =
    groupView?.numbering?.get(entry.step.id) ||
    (groupView
      ? groupView.number + "-" + String(entry.index - groupView.start + 1).padStart(2, "0")
      : "步骤");
  const snapshot = structuredClone(steps);
  const removedIds = new Set(entry.step.id ? [entry.step.id] : []);
  parentList.splice(parentList.indexOf(entry.step), 1);
  // 删空组连带：自直接父组向上移除因此变空的祖先组（收集其内步骤 id 已含于上）。
  let removedGroupName = "";
  for (let i = chain.length - 1; i >= 0; i--) {
    const ancestor = chain[i];
    if ((ancestor.steps || []).length) break;
    const holder = i === 0 ? steps : chain[i - 1].steps;
    const at = holder.indexOf(ancestor);
    if (at >= 0) {
      holder.splice(at, 1);
      removedIds.add(ancestor.id);
      if (!removedGroupName) removedGroupName = ancestor.label || ancestor.id;
    }
  }
  clearDanglingBranchRefs(steps, removedIds);
  item.instructionStepOpen = item.instructionStepOpen.filter(
    (value) => value !== entry.flattenedStepId,
  );
  try {
    await persistProcessFlow(item);
    showFlowlinkNotice(
      removedGroupName
        ? "已删除步骤 " + numberLabel + "，所在空组已一并删除。"
        : "已删除步骤 " + numberLabel + "。",
    );
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlow = { ...item.processFlow, steps: snapshot };
    syncProcessFlowPresentation(item);
    void rebuildItemTestFlow(item);
    item.processFlowError =
      error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(
      "删除步骤失败：" + item.processFlowError,
      "warn",
    );
    renderSummaryWorkspace();
  }
}

/* ---------- Reference：类型目录（经 preload IPC 取唯一来源，渲染层不复制映射表） ---------- */
let referenceTypeDisplayMap = null;
let referenceCatalogPromise = null;
function referenceCatalog() {
  if (!window.flowlink?.reference?.catalog) return Promise.resolve(null);
  referenceCatalogPromise ??= window.flowlink.reference.catalog().catch(() => null);
  return referenceCatalogPromise;
}
void referenceCatalog().then((catalog) => {
  if (catalog?.types)
    referenceTypeDisplayMap = Object.fromEntries(
      catalog.types.map((type) => [type.value, type.display]),
    );
});
function displayTypeOf(type) {
  return (referenceTypeDisplayMap && referenceTypeDisplayMap[type]) || type;
}

/** 文件类类型（excel/word/csv/md/file）：值 = 持久化附件（上传控件编辑，回放注入绝对路径） */
function isFileClassType(type) {
  return ["excel", "word", "csv", "md", "file"].includes(type);
}

/** 活动关联选项：当前 Flow 顶层分组（Refine 后）；无分组 = 整段录制（隐含活动） */
function referenceActivityOptions(item) {
  const groups = (item?.referenceFlow?.steps || []).filter(
    (step) => step && step.kind === "group",
  );
  return groups.map((group) => ({ id: group.id, label: group.label || group.id }));
}

/** 活动徽片点击：跳转 Process 页并触发对应 L1 分组的既有选中高亮（跨页签传分组 id） */
function jumpToProcessGroup(item, groupId) {
  if (!item || !groupId) return;
  item.selectedGroup = groupId;
  item.resultTab = "Process";
  renderSummaryWorkspace();
  requestAnimationFrame(() => {
    const card = document.querySelector(
      `[data-canvas-group="${CSS.escape(groupId)}"]`,
    );
    if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
  });
}

/** 活动列：每个已选活动一行徽片（可点击跳转 Process 高亮）；原始录制整段活动为纯文本 */
function referenceActivityChips(item, reference) {
  const container = document.createElement("div");
  container.className = "reference-activity-chips";
  if (reference.kind !== "variable") return container;
  const options = referenceActivityOptions(item);
  if (!options.length) {
    // 未 Refine 的原始录制：隐含整段活动，不可点击
    const plain = document.createElement("span");
    plain.className = "reference-activity-whole";
    plain.textContent = item?.name || "";
    container.append(plain);
    return container;
  }
  for (const option of options) {
    if (!reference.activities?.includes(option.id)) continue;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "reference-activity-chip";
    chip.textContent = option.label;
    chip.title = `在 Process 页查看「${option.label}」`;
    chip.onclick = (event) => {
      event.stopPropagation();
      jumpToProcessGroup(item, option.id);
    };
    container.append(chip);
  }
  return container;
}

function fillReferencePanel(panel, item) {
  const section = panel.querySelector('[data-result-tab="Reference"]');
  const files = ensureReferenceFiles(item);
  const selectedCount = files.filter((file) => file.selected).length;
  const gateIssues = (item && item.referenceGateIssues) || [];
  const gateBlock = section.querySelector("#referenceGateIssues");
  if (gateBlock) {
    gateBlock.hidden = !gateIssues.length;
    gateBlock.querySelector("ul").replaceChildren(
      ...gateIssues.map((issue) => {
        const li = document.createElement("li");
        li.textContent = `${issue.label || issue.name} — ${issue.reason}`;
        return li;
      }),
    );
  }
  const issueNames = new Set(gateIssues.map((issue) => issue.name));
  section.querySelector("#referenceSelectAll").disabled = !files.length;
  section.querySelector("#referenceRows").replaceChildren(
    ...files.map((file) => {
      const row = rowTemplate("referenceRowTemplate").cloneNode(true);
      row.dataset.referenceRow = file.id;
      if (issueNames.has(file.name)) row.classList.add("reference-row-invalid");
      const check = row.querySelector(".recording-check");
      check.dataset.referenceCheck = file.id;
      const displayName = file.kind === "variable" ? file.label || file.name : file.name;
      check.setAttribute("aria-label", "Select " + displayName);
      check.checked = !!file.selected;
      const isVariable = file.kind === "variable";
      const span = row.querySelector("span.reference-name");
      const link = row.querySelector("a.reference-name");
      span.hidden = !isVariable;
      link.hidden = isVariable;
      if (isVariable) {
        span.textContent = displayName;
      } else {
        link.setAttribute("download", file.name);
        link.textContent = file.name;
        if (file.persistedId) {
          link.removeAttribute("href");
          if (window.flowlink?.reference?.fileUrl && appState.currentFlow) {
            void window.flowlink.reference
              .fileUrl({
                taskCode: appState.currentFlow.code || appState.activeFlowKey,
                recordingId: item?.recordingId,
                fileId: file.persistedId,
              })
              .then((url) => {
                if (link.isConnected) link.href = url;
              })
              .catch(() => undefined);
          }
        } else if (file.url) {
          link.href = file.url;
        }
      }
      const rawFileType = String(file.type || "");
      const mappedFileType = referenceTypeDisplayMap?.[rawFileType.toLowerCase()];
      row.querySelector('[data-slot="type"]').textContent = isVariable
        ? displayTypeOf(file.variableType || "string")
        : mappedFileType || rawFileType;
      row.querySelector('[data-slot="locator"]').textContent = isVariable
        ? file.locator || ""
        : "";
      row.querySelector('[data-slot="required"]').textContent =
        isVariable && file.required ? "是" : "";
      const rulesCell = row.querySelector('[data-slot="validation"]');
      rulesCell.textContent = isVariable ? file.rules || "" : "";
      if (isVariable && file.rules) rulesCell.title = file.rules;
      row
        .querySelector('[data-slot="activities"]')
        .replaceChildren(referenceActivityChips(item, file));
      row.querySelector('[data-slot="value"]').textContent = isVariable
        ? isFileClassType(file.variableType)
          ? file.attachment?.name || ""
          : file.secret && file.value
            ? "••••••"
            : file.value || ""
        : "";
      const [edit, remove] = row.querySelectorAll(
        ".reference-row-actions .icon-button",
      );
      // 持久化文件行不提供编辑（重命名未在契约内；删除后重新上传即可）
      edit.hidden = !!file.persistedId;
      edit.dataset.referenceEdit = file.id;
      edit.setAttribute("aria-label", "Update " + displayName);
      remove.dataset.referenceDelete = file.id;
      remove.setAttribute("aria-label", "Delete " + displayName);
      return row;
    }),
  );
  section.querySelector("#referenceStatus").textContent =
    item?.referenceLoadError || "";
  section.querySelector("#referenceDownload").disabled = !selectedCount;
  section.querySelector("#referenceAdd").disabled = !!(
    item?.referenceVariablesLoading || item?.referenceLoadError
  );
}

function fillMetricPanel(panel) {
  const state = metricPreference();
  panel.querySelector("[data-metric-groups]").replaceChildren(
    ...metricChoices.map(([name, options]) => {
      const group = rowTemplate("metricGroupTemplate").cloneNode(true);
      group.setAttribute("aria-label", name);
      group.querySelector("h3").textContent = name;
      group.querySelector(".metric-consent-options").replaceChildren(
        ...options.map(([id, label]) => {
          const row = rowTemplate("metricRowTemplate").cloneNode(true);
          const input = row.querySelector("input");
          input.dataset.metricChoice = id;
          input.checked = state.selected.includes(id);
          row.querySelector("span").textContent = label;
          return row;
        }),
      );
      return group;
    }),
  );
  panel.querySelector("#metricConsentStatus").textContent = state.message;
}

function fillRecordPanel(panel, item) {
  const section = panel.querySelector('[data-result-tab="Record"]');
  const media = item?.media || {},
    screenshots = media.screenshots || [];
  const name = item?.name || "Recording";
  const playerRoot = section.querySelector(".rrweb-player-root");
  const video = section.querySelector("video");
  const preview = section.querySelector(
    ".recording-frame-preview:not(.recording-frame-empty)",
  );
  if (media.rrwebDir) {
    // rrweb 录制：DOM 事件回放优先，旧 video/poster 管线隐藏。
    video.hidden = true;
    video.removeAttribute("src");
    preview.hidden = true;
    section.querySelector(".recording-frame-empty").hidden = true;
    section.querySelector(".recording-media-name").textContent =
      name + " - rrweb replay";
    renderRecordingScreenshots(section, screenshots);
    mountRrwebPlayer(playerRoot, media.rrwebDir);
    return;
  }
  teardownRrwebPlayer(playerRoot);
  const poster = media.posterFile
    ? "file:///" + String(media.posterFile).replace(/\\/g, "/")
    : screenshots[0]?.image || "";
  video.hidden = !media.videoURL;
  if (media.videoURL) {
    video.setAttribute("aria-label", name + " video");
    video.src = media.videoURL;
  } else {
    video.removeAttribute("src");
  }
  const showPreview = !media.videoURL && !!poster;
  preview.hidden = !showPreview;
  if (showPreview) {
    const img = preview.querySelector("img");
    img.src = poster;
    img.alt = name + " poster";
  }
  section.querySelector(".recording-frame-empty").hidden =
    !!media.videoURL || !!poster;
  section.querySelector(".recording-media-name").textContent =
    name + (media.videoURL ? ".webm" : " - frame recording");
  renderRecordingScreenshots(section, screenshots);
}

function renderRecordingScreenshots(section, screenshots) {
  const wall = section.querySelector(".recording-screenshots");
  // 步骤截图墙：无截图（旧录制 / 步骤截图采集被禁用）时显示空态说明，不渲染占位块。
  wall.hidden = false;
  if (!screenshots.length) {
    const empty = document.createElement("p");
    empty.className = "recording-screenshots-empty";
    empty.textContent =
      "这段录制没有步骤截图（历史录制，或步骤截图采集已用 FLOWLINK_DISABLE_RECORDER_SHOTS 禁用）。";
    wall.replaceChildren(empty);
    return;
  }
  wall.replaceChildren(
    ...screenshots.map((file) => {
      const shot = rowTemplate("recordingScreenshotTemplate").cloneNode(true);
      shot.dataset.screenshotZoom = file.image;
      shot.setAttribute("aria-label", "Zoom " + file.name);
      const img = shot.querySelector("img");
      img.src = file.image;
      img.alt = file.name;
      shot.querySelector("span").textContent = file.name;
      return shot;
    }),
  );
}

/* ================================================================
 * rrweb 回放器（Record 标签页）：每个标签页一个 Replayer 实例，
 * 由统一主时钟按 activation 时间线驱动显示与播放。
 * ================================================================ */
let rrwebPlayerSession = null;
let rrwebPlayerMountId = 0;
/** mountRrwebPlayer 的加载快照：诊断报告在播放器未挂载/挂载失败时也要能给出事实。 */
let rrwebDiag = null;

function teardownRrwebPlayer(root) {
  if (rrwebPlayerSession) {
    const session = rrwebPlayerSession;
    rrwebPlayerSession = null;
    session.destroy();
  }
  rrwebDiag = null;
  if (!root) return;
  root.hidden = true;
  root.querySelector(".rrweb-player-stage")?.replaceChildren();
  root.querySelector(".rrweb-tabs")?.replaceChildren();
  const errorBox = root.querySelector(".rrweb-error");
  if (errorBox) {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }
  const diagnostic = root.querySelector(".rrweb-diagnostic");
  if (diagnostic) diagnostic.hidden = true;
}

function rrwebPlayerNotice(text) {
  const node = document.createElement("div");
  node.className = "rrweb-notice";
  node.textContent = text;
  return node;
}

function rrwebTimeLabel(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function copyTextFallback(text, done) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    if (document.execCommand("copy")) done?.();
    else showFlowlinkNotice("复制失败，请手动选择报告文本复制。", "warn");
  } catch {
    showFlowlinkNotice("复制失败，请手动选择报告文本复制。", "warn");
  }
  textarea.remove();
}

/** 统计 document.styleSheets 中 .replayer-* 规则命中情况（跨域表记 access denied）。 */
function rrwebVendorCssDiagnostics() {
  const result = { sheets: 0, denied: 0, rules: 0, matchedSheets: [] };
  const countRules = (rules, sheetLabel) => {
    let found = 0;
    for (const rule of rules) {
      const selector = rule.selectorText || "";
      if (selector.includes(".replayer-")) found++;
      const nested = rule.cssRules;
      if (nested) found += countRules(nested, sheetLabel);
    }
    if (found) result.matchedSheets.push(`${sheetLabel} (${found})`);
    return found;
  };
  for (const sheet of Array.from(document.styleSheets || [])) {
    result.sheets++;
    const label = sheet.href || "(inline)";
    try {
      result.rules += countRules(Array.from(sheet.cssRules || []), label);
    } catch {
      result.denied++;
      result.matchedSheets.push(`${label} (access denied)`);
    }
  }
  return result;
}

/** 采集当前回放环境事实，生成纯文本诊断报告；任何子项失败都不抛异常。 */
function collectRrwebDiagnostics(root) {
  const lines = [];
  const push = (line) => lines.push(line);
  push("FlowLink rrweb replay diagnostics");
  push("generated: " + new Date().toISOString());
  push("");
  push("[load]");
  const diag = rrwebDiag;
  if (!diag) {
    push("phase: not-mounted (no rrweb session for the current item)");
  } else {
    push("phase: " + diag.phase);
    push("dir: " + (diag.dir || "(unknown)"));
    if (diag.error) push("error: " + diag.error);
    push(
      "tabs loaded: " +
        (diag.tabs?.length || 0) +
        " (usable: " +
        (diag.usableTabs || 0) +
        ")",
    );
    push("total events: " + (diag.totalEvents || 0));
    push("activations: " + (diag.activations || 0));
    for (const [index, tab] of (diag.tabs || []).entries())
      push(
        "  tab #" +
          (index + 1) +
          ' "' +
          (tab.label || "") +
          '": events=' +
          tab.events +
          " metaSnapshots=" +
          tab.metaSnapshots,
      );
    push(
      "stylesMissed (fallback inline styles injected): " +
        (diag.stylesMissed ? "yes" : "no"),
    );
  }
  push("");
  push("[vendor css]");
  try {
    const css = rrwebVendorCssDiagnostics();
    push(
      "styleSheets scanned: " +
        css.sheets +
        " (access denied: " +
        css.denied +
        ")",
    );
    push(".replayer-* rules found: " + css.rules);
    for (const entry of css.matchedSheets) push("  " + entry);
  } catch (err) {
    push("vendor css check failed: " + (err?.message || err));
  }
  push("");
  push("[live session]");
  const describeEl = (el) => {
    if (!el) return "(missing)";
    try {
      const cs = getComputedStyle(el);
      return (
        "position=" +
        cs.position +
        " display=" +
        cs.display +
        " client=" +
        el.clientWidth +
        "x" +
        el.clientHeight
      );
    } catch (err) {
      return "(computed style failed: " + (err?.message || err) + ")";
    }
  };
  const describeRect = (el) => {
    if (!el) return "(missing)";
    try {
      const r = el.getBoundingClientRect();
      return (
        "rect=" +
        Math.round(r.x) +
        "," +
        Math.round(r.y) +
        " " +
        Math.round(r.width) +
        "x" +
        Math.round(r.height)
      );
    } catch (err) {
      return "(rect failed: " + (err?.message || err) + ")";
    }
  };
  const session = rrwebPlayerSession;
  if (!session || !session.players?.size) {
    push("session: not mounted");
  } else {
    for (const entry of session.players.values()) {
      push('tab "' + entry.label + '":');
      try {
        const meta = entry.replayer.getMetaData();
        push(
          "  meta: startTime=" +
            meta.startTime +
            " totalTime=" +
            meta.totalTime,
        );
      } catch (err) {
        push("  meta: (getMetaData failed: " + (err?.message || err) + ")");
      }
      const wrapper = entry.replayer.wrapper;
      push("  wrapper: " + describeEl(wrapper));
      const iframe = wrapper?.querySelector("iframe");
      push("  iframe: " + describeRect(iframe) + " " + describeEl(iframe));
      try {
        const doc = iframe?.contentDocument;
        push(
          "  iframe-doc: " +
            (doc
              ? "readyState=" +
                doc.readyState +
                " bodyChildren=" +
                (doc.body ? doc.body.childElementCount : "no-body") +
                " sheets=" +
                doc.styleSheets.length +
                " htmlBg=" +
                (doc.documentElement
                  ? getComputedStyle(doc.documentElement).backgroundColor
                  : "?")
              : "NULL"),
        );
      } catch (err) {
        push("  iframe-doc: (access failed: " + (err?.message || err) + ")");
      }
      push("  mouse: " + describeEl(wrapper?.querySelector(".replayer-mouse")));
      push(
        "  mouse-tail: " +
          describeEl(wrapper?.querySelector(".replayer-mouse-tail")),
      );
      push(
        "  tab-view: hidden=" +
          entry.container.hidden +
          " client=" +
          entry.container.clientWidth +
          "x" +
          entry.container.clientHeight,
      );
    }
  }
  push("");
  push("[layout]");
  try {
    const stage = root?.querySelector(".rrweb-player-stage");
    if (stage) {
      const cs = getComputedStyle(stage);
      push(
        "stage: client=" +
          stage.clientWidth +
          "x" +
          stage.clientHeight +
          " styleHeight=" +
          (stage.style.height || "(none)") +
          " display=" +
          cs.display +
          " position=" +
          cs.position +
          " overflow=" +
          cs.overflow,
      );
    } else push("stage: (missing)");
    const views = root
      ? Array.from(root.querySelectorAll(".rrweb-tab-view"))
      : [];
    push("tab-views: " + views.length);
    for (const [index, view] of views.entries())
      push(
        "  view #" +
          (index + 1) +
          ": hidden=" +
          view.hidden +
          " client=" +
          view.clientWidth +
          "x" +
          view.clientHeight,
      );
    if (root) {
      push(
        "player-root: hidden=" +
          root.hidden +
          " client=" +
          root.clientWidth +
          "x" +
          root.clientHeight,
      );
      const errorBox = root.querySelector(".rrweb-error");
      push(
        "error-box: hidden=" +
          (errorBox?.hidden ?? "(missing)") +
          " text=" +
          JSON.stringify(errorBox?.textContent || ""),
      );
    }
  } catch (err) {
    push("layout check failed: " + (err?.message || err));
  }
  return lines.join("\n");
}

function showRrwebDiagnostics(root) {
  if (!root) return;
  const box = root.querySelector(".rrweb-diagnostic");
  const report = box?.querySelector(".rrweb-diagnostic-report");
  if (!box || !report) return;
  let text;
  try {
    text = collectRrwebDiagnostics(root);
  } catch (err) {
    text = "diagnostics failed: " + (err?.message || err);
  }
  report.textContent = text;
  box.hidden = false;
  report.focus?.();
}

async function mountRrwebPlayer(root, rrwebDir) {
  if (!root) return;
  teardownRrwebPlayer(root);
  root.hidden = false;
  const mountId = ++rrwebPlayerMountId;
  const stage = root.querySelector(".rrweb-player-stage");
  const tabsRow = root.querySelector(".rrweb-tabs");
  const toggleBtn = root.querySelector(".rrweb-toggle");
  const seek = root.querySelector(".rrweb-seek");
  const timeLabel = root.querySelector(".rrweb-time");
  const followBtn = root.querySelector(".rrweb-follow");
  const errorBox = root.querySelector(".rrweb-error");
  const showError = (message) => {
    if (rrwebDiag) {
      rrwebDiag.phase = "error";
      rrwebDiag.error = message;
    }
    stage.replaceChildren();
    tabsRow.replaceChildren();
    errorBox.hidden = false;
    errorBox.textContent = message;
    timeLabel.textContent = "0:00 / 0:00";
    seek.max = 0;
    seek.value = 0;
  };
  // 诊断入口在任何阶段（含加载失败）都必须可用，故在最早的 early return 之前绑定。
  const diagnosticBox = root.querySelector(".rrweb-diagnostic");
  const diagnoseBtn = root.querySelector(".rrweb-diagnose");
  if (diagnoseBtn) diagnoseBtn.onclick = () => showRrwebDiagnostics(root);
  const copyBtn = root.querySelector(".rrweb-diagnostic-copy");
  if (copyBtn)
    copyBtn.onclick = () => {
      const report = diagnosticBox?.querySelector(".rrweb-diagnostic-report");
      const text = report?.textContent || "";
      if (!text) return;
      const done = () => showFlowlinkNotice("诊断报告已复制。");
      if (navigator.clipboard?.writeText)
        navigator.clipboard.writeText(text).then(done, () =>
          copyTextFallback(text, done),
        );
      else copyTextFallback(text, done);
    };
  const closeDiagBtn = root.querySelector(".rrweb-diagnostic-close");
  if (closeDiagBtn && diagnosticBox) closeDiagBtn.onclick = () => (diagnosticBox.hidden = true);
  if (diagnosticBox) diagnosticBox.hidden = true;
  rrwebDiag = {
    dir: rrwebDir,
    phase: "loading",
    startedAt: new Date().toISOString(),
    tabs: [],
    totalEvents: 0,
    usableTabs: 0,
    activations: 0,
    stylesMissed: false,
    error: "",
  };
  stage.replaceChildren(rrwebPlayerNotice("正在加载录制数据…"));
  errorBox.hidden = true;

  let data;
  try {
    data = await window.flowlink.recording.loadRrweb(rrwebDir);
  } catch (err) {
    showError(`录制数据加载失败：${err?.message || err}`);
    return;
  }
  if (mountId !== rrwebPlayerMountId) return; // 用户已切换到其他录制
  const Replayer = window.__flowlinkRrweb?.Replayer;
  if (typeof Replayer !== "function") {
    showError(
      "rrweb 播放器不可用（dist/renderer-vendor.js 缺失或未包含 Replayer），请重新构建。",
    );
    return;
  }
  const usableTabs = (data.tabs || []).filter(
    (tab) =>
      Array.isArray(tab.events) &&
      tab.events.length >= 2 &&
      // 无全量快照事件的流永远画不出画面（黑屏静默），按不可回放过滤。
      tab.events.some((event) => event && event.type === 2),
  );
  if (!usableTabs.length) {
    showError("这段录制没有可回放的 rrweb 事件。");
    return;
  }
  rrwebDiag.phase = "mounted";
  rrwebDiag.tabs = usableTabs.map((tab) => ({
    tabId: tab.tabId,
    label: tab.label || "",
    events: tab.events.length,
    metaSnapshots: tab.events.filter((event) => event && event.type === 2)
      .length,
  }));
  rrwebDiag.totalEvents = usableTabs.reduce(
    (sum, tab) => sum + tab.events.length,
    0,
  );
  rrwebDiag.usableTabs = usableTabs.length;
  rrwebDiag.activations = (data.activations || []).length;

  const session = {
    players: new Map(),
    activationOffsets: [],
    base: 0,
    duration: 0,
    time: 0,
    playing: false,
    manualTab: null,
    current: null,
    raf: 0,
    lastTick: 0,
    destroy() {
      cancelAnimationFrame(this.raf);
      for (const entry of this.players.values()) {
        try {
          entry.replayer.pause(0);
        } catch {}
        try {
          entry.replayer.destroy?.();
        } catch {}
        entry.isPlaying = false;
      }
      this.players.clear();
    },
  };
  rrwebPlayerSession = session;

  // 逐标签页建 Replayer；全部建完后统一量取首个快照尺寸再缩放、再隐藏非活动页。
  let reference = null;
  for (const tab of usableTabs) {
    const container = document.createElement("div");
    container.className = "rrweb-tab-view";
    stage.appendChild(container);
    let replayer;
    try {
      replayer = new Replayer(tab.events, {
        root: container,
        mouseTail: true,
        showWarning: false,
      });
    } catch (err) {
      container.remove();
      console.error("[rrweb] Replayer 创建失败：", err);
      continue;
    }
    const meta = replayer.getMetaData();
    const entry = {
      tabId: tab.tabId,
      label: tab.label || `Tab ${session.players.size + 1}`,
      container,
      replayer,
      // 该标签页时间轴在全局时间轴上的偏移与时长（毫秒）
      offset: 0,
      duration: Math.max(0, meta.totalTime),
      isPlaying: false,
      btn: null,
    };
    session.players.set(entry.tabId, entry);
    try {
      replayer.pause(0);
    } catch {}
    if (!reference) reference = entry;
  }
  if (!session.players.size) {
    showError("rrweb 事件无法解析为可回放的时间轴。");
    return;
  }

  // vendor.css 命中检测：rrweb 基础样式未生效时 mouse/mouse-tail 按文档流排版，
  // 会把回放 iframe 挤出舞台（黑屏）。未命中 → 向各播放器根节点注入兜底内联
  // 样式（wrapper/iframe/mouse-tail 定位三件套）并控制台告警；样式与渲染
  // 双失败时由下方量测超时兜底转为显式错误，绝不静默黑屏。
  const computedPosition = (el) => {
    try {
      return el ? getComputedStyle(el).position : "";
    } catch {
      return "";
    }
  };
  let stylesMissed = false;
  for (const entry of session.players.values()) {
    const wrapper = entry.replayer.wrapper;
    if (!wrapper) continue;
    const tail = wrapper.querySelector(".replayer-mouse-tail");
    const mouse = wrapper.querySelector(".replayer-mouse");
    if (computedPosition(tail || mouse) === "absolute") continue;
    stylesMissed = true;
    wrapper.style.position = "relative";
    const iframe = wrapper.querySelector("iframe");
    if (iframe) {
      iframe.style.display = "block";
      iframe.style.position = "relative";
    }
    if (mouse) mouse.style.position = "absolute";
    if (tail) {
      tail.style.position = "absolute";
      tail.style.pointerEvents = "none";
    }
  }
  if (rrwebDiag) rrwebDiag.stylesMissed = stylesMissed;
  if (stylesMissed) {
    console.warn(
      "[rrweb] 基础样式未生效（dist/renderer-vendor.css 缺失或加载失败），已注入兜底内联样式。",
    );
  }

  session.base = Math.min(
    ...[...session.players.values()].map((entry) => {
      const meta = entry.replayer.getMetaData();
      return meta.startTime;
    }),
  );
  for (const entry of session.players.values()) {
    entry.offset = entry.replayer.getMetaData().startTime - session.base;
  }
  session.duration = Math.max(
    ...[...session.players.values()].map(
      (entry) => entry.offset + entry.duration,
    ),
    0,
  );
  session.activationOffsets = (data.activations || [])
    .filter((a) => typeof a?.ts === "number" && session.players.has(a.tabId))
    .map((a) => ({ offset: a.ts - session.base, tabId: a.tabId }))
    .sort((a, b) => a.offset - b.offset);

  // 缩放：按第一个标签页的录制视口比例适配舞台宽度。
  // 量测必须等 iframe 真实渲染：rrweb 的 iframe 文档是异步创建的，构造完成
  // 瞬间 rect 常为 0×0（真机实测 t=0 为 0×0、约 1.2s 后才正常），按 0 量测
  // 会把舞台高度算错、内容出不了可视区（回放黑屏）。rAF/timeout 双驱动轮询
  // 上限 3s，期间显示加载态；超时用兜底尺寸继续，不阻塞回放。
  const measureNotice = rrwebPlayerNotice("正在准备回放画面…");
  stage.appendChild(measureNotice);
  const referenceRect = () => {
    try {
      return reference.replayer.iframe?.getBoundingClientRect() || null;
    } catch {
      return null;
    }
  };
  let docWidth = 0;
  let docHeight = 0;
  await new Promise((resolve) => {
    const deadline = performance.now() + 3000;
    const poll = () => {
      if (mountId !== rrwebPlayerMountId) return resolve();
      const rect = referenceRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        docWidth = rect.width;
        docHeight = rect.height;
        return resolve();
      }
      if (performance.now() >= deadline) return resolve();
      // rAF 优先（可见时最平滑），120ms timeout 兜底（窗口隐藏时 rAF 停发）。
      let settled = false;
      const tick = () => {
        if (settled) return;
        settled = true;
        poll();
      };
      requestAnimationFrame(tick);
      setTimeout(tick, 120);
    };
    poll();
  });
  measureNotice.remove();
  if (mountId !== rrwebPlayerMountId) return;
  if (!docWidth && stylesMissed) {
    showError(
      "回放器无法渲染画面：基础样式（dist/renderer-vendor.css）未加载，且播放器尺寸量测超时。请运行 npm run build 重新构建后重启应用。",
    );
    return;
  }
  try {
    docWidth = docWidth || 1280;
    docHeight = docHeight || 720;
    const stageWidth = Math.max(240, stage.clientWidth || 800);
    const scale = Math.min(2, stageWidth / docWidth);
    for (const entry of session.players.values()) {
      entry.replayer.wrapper.style.transformOrigin = "top left";
      entry.replayer.wrapper.style.transform = `scale(${scale})`;
    }
    stage.style.height = `${Math.min(560, Math.round(docHeight * scale))}px`;
  } catch {}

  // 标签按钮
  for (const entry of session.players.values()) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rrweb-tab-btn";
    btn.textContent = entry.label;
    btn.title = entry.label;
    btn.addEventListener("click", () => {
      session.manualTab = entry.tabId;
      followBtn.hidden = false;
      applyView();
    });
    entry.btn = btn;
    tabsRow.appendChild(btn);
  }
  followBtn.addEventListener("click", () => {
    session.manualTab = null;
    followBtn.hidden = true;
    applyView();
  });

  const activeTabAt = (time) => {
    let winner = null;
    for (const a of session.activationOffsets) {
      if (time >= a.offset) winner = session.players.get(a.tabId);
      else break;
    }
    return winner || reference;
  };

  const updateTimeUi = () => {
    seek.max = String(Math.max(0, Math.round(session.duration)));
    seek.value = String(Math.min(session.duration, Math.round(session.time)));
    timeLabel.textContent = `${rrwebTimeLabel(session.time)} / ${rrwebTimeLabel(session.duration)}`;
  };

  const setToggleLabel = () => {
    toggleBtn.textContent = session.playing ? "Pause" : "Play";
  };

  function applyView() {
    const desired = session.manualTab
      ? session.players.get(session.manualTab) || reference
      : activeTabAt(session.time);
    session.current = desired;
    for (const entry of session.players.values()) {
      const show = entry === desired;
      entry.container.hidden = !show;
      entry.btn?.classList.toggle("is-active", show);
      if (!show && entry.isPlaying) {
        try {
          entry.replayer.pause();
        } catch {}
        entry.isPlaying = false;
      }
    }
    const local = Math.min(
      desired.duration,
      Math.max(0, session.time - desired.offset),
    );
    if (session.playing && local < desired.duration) {
      try {
        desired.replayer.play(local);
        desired.isPlaying = true;
      } catch {}
    } else {
      try {
        desired.replayer.pause(local);
      } catch {}
      desired.isPlaying = false;
    }
    updateTimeUi();
  }

  const startPlayback = () => {
    if (session.time >= session.duration) session.time = 0;
    session.playing = true;
    session.lastTick = performance.now();
    setToggleLabel();
    applyView();
  };
  const pausePlayback = () => {
    session.playing = false;
    setToggleLabel();
    applyView();
  };

  toggleBtn.addEventListener("click", () => {
    if (session.playing) pausePlayback();
    else startPlayback();
  });
  seek.addEventListener("input", () => {
    session.time = Math.min(session.duration, Math.max(0, Number(seek.value) || 0));
    applyView();
  });

  const tick = (now) => {
    session.raf = requestAnimationFrame(tick);
    const dt = session.lastTick ? now - session.lastTick : 0;
    session.lastTick = now;
    if (!session.playing) return;
    session.time = Math.min(session.duration, session.time + dt);
    if (!session.manualTab && activeTabAt(session.time) !== session.current) {
      applyView();
    } else {
      updateTimeUi();
    }
    if (session.time >= session.duration) {
      session.playing = false;
      setToggleLabel();
      applyView();
    }
  };
  session.raf = requestAnimationFrame(tick);

  // 只清加载提示，绝不移动 tab-view 容器：iframe 一旦脱离文档其 document 即销毁，
  // 重新插入产生新空文档，rrweb 2.2 的沙箱注册（WeakSet）随之失效，之后所有
  // FullSnapshot 重建静默抛 REBUILD_TARGET_ERROR —— 回放永久黑屏的根因。
  stage.querySelectorAll(".rrweb-notice").forEach((node) => node.remove());
  applyView();
}

// 画布右键菜单（步骤/组）为 position:fixed：点击菜单外任意处关闭。
// canvas.onclick 只覆盖画布内，画布外（AI 面板等）的点击在此统一关闭。
document.addEventListener("pointerdown", (e) => {
  if (e.target.closest("#canvasStepMenu,#canvasGroupMenu")) return;
  const stepMenu = document.getElementById("canvasStepMenu");
  if (stepMenu && !stepMenu.hidden) {
    stepMenu.hidden = true;
    stepMenu.dataset.stepIndex = "";
  }
  const groupMenu = document.getElementById("canvasGroupMenu");
  if (groupMenu && !groupMenu.hidden) {
    groupMenu.hidden = true;
    groupMenu.dataset.groupId = "";
  }
});

function currentAssistantContext() {
  const item = currentAssistantItem();
  return item?.analyzed ? item : recordingSession().guideAssistant;
}

function ensureAssistantData(item) {
  const state = recordingSession();
  state.aiConversations ??= new Map();
  // Replay（Test）标签页使用独立对话：录制项的聊天按标签页拆分，
  // Replay 中的消息（如回放诊断）不与其他标签页的对话互通。
  const replay = item !== state.guideAssistant && item?.resultTab === "Test";
  const key =
    (item === state.guideAssistant
      ? "guide"
      : String(item.recordingId || item.id || "current")) +
    (replay ? "-replay" : "");
  let conversation = state.aiConversations.get(key);
  if (!conversation) {
    // 仅首个对话继承 item 上已有的聊天；其余标签页从空白开始，避免共享同一数组。
    const inherit = !replay && !item.chatScopeClaimed;
    item.chatScopeClaimed = true;
    conversation = {
      messages: inherit && Array.isArray(item.chat) ? item.chat : [],
      draft:
        inherit && typeof item.chatDraft === "string" ? item.chatDraft : "",
    };
    state.aiConversations.set(key, conversation);
  }
  item.steps ??= [];
  item.chat = conversation.messages;
  item.chatDraft = conversation.draft;
  return conversation;
}

function setAssistantDraft(item, draft) {
  const conversation = ensureAssistantData(item);
  conversation.draft = draft;
  item.chatDraft = draft;
}

const REFINE_PRESETS = [
  "Group steps into labeled stages",
  "Remove redundant or accidental steps",
  "Add stability waits around page transitions",
  "Add assertions for key outcomes",
  "Move repeated text inputs into Reference variables",
];

// 已勾选预设 → 可移除 chips（局部刷新，不触发面板重渲染）。
function renderRefineChips(quickHost, state) {
  const chipsHost = quickHost.querySelector("[data-refine-chips]");
  if (!chipsHost) return;
  const indices = state.aiRefinePresetIndices || [];
  chipsHost.hidden = !indices.length;
  chipsHost.replaceChildren(
    ...indices.map((index) => {
      const chip = rowTemplate("chatChipTemplate").cloneNode(true);
      chip.textContent = REFINE_PRESETS[index];
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "chip-remove";
      remove.setAttribute("aria-label", "Remove preset " + REFINE_PRESETS[index]);
      remove.textContent = "×";
      remove.onclick = () => {
        state.aiRefinePresetIndices = (state.aiRefinePresetIndices || []).filter(
          (i) => i !== index,
        );
        const input = quickHost.querySelector(
          `input[data-refine-preset="${index}"]`,
        );
        if (input) input.checked = false;
        renderRefineChips(quickHost, state);
      };
      chip.appendChild(remove);
      return chip;
    }),
  );
}

// Test 失败预设项：点击才把失败上下文发给 AI（复用 replayFailure 默认文案）。
function analyzeLastFailure() {
  const recording = currentAssistantItem();
  if (!recording) return;
  const results = recording.testResults || [];
  const failedSteps = results
    .map((result, index) => ({ index, ...(result || {}) }))
    .filter((entry) => entry.status === "fail");
  if (!failedSteps.length) return;
  void startAIAdvice({
    mode: "replay-failure",
    items: [recording],
    failureContext: { ok: false, failedSteps, allResults: results },
  });
}

function submitRefineOptions() {
  const state = recordingSession();
  // 勾选态存在 state（aiRefinePresetIndices），DOM 重建不丢；提交时组装
  // 多行结构化指令：每勾选项一行 “- <preset>”，空行后跟自由文本。
  const presets = (state.aiRefinePresetIndices || [])
    .map((index) => REFINE_PRESETS[index])
    .filter(Boolean);
  const freeText = $("refineFreeText")?.value.trim() || "";
  const instruction =
    [
      presets.length ? presets.map((preset) => `- ${preset}`).join("\n") : "",
      freeText,
    ]
      .filter(Boolean)
      .join("\n\n") ||
    "Sanitize and structure the selected material(s) into labeled stages, removing redundant or accidental steps.";
  state.aiMode = undefined;
  state.aiRefineFormBuilt = false;
  // 提交时的显式来源：打开菜单时的勾选快照（一次性使用后清空）。
  const refineSources = state.aiRefineSources || [];
  state.aiRefineSources = [];
  invokeAIMerge("input", instruction, {
    forceMaterial: true,
    refinePresets: presets,
    refineText: freeText,
    refineSources,
  });
}

/* ---------------- @ 提及与附件（录制 id 进 UI 状态，Flow 载荷只在主进程组装） ---------------- */

function aiAttachmentItems(ids) {
  const state = recordingSession();
  const list = Array.isArray(ids) ? ids : state.aiAttachments || [];
  const resolved = [];
  for (const id of list) {
    const item = (state.items || []).find((entry) => (entry.recordingId || entry.id) === id);
    if (item && !resolved.includes(item)) resolved.push(item);
  }
  return resolved;
}

function renderAttachmentChips() {
  const state = recordingSession();
  const box = $("assistantAttachments");
  if (!box) return;
  const items = aiAttachmentItems();
  box.replaceChildren(
    ...items.map((item) => {
      const chip = rowTemplate("attachmentChipTemplate").cloneNode(true);
      chip.querySelector("[data-chip-name]").textContent = "@" + item.name;
      const remove = chip.querySelector("[data-attachment-remove]");
      remove.dataset.attachmentRemove = item.recordingId || item.id;
      remove.setAttribute(
        "aria-label",
        "Remove attachment " + item.name,
      );
      return chip;
    }),
  );
  box.hidden = items.length === 0;
  box.onclick = (e) => {
    const remove = e.target.closest("[data-attachment-remove]");
    if (!remove) return;
    state.aiAttachments = (state.aiAttachments || []).filter((id) => id !== remove.dataset.attachmentRemove);
    renderAttachmentChips();
  };
}

const mentionPickerState = { open: false, items: [], active: 0, tokenStart: 0, caret: 0 };

function mentionCandidates(query) {
  const state = recordingSession();
  const q = String(query || "").toLowerCase();
  return (state.items || [])
    .filter((item) => item.name && (!q || String(item.name).toLowerCase().includes(q)))
    .slice(0, 8);
}

function mentionQueryAtCaret(input) {
  if (!input) return null;
  const caret = input.selectionStart ?? input.value.length;
  if (caret !== input.selectionEnd) return null;
  const before = input.value.slice(0, caret);
  const match = before.match(/(^|\s)@([\w.\-À-ɏ㐀-鿿]*)$/u);
  if (!match) return null;
  return { tokenStart: caret - match[2].length - 1, query: match[2], caret };
}

function mentionOptionNode(item, index) {
  const option = rowTemplate("mentionOptionTemplate").cloneNode(true);
  const active = index === mentionPickerState.active;
  option.classList.toggle("active", active);
  option.dataset.mentionIndex = index;
  option.setAttribute("aria-selected", String(active));
  option.querySelector(".mention-name").textContent = item.name;
  const badge = item.summary ? "Refined" : item.recorded ? "Record" : "";
  option.querySelector(".mention-badge.refined").hidden = badge !== "Refined";
  option.querySelector(".mention-badge.record").hidden = badge !== "Record";
  return option;
}

function updateMentionPicker(input) {
  const picker = $("mentionPicker");
  if (!picker) return;
  const at = mentionQueryAtCaret(input);
  const items = at ? mentionCandidates(at.query) : [];
  mentionPickerState.open = items.length > 0;
  mentionPickerState.items = items;
  mentionPickerState.active = 0;
  if (at) {
    mentionPickerState.tokenStart = at.tokenStart;
    mentionPickerState.caret = at.caret;
  }
  picker.hidden = !mentionPickerState.open;
  if (mentionPickerState.open) {
    picker.replaceChildren(
      ...items.map((item, index) => mentionOptionNode(item, index)),
    );
    picker.setAttribute("aria-expanded", "true");
  } else {
    picker.replaceChildren();
    picker.setAttribute("aria-expanded", "false");
  }
}

function closeMentionPicker() {
  mentionPickerState.open = false;
  mentionPickerState.items = [];
  mentionPickerState.active = 0;
  const picker = $("mentionPicker");
  if (picker) {
    picker.hidden = true;
    picker.replaceChildren();
    picker.setAttribute("aria-expanded", "false");
  }
}

function chooseMention(item) {
  const state = recordingSession();
  const id = item.recordingId || item.id;
  state.aiAttachments ??= [];
  if (!state.aiAttachments.includes(id)) state.aiAttachments.push(id);
  const input = $("assistantInput");
  if (input) {
    input.value = input.value.slice(0, mentionPickerState.tokenStart) + input.value.slice(mentionPickerState.caret);
    setAssistantDraft(currentAssistantContext(), input.value);
  }
  const caret = mentionPickerState.tokenStart;
  closeMentionPicker();
  renderAIPanel();
  const restored = $("assistantInput");
  if (restored) {
    restored.focus();
    try {
      restored.setSelectionRange(caret, caret);
    } catch {
      /* textarea 支持.setSelectionRange；防御性忽略 */
    }
  }
}

function bindMentionPicker() {
  const picker = $("mentionPicker");
  if (!picker) return;
  picker.onclick = (e) => {
    const option = e.target.closest("[data-mention-index]");
    if (!option) return;
    const item = mentionPickerState.items[Number(option.dataset.mentionIndex)];
    if (item) chooseMention(item);
  };
}

let aiPrewarmFired = false;
// AI 面板一打开就请求主进程预热 Pi（SDK 导入 + 运行时缓存）；只发一次，
// 之后的首条消息只剩会话创建与网络往返。
function prewarmPiOnce() {
  if (aiPrewarmFired) return;
  aiPrewarmFired = true;
  window.flowlink?.pi?.prewarm?.().catch(() => {});
}

function renderAIPanel() {
  // 分析后助手上下文关联到具体录制项，分析前则关联到操作指南。
  // 是否显示由当前 Design 标签页和 aiOpen 状态共同决定。
  const state = recordingSession(),
    recording = currentAssistantItem(),
    item = currentAssistantContext(),
    testTab = recording?.resultTab === "Test",
    open = appState.drawerView === "Design" && state.aiOpen;
  // refine-options 是一次性模式：面板关闭或 refine 来源快照丢失时还原为普通面板。
  if (state.aiMode === "refine-options" && (!open || !state.aiRefineSources?.length))
    state.aiMode = undefined;
  const refineOptions = state.aiMode === "refine-options";
  if (!refineOptions && state.aiRefineFormBuilt) {
    // 离开 refine 模式即丢弃表单痕迹，下次进入重新构建（勾选态同步清空）。
    state.aiRefineFormBuilt = false;
    state.aiRefinePresetIndices = [];
  }
  // 快捷菜单状态位：切页/切换工作流（上下文键变化）时复位，
  // merge/generate/optimize 只由 Refine 按钮触发出现。
  const menuContext = `${recording?.id || ""}|${state.view || ""}|${recording?.resultTab || ""}`;
  if (state.refineMenuContext !== menuContext) {
    state.refineMenuContext = menuContext;
    state.refineMenuOpen = false;
  }
  $("drawer").classList.toggle("ai-open", !!open);
  $("recordingAssistant").hidden = !open;
  $("aiToggle")?.setAttribute("aria-expanded", String(!!open));
  $("recordingAssistant").classList.toggle("has-test-steps", testTab);
  $("executionMonitor").hidden = !testTab || !open;
  const testShell = recordingSession().workspaceElement?.querySelector(
    ".test-tab-shell",
  );
  testShell?.classList.toggle("has-visible-ai-dock", testTab && !open);
  if (!open) {
    UI.core.events.emit("workspace:rendered");
    return;
  }
  prewarmPiOnce();
  ensureAssistantData(item);
  // pending 恢复：AI 面板打开时按需查一次未决议 pending（文件是事实源，
  // 不依赖 Process 标签页）；pendingLoaded 由 ai:pending 事件与生成方置脏。
  if (
    recording?.recordingId &&
    recording.flowFile &&
    !recording.pendingLoaded &&
    !recording.pendingLoading
  ) {
    void hydratePendingUpdate(recording).then(() => {
      if (currentAssistantItem() === recording && recordingSession().aiOpen)
        renderAIPanel();
    });
  }
  bindAssistantResize();
  $("assistantFileName").textContent = "AI Assistant";
  $("assistantClose").onclick = () => {
    state.aiOpen = false;
    renderAIPanel();
    $("aiToggle")?.focus();
  };
  $("assistantSteps").setAttribute(
    "aria-label",
    testTab ? "Test steps" : "Recording steps",
  );
  const selectedGroup =
    recording?.analyzed && state.view === "analysis"
      ? ensureProcessGroups(recording).find(
          (group) => group.id === recording.selectedGroup,
        )
      : null;
  $("recordingAssistant").classList.toggle(
    "has-group-context",
    !!selectedGroup && !testTab,
  );
  const stepsHost = $("assistantSteps");
  const quickHost = $("assistantQuickActions");
  const showOptions = !!(
    state.refineMenuOpen &&
    !refineOptions &&
    !testTab &&
    !selectedGroup
  );
  stepsHost.querySelector('[data-ai-block="steps"]').hidden = !showOptions;
  stepsHost.querySelector('[data-ai-block="test"]').hidden = !testTab;
  stepsHost.querySelector('[data-ai-block="group"]').hidden = !(
    selectedGroup && !testTab
  );
  // 统一快捷区：控件保留原 id（按 id 绑定的逻辑不动），只随原区块的
  // 显隐条件在快捷区内切换对应分组。
  quickHost.querySelector('[data-quick-block="options"]').hidden = !showOptions;
  quickHost.querySelector('[data-quick-block="refine"]').hidden = !refineOptions;
  quickHost.querySelector('[data-quick-block="group"]').hidden = !(
    selectedGroup && !testTab
  );
  if (refineOptions) {
    const count = state.aiRefineSources?.length || 0;
    quickHost.querySelector(".assistant-refine-title").textContent =
      "Refine " +
      (count === 1 ? "1 selected material" : count + " selected materials");
    // 表单 DOM 只在进入 refine 模式时构建一次：输入期间任何重渲染都不重建
    // 勾选/文本 DOM（勾选态存 state，chips 局部刷新），修复“输入重置勾选”。
    if (!state.aiRefineFormBuilt) {
      state.aiRefineFormBuilt = true;
      state.aiRefinePresetIndices = [];
      const presetsHost = quickHost.querySelector("[data-refine-presets]");
      presetsHost.replaceChildren(
        ...REFINE_PRESETS.map((preset, index) => {
          const label = rowTemplate("refinePresetTemplate").cloneNode(true);
          const input = label.querySelector("input");
          input.dataset.refinePreset = index;
          label.querySelector("span").textContent = preset;
          return label;
        }),
      );
      presetsHost.onchange = (e) => {
        const input = e.target.closest("input[data-refine-preset]");
        if (!input) return;
        const index = Number(input.dataset.refinePreset);
        const set = new Set(state.aiRefinePresetIndices || []);
        if (input.checked) set.add(index);
        else set.delete(index);
        state.aiRefinePresetIndices = [...set].sort((a, b) => a - b);
        renderRefineChips(quickHost, state);
      };
      quickHost.querySelector("#refineFreeText").value = "";
      renderRefineChips(quickHost, state);
    }
  }
  // 未决议 pending 快捷块：Confirm / Discard（存在时显示，来源与版本进 tooltip）。
  const pendingUpdate = recording?.pendingUpdate?.flow ? recording.pendingUpdate : null;
  const pendingBlock = quickHost.querySelector('[data-quick-block="pending"]');
  if (pendingBlock) {
    pendingBlock.hidden = !pendingUpdate;
    if (pendingUpdate) {
      const created = pendingUpdate.createdAt
        ? new Date(pendingUpdate.createdAt).toLocaleString()
        : "";
      pendingBlock.title = `${pendingSourceText(pendingUpdate.source)} · ${created} · 基于 v${pendingUpdate.baseVersion}，确认后成为 v${pendingUpdate.baseVersion + 1}`;
    }
  }
  if (testTab) {
    const testSteps = recording?.testFlowSteps?.length
      ? recording.testFlowSteps
      : recording?.steps || [];
    const results = recording?.testResults || [];
    stepsHost.querySelector(".test-progress-heading span").textContent =
      results.filter((result) => result?.status === "pass").length +
      " / " +
      testSteps.length;
    // 修复链自动回跑轮次（REPAIRED 后自动 Test，最多 2 轮；见 bridge.js）
    const roundHeading = stepsHost.querySelector(".test-progress-heading");
    let roundNote = roundHeading.querySelector(".test-round-note");
    if (recording?.autoVerifyRound) {
      if (!roundNote) {
        roundNote = document.createElement("span");
        roundNote.className = "test-round-note";
        roundHeading.appendChild(roundNote);
      }
      roundNote.textContent = `· 自动回跑 ${recording.autoVerifyRound}/2`;
    } else if (roundNote) {
      roundNote.remove();
    }
    // 未决议 pending 提示（Test 侧）：本次测试基于当前版本；测试后的自动修复
    // 直接落盘（version+1）。决议入口在 AI 面板快捷区。
    let proposalNote = roundHeading.querySelector(".test-proposal-note");
    if (recording?.pendingUpdate?.flow) {
      if (!proposalNote) {
        proposalNote = document.createElement("span");
        proposalNote.className = "test-round-note test-proposal-note";
        roundHeading.appendChild(proposalNote);
      }
      proposalNote.textContent = "· 有待确认更新";
      proposalNote.title =
        "存在待确认的 AI 流程更新：本次测试基于当前正式版本；请在 AI 面板 Confirm 或 Discard（若期间发生手工编辑，Confirm 会被拒绝并要求重新生成）。";
    } else if (proposalNote) {
      proposalNote.remove();
    }
    const list = stepsHost.querySelector(".assistant-test-steps");
    stepsHost.querySelector("[data-test-empty]").hidden = !!testSteps.length;
    // 进度列表分组化：组标题行（编号+名称+组级状态）+ 组内步骤行；
    // 分支未走的组整节淡化并标 "Skipped · 分支未走"，与 Process 图上的组对应。
    list.replaceChildren(
      ...testProgressGroups(recording).map((section) => {
        const status = testGroupStatus(section.rows);
        const node = rowTemplate("testGroupTemplate").cloneNode(true);
        node.classList.add("status-" + status);
        node.querySelector(".test-group-number").textContent = section.number;
        node.querySelector(".test-group-name").textContent = section.name;
        const statusChip = node.querySelector(".test-group-status");
        const label =
          status === "pass"
            ? "✓"
            : status === "fail"
              ? "✗"
              : status === "running"
                ? "▶ Running"
                : status === "skipped"
                  ? "Skipped · 分支未走"
                  : "";
        statusChip.hidden = !label;
        statusChip.textContent = label;
        node.querySelector(".test-group-rows").replaceChildren(
          ...section.rows.map((row) =>
            testStepNode(row.step, row.index, row.result),
          ),
        );
        return node;
      }),
    );
    // Test 失败后的 AI 预设项（替代旧自动发消息 + #aiContinueTest 独立按钮）：
    // 「Analyze last failure」点击才把失败上下文发给 AI；「AI Continue」点击
    // 触发单步接管循环（runAiAssistedTest：只执行失败步后回到程序回放）。
    // 仅存在失败结果且无运行中的回放/接管时可用。
    const failureBlock = quickHost.querySelector('[data-quick-block="failure"]');
    if (failureBlock) {
      const hasFail = results.some((result) => result?.status === "fail");
      const canAssist = !!(
        recording?.recordingId &&
        hasFail &&
        !recording.testRunning &&
        !recording.assistedLoopActive &&
        !state.playbackInFlight
      );
      failureBlock.hidden = !canAssist;
    }
  } else {
    quickHost.querySelector('[data-quick-block="failure"]').hidden = true;
  }
  if (selectedGroup && !testTab)
    stepsHost.querySelector(".assistant-group-name").textContent =
      selectedGroup.number + " " + selectedGroup.name;
  if (showOptions)
    stepsHost.querySelector('[data-ai-block="steps"]').replaceChildren(
      ...item.steps.map((step, index) => {
        const node = rowTemplate("assistantStepTemplate").cloneNode(true);
        node.querySelector(".assistant-step-number").textContent =
          "Step " + (index + 1) + ":";
        node.querySelector("[data-step-text]").textContent = step;
        return node;
      }),
    );
  const continueButton = $("refineContinue");
  if (continueButton) continueButton.onclick = submitRefineOptions;
  // 快捷区整体在无任何可用控件时隐藏（Test 运行中等场景）。
  quickHost.hidden = !Array.from(quickHost.children).some(
    (child) => !child.hidden,
  );
  quickHost.onclick = (e) => {
    const pendingButton = e.target.closest("[data-pending-action]");
    if (pendingButton) {
      e.preventDefault();
      if (!recording?.recordingId) return;
      if (pendingButton.dataset.pendingAction === "confirm")
        void confirmPendingUpdate(recording);
      else void discardPendingUpdate(recording);
      return;
    }
    const failureButton = e.target.closest("[data-ai-failure]");
    if (failureButton) {
      e.preventDefault();
      if (failureButton.dataset.aiFailure === "analyze") analyzeLastFailure();
      else if (typeof window.runAiAssistedTest === "function")
        void window.runAiAssistedTest(recording);
      return;
    }
    if (testTab) return;
    const option = e.target.closest("[data-ai-option]");
    if (option) {
      e.preventDefault();
      // Optimize 二级展开：进入预设勾选+自由文本表单；merge/generate 走各自现有流程。
      if (option.dataset.aiOption === "optimize") {
        state.aiMode = "refine-options";
        renderAIPanel();
      } else {
        invokeAIMerge(option.dataset.aiOption);
      }
      return;
    }
    if (selectedGroup) {
      const button = e.target.closest("[data-ai-group-insert]");
      if (button)
        beginGroupRecording(
          recording,
          selectedGroup.id,
          button.dataset.aiGroupInsert,
        );
    }
  };
  if (selectedGroup) {
    $("assistantGroupRecord").onclick = () =>
      beginGroupRecording(recording, selectedGroup.id, "replace");
    $("assistantGroupAdd").onclick = () => {
      const menu = $("assistantGroupInsert");
      menu.hidden = !menu.hidden;
      $("assistantGroupAdd").setAttribute(
        "aria-expanded",
        String(!menu.hidden),
      );
    };
  }

  $("assistantChat").replaceChildren(
    ...item.chat.map((message) => {
      // 聊天记录只存文本 + 预设/附件徽章；Flow JSON 永不进入 transcript。
      // 等待回复中的占位消息（thinking:true）以动画指示器呈现，回复到达后被替换。
      if (message.thinking) {
        return rowTemplate("assistantThinkingTemplate").cloneNode(true);
      }
      const element = rowTemplate("assistantMessageTemplate").cloneNode(true);
      element.classList.add(message.role);
      element.setAttribute(
        "aria-label",
        message.role === "user" ? "User" : "AI",
      );
      const chipsHost = element.querySelector(".message-attachments");
      // 失败消息：完整错误文本（阶段+原因）以可折叠详情呈现，不再要求查日志。
      if (message.errorDetail) {
        const details = document.createElement("details");
        details.className = "message-error-details";
        const summary = document.createElement("summary");
        summary.textContent = message.text;
        const pre = document.createElement("pre");
        pre.textContent = message.errorDetail;
        details.append(summary, pre);
        element.insertBefore(details, element.firstChild);
      } else if (
        message.role === "user" &&
        Array.isArray(message.presets) &&
        message.presets.length
      ) {
        // 勾选项已以芯片呈现，正文剔除对应的 “- <preset>” 行避免同内容出现两次；
        // message.text 本身保留完整指令供 AI 对话历史使用。
        const presetLines = new Set(
          message.presets.map((preset) => `- ${preset}`),
        );
        const freeText = message.text
          .split("\n")
          .filter((line) => !presetLines.has(line))
          .join("\n")
          .replace(/^\n+/, "")
          .replace(/\n+$/, "");
        chipsHost.replaceChildren(
          ...message.presets.map((preset) => {
            const chip = rowTemplate("chatChipTemplate").cloneNode(true);
            chip.textContent = preset;
            return chip;
          }),
        );
        element.insertBefore(chipsHost, element.firstChild);
        if (freeText) {
          element.insertBefore(
            document.createTextNode(freeText),
            chipsHost.nextSibling,
          );
        }
      } else {
        element.insertBefore(
          document.createTextNode(message.text),
          element.firstChild,
        );
      }
      if (
        message.role === "user" &&
        Array.isArray(message.attachments) &&
        message.attachments.length
      ) {
        const attachmentsHost = element.querySelector(".message-attachments");
        if (!attachmentsHost.hasChildNodes()) {
          attachmentsHost.replaceChildren(
            ...message.attachments.map((attachment) => {
              const chip = rowTemplate("chatChipTemplate").cloneNode(true);
              chip.textContent = "@" + attachment.name;
              return chip;
            }),
          );
          element.appendChild(attachmentsHost);
        }
      }
      return element;
    }),
  );
  $("assistantContent").scrollTop = $("assistantContent").scrollHeight;
  renderAttachmentChips();
  closeMentionPicker();
  bindMentionPicker();
  $("assistantInput").placeholder = "Ask anything...";
  $("assistantInput").value = item.chatDraft;
  $("assistantInput").disabled = false;
  // Test 运行中 composer 发送键兼作 Stop test；AI 请求进行中兼作 Stop generation
  // （点击中止当前 Pi 请求）。两者共用 demo 同款静态圆+方块图标。
  const testRunning = testTab && !!recording?.testRunning;
  const aiBusy = !testRunning && !!ensureAssistantData(item).busy;
  const sendButton = $("assistantSend");
  sendButton.disabled = testRunning || aiBusy
    ? false
    : !item.chatDraft.trim();
  sendButton.onclick = testRunning
    ? () => {
        if (recording && window.stopFlowlinkTest)
          window.stopFlowlinkTest(recording);
      }
    : aiBusy
      ? () => {
          // 中止当前 Pi 请求：挂起 promise 以 cancelled 拒绝，
          // invokeAIMerge 各 catch 按“已停止”呈现。
          window.flowlink?.pi?.stop?.().catch(() => {});
        }
      : submitAssistantMessage;
  const sendLabel = testRunning
    ? "Stop"
    : aiBusy
      ? "Stop generation"
      : "发送";
  sendButton.setAttribute("aria-label", sendLabel);
  sendButton.title = sendLabel;
  setIconHidden(
    sendButton.querySelector("[data-send-icon]"),
    testRunning || aiBusy,
  );
  setIconHidden(
    sendButton.querySelector("[data-stop-icon]"),
    !(testRunning || aiBusy),
  );
  $("assistantInput").oninput = (e) => {
    setAssistantDraft(item, e.target.value);
    if (!testRunning) $("assistantSend").disabled = aiBusy || !item.chatDraft.trim();
    updateMentionPicker(e.target);
  };
  $("assistantInput").onkeydown = (e) => {
    if (mentionPickerState.open && mentionPickerState.items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const count = mentionPickerState.items.length;
        mentionPickerState.active = (mentionPickerState.active + delta + count) % count;
        $("mentionPicker").replaceChildren(
          ...mentionPickerState.items.map((item, index) =>
            mentionOptionNode(item, index),
          ),
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        chooseMention(mentionPickerState.items[mentionPickerState.active]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMentionPicker();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitAssistantMessage();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      state.aiOpen = false;
      renderAIPanel();
      $("aiToggle")?.focus();
    }
  };
  $("recordingAssistant").onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      state.aiOpen = false;
      renderAIPanel();
      $("aiToggle")?.focus();
    }
  };
  UI.core.events.emit("workspace:rendered");
}

async function aiMaterialContext(items) {
  const result = [];
  for (const [index, item] of (items || []).entries()) {
    let executableFlow = null;
    if (item.flowFile && window.flowlink?.flow?.load) {
      try { executableFlow = await window.flowlink.flow.load(item.flowFile); } catch (error) { console.warn("Could not load Flow context for AI", error); }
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
 * 调用方按 advice 呈现并追加兜底提示句。 */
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

/** AI 面板聊天诊断日志：经 ai:logChat IPC 写入应用日志（ai-chat 模块）。
 * 只为诊断意图判定/生成链路，失败静默不影响聊天本身。 */
function logAiChat(payload) {
  try {
    window.flowlink?.pi?.logChat?.(payload);
  } catch {
    /* 日志链路异常不干扰聊天 */
  }
}

function appendAIMessage(item, role, text, extra = {}) {
  ensureAssistantData(item);
  item.chat.push({ role, text: String(text || ""), ...extra });
  setAssistantDraft(item, "");
  renderAIPanel();
}

let piPromptTemplatesCache = null;
async function piPromptTemplates() {
  if (piPromptTemplatesCache) return piPromptTemplatesCache;
  const bridge = window.flowlink?.pi;
  if (!bridge?.promptTemplates) throw new Error("FlowLink Pi prompt templates are unavailable.");
  const templates = await bridge.promptTemplates();
  if (!templates?.advice?.prompt || !templates.advice.defaults) {
    throw new Error("FlowLink Pi prompt templates are incomplete; check config/prompts.json.");
  }
  piPromptTemplatesCache = templates;
  return templates;
}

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

async function askPiForAdvice(item, sourceItems, userRequest, mode, extraContext = {}) {
  const bridge = window.flowlink?.pi;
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

/** 执行方式判定 sidecar → 聊天展示段：人工步骤逐条给理由，自动只给汇总计数。 */
function describeExecutionDecisions(result) {
  const decisions = Array.isArray(result?.executionDecisions) ? result.executionDecisions : [];
  if (!decisions.length) return "";
  const labelById = new Map();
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

async function generateRefinedMaterial(sourceItems, request, parentItem) {
  const sources = sourceItems?.length ? sourceItems : [parentItem].filter(Boolean);
  if (!sources.length) throw new Error("Select at least one material to refine.");
  const bridge = window.flowlink?.pi;
  if (!bridge?.generateFlow)
    throw new Error("FlowLink Pi generation bridge is unavailable. Run inside FlowLink with the preload API to generate refined materials.");
  const recordingIds = sources.map((source) => source.recordingId).filter(Boolean);
  if (!recordingIds.length || recordingIds.length !== sources.length)
    throw new Error("The selected material has no saved executable Flow. Advice is available, but a replayable refined material cannot be saved yet.");
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  const conversation = (parentItem?.chat || [])
    .slice(-8)
    .map((message) => ({ role: message.role, text: message.text }));
  // 投影、提示词组装、$ref 再水化与 schema 校验都在主进程完成；渲染层只传
  // 录制 id 和纯文本对话，聊天与 Flow 载荷互不沾染。
  const result = await bridge.generateFlow({ taskCode, recordingIds, instruction: request, conversation });
  // 分流（REFINED 单线演进）：唯一来源是已有 REFINED 记录时，AI 的修改暂存为
  // 该记录的 pending 更新（单槽覆盖），AI 面板 Confirm / Discard 决议；
  // 多来源合并或原始 Record → 生成新 REFINED 条目。
  if (sources.length === 1 && sources[0].summary && sources[0].recordingId) {
    const target = sources[0];
    const saved = await window.flowlink.flow.stagePending({
      taskCode,
      recordingId: target.recordingId,
      source: "refine",
      flow: result.flow,
      summary: result.summary || "",
      risks: Array.isArray(result.risks) ? result.risks : [],
    });
    // 变更清单：复用 diff 函数对比正式版本与待确认版本，中文文本随消息呈现。
    let changeList = "";
    if (target.flowFile) {
      try {
        const currentFlow = await window.flowlink.flow.load(target.flowFile);
        changeList = describePendingChanges(currentFlow, result.flow);
      } catch (error) {
        console.warn("[refine] 待确认更新变更清单生成失败：", error);
      }
    }
    const proposalState = recordingSession();
    target.pendingLoaded = false;
    proposalState.focused = target.id;
    proposalState.view = "analysis";
    proposalState.stage = "done";
    proposalState.aiOpen = true;
    renderRecordingWorkspace();
    renderAIPanel();
    appendAIMessage(
      target,
      "assistant",
      `已生成待确认的新版本 v${saved.baseVersion + 1}，确认后生效` +
        (saved.overwrote ? "（已覆盖上一版未确认修改）" : "") +
        "。可在此面板 Confirm / Discard。" +
        (changeList ? `\n\n本版变更：\n${changeList}` : "") +
        `\n\n理由：\n${(Array.isArray(result.rationale) ? result.rationale : []).join("\n- ") || "见生成的步骤。"}` +
        `\n\n风险 / 需验证：\n${(Array.isArray(result.risks) ? result.risks : []).join("\n- ") || "Confirm 前建议先跑一次 Test。"}` +
        describeExecutionDecisions(result),
    );
    return target;
  }
  const flow = result.flow;
  const recording = await window.flowlink.recording.persistMerged({ taskCode, flow, name: result.title || flow.title });
  const refined = {
    ...sources[0],
    id: recording.id,
    name: recording.name,
    recordingId: recording.id,
    flowFile: recording.flowFile,
    artifactsDir: recording.artifactsDir,
    url: flow.meta?.env?.startUrl || sources[0].url,
    checked: false,
    summary: true,
    recorded: false,
    analyzed: true,
    // ...sources[0] 展开会把源项（原始录制）的视图缓存一并带过来：processFlow/
    // processFlowLoaded/testResults 指向源流程，hydrateProcessFlow 因 Loaded=true
    // 直接跳过 → Process/Test 页显示的是源录制的扁平流程，生成结果被“藏”住。
    // 新条目必须全部重置，各视图改从本条目的 flowFile 重新水化。
    processFlow: null,
    processFlowLoaded: false,
    processFlowLoading: false,
    processFlowError: "",
    nodeUpdates: false,
    testResults: [],
    pendingUpdate: null,
    pendingLoaded: false,
    lastTakeover: null,
    selectedGroup: null,
    instructionExpanded: [],
    instructionStepOpen: [],
    sourceIds: sources.flatMap((source) => source.sourceIds || [source.id]),
    steps: flow.steps.map((step, index) => `${step.kind || "action"}${step.url ? ` · ${step.url}` : step.value ? ` · ${step.value}` : step.target?.candidates?.[0]?.value ? ` · ${step.target.candidates[0].value}` : ` · Step ${index + 1}`}`),
    stepDetails: sources[0].stepDetails || [],
    processGroups: undefined,
    references: [],
    referenceVariablesLoaded: false,
    referenceVariablesLoading: false,
    referenceVariablesGeneration: (sources[0].referenceVariablesGeneration || 0) + 1,
    referenceLoadError: "",
    resultTab: "Process",
    aiRationale: Array.isArray(result.rationale) ? result.rationale : [],
    aiRisks: Array.isArray(result.risks) ? result.risks : [],
  };
  const state = recordingSession();
  state.items.push(refined);
  state.focused = refined.id;
  state.view = "analysis";
  state.stage = "done";
  rebuildItemTestFlow(refined);
  renderRecordingWorkspace();
  state.aiOpen = true;
  renderAIPanel();
  appendAIMessage(refined, "assistant", `Created a new refined material: ${refined.name}. The original material was preserved.\n\nRationale:\n${refined.aiRationale.join("\n- ") || "See the generated steps."}\n\nRisks / items to verify:\n${refined.aiRisks.join("\n- ") || "Run a replay test before relying on this material."}` + describeExecutionDecisions(result));
  return refined;
}

/** Pi 请求被用户主动停止（pi:stop 的拒绝消息）判定：各 catch 据此呈现“已停止”。 */
function isAiCancelError(error) {
  return String(error instanceof Error ? error.message : error).includes(
    "cancelled by user",
  );
}

// 会话级忙碌标记：整个 AI 请求（advice + 后续生成）期间为真，
// composer 发送键切换为旋转忙碌指示并禁用；finally 兜底清理，任何失败路径都能复位。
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

async function startAIAdvice({ mode, items, reason, failureContext } = {}) {
  const state = recordingSession();
  // 失败回放的诊断可能在用户关闭本 taskflow、切到新的 taskflow 之后才返回；
  // recordingSession() 会解析成新会话。会话守卫：只有发起时的会话仍是当前会话
  // 才允许改焦点/打开 AI 面板/触发渲染，否则只把消息留在源录制项的聊天里。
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

function submitAssistantMessage() {
  const item = currentAssistantContext();
  // 请求进行中不允许再发（Enter 可绕过禁用的发送键，这里兜底）。
  if (ensureAssistantData(item).busy) return;
  const message = $("assistantInput").value.trim();
  if (!message) return;
  const state = recordingSession();
  invokeAIMerge("input", message, { attachments: state.aiAttachments });
}

function ensureProcessGroups(item) {
  if (Array.isArray(item?.processFlow?.steps)) {
    // 收集 condition 步骤（含嵌套 group），给作为其 true/false 目标步骤
    // 所属的组附加 branchEntries，供 Process 视图显示"该组何时被执行"的分支说明。
    const conditionSteps = [];
    const collectConditions = (steps) => {
      for (const step of steps || []) {
        if (step.kind === "group") collectConditions(step.steps);
        else if (step.kind === "condition") conditionSteps.push(step);
      }
    };
    collectConditions(item.processFlow.steps);
    // 步骤 id → 祖先组 id 链（直接父组 → … → 顶层组）：分支徽标按各级组卡
    // 显示「该组何时被执行」，嵌套下内层组卡同样能挂徽标。
    const groupChainByStepId = new Map();
    const walkChain = (list, chain) => {
      for (const step of list || []) {
        if (step?.kind === "group") walkChain(step.steps, [...chain, step.id]);
        else if (step?.id) groupChainByStepId.set(step.id, chain);
      }
    };
    walkChain(item.processFlow.steps, []);
    const branchEntriesOf = (groupId) =>
      conditionSteps
        .filter((step) => {
          for (const target of [step.trueStepId, step.falseStepId]) {
            const chain = target ? groupChainByStepId.get(target) : undefined;
            if (chain && chain.includes(groupId)) return true;
          }
          return false;
        })
        .map((step) => ({
          conditionLabel: step.label?.trim() || step.id,
          whenTrue: (groupChainByStepId.get(step.trueStepId) || []).includes(
            groupId,
          ),
        }));
    // 层级编号（01 / 01-01 / 01-01-01…）：numberingOf 按树位置派生，
    // Process/Instruction/Test 三处共用同一映射。
    const numbering = FlowGraph.numberingOf(item.processFlow);
    const byId = new Map();
    const topLevelGroups = item.processFlow.steps.filter((s) => s.kind === "group");
    let leafCursor = 0;
    // 递归建组视图：start/count 对齐扁平叶序（Process 卡行区间/Instruction
    // 树渲染共用）；byId 覆盖全部层级（嵌套组卡查找），groups 挂子组视图。
    // cursor 推进规则：子组递归自推、直接叶步骤 +1——组级不得再整体累加，
    // 否则纯嵌套结构下后续顶层组的 start 会虚增「前面所有组的叶总数」，
    // 与 buildGraph 的扁平下标错位（g3/g4 卡行全落空的根因）。
    const buildView = (group, index, containerId) => {
      const flowSteps = group.steps || [];
      const start = leafCursor;
      const view = {
        id: group.id,
        name: group.label,
        label: group.label,
        index,
        start,
        count: 0,
        number: numbering.get(group.id) || String(index + 1).padStart(2, "0"),
        numbering,
        containerId: containerId || null,
        tab: flowSteps.find((step) => step.page?.index !== undefined)?.page?.index + 1 || 1,
        url: flowSteps.find((step) => step.pageUrl)?.pageUrl || item.url || "",
        targetSystem: group.targetSystem || "",
        flowSteps,
        branchEntries: branchEntriesOf(group.id),
        steps: flowSteps.map((step, stepIndex) =>
          processStepLabel(step, stepIndex, topLevelGroups),
        ),
        groups: [],
      };
      byId.set(group.id, view);
      let childIndex = 0;
      for (const step of flowSteps) {
        if (step?.kind === "group") view.groups.push(buildView(step, childIndex++, group.id));
        else leafCursor += 1;
      }
      view.count = leafCursor - start;
      return view;
    };
    const views = topLevelGroups.map((group, index) => buildView(group, index, null));
    views.byId = byId;
    return views;
  }
  // 无 processFlow 的录制项（重启后恢复、旧数据）：按标签页/URL 对真实步骤分组，
  // 组名来自实际页面（buildGroupsFromSteps），不再套用演示种子文本。
  ensureAssistantData(item);
  if (!item.processGroups) {
    item.processGroups = buildGroupsFromSteps(item.testFlowSteps || []);
  }
  let offset = 0;
  return item.processGroups.map((group, index) => {
    const view = {
      ...group,
      index,
      start: offset,
      number: String(index + 1).padStart(2, "0"),
      steps: item.steps.slice(offset, offset + group.count),
    };
    offset += group.count;
    return view;
  });
}

async function hydrateProcessFlow(item) {
      if (!item || item.processFlowLoaded || item.processFlowLoading) return false;
      if (!item.recordingId || !item.flowFile || !window.flowlink?.flow?.load) return false;
      item.processFlowLoading = true;
      try {
        const flow = await window.flowlink.flow.load(item.flowFile);
        if (!flow?.steps?.length) throw new Error("Saved Flow has no executable steps.");
        let steps = flow.steps;
        if (!steps.every((step) => step.kind === "group")) {
          const groups = ensureProcessGroups(item);
          const total = executableFlowSteps(steps).length;
          const definitions =
            groups.reduce((sum, group) => sum + group.count, 0) === total && groups.length
              ? groups
              : [{ id: "group-recorded", name: "Recorded flow", count: total }];
          let offset = 0;
          steps = definitions.map((group, index) => {
            const count =
              index === definitions.length - 1
                ? steps.length - offset
                : Math.min(group.count, steps.length - offset);
            const value = {
              kind: "group",
              id: group.id || `group-recorded-${index + 1}`,
              label: group.name || `Group ${index + 1}`,
              steps: steps.slice(offset, offset + count),
            };
            offset += count;
            return value;
          });
          if (offset < flow.steps.length) {
            steps[steps.length - 1].steps.push(...flow.steps.slice(offset));
          }
        }
        item.processFlow = { ...flow, steps };
        item.processFlowLoaded = true;
        item.processFlowError = "";
        syncProcessFlowPresentation(item);
        return true;
      } catch (error) {
        item.processFlowError = error instanceof Error ? error.message : String(error);
        console.error("[process] Unable to load saved Flow:", error);
        return false;
      } finally {
        item.processFlowLoading = false;
      }
  }

  function syncProcessFlowPresentation(item) {
      const steps = executableFlowSteps(item.processFlow?.steps || []);
      item.steps = steps.map((step, index) => processStepLabel(step, index));
      item.stepDetails = steps.map((step) => ({
        type: step.kind,
        execution: step.execution === "manual" ? "manual" : "automated",
        target: step.target?.description || "",
        value: step.kind === "input" ? step.value : "",
        url: step.url || "",
        tab: (step.page?.index ?? 0) + 1,
      }));
      item.processGroups = ensureProcessGroups(item);
  }

  async function persistProcessFlow(item, taskCode = appState.currentFlow?.code || appState.activeFlowKey) {
      if (!item?.processFlow || !item.recordingId || !item.flowFile)
        throw new Error("Save this recording before editing its Process flow.");
      const flow = await window.flowlink.flow.updateSteps({
        taskCode,
        recordingId: item.recordingId,
        steps: item.processFlow.steps,
      });
      item.processFlow = { ...item.processFlow, version: flow.version, steps: flow.steps };
      item.processFlowError = "";
      item.nodeUpdates = true;
      item.referenceVariablesLoaded = false;
      syncProcessFlowPresentation(item);
      rebuildItemTestFlow(item);
  }

/* ============================================================
 * REFINED 单线演进：pending 暂存与 AI 面板 Confirm / Discard 决议
 *
 * AI 针对已有 REFINED 记录的修改（面板 Refine）暂存为
 * artifacts/<flowId>/pending.json（主进程 flow:stagePending，单槽覆盖）。
 * 生成消息附中文变更清单（复用 diff 函数计算）；AI 面板快捷条出现
 * Confirm / Discard。Confirm（主进程校验 baseVersion → 历史快照 →
 * version+1 覆盖）或 Discard。文件是唯一事实源；重启后仍显示。
 * ============================================================ */

/** pending 检测：一次性加载未决议 pending（文件是事实源）。
 * 读失败按无 pending 处理并标记已加载，避免每次渲染死循环重试；
 * ai:pending 事件与生成方会重置 pendingLoaded 触发重查。 */
async function hydratePendingUpdate(item) {
  if (!item?.recordingId || !item.flowFile) return false;
  if (!window.flowlink?.flow?.loadPending) return false;
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  item.pendingLoading = true;
  try {
    const pending = await window.flowlink.flow.loadPending({
      taskCode,
      recordingId: item.recordingId,
    });
    item.pendingUpdate = pending && pending.flow ? pending : null;
    return true;
  } catch (error) {
    console.error("[ai] 待确认更新读取失败：", error);
    item.pendingUpdate = null;
    return true;
  } finally {
    item.pendingLoaded = true;
    item.pendingLoading = false;
  }
}

/** 提案差异比较字段：label/expect/settle/isOptional/timeout/execution 与
 * 各类值字段（value/key/url/assertion/…）。刻意不含 target 候选证据——
 * 再水化/重锚定会微调候选顺序，属于生成管线噪声，不视为业务修改。 */
const PROPOSAL_DIFF_FIELDS = [
  "kind", "label", "execution", "isOptional", "timeout", "settle", "expect",
  "value", "key", "url", "assertion", "trueStepId", "falseStepId",
  "into", "prop", "attr", "ms", "condition", "files", "action", "promptText",
  "code", "index", "button", "clickCount", "modifiers", "position", "clear",
  "to", "delta",
];

function proposalStepSignature(step) {
  const picked = {};
  for (const field of PROPOSAL_DIFF_FIELDS) {
    if (step && field in step) picked[field] = step[field];
  }
  return JSON.stringify(picked);
}

/** 提案差异：以扁平 stepId + 顶层组 id 对齐。返回
 * {added, removed, changed, groupAdded, groupRemoved, groupChanged}（均为 Set）。 */
function computeProposalDiff(currentFlow, proposalFlow) {
  const currentFlat = FlowGraph.flattenFlowSteps(currentFlow?.steps || []);
  const proposalFlat = FlowGraph.flattenFlowSteps(proposalFlow?.steps || []);
  const stepsById = (flat) =>
    new Map(flat.entries.map((entry) => [entry.flattenedStepId, entry.step]));
  const currentSteps = stepsById(currentFlat);
  const proposalSteps = stepsById(proposalFlat);
  const added = new Set();
  const removed = new Set();
  const changed = new Set();
  for (const [id, step] of proposalSteps) {
    const before = currentSteps.get(id);
    if (!before) added.add(id);
    else if (proposalStepSignature(step) !== proposalStepSignature(before))
      changed.add(id);
  }
  for (const id of currentSteps.keys()) if (!proposalSteps.has(id)) removed.add(id);
  // 分组收集覆盖全部层级（嵌套组增删改名同样进变更清单；id 全 Flow 唯一）。
  const groupsOf = (flow) => {
    const map = new Map();
    const walk = (list) => {
      for (const step of list || []) {
        if (step?.kind !== "group") continue;
        map.set(step.id, step);
        walk(step.steps);
      }
    };
    walk(flow?.steps || []);
    return map;
  };
  const currentGroups = groupsOf(currentFlow);
  const proposalGroups = groupsOf(proposalFlow);
  const groupAdded = new Set();
  const groupRemoved = new Set();
  const groupChanged = new Set();
  for (const [id, group] of proposalGroups) {
    const before = currentGroups.get(id);
    if (!before) {
      groupAdded.add(id);
      continue;
    }
    if ((group.label || "") !== (before.label || "")) groupChanged.add(id);
  }
  for (const id of currentGroups.keys())
    if (!proposalGroups.has(id)) groupRemoved.add(id);
  // 组内任一步骤差异（或组被增删）→ 该组卡描黄（同 id 内容有变化）。
  const markGroupChangedByStep = (flat, idSet) => {
    for (const entry of flat.entries) {
      const gid = entry.groupId;
      if (!gid || groupAdded.has(gid) || groupRemoved.has(gid) || groupChanged.has(gid))
        continue;
      if (idSet.has(entry.flattenedStepId)) groupChanged.add(gid);
    }
  };
  markGroupChangedByStep(currentFlat, new Set([...removed, ...changed]));
  markGroupChangedByStep(proposalFlat, new Set([...added, ...changed]));
  return { added, removed, changed, groupAdded, groupRemoved, groupChanged };
}

function pendingSourceText(source) {
  return source === "takeover-repair" ? "AI 接管后自动修复" : "AI 面板 Refine";
}

/** pending 变更清单文本：相对正式版本的分组增删改名、步骤增删改（带步骤名），
 * 网关/分支变化（condition 步骤的增删改）单列。复用 computeProposalDiff 对齐。 */
function describePendingChanges(currentFlow, pendingFlow) {
  const diff = computeProposalDiff(currentFlow, pendingFlow);
  const flatStepsOf = (flow) =>
    new Map(
      FlowGraph.flattenFlowSteps(flow?.steps || []).entries.map((entry) => [
        entry.flattenedStepId,
        entry.step,
      ]),
    );
  const currentSteps = flatStepsOf(currentFlow);
  const pendingSteps = flatStepsOf(pendingFlow);
  const nameOf = (step, fallback) =>
    String(step?.label || step?.kind || fallback || "").trim() || fallback || "";
  const groupsOf = (flow) => {
    const map = new Map();
    const walk = (list) => {
      for (const step of list || []) {
        if (step?.kind !== "group") continue;
        map.set(step.id, step);
        walk(step.steps);
      }
    };
    walk(flow?.steps || []);
    return map;
  };
  const currentGroups = groupsOf(currentFlow);
  const pendingGroups = groupsOf(pendingFlow);

  const lines = [];
  if (diff.groupAdded.size)
    lines.push(
      "新增分组：" +
        [...diff.groupAdded].map((id) => nameOf(pendingGroups.get(id), id)).join("、"),
    );
  if (diff.groupRemoved.size)
    lines.push(
      "删除分组：" +
        [...diff.groupRemoved].map((id) => nameOf(currentGroups.get(id), id)).join("、"),
    );
  const renamed = [...diff.groupChanged]
    .map((id) => {
      const before = currentGroups.get(id);
      const after = pendingGroups.get(id);
      if (!before || !after || (before.label || "") === (after.label || "")) return null;
      return `${nameOf(before, id)} → ${nameOf(after, id)}`;
    })
    .filter(Boolean);
  if (renamed.length) lines.push("分组改名：" + renamed.join("、"));

  const listNames = (ids, from) =>
    [...ids]
      .filter((id) => from.get(id)?.kind !== "condition")
      .map((id) => nameOf(from.get(id), id))
      .filter(Boolean)
      .join("、");
  if (diff.added.size) {
    const text = listNames(diff.added, pendingSteps);
    if (text) lines.push("新增步骤：" + text);
  }
  if (diff.removed.size) {
    const text = listNames(diff.removed, currentSteps);
    if (text) lines.push("删除步骤：" + text);
  }
  if (diff.changed.size) {
    const text = listNames(diff.changed, pendingSteps);
    if (text) lines.push("修改步骤：" + text);
  }
  const conditionChanges = [];
  for (const id of diff.added)
    if (pendingSteps.get(id)?.kind === "condition")
      conditionChanges.push(`新增「${nameOf(pendingSteps.get(id), id)}」`);
  for (const id of diff.removed)
    if (currentSteps.get(id)?.kind === "condition")
      conditionChanges.push(`移除「${nameOf(currentSteps.get(id), id)}」`);
  for (const id of diff.changed)
    if (pendingSteps.get(id)?.kind === "condition")
      conditionChanges.push(`调整「${nameOf(pendingSteps.get(id), id)}」`);
  if (conditionChanges.length)
    lines.push("网关/分支变化：" + conditionChanges.join("；"));
  return lines.join("\n");
}

/** Confirm：主进程校验 baseVersion → 存历史快照 → version+1 覆盖正式 Flow →
 * 清 pending 与标记。成功后重载 processFlow（Test/Process/Instruction 随之刷新）。 */
async function confirmPendingUpdate(item) {
  if (!item?.recordingId || item.pendingResolving) return;
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  item.pendingResolving = true;
  renderAIPanel();
  try {
    const flow = await window.flowlink.flow.confirmPending({
      taskCode,
      recordingId: item.recordingId,
    });
    item.pendingUpdate = null;
    item.pendingLoaded = true;
    item.lastTakeover = null;
    item.selectedGroup = null;
    item.processFlow = null;
    item.processFlowLoaded = false;
    item.processFlowError = "";
    invalidateReferenceVariables(item);
    await hydrateProcessFlow(item);
    rebuildItemTestFlow(item);
    showFlowlinkNotice(`已确认，流程更新为 v${flow?.version ?? ""}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showFlowlinkNotice(`确认失败：${message}`, "warn");
    appendAIMessage(
      item,
      "assistant",
      `待确认版本未能确认：${message}\n\n若因生成后有新的修改生效，请重新发起一次生成（新的待确认版本会基于最新流程）。`,
    );
  } finally {
    item.pendingResolving = false;
    renderSummaryWorkspace();
  }
}

/** Discard：删 pending 文件与标记，流程保持当前版本。 */
async function discardPendingUpdate(item) {
  if (!item?.recordingId || item.pendingResolving) return;
  const taskCode = appState.currentFlow?.code || appState.activeFlowKey;
  item.pendingResolving = true;
  renderAIPanel();
  try {
    await window.flowlink.flow.discardPending({
      taskCode,
      recordingId: item.recordingId,
    });
    item.pendingUpdate = null;
    item.pendingLoaded = true;
    showFlowlinkNotice("已丢弃待确认更新，流程保持当前版本");
  } catch (error) {
    showFlowlinkNotice(
      `丢弃失败：${error instanceof Error ? error.message : String(error)}`,
      "warn",
    );
  } finally {
    item.pendingResolving = false;
    renderSummaryWorkspace();
  }
}

function buildProcessTabGroups(flowSteps, texts) {
  const groups = [];
  let currentTab = null,
    currentUrl = null,
    current = null;
  const urlsByTab = new Map();
  for (let index = 0; index < texts.length; index++) {
    const step = flowSteps[index] || {};
    const tab = (step.page?.index ?? 0) + 1;
    if ((step.kind === "navigate" || step.kind === "openTab") && step.url)
      urlsByTab.set(tab, step.url);
    const url = urlsByTab.get(tab) || "";
    const key = tab + "\n" + url;
    if (!current || tab !== currentTab || url !== currentUrl) {
      if (current && current.count) groups.push(current);
      currentTab = tab;
      currentUrl = url;
      current = {
        id: "group-" + ++appState.processGroupSequence,
        name: url
          ? `Tab ${tab} · ${url.replace(/^https?:\/\//, "").replace(/\/$/, "")}`
          : `Tab ${tab}`,
        count: 0,
        tab,
        url,
      };
    }
    current.count++;
  }
  if (current && current.count) groups.push(current);
  return groups.length
    ? groups
    : [
        {
          id: "group-" + ++appState.processGroupSequence,
          name: "Tab 1",
          count: texts.length,
          tab: 1,
        },
      ];
}

function buildTabGroupsForItem(item) {
  ensureStepDetails(item);
  const groups = [];
  let currentTab = null,
    currentUrl = null,
    current = null;
  const urlsByTab = new Map();
  item.steps.forEach((text, index) => {
    const detail = item.stepDetails[index] || {};
    let tab = Number(detail.tab) || 1;
    if (!tab && /^\[Tab (\d+)\]/.test(text))
      tab = Number(text.match(/^\[Tab (\d+)\]/)[1]);
    if (detail.url) urlsByTab.set(tab, detail.url);
    const url =
      urlsByTab.get(tab) ||
      detail.url ||
      item.recordingStartUrls?.[tab] ||
      item.url ||
      "";
    if (!current || tab !== currentTab || url !== currentUrl) {
      if (current && current.count) groups.push(current);
      currentTab = tab;
      currentUrl = url;
      current = {
        id: "group-" + ++appState.processGroupSequence,
        name: url
          ? `Tab ${tab} · ${url.replace(/^https?:\/\//, "").replace(/\/$/, "")}`
          : `Tab ${tab}`,
        count: 0,
        tab,
        url,
      };
    }
    current.count++;
  });
  return groups.length
    ? groups
    : [
        {
          id: "group-" + ++appState.processGroupSequence,
          name: "Tab 1",
          count: 0,
          tab: 1,
        },
      ];
}

async function rebuildItemTestFlow(item) {
  if (!item) return;
  if (item.processFlow?.steps) {
    item.testFlowSteps = executableFlowSteps(item.processFlow.steps);
    item.testResults = item.testFlowSteps.map(() => ({ status: "pending" }));
    return;
  }
  // 界面草稿尚未发生变化时，优先使用已持久化的 Flow 文件。
  if (item.flowFile && !item.nodeUpdates) {
    try {
      const flow = await window.flowlink.flow.load(item.flowFile);
      if (flow) {
        item.testFlowSteps = (flow.steps || []).map((step) => step);
        item.testResults = item.testFlowSteps.map(() => ({
          status: "pending",
        }));
        return;
      }
    } catch {}
  }
  // 不再从界面草稿伪重建测试流：该路径把「目标」降级为单一 text 候选，
  // 破坏录制证据链（docs/archive/plan-instruction-revamp.md §2）。演示/草稿条目
  // 的 Test 列表退回本地文本行展示。
  item.testFlowSteps = [];
  item.testResults = [];
}

const metricChoices = [
  [
    "User",
    [
      ["totalUsers", "Total Users"],
      ["activeUsers", "Active Users"],
    ],
  ],
  [
    "Execution",
    [
      ["totalExecution", "Total Execution"],
      ["durationPerExecution", "Duration Per Execution"],
      ["totalSuccessExecution", "Total Success Execution"],
      ["clicksPerExecution", "Clicks Per Execution"],
      ["autoClicksPerExecution", "Auto Clicks Per Execution"],
    ],
  ],
];
const metricDrafts = new Map();
function metricPreference() {
  // 同意状态按活动 Flow 隔离，并缓存在当前渲染器会话中；
  // 只有首次读取该 Flow 的偏好草稿时才访问 localStorage。
  if (!metricDrafts.has(appState.activeFlowKey)) {
    let saved = [];
    try {
      const data = JSON.parse(
        localStorage.getItem("taskflow-metric-consent:" + appState.activeFlowKey) ||
          "null",
      );
      saved = Array.isArray(data?.metrics)
        ? data.metrics.filter((id) =>
            metricChoices.some((group) =>
              group[1].some((option) => option[0] === id),
            ),
          )
        : [];
    } catch {}
    const allIds = metricChoices.flatMap((group) => group[1]).map(([id]) => id);
    const selected = saved.length ? [...saved] : [...allIds];
    metricDrafts.set(appState.activeFlowKey, {
      saved: [...saved],
      selected: [...selected],
      message: "",
    });
  }
  return metricDrafts.get(appState.activeFlowKey);
}

function bindMetricPreferences() {
  const form = $("metricConsent");
  if (!form) return;
  const state = metricPreference(),
    changed = () =>
      metricChoices
        .flatMap((group) => group[1])
        .some(
          ([id]) => state.selected.includes(id) !== state.saved.includes(id),
        );
  const sync = () => {
    $("metricSubmit").disabled = !changed();
  };
  form.onchange = () => {
    state.selected = [
      ...form.querySelectorAll("[data-metric-choice]:checked"),
    ].map((input) => input.dataset.metricChoice);
    state.message = "";
    $("metricConsentStatus").textContent = "";
    sync();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!changed()) return;
    try {
      localStorage.setItem(
        "taskflow-metric-consent:" + appState.activeFlowKey,
        JSON.stringify({
          metrics: state.selected,
          updatedAt: new Date().toISOString(),
        }),
      );
      state.saved = [...state.selected];
      state.message = "Preferences saved.";
    } catch {
      state.message = "Unable to save preferences. Please try again.";
    }
    $("metricConsentStatus").textContent = state.message;
    sync();
  };
  sync();
}

// Reference 对象归当前查看的录制项所有；占位导出（.xls/.md）已随 simplify-reference-rules 移除，
// Download 打包仅含对象附件与持久化文件行。
let referenceSequence = 0;
function ensureReferenceFiles(item) {
  if (!item) return [];
  if (!item.references) item.references = [];
  return item.references;
}

// A refined Flow can replace the variable definitions while keeping the same recording item.
// Invalidate only variable rows (uploaded Reference files remain session-local) and use a
// generation token so an older in-flight load cannot overwrite the refreshed definitions.
function invalidateReferenceVariables(item) {
  if (!item) return;
  item.referenceVariablesGeneration = (item.referenceVariablesGeneration || 0) + 1;
  if (Array.isArray(item.references))
    item.references = item.references.filter((reference) => reference.kind !== "variable");
  item.referenceVariablesLoaded = false;
  item.referenceVariablesLoading = false;
  item.referenceLoadError = "";
}

async function hydrateReferenceVariables(item) {
  if (!item || item.referenceVariablesLoaded || item.referenceVariablesLoading) return false;
  if (!item.recordingId || !item.flowFile || !window.flowlink?.flow?.load) {
    item.referenceVariablesLoaded = true;
    return false;
  }
  const generation = (item.referenceVariablesGeneration || 0) + 1;
  item.referenceVariablesGeneration = generation;
  item.referenceVariablesLoading = true;
  try {
    const flow = await window.flowlink.flow.load(item.flowFile);
    if (item.referenceVariablesGeneration !== generation) return false;
    item.referenceFlow = flow;
    item.referenceGateIssues = [];
    const knownNames = new Set(
      ensureReferenceFiles(item)
        .filter((reference) => reference.kind === "variable")
        .map((reference) => reference.name),
    );
    for (const variable of flow.variables || []) {
      if (knownNames.has(variable.name)) continue;
      item.references.push({
        id: "reference-" + ++referenceSequence,
        kind: "variable",
        name: variable.name,
        // label 是唯一面向用户的名称；机器键不出现在用户视野
        label: variable.label || variable.name,
        variableType: variable.type || "string",
        secret: !!variable.secret,
        required: !!variable.required,
        rules: variable.rules || "",
        locator: variable.locator || "",
        activities: variable.activities ? [...variable.activities] : [],
        // 文件类对象的持久化附件（值即文件；保存后值列显示文件名，回放注入绝对路径）
        attachment: variable.file ? { name: variable.file.name, path: variable.file.path } : undefined,
        source: variable.source || "input",
        value: variable.defaultValue || "",
      });
    }
    syncPersistedReferenceFileRows(item);
    item.referenceLoadError = "";
    item.referenceVariablesLoaded = true;
    return true;
  } catch (error) {
    if (item.referenceVariablesGeneration !== generation) return false;
    item.referenceLoadError = error instanceof Error ? error.message : String(error);
    console.error("[reference] Unable to load flow variables:", error);
    return false;
  } finally {
    if (item.referenceVariablesGeneration === generation)
      item.referenceVariablesLoading = false;
  }
}

/** 上传文件行 ←→ flow.referenceFiles 对账：刷新后按落盘元数据重建（重启不丢） */
function syncPersistedReferenceFileRows(item) {
  if (!item || !Array.isArray(item.references)) return;
  item.references = item.references.filter((reference) => !reference.persistedId);
  const entries = item.referenceFlow?.referenceFiles || [];
  for (const entry of entries) {
    item.references.push({
      id: "reference-" + ++referenceSequence,
      kind: "file",
      persistedId: entry.id,
      name: entry.name,
      type: entry.type,
      persisted: true,
    });
  }
}

/** 上传/删除后的持久化文件刷新：重新加载 flow 元数据并重建文件行 */
async function refreshPersistedReferenceFiles(item) {
  if (!item?.recordingId || !item.flowFile || !window.flowlink?.flow?.load) return;
  try {
    const flow = await window.flowlink.flow.load(item.flowFile);
    item.referenceFlow = flow;
    syncPersistedReferenceFileRows(item);
  } catch (error) {
    console.error("[reference] Unable to refresh persisted files:", error);
  }
}

function referenceVariableDefinitions(references) {
  return references
    .filter((reference) => reference.kind === "variable")
    .map((reference) => ({
      name: reference.name,
      label: reference.label || undefined,
      type: reference.variableType || "string",
      ...(!reference.secret ? { defaultValue: reference.value ?? "" } : {}),
      secret: !!reference.secret,
      required: reference.required || undefined,
      rules: reference.rules || undefined,
      locator: reference.locator || undefined,
      activities:
        reference.activities && reference.activities.length
          ? reference.activities
          : undefined,
      ...(reference.attachment ? { file: { ...reference.attachment } } : {}),
      source: reference.source || "input",
    }));
}

async function referenceVariablesForReplay(item) {
  await hydrateReferenceVariables(item);
  if (item.referenceLoadError)
    throw new Error(`Unable to load Reference variables: ${item.referenceLoadError}`);
  return Object.fromEntries(
    ensureReferenceFiles(item)
      .filter((reference) => reference.kind === "variable")
      .map((reference) => [reference.name, reference.value ?? ""]),
  );
}

window.referenceVariablesForReplay = referenceVariablesForReplay;

/**
 * 回放闸门拒绝（6.5）：一次性列出全部违规（对象 label + 规则 + 原因）。
 * bridge 的回放/接管 catch 里解析 REFERENCE_VALIDATION 前缀错误后调用。
 */
window.showReferenceGateIssues = function showReferenceGateIssues(item, issues) {
  if (!item) return;
  item.referenceGateIssues = Array.isArray(issues) ? issues : [];
  if (item.referenceGateIssues.length) {
    item.resultTab = "Reference";
    showFlowlinkNotice(
      "回放启动前校验未通过：" +
        item.referenceGateIssues
          .map((issue) => `${issue.label || issue.name}：${issue.reason}`)
          .join("；"),
      "warn",
    );
  }
  renderSummaryWorkspace();
};

/** 解析主进程闸门结构化错误（REFERENCE_VALIDATION:<json>）；非该类错误返回 null */
window.parseReferenceGateError = function parseReferenceGateError(message) {
  if (typeof message !== "string") return null;
  const marker = message.indexOf("REFERENCE_VALIDATION:");
  if (marker < 0) return null;
  try {
    const issues = JSON.parse(message.slice(marker + "REFERENCE_VALIDATION:".length));
    return Array.isArray(issues) ? issues : null;
  } catch {
    return null;
  }
};

async function persistReferenceVariables(item, references, attachments) {
  if (!item.recordingId || !item.flowFile || !window.flowlink?.flow?.updateVariables)
    return undefined;
  // 附件与元数据同一次原子保存（version+1，.bak）；返回落盘后的变量表（含附件元数据）
  return window.flowlink.flow.updateVariables({
    taskCode: appState.currentFlow?.code || appState.activeFlowKey,
    recordingId: item.recordingId,
    variables: referenceVariableDefinitions(references),
    ...(attachments?.length ? { attachments } : {}),
  });
}

function bindReferenceFiles() {
  const panel = $("summaryResultPanel"),
    item = currentAssistantItem();
  if (!panel || !item) return;
  const redraw = () => {
    fillReferencePanel(panel, item);
    bindReferenceFiles();
  };
  const variablesLoaded = hydrateReferenceVariables(item);
  if (item.referenceVariablesLoading)
    panel.querySelector("#referenceAdd").disabled = true;
  void variablesLoaded.then((loaded) => {
    if (
      loaded &&
      panel.isConnected &&
      currentAssistantItem() === item &&
      item.resultTab === "Reference"
    )
      redraw();
    else {
      const status = panel.querySelector("#referenceStatus");
      if (status && item.referenceLoadError) status.textContent = item.referenceLoadError;
    }
  });
  const all = panel.querySelector("#referenceSelectAll");
  const syncChecks = () => {
    const files = ensureReferenceFiles(item),
      count = files.filter((file) => file.selected).length;
    all.checked = files.length > 0 && count === files.length;
    all.indeterminate = count > 0 && count < files.length;
    $("referenceDownload").disabled = count === 0;
    panel
      .querySelectorAll("[data-reference-check]")
      .forEach(
        (check) =>
          (check.checked = !!files.find(
            (file) => file.id === check.dataset.referenceCheck,
          )?.selected),
      );
  };
  syncChecks();
  $("referenceDownload").onclick = () => {
    downloadReferenceArchive(item);
  };
  const dialog = panel.querySelector("#referenceDialog");
  // Add 直开对象编辑对话框（修订轮 3）：不再有中间选择弹窗；
  // 文件上传收敛为「新建文件类对象 + 值栏上传控件」。
  $("referenceAdd").onclick = () => {
    showReferenceEditor(dialog, null, item);
  };
  panel.onclick = async (e) => {
    const closeDialog = e.target.closest("[data-reference-dialog-close]"),
      edit = e.target.closest("[data-reference-edit]"),
      remove = e.target.closest("[data-reference-delete]");
    if (closeDialog) {
      dialog.close();
      return;
    }
    if (edit) {
      showReferenceEditor(
        dialog,
        item.references.find((reference) => reference.id === edit.dataset.referenceEdit),
        item,
      );
      return;
    }
    if (remove) {
      const index = item.references.findIndex(
        (file) => file.id === remove.dataset.referenceDelete,
      );
      if (index < 0) return;
      if (
        !(await confirmWorkspaceAction(
          `Delete “${item.references[index].name}” from Reference?`,
        ))
      )
        return;
      const target = item.references[index];
      if (target.persistedId && window.flowlink?.reference?.removeFile && appState.currentFlow) {
        // 持久化文件：删工件文件 + flow.referenceFiles 元数据 + 版本递增
        try {
          await window.flowlink.reference.removeFile({
            taskCode: appState.currentFlow.code || appState.activeFlowKey,
            recordingId: item.recordingId,
            fileId: target.persistedId,
          });
        } catch (error) {
          console.error("[reference] Unable to remove persisted file:", error);
          const status = panel.querySelector("#referenceStatus");
          if (status)
            status.textContent = `Unable to delete file: ${error.message || error}`;
          return;
        }
        await refreshPersistedReferenceFiles(item);
        redraw();
        const next = panel.querySelector("[data-reference-delete]");
        (next || $("referenceAdd")).focus();
        return;
      }
      const nextReferences = item.references.filter((_, row) => row !== index);
      if (target.kind === "variable") {
        try {
          await persistReferenceVariables(item, nextReferences);
        } catch (error) {
          console.error("[reference] Unable to delete variable:", error);
          const status = panel.querySelector("#referenceStatus");
          if (status) status.textContent = `Unable to save variable changes: ${error.message || error}`;
          return;
        }
      }
      item.references.splice(index, 1);
      redraw();
      const next = panel.querySelector("[data-reference-delete]");
      (next || $("referenceAdd")).focus();
    }
  };
  panel.onchange = (e) => {
    if (e.target.matches("#referenceSelectAll")) {
      item.references.forEach((file) => (file.selected = e.target.checked));
      syncChecks();
    } else if (e.target.matches("[data-reference-check]")) {
      const file = item.references.find(
        (reference) => reference.id === e.target.dataset.referenceCheck,
      );
      if (file) file.selected = e.target.checked;
      syncChecks();
    } else if (e.target.matches("[name=referenceType]")) {
      const value = dialog.querySelector("[name=referenceValue]");
      if (value) value.type = e.target.value === "secret" ? "password" : "text";
    }
  };
  dialog.onsubmit = async (event) => {
    event.preventDefault();
    const form = event.target,
      editingId = form.dataset.referenceId,
      editingKind = form.dataset.referenceKind || "variable",
      existing = item.references.find((reference) => reference.id === editingId);
    if (editingKind === "file") {
      // 会话级文件行：仅允许重命名显示名（持久化文件行不提供编辑入口）
      const name = form.elements.referenceName.value.trim().replace(/[\\/:*?"<>|]/g, "_");
      if (!name) return;
      if (existing) {
        const position = item.references.findIndex((reference) => reference.id === editingId);
        item.references[position] = { ...existing, name };
      }
      dialog.close();
      redraw();
      $("referenceAdd").focus();
      return;
    }
    // ---- 变量对象：Object（label）编辑，机器键不可见不可改 ----
    const label = form.elements.referenceLabel.value.trim();
    if (!label) return;
    if (
      item.references.some(
        (reference) =>
          reference.kind === "variable" &&
          reference.id !== editingId &&
          (reference.label || reference.name) === label,
      )
    ) {
      form.elements.referenceLabel.setCustomValidity("An object with this label already exists.");
      form.elements.referenceLabel.reportValidity();
      return;
    }
    form.elements.referenceLabel.setCustomValidity("");
    const variableType = form.elements.referenceType?.value || existing?.variableType || "string";
    const attachmentState = dialog.__referenceAttachmentState || {
      kept: reference?.attachment ?? null,
      pending: null,
      removed: false,
    };
    const activities = [...form.querySelectorAll("[name=referenceActivities]:checked")].map(
      (checkbox) => checkbox.value,
    );
    const isFileType = isFileClassType(variableType);
    const value = isFileType ? "" : form.elements.referenceValue?.value ?? "";
    const machineName =
      existing?.name ||
      nextFlowVariableName(item.referenceFlow || { variables: [] }, "var");
    const draft = {
      id: existing?.id || "reference-" + ++referenceSequence,
      kind: "variable",
      name: machineName,
      label,
      variableType,
      secret: variableType === "secret",
      required: form.elements.referenceRequired?.checked || false,
      rules: (form.elements.referenceRules?.value || "").trim() || "",
      locator: (form.elements.referenceLocator?.value || "").trim() || "",
      activities,
      source: existing?.source || "input",
      // 保留既有附件（未删除且无新上传）；新上传由 attachments 通道原子写入，保存后从落盘结果回填
      ...(isFileType && !attachmentState.removed && !attachmentState.pending && attachmentState.kept
        ? { attachment: { ...attachmentState.kept } }
        : {}),
      value,
    };
    const pendingAttachments =
      isFileType && attachmentState.pending
        ? [{ name: machineName, fileName: attachmentState.pending.fileName, data: attachmentState.pending.data }]
        : [];
    const nextReferences = existing
      ? item.references.map((reference) => (reference.id === editingId ? draft : reference))
      : [...item.references, draft];
    // 保存前经 preload 校验 IPC 做一次 label 去重检查，违规阻止保存
    if (window.flowlink?.reference?.validateObject) {
      try {
        const check = await window.flowlink.reference.validateObject({
          objects: referenceVariableDefinitions(nextReferences),
          name: machineName,
        });
        if (!check.ok && check.issues?.length) {
          const issue = check.issues[0];
          const status = panel.querySelector("#referenceStatus");
          if (status) status.textContent = `${issue.label || issue.name} — ${issue.reason}`;
          return;
        }
      } catch (error) {
        console.error("[reference] Validation IPC failed:", error);
        const status = panel.querySelector("#referenceStatus");
        if (status)
          status.textContent = `Unable to validate object: ${error.message || error}`;
        return;
      }
    }
    let savedVariables;
    try {
      savedVariables = await persistReferenceVariables(item, nextReferences, pendingAttachments);
    } catch (error) {
      console.error("[reference] Unable to save variable:", error);
      const status = panel.querySelector("#referenceStatus");
      if (status) status.textContent = `Unable to save variable changes: ${error.message || error}`;
      return;
    }
    // 持久化成功后局部刷新 referenceFlow（label/校验/附件等元数据已随版本落盘）
    if (item.flowFile && window.flowlink?.flow?.load) {
      try {
        item.referenceFlow = await window.flowlink.flow.load(item.flowFile);
      } catch {
        /* 展示层刷新失败不阻塞对话框收起 */
      }
    }
    // 附件元数据以落盘结果为准（新上传的 path 由主进程清洗去重后分配）
    if (Array.isArray(savedVariables)) {
      const savedVariable = savedVariables.find((entry) => entry.name === machineName);
      if (savedVariable) {
        draft.attachment = savedVariable.file
          ? { name: savedVariable.file.name, path: savedVariable.file.path }
          : undefined;
      }
    }
    if (existing) {
      const position = item.references.findIndex((reference) => reference.id === editingId);
      item.references[position] = draft;
    } else {
      item.references.push(draft);
    }
    dialog.close();
    redraw();
    $("referenceAdd").focus();
  };
}

function showReferenceEditor(dialog, reference, item) {
  if (reference && reference.kind !== "variable") {
    // 文件行：保持旧的重命名表单（持久化文件行的编辑入口在渲染层隐藏）
    dialog.innerHTML = `<form class="reference-editor" data-reference-id="${escapeHTML(reference.id || "")}" data-reference-kind="file"><h2 id="referenceDialogTitle">Update Reference item</h2><label>Name<input name="referenceName" value="${escapeHTML(reference.name || "")}" maxlength="255" required></label><div class="reference-dialog-actions"><button type="submit" class="btn">Save</button><button type="button" class="btn secondary" data-reference-dialog-close>Cancel</button></div></form>`;
    dialog.showModal();
    dialog.querySelector("[name=referenceName]").focus();
    return;
  }
  const title = reference ? "Update object" : "Add object";
  const variableType = reference?.variableType || "string";
  const catalogTypes = Object.entries(referenceTypeDisplayMap || {});
  const typeOptions = catalogTypes.length
    ? catalogTypes
    : [
        ["url", "网址"], ["string", "文本"], ["integer", "整数"], ["decimal", "小数"],
        ["date", "日期"], ["secret", "密钥"], ["excel", "Excel"], ["word", "Word"],
        ["csv", "CSV"], ["md", "Markdown"], ["file", "文件"],
      ];
  const activities = reference?.activities || [];
  const options = referenceActivityOptions(item);
  const activityMarkup = options.length
    ? options
        .map(
          (option) =>
            `<label class="reference-activity-option"><input type="checkbox" name="referenceActivities" value="${escapeHTML(option.id)}" ${activities.includes(option.id) ? "checked" : ""}><span>${escapeHTML(option.label)}</span></label>`,
        )
        .join("")
    : `<p class="reference-activity-note">未 Refine 的原始录制只有一个隐含活动（整段录制「${escapeHTML(item?.name || "")}」），全部对象默认关联它。</p>`;

  // 附件状态挂在 dialog 上（onsubmit 在 bindReferenceFiles 作用域，跨闭包传状态）：
  // kept = 保留的既有附件；pending = 待上传新附件；removed = 已删除。
  const attachmentState = {
    kept: reference?.attachment ? { ...reference.attachment } : null,
    pending: null,
    removed: false,
  };
  dialog.__referenceAttachmentState = attachmentState;
  const currentAttachmentName = () =>
    attachmentState.pending?.fileName ??
    (attachmentState.removed || !attachmentState.kept ? "" : attachmentState.kept.name);
  const ATTACHMENT_ACCEPT = {
    excel: ".xlsx,.xls",
    word: ".docx",
    csv: ".csv",
    md: ".md,.markdown",
    file: "",
  };
  /** 值栏控件：文件类 = 上传控件（选择/覆盖/删除）；密钥 = 掩码；其余 = 文本输入 */
  const valueControlMarkup = (type) => {
    if (isFileClassType(type)) {
      const name = currentAttachmentName();
      return `<div class="reference-upload-control"><button type="button" class="reference-upload-trigger" data-reference-upload-trigger>${name ? escapeHTML(name) : "点击选择文件"}</button>${name ? '<button type="button" class="reference-upload-remove icon-button" data-reference-upload-remove title="删除附件" aria-label="删除附件"><span aria-hidden="true">✕</span></button>' : ""}<input type="file" name="referenceAttachmentInput" hidden${ATTACHMENT_ACCEPT[type] ? ` accept="${ATTACHMENT_ACCEPT[type]}"` : ""}></div>`;
    }
    return `<input name="referenceValue" type="${type === "secret" ? "password" : "text"}" value="${escapeHTML(reference?.value || "")}">`;
  };

  dialog.innerHTML = `<form class="reference-editor reference-object-editor" data-reference-id="${escapeHTML(reference?.id || "")}" data-reference-kind="variable"><h2 id="referenceDialogTitle">${title}</h2><p class="reference-section-title">基本</p><div class="reference-basic-grid"><label>Object<input name="referenceLabel" value="${escapeHTML(reference?.label || reference?.name || "")}" maxlength="200" required></label><label>Type<select name="referenceType">${typeOptions.map(([value, display]) => `<option value="${escapeHTML(value)}" ${value === variableType ? "selected" : ""}>${escapeHTML(display)}</option>`).join("")}</select></label><label>Locator<input name="referenceLocator" value="${escapeHTML(reference?.locator || "")}" maxlength="500" placeholder="如：订单列表 · 筛选面板『创建日期』输入框"></label><label class="reference-inline-check"><input type="checkbox" name="referenceRequired" ${reference?.required ? "checked" : ""}><span>Mandatory</span></label><label class="reference-basic-full">Value<span class="reference-value-slot" data-value-slot>${valueControlMarkup(variableType)}</span></label></div><p class="reference-section-title">规则</p><label class="reference-rules-field">Rules<textarea name="referenceRules" rows="4" placeholder="用自然语言描述填写/校验要求，如：必须是邮箱格式；提交日期自动填今天">${escapeHTML(reference?.rules || "")}</textarea></label><fieldset class="reference-activities-editor"><legend>活动关联</legend>${activityMarkup}</fieldset><div class="reference-dialog-actions"><button type="submit" class="btn">Save</button><button type="button" class="btn secondary" data-reference-dialog-close>Cancel</button></div></form>`;
  dialog.showModal();
  dialog.querySelector("[name=referenceLabel]").focus();

  // ---- 值栏控件：文件类 = 上传控件（选择/覆盖/删除），随类型切换重渲染（文本值保留） ----
  const form0 = () => dialog.querySelector("form");
  const renderValueControl = (type) => {
    const slot = form0().querySelector("[data-value-slot]");
    if (!slot) return;
    const previous = form0().elements.referenceValue;
    const previousValue = previous ? previous.value : null;
    slot.innerHTML = valueControlMarkup(type);
    if (previousValue !== null && form0().elements.referenceValue)
      form0().elements.referenceValue.value = previousValue;
    bindUploadEvents();
  };
  const bindUploadEvents = () => {
    const form = form0();
    const trigger = form.querySelector("[data-reference-upload-trigger]");
    const removeButton = form.querySelector("[data-reference-upload-remove]");
    const fileInput = form.elements.referenceAttachmentInput;
    if (!trigger || !fileInput) return;
    trigger.onclick = () => {
      // 原生文件选择器打开期间抑制抽屉 Escape（与旧上传入口同机制）
      fileInput.oncancel = (event) => {
        event.stopPropagation();
        setTimeout(() => (appState.suppressDrawerCancelUntil = 0), 1000);
      };
      appState.suppressDrawerCancelUntil = Date.now() + 60000;
      fileInput.click();
    };
    if (removeButton)
      removeButton.onclick = () => {
        attachmentState.removed = true;
        attachmentState.pending = null;
        renderValueControl(form.elements.referenceType.value);
      };
    fileInput.onchange = async () => {
      setTimeout(() => (appState.suppressDrawerCancelUntil = 0), 1000);
      const picked = fileInput.files?.[0];
      fileInput.value = "";
      if (!picked) return;
      attachmentState.pending = {
        fileName: picked.name,
        data: new Uint8Array(await picked.arrayBuffer()),
      };
      attachmentState.removed = false;
      renderValueControl(form.elements.referenceType.value);
    };
  };
  bindUploadEvents();
  form0().elements.referenceType?.addEventListener("change", () => {
    renderValueControl(form0().elements.referenceType.value);
  });
}

function bindScreenshotZoom() {
  const panel = $("summaryResultPanel");
  if (!panel || panel.dataset.screenshotZoomBound) return;
  panel.addEventListener("click", (e) => {
    const trigger = e.target.closest("[data-screenshot-zoom]");
    if (!trigger) return;
    e.preventDefault();
    const src = trigger.dataset.screenshotZoom;
    const overlay = document.createElement("dialog");
    overlay.className = "screenshot-zoom-overlay";
    overlay.innerHTML = `<button type="button" class="screenshot-zoom-close" aria-label="Close">Close</button><img src="${escapeHTML(src)}" alt="Zoomed screenshot">`;
    document.body.appendChild(overlay);
    overlay.showModal();
    overlay.onclick = (event) => {
      if (
        event.target === overlay ||
        event.target.closest(".screenshot-zoom-close")
      ) {
        overlay.close();
        overlay.remove();
      }
    };
  });
  panel.dataset.screenshotZoomBound = "true";
}

function nextFlowVariableName(flow, prefix) {
  const names = new Set((flow.variables || []).map((variable) => variable.name));
  let index = 1;
  while (names.has(`${prefix}_${index}`)) index++;
  return `${prefix}_${index}`;
}

async function addProcessGroupAfter(item, groupId) {
  const steps = item.processFlow?.steps || [];
  const located = locateGroup(steps, groupId);
  if (!located) return;
  const label = await showProcessGroupDialog({
    title: "New group",
    name: `Group ${steps.length + 1}`,
  });
  if (!label) return;
  const group = {
    kind: "group",
    id: `group_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    label,
    steps: [],
  };
  located.list.splice(located.index + 1, 0, group);
  item.selectedGroup = group.id;
  try {
    await persistProcessFlow(item);
    renderSummaryWorkspace();
  } catch (error) {
    item.processFlowError = error instanceof Error ? error.message : String(error);
    renderSummaryWorkspace();
  }
}

let processCanvasObserver;
function bindProcessMap() {
  // Canvas 平移/缩放及分组操作仅属于当前视图；被选中的分组保存在录制项中，
  // 以便助手也能读取相同上下文。
  processCanvasObserver?.disconnect();
  const panel = $("summaryResultPanel"),
    canvas = panel?.querySelector(".process-canvas"),
    item = currentAssistantItem();
  if (!canvas || canvas.hidden || !item) return;
  // 视图引擎：X6 变换承担 pan/zoom/fit（引擎缺失时 fillProcessPanel 已显式
  // 报错，这里直接退出，画布无交互对象）。
  const engine =
    ensureProcessX6() && processCanvasGraphs.get(canvas)
      ? processCanvasGraphs.get(canvas)
      : null;
  const x6graph = engine?.graph || null;
  if (!x6graph) return;
  const placeGroupActions = () => {
    const group = [...canvas.querySelectorAll("[data-canvas-group]")].find(
        (element) => element.dataset.canvasGroup === item.selectedGroup,
      ),
      actions = [...canvas.querySelectorAll("[data-group-actions]")].find(
        (element) => element.dataset.groupActions === item.selectedGroup,
      );
    if (!group || !actions || actions.hidden) return;
    const canvasRect = canvas.getBoundingClientRect(),
      groupRect = group.getBoundingClientRect(),
      width = actions.offsetWidth,
      height = actions.offsetHeight,
      gap = 16;
    let left = groupRect.right - canvasRect.left + gap;
    if (left + width > canvas.clientWidth)
      left = groupRect.left - canvasRect.left - width - gap;
    left = Math.max(8, Math.min(canvas.clientWidth - width - 8, left));
    const top = Math.max(
      8,
      Math.min(canvas.clientHeight - height - 8, groupRect.top - canvasRect.top),
    );
    actions.style.left = `${left}px`;
    actions.style.top = `${top}px`;
  };
  let drag = null;
  // 缩放百分比与分组操作条位置跟随 X6 变换（替代旧 paint() 对 world
  // transform 的同步）：每次 bind 重建 handler，先解绑旧引用。
  if (engine.viewHandler) {
    x6graph.off("scale", engine.viewHandler);
    x6graph.off("translate", engine.viewHandler);
  }
  const onViewChange = () => {
    const label = canvas.querySelector(".canvas-zoom-label");
    if (label) label.textContent = Math.round(x6graph.zoom() * 100) + "%";
    placeGroupActions();
  };
  engine.viewHandler = onViewChange;
  x6graph.on("scale", onViewChange);
  x6graph.on("translate", onViewChange);
  const fit = () => {
    // 与旧实现同公式：内容尺寸来自 dagre 布局产出（fillProcessPanel 写入
    // engine.world），水平居中、顶部至少 24px、缩放夹在 [0.2, 1]。
    const world = engine.world;
    if (!world || !world.width || !world.height) return;
    let zoom = Math.min(
      1,
      (canvas.clientHeight - 64) / world.height,
      (canvas.clientWidth - 80) / world.width,
    );
    zoom = Math.max(0.2, zoom);
    x6graph.zoomTo(zoom, { absolute: true });
    x6graph.translate(
      (canvas.clientWidth - world.width * zoom) / 2,
      Math.max(24, (canvas.clientHeight - world.height * zoom) / 2),
    );
  };
  const scale = (
    factor,
    cx = canvas.clientWidth / 2,
    cy = canvas.clientHeight / 2,
  ) => {
    // X6 的 zoom(factor) 不带 absolute 时是「加法」（scale += factor），旧实现的
    // 乘法语义必须显式换算成绝对目标值再传入，否则放大/缩小都会变大。
    const target = Math.min(2, Math.max(0.2, x6graph.zoom() * factor));
    x6graph.zoom(target, {
      absolute: true,
      center: { x: cx, y: cy },
    });
  };
  processCanvasObserver = new ResizeObserver(fit);
  processCanvasObserver.observe(canvas);
  canvas.onclick = (e) => {
    if (!e.target.closest("#canvasStepMenu")) hideStepMenu();
    if (!e.target.closest("#canvasGroupMenu")) hideGroupMenu();
    // —— Process 工具栏：视图菜单 / Expand / 级别切换 / 下钻面包屑 ——
    const menuButton = e.target.closest("[data-process-menu]");
    if (menuButton) {
      const menu = canvas.querySelector(".process-view-menu");
      menu.hidden = !menu.hidden;
      menuButton.setAttribute("aria-expanded", String(!menu.hidden));
      return;
    }
    const viewMenu = canvas.querySelector(".process-view-menu");
    if (viewMenu && !viewMenu.hidden) {
      viewMenu.hidden = true;
      canvas
        .querySelector("[data-process-menu]")
        ?.setAttribute("aria-expanded", "false");
    }
    const viewChoice = e.target.closest("[data-process-view]");
    if (viewChoice) {
      item.processView =
        viewChoice.dataset.processView === "swimlane" ? "swimlane" : "flow";
      item.processDrill = [];
      renderSummaryWorkspace();
      canvas.querySelector("[data-process-menu]")?.focus();
      return;
    }
    const expandToggle = e.target.closest("[data-process-expand]");
    if (expandToggle) {
      item.processExpanded = !item.processExpanded;
      renderSummaryWorkspace();
      canvas.querySelector("[data-process-expand]")?.focus();
      return;
    }
    const levelChoice = e.target.closest("[data-process-level]");
    if (levelChoice) {
      item.processLevel = Number(levelChoice.dataset.processLevel);
      item.processDrill = [];
      renderSummaryWorkspace();
      return;
    }
    const crumb = e.target.closest("[data-drill-crumb]");
    if (crumb) {
      item.processDrill = (item.processDrill || []).slice(
        0,
        Number(crumb.dataset.drillCrumb),
      );
      renderSummaryWorkspace();
      return;
    }
    const select =
      e.target.closest("[data-group-select]") ||
      (!e.target.closest("button")
        ? e.target.closest("[data-canvas-group]")
        : null);
    if (select) {
      item.selectedGroup =
        select.dataset.groupSelect || select.dataset.canvasGroup;
      canvas.querySelectorAll("[data-canvas-group]").forEach((group) => {
        const selected = group.dataset.canvasGroup === item.selectedGroup;
        group.classList.toggle("selected", selected);
        group
          .querySelector(".canvas-group-heading")
          .setAttribute("aria-pressed", String(selected));
      });
      canvas.querySelectorAll("[data-group-actions]").forEach((actions) => {
        actions.hidden = actions.dataset.groupActions !== item.selectedGroup;
      });
      placeGroupActions();
      renderAIPanel();
    } else if (
      !e.target.closest(
        ".canvas-view-controls,.canvas-group-actions,.process-toolbar,.process-hierarchy,.process-breadcrumb",
      )
    ) {
      item.selectedGroup = null;
      canvas.querySelectorAll("[data-canvas-group]").forEach((group) => {
        group.classList.remove("selected");
        group
          .querySelector(".canvas-group-heading")
          .setAttribute("aria-pressed", "false");
      });
      canvas
        .querySelectorAll("[data-group-actions]")
        .forEach((actions) => (actions.hidden = true));
      renderAIPanel();
    }
    const record = e.target.closest("[data-group-record]"),
      remove = e.target.closest("[data-group-delete]"),
      insert = e.target.closest("[data-group-insert]"),
      addStep = e.target.closest("[data-group-add-step]"),
      addAfter = e.target.closest("[data-group-add-after]"),
      rename = e.target.closest("[data-group-rename]"),
      move = e.target.closest("[data-group-move]"),
      merge = e.target.closest("[data-group-merge]"),
      ownerActions = e.target.closest("[data-group-actions]");
    if (addStep) {
      e.preventDefault();
      e.stopPropagation();
      showManualStepEditor(item, addStep.dataset.groupAddStep);
    }
    if (addAfter) {
      e.preventDefault();
      e.stopPropagation();
      void addProcessGroupAfter(item, addAfter.dataset.groupAddAfter);
    }
    if (rename && ownerActions) {
      e.preventDefault();
      e.stopPropagation();
      void renameProcessGroup(item, ownerActions.dataset.groupActions);
    }
    if (move && ownerActions) {
      e.preventDefault();
      e.stopPropagation();
      void moveProcessGroup(item, ownerActions.dataset.groupActions, move.dataset.groupMove);
    }
    if (merge && ownerActions) {
      e.preventDefault();
      e.stopPropagation();
      void mergeProcessGroupIntoNext(item, ownerActions.dataset.groupActions);
    }
    if (record) {
      e.preventDefault();
      e.stopPropagation();
      beginGroupRecording(item, record.dataset.groupRecord, "replace");
    }
    if (remove) deleteProcessGroup(item, remove.dataset.groupDelete);
    if (insert) {
      e.preventDefault();
      e.stopPropagation();
      beginGroupRecording(
        item,
        insert.dataset.groupId,
        insert.dataset.groupInsert,
      );
    }
    const z = e.target.closest("[data-canvas-zoom]");
    if (z) scale(z.dataset.canvasZoom === "in" ? 1.2 : 1 / 1.2);
    if (e.target.closest("[data-canvas-fit]")) fit();
  };
  canvas.onwheel = (e) => {
    if (e.target.closest(".process-toolbar,.process-view-menu")) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    scale(
      e.deltaY < 0 ? 1.1 : 1 / 1.1,
      e.clientX - rect.left,
      e.clientY - rect.top,
    );
  };
  canvas.onpointerdown = (e) => {
    if (
      e.button !== 0 ||
      e.target.closest(
        ".canvas-group,.canvas-view-controls,#canvasStepMenu,#canvasGroupMenu,.canvas-group-actions,.process-toolbar,.process-hierarchy,.process-breadcrumb",
      )
    )
      return;
    const t = x6graph.translate();
    drag = { x: e.clientX, y: e.clientY, ox: t.tx, oy: t.ty };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add("panning");
  };
  canvas.onpointermove = (e) => {
    if (!drag) return;
    x6graph.translate(drag.ox + e.clientX - drag.x, drag.oy + e.clientY - drag.y);
  };
  const end = () => {
    drag = null;
    canvas.classList.remove("panning");
  };
  canvas.onpointerup = end;
  canvas.onpointercancel = end;
  canvas.onkeydown = (e) => {
    if (e.target !== canvas) return;
    if (["+", "=", "-", "0"].includes(e.key)) {
      e.preventDefault();
      if (e.key === "0") fit();
      else scale(e.key === "-" ? 1 / 1.2 : 1.2);
    } else if (e.key === "Escape") {
      // 菜单打开时 Esc 只关菜单，不触发画布取消选中等其它行为。
      if (!stepMenu.hidden || (groupMenu && !groupMenu.hidden)) {
        hideStepMenu();
        hideGroupMenu();
        return;
      }
      item.selectedGroup = null;
      canvas.querySelectorAll(".canvas-group").forEach((g) => {
        g.classList.remove("selected");
        g.querySelector(".canvas-group-heading").setAttribute(
          "aria-pressed",
          "false",
        );
      });
      canvas
        .querySelectorAll("[data-group-actions]")
        .forEach((actions) => (actions.hidden = true));
      renderAIPanel();
    }
  };
  const stepMenu = canvas.querySelector("#canvasStepMenu");
  const groupMenu = canvas.querySelector("#canvasGroupMenu");
  const hideStepMenu = () => {
    stepMenu.hidden = true;
    stepMenu.dataset.stepIndex = "";
  };
  const hideGroupMenu = () => {
    if (!groupMenu) return;
    groupMenu.hidden = true;
    groupMenu.dataset.groupId = "";
  };
  // 菜单 position:fixed，直接用视口坐标定位，右/下边界按视口夹取，
  // 彻底规避 world 的 translate/scale 换算与 canvas overflow:hidden 裁剪。
  const placeMenu = (menu, e) => {
    menu.hidden = false;
    const width = menu.offsetWidth || 160;
    const height = menu.offsetHeight || 200;
    menu.style.left =
      Math.max(8, Math.min(window.innerWidth - width - 8, e.clientX)) + "px";
    menu.style.top =
      Math.max(8, Math.min(window.innerHeight - height - 8, e.clientY)) + "px";
  };
  const showStepMenu = (e, stepIndex) => {
    e.preventDefault();
    e.stopPropagation();
    hideGroupMenu();
    const stepEl = e.target.closest(".canvas-step");
    if (!stepEl) return;
    const groupEl = stepEl.closest("[data-canvas-group]");
    const groupId = groupEl?.dataset.canvasGroup;
    const group = groupId
      ? ensureProcessGroups(item).find((g) => g.id === groupId)
      : null;
    if (!group) return;
    const isFirst = Number(stepIndex) === group.start;
    stepMenu.querySelector("[data-step-break]").disabled = isFirst;
    stepMenu.dataset.stepIndex = String(stepIndex);
    placeMenu(stepMenu, e);
  };
  const showGroupMenu = (e, groupEl) => {
    e.preventDefault();
    e.stopPropagation();
    hideStepMenu();
    if (!groupMenu) return;
    const groupId = groupEl?.dataset.canvasGroup;
    const groups = ensureProcessGroups(item);
    const index = groups.findIndex((g) => g.id === groupId);
    if (index < 0) return;
    // 禁用规则与组操作按钮同源（见上方 setEditState 的 editBlockedReason）。
    const flowReady = Boolean(item.processFlow);
    const recordingNow = recordingSession().stage === "recording";
    const playbackActive =
      !!item.testRunning || recordingSession().playbackInFlight === true;
    const editBlockedReason = !flowReady
      ? item.processFlowError
        ? "The recorded Flow could not be loaded for this item."
        : "Loading the recorded Flow…"
      : recordingNow
        ? "Stop the recording to edit steps and groups."
        : playbackActive
          ? "Stop the running replay to edit steps and groups."
          : "";
    groupMenu.dataset.groupId = groupId;
    const setItem = (name, reason) => {
      const btn = groupMenu.querySelector(`[data-cmenu-group="${name}"]`);
      if (!btn) return;
      btn.disabled = Boolean(reason);
      btn.title = reason || "";
    };
    setItem("rename", editBlockedReason);
    setItem(
      "up",
      editBlockedReason ||
        (index === 0 ? "This is already the first group." : ""),
    );
    setItem(
      "down",
      editBlockedReason ||
        (index === groups.length - 1 ? "This is already the last group." : ""),
    );
    setItem(
      "merge",
      editBlockedReason ||
        (index === groups.length - 1
          ? "There is no group below to merge into."
          : ""),
    );
    setItem("delete", "");
    setItem("record", "");
    setItem("before", "");
    setItem("after", "");
    placeMenu(groupMenu, e);
  };
  canvas.oncontextmenu = (e) => {
    const step = e.target.closest(".canvas-step");
    if (step) {
      showStepMenu(e, step.dataset.canvasStepIndex);
      return false;
    }
    hideStepMenu();
    const groupEl = e.target.closest("[data-canvas-group]");
    if (groupEl) {
      showGroupMenu(e, groupEl);
      return false;
    }
    hideGroupMenu();
  };
  stepMenu.onclick = (e) => {
    e.stopPropagation();
    const stepIndex = Number(stepMenu.dataset.stepIndex);
    if (isNaN(stepIndex)) return;
    if (e.target.closest("[data-step-modify]")) {
      hideStepMenu();
      const groups = ensureProcessGroups(item);
      const group = groups.find(
        (g) => g.start <= stepIndex && stepIndex < g.start + g.count,
      );
      if (!group) return;
      item.resultTab = "Instruction";
      item.instructionExpanded ??= [];
      if (!item.instructionExpanded.includes(group.id))
        item.instructionExpanded.push(group.id);
      renderSummaryWorkspace();
      setTimeout(() => {
        const row = panel?.querySelector(`[data-step-index="${stepIndex}"]`);
        row?.scrollIntoView({ behavior: "smooth", block: "center" });
        row?.focus();
      }, 50);
    } else if (e.target.closest("[data-step-break]")) {
      hideStepMenu();
      // 已加载真实 Flow：在 processFlow.steps 上真实拆组（旧实现只改派生视图
      // 数组，而 ensureProcessGroups 每次从 steps 重建，拆分从未生效）。
      if (item.processFlow) {
        void (async () => {
          const flat = FlowGraph.flattenFlowSteps(item.processFlow.steps);
          const entry = flat.entries[stepIndex];
          const groupId = entry?.groupId;
          if (!entry || !groupId) return;
          const groupFirst = flat.entries.find((e2) => e2.groupId === groupId);
          const offset = stepIndex - (groupFirst?.index ?? stepIndex);
          const top = item.processFlow.steps.find(
            (s) => s.kind === "group" && s.id === groupId,
          );
          // 切点必须在组内：留出两个非空组
          if (!top || !Array.isArray(top.steps) || offset <= 0 || offset >= top.steps.length)
            return;
          let newId = `${groupId}-split-${Date.now().toString(36)}`;
          let seq = 2;
          while (item.processFlow.steps.some((s) => s && s.id === newId))
            newId = `${groupId}-split-${Date.now().toString(36)}-${seq++}`;
          const stepsBefore = item.processFlow.steps;
          const idx = stepsBefore.indexOf(top);
          const first = { ...top, steps: top.steps.slice(0, offset) };
          const second = { ...top, id: newId, steps: top.steps.slice(offset) };
          item.processFlow = {
            ...item.processFlow,
            steps: [
              ...stepsBefore.slice(0, idx),
              first,
              second,
              ...stepsBefore.slice(idx + 1),
            ],
          };
          try {
            // 走 flow.updateSteps 的完整校验；失败回滚，磁盘 Flow 未动
            await persistProcessFlow(item);
            item.selectedGroup = newId;
            renderSummaryWorkspace();
          } catch (error) {
            item.processFlow = { ...item.processFlow, steps: stepsBefore };
            syncProcessFlowPresentation(item);
            showFlowlinkNotice(
              "Split group failed: " +
                (error instanceof Error ? error.message : String(error)),
              "warn",
            );
          }
        })();
        return;
      }
      const groups = ensureProcessGroups(item);
      const idx = groups.findIndex(
        (g) => g.start <= stepIndex && stepIndex < g.start + g.count,
      );
      if (idx < 0) return;
      const g = groups[idx];
      if (stepIndex === g.start) return;
      const firstCount = stepIndex - g.start;
      const secondCount = g.count - firstCount;
      const first = { ...g, count: firstCount };
      const second = {
        id: "group-" + ++appState.processGroupSequence,
        name: g.name,
        count: secondCount,
      };
      item.processGroups.splice(idx, 1, first, second);
      item.selectedGroup = second.id;
      item.nodeUpdates = true;
      renderSummaryWorkspace();
    }
  };
  if (groupMenu)
    groupMenu.onclick = (e) => {
      e.stopPropagation();
      const groupId = groupMenu.dataset.groupId;
      if (!groupId) return;
      const btn = e.target.closest("[data-cmenu-group]");
      if (!btn || btn.disabled) return;
      const action = btn.dataset.cmenuGroup;
      hideGroupMenu();
      // 菜单项与组操作按钮同源：直接复用现有组操作函数（含确认流程）。
      if (action === "rename") void renameProcessGroup(item, groupId);
      else if (action === "up") void moveProcessGroup(item, groupId, "up");
      else if (action === "down")
        void moveProcessGroup(item, groupId, "down");
      else if (action === "merge")
        void mergeProcessGroupIntoNext(item, groupId);
      else if (action === "delete") deleteProcessGroup(item, groupId);
      else if (action === "record")
        beginGroupRecording(item, groupId, "replace");
      else if (action === "before")
        beginGroupRecording(item, groupId, "before");
      else if (action === "after")
        beginGroupRecording(item, groupId, "after");
    };
  // 视图菜单键盘操作（radio 组语义：↑↓ 移动焦点、Esc 关闭）。
  const viewSelect = canvas.querySelector(".process-view-select");
  if (viewSelect)
    viewSelect.onkeydown = (e) => {
      const menu = viewSelect.querySelector(".process-view-menu");
      const trigger = viewSelect.querySelector("[data-process-menu]");
      const choices = [...menu.querySelectorAll("button")];
      if (e.key === "Escape" && !menu.hidden) {
        e.preventDefault();
        e.stopPropagation();
        menu.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
        trigger.focus();
      } else if (["ArrowDown", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        menu.hidden = false;
        trigger.setAttribute("aria-expanded", "true");
        const index = choices.indexOf(document.activeElement);
        const next =
          (index + (e.key === "ArrowDown" ? 1 : -1) + choices.length) %
          choices.length;
        choices[next].focus();
      }
    };
  // 双击分组卡下钻一级（Flow 视图；下钻链面包屑返回）。
  canvas.ondblclick = (e) => {
    if (item.processView === "swimlane") return;
    const groupEl = e.target.closest("[data-canvas-group]");
    if (!groupEl) return;
    const groupId = groupEl.dataset.canvasGroup;
    if (!groupId) return;
    const target = ensureProcessGroups(item).byId?.get(groupId);
    if (!target || !target.flowSteps?.length) return;
    item.processDrill = [...(item.processDrill || []), groupId];
    renderSummaryWorkspace();
  };
  requestAnimationFrame(fit);
}

async function deleteProcessGroup(item, groupId) {
  if (item.processFlow) {
    const steps = item.processFlow.steps;
    const located = locateGroup(steps, groupId);
    if (!located) return;
    const { group, list, index } = located;
    const descendantStepIds = stepIdsOf(group);
    const nestedGroupCount = (function count(list) {
      let n = 0;
      for (const step of list || []) {
        if (step?.kind !== "group") continue;
        n += 1 + count(step.steps);
      }
      return n;
    })(group.steps);
    // 契约：删除后 Flow 仍须至少保留一个可执行步骤。
    if (executableFlowSteps(steps).length - descendantStepIds.size < 1) {
      await showWorkspaceNotice("A Flow must keep at least one step.");
      return;
    }
    if (
      !(await confirmWorkspaceAction(
        nestedGroupCount > 0
          ? `Delete group “${group.label}”? It contains ${descendantStepIds.size} step(s) in ${nestedGroupCount} nested group(s); all of them will be deleted together and affected branches will fall back to sequential continuation.`
          : `Delete group “${group.label}” and its ${descendantStepIds.size} step(s)? Branches pointing into it will fall back to sequential continuation.`,
      ))
    )
      return;
    const removedIds = new Set(descendantStepIds);
    removedIds.add(group.id);
    list.splice(index, 1);
    // 删空组连带：删除后外层组若变空（仅剩该子组），一并移除。
    if (located.parent && !located.parent.steps.length) {
      const parentLocated = locateGroup(steps, located.parent.id);
      if (parentLocated) {
        parentLocated.list.splice(parentLocated.index, 1);
        removedIds.add(located.parent.id);
      }
    }
    clearDanglingBranchRefs(steps, removedIds);
    item.selectedGroup = null;
    try {
      await persistProcessFlow(item);
      renderSummaryWorkspace();
    } catch (error) {
      item.processFlowError = error instanceof Error ? error.message : String(error);
      renderSummaryWorkspace();
    }
    return;
  }
  const group = ensureProcessGroups(item).find((g) => g.id === groupId);
  if (!group) return;
  if (
    !(await confirmWorkspaceAction(
      `Delete node ${group.number} and all its steps?`,
    ))
  )
    return;
  item.steps.splice(group.start, group.count);
  item.stepDetails?.splice(group.start, group.count);
  const screenshots = item.media?.screenshots || [];
  if (screenshots.length) {
    screenshots.splice(group.start, group.count);
    screenshots.forEach((s, i) => {
      s.name = `Screenshot-${String(i + 1).padStart(2, "0")}.png`;
    });
  }
  item.processGroups = buildTabGroupsForItem(item);
  item.selectedGroup = null;
  item.nodeUpdates = true;
  rebuildItemTestFlow(item);
  renderSummaryWorkspace();
}

/* 分组操作（重命名 / 上移下移 / 并入下一组）都走 flow:updateSteps 校验保存；
 * 01/02 编号是 ensureProcessGroups 的派生值，保存后重渲染即自动重算。 */
async function renameProcessGroup(item, groupId) {
  const group = findGroupDeep(item.processFlow?.steps || [], groupId);
  if (!group) return;
  const label = await showProcessGroupDialog({
    title: "Rename group",
    name: group.label,
  });
  if (!label || label === group.label) return;
  group.label = label;
  try {
    await persistProcessFlow(item);
  } catch (error) {
    item.processFlowError = error instanceof Error ? error.message : String(error);
  }
  renderSummaryWorkspace();
}

async function moveProcessGroup(item, groupId, direction) {
  // 组上移/下移：在同级兄弟间换位（嵌套组在其父列表内移动，顶层在根列表内）。
  const steps = item.processFlow?.steps || [];
  const located = locateGroup(steps, groupId);
  if (!located) return;
  const { list, index } = located;
  // 与相邻的分组兄弟换位（跳过夹在中间的裸步骤，保持旧顶层换位语义）。
  let swapWith = direction === "up" ? index - 1 : index + 1;
  while (swapWith >= 0 && swapWith < list.length && list[swapWith]?.kind !== "group")
    swapWith += direction === "up" ? -1 : 1;
  if (swapWith < 0 || swapWith >= list.length) return;
  [list[index], list[swapWith]] = [list[swapWith], list[index]];
  item.selectedGroup = groupId;
  try {
    await persistProcessFlow(item);
  } catch (error) {
    item.processFlowError = error instanceof Error ? error.message : String(error);
  }
  renderSummaryWorkspace();
}

async function mergeProcessGroupIntoNext(item, groupId) {
  const steps = item.processFlow?.steps || [];
  const groups = steps.filter((step) => step.kind === "group");
  const position = groups.findIndex((group) => group.id === groupId);
  if (position < 0 || position >= groups.length - 1) return;
  const current = groups[position];
  const next = groups[position + 1];
  // 契约已放宽：condition 可位于组内任意位置，尾置 condition 的组并入
  // 下一组同样合法（分支目标是步骤 id，不随组结构变化悬空）。
  if (
    !(await confirmWorkspaceAction(
      `Merge “${current.label}” into “${next.label}”? The merged group keeps the name “${next.label}”.`,
    ))
  )
    return;
  next.steps = [...current.steps, ...next.steps];
  steps.splice(steps.indexOf(current), 1);
  item.selectedGroup = next.id;
  try {
    await persistProcessFlow(item);
  } catch (error) {
    item.processFlowError = error instanceof Error ? error.message : String(error);
  }
  renderSummaryWorkspace();
}

// 以不压缩方式下载 ZIP，保留每个原始文件的字节内容和文件名。
async function downloadReferenceArchive(item) {
  // Download 打包仅含附件（simplify-reference-rules）：对象附件 + 持久化文件行；
  // 占位导出已移除，无附件的变量行不再导出 .txt。
  const code = appState.currentFlow?.code || appState.activeFlowKey;
  const canRead = !!(
    item?.recordingId &&
    window.flowlink?.reference?.attachmentBytes &&
    appState.currentFlow
  );
  const files = [];
  const readBytes = async (path) =>
    new Uint8Array(
      await window.flowlink.reference.attachmentBytes({
        taskCode: code,
        recordingId: item.recordingId,
        path,
      }),
    );
  for (const reference of ensureReferenceFiles(item).filter((entry) => entry.selected)) {
    if (reference.kind === "variable") {
      if (!canRead || !reference.attachment?.path) continue;
      try {
        files.push({
          name: reference.attachment.name,
          file: new Blob([await readBytes(reference.attachment.path)]),
        });
      } catch (error) {
        console.error("[reference] Unable to read attachment:", error);
      }
      continue;
    }
    if (reference.persistedId && canRead) {
      const entry = (item.referenceFlow?.referenceFiles || []).find(
        (candidate) => candidate.id === reference.persistedId,
      );
      if (!entry?.path) continue;
      try {
        files.push({ name: reference.name, file: new Blob([await readBytes(entry.path)]) });
      } catch (error) {
        console.error("[reference] Unable to read persisted file:", error);
      }
      continue;
    }
    if (reference.file) files.push({ name: reference.name, file: reference.file });
  }
  if (!files.length) return;
  const parts = [],
    central = [];
  let offset = 0,
    centralSize = 0;
  const crc32 = (data) => {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  for (const file of files) {
    const name = new TextEncoder().encode(file.name),
      data = new Uint8Array(await file.file.arrayBuffer()),
      crc = crc32(data),
      header = new Uint8Array(30 + name.length),
      h = new DataView(header.buffer);
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0x800, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true);
    h.setUint32(22, data.length, true);
    h.setUint16(26, name.length, true);
    header.set(name, 30);
    parts.push(header, data);
    const directory = new Uint8Array(46 + name.length),
      d = new DataView(directory.buffer);
    d.setUint32(0, 0x02014b50, true);
    d.setUint16(4, 20, true);
    d.setUint16(6, 20, true);
    d.setUint16(8, 0x800, true);
    d.setUint32(16, crc, true);
    d.setUint32(20, data.length, true);
    d.setUint32(24, data.length, true);
    d.setUint16(28, name.length, true);
    d.setUint32(42, offset, true);
    directory.set(name, 46);
    central.push(directory);
    centralSize += directory.length;
    offset += header.length + data.length;
  }
  const end = new Uint8Array(22),
    e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, centralSize, true);
  e.setUint32(16, offset, true);
  const url = URL.createObjectURL(
      new Blob([...parts, ...central, end], { type: "application/zip" }),
    ),
    link = document.createElement("a");
  link.href = url;
  link.download = item.name + ".zip";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

render();