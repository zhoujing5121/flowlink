/**
 * Instruction 面板：行层自然语言与技术抽屉的双层呈现、菜单与抽屉交互。
 * 
 *  * 职责边界：fillInstructionPanel 渲染分组步骤行（真实 Flow；只读回退走
 *  * renderInstructionReadonly）；renderInstructionDrawer / appendTargetViewer 构建
 *  * Expand 后的技术字段抽屉（密码值经 maskedInputValue 保持掩码）；
 *  * beginInlineLabelEdit 是行内 label 编辑（清空恢复默认措辞）；
 *  * openInstructionStepMenu / closeInstructionStepMenu 是步骤菜单；
 *  * toggleInstructionDrawer 切换抽屉。ensureInstructionArtifacts 经 host 取
 *  * artifactsPath 挂截图。
 *  * 不负责：字段应用的语义（fields）、防抖台账（persist）、宿主 IPC 编排。
 *  * 主要使用方：boot.js（Instruction 页签注册）、
 *  * shared-ui/step-editor.js（事件转接经命名空间调用期取用）。
 * @requires core.namespace, core.dom, core.state, host, panels.instruction.instructionFields, panels.instruction.instructionPersist, panels.process.graph, panels.process.model, recording.groupRecording, sharedUi.stepEditor, workspace.layout, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate, escapeHTML, setIconHidden } = UI.require(UI.core, "dom", [
    "byId",
    "rowTemplate",
    "escapeHTML",
    "setIconHidden",
  ]);
  const { currentAssistantItem, appState } = UI.require(UI.core, "state", ["currentAssistantItem", "appState"]);
  const host = UI.require(UI, "host");
  const { processStepLabel, STEP_KIND_TEXT } = UI.require(UI.workspace, "stepFormat", ["processStepLabel", "STEP_KIND_TEXT"]);
  const { showManualStepEditor } = UI.require(UI.sharedUi, "stepEditor", ["showManualStepEditor"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const { beginGroupRecording } = UI.require(UI.recording, "groupRecording", ["beginGroupRecording"]);
  const { flattenFlowSteps } = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);
  const { ensureProcessGroups, parentListForFlatId } = UI.require(UI.panels.process, "model", [
    "ensureProcessGroups",
    "parentListForFlatId",
  ]);
  const { instructionEditable, instructionStepEntry, mutateInstructionStep, flushInstructionEdits } = UI.require(
    UI.panels.instruction,
    "instructionPersist",
    ["instructionEditable", "instructionStepEntry", "mutateInstructionStep", "flushInstructionEdits"],
  );
  const { toggleInstructionExecution, moveInstructionStep, deleteInstructionStep } = UI.require(
    UI.panels.instruction,
    "instructionFields",
    ["toggleInstructionExecution", "moveInstructionStep", "deleteInstructionStep"],
  );
/**
 * 渲染 Instruction 页签：分组步骤行（真实 Flow；无 Flow 走加载态/错误态/
 * 只读回退）、递归组卡（内层默认折叠）、pending 互斥提示。
 * @param {Element} panel Instruction 页签分区容器
 * @param {object|null} item 当前聚焦的录制项
 * @returns {void}
 */
