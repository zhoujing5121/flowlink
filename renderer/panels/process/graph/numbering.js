/**
 * Process 流程图数据层——层级编号与分组深度（树位置派生的展示量）。
 *
 * 职责边界：numberingOf 给步骤树派生层级编号（顶层分组按序 01、02…，子分组与
 * 步骤续段延伸，同一父列表内分组与步骤共享一条位置序，保证编号不碰撞）；
 * groupDepthOf 数最深分组嵌套层数（级别切换器按 1..depth 枚举组级；扁平数据
 * depth ≤ 1 时隐藏 L1、默认「下一级」，与全量视图等价）。两者都是展示派生量：
 * 不落盘、不参与执行，Process/Instruction/Test 三处共用。
 * 不负责：展平与叶计数（flatten.js）、图模型（graph-model.js）、泳道
 * （swimlane-model.js）、dagre 布局（layout.js）。
 * 主要使用方：graph-model.js、swimlane-model.js（加载期依赖）、app.js（级别切换器
 * 与 Instruction 编号列，过渡期经过渡期别名 FlowGraph）。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * numberingOf(flow) → Map<stepOrGroupId, code>。
   *
   * 层级编号：顶层分组按序 01、02…；其内分组续 01-01、01-02…；更深层逐段延伸
   * （01-01-01、01-01-01-01…，深度无上限）；步骤取父分组编号加段（扁平数据
   * 即 01-01 起）。同一父列表内分组与步骤共享同一条位置序，保证编号不碰撞。
   * 编号是展示派生量：不落盘、不参与执行；Process/Instruction/Test 三处共用。
   */
  function numberingOf(flow) {
    const steps = flow && Array.isArray(flow.steps) ? flow.steps : [];
    const codes = new Map();
    const visit = (list, prefix) => {
      let seq = 0;
      for (const step of list || []) {
        if (!step || typeof step !== "object" || !step.id) continue;
        const code = prefix
          ? prefix + "-" + String(++seq).padStart(2, "0")
          : String(++seq).padStart(2, "0");
        codes.set(step.id, code);
        if (step.kind === "group") visit(step.steps, code);
      }
    };
    visit(steps, "");
    return codes;
  }

  /**
   * groupDepthOf(steps) → 最深分组嵌套层数（无分组 = 0）。
   * 级别切换器按 1..depth 枚举组级；扁平数据（depth ≤ 1）隐藏 L1、
   * 默认以「下一级」呈现（与现状全量视图等价）。
   */
  function groupDepthOf(list) {
    let max = 0;
    const visit = (items, depth) => {
      for (const step of items || []) {
        if (step && step.kind === "group") {
          if (depth + 1 > max) max = depth + 1;
          visit(step.steps, depth + 1);
        }
      }
    };
    visit(list, 0);
    return max;
  }

  // graph 目录五个文件共享一个聚合命名空间叶子（见 flatten.js 末尾的说明）。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  const graph = (UI.panels.process.graph = UI.panels.process.graph || {});
  Object.assign(graph, { numberingOf, groupDepthOf });
})(window.FlowLinkUI = window.FlowLinkUI || {});
