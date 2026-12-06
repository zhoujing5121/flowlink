/**
 * Profile 抽屉：新建 / 编辑任务的草稿、保存、打开与关闭，以及任务详情（录制列表）的水合。
 *
 * 职责边界：负责抽屉生命周期与 Profile 持久化（经 UI.host.tasks）。录制工作区本身归
 * recording/ 与 workspace/。关闭抽屉分两层：closeDrawer 负责确认、清理未保存的任务草稿、
 * 隐藏原生浏览器视图；dismissDrawer 只收起抽屉并恢复焦点（saveProfile 成功后直接调用它，
 * 不经确认与清理）。
 * 循环依赖：列表重绘 render 与弹层关闭 closePopup 属于 taskList（在本模块之后加载），
 * 录制启停与录制列表属于 recording/；都经命名空间在调用期解析。
 * 主要使用方：tasks/task-list.js（点击行 / 新建）、workspace、recording（关闭抽屉）。
 * @requires core.namespace, core.dom, core.format, core.state, host, panels.process.graph, sharedUi.dialogs, tasks, tasks.serviceLevels, workspace.layout
 */

"use strict";

(function (UI) {
  const { byId, rowTemplate } = UI.require(UI.core, "dom", ["byId", "rowTemplate"]);
  const { appState, recordingSession, profileDraft } = UI.require(UI.core, "state", ["appState", "recordingSession", "profileDraft"]);
  const { nextTaskVersion } = UI.require(UI.core, "format", ["nextTaskVersion"]);
  const host = UI.require(UI, "host");
  const { confirmWorkspaceAction } = UI.require(UI.sharedUi, "dialogs", ["confirmWorkspaceAction"]);
  const { showDrawerTab } = UI.require(UI.workspace, "layout", ["showDrawerTab"]);
  const { populateServiceLevels, closeServicePickers, validateProfileServices, currentProcessLandscapeError } = UI.require(UI.tasks, "serviceLevels", ["populateServiceLevels", "closeServicePickers", "validateProfileServices", "currentProcessLandscapeError"]);
  const workspaceLayout = UI.require(UI.workspace, "layout");
  // 展平的唯一实现：panels/process/graph 五个文件共享的聚合命名空间。
  const FlowGraph = UI.require(UI.panels.process, "graph", ["flattenFlowSteps"]);
  // 循环依赖：taskList 在本模块之后加载、recording/ 更晚，只在调用期经命名空间取用。
  const taskModules = UI.require(UI, "tasks");
  const recordingModules = UI.recording || (UI.recording = {});

  let drawerOpener = null;
  let initialName = "";
  let savedScroll = 0;
  let profileSaveInFlight = false

  /**
   * 新建 Flow 的预分配编号（现有最大序号 + 1）。Profile 编辑内容在点击 Save 前
   * 都只是草稿；新 Flow 尚未持久化时先使用稳定生成的编号，不要因此过早将它插入列表。
   * @returns {string} 形如 TASKFLOW-002 的任务编码
   */
  function nextTaskflowCode() {
    return (
      "TASKFLOW-" +
      String(
        Math.max(
          0,
          ...appState.flowData.map((flow) => Number(flow.code.match(/\d+$/)?.[0]) || 0),
        ) + 1,
      ).padStart(3, "0")
    );
  }

  /**
   * 空任务骨架（新建时用）。
   * @param {string} code 任务编码
   * @returns {object} 列表条目形状的任务对象（未持久化）
   */
  function emptyTask(code) {
    return {
      code,
      name: '',
      description: '',
      version: 'v1.0.0',
      status: 'Ready',
      category: '',
      enabled: false,
      versions: [{ name: 'v1.0.0', enabled: false }],
      serviceLines: ['', '', '', ''],
      recordings: [],
      recordingCount: 0,
    }
  }

  /**
   * 保存 Profile（经 host.tasks.saveProfile）。串行处理保存，并在提交草稿前征求
   * 确认；只有 TaskStore 接受保存后，草稿才会成为 flowData 中的正式条目。
   * 保存失败时保留原草稿和抽屉，用户可修正后再次提交。成功后走 dismissDrawer
   * 收尾（不经 closeDrawer 的确认与清理）。
   * @returns {Promise<void>}
   */
  async function saveProfile() {
    // 串行处理保存，并在提交草稿前征求确认。
    // 只有 TaskStore 接受保存后，草稿才会成为 flowData 中的正式条目。
    if (profileSaveInFlight || !validateProfileServices()) return
    if (!(await confirmWorkspaceAction('Save this flow profile?'))) return
    // 先复制表单值和数组内容构成独立 patch；等待 IPC 时，输入草稿不会被服务端调用改写。
    const draft = profileDraft()
    const code = appState.currentFlow?.code || nextTaskflowCode()
    // 每次保存推进一位版本号；首次保存归一为 v1.0.0。
    const version = appState.currentFlow?.version ? nextTaskVersion(appState.currentFlow.version) : 'v1.0.0'
    if (draft.versions.length) draft.versions[draft.versions.length - 1].name = version
    else draft.versions.push({ name: version, enabled: false })
    const patch = {
      code,
      name: byId('flowName').value.trim(),
      description: byId('flowDescription').value.trim(),
      serviceLines: [...draft.serviceLines],
      versions: draft.versions.map((v) => ({ ...v })),
      enabled: draft.versions.some((v) => v.enabled),
      version,
      category: appState.currentFlow?.category || '',
      status: appState.currentFlow?.status || 'Ready',
    }
    const button = byId('profileSave')
    profileSaveInFlight = true
    button.disabled = true
    try {
      const task = await host.tasks.saveProfile(patch)
      // IPC 成功后才更新内存列表；新任务此时才取得正式编号并结束 "new" 草稿。
      if (appState.currentFlow) {
        Object.assign(appState.currentFlow, patch, {
          recordings: task.recordings || [],
          recordingCount: task.recordings?.length || 0,
        })
      } else {
        appState.currentFlow = {
          ...emptyTask(code),
          ...patch,
          recordings: task.recordings || [],
          recordingCount: task.recordings?.length || 0,
        }
        appState.flowData.push(appState.currentFlow)
        appState.profileDrafts.set(code, draft)
        appState.profileDrafts.delete('new')
        appState.activeFlowKey = code
      }
      byId('drawerTitle').textContent = code
      draft.name = patch.name
      draft.description = patch.description
      taskModules.taskList.render()
      byId('profileSaveStatus').textContent = 'Saved.'
      await dismissDrawer()
    } catch (err) {
      // 保存失败时保留原草稿和抽屉，用户可修正后再次提交。
      console.error('[bridge] 保存 Profile 失败：', err)
      byId('profileSaveStatus').textContent = 'Save failed: ' + err.message
    } finally {
      profileSaveInFlight = false
      button.disabled = false
    }
  }

  /**
   * 关闭抽屉（用户主动路径）：先经确认框征求同意（录制中改为停录确认），
   * 未保存的新任务丢弃其临时录制与草稿；确认后隐藏原生浏览器视图、
   * 解除矩形观察，再走 dismissDrawer 收尾。
   * @returns {Promise<void>} 用户取消时不收尾，抽屉保持打开
   */
  async function closeDrawer() {
    // 拆除抽屉观察器并恢复原始关闭流程前先隐藏原生视图，防止它继续覆盖界面。
    const session = recordingSession()
    if (session.stage === 'recording') {
      const empty = !(session.pending?.actions || []).length
      const message = empty ? recordingModules.recordingControls.EMPTY_RECORDING_MESSAGE : 'Stop recording and close?'
      if (!(await confirmWorkspaceAction(message))) return
      await recordingModules.recordingControls.finishBrowserRecording({ skipEmptyConfirmation: true })
      if (session.stage === 'recording') return
    } else if (!(await confirmWorkspaceAction('Close this flow?'))) {
      return
    }
    if (!appState.currentFlow && appState.activeFlowKey) {
      try {
        // A new taskflow is only a draft until Save; discard every recording
        // persisted under its temporary generated code when the drawer closes.
        await host.tasks.remove(appState.activeFlowKey)
        appState.recordingSessions.delete(appState.activeFlowKey)
        appState.profileDrafts.delete(appState.activeFlowKey)
      } catch (err) {
        console.error('[bridge] 未保存 Taskflow 清理失败：', err)
        alert('Could not discard this unsaved flow: ' + err.message)
        return
      }
    }
    host.browser.hide()
    host.browser.unwatchBounds()
    await dismissDrawer()
  }

  /**
   * 渲染版本管理行（版本名输入 + Active/Deactive 状态下拉）。行由模板克隆，
   * id 规则：首行无后缀（flowVersion/flowStatus），后续行加序号——
   * 列表页与抽屉外的既有 id 引用只认首行。
   * @returns {void}
   */
  function renderVersionManagement() {
    const draft = profileDraft();
    byId("versionManagementRows").replaceChildren(
      ...draft.versions.map((version, index) => {
        const row = rowTemplate("versionRowTemplate").cloneNode(true);
        const inputId = index === 0 ? "flowVersion" : "flowVersion" + index;
        const statusId = index === 0 ? "flowStatus" : "flowStatus" + index;
        row.querySelector("[data-version-label]").setAttribute("for", inputId);
        const input = row.querySelector("[data-version-input]");
        input.id = inputId;
        input.value = version.name;
        row.querySelector("[data-status-label]").setAttribute("for", statusId);
        const select = row.querySelector("[data-version-select]");
        select.id = statusId;
        select.dataset.versionIndex = index;
        select.setAttribute("aria-label", version.name + " status");
        select.value = version.enabled ? "Active" : "Deactive";
        return row;
      }),
    );
  }

  /**
   * 落盘版本状态切换：写草稿；已持久化的任务同步 versions/enabled 并重绘列表，
   * 未持久化的草稿不触碰列表。
   * @param {number} index 版本在 draft.versions 中的下标
   * @param {string} value 下拉新值（"Active" 或 "Deactive"）
   * @returns {void}
   */
  function commitVersionStatus(index, value) {
    const draft = profileDraft();
    draft.versions[index].enabled = value === "Active";
    if (appState.currentFlow) {
      appState.currentFlow.versions = draft.versions.map((version) => ({ ...version }));
      appState.currentFlow.enabled = appState.currentFlow.versions.some(
        (version) => version.enabled,
      );
      taskModules.taskList.render();
    }
  }

  /**
   * 打开抽屉：定位目标任务（null 为新建）、记录触发控件与滚动位置，从草稿恢复
   * 表单，初始化录制工作区（见 initializeDrawerRecording），模态显示后异步
   * 水合任务详情。新建时只清理已经失去归属的临时录制状态，已创建 Flow 的
   * 会话互不影响。
   * @param {string|null} code 任务编码；null 新建
   * @param {Element} source 打开抽屉的控件（关闭后焦点还给它）
   * @returns {void}
   */
  function openDrawer(code, source) {
    // 显示模态框前先确定 Profile，并记录打开它的控件及页面滚动位置。
    // 新建 Flow 时只清理已经失去归属的临时录制状态，已创建 Flow 的会话互不影响。
    appState.currentFlow = code ? appState.flowData.find((f) => f.code === code) : null;
    drawerOpener = source;
    savedScroll = window.scrollY;
    byId("drawerTitle").textContent = (code || nextTaskflowCode()).replace(
      "TASKFLOW",
      "Taskflow",
    );
    byId("profileSaveStatus").textContent = "";
    if (currentProcessLandscapeError()) {
      byId("profileSaveStatus").textContent =
        "Could not load process landscape: " + currentProcessLandscapeError();
    }

    if (!code) {
      appState.profileDrafts.delete("new");
      // 清除上一个新建 Flow 会话遗留的临时 Design 状态。
      const orphanedNewCode = appState.activeFlowKey;
      if (orphanedNewCode && !appState.flowData.find((f) => f.code === orphanedNewCode)) {
        appState.recordingSessions.delete(orphanedNewCode);
      }
      // initializeDrawerRecording 会为新 Flow 生成最终的 activeFlowKey。
    }

    const draft = profileDraft();
    // 每次打开都从对应草稿恢复输入，列表中的持久化对象不会被表单直接引用。
    byId("flowName").value = draft.name;
    byId("flowDescription").value = draft.description;
    initialName = draft.name;
    renderVersionManagement();

    populateServiceLevels(draft.serviceLines);
    taskModules.taskList.closePopup("category");
    taskModules.taskList.closePopup("service");
    closeServicePickers();
    initializeDrawerRecording(code);
    byId("drawer").showModal();
    document.body.style.overflow = "hidden";
    byId("flowName").focus({ preventScroll: true });
    if (code) {
      void loadTaskDetails(code).catch((err) => {
        console.error("Could not load task details:", err);
      });
    }
  }

  /**
   * 收起抽屉的收尾：保留草稿、关闭模态框并恢复原有焦点和滚动位置。
   * 用户主动关闭走 closeDrawer（确认、清理未保存任务、隐藏原生浏览器之后才
   * 调用本函数）；saveProfile 保存成功后直接调用本函数，不经那一步。
   * 收尾时若录制仍在进行（程序化关闭路径）会先经确认并完成录制。
   * @returns {Promise<void>} 录制确认被拒时不收尾
   */
  async function dismissDrawer() {
    // 关闭抽屉的收尾：保留草稿、收起模态框并恢复原有焦点和滚动位置。
    // 用户主动关闭走 closeDrawer（确认、清理未保存任务、隐藏原生浏览器之后才调用本函数）；
    // saveProfile 保存成功后直接调用本函数，不经那一步。下面"录制中先确认并完成录制"的
    // 判断沿用拆分前原 closeDrawer 的实现。
    const session = recordingSession();
    if (session.stage === "recording") {
      if (!(await confirmWorkspaceAction("Stop recording and close?"))) return;
      await recordingModules.recordingControls.finishBrowserRecording();
    }
    const draft = profileDraft();
    draft.name = byId("flowName").value;
    draft.description = byId("flowDescription").value;
    taskModules.taskList.closePopup("service");
    closeServicePickers();
    recordingSession().aiOpen = false;
    UI.ai.aiPane.renderAIPanel();
    byId("drawer").close();
    document.body.style.overflow = "";
    window.scrollTo({ top: savedScroll, behavior: "instant" });
    drawerOpener?.focus({ preventScroll: true });
  }

  /**
   * 打开抽屉工作区时的录制会话初始化：activeFlowKey 指向目标任务（新建时取
   * 预分配编号）并确保会话存在；浏览器复位到该流程起始 URL 的单一新页，
   * 清除上一个 taskflow / 上一轮运行遗留的标签页与状态。
   * @param {string|null} code 任务编码；null 新建
   * @returns {void}
   */
  function initializeDrawerRecording(code) {
    appState.activeFlowKey = code || nextTaskflowCode();
    recordingSession();
    // 打开工作区即视为重新打开浏览器（空闲时）：回到该流程起始 URL 的单一新页，
    // 清除上一个 taskflow / 上一轮运行遗留的标签页与状态。
    void recordingModules.browserSession.resetBrowserToTaskflowStart(appState.activeFlowKey);
    showDrawerTab("Profile");
  }

  /**
   * 水合任务详情（录制列表 + 各录制的 Flow 步骤文本）：只加载一次
   * （detailsLoaded 标记，opts.force 可重取），并发去重靠 detailsLoadPromise；
   * 已有会话内的录制项（含实时编辑状态）按 recordingId 保留，不被列表覆盖。
   * 单个录制的 Flow 加载失败只记日志，不阻断其余录制。
   * @param {string} taskCode 任务编码
   * @param {{force?: boolean}} [opts] force 为 true 时忽略已加载标记
   * @returns {Promise<void>} 水合完成后 resolve（含单个录制失败的情况）
   */
  async function loadTaskDetails(taskCode, opts = {}) {
    const state = recordingSession(taskCode)
    if (state.detailsLoaded && !opts.force) return
    state.detailsLoadPromise ||= (async () => {
      const recordings = await host.tasks.getRecordings(taskCode)
      const existing = new Map(state.items.map((item) => [item.recordingId, item]))
      state.items = recordings.map((recording) => existing.get(recording.id) || ({
        id: recording.id,
        name: recording.name || recording.id,
        analyzed: true,
        recorded: true,
        summary: !!recording.isRefined,
        resultTab: 'Process',
        url: '',
        actions: [],
        checked: false,
        steps: [],
        stepDetails: [],
        flowFile: recording.flowFile,
        artifactsDir: recording.artifactsDir,
        recordingId: recording.id,
        media: {
          videoURL: recording.videoFile
            ? `file:///${String(recording.videoFile).replace(/\\/g, '/')}`
            : '',
          rrwebDir: recording.rrwebDir || '',
          screenshots: (recording.stepScreenshots || recording.frames || []).map((filePath, index) => ({
            image: `file:///${String(filePath).replace(/\\/g, '/')}`,
            name: `Step-${String(index + 1).padStart(2, '0')}.png`,
          })),
          posterFile: recording.posterFile || '',
        },
      }))
      if (appState.activeFlowKey === taskCode && byId('drawer').open) {
        recordingModules.recordingList.renderRecordingItems()
      }

      await Promise.all(state.items.map(async (item) => {
        if (!item.recordingId || !item.flowFile || item.testFlowSteps?.length) return
        try {
          const flow = await host.flow.load(item.flowFile)
          const initialFlat = FlowGraph.flattenFlowSteps(flow?.steps || [])
          item.testFlowSteps = initialFlat.steps
          item.testFlowIndexById = initialFlat.indexById
          item.steps = item.testFlowSteps.map((step) => {
            const kind = step.kind || 'action'
            const value = step.url || step.text || step.value || ''
            return value ? `${kind} · ${String(value).replace(/^(?:https?:\/\/)/, '')}` : kind
          })
          // 步骤截图只保留真实存在的文件，不补空占位到步数；
          // 无截图时 Record 页显示空态说明（panels/record/record-panel.js）。
          item.media.screenshots = item.media.screenshots.slice(0, item.steps.length)
          item.testResults = item.testFlowSteps.map(() => ({ status: 'pending' }))
        } catch (err) {
          console.error(`[bridge] 录制详情加载失败 (${item.recordingId}):`, err)
        }
      }))

      state.detailsLoaded = true
      if (appState.activeFlowKey === taskCode && byId('drawer').open && appState.drawerView === 'Design') {
        workspaceLayout.renderRecordingWorkspace()
      }
    })().finally(() => {
      state.detailsLoadPromise = null
    })
    await state.detailsLoadPromise
  }

  // ---- 顶层事件绑定（模块加载时执行）----
  // 绑定只在回调里引用其他符号，加载时不调用任何函数；4.12 收口后仍留在本模块，
  // 抽到 boot.js 会让触发控件与回调的对应关系跨文件分散。

  byId("create").onclick = (e) => openDrawer(null, e.currentTarget);

  byId("close").onclick = closeDrawer;

  byId("profileSave").onclick = () => saveProfile();

  byId("profilePanel").addEventListener("input", () => {
    byId("profileSaveStatus").textContent = "";
  });

  byId("flowName").oninput = (e) => {
    e.target.setCustomValidity("");
    profileDraft().name = e.target.value;
  };

  byId("flowDescription").oninput = (e) => {
    e.target.setCustomValidity("");
    profileDraft().description = e.target.value;
  };

  byId("versionManagementRows").onchange = (e) => {
    if (e.target.matches("[data-version-index]"))
      commitVersionStatus(Number(e.target.dataset.versionIndex), e.target.value);
  };

  byId("drawer").addEventListener("cancel", (e) => {
    e.preventDefault();
    if (e.target !== e.currentTarget) return;
    if (Date.now() < appState.suppressDrawerCancelUntil) return;
    closeDrawer();
  });

  UI.tasks = UI.tasks || {};
  UI.tasks.profileDrawer = {
    saveProfile,
    closeDrawer,
    openDrawer,
    dismissDrawer,
    initializeDrawerRecording,
    loadTaskDetails,
  };
})(window.FlowLinkUI = window.FlowLinkUI || {});