function fillInstructionPanel(panel, item) {
  const view = panel.querySelector('[data-result-tab="Instruction"]');
  if (!view) return;
  const container = view.querySelector(".grouped-steps");
  const status = view.querySelector(".instruction-status:not(.error)");
  const errorBox = view.querySelector(".instruction-status.error");
  status.hidden = true;
  errorBox.hidden = true;
  if (!item) {
    container.replaceChildren();
    return;
  }
  ensureInstructionArtifacts(item);
  if (!item.processFlow) {
    container.replaceChildren();
    if (item.processFlowError) {
      errorBox.textContent = item.processFlowError;
      errorBox.hidden = false;
    } else if (item.processFlowLoading || (item.recordingId && item.flowFile)) {
      status.textContent = "正在加载已保存的 Flow…";
      status.hidden = false;
    } else {
      renderInstructionReadonly(container, item);
      status.textContent = "该条目尚未保存为可执行 Flow，以下为只读展示。";
      status.hidden = false;
    }
    return;
  }
  const groups = ensureProcessGroups(item);
  const flat = flattenFlowSteps(item.processFlow.steps);
  item.instructionExpanded ??= [];
  item.instructionStepOpen ??= [];
  const editable = instructionEditable(item);
  // 未决议 pending 与编辑互斥提示：编辑基于当前版本直接生效；pending 基于生成时
  // 的版本对比，编辑生效（version 前进）后 Confirm 会被拒绝并要求重新生成。
  if (item.pendingUpdate?.flow) {
    status.textContent =
      "存在待确认的 AI 流程更新：此处的编辑基于当前版本直接生效；编辑生效后待确认版本将无法确认（需重新生成）。请先在 AI 面板 Confirm 或 Discard。";
    status.hidden = false;
  }
  // 递归组卡渲染：组卡按层级嵌套（内层组卡位于外层组卡内，默认折叠），
  // 直接叶子步骤行挂在所属组的卡内；编号来自 numberingOf（01/01-01/…）。
  const entryByStep = new Map(flat.entries.map((entry) => [entry.step, entry]));
  /**
   * 构建单个步骤行：编号、文本、执行方式徽标（规则与 Process 图一致）、
   * 可跳过/人工执行 chip、技术抽屉（按展开状态预渲染）。
   * @param {{step: object, index: number, flattenedStepId: string}} entry 展平条目
   * @param {object} group 所属组视图（编号映射与 start 用）
   * @returns {HTMLElement} 步骤行节点（未挂载）
   */
  const buildStepRow = (entry, group) => {
    const step = entry.step;
    const el = rowTemplate("instructionStepTemplate").cloneNode(true);
    el.dataset.stepIndex = entry.index;
    el.querySelector(".step-row-number").textContent =
      group.numbering?.get(step.id) ||
      group.number + "-" + String(entry.index - group.start + 1).padStart(2, "0");
    el.querySelector(".step-row-text").textContent = processStepLabel(
      step,
      entry.index,
      groups,
    );
    // 徽标规则与 Process 图一致：原始录制 = Manual 来源；REFINED/AI 细化
    // = Automation；显式 execution: manual 或手动新增步骤始终 Manual。
    const manual =
      step.execution === "manual" ||
      String(step.id || "").startsWith("manual_") ||
      item.summary !== true;
    const icon = el.querySelector(".execution-mode-icon");
    icon.setAttribute("aria-label", manual ? "Manual" : "Automated");
    icon.title = manual ? "Manual" : "Automated";
    setIconHidden(icon.querySelector('[data-mode-icon="automated"]'), manual);
    setIconHidden(icon.querySelector('[data-mode-icon="manual"]'), !manual);
    const badges = el.querySelector(".step-badges");
    if (step.isOptional) badges.appendChild(instructionChip("可跳过"));
    if (step.execution === "manual")
      badges.appendChild(instructionChip("人工执行"));
    if (step.kind === "condition") el.classList.add("condition-step");
    const fields = el.querySelector(".step-detail-fields");
    const open = item.instructionStepOpen.includes(entry.flattenedStepId);
    fields.hidden = !(item.instructionExpanded.includes(group.id) || open);
    if (!fields.hidden) renderInstructionDrawer(fields, item, entry, flat);
    el.querySelector(".instruction-step-menu").disabled = !editable;
    return el;
  };
  /**
   * 递归构建组卡：组头（编号名称/URL 徽标/分支说明/targetSystem chip/Expand）、
   * 直接叶子步骤行、嵌套子组卡。内层组默认折叠（只留组卡头）。
   * @param {object} group 组视图
   * @param {number} depth 嵌套深度（顶层为 0）
   * @returns {HTMLElement} 组卡节点（未挂载）
   */
  const buildSection = (group, depth) => {
    const expanded = item.instructionExpanded.includes(group.id);
    const section = rowTemplate("instructionGroupTemplate").cloneNode(true);
    section.dataset.instructionGroup = group.id;
    section.dataset.instructionDepth = String(depth);
    section.classList.toggle("nested-group", depth > 0);
    // 内层组默认折叠（只留组卡头）；顶层保持现状（行常显，Expand 只管技术抽屉）。
    section.classList.toggle("is-collapsed", depth > 0 && !expanded);
    section.querySelector("h3").textContent = group.number + " " + group.name;
    section.querySelector(".instruction-group-tab").textContent = group.url
      ? urlBadgeText(group.url, group.tab)
      : `Tab ${group.tab}`;
    const branchEntries = group.branchEntries || [];
    const branch = section.querySelector(".instruction-group-branch");
    branch.hidden = !branchEntries.length;
    if (branchEntries.length)
      branch.textContent =
        "分支 · " +
        branchEntries
          .map(
            (entry) =>
              `当「${entry.conditionLabel}」为 ${entry.whenTrue ? "是" : "否"} 时执行`,
          )
          .join("；");
    // targetSystem 标签：展示 + 编辑入口（自由文本，经 flow:updateSteps 校验落盘）
    const systemChip = document.createElement("button");
    systemChip.type = "button";
    systemChip.className =
      "instruction-group-system" + (group.targetSystem ? "" : " empty");
    systemChip.dataset.instructionSystem = group.id;
    systemChip.textContent = group.targetSystem || "＋ 系统";
    systemChip.title = group.targetSystem
      ? "目标系统（点击编辑）"
      : "设置目标系统标签（可选）";
    systemChip.disabled = !editable;
    section.querySelector(".instruction-group-meta").appendChild(systemChip);
    const expand = section.querySelector(".instruction-expand");
    expand.dataset.instructionExpand = group.id;
    expand.setAttribute("aria-expanded", String(expanded));
    expand.querySelector("span").textContent = expanded
      ? "Collapse"
      : "Expand";
    for (const step of group.flowSteps || []) {
      if (step?.kind === "group") continue;
      const entry = entryByStep.get(step);
      if (entry) section.appendChild(buildStepRow(entry, group));
    }
    for (const child of group.groups || [])
      section.appendChild(buildSection(child, depth + 1));
    return section;
  };
  container.replaceChildren(
    ...groups.map((group) => buildSection(group, 0)),
  );
}

/**
 * 行内小徽标（可跳过/人工执行）。
 * @param {string} text 徽标文本
 * @returns {HTMLElement} chip 节点（未挂载）
 */
function instructionChip(text) {
  const chip = document.createElement("span");
  chip.className = "instruction-chip";
  chip.textContent = text;
  return chip;
}

/**
 * 组卡头的地址徽标：主机名 + 非根路径；无法解析的 URL 去协议头后原样显示。
 * @param {string} url 页面地址
 * @param {number} tab 标签页序号（1 起）
 * @returns {string} 徽标文本
 */
function urlBadgeText(url, tab) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `Tab ${tab} · ${parsed.hostname}${path}`;
  } catch {
    return `Tab ${tab} · ${String(url)
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "")}`;
  }
}

