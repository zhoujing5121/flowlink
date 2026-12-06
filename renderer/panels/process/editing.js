/**
 * Process 编辑动作：组的增删改移/并入下一组、组 targetSystem 标签编辑。
 *
 * 职责边界：每个动作改 processFlow.steps（或无 Flow 的草稿条目的派生
 * processGroups）后经 persistProcessFlow 走 flow:updateSteps 的完整校验落盘，
 * 失败原地回滚并提示；01/02 编号是 ensureProcessGroups 的派生值，保存后
 * 重渲染自动重算。beginGroupSystemEdit 是组卡头 targetSystem 标签的行内
 * 编辑（chip → input → Enter/失焦提交、Esc 取消）。
 * 不负责：画布事件接线与菜单（panel.js）、Instruction 的字段编辑管线
 * （panels/instruction，随 4.7 迁出；本模块只在落盘前调用它的
 * flushInstructionEdits 冲刷未保存编辑）。
 * 主要使用方：panel.js（画布菜单与操作条）、shared-ui/step-editor.js
 * （Instruction 的系统标签 chip，经命名空间在调用期取用）。
 * 过渡期：flushInstructionEdits 仍在 app.js（随 4.7 迁 panels/instruction），
 * 经 legacy-global 引用。
 * @requires core.namespace, panels.process.model, sharedUi.dialogs, sharedUi.notifications, workspace.layout, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { showProcessGroupDialog, confirmWorkspaceAction, showWorkspaceNotice } = UI.require(
    UI.sharedUi,
    "dialogs",
    ["showProcessGroupDialog", "confirmWorkspaceAction", "showWorkspaceNotice"],
  );
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { executableFlowSteps, findGroupDeep } = UI.require(UI.workspace, "stepFormat", [
    "executableFlowSteps",
    "findGroupDeep",
  ]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const {
    locateGroup,
    stepIdsOf,
    clearDanglingBranchRefs,
    persistProcessFlow,
    ensureProcessGroups,
    buildTabGroupsForItem,
    rebuildItemTestFlow,
  } = UI.require(UI.panels.process, "model", [
    "locateGroup",
    "stepIdsOf",
    "clearDanglingBranchRefs",
    "persistProcessFlow",
    "ensureProcessGroups",
    "buildTabGroupsForItem",
    "rebuildItemTestFlow",
  ]);

  /**
   * 组卡头 targetSystem 标签编辑：chip → 行内输入 → Enter/失焦提交（Esc 取消）。
   * 提交走 saveGroupTargetSystem（flow:updateSteps 校验落盘，失败原地回滚）。
   * @param {HTMLElement} chip 标签 chip 元素（data-instruction-system 挂组 id）
   * @param {object} item 录制项
   * @param {string} groupId 组 id
   * @returns {void}
   */
  function beginGroupSystemEdit(chip, item, groupId) {
    if (!groupId || chip.querySelector("input")) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "instruction-group-system-input";
    input.value = item.processFlow ? findGroupDeep(item.processFlow.steps, groupId)?.targetSystem || "" : "";
    input.placeholder = "目标系统（留空清除）";
    chip.replaceChildren(input);
    input.focus();
    input.select();
    let done = false;
    /**
     * 提交/取消的统一出口：done 防重入（Enter 后紧跟的 blur 不会二次提交）。
     * @param {boolean} apply true 提交新值，false 取消还原
     * @returns {void}
     */
    const commit = (apply) => {
      if (done) return;
      done = true;
      const value = input.value;
      restoreChipText(chip, value, apply === false);
      if (apply === false) return;
      void saveGroupTargetSystem(item, groupId, value, chip);
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        commit(false);
      }
    });
    input.addEventListener("blur", () => commit(true));
  }

  /**
   * chip 文案恢复：提交后写新值，取消时还原旧值；空值显示「＋ 系统」占位。
   * @param {HTMLElement} chip 标签 chip 元素
   * @param {string} value 提交的输入值
   * @param {boolean} cancelled 是否取消（true 时还原 chip 上的旧值）
   * @returns {void}
   */
  function restoreChipText(chip, value, cancelled) {
    const previous = chip.dataset.systemValue || "";
    const next = cancelled ? previous : value.trim();
    chip.dataset.systemValue = next;
    chip.textContent = next || "＋ 系统";
    chip.classList.toggle("empty", !next);
    chip.title = next ? "目标系统（点击编辑）" : "设置目标系统标签（可选）";
  }

  /**
   * targetSystem 落盘：改组对象 → persistProcessFlow（strict 契约校验）；
   * 失败回滚原值并提示。空串 = 清除标签。
   * @param {object} item 录制项
   * @param {string} groupId 组 id
   * @param {string} value 输入值（trim 后空 = 清除）
   * @param {HTMLElement} chip 标签 chip（成功/回滚后恢复文案）
   * @returns {Promise<void>}
   */
  async function saveGroupTargetSystem(item, groupId, value, chip) {
    const group = findGroupDeep(item.processFlow?.steps || [], groupId);
    if (!group) return;
    const trimmed = value.trim();
    const before = group.targetSystem;
    if (trimmed) group.targetSystem = trimmed;
    else delete group.targetSystem;
    try {
      await UI.panels.instruction.instructionPersist.flushInstructionEdits(item);
      await persistProcessFlow(item);
      chip.dataset.systemValue = trimmed;
      showFlowlinkNotice(trimmed ? `目标系统标签已保存：${trimmed}` : "目标系统标签已清除");
    } catch (error) {
      if (before === undefined) delete group.targetSystem;
      else group.targetSystem = before;
      restoreChipText(chip, String(before ?? ""), false);
      showFlowlinkNotice(
        "保存目标系统标签失败：" + (error instanceof Error ? error.message : String(error)),
        "warn",
      );
    }
  }

  /**
   * 在指定组之后插入空组（确认对话框取名），落盘失败回滚并显示错误。
   * @param {object} item 录制项
   * @param {string} groupId 锚点组 id（新组插到它后面）
   * @returns {Promise<void>}
   */
  async function addProcessGroupAfter(item, groupId) {
    const steps = item.processFlow?.steps || [];
    const located = locateGroup(steps, groupId);
    if (!located) return;
    const label = await showProcessGroupDialog({
      title: "New group",
      name: `Group ${steps.length + 1}`,
    });
    if (!label) return;
    const group = {
      kind: "group",
      id: `group_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      label,
      steps: [],
    };
    located.list.splice(located.index + 1, 0, group);
    item.selectedGroup = group.id;
    try {
      await persistProcessFlow(item);
      renderSummaryWorkspace();
    } catch (error) {
      item.processFlowError = error instanceof Error ? error.message : String(error);
      renderSummaryWorkspace();
    }
  }

  /**
   * 删除组（嵌套组连带删除、分支目标降级为顺序继续），真实 Flow 走
   * persistProcessFlow 校验落盘；无 Flow 的草稿条目直接改派生视图数组。
   * 契约：删除后 Flow 仍须至少保留一个可执行步骤。
   * @param {object} item 录制项
   * @param {string} groupId 目标组 id
   * @returns {Promise<void>}
   */
  async function deleteProcessGroup(item, groupId) {
    if (item.processFlow) {
      const steps = item.processFlow.steps;
      const located = locateGroup(steps, groupId);
      if (!located) return;
      const { group, list, index } = located;
      const descendantStepIds = stepIdsOf(group);
      const nestedGroupCount = (function count(list) {
        let n = 0;
        for (const step of list || []) {
          if (step?.kind !== "group") continue;
          n += 1 + count(step.steps);
        }
        return n;
      })(group.steps);
      // 契约：删除后 Flow 仍须至少保留一个可执行步骤。
      if (executableFlowSteps(steps).length - descendantStepIds.size < 1) {
        await showWorkspaceNotice("A Flow must keep at least one step.");
        return;
      }
      if (
        !(await confirmWorkspaceAction(
          nestedGroupCount > 0
            ? `Delete group “${group.label}”? It contains ${descendantStepIds.size} step(s) in ${nestedGroupCount} nested group(s); all of them will be deleted together and affected branches will fall back to sequential continuation.`
            : `Delete group “${group.label}” and its ${descendantStepIds.size} step(s)? Branches pointing into it will fall back to sequential continuation.`,
        ))
      )
        return;
      const removedIds = new Set(descendantStepIds);
      removedIds.add(group.id);
      list.splice(index, 1);
      // 删空组连带：删除后外层组若变空（仅剩该子组），一并移除。
      if (located.parent && !located.parent.steps.length) {
        const parentLocated = locateGroup(steps, located.parent.id);
        if (parentLocated) {
          parentLocated.list.splice(parentLocated.index, 1);
          removedIds.add(located.parent.id);
        }
      }
      clearDanglingBranchRefs(steps, removedIds);
      item.selectedGroup = null;
      try {
        await persistProcessFlow(item);
        renderSummaryWorkspace();
      } catch (error) {
        item.processFlowError = error instanceof Error ? error.message : String(error);
        renderSummaryWorkspace();
      }
      return;
    }
    const group = ensureProcessGroups(item).find((g) => g.id === groupId);
    if (!group) return;
    if (
      !(await confirmWorkspaceAction(
        `Delete node ${group.number} and all its steps?`,
      ))
    )
      return;
    item.steps.splice(group.start, group.count);
    item.stepDetails?.splice(group.start, group.count);
    const screenshots = item.media?.screenshots || [];
    if (screenshots.length) {
      screenshots.splice(group.start, group.count);
      screenshots.forEach((s, i) => {
        s.name = `Screenshot-${String(i + 1).padStart(2, "0")}.png`;
      });
    }
    item.processGroups = buildTabGroupsForItem(item);
    item.selectedGroup = null;
    item.nodeUpdates = true;
    rebuildItemTestFlow(item);
    renderSummaryWorkspace();
  }

  /**
   * 组重命名（确认对话框），走校验落盘；失败回滚（重渲染读派生视图，
   * 未落盘的改动在下次水合时丢弃）。
   * @param {object} item 录制项
   * @param {string} groupId 目标组 id
   * @returns {Promise<void>}
   */
  async function renameProcessGroup(item, groupId) {
    const group = findGroupDeep(item.processFlow?.steps || [], groupId);
    if (!group) return;
    const label = await showProcessGroupDialog({
      title: "Rename group",
      name: group.label,
    });
    if (!label || label === group.label) return;
    group.label = label;
    try {
      await persistProcessFlow(item);
    } catch (error) {
      item.processFlowError = error instanceof Error ? error.message : String(error);
    }
    renderSummaryWorkspace();
  }

  /**
   * 组上移/下移：在同级兄弟间换位（嵌套组在其父列表内移动，顶层在根列表内），
   * 跳过夹在中间的裸步骤（保持旧顶层换位语义），走校验落盘。
   * @param {object} item 录制项
   * @param {string} groupId 目标组 id
   * @param {"up"|"down"} direction 移动方向
   * @returns {Promise<void>}
   */
  async function moveProcessGroup(item, groupId, direction) {
    const steps = item.processFlow?.steps || [];
    const located = locateGroup(steps, groupId);
    if (!located) return;
    const { list, index } = located;
    // 与相邻的分组兄弟换位（跳过夹在中间的裸步骤，保持旧顶层换位语义）。
    let swapWith = direction === "up" ? index - 1 : index + 1;
    while (swapWith >= 0 && swapWith < list.length && list[swapWith]?.kind !== "group")
      swapWith += direction === "up" ? -1 : 1;
    if (swapWith < 0 || swapWith >= list.length) return;
    [list[index], list[swapWith]] = [list[swapWith], list[index]];
    item.selectedGroup = groupId;
    try {
      await persistProcessFlow(item);
    } catch (error) {
      item.processFlowError = error instanceof Error ? error.message : String(error);
    }
    renderSummaryWorkspace();
  }

  /**
   * 并入下一组：兄弟组拼接（当前组在前），走确认对话框与校验落盘。
   * 契约已放宽：condition 可位于组内任意位置，尾置 condition 的组并入
   * 下一组同样合法（分支目标是步骤 id，不随组结构变化悬空）。
   * @param {object} item 录制项
   * @param {string} groupId 被并入的组 id（保留下一组的名称）
   * @returns {Promise<void>}
   */
  async function mergeProcessGroupIntoNext(item, groupId) {
    const steps = item.processFlow?.steps || [];
    const groups = steps.filter((step) => step.kind === "group");
    const position = groups.findIndex((group) => group.id === groupId);
    if (position < 0 || position >= groups.length - 1) return;
    const current = groups[position];
    const next = groups[position + 1];
    if (
      !(await confirmWorkspaceAction(
        `Merge “${current.label}” into “${next.label}”? The merged group keeps the name “${next.label}”.`,
      ))
    )
      return;
    next.steps = [...current.steps, ...next.steps];
    steps.splice(steps.indexOf(current), 1);
    item.selectedGroup = next.id;
    try {
      await persistProcessFlow(item);
    } catch (error) {
      item.processFlowError = error instanceof Error ? error.message : String(error);
    }
    renderSummaryWorkspace();
  }

  // Process 域的模块叶子；shared-ui/step-editor 在调用期经命名空间取用
  // beginGroupSystemEdit（step-editor 先于本模块加载）。
  UI.panels.process.editing = {
    beginGroupSystemEdit,
    saveGroupTargetSystem,
    addProcessGroupAfter,
    deleteProcessGroup,
    renameProcessGroup,
    moveProcessGroup,
    mergeProcessGroupIntoNext,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
