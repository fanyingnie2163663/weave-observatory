/* ==========================================================================
 * weave-embed/src/live-adapter.js
 * iframe 内运行时协议适配层（由 build.mjs 内联到 dist/weave.html 末尾）。
 *
 * 父 -> 子：{type:'weave:init', data, theme:'light'|'dark', live:boolean}
 *          {type:'weave:update', data, live:boolean}
 *          {type:'weave:theme', theme}
 *          {type:'weave:dispose'}
 * 子 -> 父：{type:'weave:ready', version}
 *          {type:'weave:event', event:'select-agent'|'seek'|'mode'|'error', payload}
 *
 * 设计约束：
 *  - 所有 DOM/存储访问都在 sandbox（无 allow-same-origin）下可用，不依赖 localStorage；
 *  - 首次 weave:init 之前只显示中性占位，不渲染任何会话数据；
 *  - 错误尽力转发给父视图，避免静默失败。
 * ========================================================================== */
(function () {
  "use strict";

  var VERSION = (typeof window.WEAVE_EMBED_VERSION === "string") ? window.WEAVE_EMBED_VERSION : "weave-embed/dev";
  var parentWin = (window.parent && window.parent !== window) ? window.parent : null;
  var body = document.body;
  /* [diagnostic] 错误环形缓冲：便于父视图 / 自测读取（不参与协议） */
  var errorLog = [];
  window.__WEAVE_ERRORS__ = errorLog;

  var initialized = false;
  var disposed = false;
  var liveMode = false
  var lastDataSig = null

  /* Structural signature: skip rebuilds when an update carries no visible change. */
  function dataSignature(data) {
    var meta = data.meta || {}
    var agents = Array.isArray(data.agents) ? data.agents : []
    var events = Array.isArray(data.events) ? data.events : []
    var tasks = Array.isArray(data.tasks) ? data.tasks : []
    var tail = events.slice(-4).map(function (e) {
      return [e.seq, e.time, e.endTime || 0, e.kind || ""].join(":")
    }).join(",")
    var agentSig = agents.map(function (a) {
      var work = Array.isArray(a.work) ? a.work : []
      var w = work.length ? work[work.length - 1] : null
      return [a.id, a.state || "", work.length, w ? (w.s + "-" + w.e + "-" + (w.label || "")) : ""].join(":")
    }).join(",")
    var taskSig = tasks.map(function (t) {
      return [t.id, t.status || "", t.start, t.end, t.owner || ""].join(":")
    }).join(",")
    var tokenSegs = meta.tokens && meta.tokens.segments ? meta.tokens.segments : {}
    var tokenSum = 0
    Object.keys(tokenSegs).forEach(function (key) {
      var arr = tokenSegs[key]
      if (!Array.isArray(arr)) return
      for (var i = 0; i < arr.length; i++) {
        var value = Number(arr[i])
        if (Number.isFinite(value) && value > 0) tokenSum += value
      }
    })
    var last = events.length ? events[events.length - 1] : null
    return [meta.runId, meta.goal, meta.duration, meta.playbackSeconds, agents.length, events.length, last ? last.time : 0, tail, agentSig, taskSig, tokenSum].join("|")
  };
  var lastEmitted = { selected: null, t: null };
  var lastModeEmit = null;
  var liveTimer = null;
  var liveBar = null;
  var pendingInitTimer = null;

  var ac = (typeof AbortController === "function") ? new AbortController() : null;
  function listen(target, type, fn, opts) {
    if (!target) return;
    var o = opts ? Object.assign({}, opts) : {};
    if (ac && !o.signal) o.signal = ac.signal;
    try { target.addEventListener(type, fn, o); } catch (e) { /* 忽略不支持 signal 的旧环境 */ }
  }

  var placeholder = document.getElementById("weavePlaceholder");
  var historyButton = placeholder ? placeholder.querySelector(".wp-history") : null;
  var historyStatus = placeholder ? placeholder.querySelector(".wp-history-status") : null;
  body.classList.add("weave-embed");

  /* Responsive panel drawers. Wide layouts keep the original three columns;
     constrained DSH windows can open tasks or dossier without losing the graph. */
  var panelNav = null;
  var panelBackdrop = null;
  var openPanel = null;
  var panelTrigger = null;

  function updatePanelButtons() {
    if (!panelNav) return;
    var buttons = panelNav.querySelectorAll("button[data-weave-panel]");
    for (var i = 0; i < buttons.length; i++) {
      var active = buttons[i].getAttribute("data-weave-panel") === openPanel;
      buttons[i].setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function closePanel(restoreFocus) {
    if (!openPanel) return;
    body.classList.remove("weave-show-left", "weave-show-right");
    openPanel = null;
    if (panelBackdrop) panelBackdrop.hidden = true;
    updatePanelButtons();
    if (restoreFocus && panelTrigger) {
      try { panelTrigger.focus(); } catch (e) {}
    }
  }

  function isPanelDrawer(name) {
    var w = window.innerWidth || 0;
    var h = window.innerHeight || 0;
    if (h <= 560) return true;
    if (name === "left") return w <= 1100;
    if (name === "right") return w <= 820;
    return false;
  }

  function syncPanelOnResize() {
    if (openPanel && !isPanelDrawer(openPanel)) closePanel(false);
  }

  function togglePanel(name, trigger) {
    if (openPanel === name) { closePanel(true); return; }
    closePanel(false);
    openPanel = name;
    panelTrigger = trigger || null;
    body.classList.remove("weave-show-left", "weave-show-right");
    body.classList.add(name === "left" ? "weave-show-left" : "weave-show-right");
    if (panelBackdrop) panelBackdrop.hidden = false;
    updatePanelButtons();
    var panelEl = document.getElementById(name === "left" ? "weaveRailLeft" : "weaveRailRight");
    if (panelEl) {
      if (!panelEl.hasAttribute("tabindex")) panelEl.setAttribute("tabindex", "-1");
      try { panelEl.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  function ensurePanelControls() {
    if (panelNav) return;
    var masthead = document.querySelector(".masthead");
    var transport = document.querySelector(".transport");
    var left = document.querySelector(".rail-left");
    var right = document.querySelector(".rail-right");
    if (!masthead || !transport || !left || !right) return;
    left.id = "weaveRailLeft";
    right.id = "weaveRailRight";
    panelNav = document.createElement("div");
    panelNav.className = "weave-panelnav";
    panelNav.setAttribute("role", "group");
    panelNav.setAttribute("aria-label", "打开观测面板");
    panelNav.innerHTML =
      '<button type="button" data-weave-panel="left" aria-controls="weaveRailLeft" aria-pressed="false" title="打开运行与任务面板">' +
        '<svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg><span>任务</span>' +
      '</button>' +
      '<button type="button" data-weave-panel="right" aria-controls="weaveRailRight" aria-pressed="false" title="打开智能体与事件面板">' +
        '<svg class="icon" aria-hidden="true"><use href="#i-file"></use></svg><span>档案</span>' +
      '</button>';
    masthead.insertBefore(panelNav, transport);
    var buttons = panelNav.querySelectorAll("button[data-weave-panel]");
    for (var i = 0; i < buttons.length; i++) {
      listen(buttons[i], "click", function (event) {
        var button = event.currentTarget;
        togglePanel(button.getAttribute("data-weave-panel"), button);
      });
    }
    panelBackdrop = document.createElement("button");
    panelBackdrop.className = "weave-panel-backdrop";
    panelBackdrop.type = "button";
    panelBackdrop.hidden = true;
    panelBackdrop.setAttribute("aria-label", "关闭观测面板");
    var app = document.querySelector(".app");
    (app || body).appendChild(panelBackdrop);
    listen(panelBackdrop, "click", function () { closePanel(true); });
    listen(document, "keydown", function (event) {
      if (event.key === "Escape" && openPanel) {
        event.preventDefault();
        closePanel(true);
      }
    }, true);
  }

  function emit(event, payload) {
    if (!parentWin || disposed) return;
    try {
      parentWin.postMessage({ type: "weave:event", event: event, payload: payload || {} }, "*");
    } catch (e) { /* 父视图已销毁 */ }
  }

  function reportError(scope, err) {
    var message = (err && err.message) ? String(err.message) : String(err);
    var payload = { scope: scope, message: message };
    if (err && err.stack) payload.stack = String(err.stack).slice(0, 2000);
    if (errorLog.length < 50) errorLog.push(payload);
    try { console.error("[weave-embed] " + scope + ": " + message); } catch (e) {}
    emit("error", payload);
  }

  /* ---------------------------------------------------- local history load */
  function requestHistory() {
    if (!parentWin || disposed) return;
    if (historyButton) historyButton.disabled = true;
    if (historyStatus) {
      historyStatus.hidden = false;
      historyStatus.textContent = "正在读取本地历史…";
    }
    try {
      parentWin.postMessage({ type: "weave:request-history" }, "*");
    } catch (e) {
      reportError("history-request", e);
    }
  }

  function showHistoryStatus(text, failed) {
    if (!historyStatus) return;
    historyStatus.hidden = false;
    historyStatus.textContent = String(text == null ? "" : text);
    if (failed && historyButton) historyButton.disabled = false;
  }

  /* ---------------------------------------------------------------- theme */
  function setTheme(theme) {
    try {
      if (window.WeaveLive && window.WeaveLive.setTheme) window.WeaveLive.setTheme(theme);
    } catch (e) { reportError("theme", e); }
  }

  /* ---------------------------------------------------------- live chrome */
  function ensureLiveBar() {
    if (liveBar || !parentWin) return liveBar;
    liveBar = document.createElement("div");
    liveBar.className = "weave-livebar";
    liveBar.hidden = true;
    liveBar.innerHTML =
      '<span class="weave-livebadge"><i class="weave-livedot" aria-hidden="true"></i><span class="weave-livebadge-text">直播跟随</span></span>' +
      '<button class="weave-livejump" type="button" hidden>回到最新</button>';
    var liveHost = document.querySelector(".mast-run") || body;
    liveHost.appendChild(liveBar);
    var jump = liveBar.querySelector(".weave-livejump");
    if (jump) {
      listen(jump, "click", function () {
        try {
          liveMode = true;
          if (window.WeaveLive && window.WeaveLive.setLive) window.WeaveLive.setLive(true);
          if (lastModeEmit !== liveMode) { lastModeEmit = liveMode; emit("mode", { live: true }); }
          var st = window.WeaveLive.getState();
          window.WeaveLive.seek(st.duration);
          emit("seek", { t: st.duration, duration: st.duration, live: true, source: "live-jump" });
          lastEmitted.t = st.duration;
          updateLiveChrome();
        } catch (e) { reportError("live-jump", e); }
      });
    }
    return liveBar;
  }

  function updateLiveChrome() {
    if (!parentWin) return;
    ensureLiveBar();
    if (!liveBar) return;
    // Keep the bar in replay mode too: it is the only way back to live after a
    // scrub (the host deliberately stops echoing live once the user seeks).
    if (!initialized) { liveBar.hidden = true; return; }
    liveBar.hidden = false;
    try {
      var st = window.WeaveLive.getState();
      var behind = st.t < st.duration - 0.75;
      var badgeText = liveBar.querySelector(".weave-livebadge-text");
      var jump = liveBar.querySelector(".weave-livejump");
      if (badgeText) badgeText.textContent = behind ? "回看中" : (liveMode ? "直播跟随" : "回放");
      liveBar.classList.toggle("is-behind", !!behind || !liveMode);
      if (jump) jump.hidden = !(behind || !liveMode);
    } catch (e) { reportError("live-chrome", e); }
  }

  /* --------------------------------------------------------------- live */
  function applyLive(live) {
    liveMode = !!live;
    try {
      if (window.WeaveLive && window.WeaveLive.setLive) window.WeaveLive.setLive(liveMode);
    } catch (e) { reportError("live", e); }
    updateLiveChrome();
    if (lastModeEmit !== liveMode) {
      lastModeEmit = liveMode;
      emit("mode", { live: liveMode });
    }
  }

  /* -------------------------------------------------------------- boot UI */
  function finishBoot() {
    body.classList.remove("weave-booting");
    body.classList.add("weave-ready");
    if (placeholder) placeholder.setAttribute("hidden", "");
    try { window.dispatchEvent(new Event("weave:ready")); } catch (e) {}
  }

  /* ------------------------------------------------------------ user events */
  function snapshotUser(force) {
    if (!initialized || disposed) return;
    var st;
    try { st = window.WeaveLive.getState(); } catch (e) { return; }
    if (!st) return;
    if (st.selected && st.selected !== lastEmitted.selected) {
      lastEmitted.selected = st.selected;
      emit("select-agent", { agentId: st.selected });
    }
    var changed = lastEmitted.t === null || Math.abs(st.t - lastEmitted.t) > 0.4;
    if (changed || force) {
      // A user scrub behind the live edge leaves live follow immediately; the
      // parent will echo live:false on its next update so the runtime stops
      // pinning t to END on every refresh.
      if (liveMode && st.duration > 0 && st.t < st.duration - 0.75) {
        liveMode = false;
        try { window.WeaveLive.setLive(false); } catch (e) { reportError("user-seek-live", e); }
        if (lastModeEmit !== liveMode) {
          lastModeEmit = liveMode;
          emit("mode", { live: false, t: Math.round(st.t * 10) / 10, duration: st.duration });
        }
      }
      lastEmitted.t = st.t;
      emit("seek", { t: Math.round(st.t * 10) / 10, duration: st.duration, live: liveMode, source: "user" });
    }
  }

  function scheduleUserSnapshot() {
    if (!initialized || disposed) return;
    window.setTimeout(function () {
      try { snapshotUser(false); } catch (e) { reportError("user-event", e); }
    }, 0);
  }

  function within(target, selectors) {
    if (!target || !target.closest) return false;
    for (var i = 0; i < selectors.length; i++) {
      if (target.closest(selectors[i])) return true;
    }
    return false;
  }

  function bindUserEvents() {
    listen(document, "click", function (e) {
      if (within(e.target, [".node-btn", ".task-item", ".feed-item", ".lane-label", ".plate-btn"])) scheduleUserSnapshot();
    }, true);
    listen(document, "pointerup", function (e) {
      if (within(e.target, ["#laneTracks", "#wcTrack", "#stage", "#scrubInput"])) {
        window.setTimeout(function () { snapshotUser(true); }, 30);
      }
    }, true);
    listen(document, "keydown", function (e) {
      var key = e.key;
      if (key === " " || key === "Spacebar" || key === "ArrowLeft" || key === "ArrowRight" ||
          key === "Home" || key === "End" || key === "r" || key === "R" ||
          key === "f" || key === "F" || key === "g" || key === "G" ||
          key === "1" || key === "2" || key === "4") {
        window.setTimeout(function () { snapshotUser(true); }, 60);
      }
    }, true);
  }

  /* ------------------------------------------------------------- messages */
  function handleData(msg, isInit) {
    var data = msg.data;
    if (!data || typeof data !== "object" || !data.meta || typeof data.meta !== "object") {
      emit("error", { scope: isInit ? "init" : "update", message: "消息缺少 data.meta，已忽略" });
      return;
    }
    if (typeof msg.theme === "string") setTheme(msg.theme);
    var wantLive = (typeof msg.live === "boolean") ? msg.live : liveMode;
    var modeChanged = wantLive !== liveMode;
    var sig = dataSignature(data);
    if (!isInit && sig === lastDataSig && !modeChanged) return;
    lastDataSig = sig;
    liveMode = wantLive;
    try { window.WeaveLive.setLive(liveMode); } catch (e) { reportError("setLive", e); }

    if (isInit && initialized) {
      // Duplicate init frames (ready + onLoad + retry) must not rewind a live
      // view; the new data below is authoritative and reload keeps the playhead.
    }
    var st;
    try {
      st = window.WeaveLive.setData(data);
    } catch (e) {
      reportError(isInit ? "init" : "update", e);
      return;
    }
    if (!initialized) {
      initialized = true;
      finishBoot();
      if (pendingInitTimer) { window.clearTimeout(pendingInitTimer); pendingInitTimer = null; }
    }
    if (liveMode) {
      try { window.WeaveLive.setLive(true); } catch (e) { reportError("live-follow", e); }
    }
    lastEmitted.t = st ? st.t : null;
    lastEmitted.selected = st ? st.selected : null;
    updateLiveChrome();
    if (lastModeEmit !== liveMode) {
      lastModeEmit = liveMode;
      emit("mode", { live: liveMode, t: st ? st.t : 0, duration: st ? st.duration : 0 });
    }
    if (!liveTimer) {
      liveTimer = window.setInterval(updateLiveChrome, 400);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (pendingInitTimer) { window.clearTimeout(pendingInitTimer); pendingInitTimer = null; }
    if (liveTimer) { window.clearInterval(liveTimer); liveTimer = null; }
    if (ac) { try { ac.abort(); } catch (e) {} }
    if (liveBar && liveBar.parentNode) liveBar.parentNode.removeChild(liveBar);
    liveBar = null;
    try { window.WeaveLive.setLive(false); } catch (e) {}
    body.classList.add("weave-disposed");
    body.classList.add("weave-booting");
    if (placeholder) {
      placeholder.removeAttribute("hidden");
      var title = placeholder.querySelector(".wp-title");
      var sub = placeholder.querySelector(".wp-sub");
      if (title) title.textContent = "Weave";
      if (sub) sub.textContent = "视图已释放";
      if (historyButton) historyButton.disabled = false;
      if (historyStatus) { historyStatus.hidden = true; historyStatus.textContent = ""; }
    }
  }

  function onMessage(ev) {
    if (disposed) return;
    if (parentWin && ev.source !== parentWin) return;
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    try {
      if (msg.type === "weave:init") handleData(msg, true);
      else if (msg.type === "weave:update") handleData(msg, false);
      else if (msg.type === "weave:theme") setTheme(msg.theme);
      else if (msg.type === "weave:dispose") dispose();
      else if (msg.type === "weave:history-status") showHistoryStatus(msg.text, msg.failed === true);
    } catch (e) {
      reportError("message:" + msg.type, e);
    }
  }

  /* ------------------------------------------------------------ ready / init */
  function announceReady() {
    if (!parentWin) return;
    try {
      parentWin.postMessage({
        type: "weave:ready",
        version: VERSION,
        capabilities: ["setData", "setTheme", "setLive", "seek", "getState"]
      }, "*");
    } catch (e) { /* ignore */ }
  }

  /* 目标标题折叠：嵌入态默认收成单行摘要，点击「展开 / 收起」切换。 */
  function initHeadlineToggle() {
    var headline = document.querySelector(".headline");
    if (!headline || headline.getAttribute("data-toggle-ready") === "1") return;
    headline.setAttribute("data-toggle-ready", "1");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "headline-toggle";
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", "展开或收起完整目标");
    btn.textContent = "展开";
    btn.addEventListener("click", function () {
      var expanded = headline.classList.toggle("is-expanded");
      btn.setAttribute("aria-expanded", expanded ? "true" : "false");
      btn.textContent = expanded ? "收起" : "展开";
      try { window.dispatchEvent(new Event("resize")); } catch (e) { /* ignore */ }
    });
    headline.appendChild(btn);
  }

  function start() {
    listen(window, "message", onMessage);
    listen(window, "error", function (e) {
      reportError("window-error", e.error || e.message || "window error");
    });
    listen(window, "unhandledrejection", function (e) {
      reportError("unhandledrejection", e.reason);
    });
    ensurePanelControls();
    initHeadlineToggle();
    listen(window, "resize", syncPanelOnResize);
    bindUserEvents();
    listen(historyButton, "click", requestHistory);
    announceReady();
    /* 父视图可能尚未完成监听：稍后补发一次 ready（幂等） */
    pendingInitTimer = window.setTimeout(function () {
      pendingInitTimer = null;
      if (!initialized && !disposed) announceReady();
    }, 1500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }

  /* 调试入口（不参与协议） */
  window.__WEAVE_ADAPTER__ = {
    version: VERSION,
    state: function () {
      try { return window.WeaveLive.getState(); } catch (e) { return null; }
    }
  };
})();