/**
 * 浏览器工具栏与标签页栏：地址栏、前进 / 后退 / 刷新、新建标签页按钮、标签页条，
 * 以及录制 / 停止按钮的状态。
 *
 * 职责边界：把界面事件接到 recording/browser-session.js 的原生操作上，并把会话里的页面
 * 状态画成标签页条；浏览器界面挂载（mountBrowserSurface）时上报原生视图的矩形。
 * 不决定导航目标、不管理录制状态。
 * 循环依赖：停止录制属于 recordingControls（在本模块之后加载），经命名空间在调用期解析。
 * 主要使用方：workspace/layout.js（挂载）、recording/*（页面状态变化后刷新工具栏）。
 * @requires core.namespace, core.dom, core.format, core.state, host, recording, recording.browserSession, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { recordingSession, activeBrowserPage, syncBrowserSession } = UI.require(UI.core, "state", ["recordingSession", "activeBrowserPage", "syncBrowserSession"]);
  const { browserPageLabel } = UI.require(UI.core, "format", ["browserPageLabel"]);
  const host = UI.require(UI, "host");
  const { syncFloatingAIDock, bindAIDock } = UI.require(UI.workspace, "layout", ["syncFloatingAIDock", "bindAIDock"]);
  const { validatedRecordingURL, createBrowserSurface, navigateRecordingBrowser, addBrowserPage, switchBrowserPage, closeBrowserPage } = UI.require(UI.recording, "browserSession", ["validatedRecordingURL", "createBrowserSurface", "navigateRecordingBrowser", "addBrowserPage", "switchBrowserPage", "closeBrowserPage"]);
  const recordingModules = UI.require(UI, "recording");

  /**
   * 地址栏 Enter 的导航入口：地址非法时用原生校验气泡提示，
   * 合法时交给 browserSession 导航。
   * @returns {void}
   */
  function openRecordingURL() {
    const address = byId("recordingAddress"),
      url = validatedRecordingURL(address.value);
    if (!url) {
      address.setCustomValidity("Enter a valid URL.");
      address.reportValidity();
      return;
    }
    navigateRecordingBrowser(url);
  }

  /**
   * 捕获控件的旧刷新入口（4.2 拆分时确认无调用方，保留待用户决定去留）；
   * 现在只是转发到 updateBrowserChrome。
   * @returns {void}
   */
  function updateCaptureControl() {
    updateBrowserChrome();
  }

  /**
   * 刷新录制主按钮（Import/Stop 两态）：录制中点击停止录制，否则开合 Import
   * 菜单。 finishing / groupPreparing 期间禁用，避免中途再触发录制操作。
   * @returns {void}
   */
  function updateRecordingActionButton() {
    const button = byId("prepareRecording"),
      state = recordingSession();
    if (!button) return;
    const recording = state.stage === "recording";
    button.textContent = recording ? "Stop" : "Import";
    button.setAttribute("aria-label", recording ? "Stop recording" : "Import");
    button.setAttribute("aria-expanded", String(!recording && ! byId("recordingImportMenu")?.hidden));
    button.disabled = !!state.pending?.finishing || !!state.groupPreparing;
    button.onclick = recording
      ? recordingModules.recordingControls.finishBrowserRecording
      : () => {
          const menu = byId("recordingImportMenu");
          if (!menu) return;
          menu.hidden = !menu.hidden;
          button.setAttribute("aria-expanded", String(!menu.hidden));
        };
  }

  /** mountBrowserSurface：不创建 iframe，改为上报 #browserFrames 矩形 */
  function mountBrowserSurface() {
    // 渲染器中的 browser frame 仅作为几何占位元素。
    // 实际的 WebContentsView 由主进程持续管理，并通过 host.browser.reportBounds()
    // 定位到此元素上方。
    const state = recordingSession()
    if (state.browserTabs[0] && !state.browserTabs[0].nativeId)
      state.browserTabs[0].nativeId = 'browser'
    const layout = state.workspaceElement
    const browser = state.browserElement || createBrowserSurface(state)
    const testSlot = layout?.querySelector('.test-tab-browser-slot')
    const isTestMode = Boolean(layout?.classList.contains('is-test') && testSlot)
    const browserParent = isTestMode ? testSlot : layout
    if (browser.parentElement !== browserParent) {
      browserParent.appendChild(browser)
    }
    browser.hidden = false
    /* 不创建 iframe，也不在 mount 时清空容器——WebContentsView 由主进程复用。 */
    const frames = byId('browserFrames')

    /* 绑定地址栏 + 导航按钮 */
    const address = byId('recordingAddress')
    if (address) {
      address.oninput = (e) => {
        e.target.setCustomValidity('')
        activeBrowserPage().draftURL = e.target.value
      }
      address.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          openRecordingURL()
        }
      }
    }
    const back = byId('recordingBack')
    /**
     * 前进/后退/刷新共用的原生标签页 id：活动页没有 nativeId 时
     * 回退默认标签页 "browser"。
     * @returns {string} 原生标签页 id
     */
    const nativeTabId = () => activeBrowserPage()?.nativeId || 'browser'
    if (back) back.onclick = () => host.browser.goBack(nativeTabId())
    const fwd = byId('recordingForward')
    if (fwd) fwd.onclick = () => host.browser.goForward(nativeTabId())
    const reload = byId('recordingReload')
    if (reload) reload.onclick = () => host.browser.reload(nativeTabId())
    const plus = byId('newBrowserPage')
    if (plus) plus.onclick = () => addBrowserPage()

    updateBrowserChrome()
    bindAIDock()
    if (typeof syncFloatingAIDock === 'function') {
      syncFloatingAIDock(isTestMode ? layout?.querySelector('.recording-results') : browser)
    }

    /* 上报 #browserFrames 矩形给主进程（WebContentsView 定位），并观察其尺寸变化 */
    host.browser.reportBounds()
    host.browser.watchBounds(frames)
  }

  /**
   * 把会话状态画进工具栏：标签页条（签名比对避免无谓替换 DOM，防止焦点丢失）、
   * 地址栏（焦点在地址栏时不覆盖输入）、历史导航按钮的禁用态、录制按钮与
   * 页签禁用态。浏览器元素不在文档或被隐藏时直接返回。
   * @returns {void}
   */
  function updateBrowserChrome() {
    // 通过已渲染标签页的签名避免无谓替换 DOM，防止焦点丢失；
    // 同时根据所选页面同步地址栏、历史导航控件。
    const state = recordingSession(),
      page = syncBrowserSession(),
      browser = state.browserElement;
    if (!browser || !browser.isConnected || browser.hidden) return;
    const tabs = browser.querySelector("#browserPageTabs");
    tabs.hidden = state.browserTabs.length < 2;
    const tabSignature = state.browserTabs
      .map(
        (tab, index) =>
        `${tab.id}:${tab.nativeId || ""}:${browserPageLabel(tab)}:${tab.id === page.id ? 1 : 0}`,
      )
      .join("|");
    if (tabs.dataset.signature !== tabSignature) {
      tabs.replaceChildren(
        ...state.browserTabs.map((tab, index) => {
          const label = browserPageLabel(tab);
          const row = rowTemplate("browserTabTemplate").cloneNode(true);
          const tabButton = row.querySelector("[data-browser-tab]");
          tabButton.dataset.browserTab = tab.id;
          tabButton.setAttribute(
            "aria-label",
            "Browser page " + (index + 1) + ": " + label,
          );
          tabButton.setAttribute(
            "aria-selected",
            String(tab.id === page.id),
          );
          tabButton.tabIndex = tab.id === page.id ? 0 : -1;
          tabButton.textContent = label;
          const close = row.querySelector("[data-browser-close]");
          close.dataset.browserClose = tab.id;
          close.setAttribute(
            "aria-label",
            "Close browser page " + (index + 1),
          );
          return row;
        }),
      );
      tabs.dataset.signature = tabSignature;
    }
    tabs.onclick = (e) => {
      const close = e.target.closest("[data-browser-close]"),
        tab = e.target.closest("[data-browser-tab]");
      if (close) closeBrowserPage(close.dataset.browserClose);
      else if (tab) switchBrowserPage(tab.dataset.browserTab);
    };
    tabs.onkeydown = (e) => {
      const tab = e.target.closest("[data-browser-tab]");
      if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key))
        return;
      e.preventDefault();
      const index = state.browserTabs.findIndex(
          (p) => p.id === tab.dataset.browserTab,
        ),
        next =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? state.browserTabs.length - 1
              : (index +
                  (e.key === "ArrowRight" ? 1 : -1) +
                  state.browserTabs.length) %
                state.browserTabs.length;
      switchBrowserPage(state.browserTabs[next].id);
      tabs
        .querySelector(`[data-browser-tab="${state.activeBrowserTab}"]`)
        ?.focus();
    };
    const address = byId("recordingAddress");
    if (
      address &&
      address.value !== page.draftURL &&
      document.activeElement !== address
    )
      address.value = page.draftURL;
    byId("recordingBack").disabled = page.historyIndex <= 0;
    byId("recordingForward").disabled = page.historyIndex >= page.history.length - 1;
    byId("recordingReload").disabled = !page.url;
    const captureControlHost = byId("captureControlHost"),
      controlState = `${state.stage}:${!!state.pending?.finishing}:${!!state.groupPreparing}`;
    if (captureControlHost.dataset.controlState !== controlState) {
      captureControlHost.replaceChildren();
      captureControlHost.dataset.controlState = controlState;
    }
    byId("captureSurface").classList.toggle(
      "recording",
      state.stage === "recording",
    );
    updateRecordingActionButton();
    byId("profileTab").disabled = state.stage === "recording";
    byId("previous").disabled = state.stage === "recording";
  }

  UI.recording = UI.recording || {};
  UI.recording.browserToolbar = {
    openRecordingURL,
    updateRecordingActionButton,
    mountBrowserSurface,
    updateBrowserChrome,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