/**
 * 未保存为 Flow 的条目（演示 / 草稿）：只读行文本，不提供编辑。
 * @param {Element} container 步骤容器（.grouped-steps）
 * @param {object} item 录制项
 * @returns {void}
 */
function renderInstructionReadonly(container, item) {
  const groups = ensureProcessGroups(item);
  container.replaceChildren(
    ...groups.map((group) => {
      const section = rowTemplate("instructionGroupTemplate").cloneNode(true);
      section.dataset.instructionGroup = group.id;
      section.querySelector("h3").textContent = group.number + " " + group.name;
      section.querySelector(".instruction-group-tab").textContent = group.url
        ? urlBadgeText(group.url, group.tab)
        : `Tab ${group.tab}`;
      section.querySelector(".instruction-expand").hidden = true;
      group.steps.forEach((text, offset) => {
        const el = rowTemplate("instructionStepTemplate").cloneNode(true);
        el.dataset.stepIndex = group.start + offset;
        el.querySelector(".step-row-number").textContent =
          group.number + "-" + String(offset + 1).padStart(2, "0");
        el.querySelector(".step-row-text").textContent = text;
        el.querySelector(".instruction-step-menu").hidden = true;
        el.querySelector(".step-detail-fields")?.remove();
        el.querySelector(".instruction-step-error")?.remove();
        section.appendChild(el);
      });
      return section;
    }),
  );
}

/**
 * 只读 artifacts（crop 截图 URL）：主进程做路径白名单校验；结果缓存在录制项上，
 * 加载完成后停留在 Instruction 页签时重绘一次。
 * @param {object|null} item 录制项
 * @returns {void}
 */
function ensureInstructionArtifacts(item) {
  if (!item || item.instructionArtifacts || item.instructionArtifactsLoading)
    return;
  if (!item.recordingId) return;
  item.instructionArtifactsLoading = true;
  host.recording
    .artifactsPath({
      taskCode: appState.currentFlow?.code || appState.activeFlowKey,
      recordingId: item.recordingId,
    })
    .then((result) => {
      item.instructionArtifacts = result;
    })
    .catch((error) => {
      item.instructionArtifacts = { artifactsDir: "", crops: [] };
      console.error("[instruction] 加载目标截图失败:", error);
    })
    .finally(() => {
      item.instructionArtifactsLoading = false;
      if (currentAssistantItem() === item && item.resultTab === "Instruction")
        renderSummaryWorkspace();
    });
}

/**
 * 步骤 value 的掩码：密码字段的明文输入以圆点展示，secret 变量模板串原样展示
 * （模板引用不是明文，无需掩码——与"密码值保持模板引用"的不变量一致）。
 * @param {object} item 录制项（查变量表判断 secret）
 * @param {{value?: string, target?: object}} step 步骤对象
 * @returns {{value: string, masked: boolean}} 展示值与是否已掩码
 */
function maskedInputValue(item, step) {
  const raw = String(step.value ?? "");
  const match = raw.match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
  if (
    match &&
    (item.processFlow?.variables || []).some(
      (variable) => variable.name === match[1] && variable.secret,
    )
  )
    return { value: raw, masked: false };
  const isPassword =
    step.target?.observed?.attributes?.type?.toLowerCase() === "password";
  if (isPassword && !match) return { value: "••••••••", masked: true };
  return { value: raw, masked: false };
}

/**
 * 候选值的单行展示：字符串原样，对象取 name/text/role 再退 JSON 序列化。
 * @param {{value?: unknown}} candidate 元素候选
 * @returns {string} 展示文本；无值为空串
 */
function candidateValueText(candidate) {
  const value = candidate?.value;
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object")
    return value.name || value.text || value.role || JSON.stringify(value);
  return String(value);
}

/**
 * 技术抽屉：按 kind 输出结构化字段（字段矩阵见 docs/archive/plan-instruction-revamp.md
 * §3.2）、执行方式/超时/沉降/期望结果通用区，元素类步骤追加目标查看器。
 * @param {Element} fieldsEl 抽屉容器（.step-detail-fields）
 * @param {object} item 录制项
 * @param {{step: object, index: number, groupId: string|null}} entry 展平条目
 * @param {{steps: object[], entries: object[]}} flat 展平结果
 * @returns {void}
 */
