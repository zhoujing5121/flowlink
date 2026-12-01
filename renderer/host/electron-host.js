/**
 * Electron 宿主实现：把 preload API 登记到 UI.host，并负责内嵌原生浏览器视图的定位。
 *
 * 职责边界：两件事——(1) 按用途把 preload 的 IPC 操作登记为 UI.host 的分组操作；
 * (2) 矩形上报与观察器：原生 WebContentsView 覆盖在渲染器之上，它的位置完全来自
 * 最近一次上报的 #browserFrames 矩形，所以本模块在该元素的尺寸、窗口大小、以及
 * 工作区重绘（workspace:rendered 事件）后重新测量并上报。不包含任何界面逻辑：
 * 何时挂载 / 隐藏浏览器界面由 recording/、workspace/ 等业务域决定并调用本模块的操作。
 * 主要使用方：加载即生效；业务模块经 UI.host.browser.* 调用矩形相关操作。
 * @requires core.namespace, core.dom, core.state, core.events, host.hostApi, host.ipc
 */

"use strict";

(function (UI) {
  const host = UI.require(UI, "host");
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { recordingSession } = UI.require(UI.core, "state", ["recordingSession"]);
  const { on } = UI.require(UI.core, "events", ["on"]);
  const { preloadApi } = UI.require(host, "ipc", ["preloadApi"]);

  const preload = preloadApi();
  if (!preload) {
    // 界面仍能显示，但每个宿主操作都会抛出"宿主未注册"。
    console.error("[host] window.flowlink 不可用——preload 未加载？");
    return;
  }

  /** #browserFrames 的尺寸观察器；只在工作区浏览器界面挂载之后存在。 */
  let boundsObserver = null;
  /** 最近一次上报的矩形键（"x,y,w,h"）；相同矩形不重复发 IPC。 */
  let lastBrowserBoundsKey = "";

  /**
   * 隐藏原生浏览器视图。同时失效已上报的矩形缓存：reportBounds 有「几何未变即跳过」
   * 的去重，若不在隐藏时清空 lastBrowserBoundsKey，「隐藏 → 同尺寸恢复」场景永远
   * 不会重新上报，视图将停留在隐藏状态。
   * @returns {Promise<unknown>} 主进程 browser:hide 的结果
   */
  function hide() {
    lastBrowserBoundsKey = "";
    return preload.browser.hide();
  }

  /**
   * 把 #browserFrames 的矩形上报给主进程（WebContentsView 定位）。
   * 界面隐藏或尺寸不足 2px 时改为隐藏原生视图；矩形未变化时跳过，避免布局观察器
   * 连续触发时发送冗余 IPC。
   * @param {boolean} [force] 为 true 时跳过「矩形未变化」的去重（用于隐藏后强制恢复）
   * @returns {void}
   */
  function reportBounds(force = false) {
    // Bounds 使用屏幕坐标，而非工作区局部坐标。
    const frames = byId("browserFrames");
    if (!frames) {
      hide();
      return;
    }
    const rect = frames.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) {
      hide();
      return;
    }
    const state = recordingSession();
    const dock = document.querySelector(".ai-dock");
    const reserveDock =
      dock && dock.isConnected && !state.workspaceElement?.classList.contains("is-test");
    const dockWidth = reserveDock ? Math.min(32, Math.max(0, rect.width - 2)) : 0;
    const boundsWidth = Math.max(1, Math.round(rect.width - dockWidth));
    const boundsKey = `${Math.round(rect.x)},${Math.round(rect.y)},${boundsWidth},${Math.round(rect.height)}`;
    if (!force && boundsKey === lastBrowserBoundsKey) return;
    // 先记下已上报的矩形，后续布局回调若尺寸未变即可直接跳过。
    lastBrowserBoundsKey = boundsKey;
    preload.browser.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: boundsWidth,
      height: Math.round(rect.height),
    });
  }

  /**
   * 开始观察指定元素的尺寸变化并随之重新上报（每次调用都重建观察器）。
   * 调用方需在此之前自行调用一次 reportBounds：观察器只在尺寸变化时才上报。
   * @param {Element} [element] 被观察的元素（#browserFrames）；缺省时只断开旧观察器
   * @returns {void}
   */
  function watchBounds(element) {
    boundsObserver?.disconnect();
    // 回调不带参：ResizeObserver 会把 entries 传进来，不能让它落到 reportBounds 的 force 上。
    boundsObserver = new ResizeObserver(() => reportBounds());
    if (element) boundsObserver.observe(element);
  }

  /**
   * 停止观察尺寸变化（抽屉关闭时调用）。
   * @returns {void}
   */
  function unwatchBounds() {
    boundsObserver?.disconnect();
    boundsObserver = null;
  }

  // 窗口大小变化时重新上报；仅在浏览器界面已挂载（观察器存在）时进行。
  window.addEventListener("resize", () => {
    if (boundsObserver) reportBounds();
  });

  /**
   * 工作区重绘后强制重新测量上报（AI 面板开合等布局变化的兜底）。
   * 布局变化理论上会被 ResizeObserver 捕获，但存在收不到回调的边缘情形，导致浏览器
   * 一直停在窄宽度、不占据剩余空间。这里用 RAF + 延迟双保险；reportBounds 自带矩形
   * 缓存去重，重复调用无副作用。
   * @returns {void}
   */
  function refreshBoundsAfterPaint() {
    requestAnimationFrame(() => reportBounds());
    setTimeout(() => reportBounds(), 350);
  }
  on("workspace:rendered", refreshBoundsAfterPaint);

  // 分组与改名只在这里发生：processLandscape → landscape、pi → ai、导航类操作归入 browser。
  // preload.browser.setBounds 不对外暴露——它只属于 reportBounds。
  host.register({
    on: (channel, handler) => preload.on(channel, handler),
    tasks: {
      list: () => preload.tasks.list(),
      saveProfile: (patch) => preload.tasks.saveProfile(patch),
      remove: (code) => preload.tasks.remove(code),
      getRecordings: (code) => preload.tasks.getRecordings(code),
      removeRecording: (code, recordingId) =>
        preload.tasks.removeRecording(code, recordingId),
    },
    landscape: {
      load: () => preload.processLandscape.load(),
    },
    browser: {
      reportBounds,
      hide,
      watchBounds,
      unwatchBounds,
      restart: (initialUrl) => preload.browser.restart(initialUrl),
      createTab: () => preload.browser.createTab(),
      switchTab: (tabId) => preload.browser.switchTab(tabId),
      closeTab: (tabId) => preload.browser.closeTab(tabId),
      navigate: (url, tabId) => preload.recording.navigate(url, tabId),
      goBack: (tabId) => preload.recording.goBack(tabId),
      goForward: (tabId) => preload.recording.goForward(tabId),
      reload: (tabId) => preload.recording.reload(tabId),
      currentUrl: () => preload.recording.currentUrl(),
    },
    recording: {
      start: (options) => preload.recording.start(options),
      stop: (options) => preload.recording.stop(options),
      persistMerged: (options) => preload.recording.persistMerged(options),
      loadRrweb: (dir) => preload.recording.loadRrweb(dir),
      artifactsPath: (options) => preload.recording.artifactsPath(options),
    },
    playback: {
      run: (options) => preload.playback.run(options),
      runPrefix: (options) => preload.playback.runPrefix(options),
      aiContinue: (options) => preload.playback.aiContinue(options),
      stop: () => preload.playback.stop(),
      continueUserOperation: (token) => preload.playback.continueUserOperation(token),
    },
    ai: {
      status: () => preload.pi.status(),
      prewarm: () => preload.pi.prewarm(),
      stop: () => preload.pi.stop(),
      prompt: (options) => preload.pi.prompt(options),
      promptTemplates: () => preload.pi.promptTemplates(),
      generateFlow: (options) => preload.pi.generateFlow(options),
      repairFlow: (options) => preload.pi.repairFlow(options),
      logChat: (payload) => preload.pi.logChat(payload),
    },
    flow: {
      load: (flowFile) => preload.flow.load(flowFile),
      updateVariables: (options) => preload.flow.updateVariables(options),
      updateSteps: (options) => preload.flow.updateSteps(options),
      stagePending: (options) => preload.flow.stagePending(options),
      loadPending: (options) => preload.flow.loadPending(options),
      confirmPending: (options) => preload.flow.confirmPending(options),
      discardPending: (options) => preload.flow.discardPending(options),
      directUpdate: (options) => preload.flow.directUpdate(options),
    },
    reference: {
      catalog: () => preload.reference.catalog(),
      validateObject: (options) => preload.reference.validateObject(options),
      validateAll: (options) => preload.reference.validateAll(options),
      addFile: (options) => preload.reference.addFile(options),
      removeFile: (options) => preload.reference.removeFile(options),
      fileUrl: (options) => preload.reference.fileUrl(options),
      attachmentBytes: (options) => preload.reference.attachmentBytes(options),
    },
  });
})(window.FlowLinkUI = window.FlowLinkUI || {});
