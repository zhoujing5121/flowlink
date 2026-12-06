/**
 * Service Level 四级级联选择与 Profile 的必填校验。
 *
 * 职责边界：维护 Process Landscape（主进程加载的流程层级目录）在界面上的加载状态、
 * 四级下拉的联动与选项过滤，以及保存前的必填校验。不负责保存（tasks/profile-drawer.js），
 * 不负责抽屉布局。
 * 主要使用方：tasks/profile-drawer.js、tasks/task-list.js（boot.js 启动时拉取目录）。
 * @requires core.namespace, core.dom, core.state
 */

"use strict";

(function (UI) {
  const { byId } = UI.require(UI.core, "dom", ["byId"]);
  const { profileDraft } = UI.require(UI.core, "state", ["profileDraft"]);

  const serviceLevelIds = [
    "serviceLine",
    "serviceLine2",
    "serviceLine3",
    "serviceLine4",
  ];
  let processLandscape = null;
  let processLandscapeError = "";

  /**
   * 递归收敛：只保留"到第 4 级仍可到达"的节点。Process Landscape 的深层可能
   * 只有占位节点，浅层选择器不应显示没有下一级的分支。
   * @param {Array<{children: Array<object>}>} nodes 当前层级的节点列表
   * @param {number} level 当前层级（1–4）
   * @returns {Array<object>} 过滤后的节点列表
   */
  function completeProcessNodes(nodes, level) {
    return nodes.filter(
      (node) =>
        level === 4 ||
        completeProcessNodes(node.children, level + 1).length > 0,
    );
  }

  /**
   * 触发器（aria-controls）指向的选项弹层。
   * @param {Element} trigger 级联触发按钮
   * @returns {HTMLElement|null} 弹层元素；不存在为 null
   */
  function servicePickerPopup(trigger) {
    return document.getElementById(trigger.getAttribute("aria-controls") || "");
  }

  /**
   * 把选中值写到触发器（dataset.value + 文本），空值显示占位文案；
   * 同时清掉 aria-invalid（校验由 validateProfileServices 统一做）。
   * @param {Element} trigger 级联触发按钮
   * @param {string} value 选中的层级值；空串表示未选
   * @returns {void}
   */
  function updateServiceTrigger(trigger, value) {
    trigger.dataset.value = value;
    trigger.querySelector("span").textContent = value || "Please select";
    trigger.classList.toggle("is-empty", !value);
    trigger.removeAttribute("aria-invalid");
  }

  /**
   * 重绘弹层的选项列表（label + 对勾 SVG），并按触发器当前值标 aria-selected。
   * 检查 SVG 走 innerHTML：内容是常量，无注入面。
   * @param {Element} trigger 级联触发按钮
   * @param {Array<{label: string}>} options 该层级的可选节点
   * @returns {void}
   */
  function renderServicePickerOptions(trigger, options) {
    const list = servicePickerPopup(trigger)?.querySelector(
      ".service-picker-options",
    );
    if (!list) return;
    list.replaceChildren(
      ...options.map((option) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "service-picker-option";
        button.dataset.serviceValue = option.label;
        button.setAttribute("role", "option");
        button.setAttribute(
          "aria-selected",
          String(option.label === trigger.dataset.value),
        );
        const label = document.createElement("span");
        label.textContent = option.label;
        const check = document.createElement("span");
        check.className = "service-picker-check";
        check.setAttribute("aria-hidden", "true");
        check.innerHTML =
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg>';
        button.append(label, check);
        return button;
      }),
    );
  }

  /**
   * 按 Process Landscape 重算四级级联：每级的可选集合由上一级选中值决定；
   * 草稿里已失效的选中值（目录更新后）被清空并提示重选。目录未加载时
   * 全部禁用。选择变化直接写回草稿的 serviceLines。
   * @param {string[]} [values=profileDraft().serviceLines] 各级预填值（自上而下）
   * @returns {void}
   */
  function populateServiceLevels(values = profileDraft().serviceLines) {
    if (!processLandscape) {
      for (const id of serviceLevelIds) {
        document.getElementById(id).disabled = true;
      }
      return;
    }

    let parent = null;
    let invalidSelection = false;
    const resolvedValues = [];

    serviceLevelIds.forEach((id, index) => {
      const trigger = document.getElementById(id);
      const options =
        index === 0
          ? completeProcessNodes(processLandscape, 1)
          : parent
            ? completeProcessNodes(parent.children, index + 1)
            : [];

      const requestedValue = invalidSelection ? "" : values[index] || "";
      const hasRequestedValue = options.some(
        (option) => option.label === requestedValue,
      );
      updateServiceTrigger(trigger, hasRequestedValue ? requestedValue : "");
      renderServicePickerOptions(trigger, options);
      trigger.disabled = options.length === 0;
      resolvedValues[index] = trigger.dataset.value;
      parent =
        options.find((option) => option.label === trigger.dataset.value) || null;

      if (requestedValue && !hasRequestedValue) invalidSelection = true;
    });

    profileDraft().serviceLines = resolvedValues;
    if (invalidSelection) {
      byId("profileSaveStatus").textContent =
        "Saved service levels are no longer available. Please select them again.";
    }
  }

  /**
   * 接收主进程加载的 Process Landscape 并重绘级联。格式校验（递归结构 + 至少
   * 一条完整链路）在这里做：坏数据在加载期抛错，而不是等到用户点开下拉。
   * @param {unknown} tree 主进程返回的层级目录
   * @returns {void}
   * @throws {Error} 目录格式非法或没有任何完整链路
   */
  function setProcessLandscape(tree) {
    /**
     * 递归校验节点形状：label 为字符串、children 为数组且每个子节点同样合法。
     * @param {unknown} node 待校验节点
     * @returns {boolean} 形状合法为 true
     */
    const isNode = (node) =>
      node &&
      typeof node.label === "string" &&
      Array.isArray(node.children) &&
      node.children.every(isNode);
    if (
      !Array.isArray(tree) ||
      !tree.every(isNode) ||
      completeProcessNodes(tree, 1).length === 0
    ) {
      throw new Error("The process landscape data has an invalid format.");
    }

    processLandscape = tree;
    processLandscapeError = "";
    populateServiceLevels();
  }

  /**
   * 记录目录加载失败并即时提示打开中的抽屉（抽屉未开时只记状态，
   * currentProcessLandscapeError 供打开抽屉的路径读取）。
   * @param {unknown} error 失败原因
   * @returns {void}
   */
  function setProcessLandscapeError(error) {
    processLandscapeError = String(error);
    if (byId("drawer").open) {
      byId("profileSaveStatus").textContent =
        "Could not load process landscape: " + processLandscapeError;
    }
  }

  /**
   * 关闭单个弹层并复位触发器的 aria-expanded。
   * @param {Element} trigger 级联触发按钮
   * @returns {void}
   */
  function closeServicePicker(trigger) {
    const popup = servicePickerPopup(trigger);
    if (popup) popup.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  /**
   * 关闭页面上全部展开的弹层——级联同时只允许一个弹层打开。
   * @returns {void}
   */
  function closeServicePickers() {
    document
      .querySelectorAll(".service-picker-trigger[aria-expanded='true']")
      .forEach(closeServicePicker);
  }

  /**
   * 按弹层搜索框的输入过滤选项可见性；无匹配时显示占位文案（区分
   * "没匹配项"与"这一级本来就没有选项"）。
   * @param {Element} trigger 级联触发按钮
   * @returns {void}
   */
  function filterServicePickerOptions(trigger) {
    const popup = servicePickerPopup(trigger);
    if (!popup) return;
    const query = popup
      .querySelector("input[type=search]")
      .value.trim()
      .toLowerCase();
    let visible = 0;
    popup.querySelectorAll(".service-picker-option").forEach((option) => {
      const match = option.dataset.serviceValue.toLowerCase().includes(query);
      option.hidden = !match;
      if (match) visible++;
    });
    const list = popup.querySelector(".service-picker-options");
    const total = list.querySelectorAll(".service-picker-option").length;
    let empty = list.querySelector(".service-picker-empty");
    if (visible) {
      empty?.remove();
      return;
    }
    if (!empty) {
      empty = document.createElement("p");
      empty.className = "service-picker-empty";
      list.append(empty);
    }
    empty.textContent = total ? "No matching options" : "No options available";
  }

  /**
   * 保存前的必填校验：常规 required 控件走原生 setCustomValidity + reportValidity
   * （浏览器自带气泡与焦点定位），四级级联是自绘控件、没有原生约束，
   * 用 aria-invalid 标出并统一提示。有任一失败即返回 false，保存被拦下。
   * @returns {boolean} 全部通过为 true
   */
  function validateProfileServices() {
    for (const control of document.querySelectorAll(
      "#profilePanel input[required],#profilePanel select[required]",
    )) {
      control.setCustomValidity(
        control.value.trim() ? "" : "Please complete this field.",
      );
      if (!control.reportValidity()) return false;
    }
    let missing = false;
    for (const trigger of document.querySelectorAll(".service-picker-trigger")) {
      const empty = !trigger.disabled && !trigger.dataset.value;
      trigger.setAttribute("aria-invalid", String(empty));
      if (empty) missing = true;
    }
    if (missing) {
      byId("profileSaveStatus").textContent = "Please complete all service levels.";
      return false;
    }
    return true;
  }

  /**
   * 当前 Process Landscape 的加载错误文本；空串表示加载成功或尚未返回。
   * @returns {string}
   */
  function currentProcessLandscapeError() {
    return processLandscapeError;
  }

  // ---- 顶层事件绑定（模块加载时执行）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数；4.12 收口后仍留在本模块——
  // 它们读写模块内的弹层局部状态，抽到 boot.js 会让这些状态失去归属。

  document.querySelectorAll(".service-picker-trigger").forEach((trigger) => {
    const popup = servicePickerPopup(trigger);
    if (!popup) return;
    const search = popup.querySelector("input[type=search]");
    const clearButton = popup.querySelector("button");
    const list = popup.querySelector(".service-picker-options");

    trigger.onclick = () => {
      if (trigger.disabled) return;
      const opening = popup.hidden;
      closeServicePickers();
      if (!opening) return;
      search.value = "";
      filterServicePickerOptions(trigger);
      popup.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      search.focus();
    };
    search.oninput = () => filterServicePickerOptions(trigger);
    search.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        return;
      }
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (search.value) {
        search.value = "";
        filterServicePickerOptions(trigger);
      } else {
        closeServicePicker(trigger);
        trigger.focus();
      }
    };
    popup.onkeydown = (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeServicePicker(trigger);
      trigger.focus();
    };
    clearButton.onclick = () => {
      search.value = "";
      filterServicePickerOptions(trigger);
      search.focus();
    };
    list.onclick = (e) => {
      const option = e.target.closest("[data-service-value]");
      if (!option) return;
      const index = Number(trigger.dataset.serviceIndex);
      const values = serviceLevelIds.map(
        (id) => document.getElementById(id).dataset.value || "",
      );
      values[index] = option.dataset.serviceValue;
      values.fill("", index + 1);
      closeServicePickers();
      populateServiceLevels(values);
      byId("profileSaveStatus").textContent = "";
      trigger.focus();
    };
  });

  UI.tasks = UI.tasks || {};
  UI.tasks.serviceLevels = {
    populateServiceLevels,
    setProcessLandscape,
    setProcessLandscapeError,
    currentProcessLandscapeError,
    closeServicePickers,
    validateProfileServices,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
