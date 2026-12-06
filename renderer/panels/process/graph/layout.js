/**
 * Process 流程图数据层——dagre 宏观布局。
 *
 * 职责边界：layoutGraph 给 buildGraph 的图模型算坐标：每个连通分量各跑一次 dagre
 * （无跨段 condition 边的独立段 = 独立分量，横向排开），从左到右拼接；布局结果
 * 写到 node.cx/cy（中心）、left/top（左上）、width/height，graph.worldWidth/
 * worldHeight 为画布内容尺寸；容器卡（嵌套分组）不进 dagre，按其直接子节点
 * 包围盒 + 头部 + 内边距自最深容器向上逐层包裹。dagre 经 dist/renderer-vendor.js
 * 以 window.__flowlinkDagre 进入——本文件与画布 engines（design D8）是 renderer/
 * 下唯一直接读该全局的位置；缺失时返回 false，由调用方显示明确错误
 * （不提供串行回退视图）。
 * 不负责：图模型推导（graph-model.js）、泳道网格坐标（swimlane-model.js 自算，
 * 不经本文件）；不碰 DOM。
 * 主要使用方：canvas/scene.js（Flow 视图布局）。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  const SENTINEL_SIZE = { width: 88, height: 34 };
  const COMPONENT_GAP_X = 120;
  // 容器卡（外层组卡）几何：头部高度 + 内边距，与 CSS .canvas-group-container 对齐。
  const CONTAINER_HEADER = 52;
  const CONTAINER_PAD = { x: 14, y: 14 };

  /**
   * 划分连通分量（并查集）：只看非容器节点。输出按分量内最小 firstIndex
   * 稳定排序，保证无坐标依赖时布局输出确定。
   * @param {{nodes: object[], edges: object[]}} graph 非容器子图
   * @returns {Array<Array<object>>} 分量数组（每个分量是节点数组）
   */
  function computeComponents(graph) {
    const layoutNodes = graph.nodes.filter((node) => !node.container);
    const parent = new Map();
    /**
     * 并查集 find：带路径压缩（沿途节点直接挂根），分量划分的次数多，
     * 压缩让后续 find 均摊近常数。
     * @param {string} id 节点 id
     * @returns {string} 所在分量的根 id
     */
    const find = (id) => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = id;
      while (parent.get(cur) !== cur) {
        const next = parent.get(cur);
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    for (const node of layoutNodes) parent.set(node.id, node.id);
    for (const edge of graph.edges) {
      if (!parent.has(edge.from) || !parent.has(edge.to)) continue;
      const a = find(edge.from);
      const b = find(edge.to);
      if (a !== b) parent.set(a, b);
    }
    const buckets = new Map();
    for (const node of graph.nodes) {
      const root = find(node.id);
      if (!buckets.has(root)) buckets.set(root, []);
      buckets.get(root).push(node);
    }
    // 稳定排序：按分量内最小 firstIndex（无坐标依赖，输出确定）
    return [...buckets.values()].sort((a, b) => {
      const fa = Math.min(...a.map((n) => n.firstIndex ?? Infinity));
      const fb = Math.min(...b.map((n) => n.firstIndex ?? Infinity));
      return fa - fb;
    });
  }

  /**
   * dagre 布局：每个连通分量各跑一次（无跨段 condition 边的独立段 =
   * 独立分量，dagre 自动横向排开），从左到右拼接。
   * measure(node) → { width, height }（组卡由调用方先渲染再量尺寸）。
   * 布局结果写到 node.cx/cy（中心）、left/top（左上）、width/height；
   * graph.worldWidth/worldHeight 为画布内容尺寸。
   * window.__flowlinkDagre 缺失时返回 false。
   * @param {{nodes: object[], edges: object[], worldWidth?: number, worldHeight?: number}} graph buildGraph 的图模型（原地写入坐标）
   * @param {((node: object) => {width: number, height: number})|undefined} [measure] 卡尺寸实测回调（组卡由调用方先渲染再量）
   * @returns {boolean} 布局成功为 true；dagre 缺失为 false
   */
  function layoutGraph(graph, measure) {
    const dagre = window.__flowlinkDagre;
    if (!dagre || typeof dagre.layout !== "function" || !dagre.graphlib) {
      return false;
    }
    for (const node of graph.nodes) {
      if (node.container) continue;
      if (node.type === "group" || node.type === "ungrouped") {
        const size = measure ? measure(node) : undefined;
        node.width = size?.width || 448;
        node.height = size?.height || 120;
      } else if (node.type === "decision") {
        // 菱形判断节点：优先量 DOM 实测尺寸，缺省给足标签空间
        const size = measure ? measure(node) : undefined;
        node.width = size?.width || 168;
        node.height = size?.height || 72;
      } else {
        node.width = SENTINEL_SIZE.width;
        node.height = SENTINEL_SIZE.height;
      }
    }

    // 容器不参与 dagre：无边且尺寸由子节点包围盒决定；以 undefined 尺寸进
    // dagre 会让全部节点的 x 坐标变 NaN（真机实测 Task 视图全卡叠同一点）。
    const components = computeComponents({
      nodes: graph.nodes.filter((node) => !node.container),
      edges: graph.edges,
    });
    const componentById = new Map();
    for (const component of components)
      for (const node of component) componentById.set(node.id, component);

    let offsetX = 0;
    let worldHeight = 0;
    for (const component of components) {
      const g = new dagre.graphlib.Graph({ multigraph: true });
      g.setGraph({
        rankdir: "TB",
        nodesep: 56,
        ranksep: 72,
        edgesep: 24,
        marginx: 28,
        marginy: 28,
      });
      g.setDefaultEdgeLabel(() => ({}));
      for (const node of component) g.setNode(node.id, { width: node.width, height: node.height });
      let edgeSeq = 0;
      for (const edge of graph.edges) {
        if (componentById.get(edge.from) !== component) continue;
        // multigraph 下用唯一边名（平行边互不覆盖），布局后按名取路由点
        edge.dagreName = "e" + edgeSeq++;
        g.setEdge(edge.from, edge.to, { labelpos: "r" }, edge.dagreName);
      }
      dagre.layout(g);
      for (const edge of graph.edges) {
        if (componentById.get(edge.from) !== component) continue;
        const placed = g.edge(edge.from, edge.to, edge.dagreName);
        // dagre 计算的边路由点（含转弯）交给渲染层画折线；
        // 与节点同分量坐标系，补 offsetX 平移到画布坐标。
        if (Array.isArray(placed?.points) && placed.points.length)
          edge.points = placed.points.map((point) => ({
            x: offsetX + point.x,
            y: point.y,
          }));
      }

      let minX = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const node of component) {
        const pos = g.node(node.id);
        node.cx = offsetX + pos.x;
        node.cy = pos.y;
        node.left = node.cx - node.width / 2;
        node.top = node.cy - node.height / 2;
        minX = Math.min(minX, node.left);
        maxX = Math.max(maxX, node.left + node.width);
        maxY = Math.max(maxY, node.top + node.height);
      }
      offsetX = maxX + COMPONENT_GAP_X;
      worldHeight = Math.max(worldHeight, maxY);
    }
    // dagre 侧世界尺寸（容器包围盒在此之前必须先有基准值，否则
    // Math.max(undefined, …) 产出 NaN，fit/平移随之失效）。
    graph.worldWidth = Math.max(0, offsetX - COMPONENT_GAP_X);
    graph.worldHeight = Math.max(0, worldHeight);
    // —— 容器边界（嵌套分组）：dagre 只排非容器节点；容器 = 其直接子节点
    // 包围盒 + 头部 + 内边距，自最深容器向上逐层包裹，并计入世界尺寸。
    const containers = graph.nodes.filter((node) => node.container);
    /**
     * 容器的嵌套深度（沿 containerId 上溯）；排序用——最深容器先包裹，
     * 外层容器才能拿到已定的内层包围盒。
     * @param {object} node 容器节点
     * @returns {number} 嵌套深度（顶层容器为 1）
     */
    const depthOf = (node) => {
      let depth = 0;
      let cur = node;
      while (cur?.containerId) {
        depth++;
        cur = graph.nodes.find((n) => n.id === cur.containerId);
      }
      return depth;
    };
    containers.sort((a, b) => depthOf(b) - depthOf(a));
    for (const container of containers) {
      const kids = graph.nodes.filter(
        (node) => node.containerId === container.id && node.left !== undefined,
      );
      if (!kids.length) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const kid of kids) {
        minX = Math.min(minX, kid.left);
        minY = Math.min(minY, kid.top);
        maxX = Math.max(maxX, kid.left + kid.width);
        maxY = Math.max(maxY, kid.top + kid.height);
      }
      container.left = minX - CONTAINER_PAD.x;
      container.top = minY - CONTAINER_HEADER - CONTAINER_PAD.y;
      container.width = maxX - minX + CONTAINER_PAD.x * 2;
      container.height =
        maxY - minY + CONTAINER_PAD.y * 2 + CONTAINER_HEADER;
      container.cx = container.left + container.width / 2;
      container.cy = container.top + container.height / 2;
    }
    for (const container of containers) {
      if (container.left === undefined) continue;
      graph.worldWidth = Math.max(
        graph.worldWidth,
        container.left + container.width,
      );
      graph.worldHeight = Math.max(
        graph.worldHeight,
        container.top + container.height,
      );
    }
    graph.worldWidth = Math.max(0, graph.worldWidth);
    graph.worldHeight = Math.max(0, worldHeight, graph.worldHeight);
    return true;
  }

  /**
   * dagre 可用性检测（design D8：vendor 检测由本模块以 isAvailable 暴露，面板只调用它）：
   * window.__flowlinkDagre 是否具备 layout 与 graphlib。与 layoutGraph 开头的
   * 防御检查同源，供面板在布局前决定显示明确错误（不提供串行回退视图）。
   * @returns {boolean} dagre 经 vendor 加载且可用时为 true
   */
  function isAvailable() {
    const dagre = window.__flowlinkDagre;
    return Boolean(
      dagre && typeof dagre.layout === "function" && dagre.graphlib,
    );
  }

  // graph 目录五个文件共享一个聚合命名空间叶子（见 flatten.js 末尾的说明）。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  const graph = (UI.panels.process.graph = UI.panels.process.graph || {});
  Object.assign(graph, { layoutGraph, isAvailable });
})(window.FlowLinkUI = window.FlowLinkUI || {});
