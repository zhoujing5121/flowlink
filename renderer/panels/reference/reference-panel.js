/**
 * Reference 面板：类型目录、对象表、活动徽片与对象编辑对话框、附件下载。
 * 
 *  * 职责边界：referenceCatalog 经 host.reference.catalog 取类型目录（渲染层不复制
 *  * 映射表，加载期预取并缓存）；displayTypeOf / isFileClassType 归一展示类型；
 *  * fillReferencePanel 渲染对象表与文件行（fileUrl 经 host 换临时链接）；
 *  * referenceActivityOptions / referenceActivityChips 供活动列点击跳转 Process
 *  * （经 panels.process.panel 的 jumpToProcessGroup）；bindReferenceFiles 接线
 *  * 上传/覆盖/删除/校验；showReferenceEditor 是对象编辑对话框；
 *  * downloadReferenceArchive 打包选中附件（ZIP，不压缩）。
 *  * 不负责：文件与变量的持久化（reference-files.js）、截图灯箱（panels/record）。
 *  * 主要使用方：boot.js（Reference 页签注册）、workspace/layout.js
 *  * （bindReferenceFiles 经命名空间调用）。
 * @requires core.namespace, core.dom, core.state, host, panels.process.panel, panels.reference.referenceFiles, sharedUi.dialogs, workspace.layout, workspace.stepFormat
 */

"use strict";

