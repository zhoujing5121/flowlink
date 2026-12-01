/**
 * Process 画布适配层入口（design D8）：`UI.panels.process.createCanvas(root,
 * { hooks })` 与接口契约；负责引擎实现的选择与可用性检测。
 *
 * 职责边界：把 engines/x6.js 的 createEngine 暴露为面板唯一入口；面板层
 * （app.js，随 4.6 迁 panels/process）只依赖这里与场景模型——不得直接接触
 * X6 类型或实例（结构测试与 lint 守护：vendor 全局只允许出现在 canvas/engines/）。
 * 场景组装在 canvas/scene.js。
 * 不负责：场景模型、节点 DOM、引擎内部（Graph/MiniMap 生命周期在 engines）。
 * 主要使用方：app.js 的 fillProcessPanel 与 bindProcessMap。
 * @requires core.namespace, panels.process.canvas.engines.x6
 */

"use strict";

(function (UI) {
  const { isAvailable, createEngine } = UI.require(
    UI.panels.process.canvas.engines,
    "x6",
    ["isAvailable", "createEngine"],
  );

  /**
   * X6 vendor 是否可用（面板据此显示明确错误，不做串行回退）。
   * @returns {boolean} vendor 已加载且具备 Graph/HTML 形状时为 true
   */
  function isX6Available() {
    return isAvailable();
  }

  /**
   * 取或建画布实例（design D8 接口）：同一 root 复用既有引擎（只更新 hooks），
   * 首次调用注册 X6 并创建 Graph。返回的实例暴露 render(scene) / fit() /
   * zoomBy(factor, cx, cy) / panBy(dx, dy) / getZoom()。
   * @param {HTMLElement} root 画布宿主（.process-canvas 容器）
   * @param {{ onViewChange?: Function }} [hooks] 视图变化回调（缩放/平移后触发）
   * @returns {object|null} 画布实例；X6 缺失为 null
   */
  function createCanvas(root, hooks) {
    return createEngine(root, hooks);
  }

  // design D8 指定的面板入口 + canvas 适配层的模块叶子。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  UI.panels.process.createCanvas = createCanvas;
  UI.panels.process.canvas.canvasApi = { createCanvas, isAvailable: isX6Available };
})(window.FlowLinkUI = window.FlowLinkUI || {});
