/**
 * 模块间通知总线。
 *
 * 职责边界：提供 on / off / emit，取代经典脚本时代"运行时重新赋值全局函数"的
 * 包装手法（原 bridge.js 对 renderAIPanel 等渲染函数的包装）。只做同步分发：
 * 不保存事件、不做异步排队；监听器的异常直接抛给 emit 的调用方——与被替代的
 * 包装一致（包装里的后续动作同步执行，出错同样打断调用方）。
 * 不负责定义任何具体事件，事件名与载荷由收发双方约定；目前唯一的事件是
 * workspace:rendered（工作区渲染完成，无载荷），订阅方为 host/electron-host.js。
 * 主要使用方：host/、workspace/ 及其他需要解耦通知的业务域。
 * @requires core.namespace
 */

"use strict";

(function (UI) {
  /** 事件名 → 监听器集合；模块私有。 */
  const listenersByEvent = new Map();

  /**
   * 订阅事件。
   * @param {string} eventName 事件名
   * @param {(payload?: unknown) => void} listener 监听器
   * @returns {() => void} 取消订阅函数（重复调用无副作用）
   */
  function on(eventName, listener) {
    if (!listenersByEvent.has(eventName)) listenersByEvent.set(eventName, new Set());
    listenersByEvent.get(eventName).add(listener);
    let subscribed = true;
    return function unsubscribeEvent() {
      if (!subscribed) return;
      subscribed = false;
      off(eventName, listener);
    };
  }

  /**
   * 取消订阅；从未订阅过的监听器被忽略。
   * @param {string} eventName 事件名
   * @param {(payload?: unknown) => void} listener 监听器
   * @returns {void}
   */
  function off(eventName, listener) {
    listenersByEvent.get(eventName)?.delete(listener);
  }

  /**
   * 同步通知全部监听器（按订阅顺序）。
   * @param {string} eventName 事件名
   * @param {unknown} [payload] 载荷；无载荷事件省略
   * @returns {void}
   */
  function emit(eventName, payload) {
    for (const listener of listenersByEvent.get(eventName) || []) listener(payload);
  }

  UI.core = UI.core || {};
  UI.core.events = { on, off, emit };
})(window.FlowLinkUI = window.FlowLinkUI || {});
