/**
 * Process 流程图数据层——图模型推导（Flow → 节点/边，纯数据）。
 *
 * 职责边界：buildGraph 把 Flow 推导为图模型（节点 = 顶层组/未分组伪组 + Start/End
 * 哨节点；边 = 组间顺延实线 + condition 是/否分支边 + 回跳虚线）。按 step.sourceFlowId
 * 把可执行步骤切成连续段：无跨段 condition 边时各段是独立分量（AI 融合出的多个
 * 独立流程），有跨段边则连为同一分量。纯数据推导，不做 DOM、不碰 dagre——便于
 * 独立测试。options.level / options.stepUnits（add-swimlane-and-level-views）：
 * 级别裁剪视图（端点提升 + 平行边合并）与下钻步骤卡视图。
 * 不负责：展平与叶计数（flatten.js）、编号与深度（numbering.js）、泳道模型
 * （swimlane-model.js）、dagre 布局（layout.js）。
 * 主要使用方：canvas/scene.js（Process 画布场景来源）与
 * tests/renderer/panels/process/graph/、tests/engine/nested-grouping 回归测试。
 * @requires core.namespace, panels.process.graph, panels.process.graph.flatten, panels.process.graph.numbering
 */

"use strict";

(function (UI) {
  const { flattenFlowSteps, countExecutable, groupDepthOf } = UI.require(
    UI.panels.process,
    "graph",
    ["flattenFlowSteps", "countExecutable", "groupDepthOf"],
  );

  /**
   * buildGraph(flow, options?) → { nodes, edges, segments, entries, nodeById }。
   *
   * 分段：按步骤级 sourceFlowId（AI 细化标注；无元素引用的步骤已在前处理中
   * 继承相邻标注）切成连续段；无任何标注（纯录制/旧数据）= 单段单链。
   *
   * options.level（1..最深组级）：级别视图——深度 == level 的组与「无子组」的
   * 组为叶子卡（更浅的含子组组为容器），边端点自动提升到所属级别卡（分支/
   * 回跳判定按提升后端点重算），完全相同的平行边合并（保留分支标签）；
   * level ≥ 最深组级时与全量视图等价（走 legacy 发射路径，输出逐字节一致）。
   * options.stepUnits：裸步骤逐张成卡（下钻视图用；配合 level=1）。
   * @param {{steps?: Array<object>}} flow Flow 对象
   * @param {{level?: number, stepUnits?: boolean}} [options] level 级别裁剪；
   *   stepUnits 下钻视图（裸步骤逐张成卡）
   * @returns {{nodes: object[], edges: object[], segments: object[], entries: object[], nodeById: Map<string, object>, nodeByStepId: Map<string, object>}} 图模型
   */
  function buildGraph(flow, options) {
    const steps = flow && Array.isArray(flow.steps) ? flow.steps : [];
    const { entries } = flattenFlowSteps(steps);
    const level =
      options && Number.isFinite(options.level)
        ? Math.max(1, Math.floor(options.level))
        : null;
    const stepUnits = Boolean(options && options.stepUnits);
    // 级别裁剪仅在 level < 最深组级时改变形态；≥ 时与全量视图等价，
    // 走 legacy 发射路径（与 buildGraph(flow) 无参调用输出一致）。
    const levelMode =
      stepUnits ||
      (level !== null && level < groupDepthOf(steps));

    // —— 段：sourceFlowId 连续相同为一段；null 视为继承当前段 ——
    const segments = [];
    const segmentOf = new Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i].step.sourceFlowId ?? null;
      const last = segments[segments.length - 1];
      if (
        key !== null &&
        last &&
        last.key !== null &&
        key !== last.key
      ) {
        segments.push({ key, startIndex: i, endIndex: i + 1 });
      } else {
        if (!last) segments.push({ key, startIndex: i, endIndex: i + 1 });
        else {
          last.endIndex = i + 1;
          if (key !== null && last.key === null) last.key = key;
        }
      }
      segmentOf[i] = segments.length - 1;
    }

    // —— 节点：顶层 group + 未分组伪组（连续顶层裸步骤兜底）。
    // 组内全部 condition（任意位置，含嵌套组）提取为独立菱形判断节点，
    // 动作步骤按条件位置切分为多张卡（卡片带 groupId 指回原组视图）。
    const nodes = [];
    const nodeById = new Map();
    // 裸步骤 id → 覆盖它的节点（步骤级分支目标的边解析用）
    const nodeByStepId = new Map();
    let cursor = 0;
    let counter = 0;
    let bareRun = [];
    /**
     * 扁平下标 → 所在段号；越界（步进到末尾）时归入最后一段。
     * @param {number} index 扁平下标
     * @returns {number} 段号
     */
    const segmentIndexAt = (index) =>
      index < entries.length ? segmentOf[index] : segments.length - 1;
    // 把一段连续扁平下标 [firstIndex, lastIndex) 按 condition 切成卡 + 判断节点。
    /**
     * 把累积的裸步骤区间作为一个"未分组"节点发射。
     * @returns {void}
     */
    const flushBare = () => {
      if (!bareRun.length) return;
      const first = bareRun[0];
      emitRange(first, first + bareRun.length, {
        id: "ungrouped-" + ++counter,
        type: "ungrouped",
        label: "未分组步骤",
      });
      bareRun = [];
    };
    /**
     * 把 [firstIndex, lastIndex) 切成动作卡与独立判断节点：condition 步骤
     * 提取为菱形节点，动作步骤在条件处切分为 partN 卡。
     * @param {number} firstIndex 起始扁平下标（含）
     * @param {number} lastIndex 结束扁平下标（不含）
     * @param {{id: string, type: string, label: string, containerId?: string|null, step?: object}} meta 节点元信息
     * @returns {void}
     */
    const emitRange = (firstIndex, lastIndex, meta) => {
      let runStart = -1;
      /**
       * 把 [runStart, endExclusive) 作为一张动作卡发射并复位 runStart。
       * @param {number} endExclusive 结束下标（不含）
       * @returns {void}
       */
      const flushCard = (endExclusive) => {
        if (runStart < 0) return;
        const node = {
          id: meta.id + "-part" + runStart,
          groupId: meta.id,
          type: meta.type,
          label: meta.label,
          firstIndex: runStart,
          lastIndex: endExclusive,
          segmentIndex: segmentIndexAt(Math.min(runStart, entries.length - 1)),
          sourceFlowId: entries[runStart]?.step.sourceFlowId ?? null,
          containerId: meta.containerId || null,
          // 步骤卡（stepUnits 下钻视图）：携带步骤引用供渲染层取编号/明细
          step: meta.step || null,
        };
        nodes.push(node);
        nodeById.set(node.id, node);
        runStart = -1;
      };
      for (let i = firstIndex; i < lastIndex; i++) {
        const entry = entries[i];
        if (!entry) continue;
        if (entry.step.kind === "condition") {
          flushCard(i);
          const decision = {
            id: "cond-" + entry.flattenedStepId.replace(/[^-\w]/g, "-"),
            type: "decision",
            label: entry.step.label?.trim() || "条件判断",
            firstIndex: entry.index,
            lastIndex: entry.index + 1,
            segmentIndex: segmentOf[entry.index] ?? 0,
            sourceFlowId: entry.step.sourceFlowId ?? null,
            conditionStep: entry.step,
            containerId: meta.containerId || null,
          };
          nodes.push(decision);
          nodeById.set(decision.id, decision);
        } else if (runStart < 0) runStart = i;
      }
      flushCard(lastIndex);
    };
    // —— 嵌套分组推导：含子分组的组渲染为容器节点（外层组卡包含内层组卡），
    // 直接步骤段成为容器内的连续步骤卡，子分组递归同规则（深度无上限）。
    // 容器不参与边链/分支目标解析（边按执行语义连接卡与判定节点）。
    /**
     * 发射一个组的节点：无子组的组为单张卡；含子组的组为容器节点，
     * 直接步骤段成为容器内的步骤卡，子分组递归。返回推进后的扁平游标。
     * @param {object} group 组步骤对象
     * @param {number} firstIndex 组的起始扁平下标
     * @param {string|null} containerId 外层容器组 id（顶层为 null）
     * @returns {number} 该组占用的扁平区间之后的游标
     */
    const emitGroup = (group, firstIndex, containerId) => {
      const children = group.steps || [];
      const count = countExecutable(children);
      const lastIndex = firstIndex + count;
      const hasNested = children.some((step) => step?.kind === "group");
      if (!hasNested) {
        emitRange(firstIndex, lastIndex, {
          id: group.id,
          type: "group",
          label: group.label || group.id,
          containerId,
        });
        return lastIndex;
      }
      const container = {
        id: group.id,
        type: "group",
        container: true,
        label: group.label || group.id,
        targetSystem: group.targetSystem || null,
        firstIndex,
        lastIndex,
        segmentIndex: segmentIndexAt(Math.min(firstIndex, Math.max(0, entries.length - 1))),
        sourceFlowId: entries[firstIndex]?.step.sourceFlowId ?? null,
        containerId: containerId || null,
      };
      nodes.push(container);
      nodeById.set(container.id, container);
      let cursor = firstIndex;
      let runStart = -1;
      let runSeq = 0;
      /**
       * 把累积的组内直接步骤区间作为容器内的"直接步骤"卡发射。
       * @returns {void}
       */
      const flushRun = () => {
        if (runStart < 0) return;
        emitRange(runStart, cursor, {
          id: group.id + "-run" + ++runSeq,
          type: "ungrouped",
          label: "直接步骤",
          containerId: group.id,
        });
        runStart = -1;
      };
      for (const child of children) {
        if (child && child.kind === "group") {
          flushRun();
          cursor = emitGroup(child, cursor, group.id);
        } else {
          if (runStart < 0) runStart = cursor;
          cursor += 1;
        }
      }
      flushRun();
      return cursor;
    };
    // —— 级别视图发射：深度 == level 的组与无子组的组为叶子卡，更浅的含子组
    // 组为容器；stepUnits 时裸步骤逐张成卡（下钻视图）。结构与 legacy 的
    // emitGroup 同构（容器几何包含、emitRange 条件切分/判定节点提取复用）。
    /**
     * 级别/下钻视图的整体发射入口：从扁平游标 0 重新发射全部节点
     * （替代 legacy 路径的输出）。
     * @returns {void}
     */
    const emitLevelUnits = () => {
      let cursor = 0;
      let ungroupedSeq = 0;
      /**
       * 级别视图的递归发射：深度 == level 或无子组的组为叶子卡，
       * 更浅的含子组组为容器；组间直接步骤按 stepUnits 决定成卡粒度。
       * @param {Array<object>} list 当前层级的步骤列表
       * @param {number} depth 当前分组深度（顶层为 1）
       * @param {string|null} containerId 外层容器组 id
       * @returns {void}
       */
      const emitList = (list, depth, containerId) => {
        let runStart = -1;
        let runSeq = 0;
        /**
         * 把累积的直接步骤区间发射：stepUnits 下逐张步骤卡，否则一张区间卡。
         * @returns {void}
         */
        const flushRun = () => {
          if (runStart < 0) return;
          if (stepUnits) {
            for (let i = runStart; i < cursor; i++) {
              const entry = entries[i];
              emitRange(i, i + 1, {
                id: "step-" + entry.flattenedStepId.replace(/[^-\w]/g, "-"),
                type: "step",
                label:
                  entry.step.label?.trim() ||
                  (entry.step.kind === "condition" ? "条件判断" : entry.step.id),
                containerId,
                step: entry.step,
              });
            }
          } else {
            emitRange(runStart, cursor, {
              id: containerId
                ? containerId + "-run" + ++runSeq
                : "ungrouped-" + ++ungroupedSeq,
              type: "ungrouped",
              label: containerId ? "直接步骤" : "未分组步骤",
              containerId,
            });
          }
          runStart = -1;
        };
        for (const item of list) {
          if (item && item.kind === "group") {
            flushRun();
            const hasNested = (item.steps || []).some(
              (step) => step && step.kind === "group",
            );
            if (depth === level || !hasNested) {
              const count = countExecutable(item.steps);
              emitRange(cursor, cursor + count, {
                id: item.id,
                type: "group",
                label: item.label || item.id,
                containerId,
              });
              cursor += count;
            } else {
              const count = countExecutable(item.steps);
              const container = {
                id: item.id,
                type: "group",
                container: true,
                label: item.label || item.id,
                targetSystem: item.targetSystem || null,
                firstIndex: cursor,
                lastIndex: cursor + count,
                segmentIndex: segmentIndexAt(
                  Math.min(cursor, Math.max(0, entries.length - 1)),
                ),
                sourceFlowId: entries[cursor]?.step.sourceFlowId ?? null,
                containerId: containerId || null,
              };
              nodes.push(container);
              nodeById.set(container.id, container);
              emitList(item.steps, depth + 1, item.id);
            }
          } else if (item && typeof item === "object") {
            if (runStart < 0) runStart = cursor;
            cursor += 1;
          }
        }
        flushRun();
      };
      emitList(steps, 1, null);
    };
    if (levelMode) emitLevelUnits();
    else
      for (const item of steps) {
        if (item && item.kind === "group") {
          flushBare();
          cursor = emitGroup(item, cursor, null);
        } else if (item && typeof item === "object") {
          bareRun.push(cursor);
          cursor += 1;
        }
      }
    if (!levelMode) flushBare();
    // 步骤级分支目标解析：每个扁平条目的裸步骤 id → 覆盖它的卡/判断节点。
    for (const node of nodes) {
      if (node.type === "decision") {
        if (node.conditionStep?.id) nodeByStepId.set(node.conditionStep.id, node);
        continue;
      }
      if (node.container) continue;
      for (let i = node.firstIndex; i < node.lastIndex; i++) {
        const entry = entries[i];
        if (entry?.step?.id && !nodeByStepId.has(entry.step.id))
          nodeByStepId.set(entry.step.id, node);
      }
    }

    // —— 哨节点：每段一对 Start/End ——
    const startBySegment = new Map();
    const endBySegment = new Map();
    for (let s = 0; s < segments.length; s++) {
      const start = {
        id: "__start_" + s,
        type: "start",
        label: "START",
        segmentIndex: s,
      };
      const end = { id: "__end_" + s, type: "end", label: "END", segmentIndex: s };
      nodes.push(start, end);
      nodeById.set(start.id, start);
      nodeById.set(end.id, end);
      startBySegment.set(s, start);
      endBySegment.set(s, end);
    }

    // —— 边 ——
    const edges = [];
    // 分支边：目标解析到步骤 id（任意位置步骤/条件）；缺省分支 = 顺序继续
    //（连到判定后的下一个顺延节点；段末则连段 End 哨）。
    // 可连的目标类型：组卡/未分组伪组/步骤卡（下钻视图）/判定节点。
    const LINKABLE = ["group", "ungrouped", "step", "decision"];
    /**
     * 为判断节点补是/否分支边：目标可解析且可连时连目标（目标序更早判回跳边），
     * 否则缺省分支沿顺延节点，段末连段 End 哨。
     * @param {object} sourceNode 判断节点
     * @param {object} conditionStep 判断步骤（trueStepId/falseStepId）
     * @param {object|null} nextNode 顺延的下一个可连节点
     * @param {object|null} segEnd 本段的 End 哨节点
     * @returns {void}
     */
    const addBranchEdges = (sourceNode, conditionStep, nextNode, segEnd) => {
      const targets = [
        [conditionStep.trueStepId, "是", "true"],
        [conditionStep.falseStepId, "否", "false"],
      ];
      for (const [stepId, label, branch] of targets) {
        const target = stepId ? nodeByStepId.get(stepId) : undefined;
        if (
          target &&
          LINKABLE.includes(target.type) &&
          target !== sourceNode
        ) {
          edges.push({
            from: sourceNode.id,
            to: target.id,
            // 目标序 ≤ 来源序 → 回跳边（运行时受 FLOW_LOOP_LIMIT 3 次约束）
            kind:
              target.firstIndex <= sourceNode.firstIndex ? "back" : "branch",
            label,
            branch,
            conditionStepId: conditionStep.id || null,
            conditionLabel:
              conditionStep.label?.trim() || conditionStep.id || "",
            crossSegment: target.segmentIndex !== sourceNode.segmentIndex,
          });
        } else if (nextNode) {
          // 缺省 = 顺序继续：不是终止，沿组内/组间下一步顺延。
          edges.push({
            from: sourceNode.id,
            to: nextNode.id,
            kind: "flow",
            label,
            branch,
            conditionStepId: conditionStep.id || null,
            conditionLabel:
              conditionStep.label?.trim() || conditionStep.id || "",
            crossSegment: nextNode.segmentIndex !== sourceNode.segmentIndex,
          });
        } else if (segEnd) {
          edges.push({
            from: sourceNode.id,
            to: segEnd.id,
            kind: "branch",
            label,
            branch,
            conditionStepId: conditionStep.id || null,
            conditionLabel:
              conditionStep.label?.trim() || conditionStep.id || "",
            crossSegment: false,
          });
        }
      }
    };

    for (let s = 0; s < segments.length; s++) {
      const list = nodes
        .filter(
          (n) =>
            !n.container &&
            LINKABLE.includes(n.type) &&
            n.segmentIndex === s,
        )
        .sort((a, b) => a.firstIndex - b.firstIndex);
      const segStart = startBySegment.get(s);
      const segEnd = endBySegment.get(s);
      if (!list.length) {
        if (segStart && segEnd) edges.push({ from: segStart.id, to: segEnd.id, kind: "flow" });
        continue;
      }
      if (segStart) edges.push({ from: segStart.id, to: list[0].id, kind: "flow" });
      for (let i = 0; i < list.length; i++) {
        const node = list[i];
        const next = list[i + 1];
        if (node.type === "decision") {
          // 判断节点：只出是/否分支边（有目标的连目标，缺省的顺序继续）。
          addBranchEdges(node, node.conditionStep, next, segEnd);
          continue;
        }
        if (next) edges.push({ from: node.id, to: next.id, kind: "flow" });
        else if (segEnd) edges.push({ from: node.id, to: segEnd.id, kind: "flow" });
      }
    }

    // —— 级别视图：平行边合并 —— 端点提升后完全相同的边（from/to/kind/label/
    // branch）只保留一条；不同标签（是/否）的平行边保留（dagre multigraph）。
    let graphEdges = edges;
    if (levelMode) {
      const seen = new Set();
      graphEdges = edges.filter((edge) => {
        const key = [
          edge.from,
          edge.to,
          edge.kind,
          edge.label || "",
          edge.branch || "",
        ].join("|");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    return { nodes, edges: graphEdges, segments, entries, nodeById, nodeByStepId };
  }

  // graph 目录五个文件共享一个聚合命名空间叶子（见 flatten.js 末尾的说明）。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  const graph = (UI.panels.process.graph = UI.panels.process.graph || {});
  Object.assign(graph, { buildGraph });
})(window.FlowLinkUI = window.FlowLinkUI || {});
