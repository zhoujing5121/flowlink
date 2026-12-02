/**
 * 素材列表：录制项的渲染与选择、Import 菜单、Refine（合并选中录制）、删除录制。
 *
 * 职责边界：只管左侧素材列表及其对话框。合并 Flow 时优先读取各录制已持久化的 Flow
 * （经 UI.host.flow / recording）；Refine 表单与 AI 生成属于 ai/，列表只负责转接。
 * 循环依赖：Import → 开始录制属于 recordingControls（在本模块之后加载），经命名空间在调用期解析。
 * 过渡期：Reference / AI 面板仍在 app.js，经 legacy-global 标记引用。
 * 主要使用方：workspace/layout.js、tasks/profile-drawer.js（loadTaskDetails）。
 * @requires core.namespace, core.dom, core.state, host.hostApi, sharedUi.dialogs, workspace.layout, recording.browserToolbar, panels.process.model
 */

"use strict";

/* legacy-global: appendAIMessage, currentAssistantContext, renderAIPanel */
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

  function refineSelection(state) {
    // Refine 需要至少一个已分析的录制，且不能混入未分析的录制（与点击处理同一判定）。
    const chosen = state.items.filter((item) => item.checked && item.analyzed);
    const hasUnanalyzed = state.items.some((item) => item.checked && !item.analyzed);
    return { chosen, ready: chosen.length > 0 && !hasUnanalyzed, hasUnanalyzed };
  }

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

  function maxPageIndex(steps) {
    let max = 0;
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

  function syncSelectAll() {
    const state = recordingSession(),
      all = byId("recordingAll");
    if (!all) return;
    const total = state.items.length,
      checked = state.items.filter((item) => item.checked).length;
    all.checked = total > 0 && checked === total;
    all.indeterminate = checked > 0 && checked < total;
  }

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

  function closeImportMenu() {
    const menu = byId("recordingImportMenu");
    if (menu) {
      menu.hidden = true;
      byId("prepareRecording")?.setAttribute("aria-expanded", "false");
    }
  }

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

  function updateSummaryState() {
    const state = recordingSession(),
      button = byId("summarizeRecordings");
    if (!button) return;
    const busy = state.stage === "recording" || state.stage === "preparing";
    button.disabled = busy || !refineSelection(state).ready;
  }

  function summarizeRecordings() {
    const state = recordingSession();
    // 与 updateSummaryState 相同的守卫：守卫失败时给出可见提示而不是静默返回。
    if (state.stage === "recording" || state.stage === "preparing") return;
    const { chosen, ready, hasUnanalyzed } = refineSelection(state);
    if (!ready) {
      state.aiOpen = true;
      workspaceLayout.renderRecordingWorkspace();
      appendAIMessage(
        currentAssistantContext(),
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
    renderAIPanel();
    byId("assistantInput")?.focus();
  }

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

  // ---- 顶层事件绑定（模块加载时执行；入口收口时迁入 boot.js）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数，因此可以先于 app.js 执行。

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
