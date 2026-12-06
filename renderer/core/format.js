/**
 * 纯格式化函数：版本号、录制名、浏览器标签页标题等文本派生。
 *
 * 职责边界：只放无 DOM、无状态、不调用宿主的纯函数，任何功能区都可依赖；
 * 与具体面板绑定的格式化（步骤行文本、泳道标题等）留在各自的功能区。
 * 主要使用方：tasks/、recording/、workspace/，以及过渡期的 app.js。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 版本号统一为 vX.Y.Z 递增；无法解析的旧值（r1/V1 等历史格式）返回 v1.0.0，
   * 在下次保存时归一。只认 v 前缀三段式数字，其余一律重置。
   * @param {string} current 当前版本号文本（可空）
   * @returns {string} 下一个版本号
   */
  function nextTaskVersion(current) {
    const match = /v(\d+)\.(\d+)\.(\d+)/i.exec(String(current || ""));
    if (!match) return "v1.0.0";
    return `v${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
  }

  /**
   * 列表与抽屉展示的版本标签：优先取 versions 末行（最新版本），旧数据没有
   * versions 数组时回退 flow.version，再回退 v1.0.0 兜底。
   * @param {{versions?: {name: string}[], version?: string}|null} flow 任务对象（可空）
   * @returns {string} 展示用版本号
   */
  function taskVersionLabel(flow) {
    const rows = flow?.versions;
    return (rows?.length ? rows[rows.length - 1].name : flow?.version) || "v1.0.0";
  }

  /**
   * 录制项的默认名称（RECORD-MMDD-HHmm）：不含秒，同一分钟内的多次录制会重名，
   * 唯一性由列表侧的 recordingSequence 序号保证，名称本身只作展示。
   * @returns {string} 形如 RECORD-1203-0945 的名称
   */
  function generatedRecordingName() {
    const now = new Date(),
      mm = String(now.getMonth() + 1).padStart(2, "0"),
      dd = String(now.getDate()).padStart(2, "0"),
      hh = String(now.getHours()).padStart(2, "0"),
      min = String(now.getMinutes()).padStart(2, "0");
    return `RECORD-${mm}${dd}-${hh}${min}`;
  }

  /**
   * 浏览器标签页标题：取 URL 的主机名；无 URL 显示 New tab，URL 尚在输入、
   * 无法解析时原样显示（地址草稿也要可见）。
   * @param {{url: string}} page 浏览器页面对象
   * @returns {string} 展示用标签
   */
  function browserPageLabel(page) {
    if (!page.url) return "New tab";
    try {
      return new URL(page.url).hostname;
    } catch {
      return page.url;
    }
  }

  UI.core = UI.core || {};
  UI.core.format = {
    nextTaskVersion,
    taskVersionLabel,
    generatedRecordingName,
    browserPageLabel,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