(function (UI) {
  const { rowTemplate, byId, escapeHTML } = UI.require(UI.core, "dom", ["rowTemplate", "byId", "escapeHTML"]);
  const { appState, currentAssistantItem } = UI.require(UI.core, "state", ["appState", "currentAssistantItem"]);
  const host = UI.require(UI, "host");
  const { confirmWorkspaceAction } = UI.require(UI.sharedUi, "dialogs", ["confirmWorkspaceAction"]);
  const { nextFlowVariableName } = UI.require(UI.workspace, "stepFormat", ["nextFlowVariableName"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  const { jumpToProcessGroup } = UI.require(UI.panels.process, "panel", ["jumpToProcessGroup"]);
  const {
    ensureReferenceFiles,
    hydrateReferenceVariables,
    refreshPersistedReferenceFiles,
    persistReferenceVariables,
    referenceVariableDefinitions,
    referenceSequence,
  } = UI.require(UI.panels.reference, "referenceFiles", [
    "ensureReferenceFiles",
    "hydrateReferenceVariables",
    "refreshPersistedReferenceFiles",
    "persistReferenceVariables",
    "referenceVariableDefinitions",
    "referenceSequence",
  ]);
/* ---------- Reference：类型目录（经 preload IPC 取唯一来源，渲染层不复制映射表） ---------- */
let referenceTypeDisplayMap = null;
let referenceCatalogPromise = null;
/**
 * 类型目录的唯一来源（host.reference.catalog）：加载期预取一次并缓存 Promise
 * （失败缓存 null，避免反复打失败的 IPC）。
 * @returns {Promise<object|null>} 类型目录
 */
function referenceCatalog() {
  referenceCatalogPromise ??= host.reference.catalog().catch(() => null);
  return referenceCatalogPromise;
}
void referenceCatalog().then((catalog) => {
  if (catalog?.types)
    referenceTypeDisplayMap = Object.fromEntries(
      catalog.types.map((type) => [type.value, type.display]),
    );
});
/**
 * 类型键 → 展示名；目录未就绪或未知类型原样返回。
 * @param {string} type 类型键
 * @returns {string} 展示名
 */
function displayTypeOf(type) {
  return (referenceTypeDisplayMap && referenceTypeDisplayMap[type]) || type;
}

/**
 * 文件类类型（excel/word/csv/md/file）：值 = 持久化附件（上传控件编辑，回放注入绝对路径）
 * @param {string} type 类型键
 * @returns {boolean} 文件类为 true
 */
function isFileClassType(type) {
  return ["excel", "word", "csv", "md", "file"].includes(type);
}

/**
 * 活动关联选项：当前 Flow 顶层分组（Refine 后）；无分组 = 整段录制（隐含活动）
 * @param {object|null} item 录制项
 * @returns {Array<{id: string, label: string}>} 活动选项
 */
function referenceActivityOptions(item) {
  const groups = (item?.referenceFlow?.steps || []).filter(
    (step) => step && step.kind === "group",
  );
  return groups.map((group) => ({ id: group.id, label: group.label || group.id }));
}


/**
 * 活动列：每个已选活动一行徽片（可点击跳转 Process 高亮）；原始录制整段
 * 活动为纯文本（不可点击——它没有组 id 可跳）。
 * @param {object|null} item 录制项
 * @param {object} reference Reference 行对象
 * @returns {HTMLElement} 活动列容器（未挂载）
 */
function referenceActivityChips(item, reference) {
  const container = document.createElement("div");
  container.className = "reference-activity-chips";
  if (reference.kind !== "variable") return container;
  const options = referenceActivityOptions(item);
  if (!options.length) {
    // 未 Refine 的原始录制：隐含整段活动，不可点击
    const plain = document.createElement("span");
    plain.className = "reference-activity-whole";
    plain.textContent = item?.name || "";
    container.append(plain);
    return container;
  }
  for (const option of options) {
    if (!reference.activities?.includes(option.id)) continue;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "reference-activity-chip";
    chip.textContent = option.label;
    chip.title = `在 Process 页查看「${option.label}」`;
    chip.onclick = (event) => {
      event.stopPropagation();
      jumpToProcessGroup(item, option.id);
    };
    container.append(chip);
  }
  return container;
}

/**
 * 渲染 Reference 表：闸门违规块、对象/文件行（持久化文件行经 host.reference.fileUrl
 * 换临时下载链接）、加载状态行与按钮可用态。
 * @param {Element} panel Reference 页签分区容器
 * @param {object|null} item 当前聚焦的录制项
 * @returns {void}
 */
function fillReferencePanel(panel, item) {
  const section = panel.querySelector('[data-result-tab="Reference"]');
  const files = ensureReferenceFiles(item);
  const selectedCount = files.filter((file) => file.selected).length;
  const gateIssues = (item && item.referenceGateIssues) || [];
  const gateBlock = section.querySelector("#referenceGateIssues");
  if (gateBlock) {
    gateBlock.hidden = !gateIssues.length;
    gateBlock.querySelector("ul").replaceChildren(
      ...gateIssues.map((issue) => {
        const li = document.createElement("li");
        li.textContent = `${issue.label || issue.name} — ${issue.reason}`;
        return li;
      }),
    );
  }
  const issueNames = new Set(gateIssues.map((issue) => issue.name));
  section.querySelector("#referenceSelectAll").disabled = !files.length;
  section.querySelector("#referenceRows").replaceChildren(
    ...files.map((file) => {
      const row = rowTemplate("referenceRowTemplate").cloneNode(true);
      row.dataset.referenceRow = file.id;
      if (issueNames.has(file.name)) row.classList.add("reference-row-invalid");
      const check = row.querySelector(".recording-check");
      check.dataset.referenceCheck = file.id;
      const displayName = file.kind === "variable" ? file.label || file.name : file.name;
      check.setAttribute("aria-label", "Select " + displayName);
      check.checked = !!file.selected;
      const isVariable = file.kind === "variable";
      const span = row.querySelector("span.reference-name");
      const link = row.querySelector("a.reference-name");
      span.hidden = !isVariable;
      link.hidden = isVariable;
      if (isVariable) {
        span.textContent = displayName;
      } else {
        link.setAttribute("download", file.name);
        link.textContent = file.name;
        if (file.persistedId) {
          link.removeAttribute("href");
          if (appState.currentFlow) {
            void host.reference
              .fileUrl({
                taskCode: appState.currentFlow.code || appState.activeFlowKey,
                recordingId: item?.recordingId,
                fileId: file.persistedId,
              })
              .then((url) => {
                if (link.isConnected) link.href = url;
              })
              .catch(() => undefined);
          }
        } else if (file.url) {
          link.href = file.url;
        }
      }
      const rawFileType = String(file.type || "");
      const mappedFileType = referenceTypeDisplayMap?.[rawFileType.toLowerCase()];
      row.querySelector('[data-slot="type"]').textContent = isVariable
        ? displayTypeOf(file.variableType || "string")
        : mappedFileType || rawFileType;
      row.querySelector('[data-slot="locator"]').textContent = isVariable
        ? file.locator || ""
        : "";
      row.querySelector('[data-slot="required"]').textContent =
        isVariable && file.required ? "是" : "";
      const rulesCell = row.querySelector('[data-slot="validation"]');
      rulesCell.textContent = isVariable ? file.rules || "" : "";
      if (isVariable && file.rules) rulesCell.title = file.rules;
      row
        .querySelector('[data-slot="activities"]')
        .replaceChildren(referenceActivityChips(item, file));
      row.querySelector('[data-slot="value"]').textContent = isVariable
        ? isFileClassType(file.variableType)
          ? file.attachment?.name || ""
          : file.secret && file.value
            ? "••••••"
            : file.value || ""
        : "";
      const [edit, remove] = row.querySelectorAll(
        ".reference-row-actions .icon-button",
      );
      // 持久化文件行不提供编辑（重命名未在契约内；删除后重新上传即可）
      edit.hidden = !!file.persistedId;
      edit.dataset.referenceEdit = file.id;
      edit.setAttribute("aria-label", "Update " + displayName);
      remove.dataset.referenceDelete = file.id;
      remove.setAttribute("aria-label", "Delete " + displayName);
      return row;
    }),
  );
  section.querySelector("#referenceStatus").textContent =
    item?.referenceLoadError || "";
  section.querySelector("#referenceDownload").disabled = !selectedCount;
  section.querySelector("#referenceAdd").disabled = !!(
    item?.referenceVariablesLoading || item?.referenceLoadError
  );
}

/**
 * 绑定 Reference 区的全部事件（每次重渲染后重新调用）：全选框、Download、
 * Add 对话框、行级编辑/删除委托、类型切换换值栏控件、对象编辑表单提交
 * （校验 → 原子保存 → 附件元数据回填）。
 * @returns {void}
 */
function bindReferenceFiles() {
  const panel = byId("summaryResultPanel"),
    item = currentAssistantItem();
  if (!panel || !item) return;
  /**
   * 局部重绘入口：重填表并重绑事件（表行是整表替换的，委托也要重挂）。
   * @returns {void}
   */
  const redraw = () => {
    fillReferencePanel(panel, item);
    bindReferenceFiles();
  };
  const variablesLoaded = hydrateReferenceVariables(item);
  if (item.referenceVariablesLoading)
    panel.querySelector("#referenceAdd").disabled = true;
  void variablesLoaded.then((loaded) => {
    if (
      loaded &&
      panel.isConnected &&
      currentAssistantItem() === item &&
      item.resultTab === "Reference"
    )
      redraw();
    else {
      const status = panel.querySelector("#referenceStatus");
      if (status && item.referenceLoadError) status.textContent = item.referenceLoadError;
    }
  });
  const all = panel.querySelector("#referenceSelectAll");
  /**
   * 同步全选框三态、Download 可用态与各行勾选框（勾选/删除后调用）。
   * @returns {void}
   */
  const syncChecks = () => {
    const files = ensureReferenceFiles(item),
      count = files.filter((file) => file.selected).length;
    all.checked = files.length > 0 && count === files.length;
    all.indeterminate = count > 0 && count < files.length;
    byId("referenceDownload").disabled = count === 0;
    panel
      .querySelectorAll("[data-reference-check]")
      .forEach(
        (check) =>
          (check.checked = !!files.find(
            (file) => file.id === check.dataset.referenceCheck,
          )?.selected),
      );
  };
  syncChecks();
  byId("referenceDownload").onclick = () => {
    downloadReferenceArchive(item);
  };
  const dialog = panel.querySelector("#referenceDialog");
  // Add 直开对象编辑对话框（修订轮 3）：不再有中间选择弹窗；
  // 文件上传收敛为「新建文件类对象 + 值栏上传控件」。
  byId("referenceAdd").onclick = () => {
    showReferenceEditor(dialog, null, item);
  };
  panel.onclick = async (e) => {
    const closeDialog = e.target.closest("[data-reference-dialog-close]"),
      edit = e.target.closest("[data-reference-edit]"),
      remove = e.target.closest("[data-reference-delete]");
    if (closeDialog) {
      dialog.close();
      return;
    }
    if (edit) {
      showReferenceEditor(
        dialog,
        item.references.find((reference) => reference.id === edit.dataset.referenceEdit),
        item,
      );
      return;
    }
    if (remove) {
      const index = item.references.findIndex(
        (file) => file.id === remove.dataset.referenceDelete,
      );
      if (index < 0) return;
      if (
        !(await confirmWorkspaceAction(
          `Delete “${item.references[index].name}” from Reference?`,
        ))
      )
        return;
      const target = item.references[index];
      if (target.persistedId && appState.currentFlow) {
        // 持久化文件：删工件文件 + flow.referenceFiles 元数据 + 版本递增
        try {
          await host.reference.removeFile({
            taskCode: appState.currentFlow.code || appState.activeFlowKey,
            recordingId: item.recordingId,
            fileId: target.persistedId,
          });
        } catch (error) {
          console.error("[reference] Unable to remove persisted file:", error);
          const status = panel.querySelector("#referenceStatus");
          if (status)
            status.textContent = `Unable to delete file: ${error.message || error}`;
          return;
        }
        await refreshPersistedReferenceFiles(item);
        redraw();
        const next = panel.querySelector("[data-reference-delete]");
        (next || byId("referenceAdd")).focus();
        return;
      }
      const nextReferences = item.references.filter((_, row) => row !== index);
      if (target.kind === "variable") {
        try {
          await persistReferenceVariables(item, nextReferences);
        } catch (error) {
          console.error("[reference] Unable to delete variable:", error);
          const status = panel.querySelector("#referenceStatus");
          if (status) status.textContent = `Unable to save variable changes: ${error.message || error}`;
          return;
        }
      }
      item.references.splice(index, 1);
      redraw();
      const next = panel.querySelector("[data-reference-delete]");
      (next || byId("referenceAdd")).focus();
    }
  };
  panel.onchange = (e) => {
    if (e.target.matches("#referenceSelectAll")) {
      item.references.forEach((file) => (file.selected = e.target.checked));
      syncChecks();
    } else if (e.target.matches("[data-reference-check]")) {
      const file = item.references.find(
        (reference) => reference.id === e.target.dataset.referenceCheck,
      );
      if (file) file.selected = e.target.checked;
      syncChecks();
    } else if (e.target.matches("[name=referenceType]")) {
      const value = dialog.querySelector("[name=referenceValue]");
      if (value) value.type = e.target.value === "secret" ? "password" : "text";
    }
  };
  dialog.onsubmit = async (event) => {
    event.preventDefault();
    const form = event.target,
      editingId = form.dataset.referenceId,
      editingKind = form.dataset.referenceKind || "variable",
      existing = item.references.find((reference) => reference.id === editingId);
    if (editingKind === "file") {
      // 会话级文件行：仅允许重命名显示名（持久化文件行不提供编辑入口）
      const name = form.elements.referenceName.value.trim().replace(/[\\/:*?"<>|]/g, "_");
      if (!name) return;
      if (existing) {
        const position = item.references.findIndex((reference) => reference.id === editingId);
        item.references[position] = { ...existing, name };
      }
      dialog.close();
      redraw();
      byId("referenceAdd").focus();
      return;
    }
    // ---- 变量对象：Object（label）编辑，机器键不可见不可改 ----
    const label = form.elements.referenceLabel.value.trim();
    if (!label) return;
    if (
      item.references.some(
        (reference) =>
          reference.kind === "variable" &&
          reference.id !== editingId &&
          (reference.label || reference.name) === label,
      )
    ) {
      form.elements.referenceLabel.setCustomValidity("An object with this label already exists.");
      form.elements.referenceLabel.reportValidity();
      return;
    }
    form.elements.referenceLabel.setCustomValidity("");
    const variableType = form.elements.referenceType?.value || existing?.variableType || "string";
    const attachmentState = dialog.__referenceAttachmentState || {
      kept: existing?.attachment ?? null,
      pending: null,
      removed: false,
    };
    const activities = [...form.querySelectorAll("[name=referenceActivities]:checked")].map(
      (checkbox) => checkbox.value,
    );
    const isFileType = isFileClassType(variableType);
    const value = isFileType ? "" : form.elements.referenceValue?.value ?? "";
    const machineName =
      existing?.name ||
      nextFlowVariableName(item.referenceFlow || { variables: [] }, "var");
    const draft = {
      id: existing?.id || "reference-" + ++referenceSequence,
      kind: "variable",
      name: machineName,
      label,
      variableType,
      secret: variableType === "secret",
      required: form.elements.referenceRequired?.checked || false,
      rules: (form.elements.referenceRules?.value || "").trim() || "",
      locator: (form.elements.referenceLocator?.value || "").trim() || "",
      activities,
      source: existing?.source || "input",
      // 保留既有附件（未删除且无新上传）；新上传由 attachments 通道原子写入，保存后从落盘结果回填
      ...(isFileType && !attachmentState.removed && !attachmentState.pending && attachmentState.kept
        ? { attachment: { ...attachmentState.kept } }
        : {}),
      value,
    };
    const pendingAttachments =
      isFileType && attachmentState.pending
        ? [{ name: machineName, fileName: attachmentState.pending.fileName, data: attachmentState.pending.data }]
        : [];
    const nextReferences = existing
      ? item.references.map((reference) => (reference.id === editingId ? draft : reference))
      : [...item.references, draft];
    // 保存前经 preload 校验 IPC 做一次 label 去重检查，违规阻止保存
    if (host.reference.validateObject) {
      try {
        const check = await host.reference.validateObject({
          objects: referenceVariableDefinitions(nextReferences),
          name: machineName,
        });
        if (!check.ok && check.issues?.length) {
          const issue = check.issues[0];
          const status = panel.querySelector("#referenceStatus");
          if (status) status.textContent = `${issue.label || issue.name} — ${issue.reason}`;
          return;
        }
      } catch (error) {
        console.error("[reference] Validation IPC failed:", error);
        const status = panel.querySelector("#referenceStatus");
        if (status)
          status.textContent = `Unable to validate object: ${error.message || error}`;
        return;
      }
    }
    let savedVariables;
    try {
      savedVariables = await persistReferenceVariables(item, nextReferences, pendingAttachments);
    } catch (error) {
      console.error("[reference] Unable to save variable:", error);
      const status = panel.querySelector("#referenceStatus");
      if (status) status.textContent = `Unable to save variable changes: ${error.message || error}`;
      return;
    }
    // 持久化成功后局部刷新 referenceFlow（label/校验/附件等元数据已随版本落盘）
    if (item.flowFile) {
      try {
        item.referenceFlow = await host.flow.load(item.flowFile);
      } catch {
        /* 展示层刷新失败不阻塞对话框收起 */
      }
    }
    // 附件元数据以落盘结果为准（新上传的 path 由主进程清洗去重后分配）
    if (Array.isArray(savedVariables)) {
      const savedVariable = savedVariables.find((entry) => entry.name === machineName);
      if (savedVariable) {
        draft.attachment = savedVariable.file
          ? { name: savedVariable.file.name, path: savedVariable.file.path }
          : undefined;
      }
    }
    if (existing) {
      const position = item.references.findIndex((reference) => reference.id === editingId);
      item.references[position] = draft;
    } else {
      item.references.push(draft);
    }
    dialog.close();
    redraw();
    byId("referenceAdd").focus();
  };
}

/**
 * 对象编辑对话框：文件行显示重命名表单；变量对象显示完整编辑器
 * （基本信息/规则/活动关联/值栏控件——文件类为上传控件，密钥为掩码，
 * 其余为文本输入）。附件状态挂在 dialog 上（__referenceAttachmentState），
 * 由 bindReferenceFiles 的 onsubmit 跨闭包读取。
 * @param {HTMLDialogElement} dialog 对话框元素
 * @param {object|null} reference 被编辑的对象；null 新建
 * @param {object} item 录制项（活动选项与保存目标）
 * @returns {void}
 */
function showReferenceEditor(dialog, reference, item) {
  if (reference && reference.kind !== "variable") {
    // 文件行：保持旧的重命名表单（持久化文件行的编辑入口在渲染层隐藏）
    dialog.innerHTML = `<form class="reference-editor" data-reference-id="${escapeHTML(reference.id || "")}" data-reference-kind="file"><h2 id="referenceDialogTitle">Update Reference item</h2><label>Name<input name="referenceName" value="${escapeHTML(reference.name || "")}" maxlength="255" required></label><div class="reference-dialog-actions"><button type="submit" class="btn">Save</button><button type="button" class="btn secondary" data-reference-dialog-close>Cancel</button></div></form>`;
    dialog.showModal();
    dialog.querySelector("[name=referenceName]").focus();
    return;
  }
  const title = reference ? "Update object" : "Add object";
  const variableType = reference?.variableType || "string";
  const catalogTypes = Object.entries(referenceTypeDisplayMap || {});
  const typeOptions = catalogTypes.length
    ? catalogTypes
    : [
        ["url", "网址"], ["string", "文本"], ["integer", "整数"], ["decimal", "小数"],
        ["date", "日期"], ["secret", "密钥"], ["excel", "Excel"], ["word", "Word"],
        ["csv", "CSV"], ["md", "Markdown"], ["file", "文件"],
      ];
  const activities = reference?.activities || [];
  const options = referenceActivityOptions(item);
  const activityMarkup = options.length
    ? options
        .map(
          (option) =>
            `<label class="reference-activity-option"><input type="checkbox" name="referenceActivities" value="${escapeHTML(option.id)}" ${activities.includes(option.id) ? "checked" : ""}><span>${escapeHTML(option.label)}</span></label>`,
        )
        .join("")
    : `<p class="reference-activity-note">未 Refine 的原始录制只有一个隐含活动（整段录制「${escapeHTML(item?.name || "")}」），全部对象默认关联它。</p>`;

  // 附件状态挂在 dialog 上（onsubmit 在 bindReferenceFiles 作用域，跨闭包传状态）：
  // kept = 保留的既有附件；pending = 待上传新附件；removed = 已删除。
  const attachmentState = {
    kept: reference?.attachment ? { ...reference.attachment } : null,
    pending: null,
    removed: false,
  };
  dialog.__referenceAttachmentState = attachmentState;
  /**
   * 值栏当前应显示的附件名：新选文件优先，其次未删除的既有附件。
   * @returns {string} 附件名；无附件为空串
   */
  const currentAttachmentName = () =>
    attachmentState.pending?.fileName ??
    (attachmentState.removed || !attachmentState.kept ? "" : attachmentState.kept.name);
  const ATTACHMENT_ACCEPT = {
    excel: ".xlsx,.xls",
    word: ".docx",
    csv: ".csv",
    md: ".md,.markdown",
    file: "",
  };
  /**
   * 值栏控件标记：文件类 = 上传控件（选择/覆盖/删除）；密钥 = 掩码；其余 = 文本输入
   * @param {string} type 类型键
   * @returns {string} 值栏控件的 HTML
   */
  const valueControlMarkup = (type) => {
    if (isFileClassType(type)) {
      const name = currentAttachmentName();
      return `<div class="reference-upload-control"><button type="button" class="reference-upload-trigger" data-reference-upload-trigger>${name ? escapeHTML(name) : "点击选择文件"}</button>${name ? '<button type="button" class="reference-upload-remove icon-button" data-reference-upload-remove title="删除附件" aria-label="删除附件"><span aria-hidden="true">✕</span></button>' : ""}<input type="file" name="referenceAttachmentInput" hidden${ATTACHMENT_ACCEPT[type] ? ` accept="${ATTACHMENT_ACCEPT[type]}"` : ""}></div>`;
    }
    return `<input name="referenceValue" type="${type === "secret" ? "password" : "text"}" value="${escapeHTML(reference?.value || "")}">`;
  };

  dialog.innerHTML = `<form class="reference-editor reference-object-editor" data-reference-id="${escapeHTML(reference?.id || "")}" data-reference-kind="variable"><h2 id="referenceDialogTitle">${title}</h2><p class="reference-section-title">基本</p><div class="reference-basic-grid"><label>Object<input name="referenceLabel" value="${escapeHTML(reference?.label || reference?.name || "")}" maxlength="200" required></label><label>Type<select name="referenceType">${typeOptions.map(([value, display]) => `<option value="${escapeHTML(value)}" ${value === variableType ? "selected" : ""}>${escapeHTML(display)}</option>`).join("")}</select></label><label>Locator<input name="referenceLocator" value="${escapeHTML(reference?.locator || "")}" maxlength="500" placeholder="如：订单列表 · 筛选面板『创建日期』输入框"></label><label class="reference-inline-check"><input type="checkbox" name="referenceRequired" ${reference?.required ? "checked" : ""}><span>Mandatory</span></label><label class="reference-basic-full">Value<span class="reference-value-slot" data-value-slot>${valueControlMarkup(variableType)}</span></label></div><p class="reference-section-title">规则</p><label class="reference-rules-field">Rules<textarea name="referenceRules" rows="4" placeholder="用自然语言描述填写/校验要求，如：必须是邮箱格式；提交日期自动填今天">${escapeHTML(reference?.rules || "")}</textarea></label><fieldset class="reference-activities-editor"><legend>活动关联</legend>${activityMarkup}</fieldset><div class="reference-dialog-actions"><button type="submit" class="btn">Save</button><button type="button" class="btn secondary" data-reference-dialog-close>Cancel</button></div></form>`;
  dialog.showModal();
  dialog.querySelector("[name=referenceLabel]").focus();

  // ---- 值栏控件：文件类 = 上传控件（选择/覆盖/删除），随类型切换重渲染（文本值保留） ----
  /**
   * 取对话框内当前表单（类型切换会整块重渲染，每次现查）。
   * @returns {HTMLFormElement} 表单元素
   */
  const form0 = () => dialog.querySelector("form");
  /**
   * 重渲染值栏控件（类型切换时）：保留已输入的文本值，重挂上传事件。
   * @param {string} type 新类型键
   * @returns {void}
   */
  const renderValueControl = (type) => {
    const slot = form0().querySelector("[data-value-slot]");
    if (!slot) return;
    const previous = form0().elements.referenceValue;
    const previousValue = previous ? previous.value : null;
    slot.innerHTML = valueControlMarkup(type);
    if (previousValue !== null && form0().elements.referenceValue)
      form0().elements.referenceValue.value = previousValue;
    bindUploadEvents();
  };
  /**
   * 挂上传控件事件：选择器打开期间抑制抽屉 Escape（cancel 时提前解除），
   * 选中的文件进 attachmentState.pending（保存时随原子写入上传）。
   * @returns {void}
   */
  const bindUploadEvents = () => {
    const form = form0();
    const trigger = form.querySelector("[data-reference-upload-trigger]");
    const removeButton = form.querySelector("[data-reference-upload-remove]");
    const fileInput = form.elements.referenceAttachmentInput;
    if (!trigger || !fileInput) return;
    trigger.onclick = () => {
      // 原生文件选择器打开期间抑制抽屉 Escape（与旧上传入口同机制）
      fileInput.oncancel = (event) => {
        event.stopPropagation();
        setTimeout(() => (appState.suppressDrawerCancelUntil = 0), 1000);
      };
      appState.suppressDrawerCancelUntil = Date.now() + 60000;
      fileInput.click();
    };
    if (removeButton)
      removeButton.onclick = () => {
        attachmentState.removed = true;
        attachmentState.pending = null;
        renderValueControl(form.elements.referenceType.value);
      };
    fileInput.onchange = async () => {
      setTimeout(() => (appState.suppressDrawerCancelUntil = 0), 1000);
      const picked = fileInput.files?.[0];
      fileInput.value = "";
      if (!picked) return;
      attachmentState.pending = {
        fileName: picked.name,
        data: new Uint8Array(await picked.arrayBuffer()),
      };
      attachmentState.removed = false;
      renderValueControl(form.elements.referenceType.value);
    };
  };
  bindUploadEvents();
  form0().elements.referenceType?.addEventListener("change", () => {
    renderValueControl(form0().elements.referenceType.value);
  });
}

/**
 * Download 打包选中附件为 ZIP（存储式、不压缩）：对象附件与持久化文件行
 * 经 host.reference.attachmentBytes 读取；会话内新选未保存的文件直接用
 * 其 File 对象。无附件时不产生下载。
 * @param {object} item 录制项
 * @returns {Promise<void>}
 */
async function downloadReferenceArchive(item) {
  // Download 打包仅含附件（simplify-reference-rules）：对象附件 + 持久化文件行；
  // 占位导出已移除，无附件的变量行不再导出 .txt。
  const code = appState.currentFlow?.code || appState.activeFlowKey;
  const canRead = !!(
    item?.recordingId &&
    appState.currentFlow
  );
  const files = [];
  /**
   * 经 IPC 读取一个落盘附件的字节（ZIP 打包用）。
   * @param {string} path 附件绝对路径
   * @returns {Promise<Uint8Array>} 文件字节
   */
  const readBytes = async (path) =>
    new Uint8Array(
      await host.reference.attachmentBytes({
        taskCode: code,
        recordingId: item.recordingId,
        path,
      }),
    );
  for (const reference of ensureReferenceFiles(item).filter((entry) => entry.selected)) {
    if (reference.kind === "variable") {
      if (!canRead || !reference.attachment?.path) continue;
      try {
        files.push({
          name: reference.attachment.name,
          file: new Blob([await readBytes(reference.attachment.path)]),
        });
      } catch (error) {
        console.error("[reference] Unable to read attachment:", error);
      }
      continue;
    }
    if (reference.persistedId && canRead) {
      const entry = (item.referenceFlow?.referenceFiles || []).find(
        (candidate) => candidate.id === reference.persistedId,
      );
      if (!entry?.path) continue;
      try {
        files.push({ name: reference.name, file: new Blob([await readBytes(entry.path)]) });
      } catch (error) {
        console.error("[reference] Unable to read persisted file:", error);
      }
      continue;
    }
    if (reference.file) files.push({ name: reference.name, file: reference.file });
  }
  if (!files.length) return;
  const parts = [],
    central = [];
  let offset = 0,
    centralSize = 0;
  /**
   * CRC-32（ZIP 本地头与中央目录的校验字段；查表法省表、逐位计算）。
   * @param {Uint8Array} data 文件字节
   * @returns {number} CRC-32 校验值（无符号）
   */
  const crc32 = (data) => {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  for (const file of files) {
    const name = new TextEncoder().encode(file.name),
      data = new Uint8Array(await file.file.arrayBuffer()),
      crc = crc32(data),
      header = new Uint8Array(30 + name.length),
      h = new DataView(header.buffer);
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0x800, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true);
    h.setUint32(22, data.length, true);
    h.setUint16(26, name.length, true);
    header.set(name, 30);
    parts.push(header, data);
    const directory = new Uint8Array(46 + name.length),
      d = new DataView(directory.buffer);
    d.setUint32(0, 0x02014b50, true);
    d.setUint16(4, 20, true);
    d.setUint16(6, 20, true);
    d.setUint16(8, 0x800, true);
    d.setUint32(16, crc, true);
    d.setUint32(20, data.length, true);
    d.setUint32(24, data.length, true);
    d.setUint16(28, name.length, true);
    d.setUint32(42, offset, true);
    directory.set(name, 46);
    central.push(directory);
    centralSize += directory.length;
    offset += header.length + data.length;
  }
  const end = new Uint8Array(22),
    e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, centralSize, true);
  e.setUint32(16, offset, true);
  const url = URL.createObjectURL(
      new Blob([...parts, ...central, end], { type: "application/zip" }),
    ),
    link = document.createElement("a");
  link.href = url;
  link.download = item.name + ".zip";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

  // 模块叶子。
  UI.panels.reference.referencePanel = { referenceCatalog, displayTypeOf, isFileClassType, referenceActivityOptions, referenceActivityChips, fillReferencePanel, bindReferenceFiles, showReferenceEditor, downloadReferenceArchive };
})(window.FlowLinkUI = window.FlowLinkUI || {});
