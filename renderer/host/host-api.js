/**
 * 宿主接口契约：界面经 UI.host 调用宿主能力（Electron preload 暴露的 IPC，以及
 * 原生浏览器视图的定位）。
 *
 * 职责边界：只定义契约形状与默认实现——宿主实现登记之前，任何操作被调用都立即
 * 抛出"宿主未注册"，使脚本漏加载在使用处明确暴露，而不是静默失败。本文件不接触
 * window.flowlink（渲染层的唯一接触点是 host/ipc.js），也不包含任何界面逻辑。
 * 分组按界面用途命名，与 electron/preload.ts 的分组不同：preload 的分组反映 IPC
 * 通道（processLandscape、pi、导航归在 recording），这里反映调用方
 * （landscape、ai、导航归入 browser）。
 * 主要使用方：renderer/ 下全部需要宿主能力的业务模块。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /**
   * 契约：分组 → 操作名。browser 组的 reportBounds / hide / watchBounds / unwatchBounds
   * 是宿主级操作（原 bridge.js 的矩形上报与观察器），不是 IPC 通道名。
   * @type {Record<string, string[]>}
   */
  const HOST_CONTRACT = {
    tasks: ["list", "saveProfile", "remove", "getRecordings", "removeRecording"],
    landscape: ["load"],
    browser: [
      "reportBounds",
      "hide",
      "watchBounds",
      "unwatchBounds",
      "restart",
      "createTab",
      "switchTab",
      "closeTab",
      "navigate",
      "goBack",
      "goForward",
      "reload",
      "currentUrl",
    ],
    recording: ["start", "stop", "persistMerged", "loadRrweb", "artifactsPath"],
    playback: ["run", "runPrefix", "aiContinue", "stop", "continueUserOperation"],
    ai: [
      "status",
      "prewarm",
      "stop",
      "prompt",
      "promptTemplates",
      "generateFlow",
      "repairFlow",
      "logChat",
    ],
    flow: [
      "load",
      "updateVariables",
      "updateSteps",
      "stagePending",
      "loadPending",
      "confirmPending",
      "discardPending",
      "directUpdate",
    ],
    reference: [
      "catalog",
      "validateObject",
      "validateAll",
      "addFile",
      "removeFile",
      "fileUrl",
      "attachmentBytes",
    ],
  };

  /**
   * 生成"宿主未注册"的占位实现。
   * @param {string} path 操作路径（如 "flow.load"），只用于错误消息
   * @returns {(...args: unknown[]) => never} 被调用即抛错的函数
   */
  function unregisteredOperation(path) {
    return function hostOperationNotRegistered() {
      throw new Error(
        `[FlowLinkUI] 宿主未注册：${path}（host/electron-host.js 未加载，或 window.flowlink 不可用）`,
      );
    };
  }

  const host = { on: unregisteredOperation("on") };
  for (const [group, operations] of Object.entries(HOST_CONTRACT)) {
    host[group] = {};
    for (const operation of operations)
      host[group][operation] = unregisteredOperation(`${group}.${operation}`);
  }

  /**
   * 登记宿主实现的分组操作。只接受契约内的分组与操作——契约外的一律抛错，
   * 防止界面绕过契约自行增加宿主入口。可以分多次登记（后登记的覆盖同名操作）。
   * @param {Record<string, unknown>} implementation 分组 → { 操作名: 函数 }；顶层键 on 为事件订阅
   * @returns {void}
   * @throws {Error} 分组或操作不在契约内，或登记的不是函数
   */
  function registerHost(implementation) {
    for (const [group, operations] of Object.entries(implementation)) {
      if (group === "on") {
        if (typeof operations !== "function")
          throw new Error("[FlowLinkUI] 宿主实现的 on 必须是函数");
        host.on = operations;
        continue;
      }
      const contract = HOST_CONTRACT[group];
      if (!contract) throw new Error(`[FlowLinkUI] 宿主实现包含契约外的分组：${group}`);
      for (const [operation, implementationFn] of Object.entries(operations)) {
        if (!contract.includes(operation))
          throw new Error(
            `[FlowLinkUI] 宿主实现包含契约外的操作：${group}.${operation}`,
          );
        if (typeof implementationFn !== "function")
          throw new Error(
            `[FlowLinkUI] 宿主实现不是函数：${group}.${operation}`,
          );
        host[group][operation] = implementationFn;
      }
    }
  }

  host.register = registerHost;
  UI.host = host;
})(window.FlowLinkUI = window.FlowLinkUI || {});
