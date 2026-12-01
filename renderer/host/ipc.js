/**
 * preload API 的唯一接触点。
 *
 * 职责边界：整个渲染层只有本文件读取 window.flowlink；其余模块一律经 UI.host 的
 * 分组操作，不直接持有 preload 对象。不做参数校验、不包装调用——分组与改名
 * （processLandscape → landscape、pi → ai、导航归入 browser）由 host/electron-host.js
 * 在登记实现时完成。渲染层不得经此获得 Node / Electron 对象：preload 只暴露窄接口。
 * 主要使用方：host/electron-host.js。
 * @requires core.namespace, host.hostApi
 */

"use strict";

(function (UI) {
  const host = UI.require(UI, "host");

  /**
   * 取 preload 经 contextBridge 暴露的 API 对象。
   * @returns {object|null} 未经 Electron 宿主加载（或 preload 未注入）时为 null
   */
  function preloadApi() {
    return window.flowlink ?? null;
  }

  host.ipc = { preloadApi };
})(window.FlowLinkUI = window.FlowLinkUI || {});
