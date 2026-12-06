/**
 * Record 会话播放器：rrweb 回放的挂载、生命周期与标签页视角。
 * 
 *  * 职责边界：mountRrwebPlayer 把落盘的 rrweb 事件流挂载为可播放回放（窗口内
 *  * Replayer 经 window.__flowlinkRrweb?.Replayer 进入——本目录与 main 的注入脚本
 *  * 是该 vendor 全局的唯一使用方，design D3 边界表）；事件数据经
 *  * host.recording.loadRrweb 读取；标签页视角切换、跟随滚动、seek 拖动、
 *  * 播放/暂停与错误框都在挂载闭包内接线；teardownRrwebPlayer 卸载实例并复位
 *  * 会话与诊断状态；rrwebPlayerNotice / rrwebTimeLabel 是挂载期的小工具。
 *  * 不负责：诊断报告（player-diagnostics.js）、面板填充（record-panel.js）。
 *  * 主要使用方：record-panel.js（fillRecordPanel 挂载/卸载回放）。
 * @requires core.namespace, host, panels.record.playerDiagnostics, sharedUi.notifications
 */

"use strict";

(function (UI) {
  const host = UI.require(UI, "host");
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  const { copyTextFallback, showRrwebDiagnostics } = UI.require(UI.panels.record, "playerDiagnostics", [
    "copyTextFallback",
    "showRrwebDiagnostics",
  ]);
let rrwebPlayerSession = null;
let rrwebPlayerMountId = 0;
/** mountRrwebPlayer 的加载快照：诊断报告在播放器未挂载/挂载失败时也要能给出事实。 */
let rrwebDiag = null;
/**
 * 卸载回放会话并复位播放器根：销毁全部 Replayer、清空舞台与标签行、
 * 隐藏错误框与诊断盒、复位会话与诊断状态（诊断在卸载后报 not-mounted）。
 * @param {HTMLElement|null} root 播放器根元素
 * @returns {void}
 */
function teardownRrwebPlayer(root) {
  if (rrwebPlayerSession) {
    const session = rrwebPlayerSession;
    rrwebPlayerSession = null;
    session.destroy();
  }
  rrwebDiag = null;
  if (!root) return;
  root.hidden = true;
  root.querySelector(".rrweb-player-stage")?.replaceChildren();
  root.querySelector(".rrweb-tabs")?.replaceChildren();
  const errorBox = root.querySelector(".rrweb-error");
  if (errorBox) {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }
  const diagnostic = root.querySelector(".rrweb-diagnostic");
  if (diagnostic) diagnostic.hidden = true;
}

/**
 * 播放器内的状态提示条（加载中/准备画面等）；替代 alert 的内联提示。
 * @param {string} text 提示文本
 * @returns {HTMLElement} 提示节点（未挂载）
 */
function rrwebPlayerNotice(text) {
  const node = document.createElement("div");
  node.className = "rrweb-notice";
  node.textContent = text;
  return node;
}

/**
 * 毫秒 → m:ss 时间标签（时间轴与总时长显示）。
 * @param {number} ms 毫秒数
 * @returns {string} 形如 1:05 的标签
 */
function rrwebTimeLabel(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * 把落盘的 rrweb 事件流挂载为可播放回放：逐标签页建 Replayer、统一主时钟
 * （各页时间轴按 activation 时间线对齐到全局时间轴）、样式兜底注入、量测
 * 缩放、标签页视角/跟随/seek/播放暂停全部在本次挂载的闭包内接线。
 * mountId 防陈旧挂载：用户切走后迟到的加载结果直接丢弃。
 * @param {HTMLElement|null} root 播放器根元素
 * @param {string} rrwebDir 录制的 rrweb 事件目录
 * @returns {Promise<void>}
 */
async function mountRrwebPlayer(root, rrwebDir) {
  if (!root) return;
  teardownRrwebPlayer(root);
  root.hidden = false;
  const mountId = ++rrwebPlayerMountId;
  const stage = root.querySelector(".rrweb-player-stage");
  const tabsRow = root.querySelector(".rrweb-tabs");
  const toggleBtn = root.querySelector(".rrweb-toggle");
  const seek = root.querySelector(".rrweb-seek");
  const timeLabel = root.querySelector(".rrweb-time");
  const followBtn = root.querySelector(".rrweb-follow");
  const errorBox = root.querySelector(".rrweb-error");
  /**
   * 统一的失败出口：清空舞台、显示错误文案、复位时间轴 UI，
   * 并把失败记入诊断状态。
   * @param {string} message 错误文案
   * @returns {void}
   */
  const showError = (message) => {
    if (rrwebDiag) {
      rrwebDiag.phase = "error";
      rrwebDiag.error = message;
    }
    stage.replaceChildren();
    tabsRow.replaceChildren();
    errorBox.hidden = false;
    errorBox.textContent = message;
    timeLabel.textContent = "0:00 / 0:00";
    seek.max = 0;
    seek.value = 0;
  };
  // 诊断入口在任何阶段（含加载失败）都必须可用，故在最早的 early return 之前绑定。
  const diagnosticBox = root.querySelector(".rrweb-diagnostic");
  const diagnoseBtn = root.querySelector(".rrweb-diagnose");
  if (diagnoseBtn) diagnoseBtn.onclick = () => showRrwebDiagnostics(root);
  const copyBtn = root.querySelector(".rrweb-diagnostic-copy");
  if (copyBtn)
    copyBtn.onclick = () => {
      const report = diagnosticBox?.querySelector(".rrweb-diagnostic-report");
      const text = report?.textContent || "";
      if (!text) return;
      /**
       * 复制成功后的提示（剪贴板 API 与 textarea 兜底共用）。
       * @returns {void}
       */
      const done = () => showFlowlinkNotice("诊断报告已复制。");
      if (navigator.clipboard?.writeText)
        navigator.clipboard.writeText(text).then(done, () =>
          copyTextFallback(text, done),
        );
      else copyTextFallback(text, done);
    };
  const closeDiagBtn = root.querySelector(".rrweb-diagnostic-close");
  if (closeDiagBtn && diagnosticBox) closeDiagBtn.onclick = () => (diagnosticBox.hidden = true);
  if (diagnosticBox) diagnosticBox.hidden = true;
  rrwebDiag = {
    dir: rrwebDir,
    phase: "loading",
    startedAt: new Date().toISOString(),
    tabs: [],
    totalEvents: 0,
    usableTabs: 0,
    activations: 0,
    stylesMissed: false,
    error: "",
  };
  stage.replaceChildren(rrwebPlayerNotice("正在加载录制数据…"));
  errorBox.hidden = true;

  let data;
  try {
    data = await host.recording.loadRrweb(rrwebDir);
  } catch (err) {
    showError(`录制数据加载失败：${err?.message || err}`);
    return;
  }
  if (mountId !== rrwebPlayerMountId) return; // 用户已切换到其他录制
  const Replayer = window.__flowlinkRrweb?.Replayer;
  if (typeof Replayer !== "function") {
    showError(
      "rrweb 播放器不可用（dist/renderer-vendor.js 缺失或未包含 Replayer），请重新构建。",
    );
    return;
  }
  const usableTabs = (data.tabs || []).filter(
    (tab) =>
      Array.isArray(tab.events) &&
      tab.events.length >= 2 &&
      // 无全量快照事件的流永远画不出画面（黑屏静默），按不可回放过滤。
      tab.events.some((event) => event && event.type === 2),
  );
  if (!usableTabs.length) {
    showError("这段录制没有可回放的 rrweb 事件。");
    return;
  }
  rrwebDiag.phase = "mounted";
  rrwebDiag.tabs = usableTabs.map((tab) => ({
    tabId: tab.tabId,
    label: tab.label || "",
    events: tab.events.length,
    metaSnapshots: tab.events.filter((event) => event && event.type === 2)
      .length,
  }));
  rrwebDiag.totalEvents = usableTabs.reduce(
    (sum, tab) => sum + tab.events.length,
    0,
  );
  rrwebDiag.usableTabs = usableTabs.length;
  rrwebDiag.activations = (data.activations || []).length;

  const session = {
    players: new Map(),
    activationOffsets: [],
    base: 0,
    duration: 0,
    time: 0,
    playing: false,
    manualTab: null,
    current: null,
    raf: 0,
    lastTick: 0,
    /**
     * 销毁会话：停主时钟、逐实例暂停并销毁 Replayer（不可销毁的忽略）。
     * teardownRrwebPlayer 调用。
     * @returns {void}
     */
    destroy() {
      cancelAnimationFrame(this.raf);
      for (const entry of this.players.values()) {
        try {
          entry.replayer.pause(0);
        } catch {}
        try {
          entry.replayer.destroy?.();
        } catch {}
        entry.isPlaying = false;
      }
      this.players.clear();
    },
  };
  rrwebPlayerSession = session;

  // 逐标签页建 Replayer；全部建完后统一量取首个快照尺寸再缩放、再隐藏非活动页。
  let reference = null;
  for (const tab of usableTabs) {
    const container = document.createElement("div");
    container.className = "rrweb-tab-view";
    stage.appendChild(container);
    let replayer;
    try {
      replayer = new Replayer(tab.events, {
        root: container,
        mouseTail: true,
        showWarning: false,
      });
    } catch (err) {
      container.remove();
      console.error("[rrweb] Replayer 创建失败：", err);
      continue;
    }
    const meta = replayer.getMetaData();
    const entry = {
      tabId: tab.tabId,
      label: tab.label || `Tab ${session.players.size + 1}`,
      container,
      replayer,
      // 该标签页时间轴在全局时间轴上的偏移与时长（毫秒）
      offset: 0,
      duration: Math.max(0, meta.totalTime),
      isPlaying: false,
      btn: null,
    };
    session.players.set(entry.tabId, entry);
    try {
      replayer.pause(0);
    } catch {}
    if (!reference) reference = entry;
  }
  if (!session.players.size) {
    showError("rrweb 事件无法解析为可回放的时间轴。");
    return;
  }

  // vendor.css 命中检测：rrweb 基础样式未生效时 mouse/mouse-tail 按文档流排版，
  // 会把回放 iframe 挤出舞台（黑屏）。未命中 → 向各播放器根节点注入兜底内联
  // 样式（wrapper/iframe/mouse-tail 定位三件套）并控制台告警；样式与渲染
  // 双失败时由下方量测超时兜底转为显式错误，绝不静默黑屏。
  /**
   * 安全读取元素定位（getComputedStyle 可能抛异常）。
   * @param {Element|null} el 目标元素
   * @returns {string} position 值；读取失败为空串
   */
  const computedPosition = (el) => {
    try {
      return el ? getComputedStyle(el).position : "";
    } catch {
      return "";
    }
  };
  let stylesMissed = false;
  for (const entry of session.players.values()) {
    const wrapper = entry.replayer.wrapper;
    if (!wrapper) continue;
    const tail = wrapper.querySelector(".replayer-mouse-tail");
    const mouse = wrapper.querySelector(".replayer-mouse");
    if (computedPosition(tail || mouse) === "absolute") continue;
    stylesMissed = true;
    wrapper.style.position = "relative";
    const iframe = wrapper.querySelector("iframe");
    if (iframe) {
      iframe.style.display = "block";
      iframe.style.position = "relative";
    }
    if (mouse) mouse.style.position = "absolute";
    if (tail) {
      tail.style.position = "absolute";
      tail.style.pointerEvents = "none";
    }
  }
  if (rrwebDiag) rrwebDiag.stylesMissed = stylesMissed;
  if (stylesMissed) {
    console.warn(
      "[rrweb] 基础样式未生效（dist/renderer-vendor.css 缺失或加载失败），已注入兜底内联样式。",
    );
  }

  session.base = Math.min(
    ...[...session.players.values()].map((entry) => {
      const meta = entry.replayer.getMetaData();
      return meta.startTime;
    }),
  );
  for (const entry of session.players.values()) {
    entry.offset = entry.replayer.getMetaData().startTime - session.base;
  }
  session.duration = Math.max(
    ...[...session.players.values()].map(
      (entry) => entry.offset + entry.duration,
    ),
    0,
  );
  session.activationOffsets = (data.activations || [])
    .filter((a) => typeof a?.ts === "number" && session.players.has(a.tabId))
    .map((a) => ({ offset: a.ts - session.base, tabId: a.tabId }))
    .sort((a, b) => a.offset - b.offset);

  // 缩放：按第一个标签页的录制视口比例适配舞台宽度。
  // 量测必须等 iframe 真实渲染：rrweb 的 iframe 文档是异步创建的，构造完成
  // 瞬间 rect 常为 0×0（真机实测 t=0 为 0×0、约 1.2s 后才正常），按 0 量测
  // 会把舞台高度算错、内容出不了可视区（回放黑屏）。rAF/timeout 双驱动轮询
  // 上限 3s，期间显示加载态；超时用兜底尺寸继续，不阻塞回放。
  const measureNotice = rrwebPlayerNotice("正在准备回放画面…");
  stage.appendChild(measureNotice);
  /**
   * 读取基准标签页 iframe 的包围盒（量测失败的来源主要是异步未渲染）。
   * @returns {DOMRect|null} 包围盒；读取失败为 null
   */
  const referenceRect = () => {
    try {
      return reference.replayer.iframe?.getBoundingClientRect() || null;
    } catch {
      return null;
    }
  };
  let docWidth = 0;
  let docHeight = 0;
  await new Promise((resolve) => {
    const deadline = performance.now() + 3000;
    /**
     * 轮询一次量测：拿到非零尺寸即完成；超时按兜底尺寸继续（不阻塞回放）。
     * @returns {void}
     */
    const poll = () => {
      if (mountId !== rrwebPlayerMountId) return resolve();
      const rect = referenceRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        docWidth = rect.width;
        docHeight = rect.height;
        return resolve();
      }
      if (performance.now() >= deadline) return resolve();
      // rAF 优先（可见时最平滑），120ms timeout 兜底（窗口隐藏时 rAF 停发）。
      let settled = false;
      /**
       * rAF/timeout 双驱动的去重触发器（先到者生效，另一方失效）。
       * @returns {void}
       */
      const tick = () => {
        if (settled) return;
        settled = true;
        poll();
      };
      requestAnimationFrame(tick);
      setTimeout(tick, 120);
    };
    poll();
  });
  measureNotice.remove();
  if (mountId !== rrwebPlayerMountId) return;
  if (!docWidth && stylesMissed) {
    showError(
      "回放器无法渲染画面：基础样式（dist/renderer-vendor.css）未加载，且播放器尺寸量测超时。请运行 npm run build 重新构建后重启应用。",
    );
    return;
  }
  try {
    docWidth = docWidth || 1280;
    docHeight = docHeight || 720;
    const stageWidth = Math.max(240, stage.clientWidth || 800);
    const scale = Math.min(2, stageWidth / docWidth);
    for (const entry of session.players.values()) {
      entry.replayer.wrapper.style.transformOrigin = "top left";
      entry.replayer.wrapper.style.transform = `scale(${scale})`;
    }
    stage.style.height = `${Math.min(560, Math.round(docHeight * scale))}px`;
  } catch {}

  // 标签按钮
  for (const entry of session.players.values()) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rrweb-tab-btn";
    btn.textContent = entry.label;
    btn.title = entry.label;
    btn.addEventListener("click", () => {
      session.manualTab = entry.tabId;
      followBtn.hidden = false;
      applyView();
    });
    entry.btn = btn;
    tabsRow.appendChild(btn);
  }
  followBtn.addEventListener("click", () => {
    session.manualTab = null;
    followBtn.hidden = true;
    applyView();
  });

  /**
   * 全局时间 → 当时应显示的标签页：取最后一个 activation 已越过的标签页，
   * 无 activation（录制未切页）回退基准页。
   * @param {number} time 全局时间轴位置（毫秒）
   * @returns {object} 应显示的播放器条目
   */
  const activeTabAt = (time) => {
    let winner = null;
    for (const a of session.activationOffsets) {
      if (time >= a.offset) winner = session.players.get(a.tabId);
      else break;
    }
    return winner || reference;
  };

  /**
   * 刷新时间轴 UI（seek 范围/当前值/时长标签）。
   * @returns {void}
   */
  const updateTimeUi = () => {
    seek.max = String(Math.max(0, Math.round(session.duration)));
    seek.value = String(Math.min(session.duration, Math.round(session.time)));
    timeLabel.textContent = `${rrwebTimeLabel(session.time)} / ${rrwebTimeLabel(session.duration)}`;
  };

  /**
   * 按播放状态刷新 Play/Pause 按钮文案。
   * @returns {void}
   */
  const setToggleLabel = () => {
    toggleBtn.textContent = session.playing ? "Pause" : "Play";
  };

  /**
   * 应用当前应显示的标签页视角：手动选择优先，否则按时间轴跟随。
   * 隐藏页暂停其 Replayer，显示页对齐到全局时间换算的本地时间。
   * @returns {void}
   */
  function applyView() {
    const desired = session.manualTab
      ? session.players.get(session.manualTab) || reference
      : activeTabAt(session.time);
    session.current = desired;
    for (const entry of session.players.values()) {
      const show = entry === desired;
      entry.container.hidden = !show;
      entry.btn?.classList.toggle("is-active", show);
      if (!show && entry.isPlaying) {
        try {
          entry.replayer.pause();
        } catch {}
        entry.isPlaying = false;
      }
    }
    const local = Math.min(
      desired.duration,
      Math.max(0, session.time - desired.offset),
    );
    if (session.playing && local < desired.duration) {
      try {
        desired.replayer.play(local);
        desired.isPlaying = true;
      } catch {}
    } else {
      try {
        desired.replayer.pause(local);
      } catch {}
      desired.isPlaying = false;
    }
    updateTimeUi();
  }

  /**
   * 开始播放（播完再点从头开始）；置主时钟播放标记并应用视角。
   * @returns {void}
   */
  const startPlayback = () => {
    if (session.time >= session.duration) session.time = 0;
    session.playing = true;
    session.lastTick = performance.now();
    setToggleLabel();
    applyView();
  };
  /**
   * 暂停播放（保留当前时间轴位置）。
   * @returns {void}
   */
  const pausePlayback = () => {
    session.playing = false;
    setToggleLabel();
    applyView();
  };

  toggleBtn.addEventListener("click", () => {
    if (session.playing) pausePlayback();
    else startPlayback();
  });
  seek.addEventListener("input", () => {
    session.time = Math.min(session.duration, Math.max(0, Number(seek.value) || 0));
    applyView();
  });

  /**
   * 主时钟 tick（rAF 常驻）：推进全局时间、按需切换标签页或刷新时间轴，
   * 播放到末尾自动停止。暂停时只更新 lastTick，不推进时间。
   * @param {number} now performance.now() 时间戳
   * @returns {void}
   */
  const tick = (now) => {
    session.raf = requestAnimationFrame(tick);
    const dt = session.lastTick ? now - session.lastTick : 0;
    session.lastTick = now;
    if (!session.playing) return;
    session.time = Math.min(session.duration, session.time + dt);
    if (!session.manualTab && activeTabAt(session.time) !== session.current) {
      applyView();
    } else {
      updateTimeUi();
    }
    if (session.time >= session.duration) {
      session.playing = false;
      setToggleLabel();
      applyView();
    }
  };
  session.raf = requestAnimationFrame(tick);

  // 只清加载提示，绝不移动 tab-view 容器：iframe 一旦脱离文档其 document 即销毁，
  // 重新插入产生新空文档，rrweb 2.2 的沙箱注册（WeakSet）随之失效，之后所有
  // FullSnapshot 重建静默抛 REBUILD_TARGET_ERROR —— 回放永久黑屏的根因。
  stage.querySelectorAll(".rrweb-notice").forEach((node) => node.remove());
  applyView();
}

  /**
   * 诊断模块读取会话诊断状态的入口（rrwebDiag 归本模块所有，mount 创建、
   * teardown 复位；design D5 补充的先加载方持有根约定由 diagnostics 侧持根）。
   * @returns {object|null} 当前诊断状态（未挂载过为 null）
   */
  function getRrwebDiag() {
    return rrwebDiag;
  }

  /**
   * 诊断模块读取回放会话状态的入口（同 getRrwebDiag 的持根约定）。
   * @returns {object|null} 当前回放会话（未挂载为 null）
   */
  function getRrwebPlayerSession() {
    return rrwebPlayerSession;
  }

  // 模块叶子。
  UI.panels.record.sessionPlayer = { teardownRrwebPlayer, rrwebPlayerNotice, rrwebTimeLabel, mountRrwebPlayer, getRrwebDiag, getRrwebPlayerSession };
})(window.FlowLinkUI = window.FlowLinkUI || {});
