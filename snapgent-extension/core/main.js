// SPDX-License-Identifier: GPL-3.0-or-later
// core/main.js - the provider-agnostic agentic loop, UI and session state.
// Drives any AI chat site through the ZSProvider interface (providers/*.js):
// waits for the model's reply, parses snapgentV3 commands (ZSParse), asks the
// background worker to execute them on the Roblox MCP bridge, and feeds the
// result back. Camouflages the system prompt ("Starting Up") and tool JSON
// behind animated chips, masks injected input, and exposes a Stop button.
// The model ALWAYS receives an output.
//
// This file must NEVER touch the host site's DOM directly - everything
// site-specific goes through P (the provider). Our OWN UI (panel, chips,
// banners…) is plain DOM we create ourselves and is allowed here.

(() => {
  "use strict";
  const P = ZSProvider;
  if (!P || (typeof P.isSupportedPage === "function" && !P.isSupportedPage())) return;
  const T = P.timings;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log("[snapgentV3]", ...a);
  // Reads the chat without searching the page again for every turn (core/look.js).
  const look = ZSLook.create(P);
  // What a turn says, without our card.
  const turnText = (item) => look.fact(item, "text", () => P.classifyText(item, ".zs-chip"));

  // ── Anti-bot mitigation (EXPERIMENTAL) ──────────────────────────────────
  // Suspected contributor to Arena's captcha: the agentic loop sends turns
  // back-to-back with near-zero, perfectly regular delay (~200ms settle),
  // which behavioral risk-scoring (reCAPTCHA/Cloudflare) can read as a bot
  // signal alongside the necessarily-synthetic input events. This adds a
  // small randomized human-reaction-time delay before each send.
  // REVERT: flip HUMANIZE_SEND to false - single toggle, no other changes needed.
  const HUMANIZE_SEND = false; // didn't prevent Arena's captcha (fires on turn 1 already) - revert
  const SEND_JITTER_MS = [400, 1400]; // [min, max] ms, randomized per send
  function jitterBeforeSend() {
    if (!HUMANIZE_SEND && P.id !== "deepseek") return Promise.resolve();
    const [lo, hi] = P.id === "deepseek" ? [1500, 4000] : SEND_JITTER_MS;
    return sleep(lo + Math.random() * (hi - lo));
  }

  // ── Diagnostics ───────────────────────────────────────────────────────────
  // Persistent, lightweight breadcrumb log of the agentic loop's key decisions
  // (sends, response kinds, tool start/end, resumes, stops). Read back from the
  // console (filter "[zs-diag]") or window.__zsDiag (also mirrored onto a hidden
  // DOM node for a main-world inspector). Each entry carries a turn snapshot.
  const ZS_DIAG_MAX = 300;
  const ZS_DIAG_STARTUP_MAX = 100;
  const _diagStartup = [];
  const _diagRuntime = [];
  const STARTUP_EVENT_RE = /^(?:init|boot|bootstrap|session|start|mode_ready|skills\.loaded|subagent\.selectMode|subagent\.start|selectMode|temp_chat|turn0|mtid|ack|aimode\.(?:init|boot|turn0|mtid|ack|session|start))(?:\.|$)/i;
  let _appStateReady = false;
  function isStartupDiagEvent(event) {
    const name = String(event || "");
    if (STARTUP_EVENT_RE.test(name)) return true;
    if (name === "tools.fetched" && (!_appStateReady || (!A.started && !A.running))) return true;
    return false;
  }
  function diag(event, data) {
    const snap = {
      ...P.snapshot(),
      gen: P.isGenerating(),
      run: _appStateReady ? A.running : false,
    };
    const e = {
      t: Date.now(), iso: new Date().toISOString().slice(11, 23), event,
      data: data || null, snap
    };
    if (isStartupDiagEvent(event)) {
      _diagStartup.push(e);
      if (_diagStartup.length > ZS_DIAG_STARTUP_MAX) _diagStartup.shift();
    } else {
      _diagRuntime.push(e);
      if (_diagRuntime.length > ZS_DIAG_MAX) _diagRuntime.shift();
    }
    const combined = _diagStartup.concat(_diagRuntime);
    Object.defineProperties(combined, {
      startup: { value: _diagStartup },
      runtime: { value: _diagRuntime },
    });
    try { console.log("[zs-diag]", e.iso, event, JSON.stringify({ ...data, ...snap })); } catch { }
    try {
      let n = document.getElementById("zs-diag-log");
      if (!n) { n = document.createElement("script"); n.type = "application/json"; n.id = "zs-diag-log"; (document.body || document.documentElement).appendChild(n); }
      if (n.dataset) {
        n.dataset.startupCount = String(_diagStartup.length);
        n.dataset.runtimeCount = String(_diagRuntime.length);
      }
      n.textContent = JSON.stringify(combined);
    } catch { }
    try { window.__zsDiag = combined; } catch { }
  }
  P.init({ diag });

  // ── [TRACE] Main-thread stall detector ─────────────────────────────────────
  // The reported bug ("tools spin 15-20s, the chip timer stops rising") can only
  // be a SYNCHRONOUS block of the page's main thread: an async bridge/network wait
  // yields, so the 200ms UI interval (and its chip timer) would keep ticking. This
  // fires every 250ms and, whenever the ACTUAL gap since the last tick is far more
  // than expected, logs the stall. A `stall.detected` with a big `ms` right when
  // the user sees the freeze = the smoking gun; correlate its timestamp with the
  // surrounding diag events (esp. code.snapAll / dom.read.slow) to see WHAT ran.
  {
    const EXPECT = 250, STALL = 800; // only log gaps beyond this many ms
    const isDocVisible = () => (
      typeof document === "undefined"
        ? true
        : (typeof document.visibilityState === "string"
          ? document.visibilityState === "visible"
          : !document.hidden)
    );
    let _lastTick = Date.now();
    let _wasHidden = !isDocVisible();
    const resetStallBaseline = () => {
      _lastTick = Date.now();
      _wasHidden = !isDocVisible();
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", resetStallBaseline);
    }
    setInterval(() => {
      if (!isDocVisible()) {
        _wasHidden = true;
        _lastTick = Date.now();
        return;
      }
      if (_wasHidden) {
        _wasHidden = false;
        _lastTick = Date.now();
        return;
      }
      const now = Date.now();
      const gap = now - _lastTick;
      _lastTick = now;
      if (gap > STALL) {
        diag("stall.detected", {
          ms: gap, overBy: gap - EXPECT,
          toolRunning: _appStateReady ? A.toolRunning : false,
          running: _appStateReady ? A.running : false,
          injecting: _appStateReady ? A.injecting : false
        });
      }
    }, EXPECT);
  }

  // GitHub releases page - where users download the Bridge + start.bat.
  const GITHUB_URL = "https://github.com/ihsanjr/snapgent-connector-fork";
  // AI chat sites snapgentV3 works on. Keep in sync with manifest.json
  // content_scripts and background.js PROVIDER_URLS when adding a provider.
  const AI_SITES = [
    { name: "DeepSeek", url: "https://chat.deepseek.com/" },
    { name: "ChatGPT", url: "https://chatgpt.com/" },
    { name: "Claude", url: "https://claude.ai/new" },
    { name: "Gemini", url: "https://gemini.google.com/app" },
    { name: "Google AI Mode", url: "https://www.google.com/ai" },
    { name: "Kimi", url: "https://www.kimi.ai/" },
    { name: "GLM", url: "https://chat.z.ai/" },
    { name: "Qwen", url: "https://chat.qwen.ai/" },
    { name: "Qwen Coder", url: "https://coder.qwen.ai/" },
    { name: "Arena", url: "https://arena.ai/text/direct" },
    { name: "Meta AI", url: "https://www.meta.ai/" },
    { name: "Ptero", url: "https://ptero.pro/" },
    { name: "Grok", url: "https://grok.com/" },
    { name: "Mistral", url: "https://chat.mistral.ai/code" },
  ];
  const TARGET_STORAGE_KEY = "zsSelectedMcpTarget";
  // Collapsed-status preference: the floating status card can be hidden, leaving
  // a small round button that brings it back. Persisted so a reload keeps
  // the user's choice instead of forcing the card back.
  const HUD_HIDDEN_KEY = "zsHudHidden";
  const QUEUE_COLLAPSED_KEY = "zsQueueCollapsed";

  // ── Background (multi-tab) sessions ─────────────────────────────────────
  // By default a session PARKS while its tab is hidden (see waitVisible): a
  // hidden tab has no layout, so the first reads after unhide can come back
  // stale and the agent loop must not act on them. That is the right default for
  // a single session, but it also means that with several chats open only ONE
  // of them can make progress - the others sit on "Paused · open this tab"
  // indefinitely (user-reported).
  //
  // Opting in lets a hidden tab keep its session alive. It is deliberately NOT
  // the default: reading a hidden tab is the stale-DOM case the parking was
  // built for, so it must be an explicit choice. Off = previous behaviour,
  // byte for byte.
  const BACKGROUND_SESSIONS_KEY = "zsBackgroundSessions";
  let backgroundSessions = false;
  const backgroundSessionsLoaded = new Promise((resolve) => {
    try {
      chrome.storage.local.get(BACKGROUND_SESSIONS_KEY, (result) => {
        const saved = result && result[BACKGROUND_SESSIONS_KEY];
        if (saved === true) backgroundSessions = true;
        resolve();
      });
    } catch (error) {
      console.warn("[snapgentV3] Could not load background-session setting:", error);
      resolve();
    }
  });
  // Awaitable so a session that starts right after load does not race the flag.
  async function backgroundSessionsReady() {
    await backgroundSessionsLoaded;
    return backgroundSessions;
  }
  // Writer for the flag: without this the setting could only be flipped by
  // hand-editing chrome.storage.local in DevTools, so the multi-tab feature was
  // unreachable for users. Kept in memory too, so a toggle takes effect on the
  // NEXT waitVisible() of a running session without a page reload.
  function setBackgroundSessions(on) {
    backgroundSessions = on === true;
    try { chrome.storage.local.set({ [BACKGROUND_SESSIONS_KEY]: backgroundSessions }); } catch { }
    return backgroundSessions;
  }

  // Opt-in: two soft notes when the agent is done or needs the user. Made with the
  // page's own audio, so it needs no permission and no file.
  const DONE_SOUND_KEY = "zsDoneSound";
  let doneSound = false;
  try {
    chrome.storage.local.get(DONE_SOUND_KEY, (r) => { doneSound = !!(r && r[DONE_SOUND_KEY] === true); });
  } catch { }
  function setDoneSound(on) {
    doneSound = on === true;
    try { chrome.storage.local.set({ [DONE_SOUND_KEY]: doneSound }); } catch { }
    if (doneSound) chime();
  }
  function chime() {
    if (!doneSound || typeof AudioContext !== "function") return;
    try {
      const audio = new AudioContext();
      [[660, 0], [880, 0.14]].forEach(([pitch, wait]) => {
        const note = audio.createOscillator(), level = audio.createGain();
        const t = audio.currentTime + wait;
        note.frequency.value = pitch;
        level.gain.setValueAtTime(0, t);
        level.gain.linearRampToValueAtTime(0.12, t + 0.02);
        level.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
        note.connect(level).connect(audio.destination);
        note.start(t);
        note.stop(t + 0.5);
      });
      setTimeout(() => { audio.close().catch(() => { }); }, 1200);
    } catch { /* no sound is no reason to stop */ }
  }

  // How an agent's chat looks. Each is a class on <html>, off until the user
  // turns it on; overlay.css does the rest.
  const DISPLAY = {
    compact: { key: "zsCompact", cls: "zs-compact", on: false },
    hideResults: { key: "zsHideResults", cls: "zs-hide-results", on: false },
  };
  function applyDisplay() {
    for (const d of Object.values(DISPLAY)) document.documentElement.classList.toggle(d.cls, d.on);
  }
  let shownAt = 0; // when something was last shown or hidden from this page
  function setDisplay(name, on) {
    DISPLAY[name].on = on === true;
    shownAt = Date.now();
    applyDisplay();
    try { chrome.storage.local.set({ [DISPLAY[name].key]: DISPLAY[name].on }); } catch { }
  }
  try {
    chrome.storage.local.get(Object.values(DISPLAY).map((d) => d.key), (r) => {
      for (const d of Object.values(DISPLAY)) d.on = !!(r && r[d.key] === true);
      applyDisplay();
    });
  } catch { }

  // Opt-in: execute a command block that turns up in an assistant reply while the
  // loop is idle. Replies written from the ChatGPT mobile app arrive through the
  // server-side conversation sync, so they never pass through the loop's "wait
  // for the reply I just sent" path and used to be read as plain text.
  const REMOTE_COMMANDS_KEY = "zsRemoteCommands";
  let remoteCommands = false;
  // Watchers that only need to work while the opt-in is on register here, so
  // turning the toggle off also stops their timers instead of leaving a poll
  // running for the life of the page.
  const remoteCommandListeners = [];
  function applyRemoteCommands(on) {
    remoteCommands = on === true;
    for (const fn of remoteCommandListeners) {
      try { fn(remoteCommands); } catch (error) { console.warn("[snapgentV3] remote-command listener failed:", error); }
    }
    return remoteCommands;
  }
  try {
    chrome.storage.local.get(REMOTE_COMMANDS_KEY, (result) => {
      if (result && result[REMOTE_COMMANDS_KEY] === true) applyRemoteCommands(true);
    });
  } catch (error) {
    console.warn("[snapgentV3] Could not load remote-command setting:", error);
  }
  function setRemoteCommands(on) {
    const value = applyRemoteCommands(on);
    try { chrome.storage.local.set({ [REMOTE_COMMANDS_KEY]: value }); } catch {}
    return value;
  }
  const TARGET_MIGRATED_KEY = "zsTargetMigratedV2";
  const SESSION_TARGETS_KEY = "zsSessionTargets";
  const SDD_SESSIONS_KEY = "zsSddSessions";
  const SESSION_CACHE_CAP = 300;
  let selectedTargetId = "auto";
  let sessionTargetsCache = {};
  let sddSessionsCache = {};
  function currentConvKey() {
    try { return (typeof P.conversationKey === "function" && P.conversationKey()) || ""; } catch { return ""; }
  }
  function capMapObj(obj, max = SESSION_CACHE_CAP) {
    const entries = Object.entries(obj || {});
    if (entries.length <= max) return obj || {};
    entries.sort((a, b) => ((Number(b[1] && b[1].updatedAt) || 0) - (Number(a[1] && a[1].updatedAt) || 0)));
    return Object.fromEntries(entries.slice(0, max));
  }
  function saveSessionTarget(st) {
    const key = currentConvKey();
    if (!key || !st) return;
    sessionTargetsCache = capMapObj({ ...sessionTargetsCache, [key]: { ...st, updatedAt: Date.now() } });
    try { chrome.storage.local.set({ [SESSION_TARGETS_KEY]: sessionTargetsCache }); } catch { }
  }
  function saveSddState(st) {
    const key = currentConvKey();
    if (typeof A !== "undefined") A.sddState = st || null;
    if (key) {
      const next = { ...sddSessionsCache };
      if (st) next[key] = st;
      else delete next[key];
      sddSessionsCache = capMapObj(next);
      try { chrome.storage.local.set({ [SDD_SESSIONS_KEY]: sddSessionsCache }); } catch { }
    }
    if (typeof ui !== "undefined" && ui.renderSddBar) ui.renderSddBar();
    if (typeof A !== "undefined" && A.taskId) {
      bg({
        type: "zs-task-update",
        task_id: A.taskId,
        resolved_target: formatResolvedTargetId(),
        sdd: st ? { slug: st.slug, stage: st.stage, draftVersion: st.draftVersion, specPath: st.specPath } : null,
      }).catch(() => { });
    }
  }
  try {
    chrome.storage.local.get([TARGET_STORAGE_KEY, TARGET_MIGRATED_KEY, SESSION_TARGETS_KEY, SDD_SESSIONS_KEY], (result) => {
      const r = result || {};
      if (r[SESSION_TARGETS_KEY] && typeof r[SESSION_TARGETS_KEY] === "object") {
        sessionTargetsCache = r[SESSION_TARGETS_KEY];
      }
      if (r[SDD_SESSIONS_KEY] && typeof r[SDD_SESSIONS_KEY] === "object") {
        sddSessionsCache = r[SDD_SESSIONS_KEY];
      }
      const key = currentConvKey();
      const migrated = !!r[TARGET_MIGRATED_KEY];
      const saved = r[TARGET_STORAGE_KEY];
      if (!migrated) {
        selectedTargetId = (!saved || saved === "none") ? "auto" : saved;
        try { chrome.storage.local.set({ [TARGET_MIGRATED_KEY]: true, [TARGET_STORAGE_KEY]: selectedTargetId }); } catch { }
      } else if (typeof saved === "string" && saved) {
        selectedTargetId = saved;
      } else {
        selectedTargetId = "auto";
      }
      if (typeof A !== "undefined" && key && sessionTargetsCache[key] && typeof ZSTarget !== "undefined") {
        A.targetState = ZSTarget.normalizeSessionState(sessionTargetsCache[key]);
      }
      if (typeof A !== "undefined" && key && sddSessionsCache[key]) {
        A.sddState = sddSessionsCache[key];
      }
      refreshActiveToolNames();
      if (typeof ui !== "undefined" && ui.setTarget) {
        ui.setTarget(selectedTargetId);
        if (ui.renderSddBar) ui.renderSddBar();
        bg({ type: "status" }).then((status) => status && ui.setStatus(status));
      }
    });
  } catch (error) {
    console.warn("[snapgentV3] Could not load selected MCP target:", error);
  }

  // ── MCP enable/disable toggles ──────────────────────────────────────────
  // Persisted map { serverId: boolean }. A server that was never toggled counts
  // as enabled. Disabled servers are hidden from the target dropdown AND are
  // filtered out of everything the AI reads (tool lists, list_mcp_servers,
  // list_commands) so their tool schemas never cost tokens.
  const MCP_ENABLED_KEY = "zsMcpEnabled";
  let mcpEnabled = {};
  try {
    chrome.storage.local.get(MCP_ENABLED_KEY, (result) => {
      const saved = result && result[MCP_ENABLED_KEY];
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        mcpEnabled = saved;
        if (typeof ui !== "undefined" && ui.setTarget) ui.setTarget(selectedTargetId);
      }
    });
  } catch (error) {
    console.warn("[snapgentV3] Could not load MCP toggles:", error);
  }
  function isMcpEnabled(id) {
    return mcpEnabled[id] !== false;
  }
  function setMcpEnabled(id, on) {
    mcpEnabled = { ...mcpEnabled, [id]: !!on };
    try { chrome.storage.local.set({ [MCP_ENABLED_KEY]: mcpEnabled }); } catch { }
  }

  const A = {
    running: false,
    targetState: null,
    pendingTargetDelta: "",
    badToolTargetStreak: 0,
    sddState: null,
    // The queue may send its next item only after a clean finish. Nothing has
    // failed before the first loop, so a message queued before Start goes out.
    queueClean: true,
    stop: false,
    // stopping: the user clicked Stop and we are winding the loop down. Set the
    // instant the button is clicked so the bar can show immediate "Stopping…"
    // feedback and keep the button steady (no flicker) until the loop's finally
    // clears it - the live generation signal toggles off/on as the loop drains,
    // which otherwise made the Stop button vanish then reappear.
    stopping: false,
    // held: a command is parked waiting for the scroll window to lapse (see
    // waitScrollWindow). The Stop control must stay visible while it is set:
    // scrollSuppressed() hides the button for the very same reason the command
    // is being held, so without this the user would have no way to cancel.
    held: false,
    // userStopped: the user deliberately halted generation - via our "■ Stop"
    // button OR the site's native stop. While set, the auto-resume watchdog
    // must NOT relaunch or re-run a tool from the halted turn.
    userStopped: false,
    // lastGenAt: timestamp of the last moment the site was actively generating.
    // The auto-resume watchdog only acts on a tool call from a RECENT live
    // generation - never on a historical turn rendered by opening/scrolling.
    lastGenAt: 0,
    started: false,
    starting: false,
    // The conversation a bootstrap belongs to + a generation counter. If the user
    // navigates to another chat mid/post-bootstrap, syncSessionState bumps the
    // counter (invalidating the in-flight startSession) and clears `starting`, so
    // the new chat shows its own state instead of a stale "Starting…".
    startingKey: null,
    startGen: 0,
    // The conversation a RUNNING loop is bound to. If the user opens a new, empty
    // chat via the site's own button, syncSessionState abandons the loop so the
    // fresh chat shows "Start", not a stale "Agent active".
    loopKey: null,
    // Identity of the assistant turn ALREADY present when the current session
    // started. A page reload can RESTORE an in-progress generation (e.g. an
    // execute_luau that was mid-stream in an A/B turn); that restored turn looks
    // like a fresh live tool finish to the auto-resume watchdog, which then ran it
    // into the NEW conversation the user had just opened (validated live, 2026-06).
    // autoResume never resumes the turn whose id matches this baseline.
    bootBaselineId: null,
    injecting: false,
    toolRunning: false,
    toolStart: 0,
    toolName: "",
    toolItem: null,
    toolArg: "",
    toolCard: null, // the step the running command belongs to (core/steps.js)
    waitsOk: false, // the running command waits for the user's approval
    // Per-run stats for the chip ("what did it do · ~N tok · 1.4s"). tokIn is the
    // streamed command text (what the model sent, sampled live as it streams);
    // chars/ms are measured around the bridge call itself. Advisory only: a
    // missing value just shortens the detail line.
    toolTokIn: 0,
    toolChars: 0,
    toolMs: 0,
    genTok: 0,
    toolList: [],
    toolNames: new Set(),
    // Successful tool calls since the last command-list reminder. DeepSeek (and
    // others) can drift away from the exact command names over a long session,
    // so we re-inject the list every REMIND_TOOLS_EVERY calls (see agentLoop).
    toolCallsSinceReminder: 0,
    // When the system prompt was last re-stated. Diagnostic only - whether one
    // is OWED is derived from the conversation itself, never from a counter
    // (see sinceLastSys / sysResendDue).
    sysResendAt: 0,
    // This page outlived its extension build - nothing works until a reload.
    // Latched (never cleared): the context cannot come back. See bg().
    staleExtension: false,
    bridge: { connected: false, mcpAlive: false, tools: 0 },
    // Images from the most recent tool result, stashed by runTool for the
    // upcoming submitAndGetBase/typeAndSend call to attach as the LAST step
    // before sending (see the comment in runTool's r.images branch).
    pendingImages: null,
    lastImages: null,
    handoffHome: null,
    relayLog: [],
    wentHome: false,
    // BARE names of tools observed to return images at least once this session.
    // For the KNOWN Roblox vision tool (screen_capture) toolCategory already
    // gives the "screen" chip optimistically at run time; a custom MCP tool's
    // name tells us nothing, so we can't predict it - but once we've SEEN it
    // return an image we can be optimistic on its NEXT call. Populated in the
    // agent loop's result branch when A.pendingImages lands.
    imageTools: new Set(),
    // The run in progress, { at, parked, steps, failed }, and how the last one
    // ended, { key, steps, failed, ms } (null unless it simply finished).
    run: null,
    done: null,
    // True while the loop is parked waiting for this tab to come back to the
    // foreground (see waitVisible/parkHidden). Drives the bar's "Paused" state.
    parked: false,
    // Timestamp of the last successful tool-catalogue refresh (see ensureTools).
    toolsAt: 0,
    // Active background subagent session state (non-null during runSubagentTask).
    subagent: null,
    // Last error metadata for pooled subagent fast-fail propagation.
    lastError: "",
    lastErrorCode: "",
    lastFastFailed: false,
  };
  _appStateReady = true;

  async function waitFor(pred, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (pred()) return true;
      await sleep(120);
    }
    return false;
  }

  // Park until the AI tab is the FOREGROUND tab of its window again (or the user
  // halts). Deliberately has NO time cap: a tab minimized/backgrounded for an
  // hour must resume cleanly, not silently time out into a "could not send /
  // not run" failure. (A plain waitFor with a finite timeout returned false on a
  // long minimize, which broke the send loop and ended the agent loop.) Returns
  // false ONLY if the user stopped while we were parked, so callers can break.
  // EVENT-DRIVEN, not polled. A chained setTimeout loop is subject to Chrome's
  // "intensive throttling": once a tab has been hidden >5 min, chained timers are
  // clamped to ONE tick per minute, so a sleep(300) poll could take up to a full
  // minute to notice the tab came back - the user sees the bar sit on "Paused"
  // long after they returned. visibilitychange fires immediately on unhide, so we
  // race it against a slow stop-poll (the stop path is not latency-critical).
  async function waitVisible() {
    if (!document.hidden || A.stop || A.subagent) return !A.stop;
    // Multi-tab opt-in: a hidden tab may keep working. Read the flag through the
    // awaitable so a session started immediately after load cannot race it.
    if (await backgroundSessionsReady()) {
      // Mark the state for the diagnostics only; never place a cover over a tab
      // the user cannot see anyway.
      diag("park.skipped.background", { configured: true });
      return !A.stop;
    }
    A.parked = true;
    const parkedAt = Date.now();
    try { ui.setStarting(); } catch { }
    try {
      await new Promise((resolve) => {
        const done = () => {
          document.removeEventListener("visibilitychange", onVis);
          clearInterval(iv);
          resolve();
        };
        const onVis = () => { if (!document.hidden) done(); };
        document.addEventListener("visibilitychange", onVis);
        // Safety net only: covers a stop click while parked, and the (unlikely)
        // case of a missed visibilitychange event.
        const iv = setInterval(() => { if (A.stop || !document.hidden) done(); }, 1000);
      });
    } finally {
      A.parked = false;
      if (A.run) A.run.parked += Date.now() - parkedAt;
      try { ui.setStarting(); } catch { }
    }
    return !A.stop;
  }

  // Park while the tab is hidden and report how long we were parked, so callers
  // can slide their timers forward by that amount. Without this, every deadline
  // inside waitForResponse (inactivity timeout, warm-up, text-stability) keeps
  // ticking while nothing can be read - which is what turned "user switched to
  // Studio for 5 minutes" into "No response from <site>, the loop has stopped"
  // and left the pending command showing a grey "not run".
  async function parkHidden() {
    if (!document.hidden || A.stop || A.subagent) return 0;
    const t0 = Date.now();
    await waitVisible();
    const parked = Date.now() - t0;
    diag("park.resumed", { parkedMs: parked });
    // Give the site a beat to repaint: a tab that was hidden has no layout, so
    // the first reads after unhide can come back stale/blank.
    if (!A.stop) await sleep(400);
    return parked;
  }

  // Submit `text` as a new turn, masking the input while we type. Returns the
  // assistant-item count BEFORE the reply (waitForResponse waits beyond it).
  // Snapshot the identity of the assistant turn present BEFORE we send. Paired
  // with waitForResponse, this lets "a new reply turn exists" be tested by node
  // identity rather than a raw count - the latter is unreliable on providers that
  // virtualize the message list, where the count stays flat as a new
  // turn appears and old ones detach. Captured at every send site (tool feedback,
  // user message, bootstrap). Providers without lastAssistantId fall back to count.
  function captureSendToken() {
    A.sendToken = P.lastAssistantId ? P.lastAssistantId() : undefined;
  }

  let _pendingTurnObserver = null;
  const _waitWakers = new Set();
  function clearPendingTurnObserver() {
    if (_pendingTurnObserver) {
      try { _pendingTurnObserver.uninstall(); } catch { }
      _pendingTurnObserver = null;
    }
  }
  function createTurnObserver(base) {
    let onSignalFn = null;
    const uninstall = typeof P.installCompletionObserver === "function"
      ? P.installCompletionObserver({
        base,
        isSubagent: Boolean(A.subagent),
        onSignal: (sig) => {
          if (typeof onSignalFn === "function") {
            try { onSignalFn(sig); } catch { }
          }
        },
      })
      : null;
    return {
      base,
      setOnSignal(fn) { onSignalFn = typeof fn === "function" ? fn : null; },
      uninstall() {
        onSignalFn = null;
        if (typeof uninstall === "function") {
          try { uninstall(); } catch { }
        }
      },
    };
  }

  async function submitAndGetBase(text, images) {
    captureSendToken();
    diag("send", { text: String(text).slice(0, 60), busy: P.isBusyNow() });
    A.injecting = true;
    ui.inputCover(true);
    clearPendingTurnObserver();
    let turnObs = null;
    let handoffToWait = false;
    try {
      // Quick 2-point settle: sample the previous response's stream length before
      // and after a 200ms yield. A one-shot React batch flush (the common case)
      // shows no second growth and costs only 200ms. A genuinely still-generating
      // stream shows growth → fall back to the full idle wait.
      const _settleItem = P.lastAssistant();
      const _settleLen0 = _settleItem ? P.streamLen(_settleItem) : 0;
      await sleep(200);
      if (_settleItem && _settleItem === P.lastAssistant() &&
        P.streamLen(_settleItem) > _settleLen0) {
        await waitFor(() => !P.isGenerating(), 4000);
      }
      const base = P.assistantCount();
      const preUser = P.userCount();
      // Arm the optimistic pre-hide for the result turn we're about to inject:
      // the very next NEW user turn is ours, so preHideWholeItems can mask it on
      // creation instead of waiting for its "Output of '…'" caption to render
      // (which lands a tick after the node - especially with an attached image -
      // and would otherwise flash the raw output for the 200/700ms until a sweep
      // nudge catches it). See preHideWholeItems.
      A.injectPreUser = preUser;
      A.injectHideUntil = Date.now() + 2500;
      // "Landed" = a new turn appeared in the DOM. In long chats, list
      // virtualisation can keep counts flat even when our message landed - the
      // textarea-cleared signal below is the primary fast gate.
      const landed = () => P.userCount() > preUser || P.assistantCount() > base;
      let submitWake = null;
      const wakeSubmit = () => {
        if (submitWake) {
          const fn = submitWake;
          submitWake = null;
          fn();
        }
      };
      const waitSubmitStep = (ms) => new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (submitWake === done) submitWake = null;
          resolve();
        };
        const timer = setTimeout(done, ms);
        submitWake = done;
      });
      turnObs = createTurnObserver(base);
      turnObs.setOnSignal(wakeSubmit);
      // CRITICAL: never type/send while the tab is HIDDEN. Background tabs throttle
      // rendering, which made the landed-check unreliable and caused the SAME
      // feedback to be sent several times. Send ONLY while visible.
      let tries = 0;
      let messageSent = false;
      const maxTries = Number.isInteger(P.sendRetryLimit) && P.sendRetryLimit > 0
        ? P.sendRetryLimit
        : 4;
      while (!messageSent && !landed() && tries < maxTries && !A.stop) {
        if (document.hidden && !A.subagent) {
          diag("send.waitVisible", { tries });
          if (!(await waitVisible()) || A.stop) break; // park (no cap) until foreground; break only on user stop
        }
        const preSig = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
        if (preSig && preSig.fastFailed) break;
        await jitterBeforeSend();
        diag("submit.typeAndSend", { hasImages: !!(images && images.length) });
        const typed = await P.typeAndSend(text, images);
        // The provider returns false when it could not get the text into the
        // composer at all (ChatGPT replaces the ProseMirror node on every
        // remount, so an editor handle captured a moment earlier is detached
        // and execCommand silently no-ops). The composer then reads EMPTY,
        // which the gate below used to count as "sent and cleared" - that is
        // the false positive that stranded Start on "Starting…" for minutes
        // with zero turns. Retry the send instead of believing it went out.
        if (typed === false) {
          diag("send.emptyComposer", { tries });
          tries++;
          await sleep(250 + tries * 250);
          if (A.stop) break;
          continue;
        }
        // Re-arm the pre-hide window NOW that typeAndSend has returned (the send
        // was just clicked, so our result turn is about to render). The initial
        // arm above can EXPIRE during an image upload - typeAndSend blocks ~3-6s
        // uploading the capture before the turn appears, past the 2.5s window - so
        // without this re-arm the raw "Output of…" + a still-loading (0-byte)
        // thumbnail flash for image feedbacks until a sweep chip lands. Safe: the
        // input is covered and the loop owns this send, so no user turn can slip
        // into the window, and the pre-hide is one-shot (consumes the first turn).
        A.injectHideUntil = Date.now() + 2500;
        // The site clears the textarea as soon as the send is accepted - faster
        // and more reliable than waiting for a DOM turn count change.
        const waitStart = Date.now();
        while (Date.now() - waitStart < 3500) {
          if (P.editorText().trim() === "") messageSent = true;
          const sig = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
          if ((sig && sig.fastFailed) || messageSent || landed()) break;
          await waitSubmitStep(120);
        }
        tries++;
        const postSig = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
        if (postSig && postSig.fastFailed) break;
      }
      if (messageSent) diag("send.cleared", { tries });
      const sigAfter = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
      if (sigAfter && sigAfter.fastFailed && sigAfter.errorCode) {
        A.lastErrorCode = sigAfter.errorCode;
        A.lastFastFailed = true;
        A.lastError = sigAfter.error || sigAfter.errorCode;
        if (A.subagent) {
          const err = new Error(A.lastError);
          err.errorCode = sigAfter.errorCode;
          err.fastFailed = true;
          throw err;
        }
      }
      // All retries exhausted with NO evidence the message landed (textarea never
      // cleared, no new turn). Silently returning here left the loop waiting for
      // a reply that will never come (~60s "empty" timeout) with zero explanation
      // - the reported "the tool result just never gets injected" symptom. Tell
      // the user what actually happened so they can nudge the conversation
      // themselves instead of watching a stuck bar.
      if (!messageSent && !landed() && !A.stop && !(sigAfter && sigAfter.fastFailed)) {
        diag("send.failed", { tries });
        if (A.subagent) {
          throw new Error("Subagent message could not be sent.");
        }
        ui.banner("warn", "Message could not be sent",
          `Send "continue" to resume.`);
      }
      _pendingTurnObserver = turnObs;
      handoffToWait = true;
      return base;
    } finally {
      if (!handoffToWait && turnObs) {
        try { turnObs.uninstall(); } catch { }
      }
      // During Starting Up / the agent loop, the bootstrap or loop owns the cover
      // for the whole phase, so don't lift it here between an injection and the
      // next waitForResponse - it stays up until the loop / bootstrap ends.
      if (!A.starting && !A.running) ui.inputCover(false);
      setTimeout(() => (A.injecting = false), 400);
      // Camouflage the turn we just injected without waiting on the rAF observer
      // (paused in a background tab). A couple of nudges cover the render.
      setTimeout(scheduleSweep, 200);
      setTimeout(scheduleSweep, 700);
    }
  }

  // ════════════════════════════════════════════════════════════════════════
  //  RESPONSE WATCHER  (generating-flag driven - robust to DOM churn)
  // ════════════════════════════════════════════════════════════════════════
  // Shared wording for the 2026-11 placeholder turn, used by both the Start flow
  // and agentLoop so the user sees one explanation, not two dialects.
  const FALLBACK_TURN_TEXT =
    "ChatGPT returned an empty placeholder reply for this conversation - open a new chat and Start again.";

  async function waitForResponse(base, opts = {}) {
    const parkedBeforeWait = Boolean(opts && opts.parkedBeforeWait);
    const resumedVisibleAt = Number((opts && opts.resumedVisibleAt) || 0);
    const t0 = Date.now();
    // INACTIVITY timeout (not total-elapsed): the loop only gives up after this
    // long with NO streaming AND no text change. lastActiveAt is refreshed every
    // tick the model is generating or the reply text grows, so an arbitrarily
    // LONG but still-active response never trips it (the old total-elapsed cap
    // wrongly fired "No response" while the model was still writing past 300s).
    const TIMEOUT = T.RESPONSE_TIMEOUT_MS;
    let lastActiveAt = Date.now();
    const STABLE_MS = T.STABLE_MS; // generating-flag stuck ON but text frozen → done
    let started = false, doneSince = 0, lastLimitScan = 0;
    let lastText = null, lastChangeAt = Date.now(), genFalseSince = 0;
    // ── DIAG: finalisation-latency instrumentation (multi_edit "slow" probe) ──
    // genOffFirstAt: the FIRST moment gen went false after streaming began (does
    // NOT reset on flicker, unlike genFalseSince). genFlickers: how many times gen
    // flipped back true after having been false - a high count means post-stop DOM
    // churn (or a wedged stop button) is what keeps the watcher alive. waitedBlock/
    // waitedFlicker: iterations spent waiting because effectiveBlock held vs because
    // gen was (re)true. These pinpoint which gate causes any tail latency.
    let genOffFirstAt = 0, genFlickers = 0, prevGen = null;
    let waitedBlock = 0, waitedFlicker = 0;
    const finalizeDiag = (kind) => {
      const now = Date.now();
      diag("stopGoneToResp", {
        kind,
        stopGoneToRespMs: genOffFirstAt ? now - genOffFirstAt : null,
        genStableForMs: genFalseSince ? now - genFalseSince : null,
        lastChangeAgoMs: now - lastChangeAt,
        genFlickers, waitedBlock, waitedFlicker,
        totalMs: now - t0,
      });
    };
    let preStartSilent = 0; // nothing produced AND not generating
    let empty200Base = 0;
    let curItem = null, sawContent = false, warmSince = 0; // per-turn "warming up"
    // Last NON-EMPTY reply read for the CURRENT turn. Sites re-render a turn's
    // subtree (React/Monaco churn) and a read can come back "" for a frame at
    // the exact moment the watcher finalizes - the turn then ended as
    // kind:"empty" even though a (possibly cut-off) command was sitting there a
    // tick earlier, leaving a DEAD turn: no parse_error feedback, and the
    // autoResume dedupe (zResume) blocks any later retry (validated live on a
    // Qwen post-stop regenerate, 2026-07). Classify on this fallback instead of
    // declaring empty. Reset whenever the turn NODE changes so a new turn can
    // never inherit the previous turn's text.
    let lastGoodReply = "";
    let reasonSince = 0; // reasoning written but no answer yet (loading phase)
    let noTurnSince = 0; // finalize attempted before this send's reply turn exists
    let unsettledSince = 0; // command-shaped reply whose read is not yet stable
    const WARMUP_MS = T.WARMUP_MS;
    const REASON_NOREPLY_MS = T.REASON_NOREPLY_MS;
    const NO_TURN_GRACE_MS = 30000;
    // Upper bound on holding off a parse verdict while a provider reports its
    // read is unsettled (Qwen A/B dual turn still landing). A genuinely stuck
    // read still resolves after this and is parsed as-is.
    const UNSETTLED_GRACE_MS = 8000;
    // Once the generating flag has been OFF this long, the model has clearly
    // stopped streaming - so an "open tool block" reading is a DOM-churn/parse
    // artifact, not live output, and must not keep the watcher waiting. Provider
    // -neutral: while a model is genuinely streaming, gen stays true and this is
    // never reached.
    const GEN_STOP_GRACE_MS = 2500;
    const EMPTY_200_GRACE_MS = 2500;
    const emptyGraceCutoff = Number(T && T.EMPTY_GRACE_MS) || EMPTY_200_GRACE_MS;

    let wakeResolve = null;
    const wake = () => {
      if (wakeResolve) {
        const fn = wakeResolve;
        wakeResolve = null;
        fn();
      }
    };
    const waitStep = (ms) => new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (wakeResolve === done) wakeResolve = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wakeResolve = done;
    });
    let turnObs = null;
    if (_pendingTurnObserver && _pendingTurnObserver.base === base) {
      turnObs = _pendingTurnObserver;
      _pendingTurnObserver = null;
      turnObs.setOnSignal(wake);
    } else {
      clearPendingTurnObserver();
      turnObs = createTurnObserver(base);
      turnObs.setOnSignal(wake);
    }
    const wakeOnDomMount = () => {
      if (started && sawContent) return;
      const sig = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
      if (sig && sig.fastFailed && sig.errorCode) { wake(); return; }
      if (!started && P.isGenerating()) { wake(); return; }
      const cur = P.readAssistant();
      const curTok = P.lastAssistantId ? P.lastAssistantId() : undefined;
      const isNew = (curTok !== undefined && curTok !== null)
        ? (curTok !== A.sendToken)
        : P.assistantCount() > base;
      const hasContent = !!(cur && ((cur.reply && cur.reply.length) || (cur.thinking && cur.thinking.length) ||
        (P.readGeneratedImages && P.readGeneratedImages().length)));
      if ((!started && isNew && hasContent) || (started && !sawContent && cur && (cur.item === curItem || isNew) && hasContent)) {
        wake();
      }
    };
    _waitWakers.add(wakeOnDomMount);

    try {
      while (Date.now() - lastActiveAt < TIMEOUT) {
        if (A.stop) return { kind: "stopped" };
        // SCROLL-AWAY RULE: while the user scrolls up, NOTHING is read or run.
        // Hold here (and keep the inactivity clock alive, since this is the user
        // browsing, not a stalled model) so no scroll-rendered history can be
        // interpreted as a fresh command. Resumes as soon as the gesture window
        // lapses; a genuine run that was already in flight is untouched.
        if (scrollSuppressed()) {
          lastActiveAt = Date.now();
          await waitStep(250);
          continue;
        }
        // NEVER let a deadline expire while the tab is in the background. A hidden
        // tab has no layout (innerText reads come back "", getBoundingClientRect is
        // 0x0) and Chrome throttles its timers, so every read here is unreliable -
        // and the site may legitimately keep streaming for as long as the user is
        // away in Studio. Park until the tab is foreground again, then slide EVERY
        // deadline forward by the time we were parked so nothing that was mid-flight
        // when the user switched away expires the moment they come back. This is the
        // fix for "I switched to Studio, came back and the command says 'not run'":
        // the loop used to burn its 5-minute inactivity budget off-screen, end with
        // "No response from <site>", and orphan the pending command.
        if (document.hidden && !A.stop && !A.subagent && !(await backgroundSessionsReady())) {
          const parked = await parkHidden();
          if (A.stop) return { kind: "stopped" };
          if (parked) {
            lastActiveAt += parked; lastChangeAt += parked;
            if (doneSince) doneSince += parked;
            if (genFalseSince) genFalseSince += parked;
            if (preStartSilent) preStartSilent += parked;
            if (warmSince) warmSince += parked;
            if (reasonSince) reasonSince += parked;
            if (noTurnSince) noTurnSince += parked;
            if (unsettledSince) unsettledSince += parked;
            if (genOffFirstAt) genOffFirstAt += parked;
            if (empty200Base) {
              empty200Base += parked;
            } else {
              const sigAfterPark = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
              if (sigAfterPark && sigAfterPark.done && sigAfterPark.httpStatus === 200) {
                empty200Base = Date.now();
              }
            }
          }
          continue; // re-read everything now that the tab has layout again
        }
        const turnSig = typeof P.getTurnSignal === "function" ? P.getTurnSignal() : null;
        if (turnSig && turnSig.fastFailed && turnSig.errorCode) {
          diag("response.fastFail", { errorCode: turnSig.errorCode, error: turnSig.error || "" });
          return {
            kind: "fast_fail",
            errorCode: turnSig.errorCode,
            fastFailed: true,
            error: turnSig.error || `Provider fast-failed (${turnSig.errorCode}).`,
          };
        }
        if (turnSig && turnSig.done && turnSig.httpStatus === 200) {
          if (!empty200Base) {
            const rawBase = turnSig.completedAt || Date.now();
            empty200Base = parkedBeforeWait
              ? Math.max(rawBase, resumedVisibleAt || Date.now())
              : rawBase;
          }
        } else {
          empty200Base = 0;
        }
        const gen = P.isGenerating();
        if (gen) lastActiveAt = Date.now(); // actively generating ⇒ never time out
        const d = P.readAssistant();
        const curTok = P.lastAssistantId ? P.lastAssistantId() : undefined;
        const newReply = (curTok !== undefined && curTok !== null)
          ? (curTok !== A.sendToken)
          : P.assistantCount() > base;

        // Track whether the CURRENT turn has produced anything. Reset when the
        // turn node changes (the PREVIOUS turn's content never counts).
        if (d.item !== curItem) { curItem = d.item; sawContent = false; warmSince = 0; lastGoodReply = ""; }
        if ((d.reply && d.reply.length) || (d.thinking && d.thinking.length)) sawContent = true;
        if (d.reply && d.reply.length) lastGoodReply = d.reply;

        if (!started) {
          // CRITICAL: a bare count increase is NOT enough - the empty turn
          // CONTAINER can appear seconds before the first token. Require actual
          // CONTENT (or the generating flag).
          const hasText = !!((d.reply && d.reply.length) || (d.thinking && d.thinking.length) || (P.readGeneratedImages && P.readGeneratedImages().length));
          if (gen || (newReply && hasText)) { started = true; }
          else {
            if (empty200Base && Date.now() - empty200Base > emptyGraceCutoff) {
              diag("response.fastFail", { errorCode: "empty_reply", branch: "preStart" });
              return {
                kind: "fast_fail",
                errorCode: "empty_reply",
                fastFailed: true,
                error: "Provider finished HTTP 200 without rendering a reply.",
              };
            }
            // The site can be slow to even CREATE the reply turn. Keep waiting -
            // only give up after a long fully-silent window.
            if (!preStartSilent) preStartSilent = Date.now();
            // diag: WHICH empty-branch fired matters - a dead post-regenerate turn
            // on Qwen kept ending "empty" with a complete command in the net tap,
            // and without the branch name the cause was unfindable from the log.
            if (Date.now() - preStartSilent > 60000) { diag("empty.why", { branch: "preStart", rep: (d.reply || "").length }); return { kind: "empty" }; }
            const emptyGraceMs = empty200Base
              ? Math.min(200, Math.max(20, (emptyGraceCutoff + 20) - (Date.now() - empty200Base)))
              : 200;
            await waitStep(emptyGraceMs);
            continue;
          }
        }

        const replyNorm = (d.reply || "").replace(/\s+/g, " ").trim();
        if (replyNorm !== lastText) { lastText = replyNorm; lastChangeAt = Date.now(); lastActiveAt = Date.now(); }
        if (gen) genFalseSince = 0; else if (!genFalseSince) genFalseSince = Date.now();
        if (started && !gen && !genOffFirstAt) genOffFirstAt = Date.now();
        if (prevGen === false && gen && genOffFirstAt) genFlickers++;
        prevGen = gen;

        if (Date.now() - lastLimitScan > 1000) {
          lastLimitScan = Date.now();
          const ctx = P.scanError();
          if (ctx) return { kind: "context_limit", detail: ctx };
        }

        const blockActive = ZSParse.hasOpenToolBlock(d.reply) && Date.now() - lastChangeAt < 15000;
        const genStopped = !gen && genFalseSince && Date.now() - genFalseSince > GEN_STOP_GRACE_MS;
        const effectiveBlock = blockActive && !genStopped;

        const stuckDone = started && d.reply && Date.now() - lastChangeAt > STABLE_MS &&
          !(gen && ZSParse.hasOpenToolBlock(d.reply));
        if ((gen || effectiveBlock) && !stuckDone) {
          if (genOffFirstAt) { if (gen) waitedFlicker++; else if (effectiveBlock) waitedBlock++; }
          doneSince = 0;
          await waitStep(160);
          continue;
        }
        if (stuckDone && gen) log("generating flag stuck - falling back to text stability");

        if (P.reliableCounts && !newReply) {
          if (!noTurnSince) noTurnSince = Date.now();
          const _waited = Date.now() - noTurnSince;
          if (_waited > 800 && (!A._noTurnLoggedAt || Date.now() - A._noTurnLoggedAt > 3000)) {
            A._noTurnLoggedAt = Date.now();
            diag("noTurnGrace.wait", {
              waitedMs: _waited,
              curTok: (P.lastAssistantId ? P.lastAssistantId() : undefined),
              sendToken: A.sendToken,
              assistantCount: P.assistantCount ? P.assistantCount() : undefined,
              base, gen, started, replyLen: (d.reply || "").length
            });
          }
          if (Date.now() - noTurnSince < NO_TURN_GRACE_MS) { await waitStep(200); continue; }
        } else {
          noTurnSince = 0;
          A._noTurnLoggedAt = 0;
        }

        const fastOffTabDone = Boolean(A.subagent && turnSig && turnSig.status === "complete" && d.reply && !gen);
        if (!doneSince) doneSince = Date.now();
        if (!fastOffTabDone && Date.now() - doneSince < 500) {  // 500ms settle – DOM is stable
          await waitStep(120);
          continue;
        }

        if (!sawContent) {
          try {
            const it = d && d.item;
            const marker = it && it.querySelector
              ? it.querySelector('[data-content-search-unit-key^="fallback-turn"]')
              : null;
            if (marker && !(d.reply || "").length) {
              if (!warmSince) warmSince = Date.now();
              if (Date.now() - warmSince > 2500) {
                diag("empty.why", { branch: "fallbackTurn", rep: 0 });
                return { kind: "fallback_turn" };
              }
              await waitStep(200);
              continue;
            }
          } catch { }
          if (empty200Base && Date.now() - empty200Base > emptyGraceCutoff) {
            diag("response.fastFail", { errorCode: "empty_reply", branch: "warmup" });
            return {
              kind: "fast_fail",
              errorCode: "empty_reply",
              fastFailed: true,
              error: "Provider finished HTTP 200 with empty DOM content.",
            };
          }
          if (!warmSince) warmSince = Date.now();
          if (Date.now() - warmSince < WARMUP_MS) {
            const warmGraceMs = empty200Base
              ? Math.min(200, Math.max(20, (emptyGraceCutoff + 20) - (Date.now() - empty200Base)))
              : 200;
            await waitStep(warmGraceMs);
            continue;
          }
          diag("empty.why", { branch: "warmup", rep: (d.reply || "").length, lastGood: lastGoodReply.length });
          return { kind: "empty" };
        }

        if (d.thinking && d.thinking.length && !(d.reply && d.reply.length) && !P.turnHalted(d.item)) {
          if (!reasonSince) reasonSince = Date.now();
          if (Date.now() - reasonSince < REASON_NOREPLY_MS) { await waitStep(200); continue; }
        } else {
          reasonSince = 0;
        }

        let r = d.reply;
        if (!r && lastGoodReply) { r = lastGoodReply; diag("reply.blankReadFallback", { len: r.length }); }
        if (r.length < 400 && P.isTooLongMsg(r)) return { kind: "too_long" };
        const cmdShaped = P.replyUnsettled && (
          ZSParse.hasToolSignature(r) ||
          (ZSParse.LUA_END_RE.test(r) && !ZSParse.LUA_START_RE.test(r)) ||
          (/"(?:datamodel_type|edits|old_string|new_string|file_path|target_file)"\s*:/.test(r) &&
            !/"command"\s*:/.test(r))
        );
        if (cmdShaped && P.replyUnsettled(d.item)) {
          if (!unsettledSince) unsettledSince = Date.now();
          if (Date.now() - unsettledSince < UNSETTLED_GRACE_MS) { await waitStep(250); continue; }
        } else {
          unsettledSince = 0;
        }
        if (P.isComparisonTurn && P.isComparisonTurn(d.item)) {
          if (P.isGenerating()) { await waitStep(250); continue; }   // both still writing
          if (P.resolveComparison && P.resolveComparison()) {
            diag("carousel.resolved");
            await waitStep(400); continue;                            // let it collapse, re-read
          }
          await waitStep(250); continue;                              // button not ready yet
        }
        if (ZSParse.hasToolSignature(r) && !(A.subagent && A.subagent.allowTools === false)) {
          const calls = ZSParse.parseToolCalls(r);
          if (calls.length) { finalizeDiag("tool"); return { kind: "tool", calls, item: d.item }; }
          if (P.findContinueBtn()) return { kind: "truncated", text: r, item: d.item };
          if (r.includes(ZSParse.START_M) || ZSParse.LUA_START_RE.test(r)) return { kind: "parse_error", reason: "malformed", raw: r, item: d.item };
          if (ZSParse.hasOpenToolBlock(r)) {
            const saved = ZSParse.salvageCutOff(r);
            if (saved) {
              diag("tool.salvaged", { name: saved.tool });
              finalizeDiag("tool");
              return { kind: "tool", calls: [saved], item: d.item };
            }
            return { kind: "parse_error", reason: "unclosed", raw: r, item: d.item };
          }
          const nm = ZSParse.toolNameFromText(r);
          if (nm && nm !== "command" && (A.toolNames.has(nm) || A.toolNames.has(bareToolName(nm)))) {
            return { kind: "parse_error", reason: "malformed", raw: r, item: d.item };
          }
        }
        if (!(A.subagent && A.subagent.allowTools === false)) {
          if (ZSParse.DSML_RE.test(r)) {
            diag("cmd.dsml", { len: r.length });
            return { kind: "parse_error", reason: "dsml", raw: r, item: d.item };
          }
          if (ZSParse.LUA_END_RE.test(r) && !ZSParse.LUA_START_RE.test(r) && !r.includes(ZSParse.START_M)) {
            return { kind: "parse_error", reason: "luaOpener", raw: r, item: d.item };
          }
          if (/"(?:datamodel_type|edits|old_string|new_string|file_path|target_file)"\s*:/.test(r) &&
            !/"command"\s*:/.test(r)) {
            return { kind: "parse_error", reason: "envelope", raw: r, item: d.item };
          }
          const wrongKey = /"(?:toolName|tool_name|tool|name|function|action)"\s*:\s*"([A-Za-z0-9_.\/-]+)"/.exec(r);
          if (wrongKey && !/"command"\s*:/.test(r)) {
            const wk = wrongKey[1];
            const hit = knownTool(wk);
            diag("cmd.wrongKey", { name: wk, known: hit, catalogue: A.toolNames.size });
            if (hit) return { kind: "parse_error", reason: "toolKey", raw: r, item: d.item };
          }
          // Gemini sometimes falls back to its own native tool_code / default_api
          // call syntax (e.g. `call:default_api:read_file{...}` or
          // `default_api.read_file(...)`) instead of {"command": ..., "params": ...}.
          // Only lines that START with a native call count (prose such as
          // "Please call:read_file{x}" is ignored), and every match on the line is
          // checked so an unknown tool first does not hide a real one later.
          if (!/"command"\s*:/.test(r)) {
            const nativeLineRe =
              /^[ \t]*(?:```[^\n]*[ \t]*)?(?:call:(?:default_api:)?[A-Za-z0-9_.\/-]+\s*\{|default_api\.[A-Za-z0-9_]+\s*\()/;
            const nativeCallRe =
              /\bcall:(?:default_api:)?([A-Za-z0-9_.\/-]+)\s*\{|\bdefault_api\.([A-Za-z0-9_]+)\s*\(/g;
            for (const line of r.split(/\r?\n/)) {
              if (!nativeLineRe.test(line)) continue;
              nativeCallRe.lastIndex = 0;
              let m;
              while ((m = nativeCallRe.exec(line)) !== null) {
                const nk = m[1] || m[2];
                const hit = knownTool(nk);
                diag("cmd.nativeCall", { name: nk, known: hit, catalogue: A.toolNames.size });
                if (hit) return { kind: "parse_error", reason: "nativeCall", raw: r, item: d.item };
              }
            }
          }
          // NOTE: a site "server busy / something went wrong" notice is deliberately
          // NOT special-cased: it falls through to kind:"text" and ends the loop as a
          // final answer, so the model's own "try again" prose cannot cause a loop.
        }
        const genImages = [];
        if (P.readGeneratedImages) {
          for (const g of P.readGeneratedImages()) {
            const f = await P.fetchGeneratedImage(g.src);
            if (f.ok) genImages.push({ mimeType: f.mimeType, data: f.dataUrl.split(",")[1] });
          }
        }
        if (P.findContinueBtn()) return { kind: "truncated", text: r, item: d.item };
        if (r === "" && !genImages.length) { diag("empty.why", { branch: "finalBlank" }); return { kind: "empty" }; }
        return { kind: "text", text: r, images: genImages };
      }
      return { kind: "timeout" };
    } finally {
      _waitWakers.delete(wakeOnDomMount);
      if (turnObs) {
        try { turnObs.uninstall(); } catch { }
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════
  //  TOOL EXECUTION  (always returns a feedback string for the model)
  // ════════════════════════════════════════════════════════════════════════
  // An ORPHANED content script: the extension was reloaded, updated or disabled
  // while this page stayed open, so the script still running here belongs to a
  // version of the extension that no longer exists. Chrome tears down its
  // messaging port, and every chrome.runtime call then fails INSTANTLY with
  // "Extension context invalidated".
  //
  // This must be told apart from a real bridge outage. They are opposite
  // problems with opposite fixes: a bridge outage is fixed by start.bat and
  // resolves itself, while this one can ONLY be fixed by reloading the page and
  // never recovers on its own. Lumping them together (the old behaviour) told
  // the model "the local snapgentV3 bridge is unreachable", which sent the user
  // to check a bridge that was perfectly healthy. Diagnosed 2026-08-14 by the
  // giveaway timing: a genuine outage takes 8s (background.js `send` waits via
  // waitForConnection first), an invalidated context comes back in ~1ms.
  //
  // Every user meets this eventually - Chrome auto-updates extensions under
  // open tabs - so it is worth its own message.
  const isContextInvalidated = (m) =>
    /Extension context invalidated|Receiving end does not exist|message port closed/i.test(m || "");

  function bg(msg) {
    return new Promise((resolve) => {
      const fail = (m) => resolve({
        ok: false,
        kind: isContextInvalidated(m) ? "stale-extension" : "disconnected",
        error: m,
      });
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) fail(chrome.runtime.lastError.message);
          else resolve(resp || { ok: false, kind: "disconnected", error: "no response from background" });
        });
      } catch (e) {
        fail(String(e && e.message || e));
      }
    });
  }

  // 'subagent' is always blocked (long-running, hangs the loop). 'screen_capture'
  // is only blocked on providers whose underlying model can't see images
  // (P.supportsVision === false) - see providers/*.js for the per-site flag.
  // Both are filtered out of the advertised command list AND refused in runTool.
  // Addon servers (Blender, Sketchfab, ...) can ALSO ship an image-returning
  // tool under any name we don't know in advance - rather than guess names,
  // any tool result carrying images is caught generically at the point results
  // are handled (see the `r.images.length` branch) and turned into a plain
  // error on non-vision providers, so nothing needs to be predicted here.
  const ALWAYS_BLOCKED_TOOLS = new Set(["subagent"]);
  const VISION_TOOLS = new Set(["screen_capture"]);
  const bareToolName = (name) => (name && name.includes("/") ? name.split("/").pop() : name) || "";
  // Is `name` a tool we actually have? The bridge ADVERTISES names that may carry
  // a per-server prefix when two MCP servers expose the same tool (see
  // list_tools in bridge.py), while the model always writes the bare name - so a
  // plain `A.toolNames.has(bare)` misses, and so does bareToolName(bare), which
  // cannot re-add a prefix it never had. Compare bare-to-bare in BOTH directions.
  const bareKey = (n) => String(n || "").split("/").pop().split(".").pop();
  function knownTool(name) {
    if (!name || !A.toolNames.size) return false;
    if (A.toolNames.has(name) || A.toolNames.has(bareToolName(name))) return true;
    const b = bareKey(name);
    for (const t of A.toolNames) if (bareKey(t) === b) return true;
    return false;
  }
  const isBlockedTool = (name) => {
    const bare = bareToolName(name);
    if (ALWAYS_BLOCKED_TOOLS.has(bare)) return true;
    if (VISION_TOOLS.has(bare) && !P.supportsVision) return true;
    return false;
  };

  // ── Learned image tools (reload-proof "screen" chip) ──────────────────────
  // The known Roblox vision tool (screen_capture) is themed "screen" by name via
  // ZS.toolCategory. A custom MCP tool's NAME reveals nothing, so we learn which
  // ones return images and persist that across reloads: with it, a revisited or
  // reloaded conversation still shows the image-capture chip (not the generic
  // wrench), and the NEXT call of a known image tool is optimistic from the start.
  // The marker below is the exact tail runTool appends to a feedback that carries
  // an image (see runTool's r.images branch) - the reload-proof signal, readable
  // straight from the injected result turn's text even when no loop is running.
  const IMAGE_FEEDBACK_RE = /image is attached to THIS message/i;
  function rememberImageTool(name) {
    const bare = bareToolName(name);
    if (!bare || A.imageTools.has(bare)) return;
    A.imageTools.add(bare);
    diag("imageTool.remember", { name: bare, total: A.imageTools.size });
    try { chrome.storage.local.set({ zsImageTools: [...A.imageTools].slice(-200) }); } catch { }
  }
  try {
    chrome.storage.local.get("zsImageTools", (r) => {
      if (r && Array.isArray(r.zsImageTools)) for (const n of r.zsImageTools) A.imageTools.add(n);
      diag("imageTool.loaded", { tools: [...A.imageTools] });
    });
  } catch { }

  // How long a fetched catalogue stays good enough to reuse without a round trip.
  const TOOLS_TTL_MS = 30000;

  function resolveCurrentTargetState(promptText = "", opts = {}) {
    const servers = (A.bridge && Array.isArray(A.bridge.servers)) ? A.bridge.servers : [];
    const existing = A.targetState || (currentConvKey() && sessionTargetsCache[currentConvKey()]) || null;
    if (typeof ZSTarget !== "undefined") {
      if (opts.slashTarget || promptText || !existing) {
        const baseSession = selectedTargetId === "auto"
          ? existing
          : { mode: selectedTargetId === "none" ? "none" : "pinned", primary: selectedTargetId, companion: null, lockedByUser: true };
        return ZSTarget.resolve({
          prompt: promptText,
          slashTarget: opts.slashTarget || null,
          sessionTarget: opts.forceAuto ? null : baseSession,
          servers,
          mcpEnabled,
          isSdd: !!(opts.isSdd || (A.sddState && A.sddState.active)),
        });
      }
      return ZSTarget.normalizeSessionState(existing) || ZSTarget.resolve({
        prompt: "", servers, mcpEnabled, isSdd: !!(A.sddState && A.sddState.active),
      });
    }
    const fallback = selectedTargetId === "auto" ? "vscode" : selectedTargetId;
    return { mode: selectedTargetId === "none" ? "none" : "pinned", primary: fallback, companion: null, pendingCompanion: null, projectRoot: null, reason: "", fallbackFrom: null, lockedByUser: selectedTargetId !== "auto", warning: "" };
  }

  function allowedTargets() {
    const st = A.targetState || resolveCurrentTargetState("");
    if (typeof ZSTarget !== "undefined") {
      return ZSTarget.allowedListFromState(st).filter((id) => isMcpEnabled(id));
    }
    return st && st.primary && st.primary !== "none" && isMcpEnabled(st.primary) ? [st.primary] : [];
  }

  function effectivePrimary() {
    const list = allowedTargets();
    if (list.length) return list[0];
    if (selectedTargetId && selectedTargetId !== "auto" && selectedTargetId !== "none") return selectedTargetId;
    return "none";
  }

  function formatResolvedTargetId() {
    const list = allowedTargets();
    return list.join("+") || "none";
  }

  function applyTargetSwitchNoReload(nextState, { persistDefault = false, announce = true } = {}) {
    const prev = A.targetState || { primary: effectivePrimary(), companion: null };
    A.targetState = nextState;
    A.badToolTargetStreak = 0;
    if (persistDefault) {
      selectedTargetId = nextState.mode === "none"
        ? "none"
        : (nextState.mode === "auto" ? "auto" : nextState.primary);
      try { chrome.storage.local.set({ [TARGET_STORAGE_KEY]: selectedTargetId }); } catch { }
    }
    saveSessionTarget(nextState);
    refreshActiveToolNames();
    if (ui.setTarget) ui.setTarget(selectedTargetId);
    if (A.started && announce && typeof ZSTarget !== "undefined") {
      const buildDelta = () => {
        const extra = allowedTargets().includes("files") && ZS.FILES_RULES ? ZS.FILES_RULES : "";
        return ZSTarget.buildSwitchDelta({
          prev,
          next: nextState,
          tools: activeTools(),
          extraRules: extra,
        });
      };
      A.pendingTargetDelta = buildDelta();
      ensureTools(true).then(() => {
        if (A.targetState === nextState && A.pendingTargetDelta) {
          A.pendingTargetDelta = buildDelta();
        }
      }).catch(() => { });
    }
    if (nextState.projectRoot && allowedTargets().some((id) => id === "vscode" || id === "antigravity" || id === "files")) {
      loadWorkspaceSkills().catch(() => { });
    }
    if (typeof ui !== "undefined" && ui.renderBar) ui.renderBar();
    if (A.taskId) {
      bg({ type: "zs-task-update", task_id: A.taskId, resolved_target: formatResolvedTargetId() }).catch(() => { });
    }
  }

  function activeTools() {
    const allowed = allowedTargets();
    if (!allowed.length) return [];
    const allowedSet = new Set(allowed);
    return A.toolList.filter((tool) => allowedSet.has(tool.server || "roblox"));
  }

  function refreshActiveToolNames() {
    A.toolNames = new Set(activeTools().map((tool) => tool.name));
  }

  // Refresh the tool catalogue - but never pay for it twice in a row.
  //
  // DEGRADED MODE (Roblox Studio closed, running on an addon server like Blender)
  // is where this used to hurt: a list_tools whose Roblox half is dead blocks the
  // bridge until it gives up, and the extension waited the FULL background timeout
  // for it. The boot sequence calls this three times in a row - startSession(),
  // then the model's list_commands, then list_mcp_servers - so the user watched
  // ~a minute of dead air with the model's reply already finished on screen
  // ("the first commands take forever even though the model clearly stopped
  // writing"). A short TTL collapses those three calls into one, and the caller
  // keeps the catalogue it already has instead of stalling for a fresh one.
  async function ensureTools(force) {
    if (selectedTargetId === "none" && !allowedTargets().length) return [];
    if (!force && A.toolList.length && Date.now() - A.toolsAt < TOOLS_TTL_MS) {
      diag("tools.cached", { age: Date.now() - A.toolsAt, n: A.toolList.length });
      return A.toolList;
    }
    const t0 = Date.now();
    const r = await bg({ type: "list_tools" });
    diag("tools.fetched", { ms: Date.now() - t0, n: (r && r.tools && r.tools.length) || 0 });
    if (r && r.tools && r.tools.length) {
      const tools = r.tools.filter((t) => !isBlockedTool(t.name));
      A.toolList = tools;
      refreshActiveToolNames();
      A.toolsAt = Date.now();
    }
    return A.toolList;
  }

  async function runTool(call, turn) {
    const name = call.tool;
    const args = call.arguments || {};
    // The bridge dedupes a re-rendered turn against the result it already produced,
    // so it needs to know WHICH turn this call belongs to: the same call in a later
    // turn is a legitimate repeat and must run for real.
    const turnKeyForCache = typeof turn === "string" && turn ? turn : undefined;
    if (!name) return ZS.FEEDBACK.parseError("malformed");
    const allowedNow = allowedTargets();
    const primaryNow = effectivePrimary();
    if (!allowedNow.length && name !== "request_target_switch") {
      return `ERROR: no MCP target is selected, so '${name}' was not run. Do NOT retry. Ask the user to select an MCP target in the snapgentV3 bar first.`;
    }
    // SCROLL-AWAY RULE (final choke point): while the user is scrolling up
    // through history nothing is executed - but the command is HELD, not
    // cancelled. It used to return "skipped: conversation scrolled up", which
    // dropped the call entirely: if the user happened to scroll just as a
    // command became ready, the model was told its work had not run and the
    // task stalled. The PR describes a hold, so wait the suppression window out
    // and then proceed. A Stop still wins, and the wait is bounded.
    if (scrollSuppressed()) {
      diag("tool.holdScrolling", { name });
      // Mark the hold so the busy surface keeps the Stop control visible while
      // we wait; scrollSuppressed() would otherwise hide it for the whole wait.
      A.held = true;
      renderBar();
      let waited = false;
      try {
        waited = await waitScrollWindow();
      } finally {
        A.held = false;
      }
      renderBar();
      if (!waited) {
        // Stopped by the user while parked - do not run the command.
        return "ERROR: the command was not run - stopped by the user.";
      }
      diag("tool.resumeAfterScroll", { name });
    }
    // ── Fast liveness probe ────────────────────────────────────────────────
    // A dead bridge used to cost the full tool budget before the loop learned it
    // was offline, so the chat felt far slower than on other providers for the
    // SAME work. A local bridge answers a ping in single-digit milliseconds when
    // the socket is WARM - but a COLD/reconnecting socket was measured at 4314ms,
    // so the budget must be generous (a false "offline" is far worse than a slow
    // probe) and one retry is allowed before giving up. The probe is paid only
    // when the cache is cold (>15s), so normal runs cost nothing.
    if (!A._bridgeProbeOkAt || Date.now() - A._bridgeProbeOkAt > 15000) {
      const probeOnce = (budget) => Promise.race([
        bg({ type: "ping" }),
        new Promise((res) => setTimeout(() => res({ ok: false, kind: "timeout" }), budget)),
      ]);
      let probe = await probeOnce(6000);
      let probeOk = probe && (probe.ok !== false) && probe.kind !== "disconnected" && probe.kind !== "timeout";
      if (!probeOk) {
        // One more chance: a socket that was mid-reconnect on the first attempt
        // is usually settled a couple of seconds later.
        probe = await probeOnce(8000);
        probeOk = probe && (probe.ok !== false) && probe.kind !== "disconnected" && probe.kind !== "timeout";
      }
      if (!probeOk) {
        diag("bridge.preflightFail", { name, kind: (probe && probe.kind) || "none" });
        A._bridgeProbeOkAt = 0;
        ui.banner("warn", "Bridge offline",
          "snapgentV3 bridge is unreachable - start it and keep the selected target app open.");
        return ZS.FEEDBACK.bridgeOffline;
      }
      A._bridgeProbeOkAt = Date.now();
    }
    // NEVER execute while the AI tab is backgrounded/minimized. This is the single
    // choke point for ALL execution (agentLoop's tool dispatch AND the bootstrap's
    // list_commands), so it closes the hole the loop-entry gate alone left open:
    // the tab is foreground when a cycle starts, the model then generates for
    // 30-120s, the user minimizes MID-generation, and waitForResponse returns a
    // tool call that fired into Studio off-screen (observed live: GLM minimized
    // still ran execute_luau). Parking here (no time cap) means the call runs the
    // moment the tab is foreground again, instead of being lost or run blind.
    if (document.hidden && !A.stop && !A.subagent) {
      diag("tool.waitVisible", { name });
      // Only reachable via a user Stop while parked; agentLoop's post-runTool
      // A.stop check breaks the loop and discards this, so it just needs to be
      // a non-crashing, clearly-labelled string.
      if (!(await waitVisible()) || A.stop) return "ERROR: the command was not run - stopped by the user.";
    }
    // Blocked commands: refuse up-front with a clear, tailored error so the
    // model abandons it and continues instead of wasting/hanging a turn.
    const bareName = bareToolName(name);
    if (isBlockedTool(name)) {
      if (VISION_TOOLS.has(bareName)) {
        return `ERROR: '${bareName}' is unavailable here - this assistant cannot see images. Do NOT call it again. Inspect the place programmatically instead (e.g. inspect_instance, get_studio_state, search_game_tree, script_read).`;
      }
      return `ERROR: the '${bareName}' command timed out and is unavailable in this environment. Do NOT call it again - complete the task yourself using the other commands (execute_luau, multi_edit, etc.).`;
    }
    // Virtual command: delegate an isolated subtask to a new background AI tab.
    if (bareName === "spawn_subagent") {
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) return "ERROR: 'spawn_subagent' requires a non-empty string 'task' parameter.";
      const provider = typeof args.provider === "string" && args.provider.trim()
        ? args.provider.trim().toLowerCase()
        : P.id;
      const subTarget = effectivePrimary();
      const res = await bg({
        type: "spawn_subagent",
        task,
        provider,
        model: typeof args.model === "string" ? args.model.trim() : undefined,
        fallback: args.fallback !== false,
        target_server: (subTarget && subTarget !== "auto" && subTarget !== "none") ? subTarget : "",
        auto_close: args.auto_close !== false,
        temporary: Boolean(args.temporary || args.auto_delete),
        timeout: typeof args.timeout === "number" ? args.timeout : 240000,
      });
      if (!res || !res.ok) {
        return `ERROR: Subagent failed - ${(res && res.error) || "unknown error"}`;
      }
      const outText = String(res.result || "").trim() || "(Subagent completed with no text output.)";
      const provLabel = res.model ? `${res.provider || provider}/${res.model}` : (res.provider || provider);
      return `Output of 'spawn_subagent' (${provLabel}):\n${outText}`;
    }
    // Virtual command: delegate multiple isolated subtasks in parallel across browser tabs.
    if (bareName === "spawn_subagents") {
      const tasks = Array.isArray(args.tasks) ? args.tasks : null;
      if (!tasks || tasks.length === 0) {
        return "ERROR: 'spawn_subagents' requires a non-empty 'tasks' array.";
      }
      const defaultProvider = typeof args.provider === "string" && args.provider.trim()
        ? args.provider.trim().toLowerCase()
        : P.id;
      const subTarget = effectivePrimary();
      const res = await bg({
        type: "spawn_subagents",
        tasks,
        provider: defaultProvider,
        model: typeof args.model === "string" ? args.model.trim() : undefined,
        fallback: args.fallback !== false,
        target_server: (subTarget && subTarget !== "auto" && subTarget !== "none") ? subTarget : "",
        auto_close: args.auto_close !== false,
        temporary: Boolean(args.temporary || args.auto_delete),
        timeout: typeof args.timeout === "number" ? args.timeout : 240000,
      });
      if (!res || !Array.isArray(res.results)) {
        return `ERROR: Parallel subagents failed - ${(res && res.error) || "unknown error"}`;
      }
      const sections = res.results.map((item) => {
        const provLabel = item.model ? `${item.provider || defaultProvider}/${item.model}` : (item.provider || defaultProvider);
        const label = `#${item.index + 1} [${provLabel}]`;
        if (!item.ok) return `${label}: ERROR - ${item.error || "unknown error"}`;
        const body = String(item.result || "").trim() || "(Subagent completed with no text output.)";
        return `${label}:\n${body}`;
      });
      return `Output of 'spawn_subagents' (${res.results.length} tasks, ${res.ok ? "all succeeded" : "partial/failed"}):\n\n${sections.join("\n\n---\n\n")}`;
    }
    // Virtual command: list the MCP server(s) snapgentV3 is currently connected
    // to, with each one's REAL per-server health (from the bridge, never the
    // merged tool count - a dead server must not borrow another's numbers).
    if (name === "request_target_switch") {
      const reqServer = String(args.server || "").trim().toLowerCase();
      const reqMode = args.mode === "replace_primary" ? "replace_primary" : "add_companion";
      const reqReason = String(args.reason || "Requested by the AI.").trim().slice(0, 200);
      if (!reqServer || !/^[a-z0-9_-]{1,40}$/.test(reqServer)) {
        return "ERROR: request_target_switch requires a valid server id.";
      }
      const knownServers = (A.bridge && Array.isArray(A.bridge.servers)) ? A.bridge.servers : [];
      if (!knownServers.some((sv) => sv && sv.id === reqServer)) {
        return `ERROR: server "${reqServer}" is not available on the bridge.`;
      }
      if (!isMcpEnabled(reqServer)) {
        return `ERROR: server "${reqServer}" is disabled in MCP settings.`;
      }
      // Security invariant: ALWAYS prompt the user with NO auto-approve countdown
      // (timeout=0) and never bypass even when approval_mode === "turbo".
      const title = reqMode === "replace_primary"
        ? `Switch MCP target to ${ui.getTargetName(reqServer)}?`
        : `Add ${ui.getTargetName(reqServer)} as companion target?`;
      const choice = await ui.actionBanner("info", title, reqReason, ["Switch", "Deny"], 0, "Deny");
      if (choice === "Deny" || !choice) {
        return `Target switch to "${reqServer}" was denied by the user. Continue using: ${allowedTargets().join(", ") || "none"}.`;
      }
      const cur = A.targetState || resolveCurrentTargetState("");
      const nextState = reqMode === "replace_primary"
        ? { ...cur, primary: reqServer, companion: null, lockedByUser: true, mode: "pinned", reason: `user:${reqServer}`, updatedAt: Date.now() }
        : { ...cur, companion: reqServer === cur.primary ? null : reqServer, pendingCompanion: null, reason: `${cur.reason || cur.primary}+${reqServer}`, updatedAt: Date.now() };
      applyTargetSwitchNoReload(nextState, { persistDefault: false, announce: false });
      await ensureTools(true);
      return `Target approved (${choice}): active target(s) are now ${allowedTargets().join(" + ")}. Call list_commands to inspect newly available tools.`;
    }
    if (name === "list_mcp_servers") {
      await ensureTools();
      const allowedSet = new Set(allowedTargets());
      const servers = ((A.bridge && A.bridge.servers) || [])
        .filter((sv) => allowedSet.has(sv.id) && isMcpEnabled(sv.id));
      const lines = servers.length
        ? servers.map((sv) => {
          const label = sv.id === "files"
            ? "My files (the user's files on this computer, no editor needed)"
            : sv.id === "vscode" ? "VS Code"
            : sv.id === "antigravity" ? "Antigravity IDE"
            : sv.id === "roblox" ? "Roblox Studio" : `${sv.id} (addon)`;
          return `- ${sv.id}: ${label} - ${sv.ready === false ? `not ready (${sv.reason || "offline"})` : (sv.alive ? `${sv.tools || 0} commands available` : "offline (no tools)")}`;
        })
        : allowedTargets().map((id) => `- ${id}: unknown (bridge did not report server health)`);
      return (
        `Output of 'list_mcp_servers':\n` +
        `Connected MCP servers (${lines.length}):\n${lines.join("\n")}\n` +
        `Use list_commands with a "server" param (one of the ids above) to see that server's exact commands. Without "server", list_commands defaults to "${effectivePrimary()}".`
      );
    }
    if (name === "list_commands" || name === "list_tools") {
      await ensureTools();
      const allowedList = allowedTargets();
      const target = (effectivePrimary() || "vscode").trim();
      const asked = typeof args.server === "string" ? args.server.trim() : "";
      if (asked && !allowedList.includes(asked)) {
        return `Output of '${name}':\nERROR: server "${asked}" is not available. Active session target(s): ${allowedList.join(", ")}. Call request_target_switch if you need another server.`;
      }
      const requested = asked || target;
      if (!isMcpEnabled(requested)) {
        return `Output of '${name}':\nERROR: MCP server "${requested}" is disabled by the user. Do NOT use it. Tell the user to enable it in the MCP settings if it is needed.`;
      }
      // The MCP proxy keeps advertising Roblox's catalogue even with no Studio
      // attached, so list_commands would hand back the full command list and read
      // as "Roblox is fine" - then every command silently fails. When Roblox is
      // actually unusable, short-circuit the DEFAULT (roblox) listing into a plain
      // "Roblox is down" note that points the model at the other server(s), so it
      // can keep working in degraded mode instead of firing dead Roblox commands.
      if (requested === "roblox") {
        const s = A.bridge || {};
        const srv = s.servers || [];
        const rbx = srv.find((x) => x.id === "roblox");
        const rbxAlive = rbx ? !!rbx.alive : (!!s.mcpAlive || srv.some((x) => x.alive));
        const rbxUsable = !!s.connected && rbxAlive && s.studio !== false;
        if (!rbxUsable) {
          // Isolation: never reveal other servers here.
          const otherStr = "Do NOT try other servers; wait for the user to fix the target or switch it in the snapgentV3 selector.";
          return `Output of '${name}':\nRoblox Studio is currently OFFLINE (closed, no place open, or its MCP server disabled), so its commands cannot run. This is an environment problem on the user's machine, not your mistake. Tell the user in one short sentence to open their place in Roblox Studio and enable its MCP server. ${otherStr}`;
        }
      }
      const known = new Set(A.toolList.map((t) => t.server).filter(Boolean));
      // Tools from a bridge that doesn't tag "server" yet (old version) have no
      // .server field at all - treat those as the primary server rather than
      // hiding everything.
      const scoped = A.toolList.filter((t) => (t.server || "roblox") === requested);
      if (!A.toolList.length) return `Output of '${name}':\nNo commands available - the bridge or selected MCP server may be offline.`;
      if (!scoped.length) {
        return `Output of '${name}':\nERROR: the selected server "${requested}" has no commands available (it may be offline). Do NOT try other servers; tell the user to check the target in the snapgentV3 selector.`;
      }
      const lines = scoped.map((t) => {
        const props = (t.inputSchema && t.inputSchema.properties) || {};
        const req = new Set((t.inputSchema && t.inputSchema.required) || []);
        // Two buckets: simple scalar params get packed onto ONE compact line;
        // params that need real explanation (array-of-object shape, or a long
        // description) keep their own line so nothing structurally important
        // gets flattened away (that per-item shape is what fixed "Unknown …
        // action: nil" bugs on user_keyboard_input/user_mouse_input).
        const compact = [];
        const detailed = [];
        for (const [k, v] of Object.entries(props)) {
          const items = v.items && typeof v.items === "object" ? v.items : null;
          const itemProps = items && items.properties;
          const mark = req.has(k) ? "" : "?";
          if (v.type === "array" && itemProps) {
            const itemReq = new Set(items.required || []);
            const fields = Object.entries(itemProps).map(([ik, iv]) => {
              const en = Array.isArray(iv.enum) && iv.enum.length <= 12 ? `(${iv.enum.join("|")})` : (iv.type || "any");
              return `${ik}${itemReq.has(ik) ? "" : "?"}:${en}`;
            });
            detailed.push(`    ${k}${mark}: array [each item: {${fields.join(", ")}}]${v.description ? " - " + v.description : ""}`);
          } else if (v.description && v.description.length > 45) {
            detailed.push(`    ${k}${mark}: ${v.type || "any"} - ${v.description}`);
          } else {
            const ty = Array.isArray(v.enum) && v.enum.length <= 8 ? `(${v.enum.join("|")})` : (v.type || "any");
            compact.push(`${k}${mark}:${ty}${v.description ? ` "${v.description}"` : ""}`);
          }
        }
        const paramLines = [compact.length ? `    ${compact.join(", ")}` : "", ...detailed].filter(Boolean).join("\n");
        // Tested usage note for the error-prone commands - kept full-length
        // (these are validated fixes for real bugs, not filler).
        const note = ZS.TOOL_NOTES[bareToolName(t.name)];
        const noteStr = note ? `\n    ⚠ ${note}` : "";
        return `${t.name}: ${(t.description || "").split("\n")[0]}${paramLines ? "\n" + paramLines : ""}${noteStr}`;
      });
      return `Output of '${name}':\n${requested} commands (${scoped.length}):\n\n${lines.join("\n\n")}`;
    }
    // Isolation: execution is hard-limited to the server selected in the dropdown.
    // 1) the selected target must be toggled on,
    // 2) an explicit "server/tool" prefix may only name the selected target,
    // 3) the tool must exist in the selected server's own catalogue (never skipped,
    //    even when that catalogue is empty).
    // The name sent to the bridge is NOT rewritten: the bridge only knows a "server/"
    // prefix for tools whose names collide across servers.
    // Hard code-enforced SDD write-lock / path-jail during spec & plan stages.
    if (A.sddState && A.sddState.active && typeof ZSSdd !== "undefined") {
      const gate = ZSSdd.checkToolAllowed(A.sddState, name, args);
      if (!gate.allowed) {
        diag("sdd.blocked", { tool: name, stage: A.sddState.stage, reason: gate.reason });
        return gate.feedback;
      }
    }
    const allowedExec = allowedTargets();
    if (!allowedExec.length) {
      return `ERROR: no enabled MCP server is active for this session, so '${name}' was not run. Do NOT retry.`;
    }
    if (name.includes("/") && !allowedExec.includes(name.split("/")[0])) {
      A.badToolTargetStreak = (A.badToolTargetStreak || 0) + 1;
      if (A.badToolTargetStreak >= 2 && typeof ZSTarget !== "undefined") {
        A.pendingTargetDelta = ZSTarget.buildSwitchDelta({
          prev: {},
          next: A.targetState || { primary: primaryNow },
          tools: activeTools(),
          fullReminder: true,
        });
      }
      return `ERROR: '${name}' was not run. Active session target(s): ${allowedExec.join(", ")}. Call request_target_switch if you need another server.`;
    }
    if (!A.toolNames.size) await ensureTools();
    if (!knownTool(name)) {
      A.badToolTargetStreak = (A.badToolTargetStreak || 0) + 1;
      if (A.badToolTargetStreak >= 2 && typeof ZSTarget !== "undefined") {
        A.pendingTargetDelta = ZSTarget.buildSwitchDelta({
          prev: {},
          next: A.targetState || { primary: primaryNow },
          tools: activeTools(),
          fullReminder: true,
        });
      }
      return ZS.FEEDBACK.unknownTool(name, [...A.toolNames]);
    }
    A.badToolTargetStreak = 0;
    // The Roblox MCP REQUIRES datamodel_type on execute_luau (enum Edit/Client/
    // Server). The ###LUA### parser already fills it in, but the model may also
    // write the JSON form without it - default to "Edit" so the call never
    // soft-fails with "datamodel_type is required".
    if (bareName === "execute_luau" && !args.datamodel_type) args.datamodel_type = "Edit";
    // The player-input tools only run against the Client datamodel (play mode) and
    // "Client" is the sole allowed value, so default it when the model omits it -
    // it can only be right. (It still needs the game RUNNING; that's documented.)
    if ((bareName === "user_keyboard_input" || bareName === "user_mouse_input") && !args.datamodel_type)
      args.datamodel_type = "Client";
    const timeout = name === "execute_luau" ? 20000 : 120000;
    // Hard watchdog: even if the background worker never answers, the loop
    // gets a definitive result and continues (includes up to 60s out-of-DOM approval wait).
    const hardCap = new Promise((res) =>
      setTimeout(() => res({ ok: false, kind: "timeout", error: "no response from the extension worker" }), timeout + 75000));
    // Stop watcher: a blocking tool (e.g. wait_job_finished) would otherwise keep
    // the loop awaiting the bridge for up to minutes, leaving the input locked and
    // the Stop button stuck. When the user halts (A.stop), abandon the wait within
    // ~150ms so the loop breaks and its finally unlocks everything. The in-flight
    // bridge call may still finish in the background; its result is just ignored.
    let stopTimer;
    const stopWatch = new Promise((res) => {
      stopTimer = setInterval(() => { if (A.stop) res({ ok: false, kind: "stopped" }); }, 150);
    });
    // Publish "still loading" frames while the bridge works. A long tool (a package
    // build, a big search) used to be completely invisible until it finished; now
    // `GET http://127.0.0.1:<PORT+1>/events` on the bridge streams these so the run
    // is observable while it happens. Advisory only: never awaited, never fatal.
    const callId = `tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const loadingAt = Date.now();
    const loadingTick = setInterval(() => {
      bg({
        type: "stream",
        // tok = the streamed command's token estimate so the bridge live view can
        // show "how much the model wrote" while the tool itself is still running.
        frame: { phase: "tool_loading", tool: name, id: callId, ms: Date.now() - loadingAt, tok: A.genTok || 0 },
      }).catch(() => {});
    }, 1000);
    bg({ type: "stream", frame: { phase: "tool_start", tool: name, id: callId, tok: A.genTok || 0 } }).catch(() => {});
    let r = await Promise.race([bg({ type: "call_tool", name, arguments: args, timeout, server: primaryNow, allowed_servers: allowedExec, turn: turnKeyForCache }), hardCap, stopWatch]);
    clearInterval(loadingTick);
    clearInterval(stopTimer);
    bg({
      type: "stream",
      frame: {
        phase: "tool_end", tool: name, id: callId, ms: Date.now() - loadingAt,
        ok: !!r && r.ok !== false,
        // Result size + token estimate, so the bridge view answers "how many
        // tokens did this call get" without reading the tool output.
        chars: (r && r.text ? r.text.length : 0),
        tok: Math.floor((r && r.text ? r.text.length : 0) / 4),
        tokIn: A.genTok || 0,
      },
    }).catch(() => {});
    if (r && r.kind === "stopped") return "(stopped by user)";
    if (!r) return ZS.FEEDBACK.bridgeOffline;
    // The MCP server answers SUCCESSFULLY (ok:true) when no Studio is attached
    // (Studio closed / no place / MCP option disabled) - with an explanatory
    // text instead of a result. Surface it as a proper environment ERROR so the
    // model stops and tells the user, instead of treating it as tool output.
    if (r.ok && allowedExec.includes("roblox") && /Unable to find an active Studio instance|previously active Studio has disconnected/i.test(r.text || "")) {
      ui.banner("warn", "Studio offline",
        "Open a place, enable MCP.");
      return ZS.FEEDBACK.studioOffline;
    }
    // The Roblox MCP reports missing/invalid required parameters as a SUCCESS
    // whose text is just the complaint (e.g. "datamodel_type is required").
    // Re-shape those into a real ERROR so the model corrects the call instead
    // of misreading it as tool output.
    if (r.ok && r.text && /^[\w .'"-]{0,60}\bis (required|not available|invalid)\b[\w .'"-]{0,80}$/i.test(r.text.trim())) {
      return `ERROR calling '${name}': ${r.text.trim()}.\nA required or invalid parameter - check the command's parameters with list_commands, fix the call and retry.`;
    }
    // The Roblox MCP also reports Luau PARSE/RUNTIME errors as a SUCCESS whose
    // text is the executor's own stack trace ("…ExecuteLuauTool:139: …
    // CommandExecution:54: <real error>" - validated live). Genuine script
    // output never contains those internal paths. Re-shape into a real ERROR so
    // the model gets the fix-it hints below and the chip settles red, not ✓
    // green - and strip the internal frames so only the useful part remains.
    if (r.ok && bareName === "execute_luau" && r.text &&
      /\b(?:ExecuteLuauTool|CommandExecution):\d+:/.test(r.text)) {
      r = { ok: false, error: r.text.replace(/^(?:\S*(?:ExecuteLuauTool|CommandExecution):\d+:\s*)+/, "").trim() || r.text };
    }
    if (r.ok && A.sddState && A.sddState.active && typeof ZSSdd !== "undefined" && ZSSdd.WRITE_TOOLS.has(bareName)) {
      const wrotePaths = (typeof ZSSdd.collectWritePaths === "function")
        ? ZSSdd.collectWritePaths(bareName, args)
        : [args.path || args.file_path || args.target_file || args.file].filter(Boolean);
      const normPaths = wrotePaths.map((p) => String(p || "").replace(/\\/g, "/").toLowerCase());
      const specSuffix = A.sddState.specPath ? A.sddState.specPath.replace(/\\/g, "/").toLowerCase() : "";
      const planSuffix = A.sddState.planPath ? A.sddState.planPath.replace(/\\/g, "/").toLowerCase() : "";
      if (specSuffix && normPaths.some((p) => p.endsWith(specSuffix)) &&
          (A.sddState.stage === ZSSdd.STAGES.DRAFT || A.sddState.stage === ZSSdd.STAGES.REVISION)) {
        saveSddState(ZSSdd.transition(A.sddState, "draft_written"));
      } else if (planSuffix && normPaths.some((p) => p.endsWith(planSuffix)) &&
          A.sddState.stage === ZSSdd.STAGES.PLAN) {
        saveSddState(ZSSdd.transition(A.sddState, "plan_written"));
      }
    }
    if (r.ok) {
      if (r.images && r.images.length && !P.supportsVision) {
        // Any tool from ANY connected server can turn out to return images -
        // we don't try to predict this from its name in advance. This is the
        // generic catch: whatever just ran, if it handed back images and this
        // provider's model can't see them, refuse cleanly instead of silently
        // attaching a file it will never actually process.
        return `ERROR: '${bareName}' returned an image, but this assistant cannot see images. Do NOT call it again. Use a different command to get the information as text instead.`;
      }
      if (r.images && r.images.length) {
        // Show the capture in a left-hand snapgentV3 popup (from the in-memory
        // base64 - simple and reliable on every site; no DOM-embedded preview).
        ui.showImages(r.images, name);
        // Do NOT attach the image here: submitAndGetBase/typeAndSend types the
        // feedback text into the editor LATER, and on providers whose editor is
        // rebuilt via select-all + insertText (e.g. Gemini's setEditorText),
        // that wipe severs the site's internal binding between "pending upload"
        // and "message being composed" - the file then sits in the composer
        // forever while only the text goes out (validated live: Gemini kept
        // the file attached+unsent across the whole turn). Stash the images and
        // let the provider attach them as the LAST step, right before the send
        // click, so nothing mutates the editor afterward.
        A.pendingImages = r.images;
        A.lastImages = r.images;
        diag("images.stashed", { count: r.images.length });
        const caption = r.text && r.text.trim()
          ? r.text.trim()
          : `${r.images.length} image(s) captured.`;
        return `Output of '${name}':\n${caption}\n(The image is attached to THIS message - you can see it directly. Analyse it and continue.)`;
      }
      const text = r.text && r.text.length ? r.text : "(tool returned an empty result)";
      return `Output of '${name}':\n${text}`;
    }
    if (r.kind === "emergency_stopped") {
      ui.banner("warn", "Emergency stop active", "Clear emergency stop in popup or Companion to run tools.");
      return `ERROR: ${r.error || "Emergency stop is active on the Sub-In Connect bridge."}`;
    }
    if (
      r.kind === "approval_denied" ||
      r.kind === "approval_timeout" ||
      r.kind === "no_approver_ui" ||
      r.kind === "approval_required" ||
      r.requires_approval
    ) {
      const targetLabel = `${r.server || selectedTargetId}/${r.tool || bareName}`;
      const [title, detail] =
        r.kind === "no_approver_ui"
          ? ["Nothing can approve this command", `${targetLabel} did not run. Press Auto pair in the Sub-In Connect popup, or open the companion in VS Code or Antigravity, and ask again.`]
          : r.kind === "approval_timeout"
            ? ["Nobody answered in time", `${targetLabel} did not run, because it was not approved.`]
            : r.kind === "approval_denied"
              ? ["Command declined", `${targetLabel} did not run.`]
              : ["This command needs your OK", `${targetLabel} did not run. Approve it in the popup or in the companion.`];
      ui.banner("warn", title, detail);
      return `ERROR: ${r.error || `Out-of-DOM approval was not granted for '${targetLabel}'. Do NOT repeat this call without asking the user first.`}`;
    }
    // Orphaned content script - a page reload is the only cure, so say exactly
    // that instead of blaming the bridge (see bg / isContextInvalidated).
    if (r.kind === "stale-extension") {
      ui.banner("warn", "Reload page",
        "Updated. Press F5.");
      diag("bridge.staleExtension", { name, error: r.error });
      return ZS.FEEDBACK.staleExtension;
    }
    if (r.kind === "disconnected") {
      // A socket that is mid-reconnect reports "disconnected" even though the
      // bridge is alive (measured: reconnect takes ~4.3s). Retry ONCE after a
      // short settle before declaring the bridge offline - a false "offline"
      // makes the model stop working and shows "tool failed" to the user.
      //
      // BUT only when the request provably never left. The rule lives in
      // ZSGuard so the tested logic IS the running logic: `sent === false` means
      // the bridge cannot have run it; `sent === true` may already have executed
      // write_file / run_command / git_commit. A reply WITHOUT the field (an
      // older bridge) is treated as unsafe for the same reason - re-sending a
      // write that did land is worse than reporting the ambiguity.
      if (!ZSGuard.mayRetryAfterDisconnect(r)) {
        diag("bridge.noRetryAfterSend", { name, sent: r.sent });
        ui.banner("warn", "Connection dropped",
          `The bridge stopped answering while '${name}' was in flight. It may already have run - check the result before repeating it.`);
        return ZSGuard.inFlightFailure(name);
      }
      diag("bridge.disconnectedRetry", { name });
      await new Promise((res) => setTimeout(res, 1200));
      const retry = await Promise.race([
        bg({ type: "call_tool", name, arguments: args, timeout, server: primaryNow, allowed_servers: allowedExec, turn: turnKeyForCache }),
        hardCap,
      ]);
      // The retry itself has to be judged by the same rule. A second attempt
      // that goes out and then drops must NOT be reported as "bridge offline":
      // the tool may have run, and the model would retry it again.
      if (retry && retry.kind === "disconnected" && !ZSGuard.mayRetryAfterDisconnect(retry)) {
        diag("bridge.noRetryAfterSend", { name, sent: retry.sent, attempt: 2 });
        ui.banner("warn", "Connection dropped",
          `The bridge stopped answering while '${name}' was in flight. It may already have run - check the result before repeating it.`);
        return ZSGuard.inFlightFailure(name);
      }
      if (retry && retry.kind !== "disconnected") {
        r = retry;
      } else {
        // Record WHY we are declaring the bridge offline. Every path (socket closed,
        // never opened, worker gave no answer) ends in the same message otherwise,
        // so an "unreachable while the bridge is open" report could not be traced.
        diag("bridge.offlineVerdict", {
          name,
          firstError: r && r.error,
          firstSent: r && r.sent,
          retryKind: retry ? retry.kind : null,
          retryError: retry ? retry.error : "no response",
          retrySent: retry ? retry.sent : null,
        });
        return ZS.FEEDBACK.bridgeOffline;
      }
    }
    if (r.kind === "timeout") {
      return `ERROR: tool '${name}' timed out after ${name === "execute_luau" ? 20 : 120}s.\n${r.error}\nTry a shorter/simpler call or check that the selected target app is open and responsive.`;
    }
    if (name === "execute_luau") {
      const err = r.error || "";
      // "Failed to parse command code" is StudioMCP's GENERIC parse rejection: an
      // empty/mis-marked block is only ONE of its causes. The others are ordinary
      // Luau syntax errors and - seen live on Meta AI 2026-08-13 - code that is
      // syntactically fine but too big for the parser: a `return 1+1+1+…` chain
      // ran at ~500 terms (1006 chars) and was rejected at ~1000 (2006 chars).
      // Telling the model its block was empty when we DID send it a full code
      // string sends it to fix something that isn't broken; it retries the same
      // payload and fails again (the reported spam of parse errors). Only give the
      // marker advice when the code we actually sent really was empty.
      const luaCode = args.code || "";
      const hint = err.includes("Failed to parse command code")
        ? !luaCode.trim()
          ? "Your code block was empty or the marker was wrong. Use exactly ###LUA### (three hashes) - never ###LUA---. The code must be between ###LUA### and ###END_LUA###."
          : `Roblox refused to PARSE the code (${luaCode.length} chars sent, so it was not empty). Either the Luau syntax is invalid, or the code is too large/complex for the parser - a single huge expression or a very long script can be rejected outright. Check the syntax first; if it looks correct, split the work into several smaller calls.`
        : err.includes("attempt to") || err.includes("nil value")
          ? "Lua runtime error. Check that the API you are calling exists (use game:GetService() to access services). Make sure you use 'return' to output values, not 'print()'."
          : "Check your Lua syntax, make sure you use 'return' to output values (not 'print()'), and that all APIs you call exist in the current Roblox Studio context.";
      return `ERROR in execute_luau: ${err}\n\n${hint}\n\nFix the code and retry.`;
    }
    return `ERROR calling '${name}': ${r.error}\nRead the error carefully, fix the call or try a different approach.`;
  }

  // What the agent did in this page, for the bar and the cards (core/steps.js).
  const steps = ZSSteps.create();
  // What a call is about ("src/core/parser.ts"), for its card.
  const argSummary = (call) => ZSSteps.target(call);

  // An MCP tool can report its OWN failure as a NORMAL result ("Output of '…':
  // Error executing code: …") instead of our ERROR wrapper - so a
  // startsWith("ERROR") test alone paints a FAILED call ✓ green and shows the
  // error as its summary (seen live on Blender's execute_blender_code, and it
  // will hit EVERY future MCP server the same way). Treat a result whose FIRST
  // line opens with an error lead-in as failed too. Deliberately PHRASE-based,
  // not the bare words "error"/"failed", so a genuine success line like
  // "Failed: 0" / "Error count: 0" is NOT misread as a failure.
  const BODY_ERR_RE =
    /^\s*(error executing|error:|erreur|exception|traceback|communication error|failed to|could ?not|cannot |unable to|fatal)\b/i;
  const stripOutputPrefix = (feedback) => feedback.replace(/^Output of '[^']*':\n?/, "");
  function bodyLooksFailed(feedback) {
    if (!feedback || feedback.startsWith("ERROR")) return false; // wrapper already flags it
    const first = stripOutputPrefix(feedback).split("\n").map((s) => s.trim()).find(Boolean) || "";
    return BODY_ERR_RE.test(first);
  }
  // True failure = OUR wrapper prefix OR an MCP tool's in-body error lead-in.
  const feedbackIsError = (feedback) => feedback.startsWith("ERROR") || bodyLooksFailed(feedback);

  // Some tools answer with raw JSON on one line, and a 44-char slice of it makes
  // a chip that says nothing: list_roblox_studios read
  // `{"studios":[{"id":"8521cfad-f8d9-46f4-8cbe-2`. Summarise the SHAPE instead,
  // in the same spirit as the boot chip's "25 commands". Returns null when the
  // body isn't JSON, so plain-text outputs keep their first line unchanged.
  function jsonSummary(body) {
    if (!/^[[{]/.test(body) || body.length > 200000) return null;
    let v;
    try { v = JSON.parse(body); } catch { return null; }
    if (Array.isArray(v)) return `${v.length} item${v.length === 1 ? "" : "s"}`;
    if (!v || typeof v !== "object") return null;
    const keys = Object.keys(v);
    // The common MCP shape: one wrapper key holding the list. Its name is already
    // plural ("studios", "scripts"), so it reads correctly as-is - just drop the
    // trailing "s" when there is exactly one, so it says "1 studio".
    if (keys.length === 1 && Array.isArray(v[keys[0]])) {
      const n = v[keys[0]].length;
      const word = n === 1 ? keys[0].replace(/s$/, "") : keys[0];
      return `${n} ${word}`;
    }
    // Otherwise show the scalar fields - that's what a human would read off.
    const scalars = keys
      .filter((k) => v[k] === null || typeof v[k] !== "object")
      .map((k) => `${k}: ${v[k]}`);
    if (scalars.length) return scalars.join(", ").slice(0, 44);
    return `${keys.length} field${keys.length === 1 ? "" : "s"}`;
  }

  // `brief`: the card already names what the call worked on, so of several lines
  // only the number is news.
  function outSummary(feedback, brief) {
    if (!feedback) return "";
    const isErr = feedbackIsError(feedback);
    const body = stripOutputPrefix(feedback).trim();
    if (!body) return "";
    // Errors are prose and read fine as-is; only reshape successful JSON.
    if (!isErr) { const j = jsonSummary(body); if (j) return j; }
    const all = body.split("\n").map((l) => l.trim()).filter(Boolean);
    const lines = all.length;
    // On SUCCESS, skip a leading non-fatal warning/note some MCP tools print
    // before the real status so the chip shows the useful line, not the noise.
    let first = all[0] || "";
    if (!isErr && lines > 1 && /^(warning|warn|note|deprecat|info)\b/i.test(first)) {
      first = all.find((l) => !/^(warning|warn|note|deprecat|info)\b/i.test(l)) || first;
    }
    first = first.slice(0, 44);
    if (isErr) return first;
    if (lines < 2) return first;
    return brief ? `${lines} lines` : `${first} · ${lines} lines`;
  }

  // The line of a settled card: what it worked on and what came of it, or, when
  // it failed, why. The loop and a reloaded chat both use this one.
  function settledDetail(call, feedback) {
    if (feedbackIsError(feedback)) return ZSSteps.reason(feedback) || "failed";
    const about = argSummary(call);
    const changed = ZSSteps.changeLine(ZSSteps.card(call).change);
    return about ? [about, changed || outSummary(feedback, true)].filter(Boolean).join(" · ") : outSummary(feedback);
  }

  // The same line, kept while neither the turn nor its result changes.
  function settledLine(item, call, feedback) {
    const kept = look.fact(item, "line", () => ({}));
    if (kept.from !== feedback) { kept.from = feedback; kept.text = settledDetail(call, feedback); }
    return kept.text;
  }

  // Full args / code, shown in a tool chip's expandable body.

  // ════════════════════════════════════════════════════════════════════════
  //  AGENTIC LOOP
  // ════════════════════════════════════════════════════════════════════════
  // Sends the next queued message once the agent finished cleanly. A user Stop or an
  // error pauses the queue instead (the user decides via Resume). Never runs in subagents.
  async function queueMaybeFlush() {
    if (A.queueFlushing || A.running || A.starting || A.injecting || A.subagent || !A.started) return;
    if (!ui.queue || ui.queue.size() === 0) return;
    // Send now items bypass the pause: the user asked for them explicitly.
    const gated = ui.queue.isPaused() || !A.queueClean;
    if (gated && !ui.queue.hasUrgent()) {
      if (!A.queueClean && !ui.queue.isPaused()) { ui.queue.pause(); diag("queue.paused"); }
      return;
    }
    A.queueFlushing = true;
    try {
      let text = ui.queue.shift({ urgentOnly: gated });
      if (!text) return;
      if (A.pendingTargetDelta) {
        text = A.pendingTargetDelta + "\n\n" + text;
        A.pendingTargetDelta = "";
      }
      diag("queue.send", { text: text.slice(0, 60), left: ui.queue.size() });
      const base = await submitAndGetBase(text);
      await agentLoop(base);
    } catch (e) {
      diag("queue.error", { msg: String((e && e.message) || e) });
      ui.queue.pause();
    } finally {
      A.queueFlushing = false;
    }
  }

  async function agentLoop(base) {
    if (A.running) return;
    A.running = true;
    A.done = null;
    A.run = { at: Date.now(), parked: 0, steps: 0, failed: 0 };
    A.resumeArmed = false; // loop now owns the turn; drop the regenerate grace
    A.stop = false;
    A.stopping = false; // clean slate: never inherit a stale "Stopping…" from a
    // Stop click that landed before this loop actually started
    A.loopKey = null; // pinned by syncSessionState once this chat has an id + content
    A.lastError = "";
    A.lastErrorCode = "";
    A.lastFastFailed = false;
    A.lastLoopRes = null;
    let truncCount = 0;
    const MAX_TRUNC = 6;
    // Re-send the command list after this many successful tool calls. Kept high
    // so the reminder does not bloat the context too often.
    const REMIND_TOOLS_EVERY = 20;
    ui.showStop(true);
    P.setInputLock(true); // prevent user from typing while the agent is active
    ui.inputCover(true);  // keep the "Agent is working" cover up for the WHOLE loop
    diag("loop.start", { base });
    // Watchdog: if the tab is visible, no tool is running and NOTHING has changed
    // (turn counts, stream length, generating flag) for WD_STALL_MS, the loop is
    // stuck waiting. Stop it so the cover and Stop button are released by the
    // finally block below, and tell the user instead of leaving a dead bar.
    const WD_STALL_MS = 180000;
    let _wdSig = "", _wdAt = Date.now();
    const _wd = setInterval(() => {
      if (!A.running) return;
      if (document.hidden || A.parked || A.toolRunning || A.injecting) { _wdAt = Date.now(); return; }
      const sig = [P.assistantCount(), P.userCount(), P.streamLen ? P.streamLen() : 0, P.isGenerating() ? 1 : 0].join("|");
      if (sig !== _wdSig) { _wdSig = sig; _wdAt = Date.now(); return; }
      if (Date.now() - _wdAt > WD_STALL_MS) {
        diag("loop.watchdog", { sig });
        ui.banner("warn", "Agent stopped waiting", "No progress for 3 min. Send continue to resume.");
        A.stop = true;
        _wdAt = Date.now();
      }
    }, 5000);
    try {
      while (!A.stop) {
        // Gate the WHOLE cycle on tab visibility. We only advance - read the
        // reply, PARSE it, EXECUTE a tool, inject the result - while the AI tab
        // is the FOREGROUND tab of its Edge window. document.visibilityState
        // (mirrored by document.hidden) is the right signal, NOT window focus:
        //  - Edge loses OS focus but the AI tab stays the active tab (user is
        //    working in Roblox Studio) -> still "visible" -> the agent keeps
        //    running, exactly as wanted.
        //  - The AI tab is backgrounded (another tab in front) or the window is
        //    minimized -> "hidden" -> pause here. Background tabs throttle
        //    rendering/timers, which made DOM reads unreliable (misparse,
        //    duplicate sends - see the send-side guard in submitAndGetBase).
        // Parking here means we never START a parse/exec cycle off-screen; the
        // send step re-checks too, so a switch-away mid-generation is covered.
        let parkedBeforeWait = false;
        let resumedVisibleAt = 0;
        if (document.hidden && !A.stop && !A.subagent) {
          diag("loop.waitVisible");
          ui.inputCover(true); // keep the "Agent is working" cover up while parked
          if (!(await waitVisible()) || A.stop) break; // park (no cap) until foreground; break only on user stop
          diag("loop.visibleAgain");
          if (!document.hidden && !A.stop) {
            await sleep(400);
            if (A.stop) break;
            parkedBeforeWait = true;
            resumedVisibleAt = Date.now();
          }
        }
        const res = await waitForResponse(base, parkedBeforeWait ? { parkedBeforeWait, resumedVisibleAt } : undefined);
        diag("response", { kind: res.kind });
        A.lastLoopRes = {
          kind: res.kind,
          errorCode: res.errorCode || "",
          text: res.kind === "text" ? String(res.text || "").slice(0, 2000) : "",
        };
        if (A.stop || res.kind === "stopped") break;

        if (res.kind === "fast_fail") {
          A.lastErrorCode = res.errorCode || "";
          A.lastFastFailed = res.fastFailed !== false;
          A.lastError = res.error || `Provider error (${res.errorCode || "unknown"}).`;
          diag("loop.fastFail", { errorCode: A.lastErrorCode, error: A.lastError });
          if (!A.subagent) ui.banner("warn", `${P.displayName} stopped`, A.lastError);
          break;
        }
        if (res.kind === "context_limit") {
          A.lastError = (res.detail || "") + " New chat.";
          const tooLongFn = P.isTooLongError || P.isTooLongMsg;
          if (tooLongFn && tooLongFn(res.detail || "")) {
            A.lastErrorCode = "http_413_too_long";
            A.lastFastFailed = true;
          } else if (P.isBusyMsg && P.isBusyMsg(res.detail || "")) {
            A.lastErrorCode = "http_429_rate_limit";
            A.lastFastFailed = true;
          }
          ui.banner("limit", `${P.displayName} reached its context limit`,
            A.lastError);
          break;
        }
        if (res.kind === "too_long") {
          A.lastErrorCode = "http_413_too_long";
          A.lastFastFailed = true;
          A.lastError = "Conversation too long.";
          ui.banner("limit", "Conversation too long",
            `Too long. Start a new chat.`);
          break;
        }
        if (res.kind === "timeout") {
          A.lastError = `No response from ${P.displayName} (timed out).`;
          ui.banner("warn", `No response from ${P.displayName}`,
            `Timed out. Agent stopped.`);
          break;
        }
        // 2026-11 ChatGPT saturation: the turn is a PLACEHOLDER (fallback-turn-*)
        // that never renders its text. Only the Start flow used to handle this,
        // so a session that saturated mid-conversation fell through every branch
        // and re-entered with an unchanged base - reading the same placeholder
        // every ~2.5s: no send, no banner, and (on a hidden tab) no watchdog to
        // end it. Stop with the same banner Start shows.
        if (res.kind === "fallback_turn") {
          diag("fallback_turn.end");
          ui.banner("warn", "Conversation stopped responding", FALLBACK_TURN_TEXT);
          break;
        }

        // A genuinely empty turn is effectively never produced (the warm-up guard
        // waits out slow starts). It DOES happen when the site drops a reply, and
        // ending the loop silently is what made this the single most confusing
        // failure: the pending command just settles to a grey "not run" with no
        // explanation anywhere. Say what happened.
        if (res.kind === "empty") {
          A.lastErrorCode = "empty_reply";
          A.lastFastFailed = true;
          A.lastError = `${P.displayName} returned an empty reply.`;
          diag("empty.end");
          ui.banner("warn", `${P.displayName} returned an empty reply`,
            `Nothing received. Try again.`);
          break;
        }

        // The turn stopped with the site's "Continue" affordance.
        if (res.kind === "truncated") {
          // If the turn carries the halted marker (a stop - user OR self-halt),
          // respect it and do NOT auto-resume.
          if (P.turnHalted(res.item)) { diag("truncated.halted"); break; }
          // Otherwise it truncated by length → continue the SAME turn. Prefer
          // the native Continue button; fall back to a continuation message.
          if (truncCount < MAX_TRUNC) {
            truncCount++;
            if (P.clickContinueBtn() && await waitFor(() => P.isGenerating(), 2500)) {
              diag("truncated.continued");
              continue; // same turn resumes (base unchanged)
            }
            diag("truncated.sendFallback");
            ui.toast("Resuming…");
            base = await submitAndGetBase(ZS.FEEDBACK.truncated);
            continue;
          }
          if (res.text) break; // give up resuming; keep what we have as the answer
          ui.banner("warn", "Reply kept getting cut off",
            "Too long. Try shorter.");
          break;
        }
        truncCount = 0;

        if (res.kind === "parse_error") {
          // The command turn ended in a parse error - it NEVER ran. Paint its chip
          // as an error (owned, so the sweep won't repaint it the green ✓ "done" it
          // stamps on any command-shaped turn once generation ends - the misleading
          // "chip says OK, result says error" state seen live on GLM's truncated
          // execute_blender_code).
          const failName = ZSParse.toolNameFromText(res.raw || "") || "command";
          if (res.item) {
            const detail = res.reason === "unclosed" ? "cut off"
              : res.reason === "luaOpener" ? "missing ###LUA###"
                : res.reason === "envelope" ? "bad format"
                  // DSML is not JSON at all - it is DeepSeek's own markup - so the
                  // default "bad JSON" would send the user (and anyone reading a bug
                  // report) looking for a syntax slip that does not exist.
                  : res.reason === "dsml" || res.reason === "nativeCall" ? "wrong format"
                    : "bad JSON";
            decorate.toolBox(res.item, failName, "err", detail, true, "", ZS.toolCategory(failName));
          }
          // Pass the detected command name so the feedback only offers the
          // ###LUA### block when it actually applies (execute_luau) - never for a
          // truncated/broken execute_blender_code or other JSON-only command.
          base = await submitAndGetBase(withUserNotes(ZS.FEEDBACK.parseError(res.reason, failName)));
          continue;
        }
        if (res.kind === "text") {
          // Gemini image output: save each image into the workspace through the
          // bridge's write_binary_file tool (never during pure-inference subagents).
          const saveGenImages = !(A.subagent && A.subagent.allowTools === false);
          if (saveGenImages) {
            for (let i = 0; res.images && i < res.images.length; i++) {
              const img = res.images[i];
              const ext = /jpe?g/.test(img.mimeType || "") ? "jpg" : "png";
              const path = "gemini-output/gemini_" + Date.now() + "_" + (i + 1) + "." + ext;
              try {
                const w = await bg({ type: "call_tool", name: "write_binary_file", server: "vscode", arguments: { path: path, content_base64: img.data }, timeout: 30000 });
                diag("images.saved", { path: path, ok: !!(w && w.ok), error: w && w.error });
              } catch (e) {
                diag("images.saveError", { msg: String((e && e.message) || e) });
              }
            }
          }
          A.lastFinalText = res.text || "";
          break; // final answer
        }

        if (res.kind === "tool") {
          const calls = res.calls;
          if (calls.length > 1) {
            base = await submitAndGetBase(withUserNotes(ZS.FEEDBACK.multiTool(calls.map((c) => c.tool || "?"))));
            continue;
          }
          const call = calls[0];
          // A tool ALREADY seen to return an image this session gets the "screen"
          // chip optimistically at run time (parity with the known screen_capture),
          // even though its name alone wouldn't reveal it. First-ever call of an
          // unknown image tool stays generic here and upgrades at result time below.
          const learnedImg = A.imageTools.has(bareToolName(call.tool));
          const category = learnedImg ? "screen" : ZS.toolCategory(call.tool);
          diag("tool.runCat", { name: call.tool, learnedImg, category });

          // Park BEFORE painting the chip / stamping the clock / marking the turn
          // dispatched. runTool() gates on visibility too (it is the choke point
          // that also covers the bootstrap), but parking only there would leave
          // this block's side effects applied for the whole minimize:
          //   - the chip spins "running" while nothing actually runs, and
          //     elapsedOn(zsToolT0) counts the parked time, so a 20-min minimize
          //     renders a bogus "1200.0s" on the call;
          //   - rememberExecuted() would mark the turn dispatched before it ever
          //     ran, so a reload/close while parked loses the command for good -
          //     the auto-resume watchdog refuses to re-fire an "executed" turn.
          // Parking first keeps all of that truthful: we only commit once we are
          // foreground and about to really dispatch.
          // Replay guard: this EXACT call already ran in this turn (same tool,
          // same canonical arguments). Re-running it cannot produce new
          // information - it only spams the bridge and the transcript. Checked
          // before the park so a hidden tab does not queue a duplicate either.
          if (executedCalls.has(turnKey(res.item), call)) {
            diag("tool.skip.duplicateCall", { name: call.tool });
            break;
          }
          if (document.hidden && !A.stop && !A.subagent) {
            diag("tool.parkBeforeDispatch", { name: call.tool });
            if (!(await waitVisible()) || A.stop) break;
          }
          // Loading chip with the real args (loop owns this item from here).
          const stepId = steps.open({ key: P.conversationKey(), turn: turnKey(res.item), name: call.tool,
            target: argSummary(call), card: ZSSteps.card(call), category });
          A.toolCard = steps.get(stepId); // what the card holds: the call, later its result
          decorate.toolBox(res.item, call.tool, "run", argSummary(call), true, A.toolCard, category);
          A.run.steps++;
          A.toolSettle = null; // a fresh call: no settled outcome yet
          A.waitsOk = false;
          A.toolRunning = true;
          A.toolStart = Date.now();
          A.toolName = call.tool;
          A.toolItem = res.item;
          A.toolArg = argSummary(call);
          // Stats for this run: the command text has already been sampled while it
          // streamed (A.genTok), and the call's own timing starts now. Reset the
          // result side so a re-own cannot inherit the PREVIOUS call's numbers.
          A.toolTokIn = A.genTok || 0;
          A.toolChars = 0;
          A.toolMs = 0;
          // Record this turn as dispatched OFF the DOM so the auto-resume
          // watchdog never re-fires it after a scroll re-render wipes the node's
          // zloop/zResume markers (see the `executed` map).
          rememberExecuted(res.item);
          executedCalls.remember(turnKey(res.item), call);
          diag("tool.start", { name: call.tool });
          const feedback = await runTool(call, `${P.conversationKey()}|${turnKey(res.item)}`);
          A.toolRunning = false;
          A.waitsOk = false;
          // Measured once, here, so the chip and the bridge frames agree. The
          // result size is the honest "how many tokens did it get" proxy (no
          // tokenizer in the extension; labelled "~" everywhere it is shown).
          A.toolChars = (feedback || "").length;
          A.toolMs = A.toolStart ? Date.now() - A.toolStart : 0;
          diag("tool.done", { name: call.tool, ok: !feedback.startsWith("ERROR"), out: feedback.slice(0, 50) });
          if (A.stop) {
            // User halted mid-tool: settle the spinning chip so it doesn't look
            // stuck loading forever, and MARK the turn so the sweep classifier
            // never repaints it ✓ done once generation ends (the real cause of a
            // stopped call still going green a moment later).
            if (res.item) { res.item.dataset.zStopped = "1"; rememberHalted(res.item); }
            decorate.toolBox(res.item, call.tool, "err", "stopped", true, A.toolCard, category);
            steps.settle(stepId, { phase: "stopped", ms: A.toolMs });
            break;
          }
          const isErr = feedbackIsError(feedback);
          if (isErr) A.run.failed++;
          const outBody = stripOutputPrefix(feedback);
          // Trace the chip's DERIVED phase vs summary. Blender (and any MCP whose
          // output leads with a warning/diagnostic line) resolves ✓ done - the
          // payload starts "Output of…", not "ERROR" - yet outSummary shows its
          // FIRST line, which is the warning. Captures firstLine vs a later
          // success line so we can see the mismatch without guessing.
          {
            const lns = outBody.split("\n").map((l) => l.trim()).filter(Boolean);
            diag("tool.result", {
              name: call.tool, isErr, phase: isErr ? "err" : "done",
              summary: outSummary(feedback), lineCount: lns.length,
              firstLine: (lns[0] || "").slice(0, 90), lastLine: (lns[lns.length - 1] || "").slice(0, 90)
            });
          }
          // A tool (Roblox OR any custom MCP server) that actually RETURNED an
          // image becomes a "screen" chip - even if its name never let us guess.
          // Reactive, not predictive: A.pendingImages is set by runTool before it
          // returns. Remember the name so its next call is optimistic (see above).
          const hasImages = !!(A.pendingImages && A.pendingImages.length);
          if (hasImages) rememberImageTool(call.tool);
          const resultCat = hasImages ? "screen" : category;
          // Settle detail = what it did (summary) + how much came back + how long
          // it took. Kept in ONE string so the re-own path (A.toolSettle.detail)
          // restores the exact same chip after a DOM swap.
          const runStats = ZSGuard.formatRunStats({ chars: A.toolChars, ms: A.toolMs, tokIn: A.toolTokIn });
          const doneSummary = settledDetail(call, feedback);
          const doneDetail = runStats ? (doneSummary ? `${doneSummary} · ${runStats}` : runStats) : doneSummary;
          steps.settle(stepId, { phase: isErr ? "err" : "done", detail: doneSummary, returned: outBody,
            tokIn: A.toolTokIn, tokOut: ZSGuard.tokensFromChars(A.toolChars), ms: A.toolMs });
          A.toolCard = steps.get(stepId);
          decorate.toolBox(res.item, call.tool, isErr ? "err" : "done", doneDetail,
            true, A.toolCard, resultCat);
          // Snapshot the settled outcome. If the site swaps this turn's DOM node
          // while we wait for the model's next turn (wiping the chip AND the
          // zloop ownership dataset), the sweep re-owns the fresh node with this
          // outcome instead of letting branch-3 classification re-spin a "run"
          // chip on an already-executed call.
          A.toolSettle = {
            phase: isErr ? "err" : "done", detail: doneDetail,
            body: A.toolCard, category: resultCat, count: P.assistantCount(),
            // Node IDENTITY of the settled turn (virtualization-proof), when the
            // provider exposes it. The count guard alone misfires on Qwen: the
            // list virtualizes so assistantCount() doesn't grow for the model's
            // NEXT turn, and back-to-back calls to the SAME tool defeat the name
            // guard too - the sweep then re-owned the STREAMING next turn's chip
            // with the previous done/err outcome (seen live: 5x chip.reown with
            // gen:true, rp tiny).
            id: P.lastAssistantId ? P.lastAssistantId() : undefined,
          };

          // Re-inject the command list every REMIND_TOOLS_EVERY successful calls.
          // Appended UNDER the tool result and clearly marked as a reminder, so a
          // model that has drifted from the exact command names gets re-anchored
          // without it looking like a new result to act on. Errors don't count
          // (they already restate what's wrong) and list_commands is redundant.
          let toSend = feedback;
          if (A.pendingTargetDelta) {
            toSend = A.pendingTargetDelta + "\n\n" + toSend;
            A.pendingTargetDelta = "";
          }
          if (!isErr && call.tool !== "list_commands" && A.toolList.length) {
            A.toolCallsSinceReminder++;
            if (A.toolCallsSinceReminder >= REMIND_TOOLS_EVERY) {
              A.toolCallsSinceReminder = 0;
              // Scope the reminder to the primary Roblox server, exactly like
              // list_commands: re-injecting EVERY connected server's tools (Blender
              // etc.) merged flat would bloat the model's context - the opposite of
              // what the model gets when it lists commands itself. Anti-drift only
              // needs the primary Roblox set; addon commands were listed on demand
              // and the bridge routes by name regardless.
              toSend += ZS.toolsReminder(activeTools(), ui.getTargetName(effectivePrimary()), effectivePrimary());
              if (allowedTargets().includes("roblox")) toSend += "\n" + ZS.memoryNudge();
              diag("tools.reminder", { after: REMIND_TOOLS_EVERY });
            }
          }
          // This result becomes a turn, so it counts toward the re-statement
          // budget - context volume is what makes the site summarise, and the
          // volume is overwhelmingly tool results, not how often the user types.
          bumpSys("results");
          // Ride the system-prompt re-statement out on this result if one is due
          // and it fits (see withSysResend - the result itself is never trimmed).
          toSend = withSysResend(toSend);
          toSend = withUserNotes(toSend);
          const images = A.pendingImages;
          A.pendingImages = null;
          diag("images.consumed", { count: images ? images.length : 0 });
          if (!A.subagent && !A.userStopped && handoff.homeReady()) {
            const moved = await handoff.offer("cooldown_over", { extraTurns: [{ role: "tool", text: feedback }] });
            if (moved && moved.ok) { A.wentHome = true; break; }
            A.handoffHome = null; // declined or failed: stay here
          }
          base = await submitAndGetBase(toSend, images);
        }
      }
    } catch (e) {
      diag("loop.error", { msg: String((e && e.message) || e) });
      ui.banner("warn", "Internal loop error", String((e && e.message) || e));
    } finally {
      clearPendingTurnObserver();
      steps.closeOpen("stopped"); // an error or a chat left behind: nothing runs any more
      A.queueClean = !A.wentHome && !A.stop && !A.userStopped && !A.lastError && !A.subagent; A.running = false;
      A.stop = false;
      // Keep the "Stopping…" state while the site's stream is still draining
      // after a user stop: the loop often ends BEFORE the native stop takes
      // effect (loop.end fires with gen still true - seen live on DeepSeek),
      // and clearing the flag here let the next sweep restore a clickable
      // "■ Stop" for the last beat of the dying stream (the Stopping… → Stop →
      // gone bounce). The sweep's self-heal clears it - and retries the native
      // stop - once the site is actually quiet.
      const draining = A.stopping && A.started && P.isHardGenerating();
      if (A.stopping && draining) diag("stop.drain", { keptStopping: true });
      A.stopping = draining;
      A.toolRunning = false;
      A.waitsOk = false;
      A.toolSettle = null;
      A.loopKey = null;
      ui.showStop(false);
      clearInterval(_wd);
      ui.inputCover(false); // lift the "Agent is working" cover when the loop ends
      P.setInputLock(false); // always unlock, even on error or stop
      diag("loop.end"); setTimeout(() => { queueMaybeFlush().catch(() => { }); }, 800);
      if (!A.subagent && !A.userStopped && typeof ZSHandoff !== "undefined") {
        const handoffReason = ZSHandoff.reasonFor(A.lastLoopRes, { errorCode: A.lastErrorCode });
        if (!A.wentHome && handoffReason) setTimeout(() => { handoff.offer(handoffReason).catch(() => { }); }, 300);
        const end = A.wentHome ? null : ZSSteps.finished({ ...A.run, clean: A.queueClean, kind: A.lastLoopRes && A.lastLoopRes.kind,
          handoff: handoffReason, queued: ui.queue ? ui.queue.size() : 0, now: Date.now() });
        A.done = end && { ...end, key: P.conversationKey() };
        if (A.done) chime();
      }
      if (!A.wentHome && A.queueClean) { A.handoffHome = null; A.relayLog = []; } // task finished here
      if (A.taskId && (A.queueClean || A.userStopped)) {
        const finishedTaskId = A.taskId;
        bg({ type: "zs-task-update", task_id: finishedTaskId, status: A.queueClean ? "done" : "stopped" }).catch(() => { });
        if (A.queueClean) A.taskId = "";
      }
      A.wentHome = false;
      A.run = null;
      ui.setStarted(); // the bar says how it ended
    }
  }

  // Mark the current assistant turn as user-halted so the sweep classifier shows
  // its command chip as "stopped" instead of repainting it ✓ done when
  // generation ends. Cleared on a deliberate resume (native Continue).
  //
  // The dataset marker alone is NOT enough: sites re-render the whole history
  // when the next user message lands (seen live on DeepSeek), replacing the
  // halted turn's node and wiping dataset.zStopped - and since a fresh user
  // message also clears the A.userStopped latch by design, nothing said
  // "stopped" anymore and the chip went ✓ green. So halted turns are ALSO
  // remembered here, keyed independently of the DOM node (conversation +
  // position among assistant turns + a text prefix), and the sweep re-stamps
  // the marker whenever the node was swapped.
  const halted = new Map(); // "conv|turnKey" → text prefix at halt time
  const assistantIdx = (item) => {
    const at = look.once("places", () => new Map(P.allItems().filter(P.isAssistantItem).map((it, i) => [it, i]))).get(item);
    return at === undefined ? -1 : at;
  };
  // Virtualization-stable map key for the off-DOM executed/halted memories.
  // assistantIdx is POSITIONAL within the currently-rendered window, so on a
  // virtualized list (DeepSeek/Qwen/GLM/Arena) scrolling up renders a different
  // set of turns and an OLD command turn takes a low index that COLLIDES with a
  // current turn's key - the dedupe then misses and the watchdog re-fires the
  // scrolled-back tool. Prefer the provider's stable per-turn id when it exposes
  // one (P.itemKey); fall back to the index for non-virtualized providers.
  const turnKey = (item) => {
    if (P.itemKey) {
      const k = P.itemKey(item);
      if (k != null) return `k${k}`;
    }
    return String(assistantIdx(item));
  };
  function rememberHalted(item) {
    try {
      if (!item || assistantIdx(item) < 0) return;
      const pref = (P.itemText(item) || "").slice(0, 60);
      // A stop during the REASONING phase leaves the answer text EMPTY - an
      // empty/short prefix would then startsWith-match ANY later turn at this
      // index (seen live: a fresh streaming command went red "stopped" on the
      // spot). Too little text to identify → rely on the dataset marker only.
      if (pref.trim().length < 12) return;
      halted.set(`${P.conversationKey()}|${turnKey(item)}`, pref);
    } catch { }
  }
  function forgetHalted(item) {
    if (!item || !halted.size) return;
    try { halted.delete(`${P.conversationKey()}|${turnKey(item)}`); } catch { }
  }
  // The halt was recorded MID-stream, so the stored text is a PREFIX of the
  // turn's final text - match on startsWith, never equality.
  function isRememberedHalted(item, txt) {
    if (!halted.size) return false;
    try {
      const pref = halted.get(`${P.conversationKey()}|${turnKey(item)}`);
      return pref != null && (txt || "").startsWith(pref);
    } catch { return false; }
  }
  function markStoppedTurn() {
    const it = P.lastAssistant();
    if (!it) return;
    it.dataset.zStopped = "1";
    rememberHalted(it);
  }

  // Off-DOM record of assistant turns whose command has ALREADY been dispatched
  // (by the normal loop OR the auto-resume watchdog). The dataset markers that
  // dedupe re-execution (zResume / zloop) live on the DOM NODE - but sites
  // virtualize long conversations, so scrolling up DESTROYS and RECREATES a
  // turn's node, wiping those markers. The fresh node then looks un-run, and the
  // watchdog can re-fire the turn's tool with no live generation at all (the
  // "tools execute when I scroll back" bug). Mirror the `halted` map exactly
  // (keyed by conversation + assistant index + a text prefix, NOT the node) so
  // the "already ran this" memory survives node recreation. This makes
  // re-execution IDEMPOTENT regardless of any isGenerating/lastGenAt heuristic
  // misfire - the hard part (is this a live turn?) can be wrong without harm.
  const executed = new Map(); // "conv|turnKey" → text prefix at dispatch time
  // Per-CALL replay guard. The map above keys on a text prefix, which the site
  // invalidates whenever it re-renders the answer after a result lands - the
  // reason one identical `list_dir` ran again every 30s for 20 minutes. Keyed on
  // (turn, tool, canonical args) a call can only run once per turn. See
  // ZSGuard.createCallMemory (and test-guard.js) for the rule itself.
  const executedCalls = ZSGuard.createCallMemory({ limit: 64 });
  // ── Scroll-away suppression ───────────────────────────────────────────────
  // The user's own rule, requested after the replay bug: while they scroll UP
  // through history, nothing about the agent may look alive. Scrolling a
  // virtualized transcript renders different turns, which makes the "last
  // rendered turn" lie about liveness (bar shows Stop, watchdog thinks a reply
  // is still coming). Rather than keeping a growing pile of per-turn heuristics,
  // we detect the gesture itself and SUPPRESS the busy surface for a short
  // window. This is a UI/`watchdog` gate only: it never cancels a real run, it
  // just stops the indicators (and the resume logic) from acting on a scroll.
  const SCROLL_SUPPRESS_MS = 4000;
  let scrollUpAt = 0;
  let scrollSuppressUntil = 0;
  function noteScrollUp() {
    const now = Date.now();
    scrollUpAt = now;
    scrollSuppressUntil = now + SCROLL_SUPPRESS_MS;
  }
  const scrollSuppressed = () => Date.now() < scrollSuppressUntil;
  // Hold until the suppression window lapses (see core/guard.js: logistics live
  // there so they can be tested in node without a DOM).
  const waitScrollWindow = () =>
    ZSGuard.holdUntilScrollLapses({
      isSuppressed: scrollSuppressed,
      isStopped: () => !!A.stop,
      sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
      capMs: SCROLL_SUPPRESS_MS * 2 + 500,
    });
  function installScrollDetector() {
    try {
      // Position must be tracked PER SCROLLABLE ELEMENT. The listener is on
      // `document` in the capture phase, so it sees the transcript, the sidebar,
      // code blocks and textareas alike. A single shared _lastScrollTop compared
      // a value from one element against a value from another: scrolling the
      // sidebar down to 900 and then the transcript (at 400) looked like an
      // upward move of 500px and suppressed execution for no reason. A WeakMap
      // keeps one last position per element and lets them be collected.
      const tracker = ZSGuard.createScrollTracker(24);
      // Is this target part of the CONVERSATION transcript? Both listeners must
      // answer the same question, otherwise the scroll and wheel paths disagree
      // about what counts as "scrolling history".
      //
      // `main` is deliberately NOT used as a fallback: it matches nearly the
      // whole page, which would let a sidebar or composer gesture through. The
      // provider's message selector is the real signal; a plain article is the
      // only generic fallback, and a composer/editor is always excluded.
      //
      // The two listeners get DIFFERENT kinds of target, so the test has to look
      // in both directions:
      //   wheel  -> the element under the cursor, a DESCENDANT of the transcript,
      //             so `closest()` walking up finds it;
      //   scroll -> the element that scrolled, normally the transcript CONTAINER
      //             (an ancestor of every message), so `closest()` finds nothing
      //             and the event has to be accepted when the target CONTAINS a
      //             message instead. Window-level scrolling reports `document`,
      //             which has no `closest` at all and is the provider's scroller
      //             for some layouts, so it is accepted as the transcript too.
      //
      // A filter that only walked up silently dropped scrollbar, keyboard and
      // touch scrolling while the wheel path kept working - a regression on the
      // exact gesture the suppression exists for.
      const inTranscript = (t) => {
        if (!t) return false;
        // The window/document scroller is the transcript for window-level
        // layouts; a composer or editor is never the transcript.
        if (t === document || t === document.documentElement || t === window) return true;
        if (!t.closest) return false;
        if (t.closest("textarea, input, .cm-editor, [contenteditable='true']")) return false;
        const msgSel = P.msgSel || "[data-message-author-role]";
        // Upward: the target sits inside a message (wheel, inner scrollables).
        if (t.closest(msgSel) || t.closest("article")) return true;
        // Downward: the target is the scroll container that holds messages.
        return !!(typeof t.querySelector === "function" && (t.querySelector(msgSel) || t.querySelector("article")));
      };
      const topOf = (t) => {
        if (t && typeof t.scrollTop === "number" && t !== document && t !== document.documentElement) {
          return { key: t, top: t.scrollTop, end: t.scrollHeight - t.clientHeight };
        }
        const root = document.documentElement;
        return { key: root, top: window.scrollY || root.scrollTop || 0, end: root.scrollHeight - window.innerHeight };
      };
      const onScroll = (ev) => {
        const target = ev && ev.target;
        // The same transcript-only rule as the wheel listener below.
        if (!inTranscript(target)) return;
        const { key, top, end } = topOf(target);
        // Moving UP through a turn is the problematic gesture. The 24px
        // threshold ignores layout jitter and stream-driven auto-scroll (which
        // only ever moves DOWN as the reply grows).
        if (tracker.observe(key, top, end)) noteScrollUp();
      };
      // capture:true - ChatGPT scrolls inner containers, not just the window.
      document.addEventListener("scroll", onScroll, { capture: true, passive: true });
      // WHEEL: only a gesture over the transcript counts. Scrolling up inside the
      // sidebar, a code block or the composer is unrelated to replaying history,
      // and used to hold execution as if the user had scrolled the conversation.
      window.addEventListener("wheel", (ev) => {
        if (!(ev && ev.deltaY < 0)) return;
        if (!inTranscript(ev.target)) return;
        noteScrollUp();
      }, { passive: true });
    } catch { }
  }
  installScrollDetector();
  function rememberExecuted(item) {
    if (!item) return;
    try {
      if (assistantIdx(item) < 0) return;
      const pref = (P.itemText(item) || "").slice(0, 60);
      // Same guard as rememberHalted: too little text to identify the turn (a
      // command still streaming) would startsWith-match any later turn at this
      // index. Fall back to the dataset marker until there is enough text.
      if (pref.trim().length < 12) return;
      executed.set(`${P.conversationKey()}|${turnKey(item)}`, pref);
    } catch { }
  }
  function isRememberedExecuted(item, txt) {
    if (!executed.size) return false;
    try {
      const pref = executed.get(`${P.conversationKey()}|${turnKey(item)}`);
      return pref != null && (txt || "").startsWith(pref);
    } catch { return false; }
  }
  function stopLoop() {
    if (A.stopping) return; // already winding down - ignore double-clicks
    diag("stopLoop");
    A.stop = true;
    A.stopping = true;
    A.stopAt = Date.now(); // grace anchor for the regenerate-as-resume gates
    // Baseline for the stop-retry growth gate (see the self-heal in the meter
    // loop): a retry is only allowed if the reply keeps growing PAST this,
    // proving the first stop click was swallowed. Without it, retries clicked a
    // wedged (already-stopped) stop button and Gemini killed the NEXT turn.
    A.stopStreamLen = P.streamLen ? P.streamLen() : 0;
    A.userStopped = true; // suppress auto-resume until the next user message
    A.resumeArmed = false; // a stop overrides any pending regenerate grace
    // Disarm any pending optimistic pre-hide (armed in submitAndGetBase for the
    // feedback turn we just sent - see the re-arm note there). The input unlocks
    // right after this function returns, but the window can still be open for a
    // couple more seconds (e.g. mid-image-upload); without this, a message the
    // user types fast right after Stop could be the "next new user turn" the
    // window masks by mistake, instead of the (now abandoned) feedback turn.
    A.injectHideUntil = 0;
    markStoppedTurn();
    // A tool's loading chip is only settled AFTER its `await runTool()` resolves
    // (the if(A.stop) branch in agentLoop). A long-running call (e.g. a big
    // multi_edit) leaves that await pending, so the chip would keep spinning for
    // seconds after the user pressed Stop. Settle it to the stopped state right
    // now; the loop's own settle on resolve is idempotent.
    if (A.toolRunning && A.toolItem) {
      A.toolItem.dataset.zStopped = "1";
      rememberHalted(A.toolItem);
      decorate.toolBox(A.toolItem, A.toolName, "err", "stopped", true, A.toolCard, ZS.toolCategory(A.toolName));
    }
    ui.markStopping();    // instant feedback: button → "Stopping…", disabled
    P.stopGeneration();
    ui.toast("Stopping…");
  }

  // The full system prompt for the CURRENT provider and user settings. One
  // definition, used both by the bootstrap and by the periodic re-injection, so
  // the two can never drift apart.
  // Skills found in the workspace (.snapgent/skills/<name>/SKILL.md), as
  // [{ name, description, path }]. Filled by the skills loader; empty = feature off.
  let workspaceSkills = [];
  // Every skill found on disk (enabled or not), for the Skills settings popup.
  let allSkills = [];
  // Persisted map { skillName: boolean }. A skill never toggled counts as enabled.
  const SKILLS_ENABLED_KEY = "zsSkillsEnabled";
  let skillsEnabled = {};
  try {
    chrome.storage.local.get(SKILLS_ENABLED_KEY, (result) => {
      const saved = result && result[SKILLS_ENABLED_KEY];
      if (saved && typeof saved === "object" && !Array.isArray(saved)) skillsEnabled = saved;
    });
  } catch (error) {
    console.warn("[snapgentV3] Could not load skill toggles:", error);
  }
  function isSkillEnabled(name) {
    return skillsEnabled[name] !== false;
  }
  function setSkillEnabled(name, on) {
    skillsEnabled = { ...skillsEnabled, [name]: !!on };
    try { chrome.storage.local.set({ [SKILLS_ENABLED_KEY]: skillsEnabled }); } catch { }
    workspaceSkills = allSkills.filter((s) => isSkillEnabled(s.name));
  }

  // â”€â”€ Antislop: bundled skill (core/antislop-data.js), Word + VS Code only â”€â”€
  // Word: a condensed rule set goes straight into the system prompt (there is no
  // workspace the model could read). VS Code: the skill files are installed into
  // .snapgent/skills/ (never overwriting) and the model reads them on demand.
  const ANTISLOP_KEY = "zsAntislopEnabled";
  const ANTISLOP_TARGETS = ["word", "vscode", "antigravity"];
  let antislopEnabled = false; // off until the user turns it on
  try {
    chrome.storage.local.get(ANTISLOP_KEY, (r) => { antislopEnabled = !!(r && r[ANTISLOP_KEY]); });
  } catch (error) {
    console.warn("[snapgentV3] Could not load Antislop toggle:", error);
  }
  function antislopApplies(id = selectedTargetId) { return ANTISLOP_TARGETS.includes(id); }
  function antislopNames() {
    return typeof ZS_ANTISLOP === "undefined" ? [] : Object.keys(ZS_ANTISLOP.vscode);
  }
  function antislopWordRules() {
    return selectedTargetId === "word" && antislopEnabled && typeof ZS_ANTISLOP !== "undefined" ? ZS_ANTISLOP.word : "";
  }
  // Returns { ok:true } or { ok:false, error }. Installing never overwrites an existing skill.
  async function setAntislopEnabled(on) {
    if (on && (selectedTargetId === "vscode" || selectedTargetId === "antigravity")) {
      const createTool = activeTools().find((t) => bareToolName(t.name) === "create_file");
      if (!createTool) return { ok: false, error: "create_file is not available on this server." };
      await loadWorkspaceSkills();
      for (const name of antislopNames()) {
        if (allSkills.some((s) => s.name === name)) continue;
        const r = await bg({
          type: "call_tool", name: createTool.name,
          arguments: { path: `.snapgent/skills/${name}/SKILL.md`, content: ZS_ANTISLOP.vscode[name] }, timeout: 8000
        });
        if (!r || !r.ok) return { ok: false, error: (r && (r.error || r.text)) || "Could not install " + name + "." };
      }
    }
    antislopEnabled = !!on;
    try { chrome.storage.local.set({ [ANTISLOP_KEY]: antislopEnabled }); } catch { }
    if (selectedTargetId === "vscode" || selectedTargetId === "antigravity") {
      for (const name of antislopNames()) setSkillEnabled(name, on);
      await loadWorkspaceSkills();
    }
    return { ok: true };
  }

  // Scan .snapgent/skills/*/SKILL.md and fill workspaceSkills with name +
  // one-line description (progressive disclosure: bodies are read on demand by
  // the model via read_file). Never throws; on any problem the list stays empty.
  async function loadWorkspaceSkills() {
    workspaceSkills = [];
    try {
      const tools = activeTools();
      const findTool = tools.find((t) => bareToolName(t.name) === "find_files");
      const readTool = tools.find((t) => bareToolName(t.name) === "read_file");
      if (!findTool || !readTool) return;
      const primary = effectivePrimary();
      const rootDir = (A.targetState && A.targetState.projectRoot) || null;
      const skillDir = (primary === "files" && rootDir)
        ? `${rootDir.replace(/\\/g, "/").replace(/\/+$/, "")}/.snapgent/skills`
        : ".snapgent/skills";
      const found = await bg({
        type: "call_tool", name: findTool.name,
        arguments: { path: skillDir, pattern: "**/SKILL.md" },
        server: primary,
        allowed_servers: allowedTargets(),
        timeout: 5000
      });
      if (!found || !found.ok || !found.text) return;
      let paths;
      try { paths = JSON.parse(found.text); } catch { return; }
      if (!Array.isArray(paths)) return;
      const out = [];
      for (const p of paths.slice(0, 30)) {
        if (typeof p !== "string") continue;
        const r = await bg({
          type: "call_tool", name: readTool.name,
          arguments: { path: p },
          server: primary,
          allowed_servers: allowedTargets(),
          timeout: 5000
        });
        if (!r || !r.ok || !r.text) continue;
        const fm = r.text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
        if (!fm) continue;
        const clean = (v) => (v || "").trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ");
        const name = clean((fm[1].match(/^name:\s*(.+)$/m) || [])[1]);
        const description = clean((fm[1].match(/^description:\s*(.+)$/m) || [])[1]).slice(0, 200);
        if (!name || !description) continue;
        out.push({ name, description, path: p });
      }
      allSkills = out;
      workspaceSkills = out.filter((s) => isSkillEnabled(s.name));
      diag("skills.loaded", { count: out.length, enabled: workspaceSkills.length });
    } catch (error) {
      log("Could not load workspace skills:", error);
    }
  }

  // Validate pasted SKILL.md text. Returns { ok, name, description } or { ok:false, error }.
  const SKILL_MAX_BYTES = 20 * 1024;
  function validateSkillText(text) {
    if (typeof text !== "string" || !text.trim()) return { ok: false, error: "Empty content." };
    if (new Blob([text]).size > SKILL_MAX_BYTES) return { ok: false, error: "Too large (max 20 KB)." };
    const fm = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return { ok: false, error: "Missing frontmatter (--- name / description ---)." };
    const clean = (v) => (v || "").trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ");
    const name = clean((fm[1].match(/^name:\s*(.+)$/m) || [])[1]);
    const description = clean((fm[1].match(/^description:\s*(.+)$/m) || [])[1]);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)
      return { ok: false, error: "name must be lowercase letters, digits and hyphens only (max 64)." };
    if (!description) return { ok: false, error: "description is required." };
    if (description.length > 200) return { ok: false, error: "description is too long (max 200 characters)." };
    return { ok: true, name, description };
  }

  // Write a validated skill to .snapgent/skills/<name>/SKILL.md. create_file never
  // overwrites, so an existing name is rejected. Imported skills start DISABLED.
  async function importSkillText(text) {
    const v = validateSkillText(text);
    if (!v.ok) return v;
    const createTool = activeTools().find((t) => bareToolName(t.name) === "create_file");
    if (!createTool) return { ok: false, error: "create_file is not available on this server." };
    if (allSkills.some((s) => s.name === v.name)) return { ok: false, error: `A skill named "${v.name}" already exists.` };
    const r = await bg({
      type: "call_tool", name: createTool.name,
      arguments: { path: `.snapgent/skills/${v.name}/SKILL.md`, content: text },
      server: effectivePrimary(),
      allowed_servers: allowedTargets(),
      timeout: 8000
    });
    if (!r || !r.ok) return { ok: false, error: (r && (r.error || r.text)) || "Write failed." };
    setSkillEnabled(v.name, false);
    return { ok: true, name: v.name };
  }

  // Global skill library: stored in chrome.storage (not in any workspace). The
  // model cannot read these, so they must be installed into a workspace (through
  // the same review + importSkillText path) before they take effect.
  const GLOBAL_SKILLS_KEY = "zsGlobalSkills";
  let globalSkills = {}; // { name: { description, text } }
  try {
    chrome.storage.local.get(GLOBAL_SKILLS_KEY, (result) => {
      const saved = result && result[GLOBAL_SKILLS_KEY];
      if (saved && typeof saved === "object" && !Array.isArray(saved)) globalSkills = saved;
    });
  } catch (error) {
    console.warn("[snapgentV3] Could not load global skills:", error);
  }
  function persistGlobalSkills() {
    try { chrome.storage.local.set({ [GLOBAL_SKILLS_KEY]: globalSkills }); } catch { }
  }
  function saveGlobalSkill(text) {
    const v = validateSkillText(text);
    if (!v.ok) return v;
    if (globalSkills[v.name]) return { ok: false, error: `A global skill named "${v.name}" already exists.` };
    globalSkills = { ...globalSkills, [v.name]: { description: v.description, text } };
    persistGlobalSkills();
    return { ok: true, name: v.name };
  }
  function removeGlobalSkill(name) {
    const next = { ...globalSkills };
    delete next[name];
    globalSkills = next;
    persistGlobalSkills();
  }

  // ── Auto-JB (persisted) ───────────────────────────────────────────────────
  // Instructions saved from the popup Auto-JB tab. startSession sends them as
  // their own first turn, then sends the Sub-In Connect prompt second.
  let autoJbState = ZS.normalizeAutoJb(null);
  let autoJbLoaded = Promise.resolve();
  try {
    autoJbLoaded = new Promise((resolve) => {
      chrome.storage.local.get("zsAutoJb", (r) => {
        if (r && r.zsAutoJb) autoJbState = ZS.normalizeAutoJb(r.zsAutoJb);
        resolve();
      });
    });
  } catch { }
  try {
    if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.zsAutoJb) {
          autoJbState = ZS.normalizeAutoJb(changes.zsAutoJb.newValue);
        }
      });
    }
  } catch { }
  function getAutoJb() { return autoJbState; }
  function autoJbPrompt() { return ZS.autoJbBlock(getAutoJb(), (typeof P !== "undefined" && P && P.id) || ""); }

  function systemPrompt() {
    const primary = effectivePrimary();
    const allowed = allowedTargets();
    const dualNote = allowed.length > 1
      ? `\n\nCompanion target active: ${allowed[1]} (${ui.getTargetName(allowed[1])}). Tools from both ${allowed[0]} and ${allowed[1]} are available (colliding names use server/tool prefix). To request another server mid-session, call {"command":"request_target_switch","params":{"server":"<id>","mode":"add_companion","reason":"..."}}.`
      : "";
    const raw = ZS.buildSystemPrompt({
      siteName: P.displayName,
      customPrompt: ui.getCustomPrompt() + dualNote,
      providerNotes: P.promptExtra || "",
      targetServer: primary,
      targetName: ui.getTargetName(primary),
      skills: workspaceSkills,
      antislopRules: antislopWordRules(),
    });
    return typeof P.formatSystemPrompt === "function"
      ? P.formatSystemPrompt(raw, {
        targetServer: primary,
        targetName: ui.getTargetName(primary),
        siteName: P.displayName,
        subagent: Boolean(A.subagent),
      })
      : raw;
  }

  // ── Periodic system-prompt re-injection (opt-in, per provider) ────────────
  // Some sites aggressively summarise their own context mid-conversation. When
  // that happens the model keeps the gist of the task but loses the MECHANISM:
  // it forgets that an extension reads its replies and executes them, and starts
  // answering "I can't invoke those commands in this session" while the
  // extension sits there ready and waiting. Observed repeatedly on ChatGPT.
  //
  // The periodic tools reminder does NOT fix this: it re-anchors command NAMES,
  // but it never restates that the commands actually run. So providers that need
  // it set `resendSystemEvery`, and the whole prompt goes back in.
  //
  // Delivery rides on the next injected tool result rather than costing its own
  // message - free and invisible. But that channel dries up in exactly the case
  // this exists for (a model that has forgotten it can call tools stops calling
  // them, so no results flow), so a fallback sends it as its own masked turn
  // once the window has elapsed with nothing to piggyback on.
  const RESEND_SYS_EVERY = P.resendSystemEvery || 0;
  // Injected tool results get their own, larger budget (see sysResendDue).
  const RESEND_SYS_EVERY_RESULTS = 12;

  // How much conversation has accumulated since the operating instructions were
  // last stated. PERSISTED per conversation, because both simpler designs failed
  // in opposite directions - each caught live on 2026-08-14:
  //
  //  - An in-memory counter RESETS on every page reload, while the session
  //    itself survives one (A.started is persisted). After an F5, or a silent
  //    Chrome extension auto-update, the tally restarted and the re-statement
  //    could be postponed indefinitely.
  //  - Walking the DOM back to the last SYS_MARKER turn is reload-proof but
  //    UNDER-counts badly: these sites virtualize. Measured on a real ChatGPT
  //    session that had long passed the threshold - only 12 turns were rendered,
  //    the marker was not among them (so the walk silently counted from the top
  //    of the window) and it saw 5 injected results instead of the true total.
  //
  // Counting at INJECTION time and persisting sidesteps both: it is exact, and
  // virtualization cannot erase it. The DOM walk is kept as a floor, since a
  // conversation that visibly shows the threshold is due no matter what storage
  // says (e.g. a session adopted from another device, or storage cleared).
  const sysKey = () => `zsSys:${P.conversationKey() || "new"}`;
  let sysCount = { users: 0, results: 0 };
  let sysCountKey = "";

  // Hydrate from storage. Only meaningful at startup / on a conversation switch;
  // it never overwrites counts already accumulated in this tick's memory (a
  // bump that landed while the async read was in flight must not be lost).
  async function loadSysCount() {
    const k = sysKey();
    if (k === sysCountKey) return sysCount;
    sysCountKey = k;
    const local = sysCount;
    sysCount = { users: 0, results: 0 };
    try {
      const r = await new Promise((res) => chrome.storage.local.get(k, res));
      const saved = r && r[k];
      if (saved) sysCount = {
        users: Math.max(saved.users || 0, local.users || 0),
        results: Math.max(saved.results || 0, local.results || 0),
      };
    } catch { }
    return sysCount;
  }
  function saveSysCount() {
    try { chrome.storage.local.set({ [sysCountKey]: sysCount }); } catch { }
  }
  // Increment SYNCHRONOUSLY, persist asynchronously. sysResendDue() reads
  // sysCount in the same tick as the bump that should trip it, so deferring the
  // increment into the storage promise made the tally lag a full turn behind and
  // the threshold was never seen at the moment it mattered (caught live: 12 tool
  // results, counter still reading 11, no rider). Storage is a durability
  // mechanism here, not the source of truth for the current tick.
  function bumpSys(field) {
    if (!RESEND_SYS_EVERY) return;
    if (sysCountKey !== sysKey()) { sysCountKey = sysKey(); }
    sysCount[field]++;
    saveSysCount();
  }
  function resetSysCount() {
    sysCount = { users: 0, results: 0 };
    saveSysCount();
  }

  function isSysTurn(item, text) {
    const t = typeof text === "string" ? text : (item ? item.textContent || "" : "");
    if (typeof P.isSystemTurn === "function") {
      return !!(item && P.isUserItem(item) && P.isSystemTurn(item, t));
    }
    if (t.includes(ZS.SYS_MARKER)) return true;
    return !!(item && P.isUserItem(item) && typeof ZS.isSystemPrompt === "function" && ZS.isSystemPrompt(t));
  }

  // Lower bound read straight from what is on screen (see above).
  function sinceLastSysInDom() { return look.pass(tallySinceSys); }
  function tallySinceSys() {
    const items = P.allItems();
    let users = 0, results = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const txt = turnText(it);
      // The bootstrap turn carries SYS_MARKER and every rider carries
      // RESEND_MARKER / the System-note sentence (even if a site strips markers
      // on render) - either one means the rules were stated here, so stop.
      if (isSysTurn(it, txt) || ZS.isResendNoteText(txt)) break;
      if (!P.isUserItem(it)) continue;
      if (ZSParse.isInjectedFeedback(txt)) results++;
      else users++;
    }
    return { users, results };
  }

  function sinceLastSys() {
    const dom = sinceLastSysInDom();
    return {
      users: Math.max(sysCount.users, dom.users),
      results: Math.max(sysCount.results, dom.results),
    };
  }

  // A re-statement is owed once EITHER budget is spent. Two triggers because
  // they measure different things: user turns track a long back-and-forth, while
  // injected results track context VOLUME - and volume is what actually makes
  // the site summarise. Measured live on 2026-08-14: in a real session 5 of the
  // 6 "user" turns were injected tool results and only ONE was typed by Seb, so
  // a user-turn-only trigger sat at 1/6 while five full tool payloads had
  // already landed. The results budget is the one that fires in practice.
  function sysResendDue() {
    if (!RESEND_SYS_EVERY) return false;
    const { users, results } = sinceLastSys();
    const due = users >= RESEND_SYS_EVERY || results >= RESEND_SYS_EVERY_RESULTS;
    // Logged sparsely on purpose: this is consulted on EVERY tool result, and an
    // entry each time would flush the 300-slot diag ring of everything else -
    // exactly the history you need when something goes wrong. The verdict turn
    // and every 4th result is enough to reconstruct the tally.
    if (due || results % 4 === 0) {
      diag("sys.tally", {
        users, results, due,
        mem: `${sysCount.users}/${sysCount.results}`,
        need: `${RESEND_SYS_EVERY}u ${RESEND_SYS_EVERY_RESULTS}r`,
      });
    }
    return due;
  }
  // Attach the prompt to an outgoing tool result IF it fits. The result is never
  // truncated to make room: the passenger is dropped and the flag stays raised,
  // so it rides the next result instead. A tool result the model is waiting on
  // is always worth more than a reminder.
  function withSysResend(text) {
    if (!sysResendDue()) return text;
    const prompt = systemPrompt();
    const rawRider =
      "\n\n────────────────────────────────\n" +
      ZS.RESEND_MARKER + "\n" +
      "(System note from snapgentV3 - an automatic re-statement of your operating " +
      "instructions, NOT a new request and NOT something to reply to. This conversation " +
      "may have been summarised, which drops the part explaining how you actually run " +
      "commands. To be explicit: the snapgentV3 extension IS running in this page right " +
      "now, it DOES read your replies, and the commands below DO execute for real - the " +
      "results you have been receiving are proof of it. Keep using them exactly as " +
      "described. Just carry on with the task; do not acknowledge this note.)\n" +
      prompt;
    const rider = typeof P.formatSystemPrompt === "function"
      ? P.formatSystemPrompt(rawRider, { isResend: true, targetServer: effectivePrimary(), siteName: P.displayName })
      : rawRider;
    const cap = P.sendCharBudget || Infinity;
    if (text.length + rider.length > cap) {
      // Stays due - the next (smaller) result carries it.
      diag("sys.resendDeferred", { result: text.length, rider: rider.length, cap });
      return text;
    }
    const spent = sinceLastSys();
    resetSysCount();
    A.sysResendAt = Date.now();
    diag("sys.resend", { via: "toolResult", chars: rider.length, ...spent });
    return text + rider;
  }

  // Send now: messages the user pushed while the agent works ride along with the
  // next message the loop sends, so the agent reads them on its next step
  // without losing its progress. Appended LAST: a provider that trims a long
  // message keeps head and tail (Gemini's truncateForSend), so the note survives.
  function withUserNotes(text) {
    if (A.subagent || !ui.queue) return text;
    const notes = ui.queue.takeUrgent();
    if (!notes.length) return text;
    diag("queue.inject", { count: notes.length });
    return text + ZSQueue.injectNote(notes);
  }

  // ════════════════════════════════════════════════════════════════════════
  //  SESSION BOOTSTRAP  ("Starting Up" animated chip, shown in the conversation)
  // ════════════════════════════════════════════════════════════════════════
  async function startSession(opts = {}) {
    if (A.running || A.starting) return;
    const resumingTurn1 = Boolean(opts && opts._resumingTurn1);
    if (selectedTargetId === "auto" && !(opts && opts.preserveTargetState && A.targetState)) {
      const autoState = resolveCurrentTargetState(opts.initialUserTask || "", { isSdd: !!opts.isSdd });
      A.targetState = autoState;
      saveSessionTarget(autoState);
      refreshActiveToolNames();
      if (ui.setTarget) ui.setTarget(selectedTargetId);
    }
    const primaryAtStart = effectivePrimary();
    if (primaryAtStart === "none") {
      ui.toast((A.targetState && A.targetState.warning) || "Select an MCP target first.");
      return;
    }
    // "Start session" is allowed on a blank conversation, or when explicitly
    // triggered on an existing conversation via "▶︎ Start here" (allowExisting).
    if (!P.chatIsEmpty() && !A.started && !(opts && opts.allowExisting) && !resumingTurn1) {
      ui.toast("Use an empty chat.");
      return;
    }
    A.userStopped = false;
    A.stop = false;               // clear any halt left by a prior aborted bootstrap
    // Snapshot any turn already on screen at session start (normally none on a
    // clean new chat; on a reload-restored generation it's the stray turn). The
    // auto-resume watchdog refuses to run a tool from this baseline turn so a
    // restored execute_luau can't leak into the freshly started conversation.
    A.bootBaselineId = P.lastAssistantId ? P.lastAssistantId() : null;
    A.starting = true;
    const myGen = ++A.startGen;   // identity of THIS bootstrap
    A.startingKey = null;          // unknown until the conversation gets an id
    const alive = () => A.startGen === myGen; // false once superseded/aborted
    await autoJbLoaded;
    if (!alive()) return;
    let mayOwnPendingObs = false;
    A.toolCallsSinceReminder = 0; // fresh reminder cadence for the new session
    diag("session.start", { allowExisting: !!(opts && opts.allowExisting), target: selectedTargetId });
    ui.setStarting(true);
    ui.updateStartGate(); // refresh the bar into its "starting" state
    P.setInputLock(true); // block user input during bootstrap
    ui.inputCover(true);  // cover the composer ("Working…") for the WHOLE Starting Up
    try {
      await ensureTools(true); // boot: always take a fresh catalogue (the TTL then
      // covers the list_commands / list_mcp_servers calls
      // the model makes seconds later)
      if (!alive()) return;
      const selectedTools = activeTools();
      const vscodeServer = (A.bridge && A.bridge.servers || []).find((server) => server.id === primaryAtStart);
      if ((primaryAtStart === "vscode" || primaryAtStart === "antigravity") && A.bridge && A.bridge.connected &&
        vscodeServer && vscodeServer.alive &&
        !selectedTools.some((tool) => bareToolName(tool.name) === "list_dir")) {
        ui.banner("warn", `${ui.getTargetName(primaryAtStart)} workspace required`,
          "Open a project folder in the IDE, then try again.");
        return;
      }
      if (!activeTools().length) {
        ui.banner("warn", `${ui.getTargetName(primaryAtStart)} tools unavailable`,
          `Is the server online?`);
        return;
      }
      const bridgeHasReady = !!(vscodeServer && typeof vscodeServer.ready === "boolean");
      if ((primaryAtStart === "vscode" || primaryAtStart === "antigravity") && bridgeHasReady && !vscodeServer.ready) {
        ui.banner("warn", `${ui.getTargetName(primaryAtStart)} workspace required`,
          "Open a project folder in the IDE, then try again.");
        return;
      }
      if ((primaryAtStart === "vscode" || primaryAtStart === "antigravity") && !bridgeHasReady) {
        const workspaceTool = activeTools().find((tool) => bareToolName(tool.name) === "list_dir");
        if (!workspaceTool) {
          ui.banner("warn", `${ui.getTargetName(primaryAtStart)} workspace required`,
            "Open a project folder in the IDE, then try again.");
          return;
        }
        const probe = await bg({
          type: "call_tool",
          name: workspaceTool.name,
          arguments: { path: "." },
          server: primaryAtStart,
          allowed_servers: allowedTargets(),
          timeout: 5000,
        });
        if (!alive()) return;
        if (!probe || !probe.ok) {
          ui.banner("warn", `${ui.getTargetName(primaryAtStart)} workspace required`,
            "Open a project folder in the IDE, then try again.");
          return;
        }
      }
      const modeState = await P.ensureComposerReady("startup");
      if (!alive()) return;
      if (!modeState.ready) {
        ui.banner("warn", `${P.displayName} mode not ready`,
          `Try a new chat or reload.`);
        return;
      }
      if (primaryAtStart === "vscode" || primaryAtStart === "antigravity" ||
          (primaryAtStart === "files" && A.targetState && A.targetState.projectRoot)) {
        await loadWorkspaceSkills();
      }
      if (!alive()) return;
      const prompt = (resumingTurn1 && typeof opts._pendingPrompt === "string" && opts._pendingPrompt)
        ? opts._pendingPrompt
        : systemPrompt();
      if (resumingTurn1) {
        if (typeof P.waitForTurn1Ready === "function") {
          await P.waitForTurn1Ready({ modelPreset: (opts && opts.modelPreset) || "" });
          if (!alive()) return;
        }
      } else if (typeof P.needsMtidMint === "function" && P.needsMtidMint() && typeof P.startTwoPhaseTurn === "function") {
        diag("aimode.turn0.begin", { kind: "interactive" });
        const mint = await P.startTwoPhaseTurn({
          kind: "interactive",
          prompt,
          targetServer: selectedTargetId,
          modelPreset: (opts && opts.modelPreset) || "",
          opts: {
            allowExisting: !!(opts && opts.allowExisting),
            initialUserTask: (opts && opts.initialUserTask) || "",
          },
        });
        if (!alive()) return;
        if (!mint || !mint.ok) {
          diag("aimode.turn0.failed", { errorCode: mint && mint.errorCode, error: mint && mint.error });
          ui.banner("warn", "Start did not complete", (mint && mint.error) || "Could not initialize thread.");
          return;
        }
        if (mint.navigated) {
          diag("aimode.turn0.navigating", { kind: "interactive" });
          return;
        }
        if (typeof P.waitForTurn1Ready === "function") {
          await P.waitForTurn1Ready({ modelPreset: (opts && opts.modelPreset) || "" });
          if (!alive()) return;
        }
      }
      // Auto-JB goes first as its own plain-text turn. The Sub-In Connect
      // bootstrap prompt follows as the second turn, so the two are never
      // merged into one message.
      const autoJb = autoJbPrompt();
      if (autoJb) {
        diag("start.autoJb.send", { chars: autoJb.length });
        mayOwnPendingObs = true;
        const autoJbBase = await submitAndGetBase(autoJb);
        if (!alive()) { clearPendingTurnObserver(); mayOwnPendingObs = false; return; }
        const autoJbRes = await waitForResponse(autoJbBase);
        mayOwnPendingObs = false;
        if (!alive()) { clearPendingTurnObserver(); return; }
        if (A.stop || autoJbRes.kind === "stopped") {
          diag("start.aborted", { kind: autoJbRes.kind, stage: "autoJb" });
          return;
        }
        if (autoJbRes.kind === "fast_fail") {
          diag("start.fastFail", { errorCode: autoJbRes.errorCode, error: autoJbRes.error, stage: "autoJb" });
          ui.banner("warn", "Start did not complete", autoJbRes.error || autoJbRes.errorCode || "Provider error.");
          return;
        }
      }
      mayOwnPendingObs = true;
      const base = await submitAndGetBase(prompt);
      if (!alive()) { clearPendingTurnObserver(); mayOwnPendingObs = false; return; }
      // (syncSessionState pins A.startingKey to the conversation id once the chat
      // has content, and aborts this bootstrap if the user opens a new empty chat.)
      decorate.sweep(); // show the animated "Starting Up" chip immediately
      const startRes = await waitForResponse(base);
      mayOwnPendingObs = false;
      if (!alive()) { clearPendingTurnObserver(); return; }
      // The user halted the bootstrap (our Stop or the site's native stop). Do
      // NOT declare the session ready - abort quietly so "Start" stays available.
      if (A.stop || startRes.kind === "stopped") { diag("start.aborted", { kind: startRes.kind }); return; }
      if (startRes.kind === "fast_fail") {
        diag("start.fastFail", { errorCode: startRes.errorCode, error: startRes.error });
        ui.banner("warn", "Start did not complete", startRes.error || startRes.errorCode || "Provider error.");
        return;
      }

      // If the model calls list_commands as instructed, run it and wait for the "ready" reply.
      const firstName = startRes.calls && startRes.calls[0] && startRes.calls[0].tool;
      if (startRes.kind === "tool" && startRes.calls && startRes.calls.length === 1 &&
        (firstName === "list_commands" || firstName === "list_tools")) {
        decorate.toolBox(startRes.item, "Loading commands", "run", "", true);
        const toolFeedback = await runTool(
          startRes.calls[0],
          startRes.item ? `${P.conversationKey()}|${turnKey(startRes.item)}` : undefined
        );
        // Roblox down short-circuits list_commands into a plain "offline" note
        // (main.js, list_commands handler) instead of the real catalogue - detect
        // that and show it as such, rather than the STALE cached tool count below
        // (the bridge keeps advertising Roblox's catalogue even with no Studio
        // attached, so A.toolList still has 25+ entries that were never actually
        // usable this boot).
        if (/currently OFFLINE|No commands available|no server named/i.test(toolFeedback)) {
          decorate.toolBox(startRes.item, "Loading commands", "err", `${ui.getTargetName()} unavailable`, true);
        } else {
          decorate.toolBox(startRes.item, "Loading commands", "done", `${activeTools().length} commands`, true);
        }
        mayOwnPendingObs = true;
        const base2 = await submitAndGetBase(toolFeedback);
        const readyRes = await waitForResponse(base2); // wait for "I'm ready" reply
        mayOwnPendingObs = false;
        if (!alive()) return;
        if (A.stop || readyRes.kind === "stopped") { diag("start.aborted", { kind: readyRes.kind }); return; }
        if (readyRes.kind === "fast_fail") {
          diag("start.fastFail", { errorCode: readyRes.errorCode, error: readyRes.error });
          ui.banner("warn", "Start did not complete", readyRes.error || readyRes.errorCode || "Provider error.");
          return;
        }
      } else if (startRes.kind === "fallback_turn") {
        diag("start.noToolCall", { kind: startRes.kind });
        ui.banner("warn", "Start did not complete", FALLBACK_TURN_TEXT);
        return; // do NOT mark the session ready
      } else if (startRes.kind !== "tool") {
        const ackOk = Boolean(
          P.requiresPositiveAck &&
          startRes.kind === "text" &&
          (typeof P.hasPositiveAck === "function"
            ? P.hasPositiveAck(startRes.text)
            : /\[ZS-ACK\]|\u27e6ZS-ACK\u27e7/i.test(startRes.text || ""))
        );
        if (ackOk) {
          diag("ack.verified", { mode: "sentinel" });
        } else {
          const kind = startRes.kind || "?";
          const raw = String(startRes.text || startRes.raw || "");
          diag("start.noToolCall", { kind, textLen: raw.length, head: raw.slice(0, 240) });
          const why = {
            empty: "reply was never read (0 chars) - message DOM not matched",
            timeout: "no reply appeared within the timeout",
            text: /"command"\s*:/.test(raw)
              ? "reply has a command block the parser rejected"
              : "model answered in prose without a command block",
            parse_error: `command block malformed (${startRes.reason || "?"})`,
            truncated: "reply was cut off before the command finished",
            context_limit: "conversation hit the context limit",
            too_long: "the message was too long for the site",
          }[kind] || `unexpected reply kind "${kind}"`;
          ui.banner("warn", "Start did not complete", why);
          return; // do NOT mark the session ready - "Start" must stay available
        }
      }
      A.started = true;
      A.lastImages = (opts && opts.initialImages) || null; // drops an older task's screenshot
      rememberSession(P.conversationKey()); // survives virtualization AND reloads
      if (A.targetState) saveSessionTarget(A.targetState);
      if (A.sddState) saveSddState(A.sddState);
      ui.setStarted(true);
      ui.toast(`Agent on.`);
      diag("session.ready", { key: P.conversationKey() });
      if (opts && typeof opts.initialUserTask === "string" && opts.initialUserTask.trim()) {
        mayOwnPendingObs = true;
        const taskBase = await submitAndGetBase(opts.initialUserTask.trim(),
          P.supportsVision ? A.lastImages : null);
        if (!alive()) { clearPendingTurnObserver(); mayOwnPendingObs = false; return; }
        await agentLoop(taskBase);
        mayOwnPendingObs = false;
      }
    } catch (e) {
      if (alive()) ui.banner("warn", "Startup failed", String((e && e.message) || e));
    } finally {
      if (alive() || mayOwnPendingObs) {
        clearPendingTurnObserver();
        mayOwnPendingObs = false;
      }
      // Only tear down our OWN starting state. If we were superseded (the user
      // opened another chat), the newer flow / syncSessionState owns it now.
      if (alive()) {
        A.starting = false;
        A.startingKey = null;
        ui.setStarting(false);
        ui.inputCover(false); // lift the Starting Up composer cover
        P.setInputLock(false); // always unlock after bootstrap
        decorate.sweep();
        // Messages queued before Start go out now that the session is up
        // (queueMaybeFlush itself refuses when Start did not complete).
        setTimeout(() => { queueMaybeFlush().catch(() => { }); }, 800);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════
  //  SVG ICON SET  (stroke = currentColor, inherits the chip's theme colour)
  // ════════════════════════════════════════════════════════════════════════
  const SVG = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const ICONS = {
    screen: SVG('<rect x="3" y="4" width="18" height="13" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>'),
    roblox: SVG('<path d="M12 2 3 7v10l9 5 9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/>'),
    read: SVG('<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>'),
    edit: SVG('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    generate: SVG('<path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"/>'),
    tool: SVG('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2-2z"/>'),
    result: SVG('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
    check: SVG('<polyline points="20 6 9 17 4 12"/>'),
    // Bell - the mid-session system-prompt re-statement. Deliberately NOT the
    // gear: the gear means "the agent is starting up", and a reminder is the
    // opposite (a session already long enough to need re-anchoring).
    remind: SVG('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
    error: SVG('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>'),
    gear: SVG('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.82 1.17V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 8 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15H4.5a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 6 8a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 11 4.6h.09A1.65 1.65 0 0 0 12 3.09 2 2 0 0 1 16 3v.09A1.65 1.65 0 0 0 19 4.6l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 21.4 11h.1a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.5 1z"/>'),
  };
  const SPIN = '<span class="zs-spin"></span>';
  const STOPPED_ICON = SVG('<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>');
  const TICK_ICON = SVG('<polyline points="20 6 9 17 4 12"/>');
  const OUT_ICON = SVG('<path d="M7 17 17 7"/><path d="M9 7h8v8"/>');
  const SKILL_ICON = SVG('<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>');
  const TUNE_ICON = SVG('<path d="M4 7h9"/><path d="M17 7h3"/><circle cx="15" cy="7" r="2"/><path d="M4 17h3"/><path d="M11 17h9"/><circle cx="9" cy="17" r="2"/>');
  const INFO_ICON = SVG('<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8v.1"/>');
  const GROW_ICON = SVG('<path d="M14 4h6v6"/><path d="M20 4l-7 7"/><path d="M10 20H4v-6"/><path d="M4 20l7-7"/>');
  const STEPS_ICON = SVG('<path d="M10 6h10"/><path d="M10 12h10"/><path d="M10 18h10"/><path d="m3.5 6 1.2 1.2L7 5"/><path d="m3.5 12 1.2 1.2L7 11"/><path d="M4.5 18h1"/>');
  const COPY_ICON = SVG('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>');

  function iconFor(category, phase) {
    if (phase === "run") return SPIN;
    if (phase === "err") return ICONS.error;
    if (phase === "done") return ICONS.check;
    if (phase === "result") return ICONS.result;
    if (phase === "sys") return ICONS.gear;
    if (phase === "remind") return ICONS.remind;
    return ICONS[category] || ICONS.tool;
  }

  // ════════════════════════════════════════════════════════════════════════
  //  CAMOUFLAGE / DECORATION  (chips are real "tool cards": header + an
  //  expandable body, themed by tool category and execution state)
  // ════════════════════════════════════════════════════════════════════════

  // The detail line of a tool card is "<what it did> · in ~N tok · out ~N tok ·
  // 1.4s". The head of the card shows the words, which may be shortened, and the
  // time, which keeps its place at the right. The token counts stand at the foot
  // of the opened card.
  function paintDetail(dt, text) {
    if (!dt) return;
    const { main, tokens, time } = ZSSteps.splitDetail(text);
    const foot = dt.closest && dt.closest(".zs-chip") && dt.closest(".zs-chip").querySelector(".zs-chip-foot");
    const said = foot ? ZSSteps.numbers(tokens, time) : "";
    if (foot && foot.textContent !== said) foot.textContent = said;
    if (dt.dataset.full === text) return;
    dt.dataset.full = text;
    if (!dt.querySelector(".zs-chip-main")) {
      dt.innerHTML = `<span class="zs-chip-main"></span><span class="zs-chip-meta"></span>`;
    }
    const a = dt.querySelector(".zs-chip-main"), b = dt.querySelector(".zs-chip-meta");
    if (!a || !b) { dt.textContent = text; return; }
    if (a.textContent !== main) { a.textContent = main; a.title = main; }
    if (b.textContent !== time) b.textContent = time;
  }

  const chipOwners = new WeakMap();
  function isInsideOtherItem(el, item, itemSet) {
    if (!el || !item || !itemSet || !itemSet.size) return false;
    let cur = el;
    while (cur && cur !== item) {
      if (cur !== item && itemSet.has(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function getItemSet() {
    try {
      return look.once("set", () => new Set(P.allItems()));
    } catch {
      return null;
    }
  }
  function ownChip(item, itemSet) {
    if (!item) return null;
    const allChips = item.querySelectorAll ? [...item.querySelectorAll(".zs-chip")] : [];
    if (allChips.length) {
      const items = itemSet !== undefined ? itemSet : getItemSet();
      for (const c of allChips) {
        if (chipOwners.has(c)) {
          if (chipOwners.get(c) === item) return c;
          continue;
        }
        if (!isInsideOtherItem(c.parentElement, item, items)) return c;
      }
      return null;
    }
    const fallback = item.querySelector ? item.querySelector(".zs-chip") : null;
    if (!fallback) return null;
    if (chipOwners.has(fallback)) return chipOwners.get(fallback) === item ? fallback : null;
    const items = itemSet !== undefined ? itemSet : getItemSet();
    return isInsideOtherItem(fallback.parentElement, item, items) ? null : fallback;
  }

  // Whether the user can see the command itself in this turn: the site drew it
  // again, or it landed after the card was placed.
  // NOTE the thinking exclusion: reasoning models QUOTE the command
  // JSON/###LUA### in their think area, which the camouflage never hides
  // (by design) - counting those as "raw block visible" made the card of a
  // loop-owned turn rebuild on EVERY sweep forever (60Hz spam, seen live), and a
  // settled card FLAP done→run→done with the generation flicker.
  function rawShown(item, items) {
    return look.fact(item, "raw", () => [...item.querySelectorAll("pre, p, [class*='code'], .cm-line")].some(
      (e) => !isInsideOtherItem(e, item, items) &&
        !e.closest(".zs-tool-hide") && !e.closest(".zs-chip") &&
        !(P.thinkingSel && e.closest(P.thinkingSel)) &&
        // Some sites (Arena) wrap a code block in a bare outer <pre>
        // that has no hide class of its own - the real content (and
        // the .zs-tool-hide class) live on a child wrapper instead.
        // closest() only checks ancestors, so without this the outer
        // <pre> reads as "raw command visible" FOREVER (its own
        // textContent includes the hidden child's text), causing an
        // infinite rebuild loop (~60/s, seen live on Arena).
        !e.querySelector(".zs-tool-hide") &&
        ZSParse.hasCommandShape(e.textContent || "")));
  }

  // Strip every trace of our decoration from a node. Needed because sites
  // virtualize (recycle) turn nodes: a node that was a command/result card can
  // be reused to render unrelated text.
  function resetDecoration(item) {
    const items = getItemSet();
    const chip = ownChip(item, items);
    if (chip) {
      chipOwners.delete(chip);
      chip.remove();
    }
    item.classList.remove("zs-hidden");
    item.querySelectorAll(".zs-hidden-part").forEach((e) => {
      if (!isInsideOtherItem(e, item, items)) e.classList.remove("zs-hidden-part");
    });
    item.querySelectorAll(".zs-tool-hide").forEach((e) => {
      if (!isInsideOtherItem(e, item, items)) e.classList.remove("zs-tool-hide");
    });
    item.querySelectorAll(".zs-cmd-mask").forEach((e) => {
      if (!isInsideOtherItem(e, item, items)) e.classList.remove("zs-cmd-mask");
    });
    delete item.dataset.zs;
    delete item.dataset.zsig;
    delete item.dataset.zphase;
    delete item.dataset.zStopped;
    delete item.dataset.zargs;
    delete item.dataset.zopen;
    delete item.dataset.zanim;
    delete item.dataset.zdurfinal;
    delete item.dataset.zback;
    delete item.dataset.zRegenLen;
    delete item.dataset.zRegenAt;
    delete item.__zsChip;
    if (typeof P.onResetDecoration === "function") {
      try { P.onResetDecoration(item); } catch { }
    }
  }

  // A chip may only be painted on a TURN node. Sites virtualize: they detach
  // and recycle turn nodes, and a chip whose turn was torn down has been seen
  // surviving as a DIRECT CHILD OF <main> - measured live 2026-11-18, a "run"
  // card parked at the very top of the transcript, overlapping ChatGPT's chat
  // header while its elapsed time kept climbing forever. A container of turns
  // (or the app shell itself) is never a valid host: refuse to mount there and
  // strip any chip that already slipped out.
  function isTurnHost(el) {
    if (!el || !el.tagName) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (el.tagName === "MAIN") return false;
    const sel = (P && P.msgSel) || "";
    if (!sel) return true;
    try {
      // The host a provider hands us is either the turn itself or a block
      // INSIDE it; both are fine. Only a node that is neither - and that holds
      // several turns - is a container the chip must never be pinned to.
      if (el.matches(sel) || el.closest(sel)) return true;
      if (el.querySelectorAll(sel).length > 2) return false;
    } catch {}
    return true;
  }

  // Injections live in a container that, on ChatGPT's 2026-11 layout, ALSO
  // holds the answer the model wrote. Masking the container therefore hid the
  // answer (chips with no narration between them). A provider can name the
  // exact subtree holding the injected text; everything else stays visible.
  function injectedHidePart(item) {
    try {
      return item && (P.injectedHideNode ? P.injectedHideNode(item) : null);
    } catch { return null; }
  }
  function hideInjectedWhole(item) {
    const part = injectedHidePart(item);
    if (part) {
      item.classList.remove("zs-hidden");
      part.classList.add("zs-hidden-part");
      return;
    }
    item.classList.add("zs-hidden");
  }
  function unhideInjectedWhole(item) {
    const part = injectedHidePart(item);
    if (part) part.classList.remove("zs-hidden-part");
    item.classList.remove("zs-hidden");
  }
  function injectedWholeHidden(item) {
    if (item.classList.contains("zs-hidden")) return true;
    const part = injectedHidePart(item);
    if (part && part.classList.contains("zs-hidden-part")) return true;
    return !!item.querySelector(".zs-hidden-part");
  }

  // ── Where the card of a command goes ─────────────────────────────────────
  // Below the words it came with and above the site's own row of buttons. How a
  // reply is built differs per site and changes without notice, so the place is
  // read from the page: the widest block that holds the hidden command, has no
  // button after it, and stands in a column. The widest one, because sites draw
  // the inside of a reply again while it is written, and with it goes the card.
  const SITE_BUTTONS = "button, [role='button'], [role='toolbar'], time";
  const CODE_BOX = "pre, code-block, [class*='code-block' i], [class*='codeblock' i]";
  const isHiddenPart = (el) => el.classList.contains("zs-tool-hide");
  function buttonsAfter(el, cmd) {
    return [...el.querySelectorAll(SITE_BUTTONS)].some((b) => (cmd.compareDocumentPosition(b) & 4) &&
      !cmd.contains(b) && !b.closest(".zs-chip") && !b.closest(CODE_BOX));
  }
  function inColumn(el) {
    let up = el.parentElement, cs = null;
    while (up && (cs = getComputedStyle(up)).display === "contents") up = up.parentElement;
    if (!up) return true;
    if (/flex/.test(cs.display)) return cs.flexDirection === "column";
    if (/grid/.test(cs.display)) return !/\s/.test(String(cs.gridTemplateColumns || "").trim());
    return true;
  }
  // The last hidden command of this turn, or null while none is hidden.
  function lastPart(item, items, sel) {
    const mine = [...item.querySelectorAll(sel)].filter((e) => !e.closest(".zs-chip") && !e.closest("[data-zs-camouflage]") &&
      !(P.thinkingSel && e.closest(P.thinkingSel)) && !isInsideOtherItem(e, item, items));
    let cmd = mine[mine.length - 1] || null;
    for (let up = cmd && cmd.parentElement; up && up !== item; up = up.parentElement) if (isHiddenPart(up)) cmd = up;
    return cmd;
  }
  // The element the card stands below. An adapter may name the box to stand in at
  // most (chipAnchor).
  function cardSpot(item, cmd) {
    const box = (P.chipAnchor && P.chipAnchor(item)) || item;
    let spot = cmd;
    for (let el = cmd; el && el !== item && !buttonsAfter(el, cmd); el = el.parentElement) {
      if (!inColumn(el)) continue;
      spot = el;
      if (el.parentElement === box) break;
    }
    return spot;
  }
  // Whether the card stands right: below its command, with nothing the user can see
  // in between and no button above it. Not only in the widest place: a site that
  // shows its buttons on hover would send the card back and forth.
  function standsRight(item, chip, cmd) {
    let e = chip.previousElementSibling;
    while (e && isHiddenPart(e) && !e.contains(cmd)) e = e.previousElementSibling;
    if (e && e.contains(cmd)) return !buttonsAfter(e, cmd);
    // A command over several paragraphs: its later ones may land below the card.
    if (chip.parentElement !== cmd.parentElement || !isHiddenPart(cmd) || cardSpot(item, cmd) !== cmd) return false;
    for (e = chip.nextElementSibling; e && isHiddenPart(e); e = e.nextElementSibling) if (e === cmd) return true;
    return false;
  }
  // `chipAppend` sites: last in the box, above the row the adapter names.
  const lastPlace = (item) => ({
    box: (P.chipAnchor && P.chipAnchor(item)) || item,
    ref: (P.chipTrailRef && P.chipTrailRef(item)) || null,
  });
  // Whether the site has put something between the card and its place. A card is
  // moved only then: a moved card starts its spinner again, which reads as a blink.
  function cardMoved(item, chip, items) {
    if (!P.chipAtItemLevel) return false;
    return look.fact(item, "moved", () => {
      if (P.chipAppend) {
        const { box, ref } = lastPlace(item);
        return chip.parentElement === box && chip.nextElementSibling !== ref;
      }
      const cmd = lastPart(item, items, ".zs-tool-hide");
      return !!cmd && !standsRight(item, chip, cmd);
    });
  }
  function seatCard(item, chip, items) {
    if (P.chipAppend) {
      const { box, ref } = lastPlace(item);
      if (chip.parentElement !== box || chip.nextElementSibling !== ref) box.insertBefore(chip, ref);
      return;
    }
    let cmd = lastPart(item, items, ".zs-tool-hide");
    if (!cmd) {
      // Nothing is hidden yet: a new card goes below the text so far.
      if (chip.parentElement) return;
      cmd = lastPart(item, items, "p, li, pre");
      if (!cmd) { item.insertBefore(chip, item.firstChild); return; }
    }
    if (standsRight(item, chip, cmd)) return;
    const spot = cardSpot(item, cmd);
    spot.parentElement.insertBefore(chip, spot.nextSibling);
  }
  // ── end: where the card goes ─────────────────────────────────────────────

  // The outermost element that holds this turn and nothing else of the chat, so
  // that a hidden result leaves no empty bubble or buttons behind.
  function turnRow(item, items) {
    let row = item;
    for (let up = item.parentElement, n = 0; up && up !== document.body && n < 8; up = up.parentElement, n++) {
      for (const other of items || []) if (other !== item && up.contains(other)) return row;
      if (up.querySelector("textarea, input, [contenteditable='true']")) return item;
      if (up.textContent.length - item.textContent.length > 120) return row; // somebody else's words
      row = up;
    }
    return item; // no other turn shows where this one ends
  }
  // Marks a result that the user may hide (DISPLAY.hideResults): the card of the
  // command holds the same text. Some sites keep a question and its answer in one
  // container, so what may go is checked on every pass:
  // - the newest turn hides itself only, since its answer may come beside it;
  // - a row that something else moved into is given back;
  // - a turn that also carries the answer (injectedHidePart) hides its card only.
  const quietRows = new WeakMap();
  function markQuiet(item, next, items, quiet) {
    const chip = ownChip(item, items);
    // Written only when it changes: every write makes the turn be read again.
    if (chip && quiet) { if (!chip.dataset.zquiet) chip.dataset.zquiet = "1"; }
    else if (chip) delete chip.dataset.zquiet;
    const had = quietRows.get(item);
    const whole = !!chip && quiet && item.classList.contains("zs-hidden") && !injectedHidePart(item);
    const row = !whole ? null : next ? turnRow(item, items) : item;
    if (had && had !== row) delete had.dataset.zsRow;
    if (!row) { quietRows.delete(item); return; }
    if (!row.dataset.zsRow) row.dataset.zsRow = "1";
    quietRows.set(item, row);
  }

  // ── The inside of a card ─────────────────────────────────────────────────
  const put = (into, tag, cls, text) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (text != null) e.textContent = text;
    into.appendChild(e);
    return e;
  };
  function copyButton(b, text) {
    b.type = "button";
    b.title = "Copy";
    b.innerHTML = COPY_ICON;
    b.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const show = (state, words) => {
        b.dataset.state = state;
        b.title = words;
        b.innerHTML = state === "ok" ? ICONS.check : COPY_ICON;
        setTimeout(() => { delete b.dataset.state; b.title = "Copy"; b.innerHTML = COPY_ICON; }, 1600);
      };
      navigator.clipboard.writeText(text()).then(() => show("ok", "Copied"), () => show("bad", "The browser refused the copy"));
    });
  }
  // What was sent, what it changes in a file, and what came back. `card` is made
  // by ZSSteps.card(). Everything enters as text: it comes from a page or a tool.
  function cardView({ card, returned }, box = document.createElement("div")) {
    box.className = "zs-parts";
    box.textContent = "";
    const part = (label, copy) => {
      const head = put(box, "div", "zs-part-head");
      put(head, "span", "zs-part-tl", label);
      const more = put(head, "span", "zs-part-more");
      const b = put(head, "button", "zs-chip-copy");
      b.setAttribute("aria-label", `Copy: ${label}`);
      copyButton(b, () => copy);
      return more;
    };
    const change = card && card.change;
    if (change) {
      const more = part(change.note === "Every match" ? "Changes, every match" : change.note || "Changes", card.text);
      put(more, "span", "zs-part-path", change.path).title = change.path;
      if (change.adds) put(more, "span", "zs-part-n add", `+${change.adds}`);
      if (change.dels) put(more, "span", "zs-part-n del", `\u2212${change.dels}`);
      const pre = put(box, "pre", "zs-diff");
      for (const l of change.lines) put(pre, "span", "zs-d", l.t).dataset.k = l.k;
    }
    if (card && (card.rows.length || card.blocks.length)) {
      if (!change) part("Sent", card.text);
      if (card.rows.length) {
        const rows = put(box, "div", "zs-args");
        for (const [k, v] of card.rows) { put(rows, "span", "zs-arg-k", k); put(rows, "span", "zs-arg-v", v); }
      }
      for (const [k, v] of card.blocks) { put(box, "div", "zs-arg-k zs-arg-tl", k); put(box, "pre", "zs-part-pre", v); }
    }
    if (returned) {
      part("Returned", returned);
      put(box, "pre", "zs-part-pre", returned);
    }
    return box;
  }
  const cardFilled = (body) => typeof body === "string" ? !!body
    : !!body && !!(body.returned || (body.card && (body.card.text || body.card.change)));
  const cardSeen = new WeakMap(); // the drawn inside of a card → what it was drawn from
  function drawCard(chip, body) {
    const box = chip.querySelector(".zs-parts");
    if (!box) return;
    const sig = `${body.card ? body.card.text : ""}\n\u0000${body.returned || ""}`;
    if (cardSeen.get(box) === sig) return;
    cardSeen.set(box, sig);
    cardView(body, box);
  }
  // What a card of this turn holds: from the record of this page, or, in a chat
  // that was there before, from the call in the turn and the result below it.
  function cardContent(item, txt, name, cameBack) {
    let card = null;
    try {
      const calls = ZSParse.parseToolCalls(txt);
      if (calls && calls.length) card = ZSSteps.card(calls[calls.length - 1]);
    } catch { /* parser is advisory here; never break classification */ }
    const step = steps.byTurn(P.conversationKey(), turnKey(item));
    // Some sites number their turns, and the same number can be another turn
    // later: the call itself decides.
    if (step && step.card && step.name === name && (!card || card.text === step.card.text)) return step;
    return { card, returned: cameBack ? stripOutputPrefix(cameBack.trim()) : "" };
  }

  const decorate = {
    // Core renderer. opts: {label, detail, body, category, phase, cls, whole}.
    // body is plain text, or what cardView() draws: {card, returned}.
    chip(item, opts) {
      const { label, detail = "", body = "", category = "tool", phase, cls, whole } = opts;
      let chip = ownChip(item);
      const hasBody = cardFilled(body);
      const inParts = typeof body !== "string";
      // The sweep calls us on nearly every DOM mutation, and the detail string
      // changes character by character while a command streams. Rebuilding
      // innerHTML on every one of those re-created the spinner and the state
      // icon ~4x/s: the ring restarted (a visible BLINK), the icon-pop animation
      // never reached its end so a FINISHED card showed no icon at all
      // (measured 2026-11-18: done chip's svg stuck at opacity:0 inside
      // zs-icon-pop), and a card the user had expanded lost its `open` class on
      // the next pass. Build the shell ONCE, then patch icon/label/detail in
      // place and carry the open state across every repaint.
      if (!isTurnHost(item)) {
        // Detached/recycled turn (or the app shell): never paint a chip here.
        if (chip && chip.parentElement === item) chip.remove();
        return null;
      }
      if (!chip) chip = document.createElement("div");
      chipOwners.set(chip, item);
      // Open state outlives the NODE: ChatGPT/React replaces the turn's subtree
      // on unrelated updates, our chip element is re-created (chipGone), and the
      // fresh node has no `open` class - a card the user had just expanded
      // snapped shut ~1s later ("pas diklik ga mau kebuka", 2026-11-18). The
      // turn element (and its dataset) survives that churn, so the user's
      // decision is mirrored there and re-applied to every rebuilt chip.
      const wasOpen = chip.classList.contains("open") || item.dataset.zopen === "1";
      const keepEnter = chip.classList.contains("zs-chip-enter");
      const wantCls = `zs-chip cat-${category} ${cls || ""}${whole ? " zs-chip-whole" : ""}${wasOpen ? " open" : ""}${keepEnter ? " zs-chip-enter" : ""}`;
      if (chip.className.trim() !== wantCls.trim()) chip.className = wantCls;

      let head = chip.querySelector(".zs-chip-head");
      if (!head) {
        chip.innerHTML =
          `<div class="zs-chip-head">` +
            `<span class="zs-chip-ic"></span>` +
            `<span class="zs-chip-tx"></span>` +
            `<span class="zs-chip-dt"></span>` +
          `</div>`;
        head = chip.querySelector(".zs-chip-head");
        // Delegated once: the handler used to be re-bound on every innerHTML
        // rebuild, and the rebuild also wiped `open`, so a click looked dead.
        const toggleOpen = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (!chip.querySelector(".zs-chip-body")) return; // nothing to open
          const openNow = chip.classList.toggle("open");
          head.setAttribute("aria-expanded", String(openNow));
          if (openNow) item.dataset.zopen = "1";
          else delete item.dataset.zopen;
        };
        head.addEventListener("click", toggleOpen);
        head.addEventListener("keydown", (ev) => {
          if (ev.key !== "Enter" && ev.key !== " ") return;
          toggleOpen(ev);
        });
      }
      // Chevron exists only when there is a body to reveal.
      const cvNow = head.querySelector(".zs-chip-cv");
      if (hasBody && !cvNow) {
        head.insertAdjacentHTML("beforeend", `<span class="zs-chip-cv">${SVG('<polyline points="6 9 12 15 18 9"/>')}</span>`);
      } else if (!hasBody && cvNow) {
        cvNow.remove();
      }
      if (hasBody) {
        head.setAttribute("role", "button");
        head.setAttribute("tabindex", "0");
        head.setAttribute("aria-expanded", String(wasOpen));
      } else if (head.getAttribute && head.getAttribute("role")) {
        for (const name of ["role", "tabindex", "aria-expanded"]) head.removeAttribute(name);
      }
      let bodyNow = chip.querySelector(".zs-chip-body");
      if (bodyNow && (!hasBody || inParts !== !!bodyNow.querySelector(".zs-parts"))) {
        bodyNow.remove();
        bodyNow = null;
      }
      if (hasBody && !bodyNow) {
        chip.insertAdjacentHTML("beforeend", `<div class="zs-chip-body">` + (inParts ? `<div class="zs-parts"></div>`
          : `<button type="button" class="zs-chip-copy" aria-label="Copy"></button><pre></pre>`) + `<div class="zs-chip-foot"></div></div>`);
        const copy = chip.querySelector(".zs-chip-copy");
        if (copy) copyButton(copy, () => (chip.querySelector(".zs-chip-body pre") || {}).textContent || "");
      }

      // Icon: rewritten ONLY when the state changes, so the ring keeps turning
      // through the whole run and the settled tick pops exactly once.
      const icEl = chip.querySelector(".zs-chip-ic");
      const iconKey = `${category}|${phase}`;
      if (icEl && icEl.dataset.zicon !== iconKey) {
        icEl.dataset.zicon = iconKey;
        icEl.innerHTML = iconFor(category, phase);
      }
      const txEl = chip.querySelector(".zs-chip-tx");
      if (txEl && txEl.textContent !== label) txEl.textContent = label;

      // Entrance animation: once per turn+label, silent on repaint.
      const zanim = `${category}|${label}`;
      if (item.dataset.zanim !== zanim) {
        item.dataset.zanim = zanim;
        chip.classList.add("zs-chip-enter");
        setTimeout(() => chip.classList.remove("zs-chip-enter"), 300);
      }

      // Detail line: argument summary plus the live (run) or frozen (settled)
      // duration. Written here immediately - the 200ms ticker would otherwise
      // leave a fresh card showing the bare tool name.
      if (chip.querySelector(".zs-chip-dt")) {
        const dtEl = chip.querySelector(".zs-chip-dt");
        let dtText = detail;
        if (phase === "run" && item && item.dataset.zrunstart) {
          const ms = Date.now() - (+item.dataset.zrunstart || Date.now());
          const dur = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
          dtText = detail ? `${detail} · ${dur}` : dur;
        } else if (!whole && (phase === "done" || phase === "err" || phase === "idle")) {
          const keep = detail || item.dataset.zargs || "";
          dtText = [keep, item.dataset.zdurfinal || ""].filter(Boolean).join(" · ");
        }
        paintDetail(dtEl, dtText);
      }
      if (hasBody && inParts) drawCard(chip, body);
      else if (hasBody) {
        const pre = chip.querySelector(".zs-chip-body pre");
        if (pre && pre.textContent !== body) pre.textContent = body;
      }

      // LIVE DURATION. A running chip that only shows the tool NAME ("list_dir")
      // for the whole call reads as a stuck loader: the user cannot tell whether
      // anything is happening (report 2026-11-18, ChatGPT vs Claude's
      // "run_command command: bash · 39.0s"). The static detail (argument
      // summary) is painted above; here we stamp the start instant on the chip
      // so the global ticker can append the elapsed time to that same
      // .zs-chip-dt span - `path: x · 12.4s` - and keep it climbing.
      // The start is only set when absent so a re-render mid-run (detail
      // changed → innerHTML rebuilt) keeps counting from the real start.
      if (phase === "run" && !whole) {
        if (!item.dataset.zrunstart) item.dataset.zrunstart = String(Date.now());
        // Remember the argument summary so the settled card can still show
        // "path: … · 1.3s" after the loop stops passing it.
        if (detail) item.dataset.zargs = detail;
        chip.dataset.zstart = item.dataset.zrunstart;
        chip.dataset.zdt = detail || "";
      } else {
        // Freeze the total run time before dropping the start stamp, so the
        // done/err card keeps a final duration instead of losing it entirely.
        if (item && !whole && item.dataset.zrunstart &&
            (phase === "done" || phase === "err" || phase === "idle")) {
          const ms = Date.now() - (+item.dataset.zrunstart || Date.now());
          item.dataset.zdurfinal = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
          const dtEl = chip.querySelector(".zs-chip-dt");
          if (dtEl && !dtEl.textContent) {
            const keep = detail || item.dataset.zargs || "";
            const text = [keep, item.dataset.zdurfinal].filter(Boolean).join(" · ");
            if (text) paintDetail(dtEl, text);
          }
        }
        delete item.dataset.zrunstart;
        delete chip.dataset.zstart;
        delete chip.dataset.zdt;
      }

      if (whole) {
        // Fully injected turn (result / sys) → hide what carries the injected
        // text. On a dual-side turn that is only the user bubble, so the
        // model's answer in the same container survives (see injectedHidePart).
        // A recycled turn may bring a card that stood below a command.
        if (chip.parentElement !== item || item.firstElementChild !== chip) item.insertBefore(chip, item.firstChild);
        hideInjectedWhole(item);
        if (typeof P.onCamouflage === "function") {
          try { P.onCamouflage(item, { whole: true, cls: cls || "", phase: phase || "" }); } catch { }
        }
      } else {
        unhideInjectedWhole(item);
        // findToolBlockSpot ALSO applies the .zs-tool-hide classes (its real job);
        // we call it for that even when we don't use its returned position.
        const spot = P.findToolBlockSpot(item, chip);
        if (P.chipAtItemLevel) {
          seatCard(item, chip, getItemSet());
        } else if (spot) {
          spot.parent.insertBefore(chip, spot.ref);
        } else if (!chip.parentElement) {
          item.insertBefore(chip, item.firstChild);
        }
      }
      item.dataset.zs = cls || "1";
      // Remember the exact opts so a chip wiped by a site re-render can be
      // rebuilt identically (see ensureOwnedChip / the chipGone guards).
      item.__zsChip = { ...opts };
      return chip;
    },

    // Re-apply a loop-owned chip after a site re-render wiped it (chip removed
    // and/or the .zs-tool-hide classes stripped). The loop owns the label/phase,
    // so we rebuild from the stored opts rather than re-running classification.
    ensureOwnedChip(item, itemSet) {
      const opts = item.__zsChip;
      if (!opts) return;
      const items = itemSet !== undefined ? itemSet : getItemSet();
      const chipEl = ownChip(item, items);
      const chipGone = !chipEl;
      const rawVisible = !opts.whole && rawShown(item, items);
      // The site can also put new text or its row of buttons between the card and
      // its place, without touching the card itself.
      const drifted = !opts.whole && !chipGone && cardMoved(item, chipEl, items);
      if (chipGone || rawVisible || drifted) {
        // Tracker: the site wiped a loop-owned chip (re-render/node churn).
        diag("chip.rebuild", { name: opts.label, phase: opts.phase, chipGone, rawVisible, drifted });
        this.chip(item, opts);
      }
    },

    // owned=true → the agentic loop manages this item; the observer backs off.
    toolBox(item, name, phase, detail, owned, body, category) {
      if (!item) return;
      // Tracker: every phase TRANSITION of a command chip, with who drove it.
      // "loop" = the agentic loop (authoritative), "sweep" = DOM classification.
      if (item.dataset.zphase !== phase) {
        diag("chip.phase", {
          name, from: item.dataset.zphase || "(new)", to: phase,
          by: owned ? "loop" : "sweep", detail: detail || "",
        });
      }
      const cls = phase === "run" ? "run" : phase === "err" ? "err" : phase === "idle" ? "idle" : "done";
      this.chip(item, {
        label: name, detail: detail || "", body: body || "",
        category: category || ZS.toolCategory(name), phase, cls,
      });
      item.dataset.zphase = phase;
      if (owned) item.dataset.zloop = "1";
    },

    classify(item, next, itemSet) {
      const items = itemSet !== undefined ? itemSet : getItemSet();
      if (item.dataset.zloop) { this.ensureOwnedChip(item, items); return; } // loop owns it
      const txt = turnText(item); // excludes thinking AND our chip

      // NOTE on the "needs re-apply" guards below: some sites (Gemini/Angular)
      // re-render a turn's CHILDREN on every update - our chip and the
      // .zs-tool-hide classes are wiped while the dataset flags on the turn
      // element itself survive. So "already decorated" must always be
      // double-checked against the chip actually being present in the DOM.
      const chipNowOwn = ownChip(item, items);
      const chipGone = !chipNowOwn;

      // 1a. A mid-session RE-STATEMENT of the system prompt. Checked before the
      //     bootstrap branch because it carries SYS_MARKER too (that marker is
      //     what hides it), and without this it inherited the bootstrap's
      //     "Starting Up" gear - which reads as if the agent restarted, exactly
      //     the confusion Seb reported. Never animated: nothing is starting.
      if (txt.includes(ZS.RESEND_MARKER) || (typeof P.isResendTurn === "function" && P.isResendTurn(item, txt))) {
        if (item.dataset.zs !== "resend" || chipGone) {
          // The rider travels ON a tool result, so this one turn is both things.
          // Name the tool in the detail rather than dropping it - otherwise that
          // result is the only one in the conversation with no visible outcome.
          const m = txt.match(/Output of '([^']+)'/);
          this.chip(item, {
            label: "Reminder",
            detail: m ? `with ${m[1]} result` : "",
            category: "remind", phase: "remind", cls: "sys", whole: true,
          });
          item.dataset.zs = "resend";
          item.dataset.zphase = "remind";
        }
        return;
      }

      // 1. System-prompt bootstrap turn → animated while starting, gear when done.
      if (isSysTurn(item, txt)) {
        const phase = A.starting ? "run" : "sys";
        if (item.dataset.zs !== "sys" || item.dataset.zphase !== phase || chipGone) {
          this.chip(item, { label: A.starting ? "Starting up" : "Session started", category: "tool", phase, cls: "sys", whole: true });
          item.dataset.zphase = phase;
        }
        return;
      }

      // 2. Injected result / ERROR / note turns. ALWAYS a user turn we sent,
      //    keyed off our fixed output shapes (never command keywords).
      if (P.isUserItem(item) && ZSParse.isInjectedFeedback(txt)) {
        const isErr = /^\s*ERROR\b/.test(txt);
        const m = txt.match(/Output of '([^']+)'/) || (isErr && txt.match(/^\s*ERROR calling '([^']+)'/));
        // Reload-proof image detection: a feedback carrying an image ends with the
        // IMAGE_FEEDBACK_RE marker. Learn the tool (persisted) so its command turn
        // above AND its next call get the "screen" chip even with no loop running.
        const hasImg = !isErr && IMAGE_FEEDBACK_RE.test(txt);
        if (hasImg && m) rememberImageTool(m[1]);
        const sig = (m ? m[1] : "note") + "|" + (isErr ? "err" : hasImg ? "img" : "result");
        if (item.dataset.zsig !== sig || !injectedWholeHidden(item) || chipGone) {
          this.chip(item, {
            label: m ? `${m[1]} · result` : isErr ? "Error" : "result",
            category: hasImg ? "screen" : m ? ZS.toolCategory(m[1]) : "tool",
            body: txt, phase: isErr ? "err" : "result",
            cls: isErr ? "err" : "result", whole: true,
          });
          item.dataset.zsig = sig;
        }
        const quietResult = !!m && !isErr && !hasImg && !ZSQueue.hasNote(txt);
        markQuiet(item, next, items, quietResult);
        return;
      }

      // 2b. FALLBACK for a command turn whose raw tool-call text is no longer
      // readable (e.g. Qwen disposes/never fully renders an off-screen Monaco
      // code block on a COLD page load - the dataset.zsCode cache only helps
      // WITHIN a session, since it needs to observe the block live to capture
      // it before disposal; reported live: every past tool-call chip vanished
      // after a page reload, leaving only its "· result" box). The turn's own
      // text no longer "looks like" a command, but the VERY NEXT turn being
      // our injected result (`Output of 'name'`) is definitive proof it WAS
      // one - settle it from that evidence instead of leaving the chip gone.
      if (P.isAssistantItem(item) && !ZSParse.hasCommandShape(txt) &&
        next && P.isUserItem(next)) {
        const nt = turnText(next);
        const m = nt.match(/^\s*Output of '([^']+)'/);
        if (m) {
          const isErr = /^\s*ERROR\b/.test(nt);
          const phase = isErr ? "err" : "done";
          if (item.dataset.zphase !== phase || chipGone) {
            this.toolBox(item, m[1], phase, "", false, { card: null, returned: stripOutputPrefix(nt.trim()) });
          }
          return;
        }
      }

      // 3. Assistant command turns → live loading while streaming, ✓ when done.
      // ONLY in a real snapgentV3 session (started or bootstrapping). Without
      // this gate, a plain never-started chat where the model merely EXPLAINS
      // the command format (a {"command":...} example in its answer) got the
      // example MASKED behind a tool chip - hiding genuine content the user
      // asked for. Same principle as domHasZsSignal: a command shape alone is
      // not proof of a session. (Branches 1/2 above key off OUR OWN injected
      // markers, which only exist in real sessions, so they need no gate.)
      if (P.isAssistantItem(item) && ZSParse.hasCommandShape(txt) &&
        (A.started || A.starting)) {
        // Regenerate transition (see zRegenLen capture in regenResume): the site is
        // still showing the OLD command text after a post-stop regenerate, before it
        // wipes and re-streams. Keep the coherent red "stopped" look instead of
        // re-animating the stale old call as a fresh "run" spinner. Clears the moment
        // the content is actually replaced (stream length drops below the captured
        // baseline) or a short safety window elapses, after which normal
        // classification paints the freshly regenerated command.
        if (item.dataset.zRegenLen) {
          const baseLen = Number(item.dataset.zRegenLen);
          const armedAt = Number(item.dataset.zRegenAt || 0);
          const replaced = txt.length < baseLen - 8;      // old content wiped
          const expired = Date.now() - armedAt > 6000;    // safety fallback
          if (!replaced && !expired) {
            const nm = ZSParse.toolNameFromText(txt) || "command";
            this.toolBox(item, nm, "err", "stopped", false);
            return;
          }
          delete item.dataset.zRegenLen;
          delete item.dataset.zRegenAt;
        }
        // A turn the user manually halted (Stop / native stop) stays "stopped" -
        // never let this sweep repaint it ✓ done (or worse, re-spin it) just
        // because generation is still settling. The dataset marker is set where we
        // halt, but on Arena the A/B carousel re-renders the turn node on every
        // token, wiping the marker - so the spinner came back even after Stop. Also
        // derive "stopped" from the userStopped latch (which survives node swaps)
        // for the last turn; it's cleared on the next user message / deliberate
        // resume, so a settled turn is never falsely frozen later.
        // A turn that is GENERATING again (or whose tool the loop is actively
        // running), with NO active user-stop latch, has been REGENERATED - it is no
        // longer the halted turn. Clear its stale halt so isRememberedHalted (index
        // + text-prefix based) can't keep repainting the FRESH command red: a Gemini
        // regenerate reuses the same assistant index and a similar opening prefix,
        // so the old halt otherwise matches and the running command shows "stopped"
        // (red) until it settles. Gated on !A.userStopped so a real Stop that is
        // still settling (isGenerating can lag true for a beat) is NEVER cleared.
        const regenerating = !A.userStopped && (
          (item === P.lastAssistant() && P.isGenerating()) ||
          (A.running && A.toolItem === item)
        );
        if (regenerating) { delete item.dataset.zStopped; forgetHalted(item); }
        const stopped = !regenerating && (
          item.dataset.zStopped === "1" ||
          (A.userStopped && item === P.lastAssistant()) ||
          isRememberedHalted(item, txt));
        // Self-heal: a site re-render that swapped this turn's node wiped the
        // dataset marker - re-stamp it so the stop survives the next wipe of
        // the A.userStopped latch (a fresh user message clears it by design).
        if (stopped && item.dataset.zStopped !== "1") {
          item.dataset.zStopped = "1";
          diag("chip.rehalt", { name: ZSParse.toolNameFromText(txt) });
        }
        // The loop already SETTLED this very call (tool finished, we're waiting
        // for the model's next turn) but the site swapped the turn's DOM node,
        // wiping the chip, the zloop ownership AND the __zsChip opts. Without
        // this, the fresh node re-classifies as a spinning "run" chip (A.running
        // is still true) on an already-executed call. Re-own it with the settled
        // outcome. The count guard skips this once the model's NEXT turn exists,
        // so a follow-up call to the same tool still classifies live.
        if (!stopped && A.running && !A.toolRunning && A.toolSettle &&
          // Same TURN check. Node identity when available (virtualization-proof:
          // on Qwen the count doesn't grow for a new turn, and a back-to-back
          // call to the same tool defeats the name guard - the old outcome then
          // repainted the STREAMING next turn's chip as done/err). Falls back to
          // the count guard for providers without lastAssistantId.
          (A.toolSettle.id !== undefined && P.lastAssistantId
            ? P.lastAssistantId() === A.toolSettle.id
            : A.toolSettle.count === P.assistantCount()) &&
          item === P.lastAssistant() &&
          ZSParse.toolNameFromText(txt) === A.toolName) {
          diag("chip.reown", { name: A.toolName, phase: A.toolSettle.phase });
          this.toolBox(item, A.toolName, A.toolSettle.phase, A.toolSettle.detail,
            true, A.toolSettle.body, A.toolSettle.category);
          return;
        }
        // Is this command turn the IN-FLIGHT call - the one a running loop or the
        // bootstrap is about to own? The tell: it has NO injected result turn after
        // it yet. Every ALREADY-EXECUTED command turn is followed by its injected
        // result (a user turn matching isInjectedFeedback), so keying off that,
        // rather than item === lastAssistant(), robustly separates the in-flight
        // turn from settled history. This gives us the best of both:
        //  - The Kimi/bootstrap flash fix: while a loop/bootstrap is active, the
        //    in-flight turn stays "run" in the window between generation ending and
        //    the loop painting its own chip, WITHOUT depending on the flickery
        //    lastAssistant() (Kimi's Vue swaps the node) - no premature green flash.
        //  - No re-spin on REVISIT: when a started chat is re-opened and the loop
        //    or bootstrap runs again, every PAST command turn already has its result
        //    below it, so it settles to "done" instead of every old chip re-loading
        //    to a blue spinner (the Arena "all chips restarted loading" report).
        const resultAfter = next && P.isUserItem(next) &&
          ZSParse.isInjectedFeedback(turnText(next));
        const inFlight = (A.running || A.starting) && !resultAfter;
        // Regenerate grace: keep the freshly-regenerated command turn "run" in the
        // gap between regenResume clearing the stop latch and the watchdog starting
        // the loop, so it never flashes a premature ✓ "done" (see regenResume). The
        // anchor slides with generation and expires ~2.5s after it truly stops.
        const resumeGrace = A.resumeArmed && item === P.lastAssistant() &&
          Date.now() - (A.resumeArmedAt || 0) < 2500;
        const live = !stopped && (
          inFlight || resumeGrace || (item === P.lastAssistant() && P.isGenerating())
        );
        // Orphaned command: a COMPLETE command turn that is the last assistant with
        // NO result below it, not live and not loop-owned, whose generation is now
        // stale (typically the page/extension was reloaded while this command sat
        // un-executed). The auto-resume watchdog deliberately refuses to run a
        // reload-restored generation (the "execute_luau leaked into the new chat"
        // leak guard - same lastGenAt staleness test used here), so it will NEVER
        // execute. Painting it a green ✓ "done" falsely implies the tool ran and
        // succeeded; show a neutral, greyed "not run" state instead (cosmetic only -
        // we intentionally do NOT auto-execute it).
        // A command turn we have no evidence ever executed: not loop-owned, no
        // injected result below it, and not in the off-DOM executed memory (the
        // memory keeps this virtualization-safe - a scrolled-back turn whose result
        // detached is still known-executed and never mislabelled).
        const neverRun = !item.dataset.zloop && !resultAfter &&
          !isRememberedExecuted(item, txt);
        // Superseded orphan: abandoned command - a NEWER assistant turn exists below
        // it yet it never ran (e.g. stopped then regenerated into a fresh turn on
        // Qwen). It will never execute, so it must show neither a green ✓ "done" NOR
        // a live spinner. inFlight is not turn-specific: with the loop running the
        // NEW turn, this old no-result turn would otherwise also read as "run" - the
        // "both the old and the new chip spinning at once" seen live.
        const supersededOrphan = neverRun && item !== P.lastAssistant();
        // Reload orphan: the LAST command turn, not live, whose generation is stale -
        // the page/extension was reloaded while it sat un-executed and the watchdog
        // refuses to run a reload-restored generation (leak guard). Also never a
        // false green ✓; show a neutral, greyed "not run" (we do NOT auto-execute it).
        // Tied to RESUME_FRESH_MS, never a separate literal: this must not paint
        // "not run" while the resume watchdog is still entitled to execute the
        // command. With the two numbers out of step (8s here vs the watchdog's
        // window) a command that WAS about to run got labelled dead first.
        const staleLastOrphan = neverRun && item === P.lastAssistant() && !live &&
          Date.now() - A.lastGenAt > RESUME_FRESH_MS;
        const orphanPending = !stopped && (supersededOrphan || staleLastOrphan);
        // Handoff window: a JUST-finished last-assistant command with no result yet
        // that the loop has not taken over (A.running not yet true, so `live` is
        // false). Without this it flashes a premature ✓ "done" for the frames
        // between generation ending and the loop starting, THEN re-spins when the
        // loop paints its own chip - most visible on the instant virtual commands
        // (list_mcp_servers/list_commands). Keep it spinning instead; staleLastOrphan
        // takes over after 8s if the loop genuinely never runs it.
        // Same window as the watchdog: while it can still fire, the honest state
        // is "waiting to run" (spinner), not a settled verdict either way.
        const pendingExec = !stopped && !orphanPending && !live &&
          neverRun && item === P.lastAssistant() && Date.now() - A.lastGenAt <= RESUME_FRESH_MS;
        let phase = stopped ? "err" : (orphanPending ? "idle" : ((live || pendingExec) ? "run" : "done"));
        // A SUPERSEDED command (a newer command turn sits below it) was never a
        // failure: the loop deliberately ran the later block instead. Painting it
        // "not run" read as "the tool you asked for never ran" (user report
        // 2026-11-20) when the truth is "this block was skipped because the reply
        // went on to name another command". Keep the grey idle state, but say what
        // happened. The genuinely dead case (stale LAST turn after a reload) keeps
        // "not run": there the command really did never execute.
        let detail = stopped ? "stopped"
          : (staleLastOrphan ? "not run" : (supersededOrphan ? "skipped" : ""));
        // A DSML turn is the model calling a tool in its OWN markup, which can
        // never be executed - it always resolves to the "dsml" parse_error. So
        // once it has FINISHED streaming, "waiting to run" (spinner) and "not
        // run" (grey) are both wrong: it is not pending, it is already decided.
        // Left alone it inherited pendingExec and span for the whole
        // RESUME_FRESH_MS window before settling grey (reported live 2026-08-22).
        // Gated on !live on purpose: while the model is still WRITING the block
        // it must behave like any other command and show the spinner, or a slow
        // generation gives the user no feedback at all that anything is happening
        // - the chip paints "run" as it streams, then repaints red here the
        // moment generation ends. When our error result lands below, the
        // error-aware settle just below is skipped (phase is no longer "done") so
        // the more precise "bad format" wording survives.
        if (!stopped && !live && phase !== "err" && ZSParse.DSML_RE.test(txt)) {
          phase = "err"; detail = "wrong format";
        }
        // Error-aware settle: a command whose injected result RIGHT BELOW is an
        // ERROR must never wear a green ✓. The loop paints this correctly while
        // it owns the turn, but a revisited conversation (or a node swap that
        // dropped ownership) re-derives the phase here - from the conversation
        // itself, so it stays correct without any loop state.
        let cameBack = "";
        if (phase === "done" && next && P.isUserItem(next)) {
          const nt = turnText(next);
          if (ZSParse.isInjectedFeedback(nt)) cameBack = nt;
          // feedbackIsError also catches an MCP tool's in-body error (the result
          // reads "Output of '…': Error executing code…", which our ERROR prefix
          // test would miss - the Blender case), so a revisited conversation
          // re-settles it red, matching what the loop painted live.
          if (ZSParse.isInjectedFeedback(nt) && feedbackIsError(nt)) {
            phase = "err"; detail = ZSSteps.reason(nt) || "error";
            if (item.dataset.zphase !== "err") diag("chip.errSettle", { name: ZSParse.toolNameFromText(txt) });
          }
        }
        // ARGUMENT SUMMARY while the call is live. This branch paints detail=""
        // for run/idle by design (the loop used to own that text), but it ALSO
        // repaints on rawVisible/chipGone - which silently WIPED the loop's
        // `path: …` detail and left a bare tool name spinning (2026-11-18
        // report). Re-derive the summary from the command block itself, so the
        // chip reads `list_dir  path: immersed-tube-tunnel · 3.1s` no matter who
        // repainted it. Static part only; the ticker appends the elapsed time.
        if (!detail && (phase === "run" || phase === "idle" || phase === "done" || phase === "err")) {
          try {
            const calls = look.fact(item, "calls", () => ZSParse.parseToolCalls(txt));
            if (calls && calls.length) {
              const last = calls[calls.length - 1];
              detail = phase === "done" && cameBack ? settledLine(item, last, cameBack) : argSummary(last);
              // Keep the settled summary on the turn: a later repaint (rawVisible
              // flip, site re-render) passes detail="" and would otherwise blank
              // the argument line of an already-settled card.
              if (detail && (phase === "done" || phase === "err") && item.dataset.zargs !== detail) item.dataset.zargs = detail;
            }
          } catch { /* parser is advisory here; never break classification */ }
        }
        // A command block that is VISIBLE right now: its hide classes live on
        // child nodes that sites like Gemini re-create on every update, and the
        // block may render only AFTER the chip was first placed mid-stream.
        const rawVisible = rawShown(item, items);
        // A tool learned to return images gets the "screen" chip even though its
        // name alone wouldn't reveal it (parity with Roblox screen_capture). The
        // fact can land AFTER this turn first settled (imageTools loads from
        // storage async, or the result turn below is classified later the same
        // pass), so repaint when the current chip's category is stale too - the
        // phase-only guard would otherwise freeze it on the generic wrench.
        const nm = ZSParse.toolNameFromText(txt);
        const cat = A.imageTools.has(bareToolName(nm)) ? "screen" : undefined;
        const chipNow = chipNowOwn;
        const catStale = cat === "screen" && chipNow && !chipNow.classList.contains("cat-screen");
        // The result below a reloaded card can be rendered after the card itself.
        const backMissing = !!cameBack && item.dataset.zback !== "1";
        // Chip drift (seen on Kimi): the RUN chip is painted by
        // the SWEEP (owned=false, no zloop) until the loop takes over at
        // tool.start ~2s later, so ensureOwnedChip's drift fix (zloop-only) does
        // NOT run during that window. Meanwhile Vue mounts the copy/regenerate
        // toolbar (chipTrailRef) and inserts it ABOVE our chip node, flashing the
        // action buttons over the chip until something repaints it. Detect that
        // drift here too so the sweep re-seats the chip (chip() re-anchors before
        // trailRef) without waiting for the loop. Mirrors ensureOwnedChip.
        const drifted = !!chipNow && cardMoved(item, chipNow, items);
        if (item.dataset.zphase !== phase || chipGone || rawVisible || catStale || drifted || backMissing) {
          // Tracker: WHY the sweep chose this phase (only when it changes -
          // chipGone/rawVisible repaints of the same phase stay silent).
          if (item.dataset.zphase !== phase) {
            // Extra suspicion flag: a command that settled ✓ done while it is
            // still the LAST assistant with NO injected result below it - the
            // exact shape of the "chip shows done but the model is still writing"
            // report. genDebug() (if the provider exposes it) breaks isGenerating
            // into its sub-signals so we can see WHICH one flickered false.
            const suspectDone = phase === "done" &&
              item === P.lastAssistant() && !resultAfter;
            diag("chip.why", {
              name: nm, to: phase,
              stopped, live, inFlight, resumeGrace, pendingExec,
              isLast: item === P.lastAssistant(), resultAfter,
              gen: P.isGenerating(), run: A.running, starting: A.starting,
              zStopped: item.dataset.zStopped === "1",
              remembered: isRememberedHalted(item, txt),
              lastGenAgoMs: Date.now() - A.lastGenAt,
              suspectDone,
              ...(P.genDebug ? { g: P.genDebug() } : {}),
            });
          }
          this.toolBox(item, nm, phase, detail, false, cardContent(item, txt, nm, cameBack), cat);
          if (cameBack) item.dataset.zback = "1";
        }
        return;
      }

      // A user-halted turn whose CONTENT the site cleared. Arena's native stop
      // (which our Stop button clicks) empties the turn's .prose and shows
      // "Generation stopped" - so the command JSON vanishes, branch 3's command
      // shape no longer matches, and the empty-text guard just below would bail
      // every sweep, freezing a spinning "run" chip forever. Settle any lingering
      // run chip to "stopped" right here, BEFORE that guard. Idempotent: skips
      // once already at the err phase.
      const haltedTurn =
        item.dataset.zStopped === "1" ||
        (A.userStopped && item === P.lastAssistant());
      if (haltedTurn && P.isAssistantItem(item) && item.dataset.zphase !== "err"
        && chipNowOwn) {
        const tx = chipNowOwn.querySelector(".zs-chip-tx");
        const name = ZSParse.toolNameFromText(txt) || (tx && tx.textContent) || "tool";
        this.toolBox(item, name, "err", "stopped", false);
        return;
      }

      // Transient empty render (Angular swaps a turn's subtree before refilling
      // it): the text vanishes for a frame. Never strip a decorated turn on
      // that - the next sweep re-evaluates it with real content.
      if (!txt.trim() && (item.dataset.zphase || item.dataset.zs)) return;

      // 4. Plain text turn. If this node still wears decoration (a recycled
      //    virtualized node), strip it so we never hide genuine content.
      if (item.dataset.zs || item.dataset.zphase || chipNowOwn) {
        // Tracker: a decorated node re-classified as PLAIN TEXT (virtualized
        // node recycled, or the turn's command text vanished) - its decoration
        // (chip + zStopped marker) is stripped here. If a chip "un-settles"
        // mysteriously, this is the smoking gun to look for.
        diag("chip.reset", { was: item.dataset.zphase || item.dataset.zs || "chip-only" });
        resetDecoration(item);
      }
    },

    sweep() { look.pass(() => this.sweepTurns()); },
    sweepTurns() {
      // Strip chips that escaped their turn (detached/recycled nodes). They are
      // what parked a spinning card on top of the site's own header.
      for (const stray of document.querySelectorAll(".zs-chip")) {
        const host = stray.parentElement;
        if (host && !isTurnHost(host)) stray.remove();
      }
      // Pass each turn's FOLLOWING turn too: a command chip needs it to know
      // whether its injected result was an ERROR (error-aware settle above).
      const items = P.allItems();
      const itemSet = new Set(items);
      for (let i = 0; i < items.length; i++) this.classify(items[i], items[i + 1] || null, itemSet);
      // Safety net for stopped turns whose chip lives OUTSIDE the enumerated
      // message list. On Arena an A/B comparison renders each candidate as a
      // slide in the carousel's OWN nested <ol>, not the main flex-col-reverse
      // list - so allItems()/classify never see that node and a "run" spinner
      // left by a Stop would spin forever. zStopped is only ever set on a
      // deliberate halt, so settling any run-phase chip under such a node is
      // safe wherever it lives. Idempotent: skips once at the err phase.
      for (const chip of document.querySelectorAll(".zs-chip.run")) {
        let item = chip.parentElement;
        while (item && !(item.dataset && item.dataset.zStopped)) item = item.parentElement;
        if (item && item.dataset.zphase !== "err" && (!chipOwners.has(chip) || chipOwners.get(chip) === item)) {
          const tx = chip.querySelector(".zs-chip-tx");
          this.toolBox(item, (tx && tx.textContent) || "tool", "err", "stopped", false);
        }
      }
    },
  };

  // ════════════════════════════════════════════════════════════════════════
  //  UI  (control panel, onboarding, stop button, banners, toast, input cover)
  // ════════════════════════════════════════════════════════════════════════
  const ui = (() => {
    const CLOSE_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6 6 18"/></svg>`;
    let root, bar, stateEl, actionBtn, stopBtn, targetSelect, switchBtn, menuEl, unstableEl, hideBtn, dotBtn;
    let hudHidden = false; // collapsed status card → round button (persisted)
    let applyHud = () => { };
    let toggleBar = () => { }, toggleKey = "", queueKey = "";
    const showBar = (on) => { if (on === hudHidden) toggleBar(); };
    // The switches of an open Settings panel follow a key, another tab or the popup.
    const markSwitch = (id, on) => { const box = document.getElementById(id); if (box) box.checked = on; };
    let queuePanel = null; // #zs-queue, built by queueApi, placed by placeQueue()
    let targetBtn, targetMenuEl, stepsBtn, stepsMenuEl;
    let cover, coverRaf, barRaf;
    let openMenuFn = null; // set by build(); lets the popup force the panel open via runtime message
    let bridgeOk = false, workspaceReady = false, workspaceProbePending = false, workspaceProbeAt = 0;
    let workspaceProbeFails = 0;
    let studioDown = false, placeDown = false, appDown = false, addonOk = false, studioProcUp = false;
    let wasConnected = false, bridgeBannerEl = null;

    const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

    // Puts a menu above what opened it, or below it (see menuSpot), lined up with
    // its left edge or, with `toRight`, its right one, and always on the screen.
    function placeMenu(el, a, toRight) {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const w = Math.min(el.offsetWidth || 270, vw - 16);
      const left = Math.max(8, Math.min(toRight ? a.right - w : a.left, vw - w - 8));
      const above = a.top - 16;
      el.style.left = `${Math.round(left)}px`;
      el.style.right = "auto";
      if (menuSpot(el.scrollHeight + 2, above, vh - a.bottom - 14) === "above") {
        el.style.top = "auto";
        el.style.bottom = `${Math.round(vh - a.top + 6)}px`;
        el.style.maxHeight = `${Math.max(100, Math.min(above, vh - 16))}px`;
      } else {
        const top = Math.min(vh - 108, a.bottom + 6);
        el.style.top = `${Math.round(top)}px`;
        el.style.bottom = "auto";
        el.style.maxHeight = `${Math.max(100, vh - top - 8)}px`;
      }
    }
    // The Switch AI menu lines up with the bar; placeBar() calls this every frame.
    function positionMenu(anchor) {
      if (menuEl && !menuEl.hidden) placeMenu(menuEl, anchor, true);
    }

    // Which item an arrow key goes to, by where the items are on screen, so a
    // list and a three-column grid need no code of their own.
    function stepItem(rects, at, key) {
      const last = rects.length - 1;
      if (last < 0) return -1;
      if (key === "Home") return 0;
      if (key === "End") return last;
      if (at < 0) return key === "ArrowUp" ? last : 0;
      if (key === "ArrowRight") return Math.min(last, at + 1);
      if (key === "ArrowLeft") return Math.max(0, at - 1);
      const from = rects[at];
      let best = at, score = Infinity;
      rects.forEach((r, i) => {
        const gap = key === "ArrowDown" ? r.top - from.bottom : from.top - r.bottom;
        if (i === at || gap < -4) return;
        const s = gap * 10 + Math.abs(r.left + r.right - from.left - from.right) / 2;
        if (s < score) { score = s; best = i; }
      });
      return best;
    }

    // The menus of the bar: { el, btn, also } with `also` a second thing that
    // opens it. One is open at a time.
    const menus = [];
    // The one place that opens and closes a bar menu, so its button always says
    // whether it is open. Runs every frame while the bar is hidden: no needless writes.
    function setMenu(el, open) {
      if (!el || el.hidden === !open) return;
      el.hidden = !open;
      const m = menus.find((x) => x.el === el);
      if (m) m.btn.setAttribute("aria-expanded", String(!!open));
    }
    function closeMenus(but) {
      for (const m of menus) if (m.el !== but) setMenu(m.el, false);
    }
    // Gives a menu its button. `render` fills it on opening; `place` positions it
    // every frame while it is open (the Switch AI menu is placed by placeBar).
    function addMenu({ el, btn, also, render, place }) {
      menus.push({ el, btn, also });
      const tick = () => { if (!el.hidden) { place(); requestAnimationFrame(tick); } };
      const toggle = (e) => {
        if (e) e.stopPropagation();
        closeMenus(el);
        setMenu(el, el.hidden);
        if (el.hidden) return;
        render();
        if (place) tick();
      };
      btn.addEventListener("click", toggle);
      document.addEventListener("click", (e) => {
        if (!el.hidden && ![el, btn, also].some((x) => x && x.contains(e.target))) setMenu(el, false);
      }, true);
      wireMenu(el, btn);
      return toggle;
    }

    // Above the bar when the menu fits there, else wherever there is more room.
    function menuSpot(want, above, below) {
      return above >= want || above >= below ? "above" : "below";
    }

    // The keys of both bar menus: Escape closes and gives the focus back, arrow
    // keys walk through the items.
    // The keys are taken on the window, before the site: on several sites Escape
    // also stops the answer that is being written.
    function wireMenu(el, btn) {
      const items = () => [...el.querySelectorAll("button, input")].filter((x) => !x.disabled);
      const focusCurrent = () => {
        const all = items();
        const first = all.find((x) => x.getAttribute("aria-checked") === "true") || all[0];
        if (first) first.focus({ preventScroll: true });
      };
      // detail 0 = opened from the keyboard: go straight to the items.
      btn.addEventListener("click", (e) => { if (e.detail === 0 && !el.hidden) focusCurrent(); });
      window.addEventListener("keydown", (e) => {
        if (el.hidden) return;
        const inside = el.contains(document.activeElement);
        if (e.key === "Escape") {
          setMenu(el, false);
          if (inside) btn.focus({ preventScroll: true });
        } else if (/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(e.key) && (inside || document.activeElement === btn)) {
          const all = items();
          const to = stepItem(all.map((x) => (x.closest(".zs-mcp-row") || x).getBoundingClientRect()),
            all.indexOf(document.activeElement), e.key);
          if (all[to]) all[to].focus();
        } else return;
        e.preventDefault();
        e.stopImmediatePropagation();
      }, true);
    }

    function build() {
      root = document.createElement("div");
      root.id = "zs-root";
      // One consolidated status bar, anchored just above the site's composer
      // (positioned every frame by placeBar). It carries everything: live status,
      // the primary action (Start / Stop) and a "more"
      // menu (other AI sites and options). No floating panel,
      // no overlay on the input - the composer stays fully usable for plain chat.
      root.innerHTML = `
        <div id="zs-bar" role="group" aria-label="Sub-In Connect">
          <span id="zs-state" role="status"></span>
          <button id="zs-steps" type="button" hidden aria-haspopup="dialog" aria-expanded="false">${STEPS_ICON}<span class="zs-steps-n"></span></button>
          ${P.unstableWarning ? `<button id="zs-unstable" type="button" aria-label="This site may be unstable. Show why" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5"/><path d="M12 17.4v.1"/></svg></button>` : ""}
          <div class="zs-target-wrap" title="Choose which MCP server receives commands">
            <select id="zs-target" aria-label="MCP target" hidden tabindex="-1">
              <option value="none">None</option>
              <option value="vscode">VS Code</option>
              <option value="roblox">Roblox Studio</option>
            </select>
            <button id="zs-target-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="Choose MCP target"><svg class="zs-pill-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3v5"/><path d="M15 3v5"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/></svg><span id="zs-target-name"></span><svg class="zs-pill-cv" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></button>
          </div>
          <button id="zs-switch" type="button" aria-haspopup="dialog" aria-expanded="false" aria-label="Switch AI and options" title="Switch AI and options"><svg class="zs-pill-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v11H10l-4.5 4v-4H4z"/></svg><span id="zs-switch-name"></span><svg class="zs-pill-cv" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></button>
          <button id="zs-action" type="button"><svg class="zs-btn-ic" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.6v14.8a.8.8 0 0 0 1.2.7l12-7.4a.8.8 0 0 0 0-1.4l-12-7.4a.8.8 0 0 0-1.2.7z"/></svg><span class="zs-btn-tx"></span></button>
          <button id="zs-stop" type="button" hidden><svg class="zs-btn-ic" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg><span class="zs-btn-tx">Stop</span></button>
          <button id="zs-bar-hide" type="button" aria-label="Hide the bar" title="Hide the bar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 15 12 9 18 15"/></svg></button>
        </div>
        <button id="zs-dot" type="button" hidden aria-label="Show Sub-In Connect" title="Show Sub-In Connect"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z"/></svg></button>
        <div id="zs-menu" role="dialog" aria-label="Switch AI and options" hidden></div>
        <div id="zs-target-menu" role="menu" aria-label="MCP target" hidden></div>
        <div id="zs-steps-menu" role="dialog" aria-label="Steps of the agent in this chat" hidden></div>
      `;
      document.documentElement.appendChild(root);
      bar = root.querySelector("#zs-bar");
      stateEl = root.querySelector("#zs-state");
      actionBtn = root.querySelector("#zs-action");
      stopBtn = root.querySelector("#zs-stop");
      targetSelect = root.querySelector("#zs-target");
      targetBtn = root.querySelector("#zs-target-btn");
      targetMenuEl = root.querySelector("#zs-target-menu");
      stepsBtn = root.querySelector("#zs-steps");
      stepsMenuEl = root.querySelector("#zs-steps-menu");
      switchBtn = root.querySelector("#zs-switch");
      hideBtn = root.querySelector("#zs-bar-hide");
      dotBtn = root.querySelector("#zs-dot");
      applyHud = () => {
        if (bar) {
          bar.hidden = hudHidden;
          bar.style.display = hudHidden ? "none" : "flex";
        }
        if (dotBtn) dotBtn.hidden = !hudHidden;
        if (hudHidden) closeMenus();
        markSwitch("zs-show-bar", !hudHidden);
      };
      const persistHud = () => {
        try { chrome.storage.local.set({ [HUD_HIDDEN_KEY]: hudHidden }); } catch {}
      };
      toggleBar = () => {
        hudHidden = !hudHidden;
        applyHud();
        persistHud();
        shownAt = Date.now();
      };
      for (const b of [hideBtn, dotBtn]) {
        if (b) b.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          toggleBar();
        });
      }
      // A shortcut does the same. The keys are the user's to change, so the tips
      // show the ones that are set.
      bg({ type: "zs-shortcut" }).then((r) => {
        const name = (key) => String(key || "").replace("Period", ".").replace("Comma", ",");
        toggleKey = name(r && r.key);
        queueKey = name(r && r.queueKey);
        if (toggleKey) hideBtn.title += ` (${toggleKey})`;
        tipDot();
        queueApi.retitle();
      });
      try {
        chrome.storage.local.get(HUD_HIDDEN_KEY, (r) => {
          hudHidden = !!(r && r[HUD_HIDDEN_KEY]);
          applyHud();
        });
      } catch {}
      const swName = root.querySelector("#zs-switch-name");
      if (swName) swName.textContent = P.displayName || P.id;
      setTarget(selectedTargetId);
      targetSelect.addEventListener("change", () => {
        // Zero-reload hot-swap: switching targets updates this tab's binding
        // immediately without wiping history or stepping on other tabs.
        const chosen = targetSelect.value || "auto";
        const nextState = resolveCurrentTargetState("", {
          slashTarget: chosen,
          forceAuto: chosen === "auto",
        });
        applyTargetSwitchNoReload(nextState, { persistDefault: true, announce: true });
        if (nextState.warning) toast(nextState.warning);
      });
      menuEl = root.querySelector("#zs-menu");
      // Custom MCP target dropdown (same look as the Switch AI menu). The hidden
      // <select> stays the data source so the existing change handler is reused.
      addMenu({ el: targetMenuEl, btn: targetBtn, render: renderTargetMenu,
        place: () => placeMenu(targetMenuEl, targetBtn.getBoundingClientRect()) });
      const toggleSteps = addMenu({ el: stepsMenuEl, btn: stepsBtn, also: stateEl, render: openSteps,
        place: () => placeMenu(stepsMenuEl, bar.getBoundingClientRect()) });
      // The state is a status line, not a button; a click on it is a shortcut.
      stateEl.addEventListener("click", (e) => { if (!stepsBtn.hidden) toggleSteps(e); });
      steps.onChange(() => { updateStepsBtn(true); renderSteps(); renderBar(); });
      bar.classList.add(`zs-prov-${P.id}`); // lets CSS tune per-site (e.g. font)
      // Provider hook on <html> so overlay.css can tune site-specific CHIP layout
      // (not just the bar). Meta's turn root is full-width with the reply in a
      // nested centered column, so whole-turn chips (result/sys) need re-centering.
      document.documentElement.classList.add(`zs-site-${P.id}`);

      actionBtn.addEventListener("click", onActionClick);
      stopBtn.addEventListener("click", stopLoop);
      // The bar is as wide as the composer, not as the window: a narrow composer
      // in a wide window (a side panel open, a split view) needs the short form.
      if (typeof ResizeObserver === "function") {
        new ResizeObserver(() => {
          const w = bar.offsetWidth;
          if (!w) return;
          bar.classList.toggle("zs-bar-narrow", w < 560);
          bar.classList.toggle("zs-bar-tiny", w < 420);
        }).observe(bar);
      }
      unstableEl = root.querySelector("#zs-unstable");
      if (unstableEl) {
        // Set the native tooltip via PROPERTY, not the HTML template: the warning
        // text may contain double quotes (e.g. GLM's "No response…"), which would
        // terminate a title="..." attribute early and truncate the tooltip.
        unstableEl.title = P.unstableWarning;
        unstableEl.hidden = false;
        unstableEl.addEventListener("click", (e) => { e.stopPropagation(); toast(P.unstableWarning); });
      }
      buildMenu();
      // Both bar controls open the same panel; the heart lands on the Support
      // section (last), the model button opens at the top with Switch AI.
      let toSupport = false;
      const toggleMenu = addMenu({ el: menuEl, btn: switchBtn, render: () => {
          // Rebuild on every open, not just once at page load: the initial
          // buildMenu() call runs before the bridge status (server list/health)
          // has arrived, so the very first render always shows an empty/stale
          // target selector otherwise - nothing ever refreshed it after.
          buildMenu();
          // On a FRESH open, menuEl has no max-height yet - that's only applied by
          // placeBar()'s positioning pass, which runs on the next rAF tick (it's a
          // separate loop, not synchronous with this click). Without it the panel
          // has no overflow yet, so scrollHeight === clientHeight and setting
          // scrollTop here is a no-op - the "jump to Support" silently failed on
          // the very first open (reported live on Arena). Deferring one frame lets
          // placeBar's already-queued tick clip the box first, so there's real
          // scroll room by the time we set scrollTop.
          requestAnimationFrame(() => {
            if (!menuEl.hidden) menuEl.scrollTop = toSupport ? menuEl.scrollHeight : 0;
            toSupport = false;
          });
      } });
      openMenuFn = (support) => { showBar(true); if (menuEl.hidden) { toSupport = !!support; toggleMenu(); } };

      applyTheme();
      setInterval(applyTheme, 2000); // follow the host page toggling its theme
      renderBar();
      placeBar(); // start the per-frame anchoring loop
    }

    // The primary button does different things depending on the current state
    // (set by renderBar via actionBtn.dataset.kind).
    function onActionClick(ev) {
      const kind = actionBtn.dataset.kind;
      if (kind === "review") {
        // Opens the panel, no more: the answer itself is never given in the page.
        if (!ev.isTrusted) return;
        bg({ type: "zs-open-approvals" }).then((r) => {
          if (r && r.ok) return;
          toast(r && r.kind === "not_approver"
            ? "Press Auto pair in the Sub-In Connect popup and approve it there, or approve it in the companion in VS Code or Antigravity."
            : "Click the Sub-In Connect icon in the browser's toolbar to approve it.");
        });
        return;
      }
      if (kind === "start" || kind === "start-degraded") startSession();
      else if (kind === "start-existing" || kind === "start-existing-degraded") startSession({ allowExisting: true });
    }

    // ── Custom prompt (persisted) ───────────────────────────────────────────
    // The user's extra instructions, persisted in chrome.storage.local and
    // appended UNDER the system prompt at session start. Cached here so
    // startSession can read it synchronously.
    let customPrompt = "";
    try {
      chrome.storage.local.get("zsCustomPrompt", (r) => {
        if (r && typeof r.zsCustomPrompt === "string") {
          customPrompt = r.zsCustomPrompt;
        }
      });
    } catch { }
    function getCustomPrompt() { return customPrompt; }

    // ── Custom MCP servers (addons) ─────────────────────────────────────────
    // Cached names for user-added MCP servers. The bridge remains the source of
    // truth; this cache keeps addon names available in the target selector.
    let customMcpServers = [];
    try {
      chrome.storage.local.get("zsCustomMcpServers", (r) => {
        if (r && Array.isArray(r.zsCustomMcpServers)) {
          customMcpServers = r.zsCustomMcpServers;
        }
      });
    } catch { }
    function saveCustomMcpServers() {
      try { chrome.storage.local.set({ zsCustomMcpServers: customMcpServers }); } catch { }
    }
    // The bridge (config.json + live health) is the SOURCE OF TRUTH for which
    // addon servers actually exist. Self-heal the local display-name cache when
    // a configured server isn't already known.
    function mergedMcpServers() {
      const live = ((A.bridge && A.bridge.servers) || []).filter((sv) => sv.id !== "roblox");
      const byId = new Map(customMcpServers.map((s) => [s.id, s]));
      const merged = live.map((sv) => {
        const cached = byId.get(sv.id);
        return {
          id: sv.id, name: (cached && cached.name) || sv.id, command: cached && cached.command,
          alive: sv.alive, tools: sv.tools,
        };
      });
      // Self-heal: cache didn't know about a server the bridge actually has.
      let healed = false;
      for (const sv of live) {
        if (!byId.has(sv.id)) { customMcpServers.push({ id: sv.id, name: sv.id }); healed = true; }
      }
      if (healed) saveCustomMcpServers();
      // A server we just added/removed but the bridge hasn't reported back on
      // yet (mid-restart) - still show it, health unknown, so it doesn't blink
      // out of the list during the few seconds the bridge is restarting.
      for (const s of customMcpServers) {
        if (!merged.some((m) => m.id === s.id)) merged.push({ ...s, alive: undefined, tools: undefined });
      }
      return merged;
    }

    // The targets with a name of their own. "My files" needs no program open, so it stands first.
    const BUILT_IN_TARGETS = [
      { id: "files", name: "My files" },
      { id: "vscode", name: "VS Code" },
      { id: "antigravity", name: "Antigravity IDE" },
      { id: "roblox", name: "Roblox Studio" },
      { id: "effectcraft", name: "EffectCraft" },
    ];
    function getTargetName(id = selectedTargetId) {
      if (id === "auto") return "Auto (smart)";
      if (id === "none") return "None";
      const builtIn = BUILT_IN_TARGETS.find((item) => item.id === id);
      if (builtIn) return builtIn.name;
      const server = mergedMcpServers().find((item) => item.id === id);
      return server ? server.name : id;
    }
    const targetNameHtml = () =>
      getTargetName(effectivePrimary()).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

    function setTarget(id = selectedTargetId) {
      if (!targetSelect) return;
      const options = [
        { id: "auto", name: "Auto (smart)" },
        ...allMcpOptions(),
        { id: "none", name: "None (chat only)" },
      ].filter((option) => option.id === "auto" || option.id === "none" || isMcpEnabled(option.id));
      if (!options.some((option) => option.id === id)) {
        options.push({ id, name: getTargetName(id) });
      }
      const optionsKey = options.map((option) => `${option.id}:${option.name}`).join("|");
      if (targetSelect.dataset.optionsKey !== optionsKey) {
        targetSelect.innerHTML = options
          .map((option) => `<option value="${option.id.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">${option.name.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]))}</option>`)
          .join("");
        targetSelect.dataset.optionsKey = optionsKey;
      }
      targetSelect.value = id;
      targetSelect.disabled = false;
      const nameEl = targetBtn && targetBtn.querySelector("#zs-target-name");
      if (nameEl) {
        let name = (options.find((option) => option.id === id) || { name: id }).name;
        const st = A.targetState || (id === "auto" ? resolveCurrentTargetState("") : null);
        if (id === "auto" && st && typeof ZSTarget !== "undefined") {
          name = ZSTarget.formatPillLabel(st, (sid) => getTargetName(sid));
          targetBtn.title = st.fallbackFrom
            ? `${getTargetName(st.fallbackFrom)} not ready - using ${getTargetName(st.primary)}`
            : (st.warning || st.reason || "Automatic MCP target selection");
          let dot = targetBtn.querySelector(".zs-target-dot");
          if (!dot) {
            dot = document.createElement("span");
            dot.className = "zs-target-dot";
            targetBtn.insertBefore(dot, nameEl);
          }
          dot.hidden = !(st.fallbackFrom || st.warning);
        } else {
          const dot = targetBtn.querySelector(".zs-target-dot");
          if (dot) dot.hidden = true;
          targetBtn.title = "Choose which MCP server receives commands";
        }
        if (nameEl.textContent !== name) {
          nameEl.textContent = name;
          targetBtn.setAttribute("aria-label", `MCP target: ${name}. Change`);
        }
      }
      if (targetMenuEl && !targetMenuEl.hidden) renderTargetMenu();
    }

    function renderTargetMenu() {
      if (!targetMenuEl || !targetSelect) return;
      const menuKey = selectedTargetId + "|" + [...targetSelect.options].map((o) => `${o.value}:${o.textContent}:${serverMeta(o.value)}`).join("|");
      if (targetMenuEl.dataset.menuKey === menuKey && targetMenuEl.childElementCount) return;
      targetMenuEl.dataset.menuKey = menuKey;
      const rows = [...targetSelect.options].map((o) => {
        const cur = o.value === selectedTargetId;
        const meta = o.value === "auto" ? "Picks best ready server(s) per tab" : (o.value === "none" ? "Chat only - no tools" : serverMeta(o.value));
        return `<button type="button" role="menuitemradio" aria-checked="${cur}" class="zs-site-opt zs-target-opt${cur ? " zs-target-cur" : ""}" data-id="${esc(o.value)}"><span class="zs-site-name"><span>${esc(o.textContent)}</span>${meta ? `<span class="zs-site-host">${esc(meta)}</span>` : ""}</span>${cur ? TICK_ICON : ""}</button>`;
      }).join("");
      const active = document.activeElement;
      const focused = (active && active.closest && active.closest("#zs-target-menu") && active.dataset.id) || null;
      targetMenuEl.innerHTML =
        `<div class="zs-menu-sec"><div class="zs-sec-label">Where the tools run</div>${rows}</div>` +
        `<div class="zs-menu-foot"><span>Switches instantly (no reload)</span><button type="button" role="menuitem" class="zs-btn zs-btn-quiet" id="zs-target-manage">${TUNE_ICON}Manage</button></div>`;
      if (focused !== null) {
        const again = [...targetMenuEl.querySelectorAll(".zs-target-opt")].find((b) => b.dataset.id === focused);
        if (again) again.focus({ preventScroll: true });
      }
      targetMenuEl.querySelector("#zs-target-manage").addEventListener("click", (e) => {
        e.stopPropagation();
        setMenu(targetMenuEl, false);
        openMcpSettings();
      });
      targetMenuEl.querySelectorAll(".zs-target-opt").forEach((b) =>
        b.addEventListener("click", () => {
          setMenu(targetMenuEl, false);
          if (b.dataset.id === selectedTargetId) return;
          targetSelect.value = b.dataset.id;
          targetSelect.dispatchEvent(new Event("change"));
        }));
    }

    // ── The steps of the agent in this chat ─────────────────────────────────
    let stepsCountAt = 0, stepsCountDue = 0, stepsFailedOnly = false;

    // What this page ran, and before that what only the chat itself still shows:
    // a reload empties the record, the cards stay.
    function chatSteps() {
      try {
        const own = steps.list(P.conversationKey());
        const known = new Set(own.map((s) => s.turn));
        const older = [];
        const items = P.allItems();
        const set = getItemSet();
        for (const item of items) {
          const phase = item.dataset && item.dataset.zphase;
          if ((phase !== "done" && phase !== "err") || !P.isAssistantItem(item)) continue;
          const turn = turnKey(item);
          if (known.has(turn)) break;
          const chip = ownChip(item, set);
          const text = (sel) => ((chip && chip.querySelector(sel)) || {}).textContent || "";
          const name = text(".zs-chip-tx");
          if (!name || name === "Loading commands") continue;
          const detail = text(".zs-chip-main");
          older.push({ id: 0, turn, name, target: "", detail, phase: detail === "stopped" ? "stopped" : phase, ms: 0, tokOut: 0, sent: "", returned: "" });
        }
        return [...older, ...own];
      } catch { return []; }
    }

    // The button in the bar: how many steps, and a red mark when one failed.
    // renderBar() runs on every page change, the count once a second will do; the
    // last change is always counted.
    function updateStepsBtn(now) {
      if (!stepsBtn) return;
      if (!now && Date.now() - stepsCountAt < 1000) {
        if (!stepsCountDue) stepsCountDue = setTimeout(() => updateStepsBtn(true), 1000);
        return;
      }
      clearTimeout(stepsCountDue);
      stepsCountDue = 0;
      stepsCountAt = Date.now();
      const sum = ZSSteps.summary(look.pass(chatSteps));
      if (stepsBtn.hidden !== !sum.total) stepsBtn.hidden = !sum.total;
      if (!sum.total) { setMenu(stepsMenuEl, false); return; }
      const words = `${sum.total} step${sum.total === 1 ? "" : "s"}${sum.failed ? `, ${sum.failed} failed` : ""}`;
      if (stepsBtn.title === words) return;
      stepsBtn.title = words;
      stepsBtn.setAttribute("aria-label", `${words}. Show the list`);
      stepsBtn.dataset.failed = sum.failed ? "1" : "";
      stepsBtn.querySelector(".zs-steps-n").textContent = sum.total;
    }

    function openSteps() {
      stepsMenuEl.dataset.sig = "";
      stepsFailedOnly = false;
      renderSteps();
      const beat = setInterval(() => {
        if (stepsMenuEl.hidden) clearInterval(beat);
        else renderSteps();
      }, 500);
    }

    function renderSteps() {
      if (!stepsMenuEl || stepsMenuEl.hidden) return;
      const all = look.pass(chatSteps);
      const sum = ZSSteps.summary(all);
      if (!sum.failed) stepsFailedOnly = false;
      const list = stepsFailedOnly ? all.filter((s) => s.phase === "err") : all;
      const sig = `${stepsFailedOnly}|${sum.failed}|` + list.map((s) => `${s.turn}:${s.id}:${s.phase}`).join(",");
      if (stepsMenuEl.dataset.sig === sig) {
        // Nothing but the clock moved: write only the numbers.
        const put = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
        put(stepsMenuEl.querySelector(".zs-steps-sum"), ZSSteps.summaryLine(sum));
        const live = list.find((s) => s.phase === "run");
        if (live) put(stepsMenuEl.querySelector(".zs-step.run .zs-step-ms"), ZSSteps.duration(live.ms));
        return;
      }
      const old = stepsMenuEl.querySelector(".zs-steps-list");
      const atEnd = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 24;
      const from = old ? old.scrollTop : 0;
      const active = document.activeElement;
      const at = active && stepsMenuEl.contains(active) ? [...stepsMenuEl.querySelectorAll("button")].indexOf(active) : -1;
      stepsMenuEl.dataset.sig = sig;
      const rows = list.map((s, i) => {
        const failed = s.phase === "err";
        const about = failed ? s.target : (s.phase === "done" && s.detail) || s.target;
        const word = { run: "Running", done: "Done", err: "Failed", stopped: "Stopped" }[s.phase];
        return `<button type="button" class="zs-step ${s.phase}" data-i="${i}"><span class="zs-step-ic" role="img" aria-label="${word}">${s.phase === "stopped" ? STOPPED_ICON : iconFor("", s.phase)}</span>` +
          `<span class="zs-step-name">${esc(s.name)}</span><span class="zs-step-what">${esc(about || (failed ? "" : s.detail))}</span>` +
          `<span class="zs-step-ms">${s.ms ? ZSSteps.duration(s.ms) : ""}</span>` +
          `${failed && s.detail ? `<span class="zs-step-why">${esc(s.detail)}</span>` : ""}</button>`;
      }).join("");
      stepsMenuEl.innerHTML =
        `<div class="zs-steps-head"><div class="zs-steps-tl"><span class="zs-menu-logo">Steps</span><span class="zs-steps-sum">${esc(ZSSteps.summaryLine(sum))}</span></div>` +
        `${sum.failed ? `<button type="button" class="zs-btn zs-btn-quiet" id="zs-steps-failed" aria-pressed="${stepsFailedOnly}">Failed only</button>` : ""}` +
        `<button type="button" class="zs-btn zs-btn-quiet" id="zs-steps-copy" ${sum.total ? "" : "disabled"}>${COPY_ICON}<span>Copy log</span></button></div>` +
        `<div class="zs-steps-list">${rows || `<p class="zs-steps-none">No steps in this chat yet. Every command the agent runs shows up here.</p>`}</div>`;
      const box = stepsMenuEl.querySelector(".zs-steps-list");
      box.scrollTop = atEnd ? box.scrollHeight : from;
      box.querySelectorAll(".zs-step").forEach((b) => b.addEventListener("click", () => showStep(list[+b.dataset.i])));
      const only = stepsMenuEl.querySelector("#zs-steps-failed");
      if (only) only.addEventListener("click", () => { stepsFailedOnly = !stepsFailedOnly; renderSteps(); });
      const copy = stepsMenuEl.querySelector("#zs-steps-copy");
      copy.addEventListener("click", () => {
        const say = (words) => {
          const tx = copy.querySelector("span");
          tx.textContent = words;
          setTimeout(() => { tx.textContent = "Copy log"; }, 1600);
        };
        navigator.clipboard.writeText(ZSSteps.log(chatSteps(), P.displayName || P.id)).then(() => say("Copied"), () => say("Copy failed"));
      });
      if (at >= 0) {
        const all2 = stepsMenuEl.querySelectorAll("button");
        const to = all2[Math.min(at, all2.length - 1)];
        if (to) to.focus({ preventScroll: true });
      }
    }

    // To the card of a step, opened; when the site no longer shows that part of
    // the chat, what the step held.
    function showStep(step) {
      setMenu(stepsMenuEl, false);
      const item = P.allItems().find((it) => P.isAssistantItem(it) && turnKey(it) === step.turn);
      const chip = item && ownChip(item);
      const head = chip && chip.querySelector(".zs-chip-head");
      // Some sites number a turn by its place, and places move: check the name too.
      if (head && head.querySelector(".zs-chip-tx").textContent === step.name) {
        if (head.getAttribute("role") && !chip.classList.contains("open")) head.click();
        const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        chip.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
        head.focus({ preventScroll: true });
        chip.dataset.zping = "1";
        setTimeout(() => { delete chip.dataset.zping; }, 1800);
      } else openStep(step);
    }

    function openStep(step) {
      const { pop, show } = openPanel();
      const held = cardFilled(step);
      show(esc(step.name),
        `<div class="zs-panel-body">` +
        `<div class="zs-mcp-pop-note">${esc([step.target || step.detail, step.phase === "err" ? step.detail : "", step.ms ? ZSSteps.duration(step.ms) : ""].filter((x, i, a) => x && a.indexOf(x) === i).join(" · "))}</div>` +
        `${held ? "" : `<div class="zs-mcp-pop-note">This page was reloaded since, so what it sent and got back is only in the chat.</div>`}</div>`);
      if (held) pop.querySelector(".zs-panel-body").appendChild(cardView(step));
    }

    // ── The "more" menu (⋯) ─────────────────────────────────────────────────
    // One popover holding every secondary control. Opens above the bar.
    // ── MCP settings popup (toggle which servers are enabled) ───────────────
    function allMcpOptions() {
      const servers = mergedMcpServers();
      // A bridge set up before "My files" existed does not have it: start.bat adds it.
      const base = BUILT_IN_TARGETS.filter((t) => t.id !== "files" || servers.some((s) => s.id === "files"));
      const extra = servers
        .filter((s) => !base.some((b) => b.id === s.id))
        .map((s) => ({ id: s.id, name: getTargetName(s.id) }));
      return [...base, ...extra];
    }

    // What a target brings, in a few words, for the target menu and the settings.
    function serverMeta(id) {
      if (id === "none") return "No tools";
      // A.bridge.tools is the total of all servers, so it says nothing about one.
      const sv = ((A.bridge && A.bridge.servers) || []).find((s) => s.id === id);
      if (sv && sv.alive === false) return "Offline";
      const tools = (sv && sv.tools) || 0;
      return tools ? `${tools} tool${tools === 1 ? "" : "s"}` : "";
    }

    // One labelled switch. `attrs` goes on the checkbox: its id or its data.
    // All text arrives escaped.
    function toggleRow(name, meta, attrs, on, { cls = "", off = false } = {}) {
      return `<label class="zs-mcp-row${cls}"><span class="zs-mcp-row-info"><span class="zs-mcp-row-name">${name}</span>` +
        `${meta ? `<span class="zs-mcp-row-meta">${meta}</span>` : ""}</span>` +
        `<input type="checkbox" role="switch" class="zs-mcp-check" ${attrs} ${on ? "checked" : ""} ${off ? "disabled" : ""}><span class="zs-mcp-toggle" aria-hidden="true"></span></label>`;
    }

    const keyCap = (key) => (key ? ` <kbd>${esc(key)}</kbd>` : "");

    // The shell of the panels over the page (settings, skills): a dialog that
    // keeps the focus and the keys to itself, so the site's shortcuts stay quiet
    // while the user types in it. Returns { pop, show(title, body, focus), close }.
    function openPanel(onClose) {
      const old = document.getElementById("zs-mcp-pop");
      if (old) old.remove();
      const pop = document.createElement("div");
      pop.id = "zs-mcp-pop";
      pop.className = "zs-enter";
      const close = () => {
        window.removeEventListener("keydown", onKey, true);
        pop.remove();
        if (switchBtn) switchBtn.focus({ preventScroll: true });
        if (onClose) onClose();
      };
      const onKey = (e) => {
        if (!pop.isConnected) { window.removeEventListener("keydown", onKey, true); return; }
        if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close(); return; }
        if (e.key !== "Tab") return;
        const stops = [...pop.querySelectorAll("button, input, textarea")].filter((x) => !x.disabled && x.getClientRects().length);
        const at = stops.indexOf(document.activeElement);
        if (at < 0 || at === (e.shiftKey ? 0 : stops.length - 1)) {
          e.preventDefault();
          const to = stops[e.shiftKey ? stops.length - 1 : 0];
          if (to) to.focus();
        }
      };
      window.addEventListener("keydown", onKey, true);
      for (const type of ["keydown", "keypress", "keyup"]) pop.addEventListener(type, (e) => e.stopPropagation());
      // Closes on a click that begins AND ends on the backdrop: selecting text in
      // a field and letting go outside the card must not throw the text away.
      let pressed = false;
      pop.addEventListener("pointerdown", (e) => { pressed = e.target === pop; });
      pop.addEventListener("click", (e) => { if (e.target === pop && pressed) close(); });
      const show = (title, body, focus) => {
        pop.innerHTML =
          `<div class="zs-mcp-pop-card" role="dialog" aria-modal="true" aria-label="${title}" tabindex="-1">` +
          `<div class="zs-mcp-pop-head"><span>${title}</span><button type="button" class="zs-icon-btn zs-mcp-pop-close" aria-label="Close" title="Close">${CLOSE_ICON}</button></div>` +
          body + `</div>`;
        pop.querySelector(".zs-mcp-pop-close").addEventListener("click", close);
        if (!pop.isConnected) document.documentElement.appendChild(pop);
        else pop.classList.remove("zs-enter");
        const el = (focus && pop.querySelector(focus)) || pop.firstElementChild;
        el.focus({ preventScroll: true });
      };
      return { pop, show, close };
    }

    function openMcpSettings() {
      const rows = allMcpOptions()
        .map((o) => toggleRow(esc(o.name), esc(serverMeta(o.id)), `data-id="${esc(o.id)}"`, isMcpEnabled(o.id))).join("");
      const { pop, show } = openPanel(() => {
        if (selectedTargetId !== "auto" && selectedTargetId !== "none" && !isMcpEnabled(selectedTargetId)) {
          const nextState = resolveCurrentTargetState("", { slashTarget: "auto", forceAuto: true });
          applyTargetSwitchNoReload(nextState, { persistDefault: true, announce: true });
          return;
        }
        setTarget(selectedTargetId);
      });
      show("Settings",
        `<div class="zs-panel-body">` +
        `<div class="zs-sec-label">In the page</div>` +
        toggleRow(`Bar${keyCap(toggleKey)}`, "Hidden, a round button in the corner of the page brings it back", 'id="zs-show-bar"', !hudHidden) +
        toggleRow(`Message queue${keyCap(queueKey)}`, "The field above the bar. Hidden, only its small tab stays", 'id="zs-show-queue"', !queueApi.isCollapsed()) +
        toggleRow("Results of commands", "Hidden, the card of a command still holds what came back. Failures, pictures and your own messages always show", 'id="zs-show-results"', !DISPLAY.hideResults.on) +
        toggleRow("Compact cards", "Smaller cards and lists, so more steps fit on the screen", 'id="zs-compact"', DISPLAY.compact.on) +
        `<div class="zs-mcp-pop-note">Holds for every AI tab. ${toggleKey || queueKey ? "Change the keys" : "You can set keys for the bar and the queue"} at chrome://extensions/shortcuts.</div>` +
        `<div class="zs-sec-label">MCP servers</div>` +
        `<div class="zs-mcp-pop-note">Only the servers you turn on show in the target menu and reach the AI. The others cost no tokens.</div>` +
        rows +
        `<div class="zs-sec-label">Sessions</div>` +
        toggleRow("Background sessions", "Keep working while this tab is in the background", 'id="zs-bg-sessions"', backgroundSessions) +
        toggleRow("Sound when done", "Two soft notes when the agent finishes or needs you", 'id="zs-done-sound"', doneSound) +
        toggleRow("Remote commands", "Run commands from replies written on another device, for example the ChatGPT mobile app", 'id="zs-remote-commands"', remoteCommands) +
        `</div>`);
      const bgBox = pop.querySelector("#zs-bg-sessions");
      if (bgBox) bgBox.addEventListener("change", () => setBackgroundSessions(bgBox.checked));
      for (const [id, set] of [
        ["#zs-show-bar", (on) => showBar(on)],
        ["#zs-show-queue", (on) => queueApi.setCollapsed(!on, true)],
        ["#zs-show-results", (on) => setDisplay("hideResults", !on)],
        ["#zs-compact", (on) => setDisplay("compact", on)],
      ]) {
        const box = pop.querySelector(id);
        if (box) box.addEventListener("change", () => set(box.checked));
      }
      const soundBox = pop.querySelector("#zs-done-sound");
      if (soundBox) soundBox.addEventListener("change", () => setDoneSound(soundBox.checked));
      const remoteBox = pop.querySelector("#zs-remote-commands");
      if (remoteBox) remoteBox.addEventListener("change", () => {
        setRemoteCommands(remoteBox.checked);
        // Turning it on must not fire a command that was already on screen: make
        // the reply in front of the user the baseline, so only replies that turn
        // up from now on are adopted.
        if (remoteBox.checked && remoteAdopter) {
          const item = P.lastAssistant();
          remoteAdopter.clear();
          remoteAdopter.setBaseline(item ? turnKey(item) : null);
        }
      });
      pop.querySelectorAll(".zs-mcp-check[data-id]").forEach((box) =>
        box.addEventListener("change", () => {
          setMcpEnabled(box.dataset.id, box.checked);
          // Refresh the dropdown right away so a re-enabled server is selectable
          // without waiting for the popup to close.
          setTarget(selectedTargetId);
        }));
    }

    // ── Skills settings popup (toggle which workspace skills are listed) ────
    function openSkillsSettings() {
      const { pop, show } = openPanel();
      let mode = "list"; // "list" | "paste" | "review"
      let draft = "";
      let importMsg = "";
      const btn = (id, label, cls = "") => `<button type="button" class="zs-btn${cls}" id="${id}">${label}</button>`;
      const on = (id, fn) => { const el = pop.querySelector(id); if (el) el.addEventListener("click", fn); };
      const renderImport = () => {
        const v = mode === "review" ? validateSkillText(draft) : null;
        const problem = importMsg ? `<div class="zs-mcp-pop-note zs-note-bad" role="alert">${esc(importMsg)}</div>` : "";
        if (mode === "paste") {
          show("Import a skill",
            `<div class="zs-panel-body">` +
            `<div class="zs-mcp-pop-note">Paste a SKILL.md, or choose the file. It starts with a name and a description between --- lines.</div>` +
            `<textarea id="zs-skill-text" class="zs-field" rows="10" spellcheck="false" aria-label="Skill text" placeholder="---&#10;name: my-skill&#10;description: When to use it&#10;---">${esc(draft)}</textarea>` +
            `<label class="zs-btn zs-file">Choose a file<input type="file" id="zs-skill-file" accept=".md,.txt,text/markdown,text/plain"></label>` +
            problem + `</div>` +
            `<div class="zs-panel-foot">${btn("zs-skill-cancel", "Cancel")}${btn("zs-skill-review", "Review", " zs-btn-main")}</div>`,
            "#zs-skill-text");
        } else {
          show("Review the skill",
            `<div class="zs-panel-body">` +
            `<div class="zs-mcp-pop-note zs-note-warn">Read it before you save it. A skill can tell the AI to run commands or change files. It stays off until you turn it on.</div>` +
            `<div class="zs-skill-id"><b>${esc(v.name || "")}</b><span>${esc(v.description || "")}</span></div>` +
            `<pre class="zs-field" tabindex="0">${esc(draft)}</pre>` +
            problem + `</div>` +
            `<div class="zs-panel-foot">${btn("zs-skill-back", "Back")}${btn("zs-skill-global", "Keep in library")}${btn("zs-skill-confirm", "Add to workspace", " zs-btn-main")}</div>`);
        }
        const fileInput = pop.querySelector("#zs-skill-file");
        if (fileInput) fileInput.addEventListener("change", () => {
          const f = fileInput.files && fileInput.files[0];
          if (!f) return;
          if (f.size > SKILL_MAX_BYTES) { importMsg = "File too large (max 20 KB)."; renderImport(); return; }
          const reader = new FileReader();
          reader.onload = () => {
            draft = String(reader.result || "");
            importMsg = "";
            renderImport();
          };
          reader.onerror = () => { importMsg = "Could not read the file."; renderImport(); };
          reader.readAsText(f);
        });
        on("#zs-skill-cancel", () => { mode = "list"; importMsg = ""; draft = ""; render(); });
        on("#zs-skill-review", () => {
          draft = pop.querySelector("#zs-skill-text").value;
          const chk = validateSkillText(draft);
          if (!chk.ok) { importMsg = chk.error; renderImport(); return; }
          if (allSkills.some((s) => s.name === chk.name)) { importMsg = `A skill named "${chk.name}" already exists.`; renderImport(); return; }
          importMsg = ""; mode = "review"; renderImport();
        });
        on("#zs-skill-back", () => { mode = "paste"; importMsg = ""; renderImport(); });
        on("#zs-skill-global", () => {
          const res = saveGlobalSkill(draft);
          if (!res.ok) { importMsg = res.error; renderImport(); return; }
          mode = "list"; draft = ""; importMsg = "";
          render();
        });
        on("#zs-skill-confirm", async () => {
          const res = await importSkillText(draft);
          if (!res.ok) { importMsg = res.error; renderImport(); return; }
          mode = "list"; draft = ""; importMsg = "";
          await loadWorkspaceSkills();
          if (pop.isConnected) render();
        });
      };
      const render = () => {
        if (mode !== "list") { renderImport(); return; }
        const rows = allSkills.length
          ? allSkills.map((s) => toggleRow(esc(s.name), esc(s.description), `data-name="${esc(s.name)}"`, isSkillEnabled(s.name))).join("")
          : `<div class="zs-mcp-pop-note">No skills in .snapgent/skills/ yet. Skills need a VS Code or Antigravity workspace.</div>`;
        const library = Object.keys(globalSkills);
        show("Skills",
          `<div class="zs-panel-body">` +
          `<div class="zs-sec-label">This workspace</div>` +
          `<div class="zs-mcp-pop-note">The AI sees only the skills you turn on. A change counts from the next chat.</div>` +
          rows +
          `<div class="zs-sec-label">Library in this browser</div>` +
          (library.length
            ? library.map((n) => `<div class="zs-mcp-row zs-row-plain"><span class="zs-mcp-row-info"><span class="zs-mcp-row-name">${esc(n)}</span><span class="zs-mcp-row-meta">${esc(globalSkills[n].description)}</span></span><button type="button" class="zs-btn zs-gskill-install" data-name="${esc(n)}">Add</button><button type="button" class="zs-btn zs-btn-quiet zs-gskill-del" data-name="${esc(n)}">Delete</button></div>`).join("")
            : `<div class="zs-mcp-pop-note">Empty. A skill you keep here can be added to any workspace.</div>`) +
          `</div>` +
          `<div class="zs-panel-foot">${btn("zs-skill-import", "Import a skill", " zs-btn-main")}</div>`);
        pop.querySelectorAll(".zs-gskill-install").forEach((b) => b.addEventListener("click", () => {
          const g = globalSkills[b.dataset.name];
          if (!g) return;
          draft = g.text; importMsg = "";
          if (allSkills.some((s) => s.name === b.dataset.name)) { importMsg = `A skill named "${b.dataset.name}" already exists in this workspace.`; }
          mode = "review"; render();
        }));
        // The library holds the only copy, so Delete asks once on the button itself.
        pop.querySelectorAll(".zs-gskill-del").forEach((b) => b.addEventListener("click", () => {
          if (b.dataset.sure) { removeGlobalSkill(b.dataset.name); render(); return; }
          b.dataset.sure = "1";
          b.textContent = "Delete for good";
          b.classList.add("zs-btn-bad");
          setTimeout(() => {
            if (!b.isConnected) return;
            delete b.dataset.sure;
            b.textContent = "Delete";
            b.classList.remove("zs-btn-bad");
          }, 4000);
        }));
        on("#zs-skill-import", () => { mode = "paste"; draft = ""; importMsg = ""; render(); });
        pop.querySelectorAll(".zs-mcp-check").forEach((box) =>
          box.addEventListener("change", () => setSkillEnabled(box.dataset.name, box.checked)));
      };
      render();
      const pSkills = effectivePrimary();
      if (pSkills === "vscode" || pSkills === "antigravity" || (pSkills === "files" && A.targetState && A.targetState.projectRoot)) {
        loadWorkspaceSkills().then(() => { if (pop.isConnected && mode === "list") render(); });
      }
    }

    // Skills section of the Switch AI menu: the bundled Antislop row first, then
    // the workspace skills (VS Code, Antigravity, or My files with a projectRoot).
    const SKILLS_NOTE = "A change counts from the next chat.";
    function skillsSectionHtml() {
      const bundled = antislopNames();
      const pSkills = effectivePrimary();
      const wsOk = pSkills === "vscode" || pSkills === "antigravity" || (pSkills === "files" && A.targetState && A.targetState.projectRoot);
      const row = (attrs, name, meta, checked, dim) =>
        toggleRow(esc(name), esc(dim ? "Not available for this MCP target" : meta), attrs, checked,
          { cls: dim ? " zs-skill-dim" : "", off: dim });
      let rows = row('data-antislop="1"', "Antislop", "Natural writing in Word, no AI-slop code or design in VS Code", antislopEnabled, !antislopApplies());
      for (const s of allSkills) {
        if (bundled.includes(s.name)) continue;
        rows += row(`data-name="${esc(s.name)}"`, s.name, s.description, isSkillEnabled(s.name), !wsOk);
      }
      return `<div class="zs-menu-sec"><div class="zs-sec-label">Skills</div>${rows}<div class="zs-mcp-pop-note" id="zs-skills-msg" role="status">${SKILLS_NOTE}</div></div>`;
    }

    function buildMenu() {
      const here = (P.displayName || "").toLowerCase();
      const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
      let sites = "";
      for (const s of AI_SITES) {
        const current = s.name.toLowerCase() === here;
        const label = `<span class="zs-site-name"><span>${s.name}</span><span class="zs-site-host">${current ? "You are here" : hostOf(s.url)}</span></span>`;
        sites += current
          ? `<div class="zs-site-opt zs-site-here" aria-current="page">${label}${TICK_ICON}</div>`
          : `<button type="button" class="zs-site-opt" data-u="${s.url}" title="Open ${s.name} in a new tab">${label}${OUT_ICON}</button>`;
      }
      menuEl.innerHTML =
        `<div class="zs-menu-head"><span class="zs-menu-logo">Sub-In Connect</span>` +
        `<button type="button" id="zs-skills-settings" class="zs-btn zs-btn-quiet">${SKILL_ICON}Skills</button>` +
        `<button type="button" id="zs-mcp-settings" class="zs-btn zs-btn-quiet">${TUNE_ICON}Settings</button></div>` +
        `<div class="zs-menu-sec"><div class="zs-sec-label">Switch AI</div><div class="zs-site-grid">${sites}</div></div>` +
        skillsSectionHtml();
      const open = (url) => { try { window.open(url, "_blank", "noopener"); } catch { } setMenu(menuEl, false); };
      menuEl.querySelectorAll("button.zs-site-opt").forEach((b) =>
        b.addEventListener("click", () => open(b.dataset.u)));
      const gear = menuEl.querySelector("#zs-mcp-settings");
      if (gear) gear.addEventListener("click", (e) => { e.stopPropagation(); setMenu(menuEl, false); openMcpSettings(); });
      const skillsMsg = menuEl.querySelector("#zs-skills-msg");
      const antiBox = menuEl.querySelector(".zs-mcp-check[data-antislop]");
      if (antiBox) antiBox.addEventListener("change", async () => {
        const want = antiBox.checked;
        antiBox.disabled = true;
        const res = await setAntislopEnabled(want);
        antiBox.disabled = false;
        if (!res.ok) {
          antiBox.checked = !want;
          if (skillsMsg) skillsMsg.textContent = res.error;
        } else if (skillsMsg) {
          skillsMsg.textContent = SKILLS_NOTE;
        }
      });
      menuEl.querySelectorAll(".zs-mcp-check[data-name]").forEach((box) =>
        box.addEventListener("change", () => setSkillEnabled(box.dataset.name, box.checked)));
      const starBtn = menuEl.querySelector("#zs-skills-settings");
      if (starBtn) starBtn.addEventListener("click", (e) => { e.stopPropagation(); setMenu(menuEl, false); openSkillsSettings(); });
    }

    // ── First-time onboarding card (bridge missing) ─────────────────────────
    let setupCard = null, setupSeen = false, setupRaf = null;
    try {
      chrome.storage.local.get("zsSetupSeen", (r) => {
        if (r && r.zsSetupSeen) setupSeen = true;
      });
    } catch { }

    function buildSetup() {
      setupCard = document.createElement("div");
      setupCard.id = "zs-setup";
      setupCard.hidden = true;
      setupCard.setAttribute("role", "region");
      setupCard.setAttribute("aria-label", "Set up Sub-In Connect");
      setupCard.innerHTML =
        `<div class="zs-mcp-pop-head"><span>Set up Sub-In Connect</span></div>` +
        `<div id="zs-setup-sub">The bridge on your computer is not running. It gives this chat its tools.</div>` +
        `<ol id="zs-setup-steps">` +
        `<li>Download the project from GitHub, if you have not yet</li>` +
        `<li>Run <code>start.bat</code> and keep it open</li>` +
        `<li>Come back here and press <b>Start</b></li>` +
        `</ol>` +
        `<div class="zs-panel-foot">` +
        `<button type="button" class="zs-btn zs-btn-quiet" id="zs-setup-dismiss">Got it</button>` +
        `<button type="button" class="zs-btn" id="zs-setup-copy">Copy link</button>` +
        `<button type="button" class="zs-btn zs-btn-main" id="zs-setup-open">Open GitHub</button>` +
        `</div>`;
      document.documentElement.appendChild(setupCard);

      setupCard.querySelector("#zs-setup-open").addEventListener("click", () => {
        try { window.open(GITHUB_URL, "_blank", "noopener"); } catch { }
      });
      setupCard.querySelector("#zs-setup-copy").addEventListener("click", () => {
        const btn = setupCard.querySelector("#zs-setup-copy");
        const say = (text) => {
          btn.textContent = text;
          setTimeout(() => { btn.textContent = "Copy link"; }, 1600);
        };
        try {
          navigator.clipboard.writeText(GITHUB_URL).then(() => say("Copied"), () => say("Copy failed"));
        } catch { say("Copy failed"); }
      });

      setupCard.querySelector("#zs-setup-dismiss").addEventListener("click", () => {
        setupSeen = true;
        try { chrome.storage.local.set({ zsSetupSeen: true }); } catch { }
        hideSetup();
      });
    }

    // The onboarding card is pinned to the top-right corner (via CSS), out of the
    // way of the composer; nothing to reposition per frame.
    function placeSetup() { }

    function showSetup() {
      if (!setupCard) buildSetup();
      if (setupCard.hidden) {
        setupCard.hidden = false;
        cancelAnimationFrame(setupRaf);
        placeSetup();
      }
    }

    function hideSetup() {
      if (setupCard) setupCard.hidden = true;
      cancelAnimationFrame(setupRaf);
    }

    function refreshSetup(bridgeConnected) {
      if (setupSeen || bridgeConnected) { hideSetup(); return; }
      // Bridge is down, but if the user is just READING an existing
      // conversation with no snapgentV3 session (the "No agent here" state),
      // a "bridge down" onboarding popup is pure noise - they may not want an
      // agent here at all (user request). Keep it for the states where the
      // bridge actually matters: a fresh/empty chat (the Start affordance is
      // showing) or a conversation with a live/starting session.
      if (!A.started && !A.starting && !P.chatIsEmpty()) { hideSetup(); return; }
      showSetup();
    }

    // The single source of truth for the bar's content. Decides the status tone,
    // the state line and the primary action from the live state:
    //  • starting        → spinner, "Starting the Roblox agent…"
    //  • session active   → "Agent active · N tools" (no action)
    //  • fresh blank chat → "Standby…" (or a bridge/Studio warning), action = Start
    //  • existing chat    → "No agent in this chat" (informs only, no action)
    // The label sits in a span beside the button's icon.
    function setButtonText(btn, text) {
      const span = btn.querySelector && btn.querySelector(".zs-btn-tx");
      if (span) span.textContent = text;
      else btn.textContent = text;
    }
    const barBornAt = Date.now();

    function renderBar() {
      if (!bar) return;
      setTarget(selectedTargetId);
      updateStepsBtn();
      const primary = effectivePrimary();
      // indicator = an optional leading spinner; msg = the wrappable text.
      let toneClass = "standby", indicator = "", msg = "", label = "", kind = "", disabled = false, warn = false, hint = "", works = false;
      const toolCount = (n) => (n ? `<span class="zs-state-more"> · ${n} tools</span>` : "");
      // Orphaned page: check FIRST and return. Nothing below can be true any
      // more - the status poll is stopped, so every value it would render (the
      // connected state, "Agent active", and the tool count) is a frozen snapshot of a
      // build this page no longer talks to. Leaving those up contradicted the
      // "reload this page" banner sitting right next to them, which is exactly
      // the confusing state Seb caught on 2026-08-14.
      // No action button here: the banner already carries the Reload one.
      if (A.staleExtension) {
        toneClass = "warn"; warn = true;
        msg = `<b>Disconnected</b> · reload page`;
      }
      // Nothing is known until the bridge answers once. The bar used to open on
      // "Run start.bat" in red and correct itself a moment later.
      else if (!A.statusKnown && !A.starting && Date.now() - barBornAt < 8000) {
        toneClass = "starting";
        indicator = `<span class="zs-spin"></span>`;
        msg = `Connecting…`;
        if (!A.started) { label = "Start"; kind = "start"; disabled = true; }
      }
      // Show "Starting…" for the whole bootstrap. If the user actually leaves for
      // a new (empty) chat, syncSessionState clears A.starting, so this naturally
      // falls back to that chat's own state - no fragile per-key check here (fresh
      // chats share a key, and the conversation id only appears mid-bootstrap).
      else if (A.starting) {
        toneClass = "starting";
        indicator = `<span class="zs-spin"></span>`;
        msg = `Starting…`;
        label = "Starting…"; kind = "starting"; disabled = true; works = true;
      } else if (A.subagent && A.subagent.allowTools === false) {
        toneClass = "starting";
        indicator = `<span class="zs-spin"></span>`;
        msg = `<b>Gateway</b> · running prompt…`;
      } else if (A.started && primary !== "roblox") {
        const server = (A.bridge.servers || []).find((item) => item.id === primary);
        const tools = activeTools().length || (server && server.tools) || 0;
        if (!A.bridge.connected) {
          toneClass = "warn"; warn = true;
          msg = `<b>Active</b> · run start.bat`;
        } else if (!bridgeOk) {
          toneClass = "warn"; warn = true;
          msg = `<b>Active</b> · ${targetNameHtml()} offline`;
        } else {
          toneClass = "active";
          msg = `<b>Active</b>${toolCount(tools)}`; // the target pill beside it names the server
        }
      } else if (A.started) {
        // Prefer the ADVERTISED list length (A.toolList - the AGGREGATE catalogue
        // across every connected MCP server, already filtered by the vision/blocked
        // gate so it matches what the model actually has: e.g. screen_capture is
        // absent on non-vision providers like Kimi). After a page reload A.toolList
        // is empty until the next list_tools, so fall back to the sum of every
        // server's per-server health count (Roblox + addons like Blender) - NOT the
        // Roblox-only count, which made the total drop to just 27 after a reload.
        const selectedServer = A.bridge &&
          (A.bridge.servers || []).find((item) => item.id === primary);
        const tools = activeTools().length ||
          (selectedServer && selectedServer.tools) ||
          (primary === "roblox" && A.bridge && A.bridge.tools) || 0;
        // "N tools" only means StudioMCP itself is up - it advertises its full
        // catalogue even with no Studio/place attached (see probe_studio() in
        // bridge.py), so showing it while Studio/place isn't actually usable
        // reads as "everything's fine" when tool calls will just fail. Surface
        // the real blocker instead in that case.
        if (A.bridge && A.bridge.connected === false) {
          // placeDown/appDown/studioDown are all false in this case (they're
          // only computed when the bridge IS connected - see setStatus), so
          // without this check the bridge dropping fell through to the
          // stale "N tools" text below, reading as if nothing was wrong.
          toneClass = "warn"; warn = true;
          msg = `<b>Active</b> · run start.bat`;
        } else if ((placeDown || appDown || studioDown) && addonOk) {
          // DEGRADED session by CHOICE: the user started the agent with Roblox
          // down but other MCP server(s) alive (the "Start agent (Roblox
          // offline)" path) - they may only want the addon tools (e.g. Blender).
          // Keep the warning tone as the honest health signal, but do NOT keep the
          // red imperative "open Roblox Studio" nag on screen for the whole
          // session (warn=false → no zs-state-warn red text). The full nag
          // still shows when NO server is usable (the branches below).
          toneClass = "warn";
          msg = `<b>Active</b>${toolCount(tools)} · Roblox offline`;
        } else if (placeDown) {
          toneClass = "warn"; warn = true;
          msg = `<b>Active</b> · open a place in Studio`;
        } else if (appDown || studioDown) {
          toneClass = "warn"; warn = true;
          msg = studioProcUp
            ? `<b>Active</b> · Studio not connected`
            : `<b>Active</b> · open Studio`;
        } else {
          toneClass = "active";
          // The green "Agent active" text is the live status signal.
          msg = `<b>Active</b>${toolCount(tools)}`;
        }
      } else if (P.isFreshChat() || P.chatIsEmpty()) {
        // Treat ANY empty chat (no turns yet) as the standby/start case - not just
        // the strict fresh-chat match. isFreshChat() also requires an exact root
        // path AND the editor already mounted; on a cold load (e.g. arriving from a
        // search-engine link) the SPA can show pathname/editor before they settle,
        // which used to drop into the discouraging "No agent here" branch on a page
        // that is actually empty and startable. "No agent here" is only correct for
        // an EXISTING conversation (one that has turns) we did not start.
        if (selectedTargetId === "none") {
          toneClass = "standby";
          msg = `Choose an MCP target`;
          label = `Start`; kind = "start"; disabled = true;
          hint = "Select an MCP target first";
        } else {
          const selectedServer = (A.bridge.servers || []).find((item) => item.id === primary);
          const ideTarget = primary === "vscode" || primary === "antigravity";
          const vscodeWorkspaceMissing = ideTarget &&
            !!A.bridge.connected && !!selectedServer && !!selectedServer.alive &&
            !(selectedServer.tools > 0);
          if (primary !== "roblox" &&
              (!bridgeOk || (ideTarget && !workspaceReady))) {
            toneClass = "warn"; warn = true;
            if (A.bridge.connected && ideTarget && (bridgeOk || vscodeWorkspaceMissing) && workspaceProbePending) {
              // A check in progress is not a problem yet: no warning colour.
              toneClass = "starting"; warn = false;
              indicator = `<span class="zs-spin"></span>`;
              msg = `Checking the ${targetNameHtml()} folder…`;
            } else {
              msg = !A.bridge.connected
                ? `<b>Offline</b> · run start.bat`
                : ideTarget && (bridgeOk || vscodeWorkspaceMissing)
                  ? `Open a folder in <b>${targetNameHtml()}</b>`
                  : `<b>${targetNameHtml()}</b> is not connected`;
            }
            label = `Start`; kind = "start"; disabled = true;
          } else if (bridgeOk && (!ideTarget || workspaceReady)) {
            toneClass = "ready";
            msg = `Ready`;
            label = `Start`; kind = "start";
          } else if (addonOk) {
            // Roblox is down but another MCP server is live: allow a DEGRADED start
            // (yellow). The agent runs on the other server(s); Roblox tools stay
            // unavailable until Studio is back. Button enabled, but visibly warned.
            toneClass = "warn"; warn = true;
            msg = !A.bridge.connected
              ? `<b>Offline</b> · run start.bat`
              : studioProcUp
                ? `<b>Studio not connected</b>`
                : `<b>Studio offline</b>`;
            label = "Start without Studio"; kind = "start-degraded";
          } else {
            toneClass = "warn"; warn = true;
            msg = !A.bridge.connected
              ? `<b>Offline</b> · run start.bat`
              : placeDown
                ? `Open a <b>place</b> in Studio`
                : (appDown || studioDown) && studioProcUp
                  ? `Studio not connected`
                  : appDown
                    ? `Open <b>Studio</b>`
                    : studioDown
                      ? `Open <b>Studio</b>`
                      : `Open <b>Studio</b>`;
            label = `Start`; kind = "start";
          }
          if (primary === "roblox") disabled = !bridgeOk && !addonOk;
        }
      } else {
        const ideTarget = primary === "vscode" || primary === "antigravity";
        const targetReady = primary === "roblox"
          ? bridgeOk
          : (bridgeOk && (!ideTarget || workspaceReady));
        if (targetReady) {
          toneClass = "noagent";
          msg = `No agent in this chat`;
          label = `Start here`;
          kind = "start-existing";
          disabled = false;
        } else if (primary === "roblox" && addonOk) {
          toneClass = "warn";
          warn = true;
          msg = `No agent · Studio offline`;
          label = `Start here`;
          kind = "start-existing-degraded";
          disabled = false;
        } else {
          toneClass = "noagent";
          msg = !A.bridge.connected
            ? `No agent · run start.bat`
            : ideTarget && bridgeOk && !workspaceReady
              ? `No agent · open a folder in ${targetNameHtml()}`
              : `No agent in this chat`;
          label = `Start here`;
          kind = "start-existing";
          disabled = true;
        }
      }
      // A healthy session says what it does right now, and how the last run ended.
      // While the user reads back through the chat nothing may look alive.
      if (A.toolRunning && A.waitsOk && !A.staleExtension) {
        // Said even while the user reads back: the command waits for them only.
        toneClass = "warn"; warn = false;
        msg = `<b>Needs your OK</b>${A.toolName ? `<span class="zs-state-more"> · ${esc(A.toolName)}</span>` : ""}`;
        label = "Review"; kind = "review"; disabled = false;
        hint = "Open the Sub-In panel to approve or decline";
      } else if (toneClass === "active") {
        const live = (A.held || !scrollSuppressed()) && (A.running || A.toolRunning);
        works = live;
        if (live) {
          msg = `<b>Working</b>${A.toolRunning && A.toolName ? `<span class="zs-state-more"> · ${esc(A.toolName)}</span>` : ""}`;
        } else if (A.done && A.done.key === P.conversationKey()) {
          indicator = `<span class="zs-state-done">${TICK_ICON}</span>`;
          msg = `<b>Done</b><span class="zs-state-more"> · ${ZSSteps.doneLine(A.done)}</span>`;
        }
      }
      // Parked on visibility: the loop is alive but deliberately frozen because
      // this tab is not the foreground tab of its window. Say so explicitly -
      // otherwise the bar keeps claiming "Agent active" while nothing advances,
      // which reads as a hang (and is what users reported as "it died in the
      // background"). No red warn tone: this is a normal, recoverable pause.
      if (A.parked && (A.running || A.starting)) {
        toneClass = "warn"; warn = false; works = false;
        msg = `<b>Paused</b> · open this tab`;
      }
      // Provider mode guard: some sites (e.g. Arena) only work in one chat mode.
      // When the provider reports the current mode is unsupported, override the
      // bar into a visible warning and disable Start until the user switches back.
      // Skipped once a session is started/starting (the mode is fixed for the
      // conversation by then). Reactive: renderBar runs on every sweep, so the
      // warning appears/clears the instant the user changes the mode dropdown.
      if (!A.started && !A.starting && P.modeWarning) {
        const modeWarn = P.modeWarning();
        if (modeWarn) {
          toneClass = "warn"; warn = true; msg = modeWarn;
          if (kind === "start" || kind === "start-degraded") disabled = true;
        }
      }
      // Only touch the DOM when something actually changed. renderBar runs on
      // every sweep; rewriting stateEl.innerHTML each time recreated the spinner
      // <span> and RESTARTED its CSS animation, so "Starting…" appeared to stutter.
      const busy = !stopBtn.hidden;
      // Keep target and provider selectors available before startup so the user
      // can choose both sides of the connection before launching the agent.
      const showExtras = true;
      const sig = [toneClass, indicator, msg, label, kind, disabled, warn, busy, showExtras, hint].join("|");
      if (sig === lastBarSig) return;
      lastBarSig = sig;
      // Set the tone WITHOUT clobbering other classes (e.g. zs-bar-inline, which
      // placeBar adds for the in-flow mount - overwriting className broke the
      // layout, making the bar fall back to fixed positioning and overlap).
      bar.classList.remove("tone-standby", "tone-ready", "tone-active", "tone-warn", "tone-noagent", "tone-starting");
      bar.classList.add(`tone-${toneClass}`);
      // A lamp in front of the words carries the state colour; the words stay in
      // the text colour of the bar, readable on any composer.
      stateEl.innerHTML = (indicator || `<span class="zs-lamp"></span>`) + `<span class="zs-state-txt">${msg}</span>`;
      stateEl.title = stateEl.textContent || ""; // the full line when it is cut short
      stateEl.classList.toggle("zs-state-warn", warn);
      setButtonText(actionBtn, label);
      actionBtn.title = hint;
      actionBtn.dataset.kind = kind;
      actionBtn.disabled = disabled;
      // The Stop button replaces the action button while the agent is busy.
      // With no kind (e.g. agent active, or an existing chat) there's no primary
      // action to offer, so the button is hidden entirely.
      // Review stands beside it: a command that waits can be answered or stopped.
      actionBtn.style.display = ((busy && kind !== "review") || !kind) ? "none" : "";
      bar.classList.toggle("zs-asks", kind === "review");
      if (dotBtn) {
        dotBtn.classList.toggle("zs-wait", kind === "review");
        dotBtn.classList.toggle("zs-busy", works);
        tipDot();
      }
      // AI selector + tips/support: only once a session is live. Discord stays
      // visible in every state (it's the help link).
      if (switchBtn) switchBtn.style.display = showExtras ? "" : "none";
    }
    let lastBarSig = "";
    // What the hidden bar would say, on the button that brings it back.
    function tipDot() {
      const says = (stateEl.textContent || "").trim();
      dotBtn.title = `Show Sub-In Connect${toggleKey ? ` (${toggleKey})` : ""}${says ? `\n${says}` : ""}`;
      dotBtn.setAttribute("aria-label", `Show Sub-In Connect${says ? `. ${says}` : ""}`);
    }

    // Thin wrappers kept for the core's call sites; the decision lives in renderBar.
    function setStarted() { renderBar(); }
    function setStarting() { renderBar(); }

    function setStatus(s) {
      A.bridge = s;
      A.statusKnown = true;
      if (!bar) return;
      const servers = s.servers || [];
      const primary = effectivePrimary();
      if (primary !== "roblox") {
        const selected = servers.find((item) => item.id === primary);
        const serverConnected = !!s.connected && !!selected && !!selected.alive;
        const ready = serverConnected &&
          ((selected.tools || 0) > 0 || activeTools().length > 0);
        bridgeOk = ready;
        studioDown = false;
        placeDown = false;
        appDown = false;
        studioProcUp = false;
        addonOk = false;
        setTarget(selectedTargetId);
        if (wasConnected && !s.connected) bridgeAlert(true);
        if (s.connected) bridgeAlert(false);
        wasConnected = s.connected;
        if (s.connected && !setupSeen) {
          setupSeen = true;
          try { chrome.storage.local.set({ zsSetupSeen: true }); } catch { }
        }
        // Workspace probe throttle. A 5 s floor was too tight: renderBar() is
        // re-entrant (status timer + DOM mutations + this block's own finally()),
        // so the probe could fire twice in a row and reach ~24 list_dir/min -
        // measured 29,280 probe calls in one day, which starved real tool calls
        // and made the bridge look unreachable. The success floor is 120 s: a live
        // probe log showed 788 list_dir results (592 of them this exact probe) in
        // six hours, i.e. one probe every 30 s, all of them saying the same thing.
        // Backoff grows after a failure and success resets it to the floor.
        const probeFloor = workspaceReady === false && workspaceProbeFails > 0
          ? Math.min(5000 * Math.pow(2, Math.min(workspaceProbeFails, 5)), 300000)
          : 120000;
        const shouldProbeWorkspace = !A.started && !A.running && !A.subagent &&
          (!document.hidden || workspaceProbeAt === 0);
        if ((primary === "vscode" || primary === "antigravity") && serverConnected &&
          typeof selected.ready === "boolean") {
          workspaceReady = !!selected.ready;
          workspaceProbeFails = workspaceReady ? 0 : 1;
        } else if ((primary === "vscode" || primary === "antigravity") && serverConnected &&
          shouldProbeWorkspace && !workspaceProbePending &&
          Date.now() - workspaceProbeAt >= probeFloor) {
          workspaceProbeAt = Date.now();
          workspaceProbePending = true;
          ensureTools(false).then(() => {
            const workspaceTool = activeTools().find((tool) => bareToolName(tool.name) === "list_dir");
            bridgeOk = serverConnected &&
              ((selected.tools || 0) > 0 || activeTools().length > 0);
            if (!workspaceTool) {
              workspaceReady = false;
              workspaceProbeFails += 1;
              return;
            }
            return bg({
              type: "call_tool",
              name: workspaceTool.name,
              arguments: { path: "." },
              server: primary,
              allowed_servers: allowedTargets(),
              timeout: 5000,
            }).then((result) => {
              workspaceReady = !!(result && result.ok);
              workspaceProbeFails = workspaceReady ? 0 : workspaceProbeFails + 1;
            });
          }).catch((error) => {
            workspaceReady = false;
            workspaceProbeFails += 1;
            console.warn("[snapgentV3] Could not verify IDE workspace:", error);
          }).finally(() => {
            workspaceProbePending = false;
          });
        } else if ((primary === "vscode" || primary === "antigravity") && !serverConnected) {
          workspaceReady = false;
        }
        renderBar();
        refreshSetup(s.connected);
        return;
      }
      // snapgentV3 status tracks ONLY the primary Roblox MCP server. Every other
      // server is an addon and must NEVER make the status/gate look connected while
      // Roblox itself is down. Old bridges don't send per-server health, so fall
      // back to the aggregate signals they do send (mcpAlive / total tools).
      const roblox = servers.find((x) => x.id === "roblox");
      const mcpUp = roblox ? !!roblox.alive : (!!s.mcpAlive || servers.some((x) => x.alive));
      // Roblox-only count drives the connectivity gate; an addon must never make
      // the Roblox target appear usable while Roblox itself is down...
      const robloxTools = roblox ? (roblox.tools || 0) : (s.tools || 0);
      const mcpOk = s.connected && (mcpUp || robloxTools > 0);
      // ...but the DISPLAYED count is the aggregate across every server (Roblox +
      // addons like Blender), so it stays consistent with the bar and doesn't
      // under-report when addon servers are loaded.
      const totalTools = servers.reduce((n, x) => n + (x.tools || 0), 0) || s.tools || robloxTools;
      // studio === false means the MCP server answered but the Studio is not USABLE
      // (no place loaded). studioApp tells the two sub-cases apart:
      //   studioApp === false → no Studio connected at all (app closed OR its MCP
      //                         server option is disabled - indistinguishable).
      //   studioApp === true  → Studio open but no place loaded (home screen / place
      //                         closed mid-session). THIS is the case that used to
      //                         wrongly read "Connected".
      // null/undefined = unknown (old bridge / probe busy) → don't degrade.
      const studioOff = mcpOk && s.studio === false;
      const noApp = studioOff && s.studioApp === false;
      const noPlace = studioOff && s.studioApp === true;
      const ok = mcpOk && !studioOff;
      // Studio PROCESS running on the machine (bridge-side tasklist check).
      // Splits noApp into its two truly different situations: Studio not
      // launched at all vs Studio OPEN but its MCP plugin never registered
      // with the bridge. The plugin only attempts to register ONCE (at Studio
      // boot or on a panel/toggle interaction) and never retries by itself,
      // so for the second case "open Roblox Studio" is dead-end advice - the
      // action that actually works (validated live 3x, 2026-07-11) is opening
      // Assistant Settings > MCP Servers inside the already-open Studio.
      const procUp = s.studioProc === true;
      let txt;
      if (!s.connected) txt = "Bridge offline, run start.bat";
      else if (!mcpOk) txt = "Bridge OK, open Roblox Studio";
      else if (noPlace) txt = "Roblox Studio is open but no place is loaded - open a place";
      else if (noApp) txt = procUp
        ? "Studio is open but not connected - in Studio, open Assistant Settings > MCP Servers (or toggle its MCP server off/on)"
        : "Roblox Studio not connected - open it and enable its MCP server";
      else if (studioOff) txt = "Studio not connected";
      else txt = `Connected · ${totalTools} tools ready`;
      stateEl.title = txt;
      bridgeOk = ok;
      studioDown = studioOff;
      placeDown = noPlace;
      appDown = noApp;
      studioProcUp = procUp;
      // A non-Roblox MCP (Blender, Sketchfab, ...) that is actually alive. When
      // Roblox itself is down but such a server is present, the session can still
      // start in a DEGRADED mode - the agent just can't touch Roblox until Studio
      // is back. Gated on s.connected so a dropped bridge never reads as usable.
      addonOk = !!s.connected && servers.some((x) => x.id !== "roblox" && x.alive && (x.tools || 0) > 0);
      // Bridge-drop alert: a clear, persistent red banner the moment a
      // previously-connected bridge goes offline. Clears on reconnect.
      if (wasConnected && !s.connected) bridgeAlert(true);
      if (s.connected) bridgeAlert(false);
      wasConnected = s.connected;
      // Once the bridge has connected at least once, onboarding is done: never
      // resurface the "download the bridge" setup card again (otherwise, if the
      // bridge later drops, it would reappear on top of the bridge-lost banner).
      if (s.connected && !setupSeen) {
        setupSeen = true;
        try { chrome.storage.local.set({ zsSetupSeen: true }); } catch { }
      }
      renderBar();
      refreshSetup(s.connected);
    }

    // The page outlived its extension build (reload / Chrome auto-update /
    // disable+enable). Distinct from bridgeAlert on purpose: opposite cause,
    // opposite fix, and this one NEVER self-heals, so the banner has no Close
    // button and offers the reload directly rather than telling the user to go
    // restart a bridge that was never down.
    function staleExtensionAlert() {
      // Latch it BEFORE painting, so the bar drops its frozen "Agent active ·
      // N tools" in the same pass and never contradicts the banner.
      A.staleExtension = true;
      renderBar();
      if (bridgeBannerEl) { bridgeBannerEl.remove(); bridgeBannerEl = null; }
      if (root.querySelector(".zs-banner.zs-stale")) return;
      const b = message("warn zs-stale", "Reload this page", "Sub-In Connect was updated. This page still runs the old version.",
        [{ label: "Reload page", main: true, run: () => location.reload() }]);
      bridgeBannerEl = b;
    }

    // Show (on=true) / clear (on=false) the bridge-disconnected red banner.
    function bridgeAlert(on) {
      if (!on) {
        if (bridgeBannerEl) { bridgeBannerEl.remove(); bridgeBannerEl = null; }
        return;
      }
      if (bridgeBannerEl) return; // already shown
      const b = message("warn", "Sub-In Connect disconnected", "The bridge stopped. Run start.bat and keep the target app open.",
        null, () => { if (bridgeBannerEl === b) bridgeBannerEl = null; });
      bridgeBannerEl = b;
    }

    // Show (v=true) / hide the Stop button while the agent is busy. The
    // primary action button swaps out for it (handled in renderBar via busy).
    // Forced hidden during bootstrap (A.starting) so the bar stays on "Starting…"
    // (else it flickers Starting → Stop → Starting as generation toggles). The
    // caller decides the rest, including native-stop de-duplication.
    function showStop(v) {
      if (!stopBtn) return;
      // Stay visible while winding down (A.stopping), so the button doesn't blink
      // off when the live generation signal toggles as the loop drains.
      const allow = (v || A.stopping) && !A.starting;
      const was = stopBtn.hidden;
      stopBtn.hidden = !allow;
      // Restore the normal, clickable Stop look whenever we're shown for a fresh
      // active turn (not a stop-in-progress).
      if (allow && !A.stopping && stopBtn.dataset.state === "stopping") {
        stopBtn.disabled = false;
        setButtonText(stopBtn, "Stop");
        delete stopBtn.dataset.state;
      }
      if (was !== stopBtn.hidden) renderBar(); // reflect the action/stop swap
    }

    // Instant feedback the moment the user clicks Stop: lock the button into a
    // disabled "Stopping…" state so they see it registered, even though the
    // loop takes a beat to actually wind down (finish the in-flight tool/await).
    function markStopping() {
      if (!stopBtn) return;
      stopBtn.hidden = false;
      stopBtn.disabled = true;
      stopBtn.dataset.state = "stopping";
      setButtonText(stopBtn, "Stopping…");
      renderBar();
    }

    // A gentle, one-time nudge: the user typed on a fresh chat without starting
    // the agent. We do NOT block the send (plain chat is fine) - we just point at
    // the Start button so they discover how to enable Roblox control.
    let nudged = false;
    function nudgeStart() {
      if (A.started || !P.isFreshChat()) return;
      if (!nudged) {
        nudged = true;
        toast(`Press Start in the Sub-In bar to give this chat your tools.`);
      }
      if (!actionBtn) return;
      actionBtn.classList.add("zs-flash");
      setTimeout(() => actionBtn.classList.remove("zs-flash"), 1200);
    }

    // ── Theme auto-detection (light / dark) ─────────────────────────────────
    // The panel and the in-conversation chips are dark-themed by default. On a
    // LIGHT host page the chips' light text on a near-transparent tint becomes
    // invisible, so we detect the page's effective background luminance and add
    // `.zs-light` to <html>; overlay.css then flips to readable light colours.
    // Most chat sites declare their theme EXPLICITLY (a `dark`/`light` class on
    // <html>/<body>, a data-theme attribute, or CSS color-scheme) - far more
    // reliable than luminance, since many (e.g. z.ai) leave <html>/<body> with a
    // transparent background and paint the theme on a deeper container. Returns
    // "light" | "dark" | null (no explicit signal).
    function pageThemeHint() {
      const de = document.documentElement, b = document.body;
      const cls = (de.className + " " + (b ? b.className : "")).toLowerCase();
      if (/\bdark\b/.test(cls)) return "dark";
      if (/\blight\b/.test(cls)) return "light";
      const attr = (de.getAttribute("data-theme") || de.getAttribute("data-color-mode") ||
        de.getAttribute("data-color-scheme") || "").toLowerCase();
      if (/dark/.test(attr)) return "dark";
      if (/light/.test(attr)) return "light";
      const cs = (getComputedStyle(de).colorScheme || "").toLowerCase();
      if (/dark/.test(cs) && !/light/.test(cs)) return "dark";
      if (/light/.test(cs) && !/dark/.test(cs)) return "light";
      return null;
    }
    // Fallback only: luminance of the first opaque background up the tree.
    function effectiveBg() {
      let n = document.body;
      while (n && n !== document.documentElement) {
        const c = getComputedStyle(n).backgroundColor;
        if (c && !/(transparent)/.test(c) && !/,\s*0\s*\)$/.test(c)) return c;
        n = n.parentElement;
      }
      return getComputedStyle(document.documentElement).backgroundColor || "rgb(255,255,255)";
    }
    function applyTheme() {
      applyDisplay();
      let light;
      const hint = pageThemeHint();
      if (hint) {
        light = hint === "light";
      } else {
        const m = (effectiveBg().match(/\d+(?:\.\d+)?/g) || []).map(Number);
        if (m.length < 3) return;
        light = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2] > 140;
      }
      document.documentElement.classList.toggle("zs-light", light);
      cardCache.stale = true; // look for the composer card again
      applyHostLook(light);
    }

    // Borrow the site's own look: the colour of its composer and its typeface go
    // into --zs-host and --zs-font, and overlay.css derives every surface from
    // them. That is what makes the same bar look at home on Claude's warm grey,
    // ChatGPT's black and Gemini's blue-grey. Only greys within HOST_TONE are
    // taken (mean of r, g, b), so the text colours keep their contrast; anything
    // else falls back to the default in the stylesheet.
    const HOST_TONE = { dark: [0, 62], light: [236, 255] };
    function applyHostLook(light) {
      const ed = P.getEditor && P.getEditor();
      if (!ed) return; // keep the last look while the composer is being rebuilt
      try {
        const style = document.documentElement.style;
        const put = (name, value) => {
          if (style.getPropertyValue(name) === value) return;
          if (value) style.setProperty(name, value); else style.removeProperty(name);
        };
        const c = parseColor(opaqueBg(ed));
        const [low, high] = HOST_TONE[light ? "light" : "dark"];
        const fits = c && [c.r, c.g, c.b].every((v) => v >= low && v <= high);
        put("--zs-host", fits ? `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})` : "");
        const family = getComputedStyle(ed).fontFamily || "";
        put("--zs-font", family && !/mono/i.test(family) ? family : "");
      } catch { }
    }

    // Where the bar lives INSIDE the site's composer. We insert it as a real,
    // in-flow DOM node (between the model tabs and the input on DeepSeek), so it
    // takes the full composer width and never overlaps the site's own controls.
    // The mount point is derived from each provider's composerFrame()+getEditor(),
    // or a provider can override it via barMount(). Returns {parent, before}.
    // The provider decides the exact mount (it knows which element is the input
    // box and where a child reflows cleanly). If a provider doesn't supply one,
    // we fall back to the floating bar rather than risk overlapping its layout.
    function computeBarMount() {
      if (!P.barMount) return null;
      const m = lately("mount", P.barMount, (m) => m.parent && m.parent.isConnected && (!m.before || m.before.parentElement === m.parent));
      return (m && m.parent && m.parent.isConnected) ? m : null;
    }

    // The loops that place the bar and the cover run every frame, and finding the
    // message box means a search of the whole page. It is looked for again eight
    // times a second, and at once when what was found has left the page.
    const found = new Map();
    function lately(key, find, holds = (el) => el.isConnected) {
      const now = performance.now(), was = found.get(key);
      if (was && now < was.until && (!was.it || holds(was.it))) return was.it;
      const it = find();
      found.set(key, { it, until: now + 120 });
      return it;
    }
    const editorNow = () => lately("editor", () => (P.getEditor && P.getEditor()) || null);
    const frameNow = () => lately("frame", () => (P.composerFrame && P.composerFrame()) || null);
    // A login window or a bot check is in front of the message box.
    const coveredNow = () => lately("covered", () =>
      !!((P.captchaPresent && P.captchaPresent()) || (P.overlayBlocking && P.overlayBlocking())), () => true);

    // Floating fallback geometry (used only when no inline mount is available).
    const BAR_MAX_W = 560, BAR_GAP = 8;

    // Anchored mode bookkeeping: the composer element whose top padding we are
    // borrowing to seat the bar (see the anchored branch below). Cleared when we
    // leave anchored mode so the site's composer returns to its normal layout.
    let anchorPadEl = null;
    function clearAnchorPad() {
      if (anchorPadEl) { try { anchorPadEl.style.paddingTop = ""; } catch { } anchorPadEl = null; }
    }

    // Room above the composer for the queue panel (and for a bar docked "above").
    // The panel floats, so without this it lay on top of the last message of the
    // chat, or on the greeting of a new one. The room is a top margin on the
    // element the bar belongs to; it follows the panel's height.
    let roomEl = null;
    function setRoom(el, px) {
      if (roomEl && roomEl !== el) { try { roomEl.style.marginTop = ""; } catch { } }
      roomEl = el || null;
      if (!el) return;
      const room = px ? Math.round(px) + "px" : "";
      if (el.style.marginTop !== room) el.style.marginTop = room;
    }
    const queueRoom = () => (queuePanel && !queuePanel.hidden ? queuePanel.offsetHeight + 6 : 0);

    // The rounded card the user sees around the message box: the outermost drawn,
    // rounded ancestor that is still about the size of `start`. The queue panel
    // lines up with it. Cached, because it reads computed styles; applyTheme()
    // marks it stale every 2 s so a rebuilt composer is found again.
    let cardCache = { start: null, el: null };
    function dockCard(start) {
      if (!cardCache.stale && cardCache.start === start && cardCache.el && cardCache.el.isConnected) return cardCache.el;
      const base = start.getBoundingClientRect();
      let card = start;
      for (let n = start, i = 0; n && n !== document.body && i < 5; n = n.parentElement, i++) {
        const r = n.getBoundingClientRect();
        if (r.height > base.height + 120 || r.width > base.width + 80) break;
        const s = getComputedStyle(n);
        const drawn = s.boxShadow !== "none" || parseFloat(s.borderTopWidth) > 0 ||
          !/(transparent|,\s*0\s*\))$/.test(s.backgroundColor);
        if (drawn && parseFloat(s.borderTopLeftRadius) >= 12) card = n;
      }
      cardCache = { start, el: card };
      return card;
    }

    // ── Where the round button stands ──────────────────────────────────────
    // The bottom right corner of the page. Where the site has something of its own
    // there (a help button, a notice, its message box in a narrow window) the button
    // takes one or two steps up; when those are taken as well (a document open beside
    // the chat) it stands above the message box, where the bar would be: step -1.
    const DOT = 34, DOT_EDGE = 20, DOT_UP = 42;
    const SITE_CONTROL = "button, a[href], input, textarea, select, iframe, [role='button'], [contenteditable='true']";
    const dotCorner = (step) => ({
      left: document.documentElement.clientWidth - DOT_EDGE - DOT,
      top: innerHeight - DOT_EDGE - DOT - step * DOT_UP,
    });
    const dotTouches = (box, { left, top }, gap = 8) => box.right > left - gap && box.left < left + DOT + gap &&
      box.bottom > top - gap && box.top < top + DOT + gap;
    function dotStepNow(box, home) {
      const turns = getItemSet() || new Set();
      const inChat = (e) => { for (let n = e; n; n = n.parentElement) if (turns.has(n)) return true; return false; };
      // A notice that floats over the page (cookies, help) would be covered, or cover
      // the button. The frame of the page or of the message box is no notice.
      const floats = (e) => getComputedStyle(e).position === "fixed" && !e.contains(home) &&
        !(e.clientWidth > innerWidth * 0.9 && e.clientHeight > innerHeight * 0.9);
      const inUse = (x, y) => document.elementsFromPoint(x, y).some((e) => !e.closest("#zs-root") &&
        ((e.matches(SITE_CONTROL) && !inChat(e)) || floats(e)));
      for (let step = 0; step < 3; step++) {
        const at = dotCorner(step), l = at.left - 4, t = at.top - 4, r = at.left + DOT + 4, b = at.top + DOT + 4;
        if (at.top < 4) break;
        if (dotTouches(box, at)) continue;
        if (![[l, t], [r, t], [l, b], [r, b], [(l + r) / 2, (t + b) / 2]].some(([x, y]) => inUse(x, y))) return step;
      }
      return -1;
    }
    // ── end: where the round button stands ─────────────────────────────────
    let dotStep = null, dotNext = null, dotDue = 0, dotView = "";
    function placeDot() {
      if (!dotBtn || dotBtn.hidden) return;
      const e = frameNow() || editorNow();
      // No message box means no chat; a login window or a bot check needs the page.
      const r = e && !coveredNow() ? dockCard(e).getBoundingClientRect() : null;
      if (!r || !r.width) { dotBtn.style.display = "none"; dotStep = null; return; }
      const now = performance.now(), view = `${innerWidth}x${innerHeight}`;
      if (dotStep === null || view !== dotView || (dotStep >= 0 && dotTouches(r, dotCorner(dotStep)))) {
        dotStep = dotStepNow(r, e);
        dotNext = null;
        dotView = view;
        dotDue = now + 500;
      } else if (now >= dotDue) {
        // Something that passes by, such as a tip, must not make it jump.
        const next = dotStepNow(r, e);
        if (next !== dotStep && next === dotNext) { dotStep = next; dotNext = null; }
        else dotNext = next === dotStep ? null : next;
        dotDue = now + 500;
      }
      dotBtn.style.display = "inline-flex";
      if (dotStep >= 0) {
        const at = dotCorner(dotStep);
        dotBtn.style.left = at.left + "px";
        dotBtn.style.top = at.top + "px";
        return;
      }
      dotBtn.style.left = Math.round(r.right - 38) + "px";
      dotBtn.style.top = Math.max(4, Math.round(r.top - 44)) + "px";
    }

    // The queue panel sits right above the bar, or above the composer card when
    // the bar is inside it, at the same left edge and width. It only reads where
    // the bar ended up, so it hugs the composer on every site and in every bar mode
    // (inline, anchored, floating) without touching the site's DOM. It hides
    // whenever the bar does (HUD collapsed, captcha, login modal). Collapsed,
    // it shrinks to its header pill. One frame of lag behind the bar is fine.
    function placeQueue() {
      const qp = queuePanel;
      if (!qp) return;
      const hide = () => { if (!qp.hidden) qp.hidden = true; };
      if (A.subagent || hudHidden || !bar || bar.style.display === "none") return hide();
      const br = bar.getBoundingClientRect();
      if (!br.width) return hide();
      if (qp.hidden) qp.hidden = false;
      let top = br.top;
      let left = br.left, width = br.width;
      // A bar inside the composer card: line up with the card, not with the bar.
      const card = cardCache.el;
      if (card && card.isConnected) {
        const cr = card.getBoundingClientRect();
        if (cr.width) { top = Math.min(top, cr.top); left = cr.left; width = cr.width; }
      }
      const h = qp.offsetHeight;
      qp.style.left = Math.round(left) + "px";
      qp.style.width = qp.classList.contains("zs-q-collapsed") ? "" : Math.round(width) + "px";
      qp.classList.toggle("zs-q-narrow", width < 520);
      qp.style.top = Math.max(4, Math.round(top - h - 6)) + "px";
    }

    function placeBar() {
      barRaf = requestAnimationFrame(placeBar);
      if (!bar) return;
      placeQueue();

      // Self-heal: a SPA navigation or a full re-render on the host (seen on Arena
      // when the message frame jumps/teleports to the bottom) can detach our whole
      // #zs-root from <html>, taking the bar with it - and nothing re-adds it, so
      // the panel just vanishes. Re-append it whenever it's been detached; this
      // rAF loop is resilient (its next frame is scheduled before any body code),
      // so the panel reappears on the very next frame.
      if (root && !root.isConnected) {
        try { document.documentElement.appendChild(root); } catch { }
      }

      // Collapsed on purpose: keep the card down and show the round button
      // instead. The frame loop stays alive, so the button makes way when the
      // layout moves.
      if (hudHidden) {
        bar.style.display = "none";
        clearAnchorPad();
        setRoom(null);
        closeMenus();
        placeDot();
        return;
      }
      if (dotBtn && !dotBtn.hidden) dotBtn.hidden = true;

      // While a bot-check challenge OR a blocking modal (login / consent) is on
      // screen, get fully out of the way: the (often transparent) anchored bar is
      // a real full-width element over the composer's top edge and would silently
      // intercept clicks on the challenge's / modal's buttons (e.g. "Continue with
      // Google" at sign-in). Hide the bar and drop the reserved padding strip; it
      // reappears on the next frame once the overlay clears.
      if (coveredNow()) {
        bar.style.display = "none";
        clearAnchorPad();
        setRoom(null);
        closeMenus();
        return;
      }

      // Preferred: in-flow mount inside the composer (no overlap, full width).
      const mount = computeBarMount();
      if (mount) {
        clearAnchorPad();
        if (bar.parentElement !== mount.parent || bar.nextElementSibling !== mount.before) {
          try { mount.parent.insertBefore(bar, mount.before || null); } catch { }
        }
        if (!bar.classList.contains("zs-bar-inline")) {
          bar.classList.add("zs-bar-inline");
          bar.style.cssText = ""; // drop any leftover float positioning
        }
        // Transparent (blends in) when mounted INSIDE the input box; surface card
        // when mounted ABOVE it. The provider's barMount() signals which via .inside.
        bar.classList.toggle("zs-bar-inside", !!mount.inside);
        bar.style.display = "flex";
        if (mount.inside) setRoom(dockCard(mount.parent), queueRoom());
        else { cardCache = { start: null, el: null }; setRoom(bar, queueRoom()); }
        if (menuEl && !menuEl.hidden) {
          const br = bar.getBoundingClientRect();
          positionMenu(br);
        }
        return;
      }

      // Anchored mode: the provider wants the integrated, in-composer LOOK but
      // its composer is a framework-reconciled subtree we must NOT insert our
      // node into (e.g. Kimi's Vue tree - inserting #zs-bar there makes Vue's
      // next diff reuse the bar node as a host and nest the editor inside it).
      // So we keep the bar in our own #zs-root, position it (position:fixed) to
      // hug the composer's top edge at full width, and RESERVE that strip with
      // padding-top on the composer so it reads as in-flow without ever becoming
      // a child of the framework's DOM. barAnchor() returns the element to hug.
      const anchorEl = lately("anchor", () => (P.barAnchor && P.barAnchor()) || null);
      if (anchorEl && anchorEl.isConnected) {
        bar.classList.remove("zs-bar-inline", "zs-bar-inside");
        bar.classList.add("zs-bar-anchored");
        if (root && bar.parentElement !== root) root.appendChild(bar);
        const r = anchorEl.getBoundingClientRect();
        if (!r.width) { bar.style.display = "none"; clearAnchorPad(); setRoom(null); closeMenus(); return; }
        bar.style.display = "flex";
        const bh = bar.offsetHeight || 34;
        // P.barDock says how the bar sits on the anchor:
        //   (unset)  in a strip of padding at the top of the drawn card,
        //   "strip"  the same strip, but the anchor is a bare wrapper around the
        //            card, so the bar is drawn as a card of its own,
        //   "above"  outside the box: its room is a margin, not padding, for a
        //            composer whose inside must not be touched.
        const dock = P.barDock || "";
        bar.classList.toggle("zs-bar-above", !!dock);
        let barTop = r.top;
        if (dock === "above") {
          clearAnchorPad();
          barTop = r.top - bh - 8;
          setRoom(anchorEl, queueRoom() + bh + 8);
        } else {
          if (anchorPadEl && anchorPadEl !== anchorEl) clearAnchorPad();
          anchorPadEl = anchorEl;
          anchorEl.style.paddingTop = (bh + 6) + "px"; // reserve the strip the bar sits in (+gap)
          setRoom(dock ? anchorEl : dockCard(anchorEl), queueRoom());
        }
        if (dock) cardCache = { start: null, el: null };
        bar.style.left = Math.round(r.left) + "px";
        bar.style.top = Math.round(barTop) + "px";
        bar.style.width = Math.round(r.width) + "px";
        if (menuEl && !menuEl.hidden) {
          bar.classList.remove("zs-bar-inline"); // ensure fixed geometry for menu math
          positionMenu({ left: r.left, right: r.left + r.width, top: barTop, bottom: barTop + (bar.offsetHeight || 34) });
        }
        return;
      }
      bar.classList.remove("zs-bar-anchored", "zs-bar-above");
      clearAnchorPad();
      setRoom(null);
      cardCache = { start: null, el: null };

      // Fallback: float just above the editor (fixed positioning), for sites
      // where no clean inline mount could be resolved.
      if (bar.classList.contains("zs-bar-inline")) {
        bar.classList.remove("zs-bar-inline");
        if (root && bar.parentElement !== root) root.appendChild(bar);
      }
      const f = editorNow() || frameNow();
      if (!f) { bar.style.display = "none"; closeMenus(); return; }
      bar.style.display = "flex";
      const r = f.getBoundingClientRect();
      if (!r.width) { bar.style.display = "none"; return; }
      const w = Math.min(r.width, BAR_MAX_W);
      const left = Math.round(r.left + (r.width - w) / 2);
      const bh = bar.offsetHeight || 40;
      const top = Math.max(4, Math.round(r.top - bh - BAR_GAP));
      bar.style.width = w + "px";
      bar.style.left = left + "px";
      bar.style.top = top + "px";
      // Keep the open "more" menu anchored to the bar, opening upward.
      if (menuEl && !menuEl.hidden) {
        const br = bar.getBoundingClientRect();
        positionMenu(br);
      }
    }

    // Called by the core's sweep + after state changes: refresh the bar content.
    // (Positioning runs continuously in placeBar; this only updates what's shown.)
    function updateStartGate() { renderBar(); }

    // Masks the input box while the extension types/sends, so the copied text
    // and the submit aren't visible to the user.
    // Returns a FULLY OPAQUE colour that matches what is VISUALLY behind the cover.
    // The cover must hide the typed text, so it can't be translucent - but simply
    // returning the first solid ancestor is wrong when the composer surface itself
    // is translucent: Meta's card is rgba(56,56,56,0.8) over a dark page, so its
    // real on-screen colour is a BLEND (~rgb(50,50,50)), lighter than the bare page
    // (rgb(24,24,25)). Filling the cover with the page colour made it visibly
    // darker than the composer. So collect the background layers from `el` up to
    // the first opaque ancestor and FLATTEN them (alpha compositing) into one solid
    // colour that reproduces the composer's actual appearance.
    function opaqueBg(el) {
      if (P.coverBg) {
        try {
          const customBg = P.coverBg(el);
          if (customBg && customBg !== "transparent" && !/,\s*0\s*\)$/.test(customBg)) return customBg;
        } catch { }
      }
      const layers = [];
      let n = el;
      while (n && n !== document.documentElement) {
        const c = parseColor(getComputedStyle(n).backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 0.999) break; // opaque base reached - nothing behind matters
        }
        n = n.parentElement;
      }
      // Guarantee an opaque base at the bottom of the stack.
      if (!layers.length || layers[layers.length - 1].a < 0.999) {
        const base = parseColor(getComputedStyle(document.body).backgroundColor) ||
          { r: 255, g: 255, b: 255, a: 1 };
        layers.push({ r: base.r, g: base.g, b: base.b, a: 1 });
      }
      // We collected top-most (el) first, so composite from the opaque base (last)
      // upward toward el (first).
      let out = layers[layers.length - 1];
      for (let i = layers.length - 2; i >= 0; i--) out = blendOver(layers[i], out);
      return `rgb(${Math.round(out.r)}, ${Math.round(out.g)}, ${Math.round(out.b)})`;
    }
    // Parse an rgb()/rgba() computed colour into {r,g,b,a}. Returns null for
    // "transparent"/unparseable. getComputedStyle always yields rgb/rgba form.
    function parseColor(c) {
      if (!c || c === "transparent") return null;
      const m = c.match(/rgba?\(([^)]+)\)/i);
      if (!m) return null;
      const p = m[1].split(",").map((x) => parseFloat(x));
      return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 };
    }
    // Source-over compositing of a (possibly translucent) fg onto an opaque bg.
    function blendOver(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }

    function inputCover(on) {
      const ed = P.getEditor();
      // Scrolling up through history hides the busy cover as well: the user is
      // browsing, not watching the agent. The INTENT flag stays untouched, so
      // the cover returns by itself once the scroll window expires and the loop
      // is still genuinely running.
      if (on && scrollSuppressed()) {
        if (cover) cover.style.display = "none";
        if (ed) ed.classList.remove("zs-typing");
        // Cover is hidden while the user browses history, so let the site's own
        // placeholder show again; the intent flag stays on and place() hides it
        // once the cover returns.
        document.documentElement.classList.remove("zs-cover-on");
        cancelAnimationFrame(coverRaf);
        return;
      }
      if (!on) {
        if (cover) { cover.style.display = "none"; cover.dataset.on = ""; }
        if (ed) ed.classList.remove("zs-typing");
        // Agent finished: the composer's own placeholder ("Ask ChatGPT") must
        // come back the moment the cover is lifted (user request 2026-11-18).
        document.documentElement.classList.remove("zs-cover-on");
        cancelAnimationFrame(coverRaf);
        return;
      }
      if (!ed) return;
      // Hide the site's placeholder for as long as the cover is intended on, so
      // "Agent is working…" is the only readable line in the composer band.
      document.documentElement.classList.add("zs-cover-on");
      ed.classList.add("zs-typing"); // make the typed text itself invisible
      if (!cover) {
        cover = document.createElement("div");
        cover.id = "zs-input-cover";
        cover.innerHTML = `<span class="zs-cover-spin" aria-hidden="true"></span><span class="zs-cover-main">Agent is working…</span>`;
        document.documentElement.appendChild(cover);
      }
      const say = () => {
        const words = A.toolRunning && A.waitsOk ? "Waiting for your OK…" : "Agent is working…";
        const main = cover.querySelector(".zs-cover-main");
        if (main && main.textContent !== words) main.textContent = words;
      };
      say();
      cover.dataset.on = "1"; // intent flag: keep the place() loop alive while set
      cover.style.display = "flex";
      const place = () => {
        // Loop runs while the cover is INTENDED on (dataset.on), not while it's
        // visible - so we can hide it for an overlay and still restore it after.
        if (!cover || cover.dataset.on !== "1") return;
        say();
        const e = editorNow();
        if (!e) { coverRaf = requestAnimationFrame(place); return; }
        // Re-assert the typing mask on the CURRENT editor node: sites that
        // recreate the editor on each inject/clear (Kimi's Vue) drop the class,
        // which would un-hide the raw text and un-cap its height. Cheap idempotent
        // add every frame keeps the mask + height cap glued to the live node.
        if (!e.classList.contains("zs-typing")) e.classList.add("zs-typing");
        // The cover is SIZED to coverTarget() when a provider supplies one, else
        // to the editor node itself. Some composers (Meta AI) make the editable a
        // tiny line inside a much larger rounded card - covering only the editor
        // left the rest of the card exposed and CLICKABLE (a careful click focused
        // the editor and let the user type behind the cover). Meta returns its
        // whole composer card so the cover blankets the entire input band and its
        // pointer-events:auto blocks every click. The typing mask above still lives
        // on the real editor node `e`.
        const covNode = lately("cover", () => (P.coverTarget && P.coverTarget()) || null) || e;
        // While a blocking modal (login / consent) or bot-check is up, hide the
        // cover so it doesn't sit on top of the modal; it reappears once the
        // overlay clears (the loop keeps running).
        if (coveredNow()) {
          cover.style.display = "none";
          coverRaf = requestAnimationFrame(place);
          return;
        }
        cover.style.display = "flex";
        let r = covNode.getBoundingClientRect();
        // Clip the cover to the composer's VISIBLE band. Some composers grow the
        // inner editor node past a scrolling ancestor that clips it (Kimi's Vue
        // RECREATES .chat-input-editor on every inject/clear, dropping the
        // .zs-typing height cap, so the editor balloons to ~1500px while its
        // .chat-input-editor-container caps the visible box via overflow:auto).
        // Measuring the raw editor then centres the cover on the giant editor's
        // midpoint - far below the visible input - so it "vanishes" off the box.
        // Intersect with the nearest clipping ancestor to track what's on screen.
        // The SAME clipping applies horizontally, and for the same reason: a
        // composer whose editor is a flex item grows to its content width when a
        // long unbroken line is injected, while an ancestor with overflow-x:hidden
        // keeps the PAGE looking right. Seen on ChatGPT at Start, where the editor
        // is filled with the (large) system prompt: the inner
        // .prosemirror-parent widened past its `-my-2.5 flex overflow-x-hidden`
        // wrapper, so the cover - position:fixed and sized to the raw rect - stuck
        // out to the RIGHT of the composer card. Clip on each axis independently:
        // the ancestor that clips X is not always the one that clips Y.
        let clipY = false, clipX = false;
        for (let a = covNode.parentElement, i = 0; a && a !== document.body && i < 8 && !(clipX && clipY); a = a.parentElement, i++) {
          const st = getComputedStyle(a);
          const clips = (v) => v === "auto" || v === "scroll" || v === "hidden";
          const ar = a.getBoundingClientRect();
          if (!clipY && clips(st.overflowY)) {
            clipY = true;
            const top = Math.max(r.top, ar.top);
            const bottom = Math.min(r.bottom, ar.bottom);
            if (bottom > top) r = new DOMRect(r.left, top, r.width, bottom - top);
          }
          if (!clipX && clips(st.overflowX)) {
            clipX = true;
            const left = Math.max(r.left, ar.left);
            const right = Math.min(r.right, ar.right);
            if (right > left) r = new DOMRect(left, r.top, right - left, r.height);
          }
        }
        // Never paint outside the composer card. The cover is position:fixed and
        // re-placed every rAF from a freshly measured rect, which is correct while
        // the page is still - but a site that ANIMATES its composer updates layout
        // AFTER our callback, so for the whole animation the cover trails one frame
        // behind. Seen on ChatGPT at Start: injecting the system prompt grows the
        // composer 58px -> 156px, the page gains a scrollbar, the content column
        // narrows and the composer slides 29px left - while the cover kept the
        // previous coordinates and hung 28px past the card's right edge. It only
        // showed on the FIRST send, because afterwards the composer is already
        // docked at the bottom and stops moving. Clamping to the composer frame
        // makes a stale rect impossible to see: worst case the cover is briefly a
        // few px small, which reads as nothing.
        const frame = frameNow();
        if (frame) {
          const fr = frame.getBoundingClientRect();
          // Only clamp to a frame that really wraps the cover target, so a provider
          // whose frame is narrower than its editor can never shrink the cover.
          const cx = r.left + r.width / 2;
          if (fr.width > 0 && fr.left <= cx && fr.right >= cx) {
            const left = Math.max(r.left, fr.left);
            const right = Math.min(r.right, fr.right);
            if (right - left > 40) r = new DOMRect(left, r.top, right - left, r.height);
          }
        }
        // Optionally overshoot the editor box by PAD px on every side. Some
        // composers (Gemini's Quill) keep typed text near rounded corners, so a
        // cover sized EXACTLY to the editor leaves slivers of text peeking; those
        // providers set coverPad to bleed past the edges. A native <textarea>
        // (DeepSeek) needs none - overshooting there just makes the cover overflow
        // the composer, so it defaults to 0.
        const PAD = P.coverPad || 0;
        // Optional vertical nudge: some composers (Gemini's Quill) report an
        // editor rect that sits a few px below the visual input box centre, so
        // the centred "Agent is working…" text looks low. A provider can shift it.
        const OFFY = P.coverOffsetY || 0;
        // Height is at least MIN_H so the label is readable even over a
        // single-line composer. CENTER the cover on the editor's vertical middle
        // rather than anchoring its TOP to the editor top: a short (e.g. 20px)
        // textarea bumped to 36px would otherwise grow only DOWNWARD, leaving the
        // "Agent is working…" label sitting high in the composer's input band
        // (seen on Cloudflare's 1-line textarea). For a composer already taller
        // than MIN_H the maths reduces to the old `r.top - PAD`, so DeepSeek/Gemini
        // are unchanged.
        // Hard ceiling: even though .zs-typing caps the editor's visual height
        // (see overlay.css), belt-and-suspenders clamp the cover so a composer
        // whose growing element escapes that CSS cap on some provider can never
        // turn the "Agent is working…" cover into a full-page white slab.
        const MAXH = P.coverMaxH || 200;
        const h = Math.min(Math.max(r.height + PAD * 2, 36), MAXH);
        const centerY = r.top + r.height / 2 + OFFY;
        cover.style.left = (r.left - PAD) + "px";
        cover.style.top = (centerY - h / 2) + "px";
        cover.style.width = (r.width + PAD * 2) + "px";
        cover.style.height = h + "px";
        // TRANSPARENT surface (user request 2026-11-18: "background item di bikin
        // transparant aja"). The typed text is already invisible via .zs-typing,
        // so the cover does not need a painted slab - it just has to sit on top
        // and eat the clicks. Kept deliberately not opaque: matching the composer
        // colour read as a solid block dropped over the input.
        cover.style.background = "transparent";
        // When the cover blankets a whole composer card (coverTarget), match its
        // corner radius so the cover's square corners don't poke past the card's
        // rounded ones. Editor-sized covers keep the CSS default.
        if (P.coverTarget) cover.style.borderRadius = getComputedStyle(covNode).borderRadius;
        coverRaf = requestAnimationFrame(place);
      };
      place();
    }

    // Messages share one column at the top of the page, so a second one stands
    // below the first instead of covering it.
    let stackEl = null;
    function stack() {
      if (!stackEl || !stackEl.isConnected) {
        stackEl = document.createElement("div");
        stackEl.className = "zs-stack";
        root.appendChild(stackEl);
      }
      return stackEl;
    }

    // One message with a title. `actions` = [{ label, main, run }] makes buttons;
    // without them it gets a Close button. kind "warn" is a problem (amber icon),
    // "limit" is news about the session.
    function message(kind, title, msg, actions, onClose) {
      const b = document.createElement("div");
      b.className = `zs-banner ${kind}`;
      b.setAttribute("role", "alert");
      const hasClose = !actions || typeof onClose === "function";
      b.innerHTML = `<span class="zs-banner-ic" aria-hidden="true">${/\bwarn\b/.test(kind) ? ICONS.error : INFO_ICON}</span>` +
        `<div class="zs-banner-b"><div class="zs-banner-t"></div><div class="zs-banner-m"></div>${actions ? `<div class="zs-banner-acts"></div>` : ""}</div>` +
        `${hasClose ? `<button type="button" class="zs-icon-btn zs-banner-x" aria-label="Close" title="Close">${CLOSE_ICON}</button>` : ""}`;
      b.querySelector(".zs-banner-t").textContent = title;
      b.querySelector(".zs-banner-m").textContent = msg;
      if (actions) {
        const acts = b.querySelector(".zs-banner-acts");
        for (const a of actions) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `zs-btn${a.main ? " zs-btn-main" : ""}`;
          btn.textContent = a.label;
          btn.addEventListener("click", a.run);
          a.btn = btn;
          acts.appendChild(btn);
        }
      }
      if (hasClose) {
        const xBtn = b.querySelector(".zs-banner-x");
        if (xBtn) xBtn.addEventListener("click", () => { b.remove(); if (onClose) onClose(); });
      }
      stack().appendChild(b);
      return b;
    }

    function toast(msg) {
      const t = document.createElement("div");
      t.className = "zs-toast";
      t.setAttribute("role", "status");
      t.textContent = msg;
      stack().appendChild(t);
      setTimeout(() => t.classList.add("show"), 10);
      // Long enough to read: some of these are two sentences.
      const ms = Math.min(9000, 2600 + String(msg).length * 45);
      setTimeout(() => { t.classList.remove("show"); setTimeout(() => t.remove(), 300); }, ms);
    }

    // Live "what it is doing right now" line under the cover label, fed by the
    // 200ms meter: the streaming token estimate while the model writes the call,
    // then the command + measured time while the bridge runs it. Without it the
    // cover was a static "Agent is working…" for whole minutes.
    function setCoverDetail(text) {
      if (!cover || cover.dataset.on !== "1") return;
      let sub = cover.querySelector(".zs-cover-sub");
      if (!sub) {
        sub = document.createElement("span");
        sub.className = "zs-cover-sub";
        cover.appendChild(sub);
      }
      const next = text || "";
      if (sub.textContent !== next) sub.textContent = next;
    }

    // Banner with action buttons. Returns a promise for the label of the button
    // pressed, or `timeoutAction` when the countdown runs out (null = no timer).
    function actionBanner(kind, title, msg, actions, timeoutMs, timeoutAction) {
      return new Promise((resolve) => {
        let b = null, timer = null, tick = null, done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          if (tick) clearInterval(tick);
          b.remove();
          resolve(value);
        };
        const list = (actions || []).map((label, i) => ({ label, main: i === 0, run: () => finish(label) }));
        b = message(kind, title, msg, list, () => finish(timeoutAction));
        if (timeoutMs > 0) {
          const end = Date.now() + timeoutMs;
          // The seconds stand on the button that will press itself.
          const auto = list.find(({ label }) => label === timeoutAction);
          const paint = () => {
            if (auto) auto.btn.textContent = `${auto.label} (${Math.max(0, Math.ceil((end - Date.now()) / 1000))}s)`;
          };
          paint();
          tick = setInterval(paint, 500);
          timer = setTimeout(() => finish(timeoutAction), timeoutMs);
        }
      });
    }

    const openBanners = new Map(); // title + text → element
    function banner(kind, title, msg) {
      // The same message again replaces the first one instead of piling up.
      const key = `${title}\n${msg}`;
      const old = openBanners.get(key);
      if (old) old.remove();
      openBanners.set(key, message(kind, title, msg, null, () => openBanners.delete(key)));
    }

    // Left-hand snapgentV3 popup showing the latest screen_capture. Fed from the
    // in-memory base64 (a data: URL always renders), so it works identically on
    // every provider and never touches the site's DOM. Only the most recent
    // capture is kept - a new one replaces the old.
    function showImages(images, toolName) {
      root.querySelectorAll(".zs-shot").forEach((e) => e.remove());
      const wrap = document.createElement("div");
      wrap.className = "zs-shot";
      const hdr = document.createElement("div");
      hdr.className = "zs-shot-hdr";
      const ttl = document.createElement("span");
      ttl.className = "zs-shot-ttl";
      ttl.textContent = `${toolName} · ${images.length} image${images.length > 1 ? "s" : ""}`;
      const close = document.createElement("button");
      close.type = "button";
      close.className = "zs-icon-btn";
      close.innerHTML = CLOSE_ICON;
      close.setAttribute("aria-label", "Close");
      close.title = "Close";
      close.addEventListener("click", () => wrap.remove());
      const grow = document.createElement("button");
      grow.type = "button";
      grow.className = "zs-icon-btn";
      grow.innerHTML = GROW_ICON;
      grow.title = "Larger or smaller";
      grow.setAttribute("aria-label", "Larger");
      grow.setAttribute("aria-pressed", "false");
      grow.addEventListener("click", () =>
        grow.setAttribute("aria-pressed", String(wrap.classList.toggle("zs-shot-big"))));
      hdr.appendChild(ttl);
      hdr.appendChild(grow);
      hdr.appendChild(close);
      wrap.appendChild(hdr);
      const body = document.createElement("div");
      body.className = "zs-shot-body";
      for (const img of images) {
        const el = document.createElement("img");
        el.className = "zs-shot-img";
        el.alt = `Screenshot from ${toolName}`;
        el.src = `data:${img.mimeType || "image/jpeg"};base64,${img.data}`;
        body.appendChild(el);
      }
      wrap.appendChild(body);
      root.appendChild(wrap);
    }

    const subagentChips = new Map();
    let subagentTray = null;
    const STAGE_LABELS = {
      creating_tab: "Opening a tab…",
      loading_tab: "Loading the page…",
      handshaking_content_script: "Connecting…",
      running_task: "Working on the task…",
      gateway_request: "Waiting for the API…",
      failover: "Moving to the next AI…",
      done: "Done",
      cancelled: "Cancelled",
      failed: "Failed",
    };

    function ensureSubagentTray() {
      if (subagentTray && subagentTray.isConnected) return subagentTray;
      subagentTray = document.createElement("div");
      subagentTray.className = "zs-sa-tray";
      root.appendChild(subagentTray);
      return subagentTray;
    }

    function removeSubagentChip(id) {
      const entry = subagentChips.get(id);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      entry.el.classList.add("fade");
      subagentChips.delete(id);
      setTimeout(() => {
        entry.el.remove();
        if (subagentTray && subagentTray.childElementCount === 0) {
          subagentTray.remove();
          subagentTray = null;
        }
      }, 220);
    }

    function updateSubagentProgress(ev) {
      if (!ev || !ev.subagentId) return;
      const id = String(ev.subagentId);
      const tray = ensureSubagentTray();
      let entry = subagentChips.get(id);
      if (!entry) {
        const el = document.createElement("div");
        el.className = "zs-sa-chip running";
        el.innerHTML = `<span class="zs-sa-dot"></span><span class="zs-spin" aria-hidden="true"></span>
          <div class="zs-sa-body">
            <div class="zs-sa-top"><span class="zs-sa-prov"></span><span class="zs-sa-meta"></span></div>
            <div class="zs-sa-stage"></div>
          </div>
          <div class="zs-sa-acts"></div>`;
        tray.appendChild(el);
        entry = { el, timer: null };
        subagentChips.set(id, entry);
      }
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const status = ev.status || "running";
      entry.el.className = `zs-sa-chip ${status}`;
      const provLabel = ev.model ? `${ev.provider || "subagent"}/${ev.model}` : (ev.provider || "subagent");
      const viaLabel = ev.via === "gateway" ? "API" : "Tab";
      const sec = typeof ev.elapsedMs === "number" && ev.elapsedMs >= 0 ? `${Math.max(0, Math.round(ev.elapsedMs / 1000))}s` : "";
      entry.el.querySelector(".zs-sa-prov").textContent = provLabel;
      entry.el.querySelector(".zs-sa-meta").textContent = sec ? `${viaLabel} · ${sec}` : viaLabel;
      const baseStage = STAGE_LABELS[ev.stage] || ev.stage || status;
      const extra = ev.error || ev.detail || "";
      const stageEl = entry.el.querySelector(".zs-sa-stage");
      stageEl.textContent = extra ? `${baseStage.replace(/…$/, "")}: ${extra}` : baseStage;
      stageEl.title = stageEl.textContent; // the whole reason when it is cut short

      // Progress arrives several times a second. Rebuilding the buttons each time
      // took them away between press and release, and the click was lost.
      const acts = entry.el.querySelector(".zs-sa-acts");
      const canStop = status === "running" && ev.via !== "gateway";
      const sig = canStop ? `stop|${typeof ev.childTabId === "number"}` : "none";
      if (acts.dataset.sig !== sig) acts.textContent = "";
      if (canStop && acts.dataset.sig !== sig) {
        if (typeof ev.childTabId === "number") {
          const focusBtn = document.createElement("button");
          focusBtn.type = "button";
          focusBtn.className = "zs-btn";
          focusBtn.textContent = "Open tab";
          focusBtn.title = "Go to the tab of this subagent";
          focusBtn.addEventListener("click", () => bg({ type: "focus_subagent_tab", subagentId: id }));
          acts.appendChild(focusBtn);
        }
        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "zs-icon-btn";
        stopBtn.innerHTML = CLOSE_ICON;
        stopBtn.title = "Cancel this subagent";
        stopBtn.setAttribute("aria-label", "Cancel this subagent");
        stopBtn.addEventListener("click", () => bg({ type: "cancel_subagent", subagentId: id }));
        acts.appendChild(stopBtn);
      }
      acts.dataset.sig = sig;

      if (status !== "running") {
        const delay = status === "error" ? 6000 : 3500;
        entry.timer = setTimeout(() => removeSubagentChip(id), delay);
      }
    }

    build();
    // ── Message queue: type while the agent works; sent one by one after a clean finish ──
    const queueApi = (() => {
      // ── Message queue panel ──────────────────────────────────────────────────
      // Type while the agent works (or before Start). Items go out one by one
      // after a clean finish; Send now pushes one into the agent's next step.
      // State lives in ZSQueue (core/queue.js); this block only renders it and
      // the panel is placed above the bar every frame by placeQueue().
      const q = ZSQueue.create({ max: 10 });
      const keyNow = () => { try { return P.conversationKey ? P.conversationKey() : ""; } catch { return ""; } };
      const svg = (d) => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
      const ICON = {
        chev: svg('<polyline points="6 9 12 15 18 9"/>'),
        up: svg('<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>'),
        edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
        send: svg('<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>'),
        del: svg('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
        saved: svg('<path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z"/>'),
      };
      const el = (tag, cls, attrs = {}) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
        return n;
      };
      const iconBtn = (cls, label, icon) => {
        const b = el("button", "zs-q-icon " + cls, { type: "button", "aria-label": label, title: label });
        b.innerHTML = icon;
        return b;
      };
      const stopKey = (e) => e.stopPropagation();
      // appendChild only (no Element.append): the node test sandboxes stub the DOM.
      const put = (parent, ...kids) => { for (const k of kids) parent.appendChild(k); };

      let collapsed = false, editingId = null, editDraft = "", hintTimer = null, flash = "";
      // Chrome fires blur when a focused node is removed: a rebuild must not
      // count as the user leaving an edit (it would save it and re-enter).
      let rendering = false;
      let toggleBtn, countEl, qStateEl, clearBtn, resumeBtn, listEl, inputEl, addBtn, sendBtn, hintEl;
      let savedBtn, savedMenu, saved = [], removed = null;

      function buildPanel() {
        queuePanel = el("div", "", { role: "region", "aria-label": "Message queue" });
        queuePanel.id = "zs-queue";
        queuePanel.hidden = true; // placeQueue() shows it once the bar has a place
        const head = el("div", "zs-q-head");
        toggleBtn = el("button", "zs-q-toggle", { type: "button" });
        toggleBtn.innerHTML = `<span class="zs-q-chev">${ICON.chev}</span><span class="zs-q-title">Queue</span>`;
        countEl = el("span", "zs-q-count");
        toggleBtn.appendChild(countEl);
        toggleBtn.addEventListener("click", () => setCollapsed(!collapsed, true));
        qStateEl = el("span", "zs-q-state");
        resumeBtn = el("button", "zs-q-btn zs-q-resume", { type: "button" });
        resumeBtn.textContent = "Resume";
        resumeBtn.addEventListener("click", () => resume());
        clearBtn = el("button", "zs-q-btn zs-q-clear", { type: "button", title: "Remove every queued message" });
        clearBtn.textContent = "Clear";
        clearBtn.addEventListener("click", () => { editingId = null; q.clear(); });
        put(head, toggleBtn, qStateEl, resumeBtn, clearBtn);

        listEl = el("div", "zs-q-list", { role: "list" });

        const row = el("div", "zs-q-row");
        inputEl = el("textarea", "", { rows: "1", "aria-label": "Message for the agent" });
        inputEl.id = "zs-q-input";
        let slashMenu = null, slashIdx = 0, slashItems = [];
        function hideSlash() {
          if (slashMenu) slashMenu.hidden = true;
          slashItems = [];
          slashIdx = 0;
        }
        function renderSlash() {
          if (!slashMenu || typeof ZSSdd === "undefined") return;
          const v = inputEl.value;
          const matches = v.startsWith("/") && !v.includes("\n") ? ZSSdd.suggestCommands(v) : [];
          if (!matches.length) { hideSlash(); return; }
          slashItems = matches;
          slashIdx = Math.min(slashIdx, matches.length - 1);
          slashMenu.innerHTML = "";
          matches.forEach((m, i) => {
            const btn = el("button", "zs-slash-opt" + (i === slashIdx ? " zs-slash-sel" : ""), { type: "button", role: "option" });
            const c = el("span", "zs-slash-cmd"); c.textContent = m.label;
            const d = el("span", "zs-slash-desc"); d.textContent = m.desc;
            put(btn, c, d);
            btn.addEventListener("mousedown", (ev) => {
              ev.preventDefault();
              inputEl.value = m.cmd;
              autoGrow(); markText(); hideSlash();
              inputEl.focus({ preventScroll: true });
            });
            slashMenu.appendChild(btn);
          });
          const pr = queuePanel.getBoundingClientRect();
          slashMenu.style.left = `${Math.max(8, pr.left)}px`;
          slashMenu.style.bottom = `${Math.max(8, window.innerHeight - pr.top + 6)}px`;
          slashMenu.hidden = false;
        }
        inputEl.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.isComposing) return;
          if (slashMenu && !slashMenu.hidden && slashItems.length) {
            if (e.key === "Escape") { e.preventDefault(); hideSlash(); return; }
            if (e.key === "ArrowDown") { e.preventDefault(); slashIdx = (slashIdx + 1) % slashItems.length; renderSlash(); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); slashIdx = (slashIdx - 1 + slashItems.length) % slashItems.length; renderSlash(); return; }
            if (e.key === "Tab") { e.preventDefault(); inputEl.value = slashItems[slashIdx].cmd; autoGrow(); markText(); hideSlash(); return; }
            if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
              const curVal = inputEl.value.trim();
              const isPartial = !/^\/(?:sdd(?:\s+(?:approve|revise|council|verify|status|abort)|\s+\S+)|target\s+\S+)/i.test(curVal);
              if (isPartial) {
                e.preventDefault();
                inputEl.value = slashItems[slashIdx].cmd;
                autoGrow(); markText(); hideSlash();
                return;
              }
            }
          }
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(true); return; }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(false); }
        });
        inputEl.addEventListener("keyup", stopKey);
        inputEl.addEventListener("keypress", stopKey);
        inputEl.addEventListener("paste", stopKey);
        inputEl.addEventListener("input", () => { autoGrow(); markText(); renderSlash(); });
        inputEl.addEventListener("blur", () => setTimeout(hideSlash, 120));
        savedBtn = iconBtn("zs-q-saved", "Saved messages", ICON.saved);
        savedBtn.setAttribute("aria-haspopup", "dialog");
        savedBtn.setAttribute("aria-expanded", "false");
        addBtn = el("button", "zs-q-btn zs-q-add", { type: "button" });
        addBtn.textContent = "Queue";
        addBtn.addEventListener("click", () => submit(false));
        sendBtn = el("button", "zs-q-send", { type: "button" });
        sendBtn.innerHTML = `${ICON.send}<span>Send now</span>`;
        sendBtn.addEventListener("click", () => submit(true));
        put(row, inputEl, savedBtn, addBtn, sendBtn);

        hintEl = el("div", "zs-q-hint", { "aria-live": "polite" });
        put(queuePanel, head, listEl, row, hintEl);
        root.appendChild(queuePanel);
        slashMenu = el("div", "", { role: "listbox", "aria-label": "Slash commands" });
        slashMenu.id = "zs-slash-menu";
        slashMenu.hidden = true;
        root.appendChild(slashMenu);
        savedMenu = el("div", "", { role: "dialog", "aria-label": "Saved messages" });
        savedMenu.id = "zs-saved-menu";
        savedMenu.hidden = true;
        root.appendChild(savedMenu);
        addMenu({ el: savedMenu, btn: savedBtn, render: openSaved, place: () => {
          if (queuePanel.hidden) { setMenu(savedMenu, false); return; }
          const b = savedBtn.getBoundingClientRect(), p = queuePanel.getBoundingClientRect();
          placeMenu(savedMenu, { left: b.left, right: b.right, top: p.top, bottom: p.bottom }, true);
        } });
        try {
          chrome.storage.local.get(QUEUE_COLLAPSED_KEY, (r) => setCollapsed(!!(r && r[QUEUE_COLLAPSED_KEY]), false));
        } catch { }
        renderList();
        renderState();
      }

      // ── Saved messages: texts the user sends often, one click from the field ──
      const SAVED_KEY = "zsSavedMessages";
      const savedFrom = (r) => ZSQueue.saved.clean(r && r[SAVED_KEY]);

      function openSaved() {
        removed = null;
        renderSaved("");
        try { chrome.storage.local.get(SAVED_KEY, (r) => { saved = savedFrom(r); renderSaved(""); }); } catch { }
      }

      // Read, change, write: another tab may have changed the list since. `change`
      // gives the new list, or null when there is no room.
      const changeSaved = (change, note) => {
        const say = (words) => renderSaved(words);
        try {
          chrome.storage.local.get(SAVED_KEY, (r) => {
            const next = change(savedFrom(r));
            if (!next) { say(`Full (${ZSQueue.saved.max}). Remove one first.`); return; }
            chrome.storage.local.set({ [SAVED_KEY]: next }, () => {
              if (chrome.runtime.lastError) { say("Could not save this."); return; }
              saved = next;
              say(note);
            });
          });
        } catch { say("Reload the page first: Sub-In was updated."); }
      };

      function renderSaved(note) {
        if (savedMenu.hidden) return;
        const inside = savedMenu.contains(document.activeElement);
        savedMenu.textContent = "";
        const head = el("div", "zs-steps-head");
        const title = el("div", "zs-steps-tl");
        const name = el("span", "zs-menu-logo");
        name.textContent = "Saved messages";
        const sub = el("span", "zs-steps-sum", { "aria-live": "polite" });
        sub.textContent = note || (saved.length ? "Choose one to put it in the field" : "");
        put(title, name, sub);
        head.appendChild(title);
        const quiet = (text, run) => {
          const b = el("button", "zs-btn zs-btn-quiet", { type: "button" });
          b.textContent = text;
          b.addEventListener("click", run);
          head.appendChild(b);
        };
        if (removed) {
          const { text, at } = removed;
          quiet("Undo", () => { removed = null; changeSaved((list) => ZSQueue.saved.add(list, text, at), "Back in the list"); });
        }
        const typed = inputEl.value.trim();
        if (typed && !saved.includes(typed)) {
          quiet("Save what I typed", () => { removed = null; changeSaved((list) => ZSQueue.saved.add(list, typed), "Saved"); });
        }
        const list = el("div", "zs-steps-list");
        for (const text of saved) {
          const row = el("div", "zs-saved-row");
          const use = el("button", "zs-saved-use", { type: "button", title: text });
          const words = el("span", "");
          words.textContent = text;
          use.appendChild(words);
          use.addEventListener("click", () => {
            inputEl.value = ZSQueue.saved.into(inputEl.value, text, saved);
            autoGrow();
            markText();
            setMenu(savedMenu, false);
            inputEl.focus({ preventScroll: true });
            inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
          });
          const del = el("button", "zs-icon-btn", { type: "button", "aria-label": "Remove from the saved messages", title: "Remove" });
          del.innerHTML = ICON.del;
          del.addEventListener("click", () => {
            removed = { text, at: saved.indexOf(text) };
            changeSaved((now) => ZSQueue.saved.remove(now, text), "Removed");
          });
          put(row, use, del);
          list.appendChild(row);
        }
        if (!saved.length) {
          const none = el("p", "zs-steps-none");
          none.textContent = typed ? "Nothing saved yet. Save what you typed to use it again in any chat."
            : "Nothing saved yet. Type a message in the field below, then open this list to save it.";
          list.appendChild(none);
        }
        put(savedMenu, head, list);
        // The pressed button is gone: keep a keyboard user inside the menu.
        const first = inside && savedMenu.querySelector("button");
        if (first) first.focus({ preventScroll: true });
      }

      function setCollapsed(on, persist) {
        collapsed = !!on;
        queuePanel.classList.toggle("zs-q-collapsed", collapsed);
        toggleBtn.setAttribute("aria-expanded", String(!collapsed));
        toggleBtn.setAttribute("aria-label", collapsed ? "Show the message queue" : "Hide the message queue");
        retitle();
        markSwitch("zs-show-queue", !collapsed);
        if (!persist) return;
        shownAt = Date.now();
        try { chrome.storage.local.set({ [QUEUE_COLLAPSED_KEY]: collapsed }); } catch { }
      }
      function retitle() {
        if (toggleBtn) toggleBtn.title = (collapsed ? "Show the queue" : "Hide the queue") + (queueKey ? ` (${queueKey})` : "");
      }

      // The shortcut: opens the queue with the cursor in its field, or closes it
      // and gives the cursor back to where it was.
      let cameFrom = null;
      function toggleQueue() {
        const open = hudHidden || collapsed;
        showBar(true);
        setCollapsed(!open, true);
        if (open) {
          cameFrom = document.activeElement;
          // The panel comes back a frame or two after the bar.
          const focus = (tries) => requestAnimationFrame(() => {
            if (!queuePanel.hidden) inputEl.focus({ preventScroll: true });
            else if (tries) focus(tries - 1);
          });
          focus(12);
        } else if (queuePanel.contains(document.activeElement) && cameFrom && cameFrom.isConnected) {
          cameFrom.focus({ preventScroll: true });
        }
      }

      // Colour points at the send button only when there is something to send.
      function markText() {
        queuePanel.classList.toggle("zs-q-has-text", !!inputEl.value.trim());
      }

      function autoGrow() {
        inputEl.style.height = "auto";
        inputEl.style.height = Math.min(inputEl.scrollHeight, 112) + "px";
      }

      function hint(text) {
        flash = text;
        clearTimeout(hintTimer);
        hintTimer = setTimeout(() => { flash = ""; renderState(); }, 3500);
        renderState();
      }

      function submit(now) {
        hideSlash();
        if (!inputEl.value.trim()) return;
        if (handleSlashCommand(inputEl.value)) { inputEl.value = ""; autoGrow(); markText(); return; }
        if (now && !A.started) { hint("Press Start first. Enter queues it for after Start."); return; }
        const it = q.add(inputEl.value, keyNow());
        if (!it) { hint(`The queue is full (${q.max}).`); return; }
        inputEl.value = "";
        autoGrow();
        markText();
        // Idle session: nothing will end a loop to flush it, so go now (the
        // flush still honours a pause after Stop or an error).
        if (now) sendNow(it.id);
        else if (A.started && !A.running && !A.starting) queueMaybeFlush().catch(() => { });
      }

      function saveEdit(id, text) {
        editingId = null;
        if (!q.edit(id, text)) renderList();
      }

      // Rebuilt on every queue change. An item being edited keeps its draft.
      function renderList() {
        if (!listEl || rendering) return;
        rendering = true;
        try {
          listEl.textContent = "";
          q.list().forEach((it, i) => {
            const row = el("div", "zs-q-item" + (it.urgent ? " zs-q-is-urgent" : ""), { role: "listitem" });
            const num = el("span", "zs-q-num");
            num.textContent = String(i + 1);
            row.appendChild(num);
            if (editingId === it.id) {
              const box = el("textarea", "zs-q-editbox", { rows: "2", "aria-label": "Edit queued message" });
              box.value = editDraft;
              box.addEventListener("input", () => { editDraft = box.value; });
              box.addEventListener("keydown", (e) => {
                e.stopPropagation();
                if (e.isComposing) return;
                if (e.key === "Escape") { e.preventDefault(); editingId = null; renderList(); }
                else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveEdit(it.id, box.value); }
              });
              box.addEventListener("keyup", stopKey);
              box.addEventListener("keypress", stopKey);
              box.addEventListener("blur", () => { if (!rendering && editingId === it.id) saveEdit(it.id, box.value); });
              row.appendChild(box);
              setTimeout(() => { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }, 0);
            } else {
              const text = el("span", "zs-q-text", { title: "Click to edit" });
              text.textContent = it.text;
              text.addEventListener("click", () => startEdit(it));
              row.appendChild(text);
              if (it.urgent) {
                const tag = el("span", "zs-q-urgent");
                tag.textContent = "sending with the next step…";
                row.appendChild(tag);
              }
            }
            const up = iconBtn("zs-q-up", "Move up", ICON.up);
            up.disabled = i === 0;
            up.addEventListener("click", () => q.moveUp(it.id));
            const ed = iconBtn("zs-q-edit", "Edit", ICON.edit);
            ed.addEventListener("click", () => startEdit(it));
            const now = iconBtn("zs-q-now", "Send now", ICON.send);
            now.disabled = !A.started || it.urgent;
            now.addEventListener("click", () => sendNow(it.id));
            const del = iconBtn("zs-q-del", "Remove", ICON.del);
            del.addEventListener("click", () => { if (editingId === it.id) editingId = null; q.remove(it.id); });
            put(row, up, ed, now, del);
            listEl.appendChild(row);
          });
        } finally { rendering = false; }
        renderState();
      }

      function startEdit(it) {
        editingId = it.id;
        editDraft = it.text;
        renderList();
      }

      // Cheap state refresh (counts, pause, Start gate). Runs on every change
      // and on a slow tick, never rebuilding the list (that would eat a focus).
      function renderState() {
        if (!queuePanel) return;
        const items = q.list();
        const urgent = items.filter((it) => it.urgent).length;
        const paused = q.isPaused();
        queuePanel.classList.toggle("zs-q-empty", !items.length);
        const narrow = queuePanel.classList.contains("zs-q-narrow");
        const prompt = narrow ? (A.started ? "Message the agent" : "Queue a message")
          : A.started ? "Message the agent. Enter queues, Ctrl+Enter sends now" : "Queue a message for when the agent starts";
        if (inputEl.placeholder !== prompt) inputEl.placeholder = prompt;
        countEl.textContent = items.length ? String(items.length) : "";
        countEl.hidden = !items.length;
        qStateEl.textContent = paused && items.length ? "Paused"
          : urgent ? `${urgent} sending with the next step…`
            : "";
        resumeBtn.hidden = !(paused && items.length);
        clearBtn.hidden = !items.length;
        sendBtn.disabled = !A.started;
        sendBtn.title = A.started ? "Send to the agent now (Ctrl+Enter)" : "Press Start first";
        for (const b of listEl.querySelectorAll(".zs-q-now")) {
          const urgentRow = b.closest(".zs-q-is-urgent");
          b.disabled = !A.started || !!urgentRow;
          b.title = A.started ? "Send now" : "Press Start first";
        }
        hintEl.textContent = flash
          || (paused && items.length ? "Paused after a Stop or an error. Resume sends the rest." : "");
      }

      // Send now: the agent loop injects the item into its next message
      // (withUserNotes). When the agent is idle it goes out at once.
      function sendNow(id) {
        if (!q.sendNow(id)) return;
        diag("queue.sendNow", { running: !!A.running });
        if (A.started && !A.running && !A.starting) queueMaybeFlush().catch(() => { });
      }
      function resume() { A.queueClean = true; q.resume(); queueMaybeFlush(); }

      q.onChange(renderList);
      buildPanel();
      let lastStarted = A.started;
      setInterval(() => {
        if (A.started !== lastStarted) { lastStarted = A.started; renderList(); }
        else renderState();
      }, 600);
      return {
        add: (text) => q.add(text, keyNow()),
        shift: ({ urgentOnly = false } = {}) => q.shift(keyNow(), { urgentOnly }),
        takeUrgent: () => q.takeUrgent(keyNow()),
        hasUrgent: () => q.hasUrgent(keyNow()),
        sendNow,
        pause: () => q.pause(),
        resume,
        size: () => q.size(),
        isPaused: () => q.isPaused(),
        state: q,
        isCollapsed: () => collapsed,
        setCollapsed,
        retitle,
        toggle: () => { if (queuePanel && !A.subagent) toggleQueue(); },
      };
    })();

    // What is shown is the same in every open tab: a key, the settings or the popup
    // in one of them change it in all. Right after a change made here the news is
    // the echo of it, or of the one before.
    function followShown(changes) {
      if (Date.now() - shownAt < 400) return;
      const bar = changes[HUD_HIDDEN_KEY], folded = changes[QUEUE_COLLAPSED_KEY];
      if (bar && !!bar.newValue !== hudHidden) { hudHidden = !!bar.newValue; applyHud(); }
      if (folded && !!folded.newValue !== queueApi.isCollapsed()) queueApi.setCollapsed(!!folded.newValue, false);
      let look = false;
      for (const d of Object.values(DISPLAY)) if (changes[d.key]) { d.on = changes[d.key].newValue === true; look = true; }
      if (!look) return;
      applyDisplay();
      markSwitch("zs-show-results", !DISPLAY.hideResults.on);
      markSwitch("zs-compact", DISPLAY.compact.on);
    }

    let sddBarEl = null;
    function ensureSddBar() {
      if (sddBarEl && sddBarEl.isConnected) return sddBarEl;
      if (!queuePanel || !queuePanel.parentNode) return null;
      sddBarEl = el("div", "", { role: "region", "aria-label": "Spec-Driven Development" });
      sddBarEl.id = "zs-sdd-bar";
      sddBarEl.hidden = true;
      queuePanel.appendChild(sddBarEl);
      return sddBarEl;
    }

    function renderSddBar() {
      const st = A.sddState;
      const barNode = ensureSddBar();
      if (!barNode) return;
      if (!st || !st.active || typeof ZSSdd === "undefined") {
        barNode.hidden = true;
        barNode.textContent = "";
        return;
      }
      barNode.hidden = false;
      barNode.textContent = "";
      const pill = el("span", "zs-sdd-pill");
      pill.textContent = ZSSdd.stageLabel(st);
      pill.title = st.specPath || st.goal || "";
      const acts = el("div", "zs-sdd-actions");
      const mkBtn = (label, cls, fn) => {
        const b = el("button", "zs-sdd-btn " + cls, { type: "button" });
        b.textContent = label;
        b.addEventListener("click", fn);
        acts.appendChild(b);
      };
      if (st.stage === ZSSdd.STAGES.GATE_1) {
        mkBtn("Revise", "zs-sdd-hide-narrow", () => {
          const inp = document.querySelector("#zs-q-input");
          if (inp) { inp.value = "/sdd revise "; inp.focus(); }
        });
        mkBtn("Council", "zs-sdd-hide-narrow", () => handleSlashCommand("/sdd council"));
        mkBtn("Approve → Plan", "zs-sdd-btn-primary", () => handleSlashCommand("/sdd approve"));
      } else if (st.stage === ZSSdd.STAGES.GATE_2) {
        mkBtn("Revise", "zs-sdd-hide-narrow", () => {
          const inp = document.querySelector("#zs-q-input");
          if (inp) { inp.value = "/sdd revise "; inp.focus(); }
        });
        mkBtn("Approve → Build", "zs-sdd-btn-primary", () => handleSlashCommand("/sdd approve"));
      } else if (st.stage === ZSSdd.STAGES.BUILD) {
        mkBtn("Verify", "zs-sdd-hide-narrow", () => handleSlashCommand("/sdd verify"));
      }
      mkBtn("Stop SDD", "", () => handleSlashCommand("/sdd abort"));
      put(barNode, pill, acts);
    }

    function dispatchSddPrompt(prompt) {
      if (!prompt) return;
      if (!A.started) {
        startSession({ initialUserTask: prompt, isSdd: true });
        return;
      }
      if (ui.queue) {
        ui.queue.add(prompt);
        if (!A.running && !A.starting) queueMaybeFlush().catch(() => { });
      }
    }

    function handleSlashCommand(rawText) {
      const text = String(rawText || "").trim();
      if (!text.startsWith("/")) return false;
      if (typeof ZSTarget !== "undefined") {
        const tCmd = ZSTarget.parseCommand(text);
        if (tCmd && tCmd.kind === "target" && tCmd.spec) {
          const nextState = resolveCurrentTargetState("", { slashTarget: tCmd.spec, forceAuto: tCmd.spec.mode === "auto" });
          applyTargetSwitchNoReload(nextState, { persistDefault: true, announce: true });
          toast(`Target → ${ZSTarget.formatPillLabel(nextState, (id) => getTargetName(id))}`);
          return true;
        }
      }
      if (typeof ZSSdd === "undefined") return false;
      const cmd = ZSSdd.parseCommand(text);
      if (!cmd) return false;
      if (cmd.action === "status") {
        const st = A.sddState;
        toast(st ? `${ZSSdd.stageLabel(st)} · ${st.specPath} (${formatResolvedTargetId()})` : "No active /sdd session.");
        return true;
      }
      if (cmd.action === "abort") {
        if (A.sddState) saveSddState(ZSSdd.transition(A.sddState, "abort"));
        toast("SDD write-lock released. Markdown files kept.");
        return true;
      }
      if (cmd.action === "start") {
        const nextTarget = resolveCurrentTargetState(cmd.goal, { slashTarget: cmd.flags.target || null, isSdd: true });
        applyTargetSwitchNoReload(nextTarget, { persistDefault: false, announce: A.started });
        const st = ZSSdd.createState({
          goal: cmd.goal,
          projectRoot: nextTarget.projectRoot,
          targets: nextTarget,
          fastPlan: cmd.flags.fastPlan,
        });
        saveSddState(st);
        const prompt = ZSSdd.buildStagePrompt(st);
        dispatchSddPrompt(prompt);
        return true;
      }
      if (cmd.action === "revise") {
        if (!A.sddState) { toast("Start with /sdd <goal> first."); return true; }
        const st = ZSSdd.transition(A.sddState, "revise", { notes: cmd.notes || cmd.args });
        saveSddState(st);
        const prompt = ZSSdd.buildStagePrompt(st, { notes: cmd.notes || cmd.args });
        dispatchSddPrompt(prompt);
        return true;
      }
      if (cmd.action === "approve") {
        if (!A.sddState) { toast("No active /sdd session to approve."); return true; }
        const st = ZSSdd.transition(A.sddState, "approve", { notes: cmd.flags.notes });
        saveSddState(st);
        toast(`Approved → ${ZSSdd.stageLabel(st)}`);
        const prompt = ZSSdd.buildStagePrompt(st, { notes: cmd.flags.notes });
        dispatchSddPrompt(prompt);
        return true;
      }
      if (cmd.action === "verify") {
        if (!A.sddState) { toast("No active /sdd session."); return true; }
        const st = ZSSdd.transition(A.sddState, "verify_start");
        saveSddState(st);
        const prompt = ZSSdd.buildStagePrompt(st);
        dispatchSddPrompt(prompt);
        return true;
      }
      if (cmd.action === "council") {
        if (!A.sddState) { toast("No active /sdd session."); return true; }
        const st = A.sddState;
        toast(`Running read-only /sdd council${cmd.provider ? ` (${cmd.provider})` : ""}…`);
        (async () => {
          const primary = effectivePrimary();
          const readTool = activeTools().find((t) => bareToolName(t.name) === "read_file");
          let specBody = "";
          if (st.specPath && primary && primary !== "none") {
            try {
              const rd = await bg({
                type: "call_tool",
                name: readTool ? readTool.name : "read_file",
                arguments: { path: st.specPath },
                server: primary,
                allowed_servers: allowedTargets(),
                timeout: 8000,
              });
              if (rd && rd.ok && rd.text) {
                specBody = String(rd.text).slice(0, 16000);
              }
            } catch { }
          }
          const prompt = specBody
            ? `Review the SDD draft spec at ${st.specPath} for goal "${st.goal}". List concrete defects, edge cases, and missing invariants. Read-only critique only.\n\n--- SPEC (${st.specPath}) ---\n${specBody}`
            : `Review the SDD draft spec at ${st.specPath} for goal "${st.goal}". List concrete defects, edge cases, and missing invariants. Read-only critique only.`;
          const r = await bg({
            type: "zs-sdd-council",
            provider: cmd.provider || "",
            prompt,
          });
          const summary = (r && r.ok && r.result) ? String(r.result) : ((r && r.error) || "Council failed.");
          const prov = (r && r.provider) || cmd.provider || "council";
          saveSddState(ZSSdd.transition(A.sddState || st, "council_done", {
            provider: prov,
            summary,
            ok: !!(r && r.ok),
          }));
          if (r && r.ok) {
            toast("Council review attached to Gate 1.");
            const preview = summary.length > 600 ? summary.slice(0, 600) + "..." : summary;
            const choice = await actionBanner(
              "info",
              `Council critique (${prov})`,
              preview,
              ["Feed to Revise", "Dismiss"],
              0,
              "Dismiss"
            );
            if (choice === "Feed to Revise") {
              const inp = document.querySelector("#zs-q-input");
              const critiqueOneLine = summary.replace(/\s+/g, " ").trim().slice(0, 1200);
              if (inp) {
                inp.value = `/sdd revise ${critiqueOneLine}`;
                inp.dispatchEvent(new Event("input", { bubbles: true }));
                inp.focus();
              } else {
                handleSlashCommand(`/sdd revise ${critiqueOneLine}`);
              }
            }
          } else {
            banner("warn", `Council error (${prov})`, summary.slice(0, 300));
          }
        })().catch(() => { });
        return true;
      }
      return false;
    }

    return { queue: queueApi, renderSddBar, handleSlashCommand, toggleBar: () => toggleBar(), followShown, actionBanner, setStatus, setTarget, getTargetName, staleExtensionAlert, setStarted, setStarting, showStop, markStopping, inputCover, setCoverDetail, toast, banner, showImages, nudgeStart, updateStartGate, refreshSetup, getCustomPrompt, updateSubagentProgress, openMenu: (toSupport) => openMenuFn && openMenuFn(toSupport) };
  })();

  // ── Live token + timer, shown ONLY on a tool call's chip detail. The
  //    elapsed-time ANCHOR is stored on the chip's DOM node (dataset) so the
  //    timer survives re-renders / conversation switches. ────────────────────
  const TOKEN_CHARS = 4;

  // 0-999 as-is; 1000+ compacted to 1k/1.1k/99k/1M... (one decimal below 10 of
  // the unit, none at/above it, trailing ".0" dropped) so a live token count
  // doesn't grow into a wide, jumpy number as the reply streams in.
  function formatCount(n) {
    if (n < 1000) return String(n);
    const units = [[1e9, "B"], [1e6, "M"], [1e3, "k"]];
    for (const [div, suf] of units) {
      if (n >= div) {
        const v = n / div;
        const rounded = v < 10 ? Math.round(v * 10) / 10 : Math.round(v);
        return rounded + suf;
      }
    }
    return String(n);
  }

  function setChipDetail(item, text) {
    const chip = ownChip(item);
    const dt = chip && chip.querySelector(".zs-chip-dt");
    if (!dt) return;
    paintDetail(dt, text);
    // Tell the elapsed-time ticker this line is FRESH (it carries the richer
    // argv + in/out token stats). Without the stamp the ticker would overwrite
    // it within 200ms with its poorer "arg · 3.4s" form, and the two writers
    // would alternate.
    if (chip) chip.dataset.zmeter = String(Date.now());
  }

  // Update ONLY the chip's label text (no innerHTML rebuild), so live-correcting
  // the name mid-stream doesn't restart the spinner or wipe the token meter.
  function setChipLabel(item, text) {
    const chip = ownChip(item);
    const tx = chip && chip.querySelector(".zs-chip-tx");
    if (tx && tx.textContent !== text) tx.textContent = text;
  }

  // Elapsed seconds since a per-item anchor (persisted on the node).
  function elapsedOn(item, key, fallbackStart) {
    if (!item) return 0;
    let t0 = Number(item.dataset[key] || 0);
    if (!t0) { t0 = fallbackStart || Date.now(); item.dataset[key] = String(t0); }
    return (Date.now() - t0) / 1000;
  }

  // Timestamp of the user's last REAL click on the site (trusted event, outside
  // snapgentV3's own UI). A genuine "regenerate ↻" is always such a click;
  // DeepSeek's post-stop phantom generations and stop-button re-mount flickers
  // never are - this is what tells them apart (seen live: two false regenResume
  // fired 8s/2s after a Stop with no user action, un-stopping the halted turn).
  let _userClickAt = 0;
  document.addEventListener("click", (e) => {
    if (e.isTrusted && !(e.target && e.target.closest && e.target.closest("#zs-root"))) {
      _userClickAt = Date.now();
    }
  }, true);

  let _prevHardGen = null, _prevSoftGen = null;
  setInterval(() => look.pass(() => {
    const gen = P.isGenerating(); // growth-tolerant: used for the live token meter
    // Watchdog freshness clock. Growth-tolerant (not just the hard stop-button
    // signal): a SHORT command after a long reasoning phase shows its stop
    // square for only a frame or two - too briefly for this 200ms sampler.
    if (gen) A.lastGenAt = Date.now();
    // High-water mark of the newest turn id seen this session (virtualization-
    // safe). The auto-resume watchdog uses it to IGNORE a scrolled-back OLD turn:
    // on a virtualized list lastAssistant() is the last RENDERED turn, which when
    // scrolled up is old, and its injected-result row is off-screen/unrendered so
    // the "result below" guard can't see it. A numeric provider id (DeepSeek's
    // data-virtual-list-item-key) is monotonic per turn, so the max only grows at
    // the live bottom and a scrolled-back turn reads strictly below it.
    if (P.itemKey && P.lastAssistantId) {
      const nk = Number(P.lastAssistantId());
      if (Number.isFinite(nk) && (A.maxTurnId == null || nk > A.maxTurnId)) A.maxTurnId = nk;
    }
    // Slide the regenerate grace anchor while generation is still (intermittently)
    // active, so the chip stays "run" across gen-false blips right up to the moment
    // the watchdog re-owns the tool (see regenResume).
    if (A.resumeArmed && gen) A.resumeArmedAt = Date.now();
    const hardGen = A.started && P.isHardGenerating();

    // Regenerate-as-resume: after a manual stop (A.userStopped) the agent stays
    // dormant until fresh user intent. Typing a message or the native Continue
    // clears the latch, but clicking the site's "regenerate ↻" does not - and on
    // Qwen that control is unlabeled and indistinguishable from copy/like, so we
    // can't hook the button reliably. Detect the EFFECT instead: a brand-new
    // generation (gen false→true) while we are stopped and otherwise idle can only
    // come from a user action (there is no spontaneous generation). Treat it as
    // resume - clear the stop latch and drop the turn's stopped/no-resume markers
    // so the auto-resume watchdog can pick the regenerated reply's tool back up.
    // Providers with NO native "regenerate" control (e.g. ReidChat) can opt out
    // via hasRegenerate:false - for them a gen false→true blip while stopped is
    // only abort/caret churn, never a real regenerate, so honouring it would
    // spuriously clear the manual-stop latch and auto-resume against the user.
    // HARD edge only: the growth-tolerant `gen` blips false→true when the site
    // re-renders the HALTED turn after a stop (adding its "Stopped" marker grows
    // streamText, which counts as growth for 800ms) - that blip falsely cleared
    // the latch, repainted the stopped chip ✓ green and re-armed auto-resume. A
    // real regenerate always raises the site's stop control, so require it; on
    // DeepSeek (no stop control during reasoning) this merely delays the resume
    // to the answer phase, after which the watchdog acts anyway.
    // Tracker: a soft (growth-only) blip in the stopped-idle state - exactly the
    // false trigger the hard-edge gate above filters out. Log it so live tests
    // can SEE the old bug firing and being ignored.
    if (A.started && A.userStopped && !A.running && !A.injecting && !A.stopping &&
      gen && _prevSoftGen === false && !hardGen) {
      diag("regenBlip.ignored");
    }
    if (P.hasRegenerate !== false &&
      A.started && A.userStopped && !A.running && !A.injecting && !A.stopping &&
      hardGen && _prevHardGen === false) {
      // Gate on ACTUAL user intent: a real regenerate is always a trusted click
      // moments before the new generation, and never the Stop click itself.
      // Distinguish the two by ORDER, not a fixed delay: require the latest
      // trusted click to fall clearly AFTER the Stop (clickAfterStop). A native
      // stop click lands ~at A.stopAt, so it fails this and can't self-resume;
      // the extension's own "■ Stop" is inside #zs-root and never updates
      // _userClickAt at all, so only the later regenerate qualifies. This
      // replaces the old absolute `stopAge > 3000` grace, which also blocked a
      // user who regenerated quickly (~1.5s) after Stop - the real bug seen live.
      // DeepSeek's post-stop phantom generations carry no fresh trusted click,
      // so they still fail the gate.
      const clickAge = Date.now() - _userClickAt;
      const stopAge = Date.now() - (A.stopAt || 0);
      const clickAfterStop = _userClickAt - (A.stopAt || 0);
      if (clickAge < 2500 && clickAfterStop > 400) {
        A.userStopped = false;
        const it = P.lastAssistant();
        if (it) {
          delete it.dataset.zStopped; delete it.dataset.zResume;
          delete it.dataset.zResumeLen; delete it.dataset.zloop;
          forgetHalted(it);
          // Strip the OLD command's chip immediately. The regenerate reuses this
          // turn node, and without this the previous execute_luau chip (with its
          // spinner/settled state) lingers for ~200ms until the sweep repaints the
          // node - the visible "it keeps running the old call for a beat before
          // restarting" flash reported on Kimi. resetDecoration clears the chip and
          // every marker so the regenerated reply classifies fresh.
          resetDecoration(it);
          // Kimi (and other node-reusing sites) leave the OLD command text in the
          // reply DOM for ~2s after regenerate starts, before wiping it and
          // streaming the new reply. resetDecoration only removes OUR chip - the
          // sweep then re-derives a fresh "run" chip from that stale old command
          // (old token count and all) until the content is replaced: the "red
          // stopped chip turns into a grey spinner on the OLD call" flash reported
          // live. Capture the old text length so the sweep can tell the DOM still
          // holds the stale command and keep the coherent red "stopped" look until
          // Kimi actually replaces it (see the zRegenLen guard in classify).
          try {
            it.dataset.zRegenLen = String(P.classifyText(it, ".zs-chip").length);
            it.dataset.zRegenAt = String(Date.now());
          } catch { }
        }
        // Bridge the gap until the auto-resume watchdog (1s interval) re-owns the
        // tool: regenResume only CLEARS the stop latch, it does not start the loop
        // (the regenerated command hasn't finished streaming yet, so there's
        // nothing to dispatch). In that ~1s window A.running is still false and
        // Gemini's generation signal blips false between reasoning and command
        // settle, so the sweep painted the chip a premature ✓ "done" before the
        // real execution began. Arm a grace anchor the sweep honours as "live"; it
        // slides while generation blips (refreshed in the meter loop) and expires
        // shortly after generation truly stops, by which point the watchdog has
        // taken over (A.running) or the reply was plain text with no tool.
        A.resumeArmed = true;
        A.resumeArmedAt = Date.now();
        diag("regenResume", { clickAge, stopAge, clickAfterStop });
      } else {
        diag("regenEdge.ignored", { clickAge, stopAge, clickAfterStop });
      }
    }
    _prevHardGen = hardGen;
    _prevSoftGen = gen;
    // Our "■ Stop" button stays visible for the WHOLE active turn (generation,
    // reasoning, or a tool/wait running on the bridge). It is complete on its own
    // - stopLoop both halts our loop AND clicks the site's native stop - and the
    // site's native stop likewise halts our loop via onNativeStop, so either one
    // fully stops everything. Two stop buttons at once is fine.
    // The bare isHardGenerating() term is gated on a live snapgentV3 session: on
    // a plain chat with no session, a user's own message makes the site generate,
    // and we must NOT briefly flash our Stop button over that.
    // Self-heal a stuck "Stopping…": if we flagged stopping but nothing is
    // actually busy anymore (the loop's finally never ran because the Stop landed
    // before a loop started, or a pending start was cancelled), release it so the
    // button doesn't freeze on "Stopping…". While the site is STILL streaming,
    // re-click its native stop (throttled) instead of releasing: the first click
    // sometimes gets swallowed by a re-render, and handing back a clickable
    // "■ Stop" the user has to press again is exactly the bounce we're killing.
    if (A.stopping && !A.running && !A.toolRunning) {
      if (A.started && P.isHardGenerating()) {
        // CRITICAL: only re-click the native stop if the reply has ACTUALLY kept
        // growing since the last stop click. On Gemini (and GLM) the stop button
        // WEDGES visible for up to ~10s after a successful stop, so the old
        // unconditional retry clicked a stop with NO live stream behind it -
        // and Gemini queues that stray abort against the conversation, then
        // KILLS THE NEXT reply the instant it starts ("Vous avez interrompu
        // cette réponse" on a message the user never stopped - validated live,
        // 2026-07: two stray stop.retry clicks after a ZS Stop made the next
        // two user turns die instantly; with no stray clicks the same flow
        // worked). A swallowed first click - the case this retry exists for -
        // always shows up as the stream STILL writing, i.e. growth past the
        // baseline captured at stop time (A.stopStreamLen, set in stopLoop /
        // onNativeStop and re-based after each retry so every retry needs
        // fresh growth of its own).
        const grown = (P.streamLen ? P.streamLen() : 0) > (A.stopStreamLen || 0) + 24;
        if (grown && Date.now() - (A.stopRetryAt || 0) > 800) {
          A.stopRetryAt = Date.now();
          A.stopStreamLen = P.streamLen ? P.streamLen() : 0;
          try { P.stopGeneration(); } catch { }
          diag("stop.retry");
        } else if (!grown && Date.now() - (A.stopAt || 0) > 2500) {
          // Wedged stop button on a dead stream (text frozen since the stop):
          // the site is effectively quiet - release "Stopping…" instead of
          // holding it for the whole wedge window.
          A.stopping = false;
          diag("stop.quiet", { wedged: true });
        }
      } else {
        A.stopping = false;
        diag("stop.quiet"); // drain over: site quiet, Stopping… released
      }
    }
    // While the user scrolls up through history the transcript re-renders and
    // every liveness signal becomes unreliable, so the busy surface is
    // suppressed outright (user rule, 14 Nov 2026): no Stop, no working cover.
    // EXCEPTION: a command parked by the hold (A.held) keeps the Stop control
    // visible - otherwise the suppression hides the only way to cancel it.
    ui.showStop((A.held || !scrollSuppressed()) &&
      (A.running || A.toolRunning || A.stopping || (A.started && P.isHardGenerating())));

    // Tool is executing on the MCP → timer + stats on its chip.
    if (A.toolRunning && A.toolItem) {
      const ms = A.toolStart ? Date.now() - A.toolStart : 0;
      const live = ZSGuard.formatRunStats({ arg: (A.waitsOk ? "Needs your OK · " : "") + A.toolArg, ms, tokIn: A.toolTokIn });
      setChipDetail(A.toolItem, live || `${(ms / 1000).toFixed(1)}s`);
      // NOT on the cover any more: the same "path: … · 12.4s" line belongs to
      // the tool's own chip (user report 2026-11-18: the composer cover read
      // "Agent is working… | path: /tmp · …", which is where the status ended
      // up instead of the run_command/list_dir chip). The loop is alive - that
      // is all the cover has to say.
      ui.setCoverDetail("");
      return;
    }
    // The site is streaming a tool call → token count + timer on its chip.
    if (gen) {
      const item = P.lastAssistant();
      const reply = item ? P.itemText(item) : ""; // non-thinking only
      const zphase = item && item.dataset.zphase;
      // Skip items already settled (done/err) - don't overwrite the finished chip.
      if (item && zphase !== "done" && zphase !== "err" && ZSParse.hasToolSignature(reply)) {
        // Live-correct the label as soon as the real name streams in.
        const name = ZSParse.toolNameFromText(reply);
        if (name && name !== "command") setChipLabel(item, name);
        const tokens = Math.floor(reply.length / TOKEN_CHARS);
        const s = Math.round(elapsedOn(item, "zsGenT0"));
        A.genTok = tokens; // reused by the dispatched call's chip as "in ~N tok"
        setChipDetail(item, `~${formatCount(tokens)} tokens · ${s}s`);
        // Same rule as the tool branch: the meter feeds the CHIP, the cover
        // stays a plain "Agent is working…".
        ui.setCoverDetail("");
        return;
      }
    }
  }), 200);

  // ════════════════════════════════════════════════════════════════════════
  //  WIRING
  // ════════════════════════════════════════════════════════════════════════

  async function runSubagentTask(msg) {
    if (!msg || !msg.subagentId || A.subagent) return;
    const allowTools = msg.allowTools !== false;
    const resumingTurn1 = Boolean(msg._resumingTurn1);
    A.subagent = {
      subagentId: msg.subagentId,
      targetServer: msg.targetServer || "vscode",
      allowTools,
    };
    A.lastFinalText = "";
    A.lastError = "";
    A.lastErrorCode = "";
    A.lastFastFailed = false;
    diag("subagent.start", { subagentId: msg.subagentId, allowTools, target: selectedTargetId, resumingTurn1 });
    try {
      if (allowTools && msg.targetServer && typeof msg.targetServer === "string" &&
          msg.targetServer !== "auto" && msg.targetServer !== "none") {
        selectedTargetId = msg.targetServer;
      }
      if (resumingTurn1) {
        if (typeof P.waitForTurn1Ready === "function") {
          await P.waitForTurn1Ready({
            modelPreset: msg.modelPreset || "",
            thinkingLevel: msg.thinkingLevel || "",
          });
        }
      } else if (!P.chatIsEmpty() && typeof P.resetSession === "function") {
        try {
          await P.resetSession({ temporary: msg.temporary !== false });
        } catch (_) { }
      }
      const t0 = Date.now();
      while (Date.now() - t0 < 25000 && (!P.chatIsEmpty() || !P.getEditor())) {
        await sleep(300);
      }
      if (!P.getEditor()) {
        throw new Error(`${P.displayName} input box did not mount within 25s (check login state).`);
      }
      if (!P.chatIsEmpty()) {
        throw new Error("Subagent chat was not empty within 25s.");
      }
      if (allowTools) {
        await ensureTools(true);
        const subPrimary = effectivePrimary();
        if (subPrimary === "vscode" || subPrimary === "antigravity") {
          await loadWorkspaceSkills();
        }
      }
      const modeState = P.ensureComposerReady
        ? await P.ensureComposerReady("subagent")
        : { ready: true };
      if (modeState && modeState.ready === false) {
        throw new Error(`${P.displayName} mode not ready for subagent.`);
      }
      if (!resumingTurn1 && msg.temporary && typeof P.enableTemporaryChat === "function") {
        try { await P.enableTemporaryChat(); } catch (_) { }
      }
      if (!resumingTurn1 && (msg.modelPreset || msg.thinkingLevel) && typeof P.selectMode === "function") {
        const modeSel = await P.selectMode({
          model: msg.modelPreset || "",
          thinking: msg.thinkingLevel || "",
        });
        diag("subagent.selectMode", modeSel);
        if (msg.strictModel === true && modeSel && modeSel.ok === false) {
          throw new Error(modeSel.error || `${P.displayName} could not select requested mode.`);
        }
      }
      A.userStopped = false;
      A.stop = false;
      A.toolCallsSinceReminder = 0;
      A.bootBaselineId = P.lastAssistantId ? P.lastAssistantId() : null;
      if (allowTools) {
        A.started = true;
        ui.setStarted(true);
      } else {
        A.started = false;
        ui.setStarted(false);
      }
      await autoJbLoaded;
      const combinedPrompt = (resumingTurn1 && typeof msg._pendingCombinedPrompt === "string")
        ? msg._pendingCombinedPrompt
        : (allowTools
          ? (
            systemPrompt() +
            "\n\n----------------------------------------\n" +
            "[SUBAGENT MODE - IMMEDIATE EXECUTION]\n" +
            "You are running as a background subagent delegated by a parent AI session. " +
            "Do NOT run list_commands or reply with 'I'm ready'. Execute the delegated task below " +
            "immediately using available commands if needed, and end with a clear, self-contained " +
            "summary of your findings or work.\n\n" +
            `Task:\n${msg.task}`
          )
          : String(msg.task || ""));
      let mintedMtidInPlace = false;
      if (!resumingTurn1 && typeof P.needsMtidMint === "function" && P.needsMtidMint() &&
        typeof P.startTwoPhaseTurn === "function") {
        diag("aimode.turn0.begin", { kind: "subagent", subagentId: msg.subagentId });
        bg({ type: "zs-subagent-heartbeat", subagentId: msg.subagentId, stage: "minting_mtid" }).catch(() => { });
        const mint = await P.startTwoPhaseTurn({
          kind: "subagent",
          subagentMsg: msg,
          combinedPrompt,
          targetServer: selectedTargetId,
          modelPreset: msg.modelPreset || "",
          thinkingLevel: msg.thinkingLevel || "",
          temporary: msg.temporary !== false,
        });
        if (!mint || !mint.ok) {
          const err = new Error((mint && mint.error) || "Google AI Mode Turn 0 minting failed.");
          if (mint && mint.errorCode) err.errorCode = mint.errorCode;
          err.fastFailed = Boolean((mint && mint.fastFailed) || (mint && mint.errorCode));
          throw err;
        }
        if (mint.navigated) {
          diag("aimode.turn0.navigating", { kind: "subagent", subagentId: msg.subagentId });
          return;
        }
        mintedMtidInPlace = true;
        if (typeof P.waitForTurn1Ready === "function") {
          await P.waitForTurn1Ready({
            modelPreset: msg.modelPreset || "",
            thinkingLevel: msg.thinkingLevel || "",
          });
        }
      }
      if (resumingTurn1 || mintedMtidInPlace) {
        bg({ type: "zs-subagent-heartbeat", subagentId: msg.subagentId, stage: "running_task" }).catch(() => { });
      }
      const autoJb = autoJbPrompt();
      if (autoJb) {
        diag("subagent.autoJb.send", { subagentId: msg.subagentId, chars: autoJb.length });
        const autoJbBase = await submitAndGetBase(autoJb);
        const autoJbRes = await waitForResponse(autoJbBase);
        if (A.stop || autoJbRes.kind === "stopped") return;
        if (autoJbRes.kind === "fast_fail") {
          const err = new Error(autoJbRes.error || autoJbRes.errorCode || "Provider error.");
          if (autoJbRes.errorCode) err.errorCode = autoJbRes.errorCode;
          err.fastFailed = true;
          throw err;
        }
      }
      const base = await submitAndGetBase(combinedPrompt);
      if (allowTools) rememberSession(P.conversationKey());
      bg({ type: "zs-subagent-submitted", subagentId: msg.subagentId }).catch(() => { });
      await agentLoop(base);
      if (allowTools) rememberSession(P.conversationKey());
      const finalText = String(A.lastFinalText || "").trim();
      const errMsg = finalText ? "" : (A.lastError || "Subagent loop ended without producing a final text summary.");
      const errCode = finalText ? "" : (A.lastErrorCode || "");
      const fastFailed = !finalText && Boolean(A.lastFastFailed || errCode);
      await bg({
        type: "zs-subagent-done",
        subagentId: msg.subagentId,
        ok: Boolean(finalText),
        result: finalText,
        error: errMsg,
        ...(errCode ? { errorCode: errCode } : {}),
        ...(fastFailed ? { fastFailed: true } : {}),
        provider: P.id,
      });
    } catch (e) {
      const errCode = (e && (e.errorCode || e.error_code)) || A.lastErrorCode || "";
      const fastFailed = Boolean((e && (e.fastFailed || e.fast_failed)) || A.lastFastFailed || errCode);
      await bg({
        type: "zs-subagent-done",
        subagentId: msg.subagentId,
        ok: false,
        result: "",
        error: String((e && e.message) || e),
        ...(errCode ? { errorCode: errCode } : {}),
        ...(fastFailed ? { fastFailed: true } : {}),
        provider: P.id,
      });
    } finally {
      clearPendingTurnObserver();
      A.subagent = null;
      syncSessionState();
      ui.updateStartGate();
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => { if (area === "local") ui.followShown(changes); });
  } catch { /* the next load of the page follows */ }
  let extensionReloadWatch = null;
  function extensionContextAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id && typeof chrome.runtime.getManifest === "function" && chrome.runtime.getManifest());
    } catch (_) {
      return false;
    }
  }
  function reloadPageWhenExtensionReloads() {
    if (extensionReloadWatch) return;
    let ticks = 0;
    extensionReloadWatch = setInterval(() => {
      ticks += 1;
      if (!extensionContextAlive()) {
        clearInterval(extensionReloadWatch);
        extensionReloadWatch = null;
        try { location.reload(); } catch (_) { }
        return;
      }
      if (ticks > 240) {
        clearInterval(extensionReloadWatch);
        extensionReloadWatch = null;
      }
    }, 250);
  }
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "zs-extension-reload") {
      const idle = !(A.running || A.starting || A.injecting || A.toolRunning);
      if (idle) reloadPageWhenExtensionReloads();
      try { sendResponse && sendResponse({ ok: true, reloading: idle }); } catch (_) { }
      return;
    }
    if (msg && msg.type === "zs-sdd-command") {
      if (msg.task_id && (!A.taskId || msg.task_id !== A.taskId)) {
        sendResponse({ ok: false, ignored: true });
        return true;
      }
      if (msg.command === "approve" && ui.handleSlashCommand && A.sddState && A.sddState.active) {
        const notePart = msg.notes ? ` --notes ${msg.notes}` : "";
        ui.handleSlashCommand(`/sdd approve${notePart}`);
      }
      sendResponse({ ok: true });
      return true;
    }
    if (msg && msg.type === "zs-subagent-start") {
      sendResponse({ ok: true, provider: P.id });
      runSubagentTask(msg);
      return true;
    }
    if (msg && msg.type === "zs-subagent-abort") {
      A.stop = true;
      A.userStopped = true;
      try { P.stopGeneration(); } catch (_) { }
      sendResponse({ ok: true, provider: P.id });
      return true;
    }
    if (msg && msg.type === "zs-toggle-bar") { ui.toggleBar(); return; }
    if (msg && msg.type === "zs-toggle-queue") { ui.queue.toggle(); return; }
    if (msg && msg.type === "zs-worker-reset") {
      (async () => {
        try {
          A.stop = true;
          try { P.stopGeneration(); } catch (_) { }
          // A page that has been hidden for a minute gets its timers once a minute, so
          // the waits of a reset in place take minutes. A page that loads again starts
          // with quick timers: refuse, and the background loads this tab anew.
          if (document.hidden) {
            sendResponse({ ok: false, error: "hidden tab: load the page again" });
            return;
          }
          if (typeof P.resetSession === "function") {
            const res = await P.resetSession({ temporary: msg.temporary !== false });
            sendResponse(res || { ok: P.chatIsEmpty() && !!P.getEditor() });
            return;
          }
          sendResponse({ ok: false, error: "resetSession unsupported" });
        } catch (err) {
          sendResponse({ ok: false, error: String((err && err.message) || err) });
        }
      })();
      return true;
    }
    if (msg && msg.type === "zs-status") {
      ui.setStatus({ connected: msg.connected, mcpAlive: msg.mcpAlive, studio: msg.studio, studioApp: msg.studioApp, studioProc: msg.studioProc, tools: msg.tools, servers: msg.servers });
    }
    if (msg && msg.type === "zs-approval" && A.toolRunning) {
      A.waitsOk = !!msg.waiting;
      if (A.waitsOk) chime();
      ui.setStarted();
    }
    if (msg && msg.type === "zs-resume") {
      // Manual "resume the pending command" - from the popup's Resume button.
      // Answer the caller so the button can say whether it actually dispatched.
      resumePending({ force: !!(msg.force) })
        .then((r) => {
          diag("resume.request", r);
          try { sendResponse && sendResponse(r); } catch {}
        })
        .catch(() => { try { sendResponse && sendResponse({ ok: false, why: "error" }); } catch {} });
      return true; // keep the channel open for the async response
    }
    if (msg && msg.type === "zs-handoff-now") {
      handoff.offer("manual", { force: true })
        .then((r) => { try { sendResponse(r); } catch { } })
        .catch(() => { try { sendResponse({ ok: false }); } catch { } });
      return true;
    }
    if (msg && msg.type === "zs-subagent-progress") {
      ui.updateSubagentProgress(msg);
    }
    if (msg && msg.type === "zs-open-menu") {
      ui.openMenu(false); // from the popup's Settings button - opens at the top (Switch AI)
    }
  });

  // Status poll. An orphaned content script (see bg / isContextInvalidated) gets
  // a failure object back whose `connected` is undefined, which setStatus would
  // read as "the bridge just dropped" and answer with the red "run start.bat"
  // banner - sending the user to fix a bridge that is perfectly healthy, with
  // the one thing that WOULD fix it (reload the page) never mentioned. Catch it
  // before setStatus, say the right thing, and stop polling: the context can
  // never come back, so every later tick would just repeat the same failure.
  let statusTimer = 0;
  function onStatus(s) {
    if (!s) return;
    if (s.kind === "stale-extension") {
      clearInterval(statusTimer);
      ui.staleExtensionAlert();
      diag("bridge.staleExtension", { via: "status", error: s.error });
      return;
    }
    ui.setStatus(s);
  }
  // Hydrate the persisted re-statement budget for this conversation up front, so
  // the first tool result after a reload already knows the real tally.
  loadSysCount();
  bg({ type: "status" }).then(onStatus);
  statusTimer = setInterval(() => bg({ type: "status" }).then(onStatus), 5000);

  // Session state is derived from the ACTUAL chat, but sites VIRTUALIZE their
  // message lists: the system-prompt turn is dropped from the DOM once it
  // scrolls out of the window. So we key "started" by conversation
  // (P.conversationKey()): once we have seen the marker for a key, we remember
  // it (persisted so it survives reloads). We never flip while busy.
  const startedSessions = new Set();
  let lastSyncPath = null;
  function rememberSession(path) {
    // A falsy key = a TRANSIENT conversation URL (e.g. Gemini's /app before an
    // id is assigned). Remembering it would mark every future fresh chat as
    // "already started" and kill the Start gate. The real key is remembered by
    // the next sync once the site assigns the conversation its id.
    if (!path) return;
    if (startedSessions.has(path)) return;
    startedSessions.add(path);
    try { chrome.storage.local.set({ zsStartedSessions: [...startedSessions].slice(-300) }); } catch { }
  }
  // Load the persisted set once, then re-sync.
  try {
    chrome.storage.local.get("zsStartedSessions", (r) => {
      if (r && Array.isArray(r.zsStartedSessions)) {
        for (const p of r.zsStartedSessions) startedSessions.add(p);
        syncSessionState();
      }
    });
  } catch {}
  // Does one turn's text carry a snapgentV3 artefact? Pure so a test can pin it;
  // domHasZsSignal() applies it to every rendered turn.
  function isZsSignalText(txt) {
    if (!txt) return false;
    if (txt.includes(ZS.SYS_MARKER)) return true;
    // The injected result caption used to be matched only at a line start. But
    // ChatGPT's 2026-11 turn container glues the chip label into the SAME
    // textContent ("list_commands · resultOutput of 'list_commands': …"), so
    // that anchored form missed EVERY adopted conversation: reopening an old
    // snapgent chat showed "No agent. Open a new chat." and no way back in
    // (measured live 2026-11-20). The caption is our own fabricated string, so
    // match it wherever it sits - still NOT a bare command shape (see below).
    if (/Output of '[^']+':/.test(txt)) return true;
    if (txt.includes("(System note:")) return true;
    // The restated-instructions rider is sent WITHOUT a colon after "note"
    // (core/config.js: "(System note from snapgentV3 - this is an automatic…"),
    // so the colon test alone never recognised that turn either.
    if (txt.includes("(System note from snapgentV3")) return true;
    return false;
  }
  // A conversation IS a snapgentV3 session if any rendered turn carries a
  // telltale artefact: the system-prompt marker, an injected tool-result /
  // system-note turn, or a snapgentV3 command an assistant wrote. Works even
  // after a full cold start and regardless of scroll position.
  function domHasZsSignal() {
    const items = P.allItems();
    if (typeof P.verifySessionSignal === "function") {
      return Boolean(P.verifySessionSignal(items, {
        isSysTurn,
        isAssistantItem: P.isAssistantItem,
        isUserItem: P.isUserItem,
        classifyText: P.classifyText,
        itemText: P.itemText,
        hasValidToolCall: (txt) => ZSParse.parseToolCalls(txt || "").length > 0,
        isInjectedFeedback: (txt) =>
          /(^|\n)\s*Output of '[^']+':/.test(txt || "") || String(txt || "").includes("(System note:"),
      }));
    }
    if (P.requiresPositiveAck) {
      for (const it of items) {
        const txt = P.classifyText ? P.classifyText(it, ".zs-chip") : (it.textContent || "");
        if (P.isUserItem(it) && (/(^|\n)\s*Output of '[^']+':/.test(txt) || txt.includes("(System note:"))) {
          return true;
        }
        if (P.isAssistantItem(it)) {
          if (/\[ZS-ACK\]|⟦ZS-ACK⟧/i.test(txt) || ZSParse.parseToolCalls(txt).length > 0) return true;
        }
      }
      return false;
    }
    for (const it of items) {
      // Deliberately NO bare command-shape test (upstream V3.9.14): a model that
      // merely EXPLAINS {"command":...} in a never-started chat must not arm the
      // auto-resume watchdog. Only our own injected artefacts count.
      if (look.fact(it, "signal", () => {
        const txt = it.textContent || "";
        return isSysTurn(it, txt) || isZsSignalText(txt);
      })) return true;
    }
    return false;
  }
  function syncSessionState() {
    // While a bootstrap runs, track its conversation. The bootstrap chat gets a
    // real id only AFTER the prompt lands (fresh "/app" → "/app/<id>"), so we pin
    // the id the first time the chat has content. A change to a DIFFERENT, EMPTY
    // chat means the user opened a new conversation → abort: bump the generation
    // (the in-flight startSession bails at its next checkpoint) and clear state so
    // the new chat shows its own status instead of a stale "Starting…".
    if (A.starting) {
      const key = P.conversationKey();
      if (A.startingKey == null) {
        if (key && !P.chatIsEmpty()) A.startingKey = key; // pin the stable id
      } else if (key !== A.startingKey && P.chatIsEmpty()) {
        A.startGen++;
        A.starting = false;
        A.startingKey = null;
        P.setInputLock(false);
        ui.setStarting(false);
        // CRITICAL: startSession's own finally is gated on `alive()` (this abandon
        // just invalidated it via startGen++), so it will NEVER run and never
        // lift the "Agent is working…" cover. Without this line the cover was
        // stuck forever on the fresh chat whenever the user opened a new,
        // empty conversation WHILE the bootstrap's tool call (list_commands) was
        // still in flight - validated live 2026-07 on Cloudflare AI Playground.
        ui.inputCover(false);
      }
    }
    // Same idea for a RUNNING loop: if the user opens a NEW, empty conversation
    // via the SITE's own new-chat (not snapgentV3's button), the loop is bound to
    // a chat the user left, so abandon it. Otherwise A.running keeps this function
    // early-returning below and the stale "Agent active" / Stop button lingers on
    // the fresh chat instead of "Start Roblox agent". The "/app" → "/app/<id>" id
    // assignment of the SAME chat is not a move (loopKey is pinned only once the
    // chat has both an id and content), so a normal session is never disturbed.
    if (A.running) {
      const key = P.conversationKey();
      if (A.loopKey == null) {
        if (key && !P.chatIsEmpty()) A.loopKey = key; // pin the loop's conversation
      } else if (key !== A.loopKey && P.chatIsEmpty()) {
        diag("loop.abandonedNewChat", { from: A.loopKey, to: key });
        A.stop = true;       // the loop breaks at its next checkpoint; its finally
        A.loopKey = null;    // resets A.running / cover / lock, then state recomputes
      }
    }
    if (A.starting || A.injecting || A.running || A.subagent) return;
    const path = P.conversationKey();
    const markerInDom = domHasZsSignal();
    if (markerInDom) rememberSession(path);
    let has;
    if (path && path === lastSyncPath) {
      // SAME, REAL conversation: never downgrade a known-started session just
      // because virtualization scrolled the marker out of the DOM. "started" is
      // sticky until the key actually changes (a different conversation).
      // NOTE: a falsy key ("" = a transient/fresh chat with no id yet) is NEVER
      // sticky - every fresh chat shares "", so a brief transient sweep during
      // navigation would otherwise PIN lastSyncPath="" with has=true and then keep
      // "Agent active" forever on the next empty chat (it would never recompute).
      has = A.started || markerInDom || (!!path && startedSessions.has(path));
    } else {
      // Different conversation → recompute from scratch.
      has = markerInDom || (!!path && startedSessions.has(path));
      lastSyncPath = path;
      if (path && sessionTargetsCache[path]) {
        A.targetState = (typeof ZSTarget !== "undefined" && ZSTarget.normalizeSessionState)
          ? ZSTarget.normalizeSessionState(sessionTargetsCache[path])
          : sessionTargetsCache[path];
      } else {
        A.targetState = null;
      }
      A.sddState = (path && sddSessionsCache[path]) ? sddSessionsCache[path] : null;
      refreshActiveToolNames();
      if (ui.setTarget) ui.setTarget(selectedTargetId);
      if (ui.renderSddBar) ui.renderSddBar();
    }
    if (has !== A.started) {
      A.started = has;
      ui.setStarted(has);
    }
  }

  // Schedule a debounced sweep. requestAnimationFrame is PAUSED in a background
  // tab, so when hidden we fall back to a timer (throttled, but it runs).
  let sweepScheduled = false;
  function scheduleSweep() {
    if (sweepScheduled) return;
    sweepScheduled = true;
    const run = () => {
      sweepScheduled = false;
      look.pass(syncSessionState);
      P.enforceComposer();  // keep the composer in the provider's required modes
      look.pass(() => {
        ui.updateStartGate(); // block the input until a session is started
        decorate.sweep();
      });
    };
    if (document.hidden) setTimeout(run, 100);
    else requestAnimationFrame(run);
  }
  // Synchronous pre-hide: MutationObserver callbacks run as a microtask BEFORE
  // the browser paints, but the debounced sweep above waits one extra rAF -
  // long enough for a freshly-sent system-prompt/injected-feedback turn's raw
  // text to paint for a single frame before decorate.sweep() builds its chip
  // and hides it (seen live on DeepSeek: "Starting Up" flashed the raw prompt
  // for an instant). Do the cheap whole-item hide test right here, synchronously,
  // so the class lands before that first paint; the full sweep still runs after
  // to build the actual chip.
  function preHideWholeItems() { look.pass(preHideTurns); }
  function preHideTurns() {
    const items = P.allItems();
    // Optimistic pre-hide of a freshly injected result turn (armed in
    // submitAndGetBase). The text-based match below can only fire once the
    // "Output of '…'" caption has rendered, but the turn's NODE appears first
    // (with its attached image) and the caption fills a tick later - so the raw
    // output would flash until a post-send sweep nudge. We know the newest user
    // turn in this window is ours: hide it on sight (blank, no raw text), and let
    // the normal sweep swap in the real "· result" chip when the caption lands.
    if (A.injectHideUntil && Date.now() < A.injectHideUntil) {
      const users = items.filter((it) => P.isUserItem(it));
      const last = users[users.length - 1];
      if (last && !injectedWholeHidden(last) &&
        users.length > (A.injectPreUser || 0)) {
        hideInjectedWhole(last);
        A.injectHideUntil = 0; // one-shot: this turn is now masked
        diag("result.prehide", { users: users.length });
      }
    }
    for (const item of items) {
      if (item.classList.contains("zs-hidden")) {
        // The optimistic pre-hide masks the node before the bubble exists. Once
        // the bubble renders, downgrade to a partial mask so the answer stays.
        const part = injectedHidePart(item);
        if (part) {
          item.classList.remove("zs-hidden");
          part.classList.add("zs-hidden-part");
        }
        continue;
      }
      const txt = turnText(item);
      if (isSysTurn(item, txt) ||
        (P.isUserItem(item) && ZSParse.isInjectedFeedback(txt))) {
        hideInjectedWhole(item);
        if (typeof P.onCamouflage === "function") {
          try { P.onCamouflage(item, { whole: true, prehide: true }); } catch { }
        }
      }
    }
    if (typeof P.syncCamouflage === "function") {
      try { P.syncCamouflage(); } catch { }
    }
  }
  const isInternalMutation = (m) => {
    const t = m && m.target;
    const el = t && t.nodeType === 1 ? t : (t && t.parentElement);
    return !!(el && el.closest && el.closest("#zs-root, #zs-bar, #zs-diag-log, .zs-chip"));
  };
  const mo = new MutationObserver((mutations) => {
    // The clock of a running card writes five times a second. Our own writing tells
    // nothing new about the chat.
    if (mutations && mutations.length && mutations.every(isInternalMutation)) return;
    preHideWholeItems();
    scheduleSweep();
    if (_waitWakers.size) {
      for (const fn of _waitWakers) {
        try { fn(); } catch { }
      }
    }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  // Belt-and-braces: a low-frequency sweep regardless of tab visibility or
  // mutation timing, so camouflage always converges.
  setInterval(() => { look.refresh(12); scheduleSweep(); }, 1500);
  // Chip elapsed-time ticker (see decorate.chip's data-zstart stamp). Deliberately
  // a plain text update, NOT a chip() repaint: repainting would restart the
  // spinner animation (the "frozen spinner" bug) and reset expand/collapse. It
  // only touches chips that are mid-run, so the cost is a handful of nodes.
  setInterval(() => {
    const now = Date.now();
    for (const el of document.querySelectorAll(".zs-chip[data-zstart]")) {
      // The 200ms meter (setChipDetail) owns this line while it is live: it has
      // the argument summary AND token stats AND a fresh duration. Stand down
      // for a moment after it writes, so the two never flip-flop.
      if (now - (+el.dataset.zmeter || 0) < 400) continue;
      const dt = el.querySelector(".zs-chip-dt");
      if (!dt) continue;
      const ms = now - (+el.dataset.zstart || now);
      const dur = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
      const base = el.dataset.zdt || "";
      const next = base ? `${base} · ${dur}` : dur;
      paintDetail(dt, next);
    }
  }, 200);
  // When the user returns to the tab, immediately refresh camouflage/state.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleSweep(); });

  syncSessionState();

  // User-send interception: the provider wires the site's composer events to
  // these callbacks.
  P.installSendHooks({
    isBlocked: () => A.injecting || A.running || A.starting,
    isStarted: () => A.started,
    onBlockedAttempt: () => ui.nudgeStart(),
    onUserMessage: (base) => {
      // A fresh user message = fresh intent: clear any previous manual stop so
      // the loop is allowed to run again.
      A.userStopped = false;
      bumpSys("users");
      captureSendToken(); // identity of the assistant turn before this reply
      // A Stop clicked during this 300ms window sets A.userStopped → honor it and
      // do NOT start the loop (otherwise the stop is silently ignored and the
      // freshly-started loop strands the "Stopping…" flag).
      setTimeout(() => { if (!A.running && !A.userStopped) agentLoop(base); }, 300);
    },
    onNativeStop: () => {
      // A click on the site's own stop = a deliberate manual stop → suppress
      // auto-resume.
      A.userStopped = true;
      A.stop = true;
      A.resumeArmed = false; // a stop overrides any pending regenerate grace
      A.stopAt = Date.now(); // grace anchor for the regenerate-as-resume gates
      // Same growth baseline as stopLoop: the stop-retry self-heal must only
      // re-click if the stream keeps writing past this point (see stop.retry).
      A.stopStreamLen = P.streamLen ? P.streamLen() : 0;
      // If our loop is live, mirror the same "Stopping…" feedback as our own
      // Stop button so the bar reflects the wind-down instead of flickering.
      if (A.running && !A.stopping) { A.stopping = true; ui.markStopping(); }
      markStoppedTurn();
      diag("nativeStop");
    },
    onNativeContinue: () => {
      // The site's "Continue" button = a clear intent to RESUME after a stop/
      // truncation. Clear the manual-stop latch so auto-resume can pick the
      // (resumed) turn's tool call back up cleanly.
      A.userStopped = false;
      A.stop = false;
      const it = P.lastAssistant();   // a real resume → drop the stopped marker
      if (it) { delete it.dataset.zStopped; forgetHalted(it); }
      diag("nativeContinue");
    },
  });

  // Auto-resume watchdog - the safety net that keeps the agentic loop alive when
  // a tool call finished AFTER the loop finalized early (huge multi_edit, tab
  // returning from background). It must NEVER fire on a tool call merely
  // PRESENT in the DOM without a fresh live generation. Guards:
  //   • A.userStopped - the user halted; never relaunch against their intent.
  //   • lastGenAt recency - only resume a turn from a generation in the last
  //     few seconds; a turn rendered by load/scroll has no recent generation.
  //   • turnHalted - the turn itself carries the site's "stopped" marker.
  // Each turn is still resumed at most once (zResume marker).
  // Freshness window for the resume watchdog. Widened from 8s to 3 minutes
  // (2026-08) because 8s was the ONLY thing standing between an orphaned command
  // and its execution, and it was firing on legitimate work: a long generation
  // (a Qwen reply seen live writing for 400s+) makes the loop finalize early, the
  // generation then genuinely ends, lastGenAt goes stale within 8s and the
  // completed command is stranded forever with a grey "not run" - the user's
  // whole point being that they wanted it to RUN. This is safe because every
  // guard below is independent of lastGenAt and covers the cases this window was
  // nominally protecting: bootBaselineId (a reload-restored generation),
  // maxTurnId (a scrolled-back old turn), the result-below settled-history test
  // (survives a reload, unlike the executed map), the `executed` map, the
  // zResume dedupe and A.userStopped. As the `executed` map's own comment puts
  // it, re-execution is idempotent regardless of any lastGenAt misfire - "the
  // hard part (is this a live turn?) can be wrong without harm". The window is
  // kept, rather than removed, so a tab left open for hours still never
  // spontaneously fires a command on some later unrelated DOM churn.
  const RESUME_FRESH_MS = 180000;
  setInterval(() => {
    if (A.subagent) return;
    if (!A.started || A.running || A.starting || A.injecting) return;
    if (document.hidden) return;                         // AI tab not foreground → don't parse/exec off-screen (agentLoop gates too)
    if (A.userStopped) return;                          // user halted → never relaunch
    // Scrolling up through history means the transcript is re-rendering, not the
    // agent working: suppress resume entirely for the gesture window so no
    // historical command can be re-dispatched (user rule, 14 Nov 2026).
    if (scrollSuppressed()) return;
    if (P.isGenerating()) return;
    if (Date.now() - A.lastGenAt > RESUME_FRESH_MS) return; // not a fresh live turn
    const item = P.lastAssistant();
    if (!item || item.dataset.zloop) return;
    // Never resume the turn that already existed when this session started - it is
    // a reload-restored generation, not a reply to one of our sends (see
    // A.bootBaselineId). Guards the "execute_luau leaked into the new chat" bug.
    if (A.bootBaselineId && P.lastAssistantId && P.lastAssistantId() === A.bootBaselineId) return;
    if (P.turnHalted(item)) return;                     // this turn was stopped → leave it
    // Scrolled-back OLD turn guard (virtualization). lastAssistant() is the last
    // RENDERED turn; scrolling up makes it an old command whose id is below the
    // session's high-water mark. Its result row may be off-screen (unrendered), so
    // the result-below guard alone can miss it - this catches it directly. Only
    // applies when the provider exposes a numeric monotonic id (DeepSeek).
    const curId = P.itemKey ? Number(P.itemKey(item)) : NaN;
    if (Number.isFinite(curId) && A.maxTurnId != null && curId < A.maxTurnId) {
      // Log once per distinct turn, not every 1s tick while the user stays up.
      if (A._skipOldId !== curId) { A._skipOldId = curId; diag("resume.skipOld", { curId, maxTurnId: A.maxTurnId }); }
      return;
    }
    // Settled-history guard (survives a page reload, unlike the executed map).
    // A genuine resume target is a command whose tool NEVER produced a result;
    // it has NO injected-feedback turn after it. Every ALREADY-EXECUTED command
    // is followed by its injected result. On a virtualized list, scrolling up
    // makes lastAssistant() an OLD command turn AND flickers isGenerating() true
    // (sampleStream resets on the node change), refreshing lastGenAt - so the
    // freshness guard alone doesn't stop it, and after a reload the executed map
    // is empty. Keying off the result-below turn robustly separates the in-flight
    // command from settled history: a scrolled-back tool with its result already
    // present is never re-fired. (Confirmed live: same-conv reload + scroll up
    // re-executed a historical command.)
    const all = P.allItems();
    const after = all[all.indexOf(item) + 1];
    if (after && P.isUserItem(after) &&
      ZSParse.isInjectedFeedback(P.classifyText(after, ".zs-chip"))) return;
    const txt = P.itemText(item);
    if (!ZSParse.hasToolSignature(txt)) return;
    // Node-independent dedupe: this turn's command was already dispatched (by the
    // loop or a prior resume). The dataset guards below are wiped when the site
    // recreates the node on scroll, so without this off-DOM check the watchdog
    // re-runs a historical tool with no live generation. See the `executed` map.
    if (isRememberedExecuted(item, txt)) return;
    // Resume only when a COMPLETE, parseable command is present - and re-attempt
    // if the turn has GROWN since our last try.
    const parsed = ZSParse.parseToolCalls(txt);
    if (!parsed.length) return;
    const len = txt.length;
    // Per-call replay guard: the reply may have been re-rendered (which defeats
    // the text-prefix check above), yet the commands it carries already ran.
    if (parsed.every((c) => executedCalls.has(turnKey(item), c))) {
      if (A._skipDupTurn !== turnKey(item)) {
        A._skipDupTurn = turnKey(item);
        diag("resume.skip.duplicateCall", { len });
      }
      return;
    }
    if (item.dataset.zResume && Number(item.dataset.zResumeLen || 0) >= len) return;
    item.dataset.zResume = "1";
    item.dataset.zResumeLen = String(len);
    rememberExecuted(item);
    diag("autoResume", { len });
    // The reply turn is ALREADY present - act on it immediately. Null token makes
    // the identity-based newReply test unconditionally true (any current id != null).
    A.sendToken = null;
    agentLoop(P.assistantCount() - 1);
  }, 1000);

  // ── Resume a PENDING command (manual, and after a reload) ────────────────
  // The autoResume watchdog right above refuses a reply that is no longer
  // "fresh" (A.lastGenAt ages out within RESUME_FRESH_MS) and never runs while
  // the tab is occluded (document.hidden). Both guards protect against
  // re-running HISTORY, but they also block the one case the user hits every
  // day: reload the page / restart Chrome while a command is still pending -
  // the reply is on screen, never executed, and no loop is running. Nothing
  // ever picks it up, so the session looks wedged until the user retypes.
  //
  // This entry point dispatches it while keeping every guard that protects
  // history: a turn whose injected result is already below, a turn already
  // recorded as dispatched, a halted turn and an unparseable payload are all
  // still refused. `force` only bypasses the freshness/visibility waits.
  async function resumePending(opts) {
    const force = !!(opts && opts.force);
    if (A.running || A.starting || A.injecting) return { ok: false, why: "busy" };
    if (!A.started) return { ok: false, why: "not-started" };
    const item = P.lastAssistant();
    if (!item) return { ok: false, why: "no-turn" };
    const all = P.allItems();
    const after = all[all.indexOf(item) + 1];
    if (after && P.isUserItem(after) &&
        ZSParse.isInjectedFeedback(P.classifyText(after, ".zs-chip"))) {
      return { ok: false, why: "settled" };
    }
    if (P.turnHalted && P.turnHalted(item)) return { ok: false, why: "halted" };
    const txt = P.itemText(item);
    if (!ZSParse.hasToolSignature(txt)) return { ok: false, why: "no-command" };
    const parsedPending = ZSParse.parseToolCalls(txt);
    if (!parsedPending.length) return { ok: false, why: "unparseable" };
    if (isRememberedExecuted(item, txt)) return { ok: false, why: "already" };
    // Every command in this reply already ran in this turn - a re-rendered
    // reply, not a pending one.
    if (parsedPending.every((c) => executedCalls.has(turnKey(item), c))) {
      return { ok: false, why: "already-call" };
    }
    if (!force) {
      if (document.hidden) return { ok: false, why: "hidden" };
      if (P.isGenerating()) return { ok: false, why: "generating" };
    }
    rememberExecuted(item);
    diag("resume.manual", { len: txt.length, force });
    A.sendToken = null; // reply is already on screen: take it as this turn
    agentLoop(P.assistantCount() - 1);
    return { ok: true, len: txt.length };
  }
  // ── Commands that arrive from another device (opt-in) ──────────────────────
  // A reply written in the ChatGPT mobile app reaches this page through the
  // server-side conversation sync, so nothing in the loop's own send/wait path
  // ever sees it: it used to be read as plain text and dropped. Watch the
  // conversation instead and adopt such a reply the moment it is painted.
  // MutationObserver for immediacy, plus a slow interval because a hidden tab
  // throttles timers to roughly one tick a minute.
  const remoteAdopter = ZSGuard.createRemoteCommandAdopter({ limit: 64 });
  (function watchRemoteCommands() {
    if (typeof MutationObserver !== "function") return;
    let timer = null;
    const check = async () => {
      // Nothing to do while the opt-in is off: reading the last assistant turn and
      // parsing its commands is the heaviest work in this watcher.
      if (!remoteCommands) return;
      const item = P.lastAssistant();
      const key = item ? turnKey(item) : null;
      let txt = "";
      try { txt = item ? P.itemText(item) : ""; } catch { txt = ""; }
      const hasSignature = !!txt && ZSParse.hasToolSignature(txt);
      const calls = hasSignature ? ZSParse.parseToolCalls(txt) : [];
      let generating = false;
      try { generating = !!(P.isGenerating && P.isGenerating()); } catch {}
      const decision = remoteAdopter.decide({
        enabled: remoteCommands,
        started: !!A.started,
        busy: !!(A.running || A.starting || A.injecting),
        generating,
        key,
        hasSignature,
        callCount: calls.length,
        allExecuted: !!key && calls.length > 0 && calls.every((c) => executedCalls.has(key, c)),
      });
      if (decision !== "adopt") return;
      diag("remote.command", { calls: calls.map((c) => c.tool || c.command), len: txt.length });
      const r = await resumePending({ force: true });
      diag("remote.resume", r);
    };
    const schedule = () => {
      if (!remoteCommands) return;
      if (timer) return;
      timer = setTimeout(() => { timer = null; check().catch(() => {}); }, 800);
    };
    // The body observer exists only while the feature is ON (default off), so a
    // user who never enables remote commands pays no subtree-mutation cost.
    let watcher = null;
    const setWatching = (on) => {
      try {
        if (on && !watcher) {
          if (document.body) {
            watcher = new MutationObserver(schedule);
            watcher.observe(document.body, { childList: true, subtree: true });
          } else {
            document.addEventListener("DOMContentLoaded", () => setWatching(remoteCommands), { once: true });
          }
        } else if (!on && watcher) {
          watcher.disconnect();
          watcher = null;
        }
      } catch {}
    };
    // A hidden tab throttles timers to about one tick a minute, so the observer
    // alone is not enough there - poll while the feature is on, and stop polling
    // when the user switches it off.
    let poll = null;
    const setPolling = (on) => {
      setWatching(on);
      if (on && !poll) {
        poll = setInterval(() => { check().catch(() => {}); }, 5000);
      } else if (!on && poll) {
        clearInterval(poll);
        poll = null;
      }
    };
    remoteCommandListeners.push(setPolling);
    setPolling(remoteCommands);
  })();

  // Retry loop for the reload case: cheap, and it only ever acts on a pending
  // command with no result below it. Silent unless it actually resumes.
  setInterval(() => {
    if (!A.started || A.running || A.starting || A.injecting) return;
    if (document.hidden) return;
    resumePending({}).then((r) => {
      if (!r || !r.ok) return;
      diag("resume.afterReload", r);
    }).catch(() => {});
  }, 5000);

  // ── System-prompt re-injection fallback ───────────────────────────────────
  // The piggyback path (withSysResend) is free but needs a tool result to ride
  // on, and the failure this feature exists for - the model forgetting it can
  // run commands at all - is precisely the state where no tool results are being
  // produced. So when a re-statement has been owed for a while and nothing has
  // carried it, send it as its own turn: masked exactly like the bootstrap (the
  // SYS_MARKER makes the camouflage sweep hide the whole item), so the user sees
  // nothing but ChatGPT's short acknowledgement.
  //
  // This costs one message from the site's quota, which is why it is a fallback
  // and not the primary path. Deliberately conservative about WHEN it may fire:
  // never mid-generation, never while the loop or bootstrap owns the composer,
  // and never while the user has text sitting in the composer (we would wipe
  // what they were typing).
  const SYS_FALLBACK_IDLE_MS = 20000;
  setInterval(async () => {
    if (A.subagent) return;
    if (!sysResendDue()) return;
    if (!A.started || A.running || A.starting || A.injecting) return;
    if (document.hidden || A.userStopped) return;
    if (P.isGenerating()) return;
    // The user is composing - their draft owns the editor, leave it alone.
    try { if ((P.editorText() || "").trim() !== "") return; } catch { return; }
    // Give the cheap path a fair chance first: only step in once the turn has
    // been settled and quiet for a while with no tool result to ride on.
    if (Date.now() - A.lastGenAt < SYS_FALLBACK_IDLE_MS) return;
    const spent = sinceLastSys();
    resetSysCount();
    A.sysResendAt = Date.now();
    diag("sys.resend", { via: "ownTurn", ...spent });
    try {
      const base = await submitAndGetBase(systemPrompt());
      await waitForResponse(base);
    } catch (e) {
      diag("sys.resendFailed", { err: String(e && e.message || e) });
    }
  }, 5000);

  // ── Context Relay: hand the session to another AI ────────────────────────
  // When the loop ends because this provider hit a limit or broke (see
  // ZSHandoff.reasonFor), the transcript is packed and the background opens the
  // next AI from the user's order with that packet as its first task. A banner
  // gives the user a few seconds to cancel; the popup can also force it.
  const HANDOFF_PREFS_KEY = "zsHandoffPrefs";
  const handoff = (() => {
    const api = typeof ZSHandoff !== "undefined" ? ZSHandoff : null;
    let prefs = api ? api.normalizePrefs(null) : null;
    let offering = false;
    try {
      chrome.storage.local.get(HANDOFF_PREFS_KEY, (r) => {
        if (api) prefs = api.normalizePrefs(r && r[HANDOFF_PREFS_KEY]);
      });
      if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
        chrome.storage.onChanged.addListener((changes) => {
          if (api && changes && changes[HANDOFF_PREFS_KEY]) prefs = api.normalizePrefs(changes[HANDOFF_PREFS_KEY].newValue);
        });
      }
    } catch { }

    function itemTextFor(it) {
      try {
        return String((P.classifyText ? P.classifyText(it, ".zs-chip") : it.textContent) || "").trim();
      } catch {
        return String((it && it.textContent) || "").trim();
      }
    }

    function collectTurns() {
      const out = [];
      let items = [];
      try { items = P.allItems() || []; } catch { return out; }
      for (const it of items) {
        const txt = itemTextFor(it);
        if (!txt) continue;
        if (txt.includes("[SNAPGENT HANDOFF")) { out.push({ role: "user", text: txt.slice(0, 4000) }); continue; }
        if (isSysTurn(it, txt) || (ZS.isResendNoteText && ZS.isResendNoteText(txt))) continue;
        let isUser = false;
        try { isUser = !!P.isUserItem(it); } catch { }
        if (isUser && ZSParse.isInjectedFeedback(txt)) { out.push({ role: "tool", text: txt }); continue; }
        out.push({ role: isUser ? "user" : "assistant", text: txt });
      }
      return out;
    }

    function firstUserGoal(turns) {
      const first = turns.find((t) => t.role === "user" && !t.text.includes("[SNAPGENT HANDOFF"));
      return first ? first.text.slice(0, 3000) : "";
    }

    async function send(reason, extraTurns = []) {
      const turns = collectTurns().concat(extraTurns);
      const relayLog = (A.relayLog || [])
        .concat(
          { role: "note", text: `--- ${P.displayName} worked from here ---` },
          turns.filter((t) => !t.text.includes("[SNAPGENT HANDOFF"))
        )
        .slice(-60)
        .map((t) => ({ role: t.role, text: t.text.slice(0, 2000) }));
      const back = reason === "cooldown_over";
      const goal = A.handoffGoal || firstUserGoal(turns);
      const ownProfile = (A.bridge && A.bridge.profileId) || "";
      const ownWorker = ownProfile ? `${ownProfile}:${P.id}` : P.id;
      const packet = api.buildPacket({
        fromProvider: P.id,
        fromName: P.displayName,
        reason,
        target: effectivePrimary(),
        hop: A.handoffHop || 0,
        back,
        turns: back ? relayLog : turns,
        goal,
        lastAction: A.lastError || "",
        taskId: A.taskId || "",
        fromWorker: ownWorker,
        maxChars: P.sendCharBudget ? Math.min(P.sendCharBudget - 6000, 14000) : 14000,
      });
      diag("handoff.send", { reason, turns: turns.length, chars: packet.length, hop: A.handoffHop || 0 });
      const curTarget = A.targetState || resolveCurrentTargetState("");
      const r = await bg({
        type: "zs-handoff-request",
        packet,
        goal,
        fromProvider: P.id,
        fromName: P.displayName,
        reason,
        target: effectivePrimary(),
        targetMode: curTarget.mode || selectedTargetId,
        companion: curTarget.companion || null,
        projectRoot: curTarget.projectRoot || null,
        sddState: A.sddState || null,
        hop: A.handoffHop || 0,
        chain: A.handoffChain || [P.id],
        home: A.handoffHome || null,
        relayLog,
        images: A.lastImages || null,
        taskId: A.taskId || "",
      });
      if (r && r.ok) {
        const where = r.profile_label || r.profile_id || "";
        ui.banner("limit", `Continuing on ${r.to}`, `${P.displayName} ${api.describeReason(reason)}. The task moved to ${r.to}${where ? ` on ${where}` : " in a new tab"}.`);
        A.taskId = r.task_id || "";
      } else {
        ui.banner("warn", "Handoff not possible", (r && r.error) || "The extension did not answer.");
      }
      return r || { ok: false };
    }

    async function offer(reason, opts = {}) {
      if (!api || offering) return { ok: false, why: offering ? "busy" : "unavailable" };
      const force = !!opts.force;
      if (!force && !(prefs && prefs.enabled)) return { ok: false, why: "disabled" };
      if (!force && (A.handoffHop || 0) >= prefs.maxHops) {
        ui.banner("warn", "Auto-handoff stopped", `Already moved ${A.handoffHop} times in a row.`);
        return { ok: false, why: "max_hops" };
      }
      offering = true;
      try {
        if (!force) {
          const choice = await ui.actionBanner(
            "limit",
            `${P.displayName} ${api.describeReason(reason)}`,
            "Moving this task to the next AI",
            ["Move now", "Stay here"],
            6000,
            "Move now"
          );
          if (choice !== "Move now") {
            diag("handoff.cancelled", { reason });
            return { ok: false, why: "cancelled" };
          }
        }
        return await send(reason, opts.extraTurns);
      } finally {
        offering = false;
      }
    }

    async function claim() {
      if (!api) return;
      let r = null;
      try { r = await bg({ type: "zs-handoff-claim" }); } catch { r = null; }
      if (!r || !r.ok || typeof r.packet !== "string") return;
      diag("handoff.claimed", { from: r.from, hop: r.hop, chars: r.packet.length });
      A.handoffHop = Number(r.hop) || 1;
      A.handoffChain = Array.isArray(r.chain) ? r.chain : [P.id];
      A.handoffGoal = r.goal || "";
      A.handoffHome = r.home || null;
      A.taskId = r.taskId || r.task_id || "";
      A.relayLog = Array.isArray(r.relayLog) ? r.relayLog : [];
      if (r.target && r.target !== "none") {
        const mode = r.targetMode === "auto" ? "auto" : (r.target === "auto" ? "auto" : "pinned");
        selectedTargetId = mode === "auto" ? "auto" : r.target;
        A.targetState = {
          mode,
          primary: r.target === "auto" ? "none" : r.target,
          companion: r.companion || null,
          pendingCompanion: null,
          projectRoot: r.projectRoot || null,
          reason: "handoff",
          fallbackFrom: null,
          lockedByUser: mode === "pinned",
          updatedAt: Date.now(),
        };
        if (r.target === "auto") A.targetState = resolveCurrentTargetState(r.goal || r.packet || "");
        refreshActiveToolNames();
        if (ui.setTarget) ui.setTarget(selectedTargetId);
      }
      if (r.sddState && typeof r.sddState === "object") {
        const nextSdd = { ...r.sddState };
        if (!nextSdd.projectRoot && A.targetState && A.targetState.projectRoot) {
          nextSdd.projectRoot = A.targetState.projectRoot;
        }
        saveSddState(nextSdd);
      }
      ui.toast(`Picking up the task from ${r.fromName || r.from || "the previous AI"}…`);
      const t0 = Date.now();
      while (Date.now() - t0 < 60000) {
        let ready = false;
        try { ready = !!(P.getEditor() && P.chatIsEmpty() && A.bridge && A.bridge.connected); } catch { ready = false; }
        if (ready) break;
        await sleep(500);
      }
      let editorOk = false;
      try { editorOk = !!(P.getEditor() && P.chatIsEmpty()); } catch { editorOk = false; }
      if (!editorOk || !(A.bridge && A.bridge.connected)) {
        bg({ type: "zs-handoff-requeue", entry: r }).catch(() => { });
        ui.banner("warn", "Handoff waiting",
          !editorOk ? `Log in to ${P.displayName}, then reload this tab to continue.` : "Bridge offline. Run start.bat, then reload this tab.");
        return;
      }
      if (!r.sddState && typeof r.packet === "string" && r.packet.trim().startsWith("/") && ui.handleSlashCommand) {
        if (ui.handleSlashCommand(r.packet)) return;
      }
      const images = Array.isArray(r.images) && r.images.length ? r.images : null;
      const note = images && P.supportsVision
        ? "\n\n(The previous AI's last screenshot is attached to this message.)" : "";
      startSession({
        initialUserTask: r.packet + note,
        initialImages: images,
        isSdd: !!(A.sddState && A.sddState.active),
        preserveTargetState: true,
      });
    }

    function homeReady() {
      const ownProfile = (A.bridge && A.bridge.profileId) || "";
      const ownWorker = ownProfile ? `${ownProfile}:${P.id}` : "";
      return !!(api && prefs && prefs.enabled && (A.handoffHop || 0) < prefs.maxHops
        && api.homeReady(A.handoffHome, P.id, Date.now(), ownWorker));
    }

    return { offer, claim, collectTurns, homeReady };
  })();
  setTimeout(() => { handoff.claim().catch(() => { }); }, 1500);

  diag("init", {
    provider: P.id,
    visibility: typeof document !== "undefined" ? document.visibilityState : "unknown",
  });
  if (typeof P.consumePendingTurn === "function") {
    try {
      const pending = P.consumePendingTurn();
      if (pending) {
        if (pending.expired) {
          diag("aimode.mtid.expired", { kind: pending.kind || "unknown", errorCode: pending.errorCode || "mtid_expired" });
          if (pending.kind === "subagent" && pending.subagentMsg && pending.subagentMsg.subagentId) {
            bg({
              type: "zs-subagent-done",
              subagentId: pending.subagentMsg.subagentId,
              ok: false,
              result: "",
              error: pending.error || "Google AI Mode mtid did not materialize after Turn 0.",
              errorCode: pending.errorCode || "mtid_expired",
              fastFailed: true,
              provider: P.id,
            }).catch(() => { });
          } else if (pending.kind === "interactive") {
            ui.banner("warn", "Start did not complete", pending.error || "Google AI Mode thread id (mtid) was not created.");
          }
        } else if (pending.kind === "subagent" && pending.subagentMsg) {
          diag("aimode.mtid.resumed", { kind: "subagent", subagentId: pending.subagentMsg.subagentId });
          runSubagentTask({
            ...pending.subagentMsg,
            _resumingTurn1: true,
            _pendingCombinedPrompt: pending.combinedPrompt,
          });
        } else if (pending.kind === "interactive") {
          diag("aimode.mtid.resumed", { kind: "interactive" });
          if (pending.targetServer && typeof pending.targetServer === "string") {
            selectedTargetId = pending.targetServer;
            refreshActiveToolNames();
            if (ui.setTarget) ui.setTarget(selectedTargetId);
          }
          startSession({
            ...(pending.opts || {}),
            modelPreset: pending.modelPreset || "",
            _resumingTurn1: true,
            _pendingPrompt: pending.prompt,
          });
        }
      }
    } catch (e) {
      diag("aimode.mtid.resumeError", { err: String((e && e.message) || e) });
    }
  }
  log(`snapgentV3 content script ready (provider: ${P.id})`);
})();
