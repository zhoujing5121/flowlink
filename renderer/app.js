"use strict";
/*
 * FlowLink 渲染器侧的界面控制器（拆分进行中的过渡文件）。
 *
 * 渲染层正按功能区迁往 window.FlowLinkUI 命名空间模块：core/、host/、shared-ui/、
 * workspace/、tasks/、recording/ 与 panels/process（4.4–4.6）已迁出；panels/* 的
 * 其余页签（Instruction、Reference、Metric、Test、Record）与 ai/ 仍留在本文件内，
 * 随后续任务逐个迁出，入口收口时由 boot.js 接替。本文件还保留尚未迁出功能区的
 * 顶层事件绑定、结果页签的注册，以及对已迁出符号的过渡期别名（见下方"过渡期桥接"）。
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
// Process 面板/模型/编辑（4.6 迁出）：面板与编辑动作的全部调用点仍在 app.js 的
// Instruction / Reference / AI 域，经别名引用；入口收口时随 app.js 整块删除。
const fillProcessPanel = UI.panels.process.panel.fillProcessPanel;
const jumpToProcessGroup = UI.panels.process.panel.jumpToProcessGroup;
const ensureProcessGroups = UI.panels.process.model.ensureProcessGroups;
const hydrateProcessFlow = UI.panels.process.model.hydrateProcessFlow;
const persistProcessFlow = UI.panels.process.model.persistProcessFlow;
const syncProcessFlowPresentation = UI.panels.process.model.syncProcessFlowPresentation;
const parentListForFlatId = UI.panels.process.model.parentListForFlatId;
const clearDanglingBranchRefs = UI.panels.process.model.clearDanglingBranchRefs;
const rebuildItemTestFlow = UI.panels.process.model.rebuildItemTestFlow;
// Instruction（4.7 迁出）：页签注册与 editing.js 的落盘前冲刷经别名引用。
const fillInstructionPanel = UI.panels.instruction.instructionPanel.fillInstructionPanel;
const flushInstructionEdits = UI.panels.instruction.instructionPersist.flushInstructionEdits;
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