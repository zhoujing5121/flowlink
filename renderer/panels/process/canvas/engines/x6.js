/**
 * Process 画布引擎——X6 实现（design D8；renderer/ 下唯一直接接触
 * window.__flowlinkX6 与 X6 实例的文件）。
 *
 * 职责边界：X6 形状注册（HTML 节点的 html 来自 canvas/node-views.js 的
 * 纯 builder）、回跳/曲线连接器注册、Graph 与 MiniMap 生命周期（每画布一个
 * 引擎实例，挂在 WeakMap 上；重渲染只重建 cells 不重建引擎）、边样式
 * （实线三态：base/taken/dim）与是/否标签着色、场景模型 → X6 cells 的转换、
 * 视图变换（fit/缩放/平移）与 onViewChange 事件桥接。
 * 不负责：场景模型组装（canvas/scene.js）、任何业务状态与事件语义（分组选择、
 * 菜单、编辑动作都在面板层，经 DOM 委托处理，不经引擎事件）。
 * 主要使用方：canvas/canvas-api.js（引擎选择与可用性检测的唯一入口）。
 * vendor 缺失时 isAvailable() 为 false，createEngine 返回 null，面板显示
 * 明确错误（不提供串行回退视图）。
 * @requires core.namespace, panels.process.canvas.nodeViews
 */

"use strict";