function renderInstructionDrawer(fieldsEl, item, entry, flat) {
  const step = entry.step;
  fieldsEl.dataset.built = "true";
  fieldsEl.replaceChildren();
  const editable = instructionEditable(item);
  /**
   * 字段标记的 HTML 转义（抽屉用 innerHTML 拼装，所有插值必须经它）。
   * @param {unknown} value 任意值
   * @returns {string} 转义后的文本
   */
  const esc = (value) => escapeHTML(String(value ?? ""));
  const dis = editable ? "" : " disabled";
  const groups = item.processFlow.steps.filter(
    (candidate) => candidate?.kind === "group",
  );
  /**
   * 文本输入框的标记（data-step-field 驱动字段管线）。
   * @param {string} field 字段名
   * @param {string} label 标签文本
   * @param {unknown} value 当前值
   * @param {string} [extra=""] 附加属性串
   * @returns {string} 标记
   */
  const text = (field, label, value, extra = "") =>
    `<label>${label}<input type="text" data-step-field="${field}" value="${esc(value)}"${dis}${extra}></label>`;
  /**
   * 数字输入框的标记（空值输出空框）。
   * @param {string} field 字段名
   * @param {string} label 标签文本
   * @param {number|string|undefined|null} value 当前值
   * @param {string} [extra=""] 附加属性串
   * @returns {string} 标记
   */
  const number = (field, label, value, extra = "") =>
    `<label>${label}<input type="number" data-step-field="${field}" value="${value === undefined || value === null ? "" : esc(value)}"${dis}${extra}></label>`;
  /**
   * 下拉框的标记（按当前值匹配选中项）。
   * @param {string} field 字段名
   * @param {string} label 标签文本
   * @param {Array<{value: string|number, label: string}>} options 选项
   * @param {string|number|undefined|null} current 当前值
   * @returns {string} 标记
   */
  const select = (field, label, options, current) =>
    `<label>${label}<select data-step-field="${field}"${dis}>${options
      .map(
        (option) =>
          `<option value="${esc(option.value)}"${String(option.value) === String(current ?? "") ? " selected" : ""}>${esc(option.label)}</option>`,
      )
      .join("")}</select></label>`;
  /**
   * 复选框的标记。
   * @param {string} field 字段名
   * @param {string} label 标签文本
   * @param {boolean} checked 是否勾选
   * @param {string} [extra=""] 附加属性串
   * @returns {string} 标记
   */
  const check = (field, label, checked, extra = "") =>
    `<label class="instruction-check">${label}<input type="checkbox" data-step-field="${field}"${checked ? " checked" : ""}${dis}${extra}></label>`;
  /**
   * 多行文本域的标记。
   * @param {string} field 字段名
   * @param {string} label 标签文本
   * @param {unknown} value 当前值
   * @param {string} [extra=""] 附加属性串
   * @returns {string} 标记
   */
  const area = (field, label, value, extra = "") =>
    `<label>${label}<textarea data-step-field="${field}" rows="3"${dis}${extra}>${esc(value)}</textarea></label>`;

  fieldsEl.insertAdjacentHTML(
    "beforeend",
    `<p class="instruction-kind-line">操作类型 · ${esc(
      STEP_KIND_TEXT[step.kind] || step.kind,
    )}${step.id ? ` <span class="instruction-step-id">#${esc(step.id)}</span>` : ""}</p>`,
  );

  const grid = [];
  switch (step.kind) {
    case "navigate":
      grid.push(
        text("url", "URL", step.url ?? "", ` required placeholder="https://…"`),
      );
      break;
    case "openTab":
      grid.push(text("url", "URL（可选）", step.url ?? ""));
      break;
    case "click":
      grid.push(
        select(
          "button",
          "鼠标按键",
          [
            { value: "left", label: "left" },
            { value: "right", label: "right" },
            { value: "middle", label: "middle" },
          ],
          step.button || "left",
        ),
      );
      grid.push(
        number("clickCount", "点击次数", step.clickCount ?? 1, ` min="1" max="3" step="1"`),
      );
      if (step.position)
        grid.push(
          `<label>点击坐标（closed shadow · 只读）<input value="${esc(
            `${step.position.x} , ${step.position.y}`,
          )}" disabled></label>`,
        );
      break;
    case "input": {
      const display = maskedInputValue(item, step);
      grid.push(
        text(
          "value",
          display.masked ? "填写内容（密码字段 · 输入新值替换）" : "填写内容",
          display.value,
          display.masked ? ` autocomplete="new-password"` : "",
        ),
      );
      grid.push(check("clear", "填前清空", step.clear !== false));
      break;
    }
    case "select":
      grid.push(
        area(
          "valueLines",
          "选项值（多选时每行一个）",
          Array.isArray(step.value) ? step.value.join("\n") : (step.value ?? ""),
        ),
      );
      break;
    case "key":
      grid.push(text("key", "按键", step.key ?? "", ` required`));
      grid.push(
        `<div class="instruction-modifiers"><span>组合键</span>${["Alt", "Control", "Meta", "Shift"]
          .map(
            (mod) =>
              `<label class="instruction-check"><input type="checkbox" data-step-field="modifiers" value="${mod}"${(step.modifiers || []).includes(mod) ? " checked" : ""}${dis}>${mod}</label>`,
          )
          .join("")}</div>`,
      );
      break;
    case "wait":
      grid.push(
        select(
          "waitCondition",
          "等待条件",
          [
            { value: "element", label: "元素出现" },
            { value: "networkIdle", label: "网络空闲" },
            { value: "timeout", label: "固定时长" },
            { value: "userOperation", label: "用户操作" },
          ],
          step.condition,
        ),
      );
      if (step.condition === "timeout")
        grid.push(number("ms", "时长（毫秒）", step.ms ?? 1000, ` min="0" step="1"`));
      if (step.condition === "userOperation")
        grid.push(text("prompt", "提示语", step.prompt ?? ""));
      break;
    case "assert":
    case "condition": {
      const assertion = step.assertion;
      const assertionKind = assertion?.kind ?? "";
      grid.push(
        select(
          "assertionKind",
          step.kind === "assert" ? "断言" : "条件判断",
          [
            { value: "", label: "（无）" },
            { value: "visible", label: "可见" },
            { value: "hidden", label: "隐藏" },
            { value: "text", label: "文本" },
            { value: "value", label: "值" },
            { value: "count", label: "数量" },
          ],
          assertionKind,
        ),
      );
      const showEquals =
        !assertionKind || ["text", "value", "count"].includes(assertionKind);
      const showContains = !assertionKind || assertionKind === "text";
      grid.push(
        `<label${showEquals ? "" : " hidden"}>${
          assertionKind === "count" ? "期望数量" : "期望值"
        }<input type="text" data-step-field="assertionEquals" value="${esc(
          assertion && "equals" in assertion ? String(assertion.equals) : "",
        )}"${dis}></label>`,
      );
      grid.push(
        `<label${showContains ? "" : " hidden"}>包含文本<input type="text" data-step-field="assertionContains" value="${esc(
          assertion?.contains ?? "",
        )}"${dis}></label>`,
      );
      if (step.kind === "condition") {
        // 分支目标 = 同 Flow 内任意已存在步骤（缺省 = 顺序继续）。
        const stepOptions = [{ value: "", label: "（缺省：顺序继续）" }];
        /**
         * 递归收集全部步骤作为分支目标选项（排除自身；组不下拉）。
         * @param {Array<object>} list 步骤树（顶层列表）
         * @returns {void}
         */
        const collectSteps = (list) => {
          for (const candidate of list || []) {
            if (candidate?.kind === "group") collectSteps(candidate.steps);
            else if (candidate?.id && candidate.id !== step.id)
              stepOptions.push({
                value: candidate.id,
                label:
                  (candidate.label?.trim() || candidate.id) +
                  "（" +
                  candidate.kind +
                  "）",
              });
          }
        };
        collectSteps(groups.flatMap((group) => group.steps || []));
        grid.push(
          select("trueStepId", "为真跳转到", stepOptions, step.trueStepId),
        );
        grid.push(
          select("falseStepId", "为假跳转到", stepOptions, step.falseStepId),
        );
      }
      break;
    }
    case "extract":
      grid.push(text("into", "存入变量", step.into ?? "", ` placeholder="变量名"`));
      grid.push(
        select(
          "prop",
          "提取属性",
          [
            { value: "text", label: "text" },
            { value: "value", label: "value" },
            { value: "attr", label: "attr" },
          ],
          step.prop || "text",
        ),
      );
      if ((step.prop || "text") === "attr")
        grid.push(text("attr", "属性名", step.attr ?? ""));
      break;
    case "upload":
      grid.push(area("files", "文件（模板串，每行一个）", (step.files || []).join("\n")));
      break;
    case "dialog":
      grid.push(
        select(
          "dialogAction",
          "弹窗操作",
          [
            { value: "accept", label: "accept（确认）" },
            { value: "dismiss", label: "dismiss（取消）" },
          ],
          step.action,
        ),
      );
      grid.push(text("dialogPromptText", "prompt 输入（可选）", step.promptText ?? ""));
      break;
    case "switchTab":
      grid.push(
        number("tabIndex", "目标标签页序号（0 起）", step.index ?? 0, ` min="0" step="1"`),
      );
      break;
    case "closeTab":
      grid.push(
        number(
          "tabIndex",
          "标签页序号（0 起，留空 = 当前）",
          step.index ?? "",
          ` min="0" step="1"`,
        ),
      );
      break;
    case "scroll":
      grid.push(
        select(
          "scrollTo",
          "滚动到",
          [
            { value: "", label: "按偏移" },
            { value: "top", label: "顶部" },
            { value: "bottom", label: "底部" },
          ],
          step.to ?? "",
        ),
      );
      grid.push(number("deltaX", "横向偏移（px）", step.delta?.x ?? "", ` step="1"`));
      grid.push(number("deltaY", "纵向偏移（px）", step.delta?.y ?? "", ` step="1"`));
      break;
    default:
      break;
  }
  if (!["wait", "assert", "condition"].includes(step.kind))
    grid.push(
      select(
        "execution",
        "执行方式",
        [
          { value: "automated", label: "自动执行" },
          { value: "manual", label: "人工执行（回放时暂停确认）" },
        ],
        step.execution === "manual" ? "manual" : "automated",
      ),
    );
  grid.push(
    number("timeout", "校验等待上限（毫秒，可选）", step.timeout ?? "", ` min="1" step="1" placeholder="5000"`),
  );
  grid.push(check("isOptional", "可跳过（目标未出现时跳过不报错）", !!step.isOptional));

  // 目标查看器：元素证据只读展示（crop 截图 + 候选 + 指纹），不支持自由文本改定位。
  const ELEMENT_KINDS = new Set([
    "click",
    "input",
    "select",
    "hover",
    "upload",
    "extract",
    "assert",
    "condition",
    "drag",
  ]);
  if (
    ELEMENT_KINDS.has(step.kind) ||
    (["key", "scroll", "wait"].includes(step.kind) && step.target)
  )
    appendTargetViewer(fieldsEl, item, entry);

  const gridEl = document.createElement("div");
  gridEl.className = "step-field-grid";
  gridEl.innerHTML = grid.join("");
  fieldsEl.appendChild(gridEl);

  const settle = step.settle || {};
  fieldsEl.insertAdjacentHTML(
    "beforeend",
    `<fieldset class="instruction-fieldset"><legend>执行前沉降（可选）</legend><div class="step-field-grid">
      ${check("settleNetworkIdle", "等待网络空闲", !!settle.networkIdle)}
      ${number("settleDomQuietMs", "DOM 静默毫秒（100–5000）", settle.domQuietMs ?? "", ` min="100" max="5000" step="1"`)}
      ${number("settleMaxMs", "总上限毫秒（500–30000）", settle.maxMs ?? "", ` min="500" max="30000" step="1"`)}
    </div></fieldset>`,
  );
  const expect = step.expect;
  const expectParamValue = !expect
    ? ""
    : expect.kind === "urlChange"
      ? expect.pattern
      : expect.kind === "domSignature"
        ? expect.hash
        : expect.kind === "download"
          ? expect.filenamePattern
          : expect.kind === "textChange"
            ? expect.to
            : "";
  const expectParamLabel = !expect
    ? "参数"
    : expect.kind === "urlChange"
      ? "URL 模式"
      : expect.kind === "domSignature"
        ? "DOM 签名哈希"
        : expect.kind === "download"
          ? "文件名模式（可选）"
          : "变为文本";
  const showExpectParam =
    expect &&
    ["urlChange", "domSignature", "download", "textChange"].includes(expect.kind);
  fieldsEl.insertAdjacentHTML(
    "beforeend",
    `<fieldset class="instruction-fieldset"><legend>期望结果（可选）</legend><div class="step-field-grid">
      ${select(
        "expectKind",
        "类型",
        [
          { value: "", label: "（无）" },
          { value: "urlChange", label: "URL 变化" },
          { value: "elementVisible", label: "元素可见" },
          { value: "elementHidden", label: "元素隐藏" },
          { value: "textChange", label: "文本变化" },
          { value: "domSignature", label: "DOM 签名" },
          { value: "download", label: "触发下载" },
        ],
        expect?.kind ?? "",
      )}
      <label${showExpectParam ? "" : " hidden"}>${esc(expectParamLabel)}<input type="text" data-step-field="expectParam" value="${esc(
        expectParamValue,
      )}"${dis}></label>
    </div></fieldset>`,
  );
  const hint = document.createElement("p");
  hint.className = "instruction-drawer-hint";
  hint.textContent = editable
    ? "编辑自动保存到 Flow 文件（校验失败会还原并提示）。"
    : "录制或回放进行中：字段为只读。";
  fieldsEl.appendChild(hint);
}

