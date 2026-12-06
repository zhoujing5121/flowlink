/**
 * 素材列表：录制项的渲染与选择、Import 菜单、Refine（合并选中录制）、删除录制。
 *
 * 职责边界：只管左侧素材列表及其对话框。合并 Flow 时优先读取各录制已持久化的 Flow
 * （经 UI.host.flow / recording）；Refine 表单与 AI 生成属于 ai/，列表只负责转接。
 * 循环依赖：Import → 开始录制属于 recordingControls（在本模块之后加载），经命名空间在调用期解析。
 * 主要使用方：workspace/layout.js、tasks/profile-drawer.js（loadTaskDetails）。
 * @requires core.namespace, core.dom, core.state, host, panels.process.model, recording, recording.browserToolbar, sharedUi.dialogs, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { appState, recordingSession } = UI.require(UI.core, "state", ["appState", "recordingSession"]);
  const { confirmWorkspaceAction } = UI.require(UI.sharedUi, "dialogs", ["confirmWorkspaceAction"]);
  const workspaceLayout = UI.require(UI.workspace, "layout");
  const { updateRecordingActionButton } = UI.require(UI.recording, "browserToolbar", ["updateRecordingActionButton"]);
  const recordingModules = UI.require(UI, "recording");
  // panels/reference 在本模块之后加载：经根在调用期取用（design D5 补充）。
  const panelsRoot = UI.panels;
  const host = UI.require(UI, "host");
  const { ensureProcessGroups, rebuildItemTestFlow } = UI.require(UI.panels.process, "model", [
    "ensureProcessGroups",
    "rebuildItemTestFlow",
  ]);

  /**
   * Refine 选择判定：需要至少一个已分析的录制，且不能混入未分析的录制
   * （与勾选处理同一判定，避免两处规则漂移）。
   * @param {object} state 录制会话状态
   * @returns {{chosen: object[], ready: boolean, hasUnanalyzed: boolean}} 选中集合与就绪判定
   */
  function refineSelection(state) {
    // Refine 需要至少一个已分析的录制，且不能混入未分析的录制（与点击处理同一判定）。
    const chosen = state.items.filter((item) => item.checked && item.analyzed);
    const hasUnanalyzed = state.items.some((item) => item.checked && !item.analyzed);
    return { chosen, ready: chosen.length > 0 && !hasUnanalyzed, hasUnanalyzed };
  }

  /**
   * 合并后的 Flow 为每段源录制分配互不重叠的页面索引区间；同时递归调整嵌套
   * 分组，确保标签页引用（page.index 与 switchTab/closeTab 的 index）仍然一致。
   * @param {Array<object>} steps 一段录制的 Flow 步骤
   * @param {number} offset 该段的页面索引偏移量
   * @returns {Array<object>} 偏移后的步骤克隆（不修改入参）
   */
  function offsetFlowSteps(steps, offset) {
    // 合并后的 Flow 为每段源录制分配互不重叠的页面索引区间；
    // 同时递归调整嵌套分组，确保标签页引用仍然一致。
    return steps.map((step) => {
      const clone = { ...step };
      if (clone.page?.index !== undefined)
        clone.page = { ...clone.page, index: clone.page.index + offset };
      if (
        (clone.kind === "switchTab" || clone.kind === "closeTab") &&
        typeof clone.index === "number"
      )
        clone.index += offset;
      if (clone.kind === "group" && Array.isArray(clone.steps))
        clone.steps = offsetFlowSteps(clone.steps, offset);
      return clone;
    });
  }

  /**
   * 步骤树里的最大页面索引（含嵌套分组），决定下一段录制的偏移起点。
   * @param {Array<object>} steps Flow 步骤树
   * @returns {number} 最大页面索引；没有带页面的步骤为 0
   */
  function maxPageIndex(steps) {
    let max = 0;
    /**
     * 递归遍历，顺路更新外层的 max 闭包变量。
     * @param {Array<object>} list 当前层级的步骤列表
     * @returns {void}
     */
    function visit(list) {
      for (const step of list) {
        if (step.page?.index !== undefined) max = Math.max(max, step.page.index);
        if (
          (step.kind === "switchTab" || step.kind === "closeTab") &&
          typeof step.index === "number"
        )
          max = Math.max(max, step.index);
        if (step.kind === "group" && Array.isArray(step.steps)) visit(step.steps);
      }
    }
    visit(steps);
    return max;
  }

  /**
   * 界面推导数据 → 最小可用 ElementRef（原型演示录制没有真实元素证据）。
   * 只满足 schema 校验与展示，回放按 text 候选解析。
   * @param {string} label 元素展示文本
   * @returns {object} 合成的 ElementRef
   */
  function minimalElementRef(label) {
    const text = String(label || "");
    return {
      observed: {
        tag: "div",
        attributes: {},
        text,
        rect: { x: 0, y: 0, width: 100, height: 24 },
        scroll: { x: 0, y: 0 },
        viewport: { width: 1280, height: 720 },
        dpr: 1,
        recordedAt: Date.now(),
      },
      candidates: [{ kind: "text", value: text, score: 0, source: "record" }],
      fingerprint: { tag: "div", attrs: {}, stableHash: "" },
      description: text,
    };
  }

  /**
   * 界面步骤明细 → Flow 步骤（原型演示录制的回退推导；type 兼容中英文标签）。
   * target 用 minimalElementRef 合成。
   * @param {{type?: string, target?: string, value?: string, url?: string}} detail 步骤明细
   * @param {string} stepId 新步骤 id
   * @param {number} pageIndex 页面索引（0 时不带 page 字段）
   * @returns {object} Flow 步骤对象
   */
  function stepDetailToFlowStep(detail, stepId, pageIndex) {
    const base = {
      id: stepId,
      page: pageIndex > 0 ? { index: pageIndex } : undefined,
    };
    const type = detail.type || "action";
    const url = detail.url || "";
    if (type === "open" || type === "navigate" || type === "打开页面")
      return { ...base, kind: "navigate", url: url || "about:blank" };
    if (type === "input" || type === "填写" || type === "输入")
      return {
        ...base,
        kind: "input",
        target: minimalElementRef(detail.target),
        value: detail.value || "",
        clear: true,
      };
    if (type === "select" || type === "选择")
      return {
        ...base,
        kind: "select",
        target: minimalElementRef(detail.target),
        value: detail.value || "",
      };
    return { ...base, kind: "click", target: minimalElementRef(detail.target) };
  }

  /**
   * 合并选中录制为一个 Flow：优先使用每段录制对应的已持久化 Flow，仅对原型
   * 演示录制回退到界面推导的数据（stepDetailToFlowStep）。页面索引偏移避免
   * 不同录制的标签页编号冲突；变量按名称去重合并。没有任何步骤时
   * 兜底一条导航步骤保证 Flow 合法。
   * @param {Array<object>} chosen 参与合并的录制项
   * @param {object} combined 界面合并项（id/name/url 取自它）
   * @returns {Promise<object>} 合并后的 Flow（未落盘）
   */
  async function buildMergedFlow(chosen, combined) {
    // 优先使用每段录制对应的已持久化 Flow；仅对原型演示录制回退到界面推导的数据。
    // 页面索引偏移用于避免不同录制的标签页编号冲突。
    const mergedSteps = [];
    const mergedVariables = new Map();
    let pageOffset = 0;
    for (const item of chosen) {
      let steps = [];
      if (item.flowFile) {
        try {
          const flow = await host.flow.load(item.flowFile);
          steps = flow?.steps || [];
          for (const variable of flow?.variables || []) {
            if (!mergedVariables.has(variable.name))
              mergedVariables.set(variable.name, variable);
          }
        } catch (err) {
          console.error("[merge] load flow failed:", err);
        }
      }
      if (!steps.length && item.stepDetails) {
        steps = item.stepDetails.map((detail, i) =>
          stepDetailToFlowStep(
            detail,
          `${item.id}-step-${i}`,
            (detail.tab || 1) - 1,
          ),
        );
      }
      if (steps.length) {
        mergedSteps.push(...offsetFlowSteps(steps, pageOffset));
        pageOffset += maxPageIndex(steps) + 1;
      }
    }
    if (!mergedSteps.length)
      mergedSteps.push({
        id: "step-0",
        kind: "navigate",
        url: combined.url || "about:blank",
      });
    return {
      schemaVersion: 1,
      id: combined.id,
      title: combined.name,
      version: 1,
      createdAt: new Date().toISOString(),
      meta: {
        env: {
          startUrl: combined.url || "about:blank",
          viewport: { width: 1280, height: 720 },
          dpr: 1,
        },
        recorder: { name: "FlowLink", version: "1.0.0" },
      },
      variables: [...mergedVariables.values()],
      steps: mergedSteps,
    };
  }

  /**
   * 同步全选框的三态（全选/全不选/半选 indeterminate）。
   * @returns {void}
   */
  function syncSelectAll() {
    const state = recordingSession(),
      all = byId("recordingAll");
    if (!all) return;
    const total = state.items.length,
      checked = state.items.filter((item) => item.checked).length;
    all.checked = total > 0 && checked === total;
    all.indeterminate = checked > 0 && checked < total;
  }

  /**
   * 绑定素材列表的事件并渲染：全选框、Import 菜单、Refine 按钮。
   * 列表 DOM 在两种排列间移动，每次渲染后都要重新绑定。
   * @returns {void}
   */
  function bindRecordingList() {
    const state = recordingSession();
    renderRecordingItems();
    byId("recordingAll").onchange = (e) => {
      state.allExplicit = e.target.checked;
      state.items.forEach((item) => (item.checked = e.target.checked));
      renderRecordingItems();
      syncSelectAll();
    };
    updateRecordingActionButton();
    byId("summarizeRecordings").onclick = summarizeRecordings;
    const menu = byId("recordingImportMenu");
    if (menu)
      menu.onclick = (e) => {
        const option = e.target.closest("[data-import-action]");
        if (option) runImportAction(option.dataset.importAction);
      };
  }

  /**
   * 收起 Import 子菜单并复位主按钮的 aria-expanded；菜单不存在时静默返回。
   * @returns {void}
   */
  function closeImportMenu() {
    const menu = byId("recordingImportMenu");
    if (menu) {
      menu.hidden = true;
      byId("prepareRecording")?.setAttribute("aria-expanded", "false");
    }
  }

  /**
   * Import 菜单动作分发："browser" 进录制准备，"goal" 打开 AI 面板并把输入框
   * 切到目标描述占位。未知动作忽略。
   * @param {string} action 菜单动作名
   * @returns {void}
   */
  function runImportAction(action) {
    closeImportMenu();
    const state = recordingSession();
    if (action === "browser") {
      void recordingModules.recordingControls.prepareRecording();
      return;
    }
    if (action === "goal") {
      state.aiOpen = true;
      workspaceLayout.renderRecordingWorkspace();
      const input = byId("assistantInput");
      if (input) {
        input.placeholder = "Describe the goal to capture…";
        input.focus();
      }
    }
  }

  /**
   * 渲染录制项行并绑定列表级事件委托（勾选、打开、删除）。
   * 行内控件经 data-* 钩子定位；删除按钮在录制中禁用。
   * @returns {void}
   */
  function renderRecordingItems() {
    const state = recordingSession();
    if (!byId("recordingItems")) return;
    byId("recordingItems").replaceChildren(
      ...state.items.map((item) => {
        const row = rowTemplate("recordingItemRowTemplate").cloneNode(true);
        row.classList.toggle("current", state.focused === item.id);
        const check = row.querySelector(".recording-check");
        check.dataset.recordingCheck = item.id;
        check.setAttribute("aria-label", "Select " + item.name);
        check.checked = !!item.checked;
        const name = row.querySelector(".recording-row-name");
        name.dataset.recordingOpen = item.id;
        name.textContent = item.name;
        const remove = row.querySelector(".recording-delete");
        remove.dataset.recordingDelete = item.id;
        remove.setAttribute("aria-label", "Delete " + item.name);
        remove.disabled = state.stage === "recording";
        return row;
      }),
    );
    byId("recordingItems").onchange = (e) => {
      const id = e.target.dataset.recordingCheck;
      if (!id) return;
      const item = state.items.find((item) => item.id === id);
      if (item) item.checked = e.target.checked;
      state.allExplicit = false;
      syncSelectAll();
      updateSummaryState();
    };
    byId("recordingItems").onclick = (e) => {
      const remove = e.target.closest("[data-recording-delete]");
      if (remove) {
        deleteRecording(remove.dataset.recordingDelete);
        return;
      }
      const id = e.target.closest("[data-recording-open]")?.dataset.recordingOpen;
      if (!id || state.stage === "recording") return;
      const item = state.items.find((item) => item.id === id);
      if (!item) return;
      state.focused = id;
      state.view = "analysis";
      workspaceLayout.renderRecordingWorkspace();
    };
    syncSelectAll();
    updateSummaryState();
  }

  /**
   * 刷新 Refine 按钮的可用态：录制/准备中禁用，选中集合不满足
   * refineSelection 的就绪条件也禁用。
   * @returns {void}
   */
  function updateSummaryState() {
    const state = recordingSession(),
      button = byId("summarizeRecordings");
    if (!button) return;
    const busy = state.stage === "recording" || state.stage === "preparing";
    button.disabled = busy || !refineSelection(state).ready;
  }

  /**
   * Refine 按钮入口：守卫失败时打开 AI 面板给出可见原因（勾选快照
   * state.aiRefineSources 是 refine 表单路径的唯一来源）；通过后打开
   * AI 面板的欢迎选项菜单（merge/generate/optimize）。
   * @returns {void}
   */
  function summarizeRecordings() {
    const state = recordingSession();
    // 与 updateSummaryState 相同的守卫：守卫失败时给出可见提示而不是静默返回。
    if (state.stage === "recording" || state.stage === "preparing") return;
    const { chosen, ready, hasUnanalyzed } = refineSelection(state);
    if (!ready) {
      state.aiOpen = true;
      workspaceLayout.renderRecordingWorkspace();
      UI.ai.aiPane.appendAIMessage(
        UI.ai.aiPane.currentAssistantContext(),
        "assistant",
        hasUnanalyzed
          ? "Refine needs analyzed recordings only. The current selection includes recordings that have not finished analysis; uncheck them and try again."
          : "Select at least one analyzed recording to refine.",
      );
      return;
    }
    // Refine 打开欢迎选项菜单（merge/generate/optimize）；选 optimize 才进入
    // 预设勾选+自由文本表单。进入分析页本身不再自动弹出任何欢迎选项。
    // 勾选快照是 refine 表单路径的唯一来源（提交时显式使用，不做聊天粘性）。
    state.refineMenuOpen = true;
    state.aiRefineSources = chosen;
    state.aiOpen = true;
    workspaceLayout.renderRecordingWorkspace();
    UI.ai.aiPane.renderAIPanel();
    byId("assistantInput")?.focus();
  }

  /**
   * 将选中的已分析录制合并为一个界面项，并在展示前保存合并后的 Flow
   * （buildMergedFlow + host.recording.persistMerged）。保存失败时界面项
   * 仍可查看，但 Test 标签页没有可回放的已保存录制。合并项插在最后一段
   * 源录制之后并聚焦。
   * @returns {Promise<void>}
   */
  async function confirmRecordingSummary() {
    // 将选中的已分析录制合并为一个界面项，并在展示前保存合并后的 Flow。
    // 即使保存失败，该项仍可供界面查看，但 Test 标签页没有可回放的已保存录制。
    const state = recordingSession(),
      chosen = state.items.filter((item) => item.checked && item.analyzed);
    if (chosen.length < 2) {
      byId("summaryDialog").close();
      return;
    }
    const references = chosen
      .flatMap((item) => panelsRoot.reference.referenceFiles.ensureReferenceFiles(item))
      .map((file) => ({ ...file, id: "reference-" + ++panelsRoot.reference.referenceFiles.referenceSequence }));
    const combinedSteps = chosen.flatMap((item) => item.steps || []);
    const combinedDetails = chosen.flatMap((item) => item.stepDetails || []);
    const combinedScreenshots = chosen
      .flatMap((item) => item.media?.screenshots || [])
      .slice(0, combinedSteps.length);
    const combinedGroups = [];
    let offset = 0;
    let groupSeq = 0;
    for (const item of chosen) {
      const groups = ensureProcessGroups(item);
      for (const g of groups) {
        combinedGroups.push({
          id: "group-" + ++appState.processGroupSequence,
          name: g.name,
          count: g.count,
          start: offset,
          number: String(++groupSeq).padStart(2, "0"),
          tab: g.tab,
          url: g.url,
        });
        offset += g.count;
      }
    }
    const combined = {
      id: "recording-" + Date.now().toString(36) + "-" + ++appState.recordingSequence,
      name: "Refined " + appState.recordingSequence,
      url: chosen[chosen.length - 1].url,
      checked: false,
      summary: true,
      analyzed: true,
      recorded: false,
      references,
      resultTab: "Process",
      media: {
        videoURL: chosen[chosen.length - 1].media?.videoURL || "",
        screenshots: combinedScreenshots,
      },
      steps: combinedSteps,
      stepDetails: combinedDetails,
      processGroups: combinedGroups,
      sourceIds: chosen.flatMap((item) => item.sourceIds || [item.id]),
    };
    try {
      const flow = await buildMergedFlow(chosen, combined);
      const recording = await host.recording.persistMerged({
        taskCode: appState.currentFlow?.code || appState.activeFlowKey,
        flow,
        name: combined.name,
      });
      combined.recordingId = recording.id;
      combined.flowFile = recording.flowFile;
      combined.artifactsDir = recording.artifactsDir;
      rebuildItemTestFlow(combined);
    } catch (err) {
      console.error("[merge] persist failed:", err);
    }
    const lastIndex = state.items.findIndex(
      (item) => item.id === chosen[chosen.length - 1].id,
    );
    state.items.splice(lastIndex + 1, 0, combined);
    state.items.forEach((item) => (item.checked = false));
    state.focused = combined.id;
    state.view = "analysis";
    state.stage = "done";
    state.allExplicit = false;
    byId("summaryDialog").close();
    workspaceLayout.renderRecordingWorkspace();
    syncSelectAll();
    document.querySelector('[data-recording-open="' + combined.id + '"]').focus();
  }

  /**
   * 删除录制：捕获过程中禁止；文件级删除失败（IPC 报错）时中止并 alert，
   * 不从列表移除（避免界面与磁盘状态分叉）。删除当前选中项时先选定相邻项
   * 并推导后续视图/阶段，再重新渲染。
   * @param {string} id 录制项 id
   * @returns {Promise<void>}
   */
  async function deleteRecording(id) {
    // 捕获过程中禁止删除。若删除的是当前选中项，先选定相邻项并推导后续视图/阶段，
    // 再重新渲染。
    const state = recordingSession();
    if (state.stage === "recording" || state.stage === "preparing") return;
    const index = state.items.findIndex((item) => item.id === id);
    if (index < 0) return;
    if (
      !(await confirmWorkspaceAction(
      `Delete recording “${state.items[index].name}”?`,
      ))
    )
      return;
    const itemToDelete = state.items[index];
    if (itemToDelete.recordingId) {
      try {
        await host.tasks.removeRecording(
          appState.currentFlow?.code || appState.activeFlowKey,
          itemToDelete.recordingId,
        );
      } catch (err) {
        console.error("Could not delete recording files:", err);
        alert("Could not delete recording: " + err.message);
        return;
      }
    }
    const wasFocused = state.focused === id;
    state.items.splice(index, 1);
    state.allExplicit = false;
    if (!state.items.length) state.aiOpen = false;
    if (wasFocused) {
      state.view = state.items.length ? "analysis" : "browser";
      const next = state.items[Math.min(index, state.items.length - 1)];
      state.focused = next?.id || null;
      state.stage = next ? "done" : "guide";
      if (next) {
        state.url = next.url;
        state.history = [next.url];
        state.historyIndex = 0;
      }
    }
    workspaceLayout.renderRecordingWorkspace();
    const next = state.items[Math.min(index, state.items.length - 1)];
    if (next)
      document.querySelector('[data-recording-delete="' + next.id + '"]').focus();
    else byId("prepareRecording").focus();
  }

  // ---- 顶层事件绑定（模块加载时执行）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数；4.12 收口后仍留在本模块，
  // 抽到 boot.js 会让触发控件与回调的对应关系跨文件分散。

  // Import 子菜单在点击页面其他位置或按 Escape 时关闭。
  document.addEventListener("click", (e) => {
    const menu = byId("recordingImportMenu");
    if (menu && !menu.hidden && !e.target.closest(".recording-import"))
      closeImportMenu();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeImportMenu();
  });

  byId("summaryCancel").onclick = () => {
    byId("summaryDialog").close();
    byId("summarizeRecordings").focus();
  };

  byId("summaryClose").onclick = byId("summaryCancel").onclick;

  byId("summaryDialog").addEventListener("cancel", (e) => {
    e.preventDefault();
    byId("summaryCancel").click();
  });

  byId("summaryYes").onclick = confirmRecordingSummary;

  UI.recording = UI.recording || {};
  UI.recording.recordingList = {
    bindRecordingList,
    closeImportMenu,
    renderRecordingItems,
    deleteRecording,
    stepDetailToFlowStep,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
