/**
 * 结果页签注册表：Process、Instruction、Reference、Metric、Test、Record。
 *
 * 职责边界：只保存各页签的填充与复位回调，并在切换页签时分发；页签的具体内容与
 * 何时复位由各页签自己注册——新页签 = 新目录 + 一行 register，工作区框架不用改。
 * 不负责页签条（.summary-tabs）的渲染与键盘导航，那属于 workspace/layout.js。
 * 主要使用方：workspace/layout.js（分发）、各页签模块（注册语句在 boot.js）。
 * @requires core.namespace
 */

"use strict";

(function (UI) {

  /** 已注册的结果页签：页签 id → { fill, reset }。 */
  const tabsById = new Map();

  /**
   * 注册一个结果页签。重复注册同一 id 直接抛错，避免两个页签互相覆盖内容。
   * @param {{ id: string, fill?: (panel: Element, item: object) => void, reset?: (item: object) => void }} tab 页签定义；fill 在切到该页签时调用
   * @returns {void}
   * @throws {Error} id 缺失或已注册
   */
  function register(tab) {
    if (!tab || typeof tab.id !== "string")
      throw new Error("[FlowLinkUI] 页签注册缺少 id");
    if (tabsById.has(tab.id))
      throw new Error(`[FlowLinkUI] 页签重复注册：${tab.id}`);
    tabsById.set(tab.id, tab);
  }

  const summaryTabs = [
    "Process",
    "Instruction",
    "Reference",
    "Metric",
    "Test",
    "Record",
  ];

  /**
   * 页签按钮 id 的派生规则：Instruction/Record 两个页签的静态标记名与页签名不一致
   * （summaryTabSteps / summaryTabRecords），其余页签直接拼接。
   * @param {string} name 页签显示名
   * @returns {string} 页签按钮的元素 id
   */
  function summaryTabId(name) {
    return name === "Instruction"
      ? "summaryTabSteps"
      : name === "Record"
        ? "summaryTabRecords"
        : "summaryTab" + name;
  }

  // 结果面板的静态分区已由 recordingLayoutTemplate 提供；这里按标签页填充数据。
  /**
   * 切换结果面板显示的页签，并调用该页签注册的填充函数（未注册 fill 的页签只切换分区）。
   * @param {Element} panel #summaryResultPanel
   * @param {string} active 目标页签 id
   * @param {object} item 当前聚焦的录制项
   * @returns {void}
   */
  function fillResultPanel(panel, active, item) {
    panel.querySelectorAll("[data-result-tab]").forEach((section) => {
      section.hidden = section.dataset.resultTab !== active;
    });
    tabsById.get(active)?.fill?.(panel, item);
  }

  /**
   * 切换页签时的状态复位：离开的页签与目标页签里，先注册了 reset 的那个被调用一次。
   * @param {object} item 当前聚焦的录制项（resultTab 为离开前的页签）
   * @param {string} nextTab 目标页签 id
   * @returns {void}
   */
  function resetForTabSwitch(item, nextTab) {
    const target = [item.resultTab, nextTab].find((id) => tabsById.get(id)?.reset);
    if (target) tabsById.get(target).reset(item);
  }

  UI.workspace = UI.workspace || {};
  UI.workspace.tabs = {
    summaryTabs,
    summaryTabId,
    register,
    fillResultPanel,
    resetForTabSwitch,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
