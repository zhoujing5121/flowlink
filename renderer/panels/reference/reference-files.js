/**
 * Reference 文件与变量：录制项的参考文件清单、持久化文件行与回放变量注入。
 * 
 *  * 职责边界：ensureReferenceFiles 维护 item.referenceFiles（对象 + 文件行）；
 *  * hydrateReferenceVariables 从磁盘 Flow 水合 item.referenceFlow 并校对文件行；
 *  * refreshPersistedReferenceFiles / syncPersistedReferenceFileRows 保持 UI 行与
 *  * 持久化元数据一致；persistReferenceVariables 经 host.flow.updateVariables 原子
 *  * 保存变量与附件（version+1、.bak）；referenceVariableDefinitions 把清单折叠为
 *  * Flow 变量定义；invalidateReferenceVariables 在 Flow 结构变化后使水合失效。
 *  * window.referenceVariablesForReplay / showReferenceGateIssues /
 *  * parseReferenceGateError 是回放网关与主进程诊断的页面钩子（bridge.js 经
 *  * window 直呼），本模块加载时挂载——不属于 window.flowlink 边界。
 *  * 不负责：Reference 面板渲染与对象编辑对话框（reference-panel.js）。
 *  * 主要使用方：reference-panel.js、recording/recording-list.js（合并时校验）、
 *  * ai/pending-update.js（pending 决议失效水合）、panels/test（回放变量与闸门）。
 * @requires core.namespace, core.state, host, sharedUi.notifications, workspace.layout
 */

"use strict";