/**
 * 目标查看器：证据展示（crop 截图 + 指纹事实 + 候选列表）+ 元素库引用下拉 +
 * 重录该组入口；不支持自由文本改定位（元素证据 immutable 的不变量）。
 * @param {Element} fieldsEl 抽屉容器
 * @param {object} item 录制项
 * @param {{step: object, index: number, groupId: string|null, flattenedStepId: string}} entry 展平条目
 * @returns {void}
 */
function appendTargetViewer(fieldsEl, item, entry) {
  const step = entry.step;
  const ref = step.kind === "drag" ? step.from : step.target;
  const box = document.createElement("div");
  box.className = "target-viewer";
  const title = document.createElement("p");
  title.className = "target-viewer-title";
  title.textContent =
    step.kind === "drag" ? "起点目标 · 元素证据（只读）" : "目标 · 元素证据（只读）";
  box.appendChild(title);
  if (!ref) {
    const empty = document.createElement("p");
    empty.className = "target-viewer-empty";
    empty.textContent = "该步骤没有元素目标。";
    box.appendChild(empty);
  } else {
    const crop = (item.instructionArtifacts?.crops || []).find(
      (candidate) => candidate.stepId === step.id,
    );
    if (crop?.rect && crop?.frame && crop.rect.width > 0 && crop.rect.height > 0) {
      // screencast 采集的整帧 + sidecar 裁剪矩形：CSS 定位裁出元素区域显示
      const scale = Math.min(320 / crop.rect.width, 240 / crop.rect.height, 3);
      const frame = document.createElement("div");
      frame.className = "target-crop-frame";
      frame.style.width = `${Math.round(crop.rect.width * scale)}px`;
      frame.style.height = `${Math.round(crop.rect.height * scale)}px`;
      const img = document.createElement("img");
      img.src = crop.url;
      img.alt = "目标元素截图";
      img.loading = "lazy";
      img.style.width = `${Math.round(crop.frame.width * scale)}px`;
      img.style.height = `${Math.round(crop.frame.height * scale)}px`;
      img.style.left = `${-Math.round(crop.rect.x * scale)}px`;
      img.style.top = `${-Math.round(crop.rect.y * scale)}px`;
      frame.appendChild(img);
      box.appendChild(frame);
    } else if (crop) {
      const img = document.createElement("img");
      img.className = "target-crop";
      img.src = crop.url;
      img.alt = "目标元素截图";
      img.loading = "lazy";
      box.appendChild(img);
    } else {
      const none = document.createElement("p");
      none.className = "target-viewer-empty";
      none.textContent = item.instructionArtifactsLoading
        ? "目标截图加载中…"
        : "无目标截图（旧录制或 crop 缺失）。";
      box.appendChild(none);
    }
    const facts = document.createElement("dl");
    facts.className = "target-facts";
    /**
     * 追加一条"术语 — 说明"（空说明跳过）。
     * @param {string} term 术语
     * @param {string|undefined} detail 说明
     * @returns {void}
     */
    const addFact = (term, detail) => {
      if (!detail) return;
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = detail;
      facts.append(dt, dd);
    };
    addFact("描述", ref.description);
    const fingerprint = ref.fingerprint;
    if (fingerprint)
      addFact(
        "指纹",
        [fingerprint.tag, fingerprint.role, fingerprint.accessibleName]
          .filter(Boolean)
          .join(" · ") +
          (fingerprint.stableHash
            ? ` · #${String(fingerprint.stableHash).slice(0, 8)}`
            : ""),
      );
    if (ref.observed?.shadowRootType === "closed")
      addFact("Shadow", "closed（按坐标回放）");
    addFact("邻近文本", (ref.nearbyText || []).join(" / "));
    if (facts.children.length) box.appendChild(facts);
    const list = document.createElement("ul");
    list.className = "target-candidates";
    for (const candidate of ref.candidates || []) {
      const li = document.createElement("li");
      li.textContent = `${candidate.kind} · ${candidateValueText(candidate)}${
        candidate.score != null ? ` · score ${candidate.score}` : ""
      }${candidate.source ? ` · ${candidate.source}` : ""}`;
      list.appendChild(li);
    }
    if (list.children.length) box.appendChild(list);
  }
  const actions = document.createElement("div");
  actions.className = "target-viewer-actions";
  if (instructionEditable(item) && step.kind !== "drag") {
    const refs = flattenFlowSteps(item.processFlow.steps)
      .steps.map((other, index) => ({ other, index }))
      .filter(({ other }) => other?.target && other !== step);
    if (refs.length) {
      const selectEl = document.createElement("select");
      selectEl.dataset.stepField = "targetRef";
      selectEl.setAttribute("aria-label", "从元素库引用目标");
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "从元素库引用目标…";
      selectEl.appendChild(placeholder);
      for (const { other, index } of refs) {
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = `${other.kind} · ${
          other.target.description ||
          candidateValueText(other.target.candidates?.[0]) ||
          other.id
        }`;
        selectEl.appendChild(option);
      }
      actions.appendChild(selectEl);
    }
    if (item.recordingId && entry.groupId) {
      const rerecord = document.createElement("button");
      rerecord.type = "button";
      rerecord.className = "target-rerecord";
      rerecord.dataset.instructionRerecord = entry.groupId;
      rerecord.textContent = "重录这一步（替换所在组）";
      actions.appendChild(rerecord);
    }
  }
  box.appendChild(actions);
  fieldsEl.appendChild(box);
}

