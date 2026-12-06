/**
 * Record 面板：录屏回放区、截图墙与截图放大灯箱。
 * 
 *  * 职责边界：fillRecordPanel 按 item.media 渲染——有 rrwebDir 时挂载会话播放器
 *  * （经 session-player），否则渲染截图墙；bindScreenshotZoom 是摘要面板级的
 *  * 截图放大灯箱（[data-screenshot-zoom] 触发，Record 截图墙使用；由
 *  * workspace/layout 在加载期经命名空间调用一次）。
 *  * 不负责：回放会话的挂载细节（session-player.js）、诊断（player-diagnostics.js）。
 *  * 主要使用方：boot.js（Record 页签注册）、workspace/layout.js。
 * @requires core.namespace, core.dom, panels.record.sessionPlayer
 */

"use strict";

(function (UI) {
  const { rowTemplate, byId, escapeHTML } = UI.require(UI.core, "dom", ["rowTemplate", "byId", "escapeHTML"]);
  const { mountRrwebPlayer, teardownRrwebPlayer } = UI.require(UI.panels.record, "sessionPlayer", [
    "mountRrwebPlayer",
    "teardownRrwebPlayer",
  ]);

/**
 * 填充 Record 页签：rrweb 录制（media.rrwebDir）挂载 DOM 事件回放器，
 * 旧 webm 录制走 video/poster 展示；两种形态都渲染步骤截图墙。
 * @param {Element} panel Record 页签分区容器
 * @param {object|null} item 当前聚焦的录制项
 * @returns {void}
 */
function fillRecordPanel(panel, item) {
  const section = panel.querySelector('[data-result-tab="Record"]');
  const media = item?.media || {},
    screenshots = media.screenshots || [];
  const name = item?.name || "Recording";
  const playerRoot = section.querySelector(".rrweb-player-root");
  const video = section.querySelector("video");
  const preview = section.querySelector(
    ".recording-frame-preview:not(.recording-frame-empty)",
  );
  if (media.rrwebDir) {
    // rrweb 录制：DOM 事件回放优先，旧 video/poster 管线隐藏。
    video.hidden = true;
    video.removeAttribute("src");
    preview.hidden = true;
    section.querySelector(".recording-frame-empty").hidden = true;
    section.querySelector(".recording-media-name").textContent =
      name + " - rrweb replay";
    renderRecordingScreenshots(section, screenshots);
    mountRrwebPlayer(playerRoot, media.rrwebDir);
    return;
  }
  teardownRrwebPlayer(playerRoot);
  const poster = media.posterFile
    ? "file:///" + String(media.posterFile).replace(/\\/g, "/")
    : screenshots[0]?.image || "";
  video.hidden = !media.videoURL;
  if (media.videoURL) {
    video.setAttribute("aria-label", name + " video");
    video.src = media.videoURL;
  } else {
    video.removeAttribute("src");
  }
  const showPreview = !media.videoURL && !!poster;
  preview.hidden = !showPreview;
  if (showPreview) {
    const img = preview.querySelector("img");
    img.src = poster;
    img.alt = name + " poster";
  }
  section.querySelector(".recording-frame-empty").hidden =
    !!media.videoURL || !!poster;
  section.querySelector(".recording-media-name").textContent =
    name + (media.videoURL ? ".webm" : " - frame recording");
  renderRecordingScreenshots(section, screenshots);
}

/**
 * 渲染步骤截图墙：无截图（旧录制 / 截图采集被禁用）时显示空态说明，
 * 不渲染占位块——截图与步骤数不强制对齐（见 profile-drawer 的截图裁剪）。
 * @param {Element} section Record 页签分区
 * @param {Array<{image: string, name: string}>} screenshots 截图清单
 * @returns {void}
 */
function renderRecordingScreenshots(section, screenshots) {
  const wall = section.querySelector(".recording-screenshots");
  // 步骤截图墙：无截图（旧录制 / 步骤截图采集被禁用）时显示空态说明，不渲染占位块。
  wall.hidden = false;
  if (!screenshots.length) {
    const empty = document.createElement("p");
    empty.className = "recording-screenshots-empty";
    empty.textContent =
      "这段录制没有步骤截图（历史录制，或步骤截图采集已用 FLOWLINK_DISABLE_RECORDER_SHOTS 禁用）。";
    wall.replaceChildren(empty);
    return;
  }
  wall.replaceChildren(
    ...screenshots.map((file) => {
      const shot = rowTemplate("recordingScreenshotTemplate").cloneNode(true);
      shot.dataset.screenshotZoom = file.image;
      shot.setAttribute("aria-label", "Zoom " + file.name);
      const img = shot.querySelector("img");
      img.src = file.image;
      img.alt = file.name;
      shot.querySelector("span").textContent = file.name;
      return shot;
    }),
  );
}

/**
 * 摘要面板级的截图放大灯箱（委托监听 [data-screenshot-zoom]）：打开模态
 * <dialog> 展示原图，点击遮罩或 Close 关闭。面板级绑定一次（dataset 标记防重），
 * Record 截图墙与 Reference 等区域的截图共用。
 * @returns {void}
 */
function bindScreenshotZoom() {
  const panel = byId("summaryResultPanel");
  if (!panel || panel.dataset.screenshotZoomBound) return;
  panel.addEventListener("click", (e) => {
    const trigger = e.target.closest("[data-screenshot-zoom]");
    if (!trigger) return;
    e.preventDefault();
    const src = trigger.dataset.screenshotZoom;
    const overlay = document.createElement("dialog");
    overlay.className = "screenshot-zoom-overlay";
    overlay.innerHTML = `<button type="button" class="screenshot-zoom-close" aria-label="Close">Close</button><img src="${escapeHTML(src)}" alt="Zoomed screenshot">`;
    document.body.appendChild(overlay);
    overlay.showModal();
    overlay.onclick = (event) => {
      if (
        event.target === overlay ||
        event.target.closest(".screenshot-zoom-close")
      ) {
        overlay.close();
        overlay.remove();
      }
    };
  });
  panel.dataset.screenshotZoomBound = "true";
}

  // 模块叶子。
  UI.panels.record.recordPanel = { fillRecordPanel, renderRecordingScreenshots, bindScreenshotZoom };
})(window.FlowLinkUI = window.FlowLinkUI || {});
