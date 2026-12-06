/**
 * Record 回放诊断：采集、展示与复制。
 * 
 *  * 职责边界：rrwebVendorCssDiagnostics 检查 vendor 样式是否就位；
 *  * collectRrwebDiagnostics 汇总回放会话的阶段/事件数/标签页可用性/缺失样式
 *  * （会话状态 rrwebDiag 归 session-player 所有，本模块经命名空间在调用期读它）；
 *  * showRrwebDiagnostics 渲染诊断报告对话框并经 copyTextFallback 提供「复制」
 *  * （剪贴板 API 不可用时的 textarea 兜底）。
 *  * 不负责：回放会话的挂载与生命周期（session-player.js）、面板填充（record-panel.js）。
 *  * 循环依赖：本模块先于 session-player 加载（copyTextFallback / showRrwebDiagnostics
 *  * 被其加载期 require），会话读数经 UI.panels.record 根在调用期取（design D5 补充）。
 *  * 主要使用方：session-player.js（诊断按钮）、record-panel.js（经 session-player 转接）。
 * @requires core.namespace, sharedUi.notifications
 */

"use strict";

(function (UI) {
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);
  // 先加载方持有后加载方的命名空间根（design D5 补充）：会话读数在调用期解析。
  const recordModules = UI.panels.record = UI.panels.record || {};
/**
 * 剪贴板 API 不可用时的复制兜底：隐藏 textarea + execCommand("copy")。
 * 成功经 done 回调通知，失败用轻提示引导手动复制。
 * @param {string} text 要复制的文本
 * @param {() => void} [done] 复制成功回调
 * @returns {void}
 */
function copyTextFallback(text, done) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    if (document.execCommand("copy")) done?.();
    else showFlowlinkNotice("复制失败，请手动选择报告文本复制。", "warn");
  } catch {
    showFlowlinkNotice("复制失败，请手动选择报告文本复制。", "warn");
  }
  textarea.remove();
}

/**
 * 统计 document.styleSheets 中 .replayer-* 规则命中情况（跨域表记 access denied）。
 * @returns {{sheets: number, denied: number, rules: number, matchedSheets: string[]}} 扫描结果
 */
function rrwebVendorCssDiagnostics() {
  const result = { sheets: 0, denied: 0, rules: 0, matchedSheets: [] };
  /**
   * 递归统计一条样式表内命中的 .replayer-* 规则数（含嵌套规则）。
   * @param {Array<CSSRule>} rules 规则列表
   * @param {string} sheetLabel 样式表标签（诊断输出用）
   * @returns {number} 命中数
   */
  const countRules = (rules, sheetLabel) => {
    let found = 0;
    for (const rule of rules) {
      const selector = rule.selectorText || "";
      if (selector.includes(".replayer-")) found++;
      const nested = rule.cssRules;
      if (nested) found += countRules(nested, sheetLabel);
    }
    if (found) result.matchedSheets.push(`${sheetLabel} (${found})`);
    return found;
  };
  for (const sheet of Array.from(document.styleSheets || [])) {
    result.sheets++;
    const label = sheet.href || "(inline)";
    try {
      result.rules += countRules(Array.from(sheet.cssRules || []), label);
    } catch {
      result.denied++;
      result.matchedSheets.push(`${label} (access denied)`);
    }
  }
  return result;
}

/**
 * 采集当前回放环境事实（会话阶段/事件数/标签页可用性、vendor 样式、
 * 活动实例的 DOM 与 iframe 状态、布局尺寸），生成纯文本诊断报告；
 * 任何子项失败都不抛异常（记为失败行）——诊断本身必须在坏环境下也能出报告。
 * @param {HTMLElement|null} root 播放器根元素
 * @returns {string} 多行诊断报告
 */