/**
 * 行内编辑一句话描述：Enter/失焦保存（写 step.label 并立即落盘），Esc 取消。
 * 清空保存恢复默认措辞（删除 step.label，回到 processStepLabel 合成）。
 * @param {HTMLElement} row 步骤行
 * @param {object} item 录制项
 * @param {{step: object, index: number, flattenedStepId: string}} entry 展平条目
 * @returns {void}
 */
function beginInlineLabelEdit(row, item, entry) {
  if (!instructionEditable(item)) return;
  if (row.querySelector(".instruction-label-editor")) return;
  const textEl = row.querySelector(".step-row-text");
  const editor = document.createElement("textarea");
  editor.className = "instruction-label-editor";
  editor.rows = 1;
  editor.value = entry.step.label ?? "";
  editor.placeholder = "用一句话描述这一步；留空恢复自动生成的描述";
  editor.setAttribute("aria-label", "步骤描述");
  textEl.hidden = true;
  textEl.after(editor);
  /**
   * 按内容自适应编辑框高度（输入时随时调用）。
   * @returns {void}
   */
  const autoSize = () => {
    editor.style.height = "auto";
    editor.style.height = Math.max(28, editor.scrollHeight) + "px";
  };
  autoSize();
  editor.oninput = autoSize;
  let done = false;
  /**
   * 编辑框的统一出口：done 防重入（Enter 后紧跟的 blur 不会二次提交）；
   * apply 为 false 只还原显示，不写值。
   * @param {boolean} apply true 保存，false 取消
   * @returns {void}
   */
  const close = (apply) => {
    if (done) return;
    done = true;
    const value = editor.value;
    editor.remove();
    textEl.hidden = false;
    if (!apply) return;
    const state = mutateInstructionStep(
      item,
      row.dataset.stepIndex,
      "label",
      (step) => {
        if (value.trim()) step.label = value.trim();
        else delete step.label;
      },
    );
    if (state) void flushInstructionEdits(item);
  };
  editor.onblur = () => close(true);
  editor.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close(false);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      close(true);
    }
  };
  editor.focus();
}

