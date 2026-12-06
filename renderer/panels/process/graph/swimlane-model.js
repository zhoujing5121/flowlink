/**
 * Process 流程图数据层——泳道模型推导（Flow → 列/阶段带/任务卡，纯数据）。
 *
 * 职责边界：buildSwimlane 泳道纯数据推导（列 = 有效 targetSystem 去重 +「未标注」
 * 兜底；行 = L1 阶段带，同一 condition 分支目标所在的兄弟组按并查集合并为一带；
 * 节点 = 次级任务卡；边 = 执行顺序链 + 条件分支边 + 回跳），网格坐标自算
 * （列 × 带内行槽，不走 dagre）。泳道几何常量与 CSS 对齐（demo FlowLink.11.20 校准）。
 * 不负责：展平与叶计数（flatten.js）、编号（numbering.js）、图模型（graph-model.js）、
 * dagre 布局（layout.js）；不碰 DOM。
 * 主要使用方：canvas/scene.js（Process 泳道场景来源）与
 * tests/renderer/panels/process/graph/swimlane-levels 回归测试。
 * @requires core.namespace, panels.process.graph, panels.process.graph.flatten, panels.process.graph.numbering
 */

"use strict";

(function (UI) {
  const { flattenFlowSteps, countExecutable, numberingOf } = UI.require(
    UI.panels.process,
    "graph",
    ["flattenFlowSteps", "countExecutable", "numberingOf"],
  );

  // 泳道几何常量：列头/阶段带/卡宽与 CSS 对齐（demo FlowLink.11.20 校准）。
  const SWIMLANE_LANE_LEFT = 176;
  const SWIMLANE_HEADER_H = 40;
  const SWIMLANE_CARD_W = 320;
  const SWIMLANE_CARD_PAD = 16;
  const SWIMLANE_COL_W = SWIMLANE_CARD_W + SWIMLANE_CARD_PAD * 2;
  const SWIMLANE_ROW_GAP = 24;
  const SWIMLANE_BAND_GAP = 40;
  const SWIMLANE_START_Y = 88;
  const SWIMLANE_TOP = 144;
  const SWIMLANE_BOTTOM_PAD = 64;

  /**
   * buildSwimlane(flow, measure?) → { columns, bands, tasks, edges, start, end,
   * worldWidth, worldHeight, numbering, entries }。
   *
   * 列 = 有效 targetSystem 去重（出现序）+「未标注」兜底列（仅当存在无标签
   * 任务时追加）；行 = L1 阶段带（顶层组；同一 condition 分支目标所在的兄弟
   * 组合并为一带，带标题为编号区间 + 分支标题；顶层裸步骤归「未分组」带）；
   * 节点 = 次级任务卡（L2 组卡 / 步骤卡），lane = 自身标签 → 最近祖先（L1）
   * → 未标注。measure(task) → { height }（卡高按真实内容实测；宽度恒定）。
   * 坐标为自算网格（列 × 带内行槽），不走 dagre。
   * @param {{steps?: Array<object>}} flow Flow 对象
   * @param {((task: object) => {height: number})|undefined} [measure] 卡高实测回调
   * @returns {{columns: object[], bands: object[], tasks: object[], edges: object[], start: object, end: object, worldWidth: number, worldHeight: number, numbering: Map<string, string>, entries: object[], laneLeft: number, headerHeight: number, columnWidth: number, cardWidth: number, cardPad: number}} 泳道模型
   */
  function buildSwimlane(flow, measure) {
    const steps = flow && Array.isArray(flow.steps) ? flow.steps : [];
    const { entries } = flattenFlowSteps(steps);
    const numbering = numberingOf(flow);
    const topGroups = steps.filter((step) => step && step.kind === "group");

    // —— 分支兄弟组合并：同一 condition 的 true/false 目标（叶步骤 id）落在
    // 不同顶层组 → 并查集合并为一条阶段带。
    const parentOf = new Map(topGroups.map((group) => [group.id, group.id]));
    /**
     * 并查集 find：沿 parentOf 找到所在集合的根（路径不压缩，规模小无需优化）。
     * @param {string} id 顶层组 id
     * @returns {string} 所在集合的根组 id
     */
    const find = (id) => {
      let root = id;
      while (parentOf.get(root) !== root) root = parentOf.get(root);
      return root;
    };
    /**
     * 并查集 union：两个顶层组合并为同一阶段带集合。
     * @param {string} a 组 id
     * @param {string} b 组 id
     * @returns {void}
     */
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parentOf.set(ra, rb);
    };
    const topGroupByStepId = new Map();
    for (const entry of entries) {
      if (entry.step?.id && entry.groupId)
        topGroupByStepId.set(entry.step.id, entry.groupId);
    }
    const branchLabelOf = new Map(); // root → 分支标题（首个合并条件）
    /**
     * 递归遍历步骤树：把同一 condition 的 true/false 目标落在不同顶层组的
     * 情况并入查集，并记录合并集的分支标题（取首个触发合并的条件）。
     * @param {Array<object>} list 步骤树（顶层列表）
     * @returns {void}
     */
    const walkConditions = (list) => {
      for (const step of list || []) {
        if (!step || typeof step !== "object") continue;
        if (step.kind === "group") walkConditions(step.steps);
        else if (step.kind === "condition") {
          const groups = [step.trueStepId, step.falseStepId]
            .map((id) => (id ? topGroupByStepId.get(id) : undefined))
            .filter(Boolean);
          const distinct = [...new Set(groups)];
          if (distinct.length >= 2) {
            const label = step.label?.trim() || step.id;
            for (let i = 1; i < distinct.length; i++)
              union(distinct[0], distinct[i]);
            const root = find(distinct[0]);
            if (!branchLabelOf.has(root)) branchLabelOf.set(root, label);
          }
        }
      }
    };
    walkConditions(steps);

    // —— 阶段带：按顶层出现序；合并集按首成员位置归位。
    // 裸步骤带区间：按顶层裸步骤的扁平下标归集（连续段）。
    const bareSeeds = [];
    {
      let run = null;
      let cursor = 0;
      /**
       * 步骤的扁平跨度：组为其可执行叶数，裸步骤为 1。
       * @param {object} step 步骤对象
       * @returns {number} 跨度
       */
      const countOf = (step) =>
        step && step.kind === "group" ? countExecutable(step.steps) : 1;
      for (const item of steps) {
        if (item && item.kind === "group") cursor += countOf(item);
        else if (item && typeof item === "object") {
          if (!run) run = { first: cursor };
          cursor += 1;
          run.last = cursor;
        }
      }
      if (run) bareSeeds.push(run);
    }

    // 顶层组的叶区间（含成员序）
    const rangeOfTopGroup = new Map();
    {
      let cursor = 0;
      for (const group of topGroups) {
        const count = countExecutable(group.steps);
        rangeOfTopGroup.set(group.id, { firstIndex: cursor, lastIndex: cursor + count });
        cursor += count;
      }
    }

    const bandRoots = []; // 依顶层出现序的 root 列表
    const seenRoots = new Set();
    for (const group of topGroups) {
      const root = find(group.id);
      if (!seenRoots.has(root)) {
        seenRoots.add(root);
        bandRoots.push(root);
      }
    }
    const bands = [];
    const bandIndexOfGroup = new Map();
    const groupsByRoot = new Map();
    for (const root of bandRoots)
      groupsByRoot.set(
        root,
        topGroups.filter((group) => find(group.id) === root),
      );
    let bareSeedCursor = 0;
    let bandCursor = 0;
    // 顶层出现序混合裸步骤带：按 seed 顺序（组 root 或裸段）生成 bands。
    const rootSeeded = new Set();
    for (const item of steps) {
      if (item && item.kind === "group") {
        const root = find(item.id);
        if (!rootSeeded.has(root)) {
          rootSeeded.add(root);
          const members = groupsByRoot.get(root) || [];
          const first = Math.min(
            ...members.map((group) => rangeOfTopGroup.get(group.id).firstIndex),
          );
          const last = Math.max(
            ...members.map((group) => rangeOfTopGroup.get(group.id).lastIndex),
          );
          const merged = members.length > 1;
          const codes = members.map(
            (group) => numbering.get(group.id) || group.id,
          );
          const band = {
            kind: "group",
            key: root,
            title: merged ? codes[0] + "–" + codes[codes.length - 1] : codes[0],
            name: merged
              ? branchLabelOf.get(root) || members[0].label || ""
              : members[0].label || members[0].id,
            branchLabel: merged ? branchLabelOf.get(root) || "" : "",
            groupIds: members.map((group) => group.id),
            firstIndex: first,
            lastIndex: last,
          };
          for (const group of members)
            bandIndexOfGroup.set(group.id, bandCursor);
          bands.push(band);
          bandCursor++;
        }
      } else if (item && typeof item === "object") {
        const seed = bareSeeds[bareSeedCursor];
        if (seed && !bands.some((band) => band.kind === "bare" && band.seed === seed)) {
          bands.push({
            kind: "bare",
            key: "__bare__",
            title: "—",
            name: "未分组步骤",
            branchLabel: "",
            groupIds: [],
            firstIndex: seed.first,
            lastIndex: seed.last,
            seed,
          });
          bareSeedCursor++;
          bandCursor++;
        }
      }
    }

    // —— 任务卡：各顶层组的直接子项（L2 组卡 / 步骤卡）+ 裸步骤卡。
    // condition 不成卡（分支点由带标签的分支边表达）；其边源回溯到
    // 前一个覆盖任务（demo 的 split/merge 同形态）。
    const tasks = [];
    /**
     * 任务的泳道键：自身 targetSystem 优先，否则继承顶层组的，再否则空串
     * （落「未标注」列）。
     * @param {string|null|undefined} own 任务自身的 targetSystem
     * @param {object|null} topGroup 所属顶层组
     * @returns {string} 泳道键（空串 = 未标注）
     */
    const effectiveSystem = (own, topGroup) =>
      (own && String(own).trim()) ||
      (topGroup?.targetSystem && String(topGroup.targetSystem).trim()) ||
      "";
    /**
     * 任务卡资格：condition 不成卡（分支点由带标签的分支边表达）。
     * @param {object} item 步骤对象
     * @returns {boolean} 可成卡为 true
     */
    const isUnit = (item) =>
      item && typeof item === "object" && item.kind !== "condition";
    for (const band of bands) {
      const bandIndex = bands.indexOf(band);
      if (band.kind === "bare") {
        for (let i = band.firstIndex; i < band.lastIndex; i++) {
          const entry = entries[i];
          if (!entry || entry.step?.kind === "condition") continue;
          tasks.push({
            id: "step:" + entry.flattenedStepId,
            groupKey: null,
            type: "step",
            step: entry.step,
            label: entry.step.label?.trim() || entry.step.id,
            code: numbering.get(entry.step.id) || "",
            laneKey: "",
            bandIndex,
            firstIndex: i,
            lastIndex: i + 1,
          });
        }
        continue;
      }
      for (const groupId of band.groupIds) {
        const group = topGroups.find((item) => item.id === groupId);
        if (!group) continue;
        let cursor = rangeOfTopGroup.get(groupId).firstIndex;
        for (const child of group.steps || []) {
          if (!child || typeof child !== "object") continue;
          if (child.kind === "group") {
            const count = countExecutable(child.steps);
            tasks.push({
              id: child.id,
              groupKey: child.id,
              type: "group",
              label: child.label || child.id,
              code: numbering.get(child.id) || "",
              laneKey: effectiveSystem(child.targetSystem, group),
              bandIndex,
              firstIndex: cursor,
              lastIndex: cursor + count,
              children: (child.steps || [])
                .filter((item) => item && typeof item === "object")
                .map((item) => ({
                  id: item.id,
                  kind: item.kind,
                  label: item.label?.trim() || item.id,
                  code: numbering.get(item.id) || "",
                })),
            });
            cursor += count;
          } else {
            if (child.kind === "condition") {
              cursor += 1;
              continue;
            }
            tasks.push({
              id: "step:" + entries[cursor]?.flattenedStepId,
              groupKey: groupId,
              type: "step",
              step: child,
              label: child.label?.trim() || child.id,
              code: numbering.get(child.id) || "",
              laneKey: effectiveSystem(null, group),
              bandIndex,
              firstIndex: cursor,
              lastIndex: cursor + 1,
            });
            cursor += 1;
          }
        }
      }
    }

    // —— 列：出现序去重 + 未标注兜底（仅当有无标签任务时追加）。
    const columns = [];
    const columnByKey = new Map();
    const unlabeledTasks = tasks.some((task) => !task.laneKey);
    for (const task of tasks) {
      if (!task.laneKey) continue;
      if (!columnByKey.has(task.laneKey)) {
        columnByKey.set(task.laneKey, columns.length);
        columns.push({ key: task.laneKey, name: task.laneKey });
      }
    }
    if (unlabeledTasks) {
      columnByKey.set("", columns.length);
      columns.push({ key: "", name: "未标注" });
    }
    for (const task of tasks) task.laneIndex = columnByKey.get(task.laneKey) ?? 0;

    // —— 边：执行顺序链（首序任务对）+ 条件分支边（带标签）+ 回跳。
    const orderedTasks = [...tasks].sort((a, b) => a.firstIndex - b.firstIndex);
    const taskByIndex = new Map(); // 扁叶下标 → 覆盖任务
    for (const task of tasks)
      for (let i = task.firstIndex; i < task.lastIndex; i++)
        if (!taskByIndex.has(i)) taskByIndex.set(i, task);
    const stepIdToIndex = new Map();
    for (const entry of entries)
      if (entry.step?.id && !stepIdToIndex.has(entry.step.id))
        stepIdToIndex.set(entry.step.id, entry.index);
    // 条件不成卡：边源/目标回溯到最近覆盖任务（源向后、目标向前再向后）。
    /**
     * 扁平下标 → 覆盖它的任务卡；下标落在 condition（不成卡）上时，
     * 向前找最近的任务（边源），找不到再向后找（边目标兜底）。
     * @param {number} index 扁平下标
     * @returns {object|undefined} 覆盖任务；整个流程无任务为 undefined
     */
    const resolveTaskAt = (index) => {
      if (taskByIndex.has(index)) return taskByIndex.get(index);
      for (let i = index - 1; i >= 0; i--)
        if (taskByIndex.has(i)) return taskByIndex.get(i);
      for (let i = index + 1; i < entries.length; i++)
        if (taskByIndex.has(i)) return taskByIndex.get(i);
      return undefined;
    };
    const laneEdges = [];
    /**
     * 去重入边：from/to/kind/label 全同的边只保留首条。
     * @param {object} edge 泳道边
     * @returns {void}
     */
    const pushEdge = (edge) => {
      const key = [edge.from, edge.to, edge.kind, edge.label || ""].join("|");
      if (laneEdges.some((item) => [item.from, item.to, item.kind, item.label || ""].join("|") === key))
        return;
      laneEdges.push(edge);
    };
    for (let i = 1; i < orderedTasks.length; i++) {
      const prev = orderedTasks[i - 1];
      const next = orderedTasks[i];
      if (prev.id !== next.id)
        pushEdge({ from: prev.id, to: next.id, kind: "flow" });
    }
    for (const entry of entries) {
      const step = entry.step;
      if (!step || step.kind !== "condition") continue;
      const source = resolveTaskAt(entry.index);
      if (!source) continue;
      for (const [stepId, label, branch] of [
        [step.trueStepId, "是", "true"],
        [step.falseStepId, "否", "false"],
      ]) {
        const targetIndex = stepId ? stepIdToIndex.get(stepId) : undefined;
        const target =
          targetIndex !== undefined ? resolveTaskAt(targetIndex) : undefined;
        if (!target || target.id === source.id) continue;
        pushEdge({
          from: source.id,
          to: target.id,
          kind: target.firstIndex < source.firstIndex ? "back" : "branch",
          label,
          branch,
          conditionLabel: step.label?.trim() || step.id || "",
        });
      }
    }

    // —— 网格坐标：列 × 带内行槽（并行任务按起始槽交错落位，同列防重叠下推）。
    for (const task of tasks) {
      const size = measure ? measure(task) : null;
      task.width = SWIMLANE_CARD_W;
      task.height = size?.height || 48;
      task.x = SWIMLANE_LANE_LEFT + task.laneIndex * SWIMLANE_COL_W + SWIMLANE_CARD_PAD;
    }
    const colBottom = new Array(columns.length).fill(0);
    let y = SWIMLANE_TOP;
    bands.forEach((band, bandIndex) => {
      band.top = y;
      const inBand = tasks.filter((task) => task.bandIndex === bandIndex);
      const slotHeights = [];
      for (const task of inBand) {
        const slot = task.firstIndex - band.firstIndex;
        task.slot = Math.max(0, slot);
        slotHeights[task.slot] = Math.max(
          slotHeights[task.slot] || 0,
          task.height + SWIMLANE_ROW_GAP,
        );
      }
      const slotTop = [];
      let acc = 0;
      for (let s = 0; s < slotHeights.length; s++) {
        slotTop[s] = acc;
        acc += slotHeights[s] || SWIMLANE_ROW_GAP;
      }
      for (const task of inBand) {
        let taskY = band.top + (slotTop[task.slot] || 0);
        const bottom = colBottom[task.laneIndex] || 0;
        if (taskY < bottom) taskY = bottom;
        task.y = taskY;
        colBottom[task.laneIndex] = taskY + task.height + SWIMLANE_ROW_GAP;
      }
      band.bottom = band.top + acc;
      y = band.bottom + SWIMLANE_BAND_GAP;
    });
    const startTask = orderedTasks[0] || null;
    const endTask = orderedTasks[orderedTasks.length - 1] || null;
    const lastBand = bands[bands.length - 1];
    const contentBottom = lastBand ? lastBand.bottom : SWIMLANE_TOP;
    const start = {
      x: startTask
        ? SWIMLANE_LANE_LEFT + startTask.laneIndex * SWIMLANE_COL_W + SWIMLANE_COL_W / 2
        : SWIMLANE_LANE_LEFT + SWIMLANE_COL_W / 2,
      y: SWIMLANE_START_Y,
    };
    const end = {
      x: endTask
        ? SWIMLANE_LANE_LEFT + endTask.laneIndex * SWIMLANE_COL_W + SWIMLANE_COL_W / 2
        : start.x,
      y: contentBottom + 40,
    };
    const worldWidth = SWIMLANE_LANE_LEFT + columns.length * SWIMLANE_COL_W + 16;
    const worldHeight = end.y + SWIMLANE_BOTTOM_PAD;
    return {
      columns,
      bands,
      tasks,
      edges: laneEdges,
      start,
      end,
      worldWidth,
      worldHeight,
      numbering,
      entries,
      laneLeft: SWIMLANE_LANE_LEFT,
      headerHeight: SWIMLANE_HEADER_H,
      columnWidth: SWIMLANE_COL_W,
      cardWidth: SWIMLANE_CARD_W,
      cardPad: SWIMLANE_CARD_PAD,
    };
  }

  // graph 目录五个文件共享一个聚合命名空间叶子（见 flatten.js 末尾的说明）。
  UI.panels = UI.panels || {};
  UI.panels.process = UI.panels.process || {};
  const graph = (UI.panels.process.graph = UI.panels.process.graph || {});
  Object.assign(graph, { buildSwimlane });
})(window.FlowLinkUI = window.FlowLinkUI || {});
