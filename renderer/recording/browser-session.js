/**
 * 浏览器会话：地址校验与导航、原生标签页的新建 / 切换 / 关闭、录制前与 Test 前的浏览器复位，
 * 以及主进程 browser:* 事件的界面处理。
 *
 * 职责边界：维护会话里的浏览器页面对象（URL、历史、原生标签页 id）并调用
 * UI.host.browser；不负责地址栏 / 标签页栏的 DOM（recording/browser-toolbar.js），
 * 不负责录制的启停（recording/recording-controls.js）。前进 / 后退按钮直接走原生
 * goBack / goForward，不用会话里的历史记录回放；moveRecordingHistory 是演示时代的
 * 历史回放实现，Electron 下没有调用方。
 * 循环依赖：工具栏与录制控制在 browserSession 之后加载，经 UI.recording 命名空间在调用期解析。
 * 主要使用方：recording/*、tasks/profile-drawer.js（打开任务时复位浏览器）。
 * @requires core.namespace, core.dom, core.state, host, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { recordingTestURL, recordingSession, activeBrowserPage, syncBrowserSession, createBrowserPage } = UI.require(UI.core, "state", ["recordingTestURL", "recordingSession", "activeBrowserPage", "syncBrowserSession", "createBrowserPage"]);
  const host = UI.require(UI, "host");
  const workspaceLayout = UI.require(UI.workspace, "layout");
  const recordingModules = (UI.recording = UI.recording || {});

  /**
   * validatedRecordingURL：把输入补全协议后解析，只接受 http/https，
   * 其余返回 null。localhost/127.x 补 http（本地服务不走 https 假设）。
   * @param {unknown} value 地址栏输入（可空）
   * @returns {string|null} 规范化后的完整 URL；非法输入为 null
   */
  function validatedRecordingURL(value) {
    const input = String(value || '').trim()
    const usesLocalHttp = /^(localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.test(input)
    const candidate = /^https?:\/\//i.test(input)
      ? input
      : `${usesLocalHttp ? 'http' : 'https'}://${input}`
    try {
      const parsed = new URL(candidate)
      if (['http:', 'https:'].includes(parsed.protocol) && parsed.hostname) return parsed.href
    } catch {}
    return null
  }

  /**
   * 取布局里的浏览器容器并登记到会话（state.browserElement）。
   * 布局副本由 workspace/layout 保证已就位。
   * @param {object} state 录制会话状态（需已有 workspaceElement）
   * @returns {HTMLElement} 浏览器容器元素
   */
  function createBrowserSurface(state) {
    const browser = state.workspaceElement.querySelector(".recording-browser");
    state.browserElement = browser;
    return browser;
  }

  /**
   * 为原生标签页操作（前进/后退/标签页切换等绕过界面动作管线的操作）
   * 保留录制回退元数据：这类操作没有 CDP 之外的界面事件可依据，
   * 录制中由这里补记到 state.pending.actions。非录制态或无 pending 时忽略。
   * @param {{type: string, tabId?: string, url?: string}|null} action 界面动作描述
   * @returns {void}
   */
  function captureBrowserAction(action) {
    const state = recordingSession()
    if (!action || state.stage !== 'recording' || !state.pending) return
    state.pending.actions ||= []
    state.pending.actions.push(action)
  }

  /**
   * 导航：先更新页面状态让地址栏立即响应（乐观更新），再调 IPC 让原生浏览器
   * 导航；原生导航拒绝请求时回滚 URL，避免界面与实际页面不一致。
   * @param {string} url 目标地址（经 validatedRecordingURL 校验）
   * @param {boolean} [addHistory=true] 是否压入历史栈（前进/后退重导航时不压）
   * @param {object} [page=activeBrowserPage()] 目标页面对象
   * @returns {Promise<void>} 导航失败（IPC 拒绝）时 reject，已回滚界面状态
   */
  async function navigateRecordingBrowser(url, addHistory = true, page = activeBrowserPage()) {
    // 先乐观更新渲染器状态，让地址栏立即响应；若原生导航拒绝请求，
    // 则恢复之前的 URL，避免界面与浏览器实际页面不一致。
    const next = validatedRecordingURL(url)
    if (!next) return
    const state = recordingSession()
    if (!page.nativeId) page.nativeId = 'browser'
    const previousUrl = page.url
    page.url = next
    page.draftURL = next
    if (addHistory) {
      page.history = page.history.slice(0, page.historyIndex + 1)
      page.history.push(next)
      page.historyIndex = page.history.length - 1
    }
    if (state.stage === 'guide') state.stage = 'ready'
    syncBrowserSession()
    /* 真实导航：IPC → 主进程 → WebContentsView.loadURL */
    try {
      const actualUrl = await host.browser.navigate(next, page.nativeId)
      if (actualUrl) {
        page.url = actualUrl
        page.draftURL = actualUrl
        syncBrowserSession()
        recordingModules.browserToolbar.updateBrowserChrome()
      }
    } catch (err) {
      page.url = previousUrl
      page.draftURL = previousUrl
      syncBrowserSession()
      recordingModules.browserToolbar.updateBrowserChrome()
      const address = byId('recordingAddress')
      if (address) {
        address.setCustomValidity(err?.message || 'Navigation failed')
        address.reportValidity()
      }
      throw err
    }
    if (state.view !== 'analysis') recordingModules.browserToolbar.updateBrowserChrome()
  }

  /**
   * moveRecordingHistory：按会话里的历史记录前进 / 后退（演示时代的实现，当前
   * 没有调用方；前进 / 后退按钮直接走原生 goBack / goForward）。
   * @param {number} direction +1 前进 / -1 后退
   * @returns {void}
   */
  function moveRecordingHistory(direction) {
    const page = activeBrowserPage()
    const index = page.historyIndex + direction
    if (index < 0 || index >= page.history.length) return
    page.historyIndex = index
    if (!page.history[index]) {
      page.url = ''
      page.draftURL = ''
      syncBrowserSession()
      recordingModules.browserToolbar.updateBrowserChrome()
    } else {
      navigateRecordingBrowser(page.history[index], false)
    }
  }

  /**
   * addBrowserPage：创建独立的 Electron WebContentsView 标签页。创建失败时
   * 回滚渲染器占位页并恢复此前活动页；创建成功后焦点落到地址栏。
   * 录制的 openTab 事件由引擎在原生页面挂载后发出，这里不重复记录。
   * @returns {Promise<void>}
   */
  async function addBrowserPage() {
    // 等待创建原生标签页前先登记渲染器占位页，以便异步标签页事件能找到对应页面。
    // 创建失败时回滚占位页，并恢复此前活动的页面。
    const state = recordingSession()
    const previousActiveId = state.activeBrowserTab
    const previousPage = activeBrowserPage(state)
    const previousUrl = previousPage?.url

    const page = createBrowserPage(recordingTestURL)
    // 创建原生标签页前先把新页面加入会话状态，确保异步的 browser:urlChanged
    // 事件路由到新页面，而不是误更新此前的活动标签页。
    state.browserTabs.push(page)
    state.activeBrowserTab = page.id
    syncBrowserSession(state)

    let nativeId = ''
    try {
      const result = await host.browser.createTab()
      nativeId = result?.tabId || ''
      page.nativeId = nativeId
      if (result?.url) {
        const initialUrl = result.url === 'about:blank' ? '' : result.url
        page.url = initialUrl
        page.draftURL = initialUrl
        page.history = initialUrl ? [initialUrl] : ['']
        page.historyIndex = 0
      }
    } catch (err) {
      // 回滚：移除占位页面，并恢复此前的活动标签页。
      const index = state.browserTabs.indexOf(page)
      if (index >= 0) state.browserTabs.splice(index, 1)
      state.activeBrowserTab = previousActiveId
      syncBrowserSession(state)
      recordingModules.browserToolbar.updateBrowserChrome()
      console.error('[bridge] 创建浏览器标签页失败：', err)
      return
    }

    await host.browser.switchTab(nativeId)
    syncBrowserSession(state)
    recordingModules.browserToolbar.updateBrowserChrome()
    // 原生页面挂载后，录制器会发出 openTab 事件；此处不要重复记录。

    // 防御性校验：确保此前活动标签页仍保留原来的 URL。
    if (previousPage && previousUrl !== undefined) {
      previousPage.url = previousUrl
      previousPage.draftURL = previousPage.draftURL || previousUrl
    }

    byId('recordingAddress')?.focus()
  }

  /**
   * 切换活动标签页：更新会话活动页、切换原生视图，并把 tab-switch 记入
   * 录制回退元数据。重复切换同一页是 no-op。
   * @param {string} id 目标页面对象 id（"page-N"）
   * @returns {Promise<void>}
   */
  async function switchBrowserPage(id) {
    const state = recordingSession()
    const page = state.browserTabs.find((item) => item.id === id)
    if (!page || id === state.activeBrowserTab) return
    state.activeBrowserTab = id
    if (!page.nativeId) page.nativeId = 'browser'
    await host.browser.switchTab(page.nativeId)
    syncBrowserSession()
    recordingModules.browserToolbar.updateBrowserChrome()
    captureBrowserAction({ type: 'tab-switch', tabId: page.nativeId, url: page.url })
  }

  /**
   * 关闭标签页：最后一个标签页不可关（浏览器视图必须常驻一页）；
   * 关闭的是活动页时把活动指针挪到相邻页并切换原生视图。
   * closeTab 的录制记录由主进程页面关闭监听器提供。
   * @param {string} id 要关闭的页面对象 id
   * @returns {Promise<void>}
   */
  async function closeBrowserPage(id) {
    const state = recordingSession()
    const index = state.browserTabs.findIndex((item) => item.id === id)
    if (index < 0) return
    const page = state.browserTabs[index]
    if (state.browserTabs.length === 1) return
    await host.browser.closeTab(page.nativeId)
    state.browserTabs.splice(index, 1)
    if (state.activeBrowserTab === id) {
      state.activeBrowserTab = state.browserTabs[Math.min(index, state.browserTabs.length - 1)].id
      const next = activeBrowserPage(state)
      await host.browser.switchTab(next.nativeId || 'browser')
    }
    syncBrowserSession()
    recordingModules.browserToolbar.updateBrowserChrome()
    // 页面关闭监听器会向引擎录制提供 closeTab 操作。
  }

  /**
   * 新捕获前复用第一个原生标签页并关闭其余标签页，导航回默认起始地址。
   * 这里只重置浏览器导航状态，已完成的录制项仍保留（与 resetTestBrowser 的
   * 区别：不绑录制项、不进 Test 外壳）。
   * @returns {Promise<void>}
   */
  async function resetRecordingForNewSession() {
    // 新捕获前复用第一个原生标签页并关闭其余标签页。
    // 这里只重置浏览器导航状态，已完成的录制项仍保留。
    const state = recordingSession()
    state.pending = null
    state.focused = null
    state.view = 'browser'
    state.stage = 'ready'
    state.allExplicit = false

    while (state.browserTabs.length > 1) {
      const extra = state.browserTabs[state.browserTabs.length - 1]
      try {
        await host.browser.closeTab(extra.nativeId || extra.id)
      } catch (err) {
        console.error('[bridge] 关闭额外标签页失败：', err)
      }
      state.browserTabs.pop()
    }

    const page = state.browserTabs[0] || createBrowserPage(recordingTestURL)
    if (!state.browserTabs.includes(page)) state.browserTabs.push(page)
    state.activeBrowserTab = page.id
    page.url = recordingTestURL
    page.draftURL = recordingTestURL
    page.history = [recordingTestURL]
    page.historyIndex = 0

    try {
      await host.browser.switchTab(page.nativeId || 'browser')
      await navigateRecordingBrowser(recordingTestURL, false, page)
    } catch (err) {
      console.error('[bridge] 重置浏览器标签页失败：', err)
    }
    syncBrowserSession(state)
    recordingModules.browserToolbar.updateBrowserChrome()
    workspaceLayout.renderRecordingWorkspace()
  }

  /**
   * 重置浏览器工作区，但不删除已完成的录制项。Test 模式共用一个原生浏览器；
   * 每个会话只保留一个重置 Promise（state.testResetPromise），避免工作区
   * 重复渲染时并发重置浏览器。起始地址取录制项 Flow 的 meta.env.startUrl。
   * @param {object} item 录制项（flowFile / url 决定起始地址）
   * @returns {Promise<void>} 重置完成（含失败被吞掉后的收尾）后 resolve
   */
  async function resetTestBrowser(item) {
    // Test 模式共用一个原生浏览器。每个会话只保留一个重置 Promise，
    // 避免工作区重复渲染时并发重置浏览器。
    if (!item?.id) return
    const state = recordingSession()
    if (state.testResetPromise) return state.testResetPromise
    const resetting = (async () => {
      try {
        if (state.stage === 'recording') await recordingModules.recordingControls.finishBrowserRecording()
        state.pending = null
        state.testBrowserResetKey = item.id
        while (state.browserTabs.length > 1) {
          const extra = state.browserTabs[state.browserTabs.length - 1]
          try {
            await host.browser.closeTab(extra.nativeId || extra.id)
          } catch {}
          state.browserTabs.pop()
        }
        const page = state.browserTabs[0]
        if (!page) throw new Error('No browser page is available for Test mode.')
        page.nativeId = 'browser'
        state.activeBrowserTab = page.id
        let startUrl = item.url || recordingTestURL
        if (item.flowFile) {
          try {
            const flow = await host.flow.load(item.flowFile)
            startUrl = flow?.meta?.env?.startUrl || startUrl
          } catch {}
        }
        page.url = startUrl
        page.draftURL = startUrl
        page.history = [startUrl]
        page.historyIndex = 0
        syncBrowserSession(state)
        const actualUrl = await host.browser.restart(startUrl)
        page.url = actualUrl || startUrl
        page.draftURL = page.url
        page.history = [page.url]
        page.historyIndex = 0
      } catch (err) {
        console.error('[bridge] 重置 Test 浏览器失败：', err)
      } finally {
        const remainInTest = state.testBrowserResetKey === item.id
        state.pending = null
        state.stage = 'done'
        state.view = 'analysis'
        if (remainInTest) item.resultTab = 'Test'
        if (activeBrowserPage(state)) syncBrowserSession(state)
        workspaceLayout.renderSummaryWorkspace()
      }
    })()
    state.testResetPromise = resetting
    try {
      await resetting
    } finally {
      state.testResetPromise = null
    }
  }

  /**
   * 打开 taskflow 工作区时的浏览器重置（全新浏览器语义）：空闲状态下把内嵌
   * 浏览器还原为该流程起始 URL 的单一新页，清除跨 taskflow 遗留的标签页与
   * 上一轮运行状态；录制/回放进行中不打扰（含异步加载流程文件后的二次确认）。
   * @param {string} code 任务编码
   * @returns {Promise<void>}
   */
  async function resetBrowserToTaskflowStart(code) {
    if (!code) return
    const state = recordingSession(code)
    if (state.stage === 'recording' || state.playbackInFlight) return
    const item = [...state.items]
      .reverse()
      .find((entry) => entry?.recordingId && entry.flowFile)
    let startUrl = ''
    if (item) {
      try {
        startUrl = (await host.flow.load(item.flowFile))?.meta?.env?.startUrl || ''
      } catch {
        // 读不到起始 URL 时走默认地址兜底
      }
    }
    if (!startUrl && typeof recordingTestURL === 'string') startUrl = recordingTestURL
    if (!startUrl) return
    // 异步加载流程文件期间可能已有 Test/录制启动；重启前二次确认空闲。
    if (state.stage === 'recording' || state.playbackInFlight) return
    try {
      await host.browser.restart(startUrl)
    } catch {
      // 重置失败（含回放已启动被主进程拒绝）不打断工作区打开；
      // 后续 Record/Test 各自的重置仍会执行。
    }
  }

  // ---- 主进程事件订阅（模块加载时注册；处理器只在事件到达时引用其他符号）----

  /** URL 变更 → 更新地址栏 */
  host.on('browser:urlChanged', ({ url, tabId }) => {
    // 将原生标签页 ID 还原为会话中的页面对象，再同步共享的活动页面镜像，
    // 最后刷新可见的地址栏控件。
    const state = recordingSession()
    const page = tabId
      ? state.browserTabs.find((item) => item.nativeId === tabId) || activeBrowserPage()
      : activeBrowserPage()
    if (!page.nativeId && tabId) page.nativeId = tabId
    // 原生事件是导航事实来源；同步该页数据后，再由 syncBrowserSession 更新兼容镜像。
    page.url = url
    page.draftURL = url
    syncBrowserSession()
    const addr = byId('recordingAddress')
    if (addr) addr.value = url
    if (state.view !== 'analysis') recordingModules.browserToolbar.updateBrowserChrome()
  })

  host.on('browser:tabOpened', async ({ tabId, url, active }) => {
    // 原生弹窗/打开事件可能独立于界面上的 + 按钮到达；
    // 按原生 ID 去重，且只有事件明确表示为活动页时才切换。
    const state = recordingSession()
    const existing = state.browserTabs.find((item) => item.nativeId === tabId)
    if (existing) return
    const page = createBrowserPage(String(url || ''))
    page.nativeId = tabId
    page.url = String(url || '')
    page.draftURL = String(url || '')
    page.history = [String(url || '')]
    page.historyIndex = 0
    state.browserTabs.push(page)
    if (active === true) {
      // 等待主进程确认切换后再指定活动页；失败也保留新建页以供后续恢复。
      try {
        await host.browser.switchTab(tabId)
      } catch (err) {
        console.error('[bridge] 切换新标签页失败：', err)
      }
      state.activeBrowserTab = page.id
    } else if (active !== false) {
      state.activeBrowserTab = page.id
    }
    syncBrowserSession()
    recordingModules.browserToolbar.updateBrowserChrome()
    // 弹窗或原生打开操作会在 CDP 挂接后由引擎记录。
  })

  /** 加载状态 → 更新 reload 按钮 */
  host.on('browser:loading', ({ loading }) => {
    const reload = byId('recordingReload')
    if (reload) reload.classList.toggle('loading', loading)
  })

  host.on('browser:error', ({ errorDescription, url }) => {
    console.error('[bridge] 浏览器导航失败：', errorDescription, url)
    const address = byId('recordingAddress')
    if (address) {
      address.setCustomValidity(errorDescription || 'Navigation failed')
      address.reportValidity()
    }
  })

  UI.recording = UI.recording || {};
  UI.recording.browserSession = {
    validatedRecordingURL,
    createBrowserSurface,
    captureBrowserAction,
    navigateRecordingBrowser,
    moveRecordingHistory,
    addBrowserPage,
    switchBrowserPage,
    closeBrowserPage,
    resetRecordingForNewSession,
    resetTestBrowser,
    resetBrowserToTaskflowStart,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