let instructionMenuEl = null;
/**
 * 步骤菜单的 Esc 关闭（document 级监听，菜单打开期间挂载）。
 * @param {KeyboardEvent} e 键盘事件
 * @returns {void}
 */
function onInstructionMenuKey(e) {
  if (e.key === "Escape") closeInstructionStepMenu();
}
/**
 * 步骤菜单的外点关闭（document 级 pointerdown 监听，菜单打开期间挂载）。
 * @param {PointerEvent} e 指针事件
 * @returns {void}
 */
function onInstructionMenuPointerDown(e) {
  if (instructionMenuEl && !instructionMenuEl.contains(e.target))
    closeInstructionStepMenu();
}
/**
 * 关闭并卸载步骤菜单及其 document 级监听。
 * @returns {void}
 */
function closeInstructionStepMenu() {
  instructionMenuEl?.remove();
  instructionMenuEl = null;
  document.removeEventListener("keydown", onInstructionMenuKey);
  document.removeEventListener("pointerdown", onInstructionMenuPointerDown);
}

/**
 * 打开步骤菜单：按步骤与组内位置计算各菜单项的可用态（执行方式切换对
 * wait/assert/condition 禁用、上移/下移对 condition 禁用、首/末步边界），
 * 定位到按钮下方并挂 document 级关闭监听。菜单点击按 data-menu-key 分发。
 * @param {HTMLElement} button 菜单触发按钮
 * @returns {void}
 */
