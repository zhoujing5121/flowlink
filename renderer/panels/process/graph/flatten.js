/**
 * Process 流程图数据层——步骤展平（唯一实现）。
 *
 * 职责边界：flattenFlowSteps 把 Flow 的步骤树展平为执行序并附 flattenedStepId
 * 临时标注（stepId 前缀约定与 engine/executor/src/steps.ts 一致：group 内步骤带
 * group 前缀，如 g2/a1），Test 进度列表、Process 图、playback:step/done/aiStep
 * 事件共用，杜绝索引漂移——bridge.js 的 flatFlowSteps 与 workspace/step-format.js
 * 的 executableFlowSteps 都收敛到这里；countExecutable 递归数可执行叶步骤（组的
 * 扁平跨度），供 graph-model 与 swimlane-model 推导节点跨度。
 * 不负责：层级编号与深度（numbering.js）、图模型（graph-model.js）、泳道
 * （swimlane-model.js）、dagre 布局（layout.js）；不碰 DOM。
 * 主要使用方：graph-model.js、swimlane-model.js（加载期依赖）、workspace/step-format.js、
 * tasks/profile-drawer.js、过渡期的 app.js / bridge.js（经过渡期别名 FlowGraph）。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 展平步骤树。返回：
   * - steps：展平后的步骤对象数组（按执行序；对象即原树中的引用，
   *   附 .flattenedStepId 临时标注，随保存链路被 Zod strip，不落盘）；
   * - entries：与 steps 同序的包装数组（{ step, flattenedStepId, index, groupId }），
   *   groupId = 拥有它的最外层顶层 group id（无组为 null）；
   * - indexById：flattenedStepId → 下标映射（playback 事件按 stepId 对齐用）。
   */
  function flattenFlowSteps(steps) {
    const stepsOut = [];
    const entries = [];
    const indexById = new Map();
    const visit = (list, prefix, ownerGroupId) => {
      for (const step of list || []) {
        if (!step || typeof step !== "object") continue;
        if (step.kind === "group") {
          visit(step.steps, prefix ? prefix + "/" + step.id : step.id, ownerGroupId || step.id);
          continue;
        }
        const flattenedStepId = prefix ? prefix + "/" + step.id : step.id;
        step.flattenedStepId = flattenedStepId;
        if (!indexById.has(flattenedStepId)) indexById.set(flattenedStepId, stepsOut.length);
        entries.push({
          step,
          flattenedStepId,
          index: stepsOut.length,
          groupId: ownerGroupId || null,
        });
        stepsOut.push(step);
      }
    };
    visit(steps || [], "", null);
    return { steps: stepsOut, entries, indexById };
  }

  function countExecutable(list) {
    let n = 0;
    for (const step of list || []) {
      if (step && step.kind === "group") n += countExecutable(step.steps);
      else n += 1;
    }
    return n;
  }

  // graph 目录五个文件共享一个聚合命名空间叶子：六个公共函数直接挂在
  // UI.panels.process.graph 上（沿用拆分前 window.FlowGraph 的形状，见 design D5 补充），
  // countExecutable 是跨文件内部依赖，也经同一聚合传递。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  const graph = (UI.panels.process.graph = UI.panels.process.graph || {});
  Object.assign(graph, { flattenFlowSteps, countExecutable });
})(window.FlowLinkUI = window.FlowLinkUI || {});
