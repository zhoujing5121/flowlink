/**
 * 步骤编辑器：手动步骤对话框（showManualStepEditor）与 Instruction 面板的编辑事件（bindStepEditor）。
 *
 * 职责边界：被 Process 与 Instruction 两个面板共用的编辑界面，因此放在 shared-ui；
 * 只负责表单与事件到编辑管线的转接，编辑管线本身（字段应用、落盘、回滚）在
 * panels/instruction 与 panels/process。管线函数经命名空间在调用期取用
 * （本模块先于 workspace、recording 与 panels 加载，见 design D5 补充的循环依赖约定）。
 * 主要使用方：panels/process（组内加步骤、画布编辑事件）、panels/instruction（插入步骤）。
 * @requires core.namespace, core.dom, core.state
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate, escapeHTML } = UI.require(UI.core, "dom", ["byId", "rowTemplate", "escapeHTML"]);
  const { currentAssistantItem } = UI.require(UI.core, "state", ["currentAssistantItem"]);
  // 先加载方持有后加载方的命名空间根（design D5 补充的循环依赖约定）：
  // workspace（stepFormat/layout）、recording（groupRecording）、panels.instruction 的
  // 字段管线与持久化、panels.process.model / editing 在调用期才解析。
  const workspaceModules = UI.workspace = UI.workspace || {};
  const recordingModules = UI.recording = UI.recording || {};
  const panels = UI.panels = UI.panels || {};

  /**
   * Instruction 面板的唯一编辑事件绑定：输入 → 更新 processFlow.steps 内的步骤对象
   * → 防抖 500ms 经 persistProcessFlow(flow:updateSteps) 落盘；失败回滚并内联报错。
   * 面板级委托（oninput/onchange/click）挂在 #summaryResultPanel 上，重复赋值会
   * 互相覆盖而非叠加；click 委托用 dataset 标记防重复注册。
   * @returns {void}
   */
  function bindStepEditor() {
    const panel = byId("summaryResultPanel");
    if (!panel) return;
    panel.oninput = (e) => {
      const input = e.target.closest("[data-step-field]");
      if (input) panels.instruction.instructionFields.applyInstructionFieldEdit(input);
    };
    panel.onchange = (e) => {
      const input = e.target.closest("[data-step-field]");
      if (!input) return;
      panels.instruction.instructionFields.applyInstructionFieldEdit(input);
      const field = input.dataset.stepField;
      const row = input.closest(".instruction-step");
      const item = currentAssistantItem();
      if (!row || !item) return;
      if (field === "assertionKind") {
        // 只切换可见性，不整格重渲染：value/count 缺期望值时保持用户的选择，
        // 等期望值补齐后 rebuildStepAssertion 才写入 step.assertion。
        const kind = input.value;
        const equalsLabel = row
          .querySelector('[data-step-field="assertionEquals"]')
          ?.closest("label");
        if (equalsLabel)
          equalsLabel.hidden = !["text", "value", "count"].includes(kind);
        const containsLabel = row
          .querySelector('[data-step-field="assertionContains"]')
          ?.closest("label");
        if (containsLabel) containsLabel.hidden = kind !== "text";
        if (
          (kind === "value" || kind === "count") &&
          !String(panels.instruction.instructionFields.instructionInputValue(row, "assertionEquals") ?? "").trim()
        )
          panels.instruction.instructionFields.showInstructionRowError(row, "该断言需要填写期望值后才能保存。");
        return;
      }
      if (
        ["waitCondition", "prop", "expectKind", "execution", "targetRef"].includes(
          field,
        )
      ) {
        const fields = row.querySelector(".step-detail-fields");
        if (fields?.dataset.built) {
          const found = panels.instruction.instructionPersist.instructionStepEntry(item, row.dataset.stepIndex);
          if (found)
            panels.instruction.instructionPanel.renderInstructionDrawer(fields, item, found.entry, found.flat);
        }
      }
    };
    if (!panel.dataset.instructionExpandBound) {
      panel.addEventListener("click", (e) => {
        const menuButton = e.target.closest(".instruction-step-menu");
        if (menuButton) {
          panels.instruction.instructionPanel.openInstructionStepMenu(menuButton);
          return;
        }
        const rerecord = e.target.closest("[data-instruction-rerecord]");
        if (rerecord) {
          const item = currentAssistantItem();
          const groupId = rerecord.dataset.instructionRerecord;
          if (item && groupId) {
            void panels.instruction.instructionPersist.flushInstructionEdits(item); // 重录按磁盘 Flow 回放前缀，先落盘编辑
            void recordingModules.groupRecording.beginGroupRecording(item, groupId, "replace");
          }
          return;
        }
        const item = currentAssistantItem();
        const textEl = e.target.closest(".step-row-text");
        if (textEl && item) {
          const row = textEl.closest(".instruction-step");
          const found = row
            ? panels.instruction.instructionPersist.instructionStepEntry(item, row.dataset.stepIndex)
            : null;
          if (found && panels.instruction.instructionPersist.instructionEditable(item))
            panels.instruction.instructionPanel.beginInlineLabelEdit(row, item, found.entry);
          return;
        }
        const systemChip = e.target.closest("[data-instruction-system]");
        if (systemChip && item) {
          if (panels.instruction.instructionPersist.instructionEditable(item))
            panels.process.editing.beginGroupSystemEdit(systemChip, item, systemChip.dataset.instructionSystem);
          return;
        }
        const button = e.target.closest("[data-instruction-expand]");
        if (!button || !item) return;
        const id = button.dataset.instructionExpand,
          expanded = button.getAttribute("aria-expanded") !== "true";
        item.instructionExpanded ??= [];
        item.instructionExpanded = item.instructionExpanded.filter(
          (value) => value !== id,
        );
        if (expanded) item.instructionExpanded.push(id);
        button.setAttribute("aria-expanded", String(expanded));
        button.querySelector("span").textContent = expanded
          ? "Collapse"
          : "Expand";
        const groupSection = button.closest(".steps-group");
        // 内层组卡：Expand/Collapse 同时揭示/收起其内容（行与更深组卡）。
        if (groupSection?.classList.contains("nested-group"))
          groupSection.classList.toggle("is-collapsed", !expanded);
        groupSection
          .querySelectorAll(".instruction-step")
          .forEach((row) => {
            const fields = row.querySelector("[data-group-details]");
            fields.hidden = !expanded;
            if (expanded && !fields.dataset.built) {
              const found = panels.instruction.instructionPersist.instructionStepEntry(item, row.dataset.stepIndex);
              if (found)
                panels.instruction.instructionPanel.renderInstructionDrawer(fields, item, found.entry, found.flat);
            }
          });
      });
      panel.dataset.instructionExpandBound = "true";
    }
  }

  /**
   * 手动步骤对话框（组内加步骤 / 插入步骤）：表单按步骤类型显隐字段；元素类步骤
   * 只能引用同 Flow 已录制的 ElementRef，script 类型刻意不提供（回放安全边界，
   * 见架构文档编辑器范围）。校验失败内联报错并保留输入；落盘失败回滚步骤与
   * 本次新增变量，磁盘 Flow 不变。
   * @param {object} item 聚焦的录制项（其 processFlow 为编辑目标）
   * @param {string} groupId 目标组 id（可在嵌套组内）
   * @param {number} [insertAtIndex] 插入位置；缺省追加到组尾
   * @returns {void}
   */
  function showManualStepEditor(item, groupId, insertAtIndex) {
    const group = workspaceModules.stepFormat.findGroupDeep(item.processFlow?.steps || [], groupId);
    if (!group) return;
    // 契约已放宽：condition 可位于组内任意位置，无需钳位/拒绝插入。
    const dialog = rowTemplate("processStepEditorTemplate").cloneNode(true);
    dialog.querySelector("[data-step-editor-title]").textContent =
      insertAtIndex === undefined
        ? `Add step to ${group.label}`
        : `Insert step into ${group.label}`;
    const form = dialog.querySelector("form");
    const groups = item.processFlow.steps.filter((step) => step.kind === "group");
    // 分支目标 = 同 Flow 内任意已存在步骤（缺省 = 顺序继续）。
    const stepOptions = workspaceModules.stepFormat.executableFlowSteps(item.processFlow.steps)
      .map(
        (step) =>
        `<option value="${escapeHTML(step.id)}">${escapeHTML(
            (step.label?.trim() || step.id) + "（" + step.kind + "）",
          )}</option>`,
      )
      .join("");
    const targetReferences = workspaceModules.stepFormat.executableFlowSteps(item.processFlow.steps)
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => step.target)
      .map(({ step, index }) => ({
        index,
        label: `${step.kind} · ${step.target.description || step.id}`,
      }));
    const hasElementRefs = targetReferences.length > 0;
    // 上下文限定：元素类步骤只有在该 Flow 已有可复用的 ElementRef 时才提供；
    // script 步骤刻意不出现在 UI（回放安全边界，见架构文档编辑器范围）。
    const kinds = [
      "navigate", "key", "scroll", "wait", "openTab", "switchTab",
      "closeTab", "dialog",
      ...(hasElementRefs
        ? ["click", "input", "select", "hover", "upload", "extract", "assert", "condition"]
        : []),
    ];
    form.elements.kind.innerHTML = kinds
      .map((kind) => `<option value="${kind}">${kind}</option>`)
      .join("");
    form.elements.targetRef.insertAdjacentHTML(
      "beforeend",
      targetReferences
        .map((target) => `<option value="${target.index}">${escapeHTML(target.label)}</option>`)
        .join(""),
    );
    form.elements.trueStepId.insertAdjacentHTML("beforeend", stepOptions);
    form.elements.falseStepId.insertAdjacentHTML("beforeend", stepOptions);
    if (!hasElementRefs)
      form.elements.waitCondition.querySelector('option[value="element"]')?.remove();

    document.body.appendChild(dialog);
    dialog.showModal();

    const errorLabel = dialog.querySelector(".process-step-error");
    /**
     * 对话框内联报错；不清除旧文案——对话框随成功关闭移除，失败时用户改后重试。
     * @param {string} message 错误文案
     * @returns {void}
     */
    const showError = (message) => {
      errorLabel.hidden = false;
      errorLabel.textContent = message;
    };
    const secretField = form.elements.secret;
    form.elements.targetRef.onchange = () => {
      const choice = form.elements.targetRef.value;
      const selected = choice ? targetReferences[Number(choice)]?.step.target : undefined;
      const isPassword = selected?.observed?.attributes?.type?.toLowerCase() === "password";
      if (isPassword) secretField.checked = true;
      secretField.disabled = isPassword;
    };
    // 只显示当前 kind 真正用到的字段：全部铺开会让 17 种步骤共享一张巨型表单。
    const fieldsByKind = {
      navigate: ["url"],
      openTab: ["url"],
      key: ["key", "targetRef"],
      scroll: ["deltaY", "targetRef"],
      wait: ["waitCondition", "ms", "prompt", "targetRef"],
      switchTab: ["tabIndex"],
      closeTab: ["tabIndex"],
      dialog: ["dialogAction"],
      click: ["targetRef"],
      hover: ["targetRef"],
      upload: ["targetRef"],
      extract: ["targetRef", "extra"],
      input: ["targetRef", "value", "secret", "variableName"],
      select: ["targetRef", "value"],
      assert: ["targetRef", "assertionKind", "expected"],
      condition: ["targetRef", "assertionKind", "expected", "trueStepId", "falseStepId"],
    };
    /**
     * 按 kind 与 wait/assert 子条件显隐表单字段：只显示当前 kind 真正用到的字段，
     * 全部铺开会让 17 种步骤共享一张巨型表单；kind、waitCondition、
     * assertionKind 的变化都走这里。
     * @returns {void}
     */
    const updateFields = () => {
      const kind = form.elements.kind.value;
      const visible = new Set(["kind", "label", "execution", ...(fieldsByKind[kind] || [])]);
      // wait/assert/condition 有各自的执行语义，manual 标记对它们无意义。
      if (["wait", "assert", "condition"].includes(kind)) visible.delete("execution");
      if (kind === "wait") {
        const condition = form.elements.waitCondition.value;
        if (condition !== "timeout") visible.delete("ms");
        if (condition !== "userOperation") visible.delete("prompt");
        if (condition !== "element") visible.delete("targetRef");
      }
      if (kind === "assert" || kind === "condition") {
        if (!["text", "value", "count"].includes(form.elements.assertionKind.value))
          visible.delete("expected");
      }
      dialog.querySelectorAll("[data-field]").forEach((row) => {
        row.hidden = !visible.has(row.dataset.field);
      });
    };
    form.elements.kind.onchange = updateFields;
    form.elements.waitCondition.onchange = updateFields;
    form.elements.assertionKind.onchange = updateFields;
    updateFields();
    /**
     * 关闭并移除对话框：取消路径（Esc/Cancel）与提交成功共用，不区分结果。
     * @returns {void}
     */
    const close = () => {
      dialog.close();
      dialog.remove();
    };
    dialog.oncancel = (event) => {
      event.preventDefault();
      close();
    };
    dialog.querySelector("[data-step-cancel]").onclick = close;
    form.onsubmit = async (event) => {
      event.preventDefault();
      // Instruction 抽屉可能有防抖中的编辑：先落盘，避免本表单的失败回滚波及它们。
      await panels.instruction.instructionPersist.flushInstructionEdits(item);
      const values = form.elements;
      const kind = values.kind.value;
      const page = group.steps.at(-1)?.page;
      const manualExecution =
        values.execution.value === "manual" &&
        !["wait", "assert", "condition"].includes(kind);
      const step = {
        id: `manual_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        ...(values.label.value.trim() ? { label: values.label.value.trim() } : {}),
        ...(manualExecution ? { execution: "manual" } : {}),
        ...(page ? { page: structuredClone(page) } : {}),
        kind,
      };
      const targetChoice = values.targetRef.value;
      const selectedTarget = targetChoice
        ? targetReferences[Number(targetChoice)]?.step.target
        : undefined;
      const target = selectedTarget ? structuredClone(selectedTarget) : undefined;
      const secretInput =
        values.secret.checked ||
        target?.observed?.attributes?.type?.toLowerCase() === "password";
      const requiredTarget = ["click", "input", "select", "hover", "upload", "extract", "assert", "condition"].includes(kind) ||
        (kind === "wait" && values.waitCondition.value === "element");
      if (requiredTarget && !target) {
        showError("Select an element observed in a recorded step.");
        return;
      }
      if (target) step.target = target;
      if (kind === "navigate" || kind === "openTab") {
        const url = values.url.value.trim();
        if (kind === "navigate" && !url) {
          showError("A URL is required for navigation.");
          return;
        }
        if (url) step.url = url;
      }
      if (kind === "input" || kind === "select") {
        if (!values.value.value && kind === "input") {
          showError("Enter the value to parameterize.");
          return;
        }
        if (kind === "input") {
          const name = values.variableName.value.trim() || workspaceModules.stepFormat.nextFlowVariableName(item.processFlow, "input");
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
              (item.processFlow.variables || []).some((variable) => variable.name === name)) {
            showError("Use an unused variable identifier.");
            return;
          }
          const secret = secretInput;
          item.processFlow.variables ||= [];
          item.processFlow.variables.push({
            name,
            type: secret ? "secret" : "string",
            ...(secret ? {} : { defaultValue: values.value.value }),
            secret,
            source: "input",
          });
          step.value = `{{${name}}}`;
          step.clear = true;
        } else {
          step.value = values.value.value;
        }
      }
      if (kind === "key") {
        if (!values.key.value) {
          showError("Enter a key to press.");
          return;
        }
        step.key = values.key.value;
      }
      if (kind === "wait") {
        step.condition = values.waitCondition.value;
        if (step.condition === "timeout") step.ms = Number(values.ms.value);
        if (step.condition === "userOperation") step.prompt = values.prompt.value;
      }
      if (kind === "assert" || kind === "condition") {
        const assertionKind = values.assertionKind.value;
        const expected = values.expected.value;
        if (assertionKind === "text") {
          step.assertion = expected ? { kind: "text", equals: expected } : { kind: "text", contains: "" };
          if (!expected) {
            showError("Enter expected text.");
            return;
          }
        } else if (assertionKind === "value") {
          if (!expected) {
            showError("Enter the expected value.");
            return;
          }
          step.assertion = { kind: "value", equals: expected };
        } else if (assertionKind === "count") {
          const count = Number(expected);
          if (!Number.isInteger(count) || count < 0) {
            showError("Enter a non-negative integer count.");
            return;
          }
          step.assertion = { kind: "count", equals: count };
        } else {
          step.assertion = { kind: assertionKind };
        }
        if (kind === "condition") {
          if (values.trueStepId.value) step.trueStepId = values.trueStepId.value;
          if (values.falseStepId.value) step.falseStepId = values.falseStepId.value;
        }
      }
      if (kind === "switchTab") step.index = Number(values.tabIndex.value);
      if (kind === "closeTab" && values.tabIndex.value !== "") step.index = Number(values.tabIndex.value);
      if (kind === "dialog") step.action = values.dialogAction.value;
      if (kind === "scroll") step.delta = { x: 0, y: Number(values.deltaY.value) };
      if (kind === "upload") {
        const name = workspaceModules.stepFormat.nextFlowVariableName(item.processFlow, "file");
        item.processFlow.variables ||= [];
        item.processFlow.variables.push({ name, type: "file", secret: false, source: "input" });
        step.files = [`{{${name}}}`];
      }
      if (kind === "extract") {
        const name = values.extra.value.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          showError("Enter a valid extraction variable name.");
          return;
        }
        step.into = name;
        step.prop = "text";
      }
      // flow:updateSteps 的契约错误在对话框内联展示：先记录本地长度再提交，
      // 失败时回滚步骤与变量，磁盘 Flow 未变，用户输入原地保留可改后重试。
      const variablesBefore = item.processFlow.variables?.length ?? 0;
      const insertAt = group.steps.at(-1)?.kind === "condition"
        ? Math.min(insertAtIndex ?? group.steps.length, group.steps.length - 1)
        : insertAtIndex ?? group.steps.length;
      group.steps.splice(insertAt, 0, step);
      try {
        await panels.process.model.persistProcessFlow(item);
        close();
        workspaceModules.layout.renderSummaryWorkspace();
      } catch (error) {
        group.steps.splice(insertAt, 1);
        if (item.processFlow.variables && item.processFlow.variables.length > variablesBefore)
          item.processFlow.variables.length = variablesBefore;
        showError(error instanceof Error ? error.message : String(error));
      }
    };
    form.elements.kind.focus();
  }

  UI.sharedUi = UI.sharedUi || {};
  UI.sharedUi.stepEditor = { bindStepEditor, showManualStepEditor };
})(window.FlowLinkUI = window.FlowLinkUI || {});
