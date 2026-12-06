/**
 * Process 面板编排：视图状态解析、工具栏与结果页填充、画布事件接线。
 *
 * 职责边界：resolveProcessViewState 解析 flow|swimlane × level × Expand × 下钻链
 * （UI 状态挂 item，不落盘；任一下钻 hop 失效即截断）；fillProcessToolbar 填充
 * 视图菜单 radio 态、Expand 开关、级别切换器段与下钻面包屑；fillProcessPanel
 * 组装图模型（真实 Flow 或演示合成）与回放映射，把渲染收敛为
 * createCanvas(canvas).render(buildFlowScene/buildSwimlaneScene(...))（design D8），
 * 并铺设组操作条；bindProcessMap 接线画布手势（空白拖拽平移、滚轮光标缩放、
 * 按钮/键盘缩放与 fit）与全部交互语义（视图/级别/下钻、组选中、右键菜单、
 * 组操作、拆组下钻），动作本体在 editing.js；jumpToProcessGroup 供 Reference
 * 活动徽片跳转 Process 并滚动高亮。
 * 不负责：场景组装与 X6 转换（canvas/*）、组编辑动作（editing.js）、
 * 组视图推导（model.js）、AI 面板刷新本体（ai/ai-pane.js）。
 * 主要使用方：boot.js（Process 页签注册）、ai/ai-advice.js（Reference 域跳转）、
 * workspace/layout.js（renderSummaryWorkspace 渲染后经命名空间调用 bindProcessMap）。
 * @requires core.namespace, core.dom, core.state, panels.process.canvas.canvasApi, panels.process.canvas.scene, panels.process.editing, panels.process.graph, panels.process.model, recording.groupRecording, sharedUi.notifications, sharedUi.stepEditor, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { recordingSession, currentAssistantItem, appState } = UI.require(UI.core, "state", [
    "recordingSession",
    "currentAssistantItem",
    "appState",
  ]);
  const { showManualStepEditor } = UI.require(UI.sharedUi, "stepEditor", ["showManualStepEditor"]);
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const { beginGroupRecording } = UI.require(UI.recording, "groupRecording", ["beginGroupRecording"]);
  const { groupDepthOf, numberingOf, flattenFlowSteps, buildGraph, isAvailable: dagreAvailable } = UI.require(
    UI.panels.process,
    "graph",
    ["groupDepthOf", "numberingOf", "flattenFlowSteps", "buildGraph", "isAvailable"],
  );
  const {
    ensureProcessGroups,
    persistProcessFlow,
    syncProcessFlowPresentation,
  } = UI.require(UI.panels.process, "model", [
    "ensureProcessGroups",
    "persistProcessFlow",
    "syncProcessFlowPresentation",
  ]);
  const {
    addProcessGroupAfter,
    deleteProcessGroup,
    renameProcessGroup,
    moveProcessGroup,
    mergeProcessGroupIntoNext,
  } = UI.require(UI.panels.process, "editing", [
    "addProcessGroupAfter",
    "deleteProcessGroup",
    "renameProcessGroup",
    "moveProcessGroup",
    "mergeProcessGroupIntoNext",
  ]);
  const { createCanvas, isAvailable: processCanvasAvailable } = UI.require(
    UI.panels.process.canvas,
    "canvasApi",
    ["createCanvas", "isAvailable"],
  );
  const { buildFlowScene, buildSwimlaneScene, SOURCE_COLORS: PROCESS_SOURCE_COLORS } = UI.require(
    UI.panels.process.canvas,
    "scene",
    ["buildFlowScene", "buildSwimlaneScene", "SOURCE_COLORS"],
  );

  /**
   * Process 视图状态解析（含下钻链守卫：任一 hop 失效即重置）。
   * @param {object|null} item 录制项（视图状态挂在 item 上）
   * @param {object|null} flow 已水合的 Flow
   * @returns {{view: string, expanded: boolean, level: number, maxLevel: number,
   *   segments: Array<object>, drill: string[], drillHops: Array<object>,
   *   drillTarget: object|null, numbering: Map<string, string>|null}} 视图状态
   */
  function resolveProcessViewState(item, flow) {
    const view = item?.processView === "swimlane" ? "swimlane" : "flow";
    const expanded = Boolean(item?.processExpanded);
    const steps = Array.isArray(flow?.steps) ? flow.steps : null;
    const depth = steps ? groupDepthOf(steps) : 0;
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
    const numbering = flow ? numberingOf(flow) : null;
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

  /**
   * 工具栏填充：视图菜单 radio 态、Expand 开关、级别切换器段、下钻面包屑。
   * @param {Element} canvas Process 画布容器
   * @param {object|null} item 录制项（processFlow 决定级别切换器显隐）
   * @param {object} state resolveProcessViewState 的解析结果
   * @returns {void}
   */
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

  /**
   * Process 页签填充：状态与错误条、引擎可用性检查（dagre+X6 缺失时显式报错
   * 而非白屏）、视图状态与工具栏、回放结果映射、图模型组装（下钻时重打全局
   * 扁平 id）、场景渲染收敛为 createCanvas(canvas).render(...)，并铺设组操作条。
   * @param {Element} panel Process 页签的分区容器
   * @param {object|null} item 当前聚焦的录制项
   * @returns {void}
   */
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
    // 可用性检测分别由 graph/layout.js 与 canvas/engines/x6.js 以 isAvailable 暴露（design D8）。
    const engineReady = dagreAvailable() && processCanvasAvailable();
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
      for (const entry of flattenFlowSteps(flow.steps).entries)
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
        graph = buildGraph(
          { ...flow, steps: viewState.drillTarget.steps },
          { level: 1, stepUnits: true },
        );
      } else {
        graph = buildGraph(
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

    // —— 画布渲染（design D8）：备数据/布局/边几何在 canvas/scene.js，X6 转换
    // 与 MiniMap 生命周期在 canvas/engines/x6.js；面板只组装上下文并 render 场景。 ——
    // viewByGroupId 覆盖全部层级：顶层 + 嵌套组（byId 由 ensureProcessGroups 递归构建）。
    const viewByGroupId = new Map([
      ...groups.map((group) => [group.id, group]),
      ...(groups.byId ? [...groups.byId.entries()] : []),
    ]);
    // 来源着色：多来源时按 sourceFlowId 分配色板下标（画布卡片着色与图例共用
    // 一份顺序；scene.buildFlowScene 内部按同一规则重算，两处保持一致）。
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

    const engine = engineReady ? createCanvas(canvas) : null;
    if (engine) {
      const sceneContext = {
        item,
        viewState,
        viewByGroupId,
        resultByStepId,
        hasResults,
        runFinished: hasResults && !item?.testRunning,
        drillBase,
      };
      // 场景为 null（布局失败 / 无内容）时 render 清空画布并隐藏小地图。
      const scene =
        viewState.view === "swimlane"
          ? buildSwimlaneScene(flow || demoFlow, sceneContext)
          : graph && graph.nodes.length
            ? buildFlowScene(graph, sceneContext)
            : null;
      engine.render(scene);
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
      /**
       * 设置操作按钮的禁用态与原因提示：全局编辑受阻（Flow 未加载 / 录制中 /
       * 回放中）优先，加上按钮特有的原因（已在首/末组等）。按钮缺失时静默——
       * 模板可能注释掉部分按钮（见函数体内注释）。
       * @param {HTMLButtonElement|null} button 操作按钮
       * @param {string} [extraReason=""] 按钮特有的附加禁用原因
       * @returns {void}
       */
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

  let processCanvasObserver;
  /**
   * 接线 Process 画布的全部交互语义：手势（空白拖拽平移、滚轮光标缩放、
   * 按钮/键盘缩放与 fit）、视图/级别/下钻切换、组选中、右键菜单（步骤/分组）、
   * 组操作与拆组下钻。动作本体在 editing.js / group-recording.js，
   * 本函数只做事件到动作的转接。重复调用先断开旧的 ResizeObserver。
   * @returns {void}
   */
  function bindProcessMap() {
    // Canvas 平移/缩放及分组操作仅属于当前视图；被选中的分组保存在录制项中，
    // 以便助手也能读取相同上下文。
    processCanvasObserver?.disconnect();
    const panel = byId("summaryResultPanel"),
      canvas = panel?.querySelector(".process-canvas"),
      item = currentAssistantItem();
    if (!canvas || canvas.hidden || !item) return;
    // 视图引擎：X6 变换承担 pan/zoom/fit（引擎缺失时 fillProcessPanel 已显式
    // 报错，这里直接退出，画布无交互对象）。同一画布复用既有引擎实例，
    // 只更新 onViewChange hooks（engines 内部闭包持有，无需手动解绑旧监听）。
    const engine = createCanvas(canvas, {
      onViewChange: () => {
        const label = canvas.querySelector(".canvas-zoom-label");
        if (label) label.textContent = Math.round(engine.getZoom() * 100) + "%";
        placeGroupActions();
      },
    });
    if (!engine) return;
    /**
     * 把选中组的操作条定位到组卡旁（画布坐标，超出画布时水平翻到左侧），
     * 平移缩放后也要重算（onViewChange 调用）。
     * @returns {void}
     */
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
    // transform 的同步）：onViewChange 经 createCanvas 的 hooks 接线。
    /**
     * 适配画布：内容尺寸来自布局产出（render 写入引擎内部 world），
     * 水平居中、顶部至少 24px、缩放夹在 [0.2, 1]（换算在引擎内）。
     * @returns {void}
     */
    const fit = () => {
      // 与旧实现同公式：内容尺寸来自布局产出（render 写入引擎内部 world），
      // 水平居中、顶部至少 24px、缩放夹在 [0.2, 1]。
      engine.fit();
    };
    /**
     * 缩放入口：乘法系数与缩放中心透传给引擎（加法→绝对值的换算在 engines 内）。
     * @param {number} factor 缩放系数（>1 放大）
     * @param {number} [cx=画布宽/2] 缩放中心 x（画布坐标）
     * @param {number} [cy=画布高/2] 缩放中心 y（画布坐标）
     * @returns {void}
     */
    const scale = (
      factor,
      cx = canvas.clientWidth / 2,
      cy = canvas.clientHeight / 2,
    ) => {
      // 乘法语义与中心点透传给引擎（加法→绝对值的换算在 engines 内）。
      engine.zoomBy(factor, cx, cy);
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
        UI.ai.aiPane.renderAIPanel();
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
        UI.ai.aiPane.renderAIPanel();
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
      drag = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add("panning");
    };
    canvas.onpointermove = (e) => {
      if (!drag) return;
      // 增量平移：每次 move 累加指针位移（与旧的绝对 translate 等价）。
      engine.panBy(e.clientX - drag.x, e.clientY - drag.y);
      drag.x = e.clientX;
      drag.y = e.clientY;
    };
    /**
     * 空白拖拽结束的统一出口：清 drag 状态并摘除 panning 光标类。
     * @returns {void}
     */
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
        UI.ai.aiPane.renderAIPanel();
      }
    };
    const stepMenu = canvas.querySelector("#canvasStepMenu");
    const groupMenu = canvas.querySelector("#canvasGroupMenu");
    /**
     * 关闭步骤右键菜单并清空其步骤下标标记（防陈旧点击）。
     * @returns {void}
     */
    const hideStepMenu = () => {
      stepMenu.hidden = true;
      stepMenu.dataset.stepIndex = "";
    };
    /**
     * 关闭分组右键菜单并清空其组 id 标记；菜单不存在时静默。
     * @returns {void}
     */
    const hideGroupMenu = () => {
      if (!groupMenu) return;
      groupMenu.hidden = true;
      groupMenu.dataset.groupId = "";
    };
    // 菜单 position:fixed，直接用视口坐标定位，右/下边界按视口夹取，
    // 彻底规避 world 的 translate/scale 换算与 canvas overflow:hidden 裁剪。
    /**
     * 把 position:fixed 菜单定位到指针处（视口边界内夹取）。
     * @param {HTMLElement} menu 菜单元素
     * @param {MouseEvent} e 定位事件（取 clientX/clientY）
     * @returns {void}
     */
    const placeMenu = (menu, e) => {
      menu.hidden = false;
      const width = menu.offsetWidth || 160;
      const height = menu.offsetHeight || 200;
      menu.style.left =
        Math.max(8, Math.min(window.innerWidth - width - 8, e.clientX)) + "px";
      menu.style.top =
        Math.max(8, Math.min(window.innerHeight - height - 8, e.clientY)) + "px";
    };
    /**
     * 打开步骤右键菜单：定位目标组，按"是否组首步"禁用拆组项，
     * 并记录步骤下标供菜单点击时读取。
     * @param {MouseEvent} e 右键事件
     * @param {string} stepIndex 步骤扁平下标（data 属性传入）
     * @returns {void}
     */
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
    /**
     * 打开分组右键菜单：按组序设置首/末组的禁用项（上移/下移/并入），
     * 编辑受阻原因与组操作按钮同源（editBlockedReason）。
     * @param {MouseEvent} e 右键事件
     * @param {Element} groupEl 被右键的组卡元素
     * @returns {void}
     */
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
      /**
       * 设置分组菜单项的禁用态与原因（按钮缺失时静默）。
       * @param {string} name 菜单项名（rename/up/down/merge/delete/record/before/after）
       * @param {string} reason 禁用原因；空串表示可用
       * @returns {void}
       */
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
            const flat = flattenFlowSteps(item.processFlow.steps);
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

  /**
   * Reference 活动徽片的跳转入口：选中目标组、切到 Process 页签重渲染，
   * 并在下一帧把组卡滚动到视口中央（画布卡片在 X6 foreignObject 内，
   * data-canvas-group 直接可查）。
   * @param {object} item 录制项
   * @param {string} groupId 目标组 id
   * @returns {void}
   */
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

  // 加载即执行：画布步骤/分组菜单的全局外点关闭（菜单挂在面板内，但点击可能
  // 落在任何区域；bindProcessMap 内的 canvas.onclick 只覆盖画布内的关闭）。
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

  // Process 域的模块叶子；bindProcessMap 由 workspace/layout 在渲染后经
  // 命名空间调用（layout 先于本模块加载，约定见 design D5 补充）。
  UI.panels.process.panel = {
    resolveProcessViewState,
    fillProcessToolbar,
    fillProcessPanel,
    bindProcessMap,
    jumpToProcessGroup,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
