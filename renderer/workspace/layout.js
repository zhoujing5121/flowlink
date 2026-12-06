/**
 * 工作区框架：Profile / Design 页签切换、录制布局副本、浏览器视图与分析视图的两种排列、
 * 结果页签条、分栏拖拽，以及 AI 浮动开关的落位。
 *
 * 职责边界：负责"什么视图显示在哪"。各结果页签的内容经页签注册表分发
 * （workspace/tabs.js），浏览器标签页的原生操作属于 recording/；本模块不发起 IPC。
 * 两个渲染函数每次返回（含提前 return）都发出 workspace:rendered，宿主据此重新测量
 * 原生浏览器视图的矩形。
 * 循环依赖：recording/ 在本模块之后加载，mountBrowserSurface、bindRecordingList、resetTestBrowser
 * resetTestBrowser 经 UI.recording 命名空间在调用期解析。panels/process 的 panel 在本模块
 * 之后加载，renderSummaryWorkspace 经 UI.panels.process 命名空间在调用期调用其 bindProcessMap。
 * 主要使用方：tasks/、recording/、panels/*、ai/。
 * @requires core.namespace, core.dom, core.events, core.state, panels.instruction.instructionPersist, panels.metric.metricPanel, panels.process, panels.process.model, panels.process.panel, panels.record.recordPanel, panels.reference.referencePanel, sharedUi.stepEditor, workspace.tabs
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { appState, recordingSession, currentAssistantItem } = UI.require(UI.core, "state", ["appState", "recordingSession", "currentAssistantItem"]);
  const tabsRegistry = UI.require(UI.workspace, "tabs");
  const { bindStepEditor } = UI.require(UI.sharedUi, "stepEditor", ["bindStepEditor"]);
  // panels/process.model 在本模块之前加载（结果页水合用），panel 与 panels/instruction
  // 在之后加载：持有命名空间根，bindProcessMap（panel）与切换时的编辑冲刷
  // （instruction.persist.flushAllInstructionEdits）在调用期取属性。
  const processNamespace = UI.require(UI.panels, "process");
  const panelsRoot = UI.panels;
  // 循环依赖：recording/ 的各模块在本模块之后加载，只在调用期经命名空间取用。
  const recordingModules = UI.recording || (UI.recording = {});
  const events = UI.require(UI.core, "events");

  // 使用原生指针和键盘调整尺寸，不额外添加布局标签或图标。
  let workspaceResizeObserver;

  /**
   * 切换抽屉的 Profile / Design 页签。录制过程中不允许离开 Design（录制的布局
   * 副本与原生视图状态绑定在 Design 排列上）；同时切换控件和工作区，
   * 确保两者的无障碍状态一致。
   * @param {string} view "Profile" 或 "Design"
   * @returns {void}
   */
  function showDrawerTab(view) {
    // 录制过程中不允许离开 Design；同时切换控件和工作区，确保两者的无障碍状态一致。
    const state = recordingSession();
    if (state.stage === "recording" && view !== "Design") return;
    appState.drawerView = view;
    const design = view === "Design";
    byId("profilePanel").hidden = design;
    byId("designPanel").hidden = !design;
    for (const name of ["Profile", "Design"]) {
      const button = byId(name === "Profile" ? "profileTab" : "designTab");
      button.setAttribute("aria-selected", String(name === view));
      button.tabIndex = name === view ? 0 : -1;
    }
    byId("previous").hidden = !design;
    byId("profileSave").hidden = design;
    byId("profileSaveStatus").hidden = design;
    byId("next").disabled = design;
    if (design) renderRecordingWorkspace();
    else UI.ai.aiPane.renderAIPanel();
  }

  /**
   * 保证当前任务的录制布局副本在 #designPanel 里且是唯一活动副本。每个 Flow
   * 独立一份副本（dataset.flow 标记）；非活动副本的元素 id 全部加后缀改名、
   * 活动副本恢复原始 id——byId() 的工作区优先查找规则依赖这一点，
   * 否则多个副本的同名 id 互相遮蔽。
   * @returns {HTMLElement} 当前任务的布局根元素
   */
  function ensureRecordingLayout() {
    // 布局副本沿用模板中的 ID。先重命名非活动副本的 ID，再恢复当前副本的原始 ID，
    // 以维持 byId() 的查找规则。
    const state = recordingSession();
    if (!state.workspaceElement) {
      const template = document.getElementById("recordingLayoutTemplate");
      const layout = template.content.firstElementChild.cloneNode(true);
      layout.dataset.flow = appState.activeFlowKey;
      state.workspaceElement = layout;
      byId("designPanel").appendChild(layout);
    }
    for (const layout of byId("designPanel").children) {
      if (!layout.classList.contains("recording-layout")) continue;
      const active = layout === state.workspaceElement;
      if (!active && !layout.hidden) {
        for (const element of layout.querySelectorAll("[id]")) {
          element.dataset.workspaceId = element.id;
          element.id += "--" + layout.dataset.flow;
        }
      }
      if (active) {
        for (const element of layout.querySelectorAll("[data-workspace-id]")) {
          element.id = element.dataset.workspaceId;
          delete element.dataset.workspaceId;
        }
      }
      layout.hidden = !active;
    }
    state.workspaceElement.classList.toggle(
      "is-recording",
      state.stage === "recording",
    );
    byId("drawer").classList.toggle("recording-open", state.stage === "recording");
    return state.workspaceElement;
  }

  /**
   * 浏览视图排列：浏览器占据主区、结果面板折叠，AI 面板挂在浏览器侧。
   * 分析和实时浏览是同一布局的两种排列方式：移动或隐藏现有浏览器/结果节点，
   * 而不是重建浏览器，以保留各标签页的页面和捕获状态。
   * @returns {void}
   */
  function renderRecordingWorkspace() {
    // 分析和实时浏览是同一布局的两种排列方式。移动或隐藏现有浏览器/结果节点，
    // 而不是重建浏览器，以保留各标签页的页面和捕获状态。
    const state = recordingSession(),
      focused = currentAssistantItem();
    if (state.view === "analysis" && focused?.analyzed) {
      renderSummaryWorkspace();
      // 每次渲染返回后通知宿主重新测量原生浏览器视图的矩形（取代原先 bridge.js 的运行时包装）。
      events.emit("workspace:rendered");
      return;
    }
    const layout = ensureRecordingLayout(),
      results = layout.querySelector(".recording-results");
    layout.classList.remove("is-test");
    const testShell = layout.querySelector(".test-tab-shell");
    if (testShell) testShell.hidden = true;
    if (results) {
      results.hidden = true;
      results
        .querySelector('[id="aiToggle"]')
        ?.setAttribute("id", "analysisAIToggle");
      results.querySelectorAll("video").forEach((video) => video.pause());
    }
    if (state.browserElement) {
      state.browserElement.hidden = false;
      state.browserElement
        .querySelector('[id="browserAIToggle"]')
        ?.setAttribute("id", "aiToggle");
    }
    recordingModules.browserToolbar.mountBrowserSurface();
    syncFloatingAIDock(state.browserElement);
    recordingModules.recordingList.bindRecordingList();
    bindWorkspaceResize();
    UI.ai.aiPane.renderAIPanel();
    events.emit("workspace:rendered");
  }

  /**
   * 分析视图排列：结果页签区占据主区（Test 页签时浏览器换位到 Test 外壳），
   * 按页签注册表分发填充，并接好页签切换（含键盘导航与进入 Test 自动回放）。
   * 跨模块的页签内容绑定（Instruction 冲刷、Reference/Metric/Record 接线）
   * 都在这里统一调用。
   * @returns {void}
   */
  function renderSummaryWorkspace() {
    // 结果标签页共用一个工作区，并在 Test 与其他标签页之间移动浏览器。
    // Test 浏览器按录制项标记重置，避免每次渲染都重复执行异步初始化。
    const state = recordingSession(),
      item = currentAssistantItem();
    // 焦点可能指向不存在的录制（跨会话的迟到回调曾把它写坏）：回到浏览器视图，
    // 而不是在下面的 item.resultTab 上抛 TypeError、把渲染打断成半截布局。
    if (!item) {
      state.view = "browser";
      renderRecordingWorkspace();
      events.emit("workspace:rendered");
      return;
    }
    const active = item.resultTab || "Process";
    // 切走标签页/录制项前，冲掉 Instruction 未保存的防抖编辑（best effort）。
    panelsRoot.instruction.instructionPersist.flushAllInstructionEdits();
    state.view = "analysis";
    if (active === "Test" && state.testBrowserResetKey !== item.id) {
      state.testBrowserResetKey = item.id;
      void recordingModules.browserSession.resetTestBrowser(item);
    }
    if (active !== "Test") state.testBrowserResetKey = "";
    const layout = ensureRecordingLayout();
    layout.classList.toggle("is-test", active === "Test");
    const testShell = layout.querySelector(".test-tab-shell"),
      results = layout.querySelector(".recording-results"),
      tabs = layout.querySelector(".summary-tabs"),
      resultPanel = layout.querySelector("#summaryResultPanel");
    testShell.hidden = active !== "Test";
    if (active !== "Test" && state.browserElement) {
      state.browserElement.hidden = true;
      state.browserElement
        .querySelector('[id="aiToggle"]')
        ?.setAttribute("id", "browserAIToggle");
    }
    results.hidden = active === "Test";
    if (active === "Test") {
      testShell.prepend(tabs);
      const browserSlot = testShell.querySelector(".test-tab-browser-slot");
      if (state.browserElement) browserSlot.appendChild(state.browserElement);
    } else {
      results.prepend(tabs);
      layout.appendChild(results);
    }
    tabs.querySelectorAll("[data-summary-tab]").forEach((button) => {
      const selected = button.dataset.summaryTab === active;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    resultPanel.className =
      "summary-result-content " +
      (active === "Reference"
        ? "reference-active"
        : active === "Process"
          ? "process-active"
          : active === "Metric"
            ? "metric-active"
            : "");
    resultPanel.setAttribute("aria-labelledby", tabsRegistry.summaryTabId(active));
    tabsRegistry.fillResultPanel(resultPanel, active, item);
    if (active === "Test" && state.browserElement) {
      state.browserElement.hidden = false;
      recordingModules.browserToolbar.mountBrowserSurface();
    }
    byId("profileTab").disabled = false;
    byId("previous").disabled = false;
    syncFloatingAIDock(active === "Test" ? testShell : results);
    recordingModules.recordingList.bindRecordingList();
    bindWorkspaceResize();
    UI.ai.aiPane.renderAIPanel();
    bindStepEditor();
    processNamespace.panel.bindProcessMap();
    if (
      (active === "Process" || active === "Test" || active === "Instruction") &&
      item?.recordingId &&
      !item.processFlowLoaded &&
      !item.processFlowLoading &&
      !item.processFlowError
    ) {
      // Test 标签页也加载已保存 Flow：进度列表分组化需要组名/编号
      // （与 Process 图共用 ensureProcessGroups 视图）；Instruction 的编辑
      // 管线同样挂在 processFlow 上（编辑真落盘的前置条件）。
      void processNamespace.model.hydrateProcessFlow(item).then((loaded) => {
        if (
          loaded &&
          currentAssistantItem() === item &&
          (item.resultTab === "Process" ||
            item.resultTab === "Test" ||
            item.resultTab === "Instruction")
        )
          renderSummaryWorkspace();
      });
    }
    panelsRoot.reference.referencePanel.bindReferenceFiles();
    panelsRoot.metric.metricPanel.bindMetricPreferences();
    panelsRoot.record.recordPanel.bindScreenshotZoom();
    const tabButtons = tabs.querySelectorAll("[data-summary-tab]");
    /**
     * 进入 Test 后自动执行：等浏览器重置完成，且仅在没有进行中的回放时发起一次。
     * 浏览器重置是异步的，等待期间用户可能已切换任务或离开 Test 页签——
     * 发起前必须重验会话与页签状态，否则会把旧录制 id 配上新任务的 code。
     * @param {object} target 即将进入 Test 的录制项
     * @returns {void}
     */
    const autoRunTest = (target) => {
      if (!target.recordingId || !panelsRoot.test?.runController?.runFlowlinkTest)
        return;
      void (async () => {
        if (state.testResetPromise) await state.testResetPromise;
        // 浏览器重置期间用户可能已关闭本 taskflow、切换到另一个 taskflow：
        // 此时绝不能在旧录制上发起回放（runFlowlinkTest 会用新 taskflow 的 code
        // + 旧录制 id 调 IPC，主进程报「找不到该录制」且视图被拽回旧 Test 态）。
        if (recordingSession() !== state || !state.items.includes(target)) return;
        if (
          target.resultTab !== "Test" ||
          target.testRunning ||
          state.playbackInFlight
        )
          return;
        panelsRoot.test.runController.runFlowlinkTest(target);
      })();
    };
    tabButtons.forEach((button) => {
      button.onclick = () => {
        const nextTab = button.dataset.summaryTab;
        tabsRegistry.resetForTabSwitch(item, nextTab);
        if (nextTab === "Test") state.aiOpen = true;
        item.resultTab = nextTab;
        renderSummaryWorkspace();
        byId(tabsRegistry.summaryTabId(item.resultTab)).focus();
        if (nextTab === "Test") autoRunTest(item);
      };
      button.onkeydown = (e) => {
        let index = tabsRegistry.summaryTabs.indexOf(button.dataset.summaryTab);
        if (e.key === "ArrowRight") index = (index + 1) % tabsRegistry.summaryTabs.length;
        else if (e.key === "ArrowLeft")
          index = (index + tabsRegistry.summaryTabs.length - 1) % tabsRegistry.summaryTabs.length;
        else if (e.key === "Home") index = 0;
        else if (e.key === "End") index = tabsRegistry.summaryTabs.length - 1;
        else return;
        e.preventDefault();
        const nextTab = tabsRegistry.summaryTabs[index];
        tabsRegistry.resetForTabSwitch(item, nextTab);
        if (nextTab === "Test") state.aiOpen = true;
        item.resultTab = nextTab;
        renderSummaryWorkspace();
        byId(tabsRegistry.summaryTabId(item.resultTab)).focus();
        if (nextTab === "Test") autoRunTest(item);
      };
    });
    events.emit("workspace:rendered");
  }

  /**
   * AI 浮动开关的标记。开关在浏览器视图与分析视图之间搬移（全局单例），
   * 标记里写死 id="aiToggle" 以便 byId 查找与事件绑定。
   * @returns {string} 开关按钮的 HTML
   */
  function aiDockMarkup() {
    return `<button class="ai-dock" id="aiToggle" aria-label="AI" aria-expanded="${!!recordingSession().aiOpen}" aria-controls="recordingAssistant">Ai<small aria-hidden="true">✦</small></button>`;
  }

  /**
   * 给当前布局里的 aiToggle 挂点击处理（开合 AI 面板）。dock 在两种排列间搬移，
   * 每次 syncFloatingAIDock 都要重新绑定。
   * @returns {void}
   */
  function bindAIDock() {
    const toggle = byId("aiToggle");
    if (toggle)
      toggle.onclick = () => {
        const state = recordingSession();
        state.aiOpen = !state.aiOpen;
        UI.ai.aiPane.renderAIPanel();
        if (state.aiOpen) byId("assistantInput").focus();
      };
  }

  /**
   * 把 AI 浮动开关落位到 target 容器（浏览器视图或 Test 外壳 / 结果区）。
   * dock 是全局单例：先清掉散落在其他容器里的副本，再把唯一实例搬进 target；
   * target 为空时整体移除。搬移时要处理布局副本 id 后缀化留下的改名标记
   * （见函数体内的注释），否则 byId("aiToggle") 永久失效。
   * @param {Element|null} target 开关的宿主容器；null 表示移除开关
   * @returns {void}
   */
  function syncFloatingAIDock(target) {
    const existing = document.querySelector(".ai-dock");
    document.querySelectorAll(".ai-dock").forEach((dock) => {
      if (dock !== existing) dock.remove();
    });
    if (!target) {
      existing?.remove();
      return;
    }
    if (existing) {
      // dock 是全局单例，但 deactivate 的布局会被 ensureRecordingLayout 整体
      // id 后缀化——dock 若恰好留在那个布局里就会带着 aiToggle--<flow> 的 id
      // 被搬进新工作区，byId("aiToggle") 从此失效。移入时恢复原始 id（仅当没有
      // 其他元素占用，避免与浏览器工具栏按 id 互换的 aiToggle 撞车）并清掉
      // 换名标记。
      if (existing.dataset.workspaceId) {
        if (!document.getElementById(existing.dataset.workspaceId))
          existing.id = existing.dataset.workspaceId;
        delete existing.dataset.workspaceId;
      } else if (existing.id !== "aiToggle" && !document.getElementById("aiToggle")) {
        existing.id = "aiToggle";
      }
      if (existing.parentElement !== target) target.appendChild(existing);
      bindAIDock();
      return;
    }
    target.insertAdjacentHTML("beforeend", aiDockMarkup());
    bindAIDock();
  }

  /**
   * 素材列表栏的宽度限幅：下限固定 298px，上限给 AI 面板至少留 320px。
   * @param {Element} layout 当前录制布局根
   * @returns {{min: number, max: number}} 宽度范围（px）
   */
  function workspaceWidthBounds(layout) {
    const total = layout.getBoundingClientRect().width;
    return { min: 298, max: Math.max(298, total - 16 - 320) };
  }

  /**
   * 设置素材列表宽度并同步分隔条的无障碍值；限幅后写入会话状态
   * （state.listWidth），切换视图后能恢复用户调整。
   * @param {number} value 目标宽度（px）
   * @returns {void}
   */
  function setWorkspaceWidth(value) {
    const layout = byId("designPanel").querySelector(
        ".recording-layout:not([hidden])",
      ),
      separator = byId("workspaceSplitter");
    if (!layout || !separator) return;
    const limits = workspaceWidthBounds(layout),
      width = Math.max(limits.min, Math.min(limits.max, value));
    recordingSession().listWidth = width;
    layout.style.setProperty("--recording-list-width", width + "px");
    separator.setAttribute("aria-valuemin", String(limits.min));
    separator.setAttribute("aria-valuemax", String(Math.round(limits.max)));
    separator.setAttribute("aria-valuenow", String(Math.round(width)));
  }

  /**
   * 绑定分栏分隔条的指针与键盘调整。工作区 DOM 在两种排列间移动，每次渲染后
   * 都要重新绑定；ResizeObserver 让分隔条当前值与无障碍范围始终跟随可用空间。
   * @returns {void}
   */
  function bindWorkspaceResize() {
    workspaceResizeObserver?.disconnect();
    const layout = byId("designPanel").querySelector(
        ".recording-layout:not([hidden])",
      ),
      separator = byId("workspaceSplitter");
    if (!layout || !separator) return;
    const state = recordingSession();
    if (state.listWidth) setWorkspaceWidth(state.listWidth);
    /**
     * 布局尺寸变化时的重算入口：把列表当前宽度经限幅写回。
     * @returns {void}
     */
    const refresh = () => {
      if (getComputedStyle(separator).display === "none") return;
      const width =
        state.listWidth ??
        layout.querySelector(".recording-list").getBoundingClientRect().width;
      setWorkspaceWidth(width);
    };
    workspaceResizeObserver = new ResizeObserver(refresh);
    workspaceResizeObserver.observe(layout);
    refresh();
    separator.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      separator.setPointerCapture(e.pointerId);
      document.body.classList.add("workspace-resizing");
    };
    separator.onpointermove = (e) => {
      if (separator.hasPointerCapture(e.pointerId))
        setWorkspaceWidth(e.clientX - layout.getBoundingClientRect().left);
    };
    /**
     * 拖拽/键盘调整结束的统一出口：释放指针捕获并摘除 resizing 状态类。
     * @param {PointerEvent} e 结束事件
     * @returns {void}
     */
    const finish = (e) => {
      if (separator.hasPointerCapture(e.pointerId))
        separator.releasePointerCapture(e.pointerId);
      document.body.classList.remove("workspace-resizing");
    };
    separator.onpointerup = finish;
    separator.onpointercancel = finish;
    separator.onkeydown = (e) => {
      const current = layout
          .querySelector(".recording-list")
          .getBoundingClientRect().width,
        limits = workspaceWidthBounds(layout);
      let next;
      if (e.key === "ArrowLeft") next = current - 24;
      else if (e.key === "ArrowRight") next = current + 24;
      else if (e.key === "Home") next = limits.min;
      else if (e.key === "End") next = limits.max;
      else return;
      e.preventDefault();
      setWorkspaceWidth(next);
    };
  }

  /**
   * AI 助手面板的宽度限幅：随窗口宽度缩放，窄窗口给工作区留足空间，
   * 宽窗口上限 640px 且保证工作区至少 700px。
   * @returns {{min: number, max: number}} 宽度范围（px）
   */
  function assistantWidthBounds() {
    return {
      min: Math.min(260, Math.max(180, innerWidth * 0.35)),
      max: Math.max(260, Math.min(640, innerWidth - 48 - 700)),
    };
  }

  /**
   * 设置 AI 助手面板宽度并同步分隔条的无障碍值；限幅后写入会话状态
   * （state.aiWidth），切换视图后能恢复用户调整。
   * @param {number} value 目标宽度（px）
   * @returns {void}
   */
  function setAssistantWidth(value) {
    const bounds = assistantWidthBounds(),
      width = Math.max(bounds.min, Math.min(bounds.max, value));
    recordingSession().aiWidth = width;
    byId("drawer").style.setProperty("--assistant-width", width + "px");
    const separator = byId("assistantResize");
    separator.setAttribute("aria-valuemin", String(Math.round(bounds.min)));
    separator.setAttribute("aria-valuemax", String(Math.round(bounds.max)));
    separator.setAttribute("aria-valuenow", String(Math.round(width)));
  }

  /**
   * 绑定 AI 助手面板分隔条的指针与键盘调整。助手面板宽度按录制会话保存，
   * 切换视图时不会丢失用户调整；指针和键盘输入共用同一限幅规则。
   * @returns {void}
   */
  function bindAssistantResize() {
    // 默认宽度为 Material 列表宽度的 1.7 倍。
    const separator = byId("assistantResize");
    const session = recordingSession();
    if (!session.aiWidth) {
      const listWidth =
        session.listWidth ||
        document
          .querySelector(
            "#designPanel .recording-layout:not([hidden]) .recording-list",
          )
          ?.getBoundingClientRect().width ||
        298;
      session.aiWidth = listWidth * 1.7;
    }
    setAssistantWidth(session.aiWidth);
    separator.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      separator.setPointerCapture(e.pointerId);
      document.body.classList.add("workspace-resizing");
    };
    separator.onpointermove = (e) => {
      if (separator.hasPointerCapture(e.pointerId))
        setAssistantWidth(
          byId("recordingAssistant").getBoundingClientRect().right - e.clientX,
        );
    };
    /**
     * 拖拽/键盘调整结束的统一出口：释放指针捕获并摘除 resizing 状态类。
     * @param {PointerEvent} e 结束事件
     * @returns {void}
     */
    const finish = (e) => {
      if (separator.hasPointerCapture(e.pointerId))
        separator.releasePointerCapture(e.pointerId);
      document.body.classList.remove("workspace-resizing");
    };
    separator.onpointerup = finish;
    separator.onpointercancel = finish;
    separator.onkeydown = (e) => {
      let value = recordingSession().aiWidth || 320;
      const bounds = assistantWidthBounds();
      if (e.key === "ArrowLeft") value += 24;
      else if (e.key === "ArrowRight") value -= 24;
      else if (e.key === "Home") value = bounds.min;
      else if (e.key === "End") value = bounds.max;
      else return;
      e.preventDefault();
      setAssistantWidth(value);
    };
  }

  // ---- 顶层事件绑定（模块加载时执行；入口收口时迁入 boot.js）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数，因此可以先于 app.js 执行。

  byId("profileTab").onclick = () => showDrawerTab("Profile");

  byId("designTab").onclick = () => showDrawerTab("Design");

  byId("previous").onclick = () => {
    showDrawerTab("Profile");
    byId("profileTab").focus();
  };

  byId("next").onclick = () => {
    showDrawerTab("Design");
    byId("designTab").focus();
  };

  for (const id of ["profileTab", "designTab"])
    byId(id).onkeydown = (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const target =
        e.key === "Home"
          ? "Profile"
          : e.key === "End"
            ? "Design"
            : appState.drawerView === "Profile"
              ? "Design"
              : "Profile";
      showDrawerTab(target);
      byId(target === "Profile" ? "profileTab" : "designTab").focus();
    };

  UI.workspace = UI.workspace || {};
  UI.workspace.layout = {
    showDrawerTab,
    ensureRecordingLayout,
    renderRecordingWorkspace,
    renderSummaryWorkspace,
    syncFloatingAIDock,
    bindAssistantResize,
    bindAIDock,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
