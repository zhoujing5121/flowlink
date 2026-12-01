/**
 * Process 数据模型：组视图推导、Flow 水合与落盘、步骤树工具。
 *
 * 职责边界：ensureProcessGroups 从 processFlow.steps 推导组视图（编号、分支
 * 徽标、扁平跨度 start/count、byId 全层级映射；无 processFlow 的旧数据退回
 * buildGroupsFromSteps 分组）；hydrateProcessFlow 从磁盘 Flow 水合录制项并在
 * 非分组形态下包一层组；persistProcessFlow 经 host.flow.updateSteps 校验落盘
 * 并同步派生视图（steps/stepDetails/processGroups/testFlowSteps）；其余是
 * 步骤树工具（locateGroup/stepIdsOf/clearDanglingBranchRefs/parentListForFlatId）
 * 与按页签分组（buildProcessTabGroups/buildTabGroupsForItem）。
 * 不负责：面板编排（panel.js）、组与步骤的编辑动作（editing.js）、场景与画布
 * （canvas/*）、Instruction 的字段编辑管线（panels/instruction，随 4.7 迁出）。
 * 主要使用方：panel.js、editing.js、recording/*（重录落盘、列表重绘）、
 * workspace/layout.js（结果页水合）、过渡期的 app.js（Instruction 与 AI 面板）。
 * 过渡期：ensureAssistantData 仍在 app.js（AI 面板域），经 legacy-global 引用；
 * rebuildItemTestFlow 的归宿随 panels/test（4.9）再评估。
 * @requires core.namespace, core.state, host.hostApi, workspace.stepFormat, panels.process.graph
 */

"use strict";

