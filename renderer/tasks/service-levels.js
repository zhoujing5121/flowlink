/**
 * Service Level 四级级联选择与 Profile 的必填校验。
 *
 * 职责边界：维护 Process Landscape（主进程加载的流程层级目录）在界面上的加载状态、
 * 四级下拉的联动与选项过滤，以及保存前的必填校验。不负责保存（tasks/profile-drawer.js），
 * 不负责抽屉布局。
 * 主要使用方：tasks/profile-drawer.js、tasks/task-list.js，以及过渡期的 bridge.js（启动加载）。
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

  function completeProcessNodes(nodes, level) {
    return nodes.filter(
      (node) =>
        level === 4 ||
        completeProcessNodes(node.children, level + 1).length > 0,
    );
  }

  function servicePickerPopup(trigger) {
    return document.getElementById(trigger.getAttribute("aria-controls") || "");
  }

  function updateServiceTrigger(trigger, value) {
    trigger.dataset.value = value;
    trigger.querySelector("span").textContent = value || "Please select";
    trigger.classList.toggle("is-empty", !value);
    trigger.removeAttribute("aria-invalid");
  }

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

  function setProcessLandscape(tree) {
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

  function setProcessLandscapeError(error) {
    processLandscapeError = String(error);
    if (byId("drawer").open) {
      byId("profileSaveStatus").textContent =
        "Could not load process landscape: " + processLandscapeError;
    }
  }

  function closeServicePicker(trigger) {
    const popup = servicePickerPopup(trigger);
    if (popup) popup.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  function closeServicePickers() {
    document
      .querySelectorAll(".service-picker-trigger[aria-expanded='true']")
      .forEach(closeServicePicker);
  }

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

  // ---- 顶层事件绑定（模块加载时执行；入口收口时迁入 boot.js）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数，因此可以先于 app.js 执行。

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