(function (UI) {
  const { buildFlowCardElement, buildFlowContainerElement, buildFlowSentinelElement, buildFlowDecisionElement, buildLaneTaskElement, buildLaneLabelElement } = UI.require(
    UI.panels.process.canvas,
    "nodeViews",
    [
      "buildFlowCardElement",
      "buildFlowContainerElement",
      "buildFlowSentinelElement",
      "buildFlowDecisionElement",
      "buildLaneTaskElement",
      "buildLaneLabelElement",
    ],
  );

  /**
   * 边样式（实线；走过加粗高亮、未走淡化 —— 与旧 .process-edge* CSS 同色值）。
   * 场景边只带 status（base/taken/dim），颜色由本表映射。
   */
  const EDGE_STYLE = {
    base: { stroke: "#7d8a92", width: 1.6, marker: "#7d8a92" },
    taken: { stroke: "#00884a", width: 2.4, marker: "#00884a" },
    dim: { stroke: "#c3cbd1", width: 1.2, marker: "#c3cbd1" },
  };

  /** 场景节点 kind → X6 形状名（design D8 的映射表）。 */
  const SHAPE_BY_KIND = {
    card: "flow-card",
    container: "flow-card-container",
    sentinel: "flow-sentinel",
    decision: "flow-decision",
    laneTask: "flow-lane-task",
    laneLabel: "flow-lane-label",
  };

  /**
   * X6 可用性检测：vendor 是否加载且具备 Graph 与 HTML 形状。
   * 面板经 canvas-api 的 isAvailable 间接调用，不在面板层触碰 __flowlinkX6。
   * @returns {boolean} X6 可用时为 true
   */
  function isAvailable() {
    const X6 = window.__flowlinkX6;
    return Boolean(X6 && X6.Graph && X6.Shape && X6.Shape.HTML);
  }

  /** 形状与连接器是否已注册（注册有全局副作用，只在首个引擎创建前做一次）。 */
  let x6Ready = false;

  /**
   * 注册 X6 HTML 形状与自定义连接器（幂等）：六个形状的 html 全部来自
   * node-views 的纯 builder；flow-bow 是回跳/同层边的外弓贝塞尔（与旧 SVG
   * 实现同公式，控制点向右偏 bow），flow-curve 是无 dagre 路由点的前向边
   * 近似垂直贝塞尔。X6 不完整时返回 false（面板显示明确错误）。
   * @returns {boolean} 注册成功（或此前已注册）时为 true
   */
  function ensureX6() {
    if (x6Ready) return true;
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
    x6Ready = true;
    return true;
  }

  /** 每画布根元素一个引擎实例：画布 DOM 来自 recordingLayoutTemplate 克隆，
   * 实例挂在 WeakMap 上，重渲染只重建 cells 不重建引擎。 */
  const engineByRoot = new WeakMap();

  /**
   * 场景节点 → X6 cell 元数据。laneColumn 是泳道列背景（X6 rect，填充/描边
   * 由场景 data 提供），其余 kind 按映射表转形状；z 随场景（容器垫底 0，
   * 边与其同层但后插入画在其上，卡/哨/菱形在最上层；泳道：背景 0、边 1、
   * 标签/任务卡 2）。
   * @param {{ id: string, kind: string, z: number, x: number, y: number,
   *   width?: number, height?: number, data: object }} node 场景节点
   * @returns {object} X6 fromJSON 用的 cell 元数据
   */
  function nodeCell(node) {
    if (node.kind === "laneColumn") {
      return {
        shape: "rect",
        zIndex: node.z,
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        attrs: {
          body: {
            fill: node.data.fill,
            stroke: node.data.stroke,
            strokeWidth: 1,
          },
        },
      };
    }
    return {
      shape: SHAPE_BY_KIND[node.kind],
      id: node.id,
      zIndex: node.z,
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
      data: node.data,
    };
  }

  /**
   * 场景边 → X6 edge cell 元数据：route 决定连接器（polyline=normal 折线、
   * bow=flow-bow 外弓、curve=flow-curve），status 经 EDGE_STYLE 映射颜色，
   * 标签附是/否着色与「已走/未走」后缀（后缀已在场景层拼进 label 文本）。
   * @param {{ id: string, z: number, route: string, bow?: number,
   *   sourcePoint: { x: number, y: number }, targetPoint: { x: number, y: number },
   *   vertices: Array<{ x: number, y: number }>, status: string,
   *   label?: string, branch?: string, labelDistance?: number }} edge 场景边
   * @returns {object} X6 fromJSON 用的 edge cell 元数据
   */
  function edgeCell(edge) {
    const style = EDGE_STYLE[edge.status] || EDGE_STYLE.base;
    const connector =
      edge.route === "bow"
        ? { name: "flow-bow", args: { bow: edge.bow } }
        : edge.route === "curve"
          ? { name: "flow-curve" }
          : { name: "normal" };
    const cell = {
      shape: "edge",
      zIndex: edge.z,
      source: edge.sourcePoint,
      target: edge.targetPoint,
      vertices: edge.vertices || [],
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
      const dim = edge.status === "dim";
      cell.labels = [
        {
          ...(edge.labelDistance !== undefined
            ? { position: { distance: edge.labelDistance } }
            : {}),
          attrs: {
            label: {
              text: edge.label,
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
    return cell;
  }

  /**
   * 取或建画布引擎：同一 root 复用既有 Graph（只更新 hooks），首次调用时
   * 注册 X6 并创建 Graph。vendor 缺失返回 null。
   * @param {HTMLElement} root 画布宿主（.process-canvas 容器）
   * @param {{ onViewChange?: Function }} [hooks] 视图变化回调（缩放/平移后触发）
   * @returns {object|null} 引擎实例（render/fit/zoomBy/panBy/getZoom）；X6 缺失为 null
   */
  function createEngine(root, hooks) {
    if (!ensureX6()) return null;
    const X6 = window.__flowlinkX6;
    let engine = engineByRoot.get(root);
    if (!engine) {
      const graph = new X6.Graph({
        container: root.querySelector(".process-canvas-x6"),
        autoResize: true,
        interacting: false,
        scaling: { min: 0.2, max: 2 },
      });
      engine = { graph, minimap: null, world: null, hooks: null };
      engineByRoot.set(root, engine);
      // 事件桥接：闭包读 engine.hooks，重复 bind 时只换 hooks 不换监听。
      graph.on("scale", () => engine.hooks?.onViewChange?.());
      graph.on("translate", () => engine.hooks?.onViewChange?.());
    }
    engine.hooks = hooks || null;
    attachEngineApi(engine, root);
    return engine;
  }

  /**
   * 把画布实例接口（design D8）挂到引擎记录上。拆出成函数是为了
   * createEngine 在复用与新建两条路径上共享同一段 API 装配。
   * @param {{ graph: object, minimap: object|null, world: object|null,
   *   hooks: object|null }} engine 引擎记录（WeakMap 值）
   * @param {HTMLElement} root 画布宿主
   * @returns {void}
   */
  function attachEngineApi(engine, root) {
    /**
     * MiniMap 挂载：对零尺寸宿主初始化会在 zoomToFit 里产出 NaN 矩阵（实测
     * Electron 45），因此只在画布宿主已有尺寸时创建；首次有尺寸的填充时补建。
     * @returns {object|null} MiniMap 实例（宿主无尺寸时为 null）
     */
    const attachMinimap = () => {
      if (engine.minimap) return engine.minimap;
      const host = root.querySelector(".process-canvas-x6");
      if (!host || !host.clientWidth || !host.clientHeight) return null;
      const X6 = window.__flowlinkX6;
      engine.minimap = new X6.MiniMap({
        container: root.querySelector(".process-minimap"),
        width: 176,
        height: 110,
        padding: 8,
      });
      engine.graph.use(engine.minimap);
      return engine.minimap;
    };

    /**
     * 渲染场景：场景为 null 或空 → 清空 cells、隐藏小地图；否则转换全部
     * 节点/边为 X6 cells 后整体替换（fromJSON），并记录世界尺寸供 fit 用。
     * @param {{ nodes: Array<object>, edges: Array<object>, world: object|null }|null}
     *   scene 场景模型（scene.js 产出）
     * @returns {void}
     */
    engine.render = (scene) => {
      const minimapHost = root.querySelector(".process-minimap");
      if (!scene || !scene.nodes.length) {
        engine.graph.fromJSON({ cells: [] });
        engine.world = null;
        if (minimapHost) minimapHost.hidden = true;
        return;
      }
      const cells = [];
      for (const node of scene.nodes) cells.push(nodeCell(node));
      for (const edge of scene.edges) cells.push(edgeCell(edge));
      if (minimapHost) minimapHost.hidden = false;
      attachMinimap();
      engine.graph.fromJSON({ cells });
      engine.world = scene.world;
    };

    /**
     * 视图适配：与旧实现同公式——内容尺寸来自布局产出（render 写入 world），
     * 水平居中、顶部至少 24px、缩放夹在 [0.2, 1]。world 为空（无内容）时不动。
     * @returns {void}
     */
    engine.fit = () => {
      const world = engine.world;
      if (!world || !world.width || !world.height) return;
      let zoom = Math.min(
        1,
        (root.clientHeight - 64) / world.height,
        (root.clientWidth - 80) / world.width,
      );
      zoom = Math.max(0.2, zoom);
      engine.graph.zoomTo(zoom, { absolute: true });
      engine.graph.translate(
        (root.clientWidth - world.width * zoom) / 2,
        Math.max(24, (root.clientHeight - world.height * zoom) / 2),
      );
    };

    /**
     * 以倍率缩放（乘法语义）：X6 的 zoom(factor) 不带 absolute 时是「加法」
     * （scale += factor），必须显式换算成绝对目标值再传入，否则放大/缩小
     * 都会变大。cx/cy 是缩放中心（视口坐标），缺省画布中心。
     * @param {number} factor 缩放倍率（>1 放大）
     * @param {number} [cx] 缩放中心 x（视口坐标）
     * @param {number} [cy] 缩放中心 y（视口坐标）
     * @returns {void}
     */
    engine.zoomBy = (factor, cx, cy) => {
      const target = Math.min(
        2,
        Math.max(0.2, engine.graph.zoom() * factor),
      );
      engine.graph.zoom(target, {
        absolute: true,
        center: {
          x: cx === undefined ? root.clientWidth / 2 : cx,
          y: cy === undefined ? root.clientHeight / 2 : cy,
        },
      });
    };

    /**
     * 平移增量（空白拖拽手势用）：按 dx/dy 偏移当前 translate。
     * @param {number} dx 视口 x 偏移量
     * @param {number} dy 视口 y 偏移量
     * @returns {void}
     */
    engine.panBy = (dx, dy) => {
      const t = engine.graph.translate();
      engine.graph.translate(t.tx + dx, t.ty + dy);
    };

    /**
     * 当前缩放倍率（缩放百分比标签用）。
     * @returns {number} X6 的当前 scale
     */
    engine.getZoom = () => engine.graph.zoom();
  }

  // canvas 适配层的模块叶子；createCanvas 同时按 design D8 暴露到
  // UI.panels.process.createCanvas（由 canvas-api.js 完成）。
  UI.panels.process.canvas.engines = UI.panels.process.canvas.engines || {};
  UI.panels.process.canvas.engines.x6 = { isAvailable, createEngine };
})(window.FlowLinkUI = window.FlowLinkUI || {});