/* legacy-global: ensureAssistantData */
(function (UI) {
  const { appState } = UI.require(UI.core, "state", ["appState"]);
  const host = UI.require(UI, "host");
  const { processStepLabel, executableFlowSteps, ensureStepDetails, buildGroupsFromSteps, findGroupDeep } = UI.require(
    UI.workspace,
    "stepFormat",
    ["processStepLabel", "executableFlowSteps", "ensureStepDetails", "buildGroupsFromSteps", "findGroupDeep"],
  );
  const { numberingOf } = UI.require(UI.panels.process, "graph", ["numberingOf"]);

  function ensureProcessGroups(item) {
    if (Array.isArray(item?.processFlow?.steps)) {
      // 收集 condition 步骤（含嵌套 group），给作为其 true/false 目标步骤
      // 所属的组附加 branchEntries，供 Process 视图显示"该组何时被执行"的分支说明。
      const conditionSteps = [];
      const collectConditions = (steps) => {
        for (const step of steps || []) {
          if (step.kind === "group") collectConditions(step.steps);
          else if (step.kind === "condition") conditionSteps.push(step);
        }
      };
      collectConditions(item.processFlow.steps);
      // 步骤 id → 祖先组 id 链（直接父组 → … → 顶层组）：分支徽标按各级组卡
      // 显示「该组何时被执行」，嵌套下内层组卡同样能挂徽标。
      const groupChainByStepId = new Map();
      const walkChain = (list, chain) => {
        for (const step of list || []) {
          if (step?.kind === "group") walkChain(step.steps, [...chain, step.id]);
          else if (step?.id) groupChainByStepId.set(step.id, chain);
        }
      };
      walkChain(item.processFlow.steps, []);
      const branchEntriesOf = (groupId) =>
        conditionSteps
          .filter((step) => {
            for (const target of [step.trueStepId, step.falseStepId]) {
              const chain = target ? groupChainByStepId.get(target) : undefined;
              if (chain && chain.includes(groupId)) return true;
            }
            return false;
          })
          .map((step) => ({
            conditionLabel: step.label?.trim() || step.id,
            whenTrue: (groupChainByStepId.get(step.trueStepId) || []).includes(
              groupId,
            ),
          }));
      // 层级编号（01 / 01-01 / 01-01-01…）：numberingOf 按树位置派生，
      // Process/Instruction/Test 三处共用同一映射。
      const numbering = numberingOf(item.processFlow);
      const byId = new Map();
      const topLevelGroups = item.processFlow.steps.filter((s) => s.kind === "group");
      let leafCursor = 0;
      // 递归建组视图：start/count 对齐扁平叶序（Process 卡行区间/Instruction
      // 树渲染共用）；byId 覆盖全部层级（嵌套组卡查找），groups 挂子组视图。
      // cursor 推进规则：子组递归自推、直接叶步骤 +1——组级不得再整体累加，
      // 否则纯嵌套结构下后续顶层组的 start 会虚增「前面所有组的叶总数」，
      // 与 buildGraph 的扁平下标错位（g3/g4 卡行全落空的根因）。
      const buildView = (group, index, containerId) => {
        const flowSteps = group.steps || [];
        const start = leafCursor;
        const view = {
          id: group.id,
          name: group.label,
          label: group.label,
          index,
          start,
          count: 0,
          number: numbering.get(group.id) || String(index + 1).padStart(2, "0"),
          numbering,
          containerId: containerId || null,
          tab: flowSteps.find((step) => step.page?.index !== undefined)?.page?.index + 1 || 1,
          url: flowSteps.find((step) => step.pageUrl)?.pageUrl || item.url || "",
          targetSystem: group.targetSystem || "",
          flowSteps,
          branchEntries: branchEntriesOf(group.id),
          steps: flowSteps.map((step, stepIndex) =>
            processStepLabel(step, stepIndex, topLevelGroups),
          ),
          groups: [],
        };
        byId.set(group.id, view);
        let childIndex = 0;
        for (const step of flowSteps) {
          if (step?.kind === "group") view.groups.push(buildView(step, childIndex++, group.id));
          else leafCursor += 1;
        }
        view.count = leafCursor - start;
        return view;
      };
      const views = topLevelGroups.map((group, index) => buildView(group, index, null));
      views.byId = byId;
      return views;
    }
    // 无 processFlow 的录制项（重启后恢复、旧数据）：按标签页/URL 对真实步骤分组，
    // 组名来自实际页面（buildGroupsFromSteps），不再套用演示种子文本。
    ensureAssistantData(item);
    if (!item.processGroups) {
      item.processGroups = buildGroupsFromSteps(item.testFlowSteps || []);
    }
    let offset = 0;
    return item.processGroups.map((group, index) => {
      const view = {
        ...group,
        index,
        start: offset,
        number: String(index + 1).padStart(2, "0"),
        steps: item.steps.slice(offset, offset + group.count),
      };
      offset += group.count;
      return view;
    });
  }

  async function hydrateProcessFlow(item) {
    if (!item || item.processFlowLoaded || item.processFlowLoading) return false;
    // 宿主未注册时 host.flow.load 抛错，由下方 catch 转为 processFlowError
    //（原先无 preload 时静默 false——演示模式已删，宿主必然存在）。
    if (!item.recordingId || !item.flowFile) return false;
    item.processFlowLoading = true;
    try {
      const flow = await host.flow.load(item.flowFile);
      if (!flow?.steps?.length) throw new Error("Saved Flow has no executable steps.");
      let steps = flow.steps;
      if (!steps.every((step) => step.kind === "group")) {
        const groups = ensureProcessGroups(item);
        const total = executableFlowSteps(steps).length;
        const definitions =
          groups.reduce((sum, group) => sum + group.count, 0) === total && groups.length
            ? groups
            : [{ id: "group-recorded", name: "Recorded flow", count: total }];
        let offset = 0;
        steps = definitions.map((group, index) => {
          const count =
            index === definitions.length - 1
              ? steps.length - offset
              : Math.min(group.count, steps.length - offset);
          const value = {
            kind: "group",
            id: group.id || `group-recorded-${index + 1}`,
            label: group.name || `Group ${index + 1}`,
            steps: steps.slice(offset, offset + count),
          };
          offset += count;
          return value;
        });
        if (offset < flow.steps.length) {
          steps[steps.length - 1].steps.push(...flow.steps.slice(offset));
        }
      }
      item.processFlow = { ...flow, steps };
      item.processFlowLoaded = true;
      item.processFlowError = "";
      syncProcessFlowPresentation(item);
      return true;
    } catch (error) {
      item.processFlowError = error instanceof Error ? error.message : String(error);
      console.error("[process] Unable to load saved Flow:", error);
      return false;
    } finally {
      item.processFlowLoading = false;
    }
  }

  function syncProcessFlowPresentation(item) {
    const steps = executableFlowSteps(item.processFlow?.steps || []);
    item.steps = steps.map((step, index) => processStepLabel(step, index));
    item.stepDetails = steps.map((step) => ({
      type: step.kind,
      execution: step.execution === "manual" ? "manual" : "automated",
      target: step.target?.description || "",
      value: step.kind === "input" ? step.value : "",
      url: step.url || "",
      tab: (step.page?.index ?? 0) + 1,
    }));
    item.processGroups = ensureProcessGroups(item);
  }

  async function persistProcessFlow(item, taskCode = appState.currentFlow?.code || appState.activeFlowKey) {
    if (!item?.processFlow || !item.recordingId || !item.flowFile)
      throw new Error("Save this recording before editing its Process flow.");
    const flow = await host.flow.updateSteps({
      taskCode,
      recordingId: item.recordingId,
      steps: item.processFlow.steps,
    });
    item.processFlow = { ...item.processFlow, version: flow.version, steps: flow.steps };
    item.processFlowError = "";
    item.nodeUpdates = true;
    item.referenceVariablesLoaded = false;
    syncProcessFlowPresentation(item);
    rebuildItemTestFlow(item);
  }

  /**
   * 定位分组在其父列表中的位置（嵌套任意层级）：
   * 返回 { group, list, index, parent }（parent = 直接外层组，顶层为 null）。
   * @param {Array<object>} steps 步骤树（顶层列表）
   * @param {string} groupId 目标组 id
   * @returns {{ group: object, list: Array<object>, index: number, parent: object|null }|null}
   *   定位结果；找不到为 null
   */
  function locateGroup(steps, groupId) {
    const walk = (list, parent) => {
      for (let i = 0; i < (list || []).length; i++) {
        const step = list[i];
        if (step?.kind !== "group") continue;
        if (step.id === groupId) return { group: step, list, index: i, parent };
        const found = walk(step.steps, step);
        if (found) return found;
      }
      return null;
    };
    return walk(steps, null);
  }

  /**
   * 组内全部步骤 id（含嵌套组，不含组 id 本身）：删除组时计算受影响步骤集。
   * @param {{ steps?: Array<object> }} group 组步骤对象
   * @returns {Set<string>} 后代步骤 id 集合
   */
  function stepIdsOf(group) {
    const ids = new Set();
    const walk = (list) => {
      for (const step of list || []) {
        if (step?.kind === "group") walk(step.steps);
        else if (step?.id) ids.add(step.id);
      }
    };
    walk(group?.steps);
    return ids;
  }

  /**
   * 步骤级分支目标清理：指向被删步骤 id 的 trueStepId/falseStepId 改为缺省
   * （顺序继续），避免悬空引用（契约校验会拒绝保存悬空目标）。
   * @param {Array<object>} steps 步骤树（原地清理）
   * @param {Set<string>} removedIds 被删除的步骤/组 id 集合
   * @returns {void}
   */
  function clearDanglingBranchRefs(steps, removedIds) {
    if (!removedIds?.size) return;
    const clear = (list) => {
      for (const step of list || []) {
        if (step?.kind === "group") clear(step.steps);
        else if (step?.kind === "condition") {
          if (step.trueStepId && removedIds.has(step.trueStepId)) delete step.trueStepId;
          if (step.falseStepId && removedIds.has(step.falseStepId)) delete step.falseStepId;
        }
      }
    };
    clear(steps);
  }

  /**
   * flattenedStepId（l1/l2/step）→ 直接父列表与祖先组链（内层在前、顶层在后）。
   * 返回 { list, chain }；找不到返回 null。
   * @param {Array<object>} steps 步骤树（顶层列表）
   * @param {string} flattenedStepId 展平步骤 id
   * @returns {{ list: Array<object>, chain: Array<object> }|null} 父列表与祖先链
   */
  function parentListForFlatId(steps, flattenedStepId) {
    const segments = String(flattenedStepId || "").split("/");
    segments.pop();
    let list = steps;
    const chain = [];
    for (const groupId of segments) {
      const next = list.find((s) => s?.kind === "group" && s.id === groupId);
      if (!next) return null;
      chain.push(next);
      list = next.steps;
    }
    return { list, chain };
  }

  function buildProcessTabGroups(flowSteps, texts) {
    const groups = [];
    let currentTab = null,
      currentUrl = null,
      current = null;
    const urlsByTab = new Map();
    for (let index = 0; index < texts.length; index++) {
      const step = flowSteps[index] || {};
      const tab = (step.page?.index ?? 0) + 1;
      if ((step.kind === "navigate" || step.kind === "openTab") && step.url)
        urlsByTab.set(tab, step.url);
      const url = urlsByTab.get(tab) || "";
      const key = tab + "\n" + url;
      if (!current || tab !== currentTab || url !== currentUrl) {
        if (current && current.count) groups.push(current);
        currentTab = tab;
        currentUrl = url;
        current = {
          id: "group-" + ++appState.processGroupSequence,
          name: url
            ? `Tab ${tab} · ${url.replace(/^https?:\/\//, "").replace(/\/$/, "")}`
            : `Tab ${tab}`,
          count: 0,
          tab,
          url,
        };
      }
      current.count++;
    }
    if (current && current.count) groups.push(current);
    return groups.length
      ? groups
      : [
          {
            id: "group-" + ++appState.processGroupSequence,
            name: "Tab 1",
            count: texts.length,
            tab: 1,
          },
        ];
  }

  function buildTabGroupsForItem(item) {
    ensureStepDetails(item);
    const groups = [];
    let currentTab = null,
      currentUrl = null,
      current = null;
    const urlsByTab = new Map();
    item.steps.forEach((text, index) => {
      const detail = item.stepDetails[index] || {};
      let tab = Number(detail.tab) || 1;
      if (!tab && /^\[Tab (\d+)\]/.test(text))
        tab = Number(text.match(/^\[Tab (\d+)\]/)[1]);
      if (detail.url) urlsByTab.set(tab, detail.url);
      const url =
        urlsByTab.get(tab) ||
        detail.url ||
        item.recordingStartUrls?.[tab] ||
        item.url ||
        "";
      if (!current || tab !== currentTab || url !== currentUrl) {
        if (current && current.count) groups.push(current);
        currentTab = tab;
        currentUrl = url;
        current = {
          id: "group-" + ++appState.processGroupSequence,
          name: url
            ? `Tab ${tab} · ${url.replace(/^https?:\/\//, "").replace(/\/$/, "")}`
            : `Tab ${tab}`,
          count: 0,
          tab,
          url,
        };
      }
      current.count++;
    });
    return groups.length
      ? groups
      : [
          {
            id: "group-" + ++appState.processGroupSequence,
            name: "Tab 1",
            count: 0,
            tab: 1,
          },
        ];
  }

  async function rebuildItemTestFlow(item) {
    if (!item) return;
    if (item.processFlow?.steps) {
      item.testFlowSteps = executableFlowSteps(item.processFlow.steps);
      item.testResults = item.testFlowSteps.map(() => ({ status: "pending" }));
      return;
    }
    // 界面草稿尚未发生变化时，优先使用已持久化的 Flow 文件。
    if (item.flowFile && !item.nodeUpdates) {
      try {
        const flow = await host.flow.load(item.flowFile);
        if (flow) {
          item.testFlowSteps = (flow.steps || []).map((step) => step);
          item.testResults = item.testFlowSteps.map(() => ({
            status: "pending",
          }));
          return;
        }
      } catch {}
    }
    // 不再从界面草稿伪重建测试流：该路径把「目标」降级为单一 text 候选，
    // 破坏录制证据链（docs/archive/plan-instruction-revamp.md §2）。演示/草稿条目
    // 的 Test 列表退回本地文本行展示。
    item.testFlowSteps = [];
    item.testResults = [];
  }

  // Process 域的模块叶子；目录级命名空间 UI.panels.process 由 graph 模块创建。
  UI.panels.process.model = {
    ensureProcessGroups,
    hydrateProcessFlow,
    syncProcessFlowPresentation,
    persistProcessFlow,
    locateGroup,
    stepIdsOf,
    clearDanglingBranchRefs,
    parentListForFlatId,
    buildProcessTabGroups,
    buildTabGroupsForItem,
    rebuildItemTestFlow,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
