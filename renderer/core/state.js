/**
 * 会话状态：任务列表、录制会话与浏览器标签页模型的单一归属。
 *
 * 职责边界：持有跨功能区读写的会话状态（appState），并提供访问函数——录制会话与浏览器
 * 页面、Profile 草稿、当前聚焦的录制项；这些状态原先散落在 app.js 的模块级变量里、被所有
 * 功能区共享全局作用域，现在只经由本模块导出的 appState 与函数访问。不渲染任何界面，
 * 不调用宿主（IPC），也不决定何时创建或销毁会话。
 * 主要使用方：tasks/、workspace/、recording/、panels/*、ai/、host/。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 跨功能区读写的会话状态。可变标量必须经本对象读写（按值解构只会拿到加载期的
   * 快照）；数组与 Map 只做原地增删，不重新赋值。
   * @type {object}
   */
  const appState = {
    // 列表中的任务（编码、名称、版本、启用状态等）。IPC 模式下由任务列表加载填入。
    flowData: [],
    // Profile 抽屉的未保存草稿：按任务编码存放，新建任务保存前用 "new" 作键。
    profileDrafts: new Map(),
    // 浏览器标签页彼此独立保留；一次录制可以覆盖期间使用的所有标签页。
    // 键 = 任务编码，值 = 该任务的录制工作区状态（见 recordingSession）。
    recordingSessions: new Map(),
    // 当前打开的任务编码；初值与原 app.js 模块级声明一致，
    // recordingSession() 不带参数时取的就是这个键。
    activeFlowKey: "TASKFLOW-001",
    // 抽屉当前页签："Profile" 或 "Design"。
    drawerView: "Profile",
    // 抽屉当前对应的任务对象（即列表里的那一项）；新建任务保存前为 null。
    currentFlow: null,
    // 录制项序号计数（录制项 id 的后缀）；初值与原 app.js 模块级声明一致。
    recordingSequence: 1102,
    // 流程组 id 的全局计数（"group-N"）；录制合并与 Process 编辑共用同一个序号空间。
    processGroupSequence: 0,
    // 抑制抽屉 cancel 事件的时间戳（毫秒）：Reference 编辑对话框打开文件选择器前写入，
    // 避免取消选择被当成关闭抽屉。
    suppressDrawerCancelUntil: 0,
  };

  // 浏览器页面 id 计数；只被 createBrowserPage 使用。
  let browserPageSequence = 0;

  // 新建浏览器标签页与录制会话首页的默认地址。
  const recordingTestURL = "https://bosch.com.cn";

  // 录制指引：AI 面板"引导阶段"（guideAssistant）的步骤区按它逐条渲染，
  // 该阶段发起建议请求时它也作为材料上下文的 steps 发送。
  const recordingGuideSteps = [
    "Paste a URL into the address bar and press Enter, before or after clicking Record.",
    "Click Record to begin recording.",
    "Sign in to the target page if required.",
    "Perform the actions you want to capture.",
    "Use + to open pages and switch between tabs while recording continues.",
    "Click Stop to finish. A numbered recording is added to the list.",
  ];

  /**
   * 创建浏览器标签页对象：id 全局递增，历史栈以初始地址建立；
   * draftURL 保存地址栏中尚未回车的草稿，切页时保留输入。
   * @param {string} [url=""] 初始地址
   * @returns {{id: string, url: string, draftURL: string, history: string[], historyIndex: number}} 页面对象
   */
  function createBrowserPage(url = "") {
    return {
      id: "page-" + ++browserPageSequence,
      url,
      draftURL: url,
      history: [url],
      historyIndex: 0,
    };
  }

  /**
   * 取指定任务的录制工作区状态，首次访问时创建完整初值（含一个首页标签页与引导态）。
   * 会话级 url/history/draftURL 字段只是旧调用方的兼容镜像，真实状态以
   * activeBrowserPage 所指的页面对象为准。
   * @param {string} [key=appState.activeFlowKey] 任务编码
   * @returns {object} 该任务的录制会话状态（原地修改，永不重新赋值）
   */
  function recordingSession(key = appState.activeFlowKey) {
    // 按需为每个 Flow 创建完整的工作区状态。下面会话级的页面导航字段只是兼容镜像，
    // 实际 URL 和历史记录以当前活动浏览器标签页为准。
    if (!appState.recordingSessions.has(key)) {
      const first = createBrowserPage(recordingTestURL);
      appState.recordingSessions.set(key, {
        stage: "guide",
        view: "browser",
        items: [],
        focused: null,
        allExplicit: false,
        url: "",
        history: [""],
        historyIndex: 0,
        pending: null,
        listWidth: 298,
        aiWidth: 320,
        browserTabs: [first],
        activeBrowserTab: first.id,
        browserElement: null,
        aiConversations: new Map(),
        guideAssistant: {
          steps: [...recordingGuideSteps],
          chat: [],
          chatDraft: "",
        },
      });
    }
    return appState.recordingSessions.get(key);
  }

  /**
   * 当前活动浏览器标签页；activeBrowserTab 悬空（标签页刚关闭未回填）时回退首页，
   * 保证调用方永远拿到一个页面对象。
   * @param {object} [state=recordingSession()] 录制会话状态
   * @returns {object} 活动页面对象
   */
  function activeBrowserPage(state = recordingSession()) {
    return (
      state.browserTabs.find((page) => page.id === state.activeBrowserTab) ||
      state.browserTabs[0]
    );
  }

  /**
   * 标签页切换后同步会话级兼容镜像字段（url/history/historyIndex/draftURL），
   * 让仍读会话级字段的旧调用方看到活动页状态；返回活动页对象。
   * @param {object} [state=recordingSession()] 录制会话状态
   * @returns {object} 被同步的活动页面对象
   */
  function syncBrowserSession(state = recordingSession()) {
    // 标签页切换后同步旧版会话级调用方；每个页面自己的 URL 和历史记录仍以页面对象为准。
    const page = activeBrowserPage(state);
    state.url = page.url;
    state.history = page.history;
    state.historyIndex = page.historyIndex;
    state.draftURL = page.draftURL;
    return page;
  }

  /**
   * Profile 抽屉的未保存草稿：按 Flow 编号（或 "new"）分别保存，因此关闭并重新
   * 打开抽屉时仍可保留未保存的编辑，同时不直接改动列表中已持久化的对象。
   * 仅在首次访问时从当前任务复制初值，之后的表单修改都留在独立草稿中。
   * @returns {object} 草稿对象（原地修改）
   */
  function profileDraft() {
    const key = appState.currentFlow?.code || "new";
    // 仅在首次访问时从当前任务复制初值；之后的表单修改都留在独立草稿中。
    if (!appState.profileDrafts.has(key))
      appState.profileDrafts.set(key, {
        name: appState.currentFlow?.name || "",
        description: appState.currentFlow?.description || "",
        serviceLines: [...(appState.currentFlow?.serviceLines || ["", "", "", ""])],
        versions: (
          appState.currentFlow?.versions || [{ name: "v1.0.0", enabled: false }]
        ).map((version) => ({ ...version })),
      });
    return appState.profileDrafts.get(key);
  }

  /**
   * 当前聚焦的录制项；焦点没有指向任何录制项时返回 undefined
   * （调用方自行回到浏览器视图或引导态）。
   * @returns {object|undefined} 聚焦的录制项
   */
  function currentAssistantItem() {
    const s = recordingSession();
    return s.items.find((item) => item.id === s.focused);
  }

  UI.core = UI.core || {};
  UI.core.state = {
    appState,
    recordingTestURL,
    recordingSession,
    createBrowserPage,
    activeBrowserPage,
    syncBrowserSession,
    profileDraft,
    currentAssistantItem,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
