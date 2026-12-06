/**
 * 任务列表：从任务存储加载、渲染、筛选 / 搜索 / 状态页签，以及列表行的 Run / Delete。
 *
 * 职责边界：只管列表页。点击行打开抽屉、Run 进入 Design 并启动 Test 都只是转接
 * （tasks/profile-drawer.js 与 panels/test 的运行入口）。Category 筛选的选项
 * 是界面内的演示种子加已保存任务里出现过的类别。
 * 主要使用方：启动加载（boot.js 触发）、tasks/profile-drawer.js（保存 / 删除后重绘）。
 * @requires core.namespace, core.dom, core.format, core.state, host, sharedUi.dialogs, sharedUi.notifications, tasks.profileDrawer, tasks.serviceLevels, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { appState, recordingSession } = UI.require(UI.core, "state", ["appState", "recordingSession"]);
  const { taskVersionLabel } = UI.require(UI.core, "format", ["taskVersionLabel"]);
  const host = UI.require(UI, "host");
  const { showDrawerTab } = UI.require(UI.workspace, "layout", ["showDrawerTab"]);
  const { closeServicePickers } = UI.require(UI.tasks, "serviceLevels", ["closeServicePickers"]);
  const { openDrawer, loadTaskDetails } = UI.require(UI.tasks, "profileDrawer", ["openDrawer", "loadTaskDetails"]);
  const { showConfirmDialog } = UI.require(UI.sharedUi, "dialogs", ["showConfirmDialog"]);
  const { showFlowlinkNotice } = UI.require(UI.sharedUi, "notifications", ["showFlowlinkNotice"]);

  /**
   * 列表行操作按钮的禁用规则：Run 需要任务已启用且有录制，Delete 不禁用。
   * @param {string} name 操作名（run/delete/edit）
   * @param {object|null} task 列表条目
   * @returns {boolean} 应禁用为 true
   */
  function flowRowActionDisabled(name, task) {
    if (name !== 'run') return false
    const hasRecordings = task && (task.recordingCount || task.recordings?.length || 0) > 0
    return !task?.enabled || !hasRecordings
  }

  let appliedName = "";
  let  appliedVersion = "";
  let appliedSearch = "";
  let appliedCategory = "";
  let activeStatus = "All";
  // Category 仍为演示态：选项 = 演示种子 + 已保存任务里出现过的类别，保证下拉不为空。
  const demoCategoryOptions = ["采购", "信息检索"];

  /**
   * 重绘任务表格。筛选只读取已提交的筛选值，不直接采用输入框中尚未应用的
   * 内容；每次渲染同步状态页签的无障碍状态，并更新无匹配结果时的空列表提示。
   * @returns {void}
   */
  function render() {
    // 筛选只读取已提交的筛选值，不直接采用输入框中尚未应用的内容。
    // 每次渲染还会同步标签页的无障碍状态，并更新无匹配结果时的空列表提示。
    const rows = appState.flowData.filter(
      (f) =>
        (!appliedSearch ||
          (f.code + " " + f.name + " " + f.description)
            .toLowerCase()
            .includes(appliedSearch)) &&
        (!appliedName || f.name.toLowerCase().includes(appliedName)) &&
        (!appliedVersion || f.version.toLowerCase().includes(appliedVersion)) &&
        (!appliedCategory || f.category === appliedCategory) &&
        (activeStatus === "All" ||
          (activeStatus === "Active" ? f.enabled : !f.enabled)),
    );
    // 显示列表只由已应用筛选条件决定；空结果仍保留一致的表格结构。
    byId("flowRows").replaceChildren(
      ...(rows.length
        ? rows.map((f) => {
            const row = rowTemplate("flowRowTemplate").cloneNode(true);
            const codeLink = row.querySelector(".code-link");
            codeLink.href = "#" + f.code;
            codeLink.dataset.open = f.code;
            codeLink.textContent = f.code;
            row.querySelector('[data-slot="name"]').textContent = f.name;
            const description = row.querySelector(".flow-description");
            description.title = f.description;
            description.textContent = f.description;
            row.querySelector('[data-slot="version"]').textContent =
              taskVersionLabel(f);
            const status = row.querySelector(".flow-enabled");
            status.classList.add(f.enabled ? "active" : "deactive");
            row.querySelector('[data-slot="status"]').textContent = f.enabled
              ? "Active"
              : "Deactive";
            row.querySelectorAll("[data-action]").forEach((button) => {
              const name = button.dataset.action;
              button.dataset.code = f.code;
              button.setAttribute(
                "aria-label",
                name[0].toUpperCase() + name.slice(1) + " " + f.code,
              );
              button.disabled = flowRowActionDisabled(name, f);
            });
            return row;
          })
        : [rowTemplate("flowEmptyRowTemplate").cloneNode(true)]),
    );

    byId("range").textContent = rows.length
    ? `1 - ${rows.length} of ${rows.length} items`
    : "0 - 0 of 0 items";

    byId("currentPage").disabled = !rows.length;
    // 标签选择状态与键盘焦点顺序一并更新，避免筛选/重绘后仍指向旧标签。
    document.querySelectorAll("[data-status]").forEach((b) => {
      const active = b.dataset.status === activeStatus;
      b.setAttribute("aria-selected", String(active));
      b.tabIndex = active ? 0 : -1;
    });
  }

  /**
   * Run：打开 Drawer → Design → 用最近录制回放。
   * 列表 Run 与 Test 面板共用同一运行入口（runFlowlinkTest），
   * 回放失败只记日志——列表页没有可展示的运行反馈区。
   * @param {string} code 任务编码
   * @returns {Promise<void>}
   */
  async function runFlow(code) {
    const task = appState.flowData.find((f) => f.code === code)
    if (!task || !(task.recordingCount || task.recordings?.length)) return
    openDrawer(code, null)
    showDrawerTab('Design')
    try {
      await loadTaskDetails(code)
      const items = recordingSession(code).items
      const item = items[items.length - 1]
      if (!item?.recordingId) throw new Error('The task has no saved recordings to run.')
      // 列表 Run 与 Test 面板共用同一入口：初始化步骤/结果/运行标记并切到
      // Test 视图后再回放。此前直接调 playback:run，界面没有任何运行反馈，
      // 回放只在后台执行（步骤事件因 testRunning 未置位而被全部丢弃）。
      // panels/test 在本模块之后加载：经 panels 根在调用期取用（design D5 补充）。
      if (!window.FlowLinkUI.panels.test?.runController?.runFlowlinkTest)
        throw new Error('Test runner is unavailable.')
      await window.FlowLinkUI.panels.test.runController.runFlowlinkTest(item)
    } catch (err) {
      console.error('[bridge] 回放失败：', err)
    }
  }

  /**
   * Delete：应用内模态弹窗确认后调 IPC 删除，并同步清理内存中的会话与草稿。
   * @param {string} code 任务编码
   * @returns {Promise<void>}
   */
  async function deleteFlow(code) {
    const confirmed = await showConfirmDialog(`确定删除 ${code}？此操作不可撤销。`, {
      confirmLabel: '删除',
    })
    if (!confirmed) return
    try {
      await host.tasks.remove(code)
      const idx = appState.flowData.findIndex((f) => f.code === code)
      if (idx >= 0) appState.flowData.splice(idx, 1)
      appState.recordingSessions.delete(code)
      appState.profileDrafts.delete(code)
      render()
    } catch (err) {
      console.error('[bridge] 删除失败：', err)
      showFlowlinkNotice('删除失败：' + err.message, 'warn')
    }
  }

  /**
   * 关闭列表页筛选弹层（category / service）。外点关闭与程序化关闭共用；
   * 元素不存在时静默返回（弹层可能尚未渲染）。
   * @param {string} type 弹层类型（"category" 或 "service"）
   * @returns {void}
   */
  function closePopup(type) {
    const popup = byId(type === "category" ? "categoryPopup" : "servicePopup");
    const button = byId(type === "category" ? "category" : "serviceLine");
    if (popup) popup.hidden = true;
    if (button && popup) button.setAttribute("aria-expanded", "false");
  }

  /**
   * 开合筛选弹层并复位触发器的 aria-expanded；打开 category 弹层时
   * 清空搜索框并重绘选项。同类弹层的互斥关闭由 document 级外点监听兜底。
   * @param {string} type 弹层类型（"category" 或 "service"）
   * @returns {void}
   */
  function togglePopup(type) {
    const popup = byId(type === "category" ? "categoryPopup" : "servicePopup");
    const button = byId(type === "category" ? "category" : "serviceLine");
    const willOpen = popup.hidden;
    popup.hidden = !willOpen;
    button.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) {
      if (type === "category") {
        byId("categorySearch").value = "";
        renderCategoryOptions();
      }
      byId(type === "category" ? "categorySearch" : "serviceSearch").focus();
    }
  }

  /**
   * Category 下拉的选项全集：演示种子 + 已保存任务里出现过的类别（去重去空），
   * 保证下拉不为空。
   * @returns {string[]} 选项列表
   */
  function categoryOptionValues() {
    return [
      ...new Set([
        ...demoCategoryOptions,
        ...appState.flowData.map((flow) => flow.category),
      ]),
    ].filter(Boolean);
  }

  /**
   * 按搜索框输入重绘 category 选项（含 aria-selected 与空态提示）；
   * 每次打开弹层与输入变化都会调用。
   * @returns {void}
   */
  function renderCategoryOptions() {
    const list = byId("categoryOptions");
    if (!list) return;
    const query = (byId("categorySearch").value || "").trim().toLowerCase();
    const options = categoryOptionValues().filter((option) =>
      option.toLowerCase().includes(query),
    );
    list.replaceChildren(
      ...options.map((option) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "popup-option";
        button.dataset.categoryOption = option;
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(option === appliedCategory));
        button.textContent = option;
        return button;
      }),
    );
    if (!options.length) {
      const empty = document.createElement("p");
      empty.className = "popup-option-empty";
      empty.textContent = "No matching options";
      list.append(empty);
    }
  }

  /**
   * 同步高级筛选展开按钮的状态：aria-expanded、文案（Expand/Collapse）、
   * 以及收起时已应用的高级筛选计数徽标。
   * @returns {void}
   */
  function updateFilterExpansion() {
    const button = byId("expandFilters"),
      expanded = !byId("advancedFilters").hidden,
      count = Number(!!appliedName) + Number(!!appliedVersion),
      label = expanded ? "Collapse" : "Expand";
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("aria-label", label);
    button.title = label;
    button.dataset.copyKey = expanded
      ? "filter.action.collapse"
      : "filter.action.expand";
    button.querySelector("span").textContent = label;
    button.dataset.activeCount = !expanded && count ? String(count) : "";
  }

  // ---- 主进程事件订阅（模块加载时注册；处理器只在事件到达时引用其他符号）----

  /**
   * 从 IPC 加载任务列表并刷新渲染。启动阶段只读取任务列表元数据；
   * 录制 Flow 和步骤详情延迟到打开任务抽屉时加载（loadTaskDetails），
   * 否则任务多时启动会把全部录制读进内存。
   * @returns {Promise<void>}
   */
  async function loadTasksFromStore() {
    // 启动阶段只读取任务列表元数据；录制 Flow 和步骤详情延迟到打开任务抽屉时加载。
    try {
      const tasks = await host.tasks.list()
      appState.flowData.length = 0
      for (const t of tasks) {
        appState.flowData.push({
          code: t.code,
          name: t.name || t.code,
          description: t.description || '',
          version: t.version || 'r1',
          status: t.status || 'Ready',
          category: t.category || '',
          enabled: !!t.enabled,
          versions: t.versions || [{ name: 'V1', enabled: false }],
          serviceLines: t.serviceLines || ['', '', '', ''],
          recordings: [],
          recordingCount: t.recordingCount || 0,
        })
      }
      render()
    } catch (err) {
      console.error('[bridge] 加载任务失败：', err)
    }
  }

  // ---- 顶层事件绑定（模块加载时执行）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数；4.12 收口后仍留在本模块，
  // 抽到 boot.js 会让触发控件与回调的对应关系跨文件分散。

  byId("toggleNav").onclick = () => {
    const open = byId("shell").classList.toggle("expanded");
    byId("toggleNav").setAttribute("aria-expanded", String(open));
    byId("toggleNav").setAttribute(
      "aria-label",
      open ? "Collapse navigation" : "Expand navigation",
    );
    byId("toggleNav").title = open ? "Collapse navigation" : "Expand navigation";
  };

  byId("expandFilters").onclick = () => {
    byId("advancedFilters").hidden = !byId("advancedFilters").hidden;
    updateFilterExpansion();
  };

  byId("query").onsubmit = (e) => {
    e.preventDefault();
    appliedSearch = byId("search").value.trim().toLowerCase();
    appliedName = byId("filterName").value.trim().toLowerCase();
    appliedVersion = byId("filterVersion").value.trim().toLowerCase();
    closePopup("category");
    render();
    updateFilterExpansion();
  };

  byId("reset").onclick = () => {
    byId("search").value = "";
    byId("filterName").value = "";
    byId("filterVersion").value = "";
    appliedSearch = "";
    appliedName = "";
    appliedVersion = "";
    appliedCategory = "";
    activeStatus = "All";
    byId("categoryValue").textContent = "Please select";
    byId("categorySearch").value = "";
    closePopup("category");
    render();
    updateFilterExpansion();
  };

  document.querySelectorAll("[data-status]").forEach((b) => {
    b.onclick = () => {
      activeStatus = b.dataset.status;
      render();
    };
    b.onkeydown = (e) => {
      const tabs = [...document.querySelectorAll("[data-status]")];
      let index = tabs.indexOf(b);
      if (e.key === "ArrowRight") index = (index + 1) % tabs.length;
      else if (e.key === "ArrowLeft")
        index = (index + tabs.length - 1) % tabs.length;
      else if (e.key === "Home") index = 0;
      else if (e.key === "End") index = tabs.length - 1;
      else return;
      e.preventDefault();
      tabs[index].click();
      tabs[index].focus();
    };
  });

  byId('flowRows').onclick = function (e) {
    const link = e.target.closest('[data-open]')
    const edit = e.target.closest('[data-action="edit"]')
    const run = e.target.closest('[data-action="run"]')
    const del = e.target.closest('[data-action="delete"]')
    if (link) {
      e.preventDefault()
      openDrawer(link.dataset.open, link)
    } else if (edit) {
      openDrawer(edit.dataset.code, edit)
    } else if (run) {
      runFlow(e.target.closest('[data-code]').dataset.code)
    } else if (del) {
      deleteFlow(e.target.closest('[data-code]').dataset.code)
    }
  }

  byId("category").onclick = () => togglePopup("category");

  byId("categorySearch").oninput = () => renderCategoryOptions();

  byId("categoryOptions").onclick = (e) => {
    const option = e.target.closest("[data-category-option]");
    if (!option) return;
    const value = option.dataset.categoryOption;
    // 再次点击已选中的类别 = 取消筛选。
    appliedCategory = appliedCategory === value ? "" : value;
    byId("categoryValue").textContent = appliedCategory || "Please select";
    closePopup("category");
    render();
    updateFilterExpansion();
  };

  byId("categorySearch").onkeydown = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    closePopup("category");
    byId("category").focus();
  };

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#categoryField")) closePopup("category");
    if (!e.target.closest(".form-select")) closePopup("service");
    if (!e.target.closest(".service-line-control")) closeServicePickers();
  });

  UI.tasks = UI.tasks || {};
  UI.tasks.taskList = {
    flowRowActionDisabled,
    render,
    closePopup,
    loadTasksFromStore,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
