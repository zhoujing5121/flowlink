/**
 * Process 画布节点视图：卡片 DOM 构建（模板克隆）与隐藏量测宿主（design D8）。
 *
 * 职责边界：把场景节点 data（纯对象）重建为卡片 DOM——组卡、容器卡、Start/End
 * 哨、菱形判定、泳道任务卡、泳道列头/阶段带标签，以及卡内步骤行；全部复用
 * index.html 的既有模板与 CSS，builder 是 data 的纯函数（主画布与小地图各自
 * 实例化，同一 builder 输出互不影响）。量测宿主把卡片挂到可视区外按真实渲染
 * 实测 offsetWidth/Height，供 scene.js 在布局前取尺寸。
 * 不负责：X6 引擎（canvas/engines/x6.js 唯一接触）、场景组装（canvas/scene.js）、
 * 任何视图状态与回放状态的判定。
 * 主要使用方：canvas/scene.js（量测）、canvas/engines/x6.js（HTML 形状注册）。
 * @requires core.namespace, core.dom, sharedUi.icons
 */

"use strict";

(function (UI) {
  const { rowTemplate, setIconHidden } = UI.require(UI.core, "dom", [
    "rowTemplate",
    "setIconHidden",
  ]);
  const { genericGroupIcon, groupFaviconUrl } = UI.require(UI.sharedUi, "icons", [
    "genericGroupIcon",
    "groupFaviconUrl",
  ]);

  /**
   * 隐藏量测宿主：卡片在布局前按真实渲染实测（offsetWidth/Height），
   * 与旧实现「先渲染进 world 再量」同源同 CSS，只是量测场移出可视区。
   * @param {HTMLElement} root builder 产出的卡片根元素
   * @returns {{ width: number, height: number }} 卡片内容区实测尺寸
   */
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

  /** 量测宿主的懒建单例：模块私有，首个量测调用时挂到 body（见上）。 */
  let canvasMeasureHost = null;

  /**
   * 组卡 DOM：纯函数按 data 重建（模板克隆），复用既有 .canvas-group 结构/CSS。
   * @param {{ groupKey: string, selected: boolean, stepCard?: boolean, heading: string,
   *   url: string, targetSystem?: string, branchText?: string, borderColor?: string,
   *   status?: string, rows: Array<object> }} data 场景节点 data（scene.js 组装）
   * @returns {HTMLDivElement} 根元素（.flow-node-body 包裹模板克隆）
   */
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

  /**
   * 卡内步骤行：按行描述重建。徽标表达步骤来源：REFINED 流程的步骤默认
   * Automation（AI 细化生成）、原始录制默认 Manual；manual_ 前缀 id 与显式
   * execution: manual 始终 Manual（execution 的回放语义不受此展示逻辑影响）。
   * 回放态叠加：状态点 + 结果 chip + AI 徽标（运行时数据，允许 JS 生成）。
   * @param {{ index: number, code: string, text: string, manual: boolean,
   *   condition: boolean, result?: { status: string, ai?: boolean }, details?: Array<object> }} row
   *   行描述（scene.js 组卡 childRows 时组装）
   * @returns {HTMLElement} 模板克隆出的步骤行
   */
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

  /**
   * 容器卡（外层组卡）DOM：头部 + 空内容区——内层组卡/步骤卡是独立 cell，
   * 布局后落在容器边界内（几何包含；本应用节点不可拖拽，无需 X6 embed）。
   * @param {{ groupKey: string, selected: boolean, heading: string, url: string,
   *   targetSystem?: string, branchText?: string, status?: string }} data 场景节点 data
   * @returns {HTMLDivElement} 根元素
   */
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

  /**
   * Start/End 哨节点 DOM（.process-sentinel 药丸样式不变）。
   * @param {{ id: string, end: boolean, label: string }} data 场景节点 data
   * @returns {HTMLDivElement} 根元素
   */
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

  /**
   * 菱形判定节点 DOM（.process-decision clip-path 菱形样式不变）。
   * @param {{ id: string, label: string, status?: string }} data 场景节点 data
   * @returns {HTMLDivElement} 根元素
   */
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

  /**
   * 泳道任务卡 DOM：heading（编号+名称+执行方式）+ Expand 明细行（模板克隆）。
   * @param {{ groupKey?: string, selected: boolean, code: string, label: string,
   *   manual: boolean, status?: string, details?: Array<{ code: string, text: string> }}}
   *   data 场景节点 data（scene.js swimlaneTaskData 组装）
   * @returns {HTMLDivElement} 根元素
   */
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

  /**
   * 泳道标签 DOM：列头（lane）与阶段带（band）两种形态。
   * @param {{ band?: boolean, title?: string, name: string, branchLabel?: string }}
   *   data 场景节点 data；band 为真渲染阶段带模板，否则渲染列头模板
   * @returns {HTMLElement} 模板克隆的标签元素
   */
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

  // canvas 适配层的模块叶子（engines/x6.js、canvas-api.js 与本文件共享同一命名空间链）。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  UI.panels.process.canvas = UI.panels.process.canvas || {};
  UI.panels.process.canvas.nodeViews = {
    measureCanvasNodeElement,
    buildFlowCardElement,
    canvasStepNodeFromRow,
    buildFlowContainerElement,
    buildFlowSentinelElement,
    buildFlowDecisionElement,
    buildLaneTaskElement,
    buildLaneLabelElement,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
