/**
 * Process 画布场景模型（design D8）：图模型/泳道模型 + 视图状态 + 回放状态
 * → 引擎无关的场景 { nodes, edges, world }。
 *
 * 职责边界：Flow 视图——备节点数据（组卡/容器卡/哨/菱形的 data 组装：编号、
 * 分支徽标、来源着色、行明细、回放聚合状态）、隐藏宿主实测卡片尺寸、跑
 * FlowGraph.layoutGraph、按 dagre 坐标与边几何（边界锚点、折线路由点、回跳
 * 外弓）产出场景边；Swimlane 视图——FlowGraph.buildSwimlane 实测卡高后按
 * 网格坐标产出列背景/列头/阶段带/任务卡/哨与顺序·分支·回跳边。边只带
 * status（base/taken/dim）与 route（polyline/bow/curve）这类引擎中性描述，
 * 颜色与连接器由 canvas/engines/x6.js 映射。
 * 不负责：视图状态解析与工具栏（panels/process/panel.js）、X6 转换、事件语义。
 * 主要使用方：panels/process/panel.js 的 fillProcessPanel。
 * @requires core.namespace, panels.process.canvas.nodeViews, panels.process.graph, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const FlowGraph = UI.require(UI.panels.process, "graph", [
    "layoutGraph",
    "buildSwimlane",
    "countExecutable",
  ]);
  const { processStepLabel, stepDetailText } = UI.require(UI.workspace, "stepFormat", [
    "processStepLabel",
    "stepDetailText",
  ]);
  const { measureCanvasNodeElement, buildFlowCardElement, buildFlowDecisionElement, buildFlowSentinelElement, buildLaneTaskElement } = UI.require(
    UI.panels.process.canvas,
    "nodeViews",
    [
      "measureCanvasNodeElement",
      "buildFlowCardElement",
      "buildFlowDecisionElement",
      "buildFlowSentinelElement",
      "buildLaneTaskElement",
    ],
  );

  /** Process 图：来源配色（多来源时按 meta.sourceFlows 顺序取色；画布图例共用）。 */
  const SOURCE_COLORS = [
    "#00884a",
    "#1e60c7",
    "#c77c1e",
    "#7a4fc9",
    "#0f8a8a",
  ];

  /**
   * 图节点 → 渲染视图：真实组走 ensureProcessGroups 视图（切分卡经 groupId 指回原组）；
   * 未分组伪组与下钻步骤卡现做（步骤卡的 heading 由调用方按编号映射补码）。
   * @param {{ type: string, groupId?: string, id: string, firstIndex: number,
   *   lastIndex: number, label?: string }} node 图模型节点（FlowGraph.buildGraph 产出）
   * @param {Array<{ step: object }>} entries 展平条目（graph.entries）
   * @param {Map<string, object>} viewByGroupId 组视图映射（顶层 + 嵌套组）
   * @returns {object|null} 组视图（缺视图时为 null，调用方跳过该节点）
   */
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

  /**
   * 组卡聚合状态：有失败=红 / 全跳过=灰 / 有通过或运行中=绿，其余不描边。
   * @param {{ firstIndex: number, lastIndex: number }} node 图模型节点或泳道任务
   * @param {Array<{ flattenedStepId: string }>} entries 展平条目
   * @param {Map<string, { status: string }>} resultByStepId 步骤 id → 回放结果
   * @returns {string} "fail" | "pass" | "skip" | ""（无结果不描边）
   */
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

  /**
   * 边目标是否"被进入"（有任一步骤 pass/fail/running）；哨节点由调用方特判。
   * @param {{ firstIndex: number, lastIndex: number }} node 图模型节点或泳道任务
   * @param {Array<{ flattenedStepId: string }>} entries 展平条目
   * @param {Map<string, { status: string }>} resultByStepId 步骤 id → 回放结果
   * @returns {boolean} 至少一个已执行步骤时为 true
   */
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

  /**
   * 泳道任务卡渲染数据（测量与正式填充共用）。
   * @param {{ type: string, step?: object, groupKey?: string, code: string,
   *   label: string, firstIndex: number, children?: Array<object> }} task
   *   泳道任务（FlowGraph.buildSwimlane 产出）
   * @param {object|null} item 录制项（summary、selectedGroup、明细来源）
   * @param {Array<{ flattenedStepId: string }>} laneEntries 泳道展平条目
   * @param {Map<string, { status: string }>} resultByStepId 步骤 id → 回放结果
   * @param {boolean} expanded Expand 开关（展开时带明细行）
   * @returns {{ groupKey: string, selected: boolean, code: string, label: string,
   *   manual: boolean, status: string, details: Array<object>|null }} 卡片 data
   */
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

  /**
   * Flow 视图边几何（dagre 坐标已写回节点后调用），几何与旧实现逐项对等：
   * - 前向边：起/终点锚定到节点边界（矩形取中心连线交点、判定取菱形顶点），
   *   中间吃 dagre 路由点画折线；标签放在首段中点；
   * - 回跳/同层：从源右缘绕到目标右缘的外弓（route "bow"，bow 由横向距离算）；
   * - 无 dagre 路由点的前向边：近似垂直贝塞尔（route "curve"）；
   * - 回放态：目标被进入 → taken；运行结束仍未走 → dim（哨节点特判）。
   * @param {{ nodes: Array<object>, edges: Array<object>, entries: Array<object>,
   *   nodeById: Map<string, object> }} graph 图模型（已布局）
   * @param {{ resultByStepId: Map<string, object>, hasResults: boolean,
   *   runFinished: boolean }} overlay 回放态
   * @returns {Array<object>} 场景边（route/sourcePoint/targetPoint/vertices/status/label）
   */
  function buildFlowEdges(graph, overlay) {
    /**
     * 矩形节点朝 toward 方向的边界锚点：中心连线与矩形边的交点。
     * @param {{cx: number, cy: number, width: number, height: number}} node 矩形节点
     * @param {{x: number, y: number}} toward 对端方向点
     * @returns {{x: number, y: number}} 边界锚点坐标
     */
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
    /**
     * 菱形判断节点朝 toward 方向的顶点：更垂直走上下顶点，更横向走左右顶点。
     * @param {{cx: number, cy: number, width: number, height: number}} node 菱形节点
     * @param {{x: number, y: number}} toward 对端方向点
     * @returns {{x: number, y: number}} 顶点坐标
     */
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
    /**
     * 前向边判定：有 dagre 路由点、非回跳、且目标确实在源下方
     * （否则按回跳/同层的外弓处理）。
     * @param {{points?: Array<object>, kind: string}} edge 图模型边
     * @param {{cy: number}} from 源节点
     * @param {{cy: number}} to 目标节点
     * @returns {boolean} 前向边为 true
     */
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
      /**
       * 分支的横向偏移量（目标与判断节点中心的 x 距离），用于出向分配。
       * @param {object} edge 判断节点的出边
       * @returns {number} 横向偏移
       */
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

    const edges = [];
    let edgeSeq = 0;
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

      let route = "polyline";
      let bow;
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
        bow = 72 + Math.abs(x1 - x2) * 0.25;
        source = { x: x1, y: y1 };
        target = { x: x2, y: y2 };
        route = "bow";
      } else {
        source = { x: from.cx, y: from.cy + from.height / 2 };
        target = { x: to.cx, y: to.cy - to.height / 2 };
        route = "curve";
      }

      edges.push({
        id: "edge-" + edgeSeq++,
        z: 0,
        route,
        bow,
        sourcePoint: source,
        targetPoint: target,
        vertices,
        status: styleKey,
        label: edge.label
          ? edge.label + (overlay.hasResults ? suffix : "")
          : null,
        branch: edge.branch || null,
        labelDistance,
      });
    }
    return edges;
  }

  /**
   * Flow 视图场景：备节点数据（组卡/容器卡/哨/菱形）→ 隐藏宿主实测尺寸 →
   * dagre 布局 → 节点/边场景。布局失败（dagre 缺失）返回 null，由调用方清空画布。
   * @param {{ nodes: Array<object>, edges: Array<object>, entries: Array<object>,
   *   nodeById: Map<string, object>, worldWidth?: number, worldHeight?: number }} graph
   *   图模型（FlowGraph.buildGraph 产出；下钻视图的扁平 id 已重打为全局）
   * @param {{ item: object, viewState: object, viewByGroupId: Map<string, object>,
   *   resultByStepId: Map<string, object>, hasResults: boolean, runFinished: boolean,
   *   drillBase: number }} ctx 面板上下文（视图状态、回放态、下钻基准）
   * @returns {{ nodes: Array<object>, edges: Array<object>, world: object }|null}
   *   场景模型；布局失败为 null
   */
  function buildFlowScene(graph, ctx) {
    const { item, viewState, viewByGroupId, resultByStepId, hasResults, runFinished, drillBase } = ctx;

    // —— 备节点数据（组卡/容器卡/哨/菱形的 data；卡片 DOM 由 node-views 重建）——
    // viewByGroupId 覆盖全部层级：顶层 + 嵌套组（byId 由 ensureProcessGroups 递归构建）。
    // 来源着色：多来源时按 sourceFlowId 分配色板下标
    const sourceOrder = [];
    if (item?.processFlow?.meta?.sourceFlows?.length) {
      for (const node of graph.nodes) {
        if (
          (node.type === "group" || node.type === "ungrouped") &&
          node.sourceFlowId &&
          !sourceOrder.includes(node.sourceFlowId)
        )
          sourceOrder.push(node.sourceFlowId);
      }
    }

    const prepared = new Map(); // node.id → { kind, data, size? }
    for (const node of graph.nodes) {
      if (node.type === "start" || node.type === "end") {
        prepared.set(node.id, {
          kind: "sentinel",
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
          kind: "container",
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
          kind: "decision",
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
            child.kind === "group" ? FlowGraph.countExecutable(child.steps) : 1;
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
        kind: "card",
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
              ? SOURCE_COLORS[colorIndex % SOURCE_COLORS.length]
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

    // —— 布局（隐藏宿主实测卡片尺寸）——
    const laid = FlowGraph.layoutGraph(graph, (node) => {
      const entry = prepared.get(node.id);
      if (!entry) return undefined;
      if (!entry.size) {
        const builder =
          entry.kind === "card"
            ? buildFlowCardElement
            : entry.kind === "decision"
              ? buildFlowDecisionElement
              : buildFlowSentinelElement;
        entry.size = measureCanvasNodeElement(builder(entry.data));
      }
      return entry.size;
    });
    if (!laid) return null;

    const nodes = [];
    for (const node of graph.nodes) {
      const entry = prepared.get(node.id);
      // 尺寸取布局后的 node.width/height（layoutGraph 对全部节点写尺寸：
      // 组卡/菱形来自实测，哨节点来自 SENTINEL_SIZE——measure 回调只覆盖
      // 组卡/菱形，哨节点 entry 没有 size）。
      if (!entry || node.left === undefined || node.width === undefined)
        continue;
      nodes.push({
        id: node.id,
        kind: entry.kind,
        // 容器垫底（0）：边与其同层但后插入画在其上，卡/哨/菱形在最上层。
        z: node.container ? 0 : 1,
        x: node.left,
        y: node.top,
        width: node.width,
        height: node.height,
        data: entry.data,
      });
    }
    const edges = buildFlowEdges(graph, {
      resultByStepId,
      hasResults,
      runFinished,
    });
    return {
      nodes,
      edges,
      world: {
        width: Math.max(1, graph.worldWidth),
        height: Math.max(1, graph.worldHeight),
      },
    };
  }

  /**
   * Swimlane 视图场景：buildSwimlane 实测卡高（隐藏宿主）后，按网格坐标产出
   * 列背景/列头/阶段带/任务卡/Start/End 哨与顺序·分支·回跳边。无任务时返回
   * null（调用方清空画布）。
   * @param {{ steps: Array<object> }|null} flowSource Flow 或演示合成 Flow
   * @param {{ item: object, viewState: object, resultByStepId: Map<string, object>,
   *   hasResults: boolean, runFinished: boolean }} ctx 面板上下文
   * @returns {{ nodes: Array<object>, edges: Array<object>, world: object }|null}
   *   场景模型；无泳道内容为 null
   */
  function buildSwimlaneScene(flowSource, ctx) {
    const { item, viewState, resultByStepId, hasResults, runFinished } = ctx;
    const lane =
      flowSource && flowSource.steps?.length
        ? FlowGraph.buildSwimlane(flowSource, (task) =>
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
    if (!lane || !lane.tasks.length) return null;

    const overlay = { resultByStepId, hasResults, runFinished };
    const nodes = [];
    /**
     * 列左缘的 x 坐标（网格自算，不走 dagre）。
     * @param {number} index 列下标
     * @returns {number} 列左缘 x
     */
    const colX = (index) => lane.laneLeft + index * lane.columnWidth;

    // 背景列条 + 列头/阶段带标签 + 任务卡（z：背景 0、标签/任务卡 2，边 1）
    lane.columns.forEach((column, index) => {
      nodes.push({
        id: "lane-col-" + index,
        kind: "laneColumn",
        z: 0,
        x: colX(index),
        y: lane.headerHeight,
        width: lane.columnWidth,
        height: Math.max(0, lane.worldHeight - lane.headerHeight),
        data: {
          fill: index % 2 ? "#ffffff" : "#f8fbfa",
          stroke: "#e0e7e4",
        },
      });
      nodes.push({
        id: "lane-head-" + index,
        kind: "laneLabel",
        z: 2,
        x: colX(index),
        y: 0,
        width: lane.columnWidth,
        height: lane.headerHeight,
        data: { name: column.name },
      });
    });
    for (const band of lane.bands) {
      nodes.push({
        id: "lane-band-" + band.key,
        kind: "laneLabel",
        z: 2,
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
      nodes.push({
        id: "lane-task-" + task.id,
        kind: "laneTask",
        z: 2,
        x: task.x,
        y: task.y,
        width: task.width,
        height: task.height,
        data: swimlaneTaskData(
          task,
          item,
          lane.entries,
          overlay.resultByStepId,
          viewState.expanded,
        ),
      });
    }

    // —— 边：执行顺序（首序任务对）、条件分支（带标签）、回跳外弓、
    // Start/End 引线。回放态：目标被进入 → taken，否则 dim。 ——
    const edges = [];
    let edgeSeq = 0;
    const taskById = new Map(lane.tasks.map((task) => [task.id, task]));
    /**
     * 泳道边的回放状态：无回放结果为 base；目标被进入为 taken，否则 dim
     * （泳道没有哨节点，不需要 runFinished 特判）。
     * @param {object} toTask 目标任务
     * @returns {string} "base" | "taken" | "dim"
     */
    const statusOf = (toTask) => {
      if (!overlay.hasResults) return "base";
      const entered = graphNodeEntered(toTask, lane.entries, overlay.resultByStepId);
      return entered ? "taken" : "dim";
    };
    /**
     * 组装并压入一条泳道场景边（z=1，polyline/bow 两种路由）。
     * @param {{x: number, y: number}} source 起点坐标
     * @param {{x: number, y: number}} target 终点坐标
     * @param {string|null} label 边标签（是/否）
     * @param {string|null} branch 分支名（true/false）
     * @param {string} status base/taken/dim
     * @param {Array<{x: number, y: number}>|null} vertices 折线中间点
     * @param {string} [route] 路由类型，缺省 polyline
     * @param {number} [bow] 弓高（route 为 bow 时必填）
     * @returns {void}
     */
    const pushLaneEdge = (source, target, label, branch, status, vertices, route, bow) => {
      edges.push({
        id: "lane-edge-" + edgeSeq++,
        z: 1,
        route: route || "polyline",
        bow,
        sourcePoint: source,
        targetPoint: target,
        vertices: vertices || [],
        status,
        label: label || null,
        branch: branch || null,
      });
    };
    /**
     * 泳道顺序/分支边的几何：目标在下方走底缘→顶缘的折线（中点水平段），
     * 同层或回跳走右缘到右缘的外弓（与 Flow 视图回跳边同形态）。
     * @param {object} from 源任务
     * @param {object} to 目标任务
     * @param {string|null} label 边标签（是/否）
     * @param {string|null} branch 分支名（true/false）
     * @returns {void}
     */
    const laneEdge = (from, to, label, branch) => {
      const status = statusOf(to);
      /**
       * 任务卡底缘中点（顺序边起点）。
       * @param {object} task 任务卡
       * @returns {{x: number, y: number}} 坐标
       */
      const bottomOf = (task) => ({ x: task.x + task.width / 2, y: task.y + task.height });
      /**
       * 任务卡顶缘中点（顺序边终点）。
       * @param {object} task 任务卡
       * @returns {{x: number, y: number}} 坐标
       */
      const topOf = (task) => ({ x: task.x + task.width / 2, y: task.y });
      const source = bottomOf(from);
      const target = topOf(to);
      if (target.y > source.y) {
        const mid = source.y + Math.max(20, (target.y - source.y) / 2);
        pushLaneEdge(source, target, label, branch, status, [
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
          status,
          null,
          "bow",
          bow,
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
      const startStatus = overlay.hasResults
        ? graphNodeEntered(first, lane.entries, overlay.resultByStepId)
          ? "taken"
          : "dim"
        : "base";
      pushLaneEdge(
        { x: lane.start.x, y: lane.start.y + 17 },
        { x: first.x + first.width / 2, y: first.y },
        null,
        null,
        startStatus,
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
        endEntered ? "taken" : "base",
        [{ x: lane.end.x, y: last.y + last.height + 24 }],
      );
    }
    nodes.push({
      id: "__swim_start",
      kind: "sentinel",
      z: 2,
      x: lane.start.x - 44,
      y: lane.start.y - 17,
      width: 88,
      height: 34,
      data: { id: "__swim_start", end: false, label: "START" },
    });
    nodes.push({
      id: "__swim_end",
      kind: "sentinel",
      z: 2,
      x: lane.end.x - 44,
      y: lane.end.y - 17,
      width: 88,
      height: 34,
      data: { id: "__swim_end", end: true, label: "END" },
    });

    return {
      nodes,
      edges,
      world: {
        width: Math.max(1, lane.worldWidth),
        height: Math.max(1, lane.worldHeight),
      },
    };
  }

  // canvas 适配层的模块叶子；SOURCE_COLORS 供面板的来源图例共用。
  UI.panels.process.canvas.scene = { SOURCE_COLORS, buildFlowScene, buildSwimlaneScene };
})(window.FlowLinkUI = window.FlowLinkUI || {});