function openInstructionStepMenu(button) {
  const item = currentAssistantItem();
  const row = button.closest(".instruction-step");
  const found = item && row ? instructionStepEntry(item, row.dataset.stepIndex) : null;
  if (!found || !instructionEditable(item)) return;
  const { entry } = found;
  closeInstructionStepMenu();
  const group = item.processFlow.steps.find(
    (candidate) => candidate.kind === "group" && candidate.id === entry.groupId,
  );
  if (!group) return;
  const index = group.steps.indexOf(entry.step);
  const isCondition = entry.step.kind === "condition";
  const items = [
    { key: "edit", label: "编辑描述", disabled: false },
    {
      key: "execution",
      label:
        entry.step.execution === "manual"
          ? "切换为自动执行"
          : "切换为人工执行",
      // wait/assert/condition 自带执行语义，manual 标记对它们无意义。
      disabled: ["wait", "assert", "condition"].includes(entry.step.kind),
    },
    {
      key: "toggle",
      label: item.instructionStepOpen.includes(entry.flattenedStepId)
        ? "收起技术字段"
        : "展开技术字段",
      disabled: false,
    },
    { key: "up", label: "上移", disabled: isCondition || index <= 0 },
    {
      key: "down",
      label: "下移",
      disabled:
        isCondition ||
        index >= group.steps.length - 1 ||
        group.steps[index + 1]?.kind === "condition",
    },
    {
      key: "insert",
      label: "在此后插入步骤",
      disabled: isCondition && index === group.steps.length - 1,
    },
    { key: "delete", label: "删除步骤", disabled: false },
    {
      key: "rerecord",
      label: "重录这一步（替换所在组）",
      disabled: !item.recordingId,
    },
  ];
  const menu = document.createElement("div");
  menu.className = "instruction-menu";
  menu.setAttribute("role", "menu");
  for (const entryItem of items) {
    const buttonItem = document.createElement("button");
    buttonItem.type = "button";
    buttonItem.setAttribute("role", "menuitem");
    buttonItem.dataset.menuKey = entryItem.key;
    buttonItem.disabled = entryItem.disabled;
    buttonItem.textContent = entryItem.label;
    menu.appendChild(buttonItem);
  }
  const rect = button.getBoundingClientRect();
  document.body.appendChild(menu);
  menu.style.left =
    Math.min(window.innerWidth - menu.offsetWidth - 8, Math.max(8, rect.left)) +
    "px";
  menu.style.top = Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 4) + "px";
  instructionMenuEl = menu;
  document.addEventListener("keydown", onInstructionMenuKey);
  document.addEventListener("pointerdown", onInstructionMenuPointerDown);
  menu.onclick = (e) => {
    const target = e.target.closest("button[data-menu-key]");
    if (!target || target.disabled) return;
    closeInstructionStepMenu();
    switch (target.dataset.menuKey) {
      case "edit":
        beginInlineLabelEdit(row, item, entry);
        break;
      case "execution":
        void toggleInstructionExecution(item, entry.index);
        break;
      case "toggle":
        toggleInstructionDrawer(item, row, entry);
        break;
      case "up":
        void moveInstructionStep(item, entry.index, -1);
        break;
      case "down":
        void moveInstructionStep(item, entry.index, 1);
        break;
      case "insert": {
        // 插入目标 = 该步骤的直接父组与组内位置（嵌套任意层级）。
        const located = parentListForFlatId(
          item.processFlow.steps,
          entry.flattenedStepId,
        );
        if (located)
          showManualStepEditor(
            item,
            located.chain.at(-1)?.id || entry.groupId,
            located.list.indexOf(entry.step) + 1,
          );
        break;
      }
      case "delete":
        void deleteInstructionStep(item, entry.index);
        break;
      case "rerecord": {
        // 重录目标 = 该步骤的直接父组（嵌套任意层级）。
        const located = parentListForFlatId(
          item.processFlow.steps,
          entry.flattenedStepId,
        );
        void beginGroupRecording(
          item,
          located?.chain.at(-1)?.id || entry.groupId,
          "replace",
        );
        break;
      }
    }
  };
}

/**
 * 展开/收起步骤的技术抽屉并记录在录制项上（instructionStepOpen），
 * 重开抽屉时按需补渲染（dataset.built 标记）。
 * @param {object} item 录制项
 * @param {HTMLElement} row 步骤行
 * @param {{step: object, index: number, flattenedStepId: string}} entry 展平条目
 * @returns {void}
 */
function toggleInstructionDrawer(item, row, entry) {
  const fields = row.querySelector(".step-detail-fields");
  if (!fields) return;
  const id = entry.flattenedStepId;
  const wasOpen = !fields.hidden;
  fields.hidden = wasOpen;
  if (!wasOpen && !fields.dataset.built) {
    const found = instructionStepEntry(item, row.dataset.stepIndex);
    if (found) renderInstructionDrawer(fields, item, found.entry, found.flat);
  }
  item.instructionStepOpen = wasOpen
    ? item.instructionStepOpen.filter((value) => value !== id)
    : [...item.instructionStepOpen, id];
}

  // Instruction 域的模块叶子（目录级命名空间 UI.panels.instruction 由 persist 创建）。
  UI.panels.instruction.instructionPanel = { fillInstructionPanel, instructionChip, urlBadgeText, renderInstructionReadonly, ensureInstructionArtifacts, maskedInputValue, candidateValueText, renderInstructionDrawer, appendTargetViewer, beginInlineLabelEdit, openInstructionStepMenu, closeInstructionStepMenu, toggleInstructionDrawer };
})(window.FlowLinkUI = window.FlowLinkUI || {});