(function (UI) {
  const { appState } = UI.require(UI.core, "state", ["appState"]);
  const host = UI.require(UI, "host");
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { renderSummaryWorkspace } = UI.require(UI.workspace, "layout", ["renderSummaryWorkspace"]);
  // 目录级命名空间由本模块创建（reference-panel 之后加载，挂在同一对象上）。
  UI.panels = UI.panels || {};
  UI.panels.reference = UI.panels.reference || {};
let referenceSequence = 0;
/**
 * 取（必要时初始化）录制项的 Reference 清单数组。
 * @param {object|null} item 录制项
 * @returns {Array<object>} 引用清单（原地维护）
 */
function ensureReferenceFiles(item) {
  if (!item) return [];
  if (!item.references) item.references = [];
  return item.references;
}

// A refined Flow can replace the variable definitions while keeping the same recording item.
// Invalidate only variable rows (uploaded Reference files remain session-local) and use a
// generation token so an older in-flight load cannot overwrite the refreshed definitions.
/**
 * 使录制项的 Reference 变量水合失效：只清变量行（上传的文件仍是会话内的），
 * 并递增代数令牌让在途的旧加载无法覆盖刷新后的定义。Refine 替换变量定义、
 * pending 决议后调用。
 * @param {object|null} item 录制项
 * @returns {void}
 */
function invalidateReferenceVariables(item) {
  if (!item) return;
  item.referenceVariablesGeneration = (item.referenceVariablesGeneration || 0) + 1;
  if (Array.isArray(item.references))
    item.references = item.references.filter((reference) => reference.kind !== "variable");
  item.referenceVariablesLoaded = false;
  item.referenceVariablesLoading = false;
  item.referenceLoadError = "";
}

/**
 * 从磁盘 Flow 水合 Reference 变量行（只加载一次；代数令牌防止旧覆盖新）。
 * Flow 变量中清单里没有的按默认值补行；水合后对账持久化文件行。
 * @param {object} item 录制项
 * @returns {Promise<boolean>} 新完成水合为 true；已加载/在途/失败为 false
 */
async function hydrateReferenceVariables(item) {
  if (!item || item.referenceVariablesLoaded || item.referenceVariablesLoading) return false;
  if (!item.recordingId || !item.flowFile) {
    item.referenceVariablesLoaded = true;
    return false;
  }
  const generation = (item.referenceVariablesGeneration || 0) + 1;
  item.referenceVariablesGeneration = generation;
  item.referenceVariablesLoading = true;
  try {
    const flow = await host.flow.load(item.flowFile);
    if (item.referenceVariablesGeneration !== generation) return false;
    item.referenceFlow = flow;
    item.referenceGateIssues = [];
    const knownNames = new Set(
      ensureReferenceFiles(item)
        .filter((reference) => reference.kind === "variable")
        .map((reference) => reference.name),
    );
    for (const variable of flow.variables || []) {
      if (knownNames.has(variable.name)) continue;
      item.references.push({
        id: "reference-" + ++referenceSequence,
        kind: "variable",
        name: variable.name,
        // label 是唯一面向用户的名称；机器键不出现在用户视野
        label: variable.label || variable.name,
        variableType: variable.type || "string",
        secret: !!variable.secret,
        required: !!variable.required,
        rules: variable.rules || "",
        locator: variable.locator || "",
        activities: variable.activities ? [...variable.activities] : [],
        // 文件类对象的持久化附件（值即文件；保存后值列显示文件名，回放注入绝对路径）
        attachment: variable.file ? { name: variable.file.name, path: variable.file.path } : undefined,
        source: variable.source || "input",
        value: variable.defaultValue || "",
      });
    }
    syncPersistedReferenceFileRows(item);
    item.referenceLoadError = "";
    item.referenceVariablesLoaded = true;
    return true;
  } catch (error) {
    if (item.referenceVariablesGeneration !== generation) return false;
    item.referenceLoadError = error instanceof Error ? error.message : String(error);
    console.error("[reference] Unable to load flow variables:", error);
    return false;
  } finally {
    if (item.referenceVariablesGeneration === generation)
      item.referenceVariablesLoading = false;
  }
}

/**
 * 持久化文件行 ←→ flow.referenceFiles 对账：会话内的持久化行全部移除后按
 * 落盘元数据重建（重启后文件行不丢）。
 * @param {object|null} item 录制项
 * @returns {void}
 */
function syncPersistedReferenceFileRows(item) {
  if (!item || !Array.isArray(item.references)) return;
  item.references = item.references.filter((reference) => !reference.persistedId);
  const entries = item.referenceFlow?.referenceFiles || [];
  for (const entry of entries) {
    item.references.push({
      id: "reference-" + ++referenceSequence,
      kind: "file",
      persistedId: entry.id,
      name: entry.name,
      type: entry.type,
      persisted: true,
    });
  }
}

/**
 * 上传/删除后的持久化文件刷新：重新加载 flow 元数据并重建文件行。
 * @param {object|null} item 录制项
 * @returns {Promise<void>}
 */
async function refreshPersistedReferenceFiles(item) {
  if (!item?.recordingId || !item.flowFile) return;
  try {
    const flow = await host.flow.load(item.flowFile);
    item.referenceFlow = flow;
    syncPersistedReferenceFileRows(item);
  } catch (error) {
    console.error("[reference] Unable to refresh persisted files:", error);
  }
}

/**
 * Reference 清单 → Flow 变量定义数组（persistReferenceVariables 的载荷；
 * 也被合并管线复用）。secret 变量不带 defaultValue（值保持模板引用）。
 * @param {Array<object>} references Reference 清单
 * @returns {Array<object>} Flow 变量定义
 */
function referenceVariableDefinitions(references) {
  return references
    .filter((reference) => reference.kind === "variable")
    .map((reference) => ({
      name: reference.name,
      label: reference.label || undefined,
      type: reference.variableType || "string",
      ...(!reference.secret ? { defaultValue: reference.value ?? "" } : {}),
      secret: !!reference.secret,
      required: reference.required || undefined,
      rules: reference.rules || undefined,
      locator: reference.locator || undefined,
      activities:
        reference.activities && reference.activities.length
          ? reference.activities
          : undefined,
      ...(reference.attachment ? { file: { ...reference.attachment } } : {}),
      source: reference.source || "input",
    }));
}

/**
 * 回放前的 Reference 变量取值：确保已水合并抛出加载错误，
 * 返回 name → 值 的映射供回放注入。
 * @param {object} item 录制项
 * @returns {Promise<Record<string, string>>} 变量名 → 当前值
 * @throws {Error} 水合失败（referenceLoadError 非空）
 */
async function referenceVariablesForReplay(item) {
  await hydrateReferenceVariables(item);
  if (item.referenceLoadError)
    throw new Error(`Unable to load Reference variables: ${item.referenceLoadError}`);
  return Object.fromEntries(
    ensureReferenceFiles(item)
      .filter((reference) => reference.kind === "variable")
      .map((reference) => [reference.name, reference.value ?? ""]),
  );
}

window.referenceVariablesForReplay = referenceVariablesForReplay;

/**
 * 回放闸门拒绝（6.5）：一次性列出全部违规（对象 label + 规则 + 原因），
 * 切到 Reference 页签重渲染。bridge（现 run-controller）的回放/接管 catch 里
 * 解析 REFERENCE_VALIDATION 前缀错误后调用。
 * @param {object|null} item 录制项
 * @param {Array<{label?: string, name?: string, reason: string}>} issues 违规清单
 * @returns {void}
 */
window.showReferenceGateIssues = function showReferenceGateIssues(item, issues) {
  if (!item) return;
  item.referenceGateIssues = Array.isArray(issues) ? issues : [];
  if (item.referenceGateIssues.length) {
    item.resultTab = "Reference";
    showFlowlinkNotice(
      "回放启动前校验未通过：" +
        item.referenceGateIssues
          .map((issue) => `${issue.label || issue.name}：${issue.reason}`)
          .join("；"),
      "warn",
    );
  }
  renderSummaryWorkspace();
};

/**
 * 解析主进程闸门结构化错误（REFERENCE_VALIDATION:<json>）；非该类错误返回 null。
 * @param {unknown} message 错误消息
 * @returns {Array<object>|null} 违规清单；非闸门错误或解析失败为 null
 */
window.parseReferenceGateError = function parseReferenceGateError(message) {
  if (typeof message !== "string") return null;
  const marker = message.indexOf("REFERENCE_VALIDATION:");
  if (marker < 0) return null;
  try {
    const issues = JSON.parse(message.slice(marker + "REFERENCE_VALIDATION:".length));
    return Array.isArray(issues) ? issues : null;
  } catch {
    return null;
  }
};

/**
 * Reference 变量与附件的原子保存（经 host.flow.updateVariables，version+1、
 * .bak）。附件与元数据同一次保存；无录制 id / flowFile 时返回 undefined
 * （界面草稿没有可落盘的目标）。
 * @param {object} item 录制项
 * @param {Array<object>} references Reference 清单
 * @param {Array<object>} [attachments] 上传的附件（随本次保存写入）
 * @returns {Promise<object|undefined>} 落盘后的变量表；无可落盘目标为 undefined
 */
async function persistReferenceVariables(item, references, attachments) {
  if (!item.recordingId || !item.flowFile)
    return undefined;
  // 附件与元数据同一次原子保存（version+1，.bak）；返回落盘后的变量表（含附件元数据）
  return host.flow.updateVariables({
    taskCode: appState.currentFlow?.code || appState.activeFlowKey,
    recordingId: item.recordingId,
    variables: referenceVariableDefinitions(references),
    ...(attachments?.length ? { attachments } : {}),
  });
}


  // 模块叶子；目录级命名空间 UI.panels.reference 由本模块创建。
  UI.panels.reference.referenceFiles = { referenceSequence, ensureReferenceFiles, invalidateReferenceVariables, hydrateReferenceVariables, syncPersistedReferenceFileRows, refreshPersistedReferenceFiles, referenceVariableDefinitions, persistReferenceVariables };
})(window.FlowLinkUI = window.FlowLinkUI || {});