function collectRrwebDiagnostics(root) {
  const lines = [];
  /**
   * 追加一行诊断输出。
   * @param {string} line 输出行
   * @returns {void}
   */
  const push = (line) => lines.push(line);
  push("FlowLink rrweb replay diagnostics");
  push("generated: " + new Date().toISOString());
  push("");
  push("[load]");
  const diag = recordModules.sessionPlayer.getRrwebDiag();
  if (!diag) {
    push("phase: not-mounted (no rrweb session for the current item)");
  } else {
    push("phase: " + diag.phase);
    push("dir: " + (diag.dir || "(unknown)"));
    if (diag.error) push("error: " + diag.error);
    push(
      "tabs loaded: " +
        (diag.tabs?.length || 0) +
        " (usable: " +
        (diag.usableTabs || 0) +
        ")",
    );
    push("total events: " + (diag.totalEvents || 0));
    push("activations: " + (diag.activations || 0));
    for (const [index, tab] of (diag.tabs || []).entries())
      push(
        "  tab #" +
          (index + 1) +
          ' "' +
          (tab.label || "") +
          '": events=' +
          tab.events +
          " metaSnapshots=" +
          tab.metaSnapshots,
      );
    push(
      "stylesMissed (fallback inline styles injected): " +
        (diag.stylesMissed ? "yes" : "no"),
    );
  }
  push("");
  push("[vendor css]");
  try {
    const css = rrwebVendorCssDiagnostics();
    push(
      "styleSheets scanned: " +
        css.sheets +
        " (access denied: " +
        css.denied +
        ")",
    );
    push(".replayer-* rules found: " + css.rules);
    for (const entry of css.matchedSheets) push("  " + entry);
  } catch (err) {
    push("vendor css check failed: " + (err?.message || err));
  }
  push("");
  push("[live session]");
  /**
   * 元素计算样式的单行摘要（缺失/失败都不抛异常）。
   * @param {Element|null} el 目标元素
   * @returns {string} 摘要文本
   */
  const describeEl = (el) => {
    if (!el) return "(missing)";
    try {
      const cs = getComputedStyle(el);
      return (
        "position=" +
        cs.position +
        " display=" +
        cs.display +
        " client=" +
        el.clientWidth +
        "x" +
        el.clientHeight
      );
    } catch (err) {
      return "(computed style failed: " + (err?.message || err) + ")";
    }
  };
  /**
   * 元素包围盒的单行摘要（缺失/失败都不抛异常）。
   * @param {Element|null} el 目标元素
   * @returns {string} 摘要文本
   */
  const describeRect = (el) => {
    if (!el) return "(missing)";
    try {
      const r = el.getBoundingClientRect();
      return (
        "rect=" +
        Math.round(r.x) +
        "," +
        Math.round(r.y) +
        " " +
        Math.round(r.width) +
        "x" +
        Math.round(r.height)
      );
    } catch (err) {
      return "(rect failed: " + (err?.message || err) + ")";
    }
  };
  const session = recordModules.sessionPlayer.getRrwebPlayerSession();
  if (!session || !session.players?.size) {
    push("session: not mounted");
  } else {
    for (const entry of session.players.values()) {
      push('tab "' + entry.label + '":');
      try {
        const meta = entry.replayer.getMetaData();
        push(
          "  meta: startTime=" +
            meta.startTime +
            " totalTime=" +
            meta.totalTime,
        );
      } catch (err) {
        push("  meta: (getMetaData failed: " + (err?.message || err) + ")");
      }
      const wrapper = entry.replayer.wrapper;
      push("  wrapper: " + describeEl(wrapper));
      const iframe = wrapper?.querySelector("iframe");
      push("  iframe: " + describeRect(iframe) + " " + describeEl(iframe));
      try {
        const doc = iframe?.contentDocument;
        push(
          "  iframe-doc: " +
            (doc
              ? "readyState=" +
                doc.readyState +
                " bodyChildren=" +
                (doc.body ? doc.body.childElementCount : "no-body") +
                " sheets=" +
                doc.styleSheets.length +
                " htmlBg=" +
                (doc.documentElement
                  ? getComputedStyle(doc.documentElement).backgroundColor
                  : "?")
              : "NULL"),
        );
      } catch (err) {
        push("  iframe-doc: (access failed: " + (err?.message || err) + ")");
      }
      push("  mouse: " + describeEl(wrapper?.querySelector(".replayer-mouse")));
      push(
        "  mouse-tail: " +
          describeEl(wrapper?.querySelector(".replayer-mouse-tail")),
      );
      push(
        "  tab-view: hidden=" +
          entry.container.hidden +
          " client=" +
          entry.container.clientWidth +
          "x" +
          entry.container.clientHeight,
      );
    }
  }
  push("");
  push("[layout]");
  try {
    const stage = root?.querySelector(".rrweb-player-stage");
    if (stage) {
      const cs = getComputedStyle(stage);
      push(
        "stage: client=" +
          stage.clientWidth +
          "x" +
          stage.clientHeight +
          " styleHeight=" +
          (stage.style.height || "(none)") +
          " display=" +
          cs.display +
          " position=" +
          cs.position +
          " overflow=" +
          cs.overflow,
      );
    } else push("stage: (missing)");
    const views = root
      ? Array.from(root.querySelectorAll(".rrweb-tab-view"))
      : [];
    push("tab-views: " + views.length);
    for (const [index, view] of views.entries())
      push(
        "  view #" +
          (index + 1) +
          ": hidden=" +
          view.hidden +
          " client=" +
          view.clientWidth +
          "x" +
          view.clientHeight,
      );
    if (root) {
      push(
        "player-root: hidden=" +
          root.hidden +
          " client=" +
          root.clientWidth +
          "x" +
          root.clientHeight,
      );
      const errorBox = root.querySelector(".rrweb-error");
      push(
        "error-box: hidden=" +
          (errorBox?.hidden ?? "(missing)") +
          " text=" +
          JSON.stringify(errorBox?.textContent || ""),
      );
    }
  } catch (err) {
    push("layout check failed: " + (err?.message || err));
  }
  return lines.join("\n");
}

/**
 * 在播放器根内渲染诊断报告（collectRrwebDiagnostics 产物写入
 * .rrweb-diagnostic 盒并显示；根元素缺失或无报告盒时静默）。
 * @param {HTMLElement|null} root 播放器根元素
 * @returns {void}
 */
function showRrwebDiagnostics(root) {
  if (!root) return;
  const box = root.querySelector(".rrweb-diagnostic");
  const report = box?.querySelector(".rrweb-diagnostic-report");
  if (!box || !report) return;
  let text;
  try {
    text = collectRrwebDiagnostics(root);
  } catch (err) {
    text = "diagnostics failed: " + (err?.message || err);
  }
  report.textContent = text;
  box.hidden = false;
  report.focus?.();
}


  // 模块叶子；目录级命名空间 UI.panels.record 由本模块创建。
  UI.panels.record.playerDiagnostics = { copyTextFallback, rrwebVendorCssDiagnostics, collectRrwebDiagnostics, showRrwebDiagnostics };
})(window.FlowLinkUI = window.FlowLinkUI || {});
