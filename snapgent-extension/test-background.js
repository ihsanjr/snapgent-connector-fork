// Node smoke test for background.js (run: node test-background.js). Not shipped.
//
// Why this exists: the review of PR #3 asked for one specific guarantee that
// cannot be checked by reading the diff - a retried call_tool must never repeat
// a side effect that already happened. `send()` therefore reports whether the
// frame actually left the extension:
//
//   sent: false - it never reached the bridge (failed while waiting for the
//                 socket, or ws.send threw), so re-sending is safe.
//   sent: true  - the frame went out; the bridge may have executed the tool,
//                 so the caller must NOT silently retry a write.
//
// These tests drive the REAL send()/failAllPending() against a stub WebSocket,
// so the behaviour is pinned to the code that ships rather than a copy of it.
const fs = require("fs");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

// ── Minimal chrome + WebSocket stubs ───────────────────────────────────────
const listeners = [];
const tabUpdatedListeners = [];
const alarmListeners = [];
const alarmsCreated = [];
const alarmsCleared = [];
const sessionStorageData = {};
const localStorageData = {};
let extensionReloadCalls = 0;
const noEvent = { addListener: () => { }, removeListener: () => { } };
let commandHandler = null;
global.chrome = {
  commands: {
    onCommand: { addListener: (fn) => { commandHandler = fn; } },
    getAll: () => Promise.resolve([{ name: "_execute_action", shortcut: "" }, { name: "toggle-bar", shortcut: "Alt+Period" }, { name: "toggle-queue", shortcut: "Alt+Comma" }]),
  },
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onStartup: noEvent,
    onInstalled: noEvent,
    sendMessage: () => Promise.resolve(),
    reload: () => { extensionReloadCalls += 1; },
  },
  tabs: {
    query: (_f, cb) => cb && cb([]),
    sendMessage: (_id, _msg, cb) => {
      if (typeof cb === "function") cb({ ok: true });
      return Promise.resolve({ ok: true });
    },
    get: (_id, cb) => cb && cb(null),
    create: () => Promise.resolve({ id: 999 }),
    update: () => Promise.resolve({}),
    remove: () => Promise.resolve(),
    onRemoved: noEvent,
    onUpdated: {
      addListener: (fn) => { if (!tabUpdatedListeners.includes(fn)) tabUpdatedListeners.push(fn); },
      removeListener: (fn) => {
        const i = tabUpdatedListeners.indexOf(fn);
        if (i >= 0) tabUpdatedListeners.splice(i, 1);
      },
      dispatch: (tabId, changeInfo, tab) => {
        for (const fn of [...tabUpdatedListeners]) fn(tabId, changeInfo, tab);
      },
    },
  },
  storage: {
    local: {
      get: (k, cb) => {
        if (typeof cb !== "function") return;
        if (Array.isArray(k)) {
          const out = {};
          for (const key of k) if (key in localStorageData) out[key] = localStorageData[key];
          cb(out);
        } else {
          cb({ ...localStorageData });
        }
      },
      set: (obj) => { Object.assign(localStorageData, obj || {}); },
    },
    session: {
      get: (k, cb) => {
        if (typeof cb !== "function") return;
        if (Array.isArray(k)) {
          const out = {};
          for (const key of k) if (key in sessionStorageData) out[key] = sessionStorageData[key];
          cb(out);
        } else {
          cb({ ...sessionStorageData });
        }
      },
      set: (obj) => {
        Object.assign(sessionStorageData, obj || {});
        return Promise.resolve();
      },
    },
  },
  alarms: {
    create: (name, info) => { alarmsCreated.push({ name, info }); },
    onAlarm: {
      addListener: (fn) => { if (!alarmListeners.includes(fn)) alarmListeners.push(fn); },
      dispatch: (alarm) => {
        for (const fn of [...alarmListeners]) fn(alarm);
      },
    },
    clear: (name, cb) => {
      alarmsCleared.push(name);
      if (typeof cb === "function") cb(true);
      return Promise.resolve(true);
    },
  },
};

// A WebSocket that never opens and never delivers: lets us exercise the
// "waiting for a connection" path deterministically.
class DeadSocket {
  static OPEN = 1;
  constructor() {
    this.readyState = 0;
    DeadSocket.last = this;
  }
  send() {
    throw new Error("send on a closed socket");
  }
  close() { }
  addEventListener() { }
}
global.WebSocket = DeadSocket;

// background.js runs as an IIFE-less module body; evaluate it and grab the
// internals we need through a trailing export hook.
//
// ZSGuard is injected here exactly as the worker gets it via importScripts, so
// the heartbeat in the test runs the same rule the service worker runs.
const guardSrc = fs.readFileSync(__dirname + "/core/guard.js", "utf8");
const ZSGuard = (0, eval)(guardSrc + "\n; ZSGuard;");
const src = fs.readFileSync(__dirname + "/background.js", "utf8");
const internals = new Function(
  "chrome",
  "WebSocket",
  "ZSGuard",
  src + "\n; return { send, failAllPending, resolvePending, handleBridgeMessage, pending, pushFrame, SUBAGENT_PROVIDER_URLS, SUBAGENT_TEMP_URLS, SUBAGENT_PROVIDER_ALIASES, resolveSubagentProvider, isGatewayApiProvider, spawnSubagentTab, spawnSubagentBatch, settleSubagent, cancelSubagent, focusSubagentTab, listActiveSubagents, cancelAllSubagents, getBrowserProviderCooldown, markBrowserProviderFailure, clearBrowserProviderCooldown, listBrowserCooldowns, orderBrowserCandidates, fetchGatewayMetrics, buildBridgeWsUrl, buildBridgeWsSubprotocols, saveBridgeToken, statusObj, pendingApprovals, subagentSessions, EXT_CAPABILITIES, workerTabs, DEFAULT_BROWSER_PREFS, getEffectiveModelPreset, classifyWorkerFailure, inspectAimodeTabUrl, scheduleWorkerIdleClose, closeWorkerTab, runLifecycleWatchdogSweep, setConnected: (v) => { connected = v; }, setCanApprove: (v) => { canApprove = v; }, setWs: (w) => { ws = w; }, setAiProvidersCache: (list) => { aiProvidersCache = list; }, setGatewayUrl: (u) => { gatewayUrl = u; } };"
)(global.chrome, global.WebSocket, ZSGuard);

const { send, failAllPending, resolvePending, handleBridgeMessage, pending, SUBAGENT_PROVIDER_URLS, SUBAGENT_TEMP_URLS, SUBAGENT_PROVIDER_ALIASES, resolveSubagentProvider, isGatewayApiProvider, spawnSubagentTab, spawnSubagentBatch, settleSubagent, cancelSubagent, focusSubagentTab, listActiveSubagents, cancelAllSubagents, getBrowserProviderCooldown, markBrowserProviderFailure, clearBrowserProviderCooldown, listBrowserCooldowns, orderBrowserCandidates, fetchGatewayMetrics, buildBridgeWsUrl, buildBridgeWsSubprotocols, saveBridgeToken, statusObj, pendingApprovals, subagentSessions, EXT_CAPABILITIES, workerTabs, DEFAULT_BROWSER_PREFS, getEffectiveModelPreset, classifyWorkerFailure, inspectAimodeTabUrl, scheduleWorkerIdleClose, closeWorkerTab, runLifecycleWatchdogSweep } = internals;

(async () => {
  // ── 1. Nothing connected: the request never left ─────────────────────────
  // waitForConnection runs for CONNECT_WAIT_MS, so keep this short by using a
  // fast probe type (CONNECT_WAIT_MS is 2500, well inside a test budget).
  {
    const t0 = Date.now();
    const r = await send({ type: "ping" }, 2000);
    ok("unconnected socket reports disconnected", r.ok === false && r.kind === "disconnected");
    ok("unconnected socket is NOT marked sent", r.sent === false);
    ok("the wait is bounded by CONNECT_WAIT_MS", Date.now() - t0 < 6000);
  }

  // ── 2. Frame went out, then the socket died ──────────────────────────────
  // This is the dangerous case: the bridge may already have run the tool.
  {
    const live = { readyState: 1, send: () => { }, close: () => { } };
    internals.setConnected(true);
    internals.setWs(live);
    const p = send({ type: "call_tool", name: "write_file", arguments: { path: "a.txt" } }, 5000);
    // Let send() register the pending entry before failing it.
    await new Promise((r) => setTimeout(r, 10));
    ok("a delivered request is pending", pending.size === 1);
    const [entry] = [...pending.values()];
    ok("the pending entry records that it was sent", entry.sent === true);
    failAllPending("connection lost");
    const r = await p;
    ok("dropped mid-flight reports disconnected", r.kind === "disconnected");
    ok("dropped mid-flight IS marked sent (no blind retry)", r.sent === true);
  }

  // ── 3. ws.send throws: nothing reached the bridge ────────────────────────
  {
    const throwing = {
      readyState: 1,
      send: () => { throw new Error("boom"); },
      close: () => { },
    };
    internals.setConnected(true);
    internals.setWs(throwing);
    const r = await send({ type: "call_tool", name: "list_dir", arguments: {} }, 5000);
    ok("a failed ws.send reports disconnected", r.kind === "disconnected");
    ok("a failed ws.send is NOT marked sent (safe to retry)", r.sent === false);
    ok("the failed entry is cleaned out of pending", pending.size === 0);
  }

  // ── 4. Ping has a real case in the dispatcher ────────────────────────────
  // Before the fix, bg({type:"ping"}) fell through to `default:` and answered
  // {ok:false,error:"unknown message"}, which every caller reads as "bridge
  // down" even though a manual ping answered in 1 ms.
  {
    ok("the dispatcher registered a listener", listeners.length > 0);
    const handler = listeners[0];
    const reply = await new Promise((resolve) => {
      // Bridge is disconnected: the honest answer is ok:false with a kind, NOT
      // an "unknown message" error from the default branch.
      handler({ type: "ping" }, {}, resolve);
      setTimeout(() => resolve({ timedOut: true }), 9000);
    });
    ok("ping is a known message type", !(reply && reply.error === "unknown message"));
    ok("ping answers a structured failure when the bridge is down",
      reply && (reply.ok === true || typeof reply.kind === "string"));
  }

  // -- 5. Subagent provider routing, aliases, batch limits, and cleanup --
  {
    ok("all 13 canonical subagent providers have URLs", Object.keys(SUBAGENT_PROVIDER_URLS).length === 13 && Boolean(SUBAGENT_PROVIDER_URLS.aimode));
    const gpt = resolveSubagentProvider("gpt");
    const lechat = resolveSubagentProvider("lechat");
    const zai = resolveSubagentProvider("z.ai");
    const aim = resolveSubagentProvider("google-ai-mode");
    const carbonAlias = resolveSubagentProvider("carbon");
    ok(
      "aliases normalize to canonical providers including aimode",
      gpt.ok && gpt.provider === "chatgpt" && lechat.provider === "mistral" && zai.provider === "glm" && aim.ok && aim.provider === "aimode" && carbonAlias.provider === "aimode"
    );

    const unknown = resolveSubagentProvider("nonexistent-ai");
    ok("unknown provider returns explicit error with supported list", unknown.ok === false && /Supported providers:/i.test(unknown.error) && /claude/i.test(unknown.error));

    const emptyTask = await spawnSubagentTab({ task: "   " }, {});
    ok("spawnSubagentTab rejects blank task", emptyTask && emptyTask.ok === false);

    const tooMany = await spawnSubagentBatch({ tasks: ["a", "b", "c", "d", "e", "f", "g"] }, {});
    ok("spawnSubagentBatch enforces max parallel cap", tooMany && tooMany.ok === false && /maximum is 6/i.test(tooMany.error));

    let closedTabId = null;
    chrome.tabs.remove = (tabId) => { closedTabId = tabId; return Promise.resolve(); };
    let settledPayload = null;
    const fakeTimer = setTimeout(() => { }, 60000);
    subagentSessions.set("sa_test_1", {
      parentTabId: 10,
      childTabId: 42,
      provider: "claude",
      autoClose: true,
      stage: "running_task",
      resolve: (v) => { settledPayload = v; },
      timer: fakeTimer,
    });
    const handled = settleSubagent("sa_test_1", { ok: true, result: "done" });
    clearTimeout(fakeTimer);
    ok("settleSubagent cleans up session, closes tab when autoClose is true, and resolves", handled === true && !subagentSessions.has("sa_test_1") && closedTabId === 42 && settledPayload && settledPayload.ok === true);

    // Hybrid AI Gateway routing tests.
    internals.setAiProvidersCache([
      { id: "ollama", enabled: true, defaultModel: "llama3.2" },
      { id: "openrouter", enabled: false, defaultModel: "openai/gpt-4o-mini" },
    ]);
    ok("isGatewayApiProvider matches enabled provider, model prefix, and auto", isGatewayApiProvider("ollama") === true && isGatewayApiProvider("ollama/llama3.2") === true && isGatewayApiProvider("auto") === true && isGatewayApiProvider("openrouter") === false && isGatewayApiProvider("claude") === false);

    const sentFrames = [];
    const gwWs = { readyState: 1, send: (data) => sentFrames.push(data), close: () => { } };
    internals.setWs(gwWs);
    internals.setConnected(true);
    const gwPromise = spawnSubagentTab({ task: "Summarize file", provider: "ollama", target_server: "vscode" }, {});
    await new Promise((r) => setTimeout(r, 10));
    const gwReq = JSON.parse(sentFrames[0]);
    ok("spawnSubagentTab dispatches gateway_subagent for enabled API provider", gwReq.type === "gateway_subagent" && gwReq.provider === "ollama" && gwReq.task === "Summarize file");
    resolvePending(gwReq.id, { type: "gateway_subagent_result", id: gwReq.id, ok: true, provider: "ollama", model: "llama3.2", result: "headless-ok" });
    const gwOut = await gwPromise;
    ok("spawnSubagentTab returns headless gateway result", gwOut && gwOut.ok === true && gwOut.via === "gateway" && gwOut.result === "headless-ok");

    // Gateway failure with fallback: false returns error directly without opening a browser tab.
    const gwNoFbPromise = spawnSubagentTab({ task: "Fail no fallback", provider: "ollama", fallback: false }, {});
    await new Promise((r) => setTimeout(r, 10));
    const gwNoFbReq = JSON.parse(sentFrames[1]);
    resolvePending(gwNoFbReq.id, { type: "gateway_subagent_result", id: gwNoFbReq.id, ok: false, error: "503 down", fallback_browser: "claude" });
    const gwNoFbOut = await gwNoFbPromise;
    ok("spawnSubagentTab respects fallback: false on gateway error", gwNoFbOut && gwNoFbOut.ok === false && /503 down/.test(gwNoFbOut.error));

    // Gateway failure with fallback_browser opens the fallback browser tab.
    const origTabsCreate = chrome.tabs.create;
    const origTabsGet = chrome.tabs.get;
    let fallbackTabOpts = null;
    chrome.tabs.create = (opts) => {
      fallbackTabOpts = opts;
      return Promise.resolve({ id: 777 });
    };
    chrome.tabs.get = (_id, cb) => cb && cb({ status: "complete" });
    const gwFbPromise = spawnSubagentTab({ task: "Fallback to browser", provider: "ollama" }, {});
    await new Promise((r) => setTimeout(r, 10));
    const gwFbReq = JSON.parse(sentFrames[2]);
    resolvePending(gwFbReq.id, { type: "gateway_subagent_result", id: gwFbReq.id, ok: false, error: "503 down", fallback_browser: "claude" });
    await new Promise((r) => setTimeout(r, 20));
    const fbSessionEntry = [...subagentSessions.entries()].find(([, s]) => s.provider === "claude");
    if (fbSessionEntry) {
      settleSubagent(fbSessionEntry[0], { ok: true, provider: "claude", result: "browser-fallback-ok" });
    }
    const gwFbOut = await gwFbPromise;
    chrome.tabs.create = origTabsCreate;
    chrome.tabs.get = origTabsGet;
    ok(
      "spawnSubagentTab opens fallback browser tab when gateway fails with fallback_browser",
      Boolean(fallbackTabOpts) && fallbackTabOpts.url === SUBAGENT_PROVIDER_URLS.claude && gwFbOut && gwFbOut.ok === true && gwFbOut.result === "browser-fallback-ok"
    );

    // Bridge browser_chat message bypasses gateway API (force_browser: true) and replies with browser_chat_result.
    let browserChatTabOpts = null;
    chrome.tabs.create = (opts) => {
      browserChatTabOpts = opts;
      return Promise.resolve({ id: 888 });
    };
    chrome.tabs.get = (_id, cb) => cb && cb({ status: "complete" });
    const framesBeforeBrowserChat = sentFrames.length;
    handleBridgeMessage({ type: "browser_chat", id: "bchat_42", provider: "gemini", task: "Reply via browser", timeout: 2000 });
    await new Promise((r) => setTimeout(r, 20));
    const bchatSessionEntry = [...subagentSessions.entries()].find(([, s]) => s.provider === "gemini");
    if (bchatSessionEntry) {
      settleSubagent(bchatSessionEntry[0], { ok: true, provider: "gemini", result: "browser-chat-ok" });
    }
    await new Promise((r) => setTimeout(r, 20));
    chrome.tabs.create = origTabsCreate;
    chrome.tabs.get = origTabsGet;
    const bchatReply = sentFrames.slice(framesBeforeBrowserChat).map((f) => JSON.parse(f)).find((m) => m.type === "browser_chat_result" && m.id === "bchat_42");
    ok(
      "handleBridgeMessage handles browser_chat with force_browser and sends browser_chat_result",
      Boolean(browserChatTabOpts) && browserChatTabOpts.url === SUBAGENT_PROVIDER_URLS.gemini && bchatReply && bchatReply.ok === true && bchatReply.result === "browser-chat-ok"
    );

    // Phase 1: browser-to-browser fallback_providers failover chain.
    const openedUrls = [];
    let nextTabId = 910;
    chrome.tabs.create = (opts) => {
      openedUrls.push(opts.url);
      return Promise.resolve({ id: nextTabId++ });
    };
    chrome.tabs.get = (_id, cb) => cb && cb({ status: "complete" });
    const chainPromise = spawnSubagentTab({
      task: "Failover chain test",
      provider: "claude",
      fallback_providers: ["gemini", "deepseek"],
      timeout_ms: 5000,
    }, {});
    await new Promise((r) => setTimeout(r, 20));
    const firstSess = [...subagentSessions.entries()].find(([, s]) => s.provider === "claude");
    if (firstSess) settleSubagent(firstSess[0], { ok: false, error: "claude rate limited" });
    await new Promise((r) => setTimeout(r, 25));
    const secondSess = [...subagentSessions.entries()].find(([, s]) => s.provider === "gemini");
    if (secondSess) settleSubagent(secondSess[0], { ok: true, provider: "gemini", result: "gemini-saved-the-day" });
    const chainOut = await chainPromise;
    ok(
      "spawnSubagentTab fails over across fallback_providers when primary browser fails",
      chainOut && chainOut.ok === true && chainOut.provider === "gemini" && chainOut.attempts === 2 && chainOut.result === "gemini-saved-the-day" && openedUrls.length === 2
    );

    // Phase 1: heartbeat keeps stall_timeout_ms alive, and stall triggers when silent.
    const origTabsSendMessage = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = (_id, _msg, cb) => {
      if (typeof cb === "function") cb({ ok: true });
      return Promise.resolve({ ok: true });
    };
    const handler = listeners[0];
    const hbPromise = spawnSubagentTab({
      task: "Heartbeat test",
      provider: "gemini",
      timeout_ms: 5000,
      stall_timeout_ms: 160,
    }, {});
    await new Promise((r) => setTimeout(r, 90));
    const hbSess = [...subagentSessions.entries()].find(([, s]) => s.provider === "gemini");
    if (hbSess) {
      handler({ type: "zs-subagent-heartbeat", subagentId: hbSess[0], stage: "streaming" }, {}, () => { });
    }
    await new Promise((r) => setTimeout(r, 90));
    const stillAliveAfterHb = Boolean(hbSess && subagentSessions.has(hbSess[0]));
    const hbOut = await hbPromise;
    chrome.tabs.sendMessage = origTabsSendMessage;
    ok(
      "zs-subagent-heartbeat extends stall_timeout_ms and stalls cleanly once silent",
      stillAliveAfterHb === true && hbOut && hbOut.ok === false && hbOut.stalled === true
    );

    // Phase 1/2: cancelAllSubagents cancels active sessions cleanly.
    const cancelPromise = spawnSubagentTab({ task: "Cancel me", provider: "deepseek", timeout_ms: 5000 }, {});
    await new Promise((r) => setTimeout(r, 20));
    const cancelStats = cancelAllSubagents("User clicked cancel");
    const cancelOut = await cancelPromise;
    ok(
      "cancelAllSubagents cancels active subagent sessions",
      cancelStats && cancelStats.ok === true && cancelStats.cancelled === 1 && cancelOut && cancelOut.ok === false && cancelOut.cancelled === true
    );

    // Live Subagent Monitor: listActiveSubagents, focusSubagentTab, and cancelSubagent per-ID.
    const origTabsUpdate = chrome.tabs.update;
    let focusedTabId = null;
    chrome.tabs.update = (tabId, props) => {
      if (props && props.active) focusedTabId = tabId;
      return Promise.resolve({ id: tabId });
    };
    const saOnePromise = spawnSubagentTab({ task: "Keep me alive", provider: "qwen", timeout_ms: 5000 }, {});
    const saTwoPromise = spawnSubagentTab({ task: "Cancel only me", provider: "deepseek", timeout_ms: 5000 }, {});
    await new Promise((r) => setTimeout(r, 25));
    const listed = listActiveSubagents();
    const qwenMeta = listed.find((x) => x.provider === "qwen");
    const dsMeta = listed.find((x) => x.provider === "deepseek");
    const focusRes = qwenMeta ? await focusSubagentTab(qwenMeta.id) : { ok: false };
    const singleCancel = dsMeta ? cancelSubagent(dsMeta.id, "Cancelled single tab") : { ok: false };
    const saTwoOut = await saTwoPromise;
    const qwenStillRunning = Boolean(qwenMeta && subagentSessions.has(qwenMeta.id));
    if (qwenMeta) settleSubagent(qwenMeta.id, { ok: true, provider: "qwen", result: "qwen-finished" });
    const saOneOut = await saOnePromise;
    chrome.tabs.update = origTabsUpdate;
    chrome.tabs.create = origTabsCreate;
    chrome.tabs.get = origTabsGet;
    ok(
      "listActiveSubagents exposes active sessions with provider, stage, and childTabId",
      listed.length === 2 && Boolean(qwenMeta) && Boolean(dsMeta) && typeof qwenMeta.childTabId === "number"
    );
    ok(
      "focusSubagentTab activates the requested subagent tab",
      focusRes && focusRes.ok === true && focusedTabId === qwenMeta.childTabId
    );
    ok(
      "cancelSubagent cancels only the targeted session while leaving others running",
      singleCancel && singleCancel.ok === true && saTwoOut && saTwoOut.cancelled === true && qwenStillRunning === true && saOneOut && saOneOut.ok === true && saOneOut.result === "qwen-finished"
    );

    // Priority 2: Browser Provider Cooldown & Smart Failover.
    clearBrowserProviderCooldown();
    const cdOpened = [];
    let cdTabId = 950;
    chrome.tabs.create = (opts) => {
      cdOpened.push(opts.url);
      return Promise.resolve({ id: cdTabId++ });
    };
    chrome.tabs.get = (_id, cb) => cb && cb({ status: "complete" });

    // Trigger failure on claude -> enters cooldown, then fails over to deepseek.
    markBrowserProviderFailure("claude", "HTTP 429 rate limit", { cooldownMs: 5000 });
    const cdListBefore = listBrowserCooldowns();
    const smartPromise = spawnSubagentTab({
      task: "Skip cooled primary",
      provider: "claude",
      fallback_providers: ["deepseek"],
      timeout_ms: 5000,
    }, {});
    await new Promise((r) => setTimeout(r, 20));
    const smartSess = [...subagentSessions.entries()].find(([, s]) => s.provider === "deepseek");
    if (smartSess) settleSubagent(smartSess[0], { ok: true, provider: "deepseek", result: "healthy-first" });
    const smartOut = await smartPromise;
    ok(
      "browser cooldown deprioritizes cooled provider so failover picks healthy candidate first",
      cdListBefore.some((c) => c.provider === "claude" && c.remainingMs > 0) && smartOut && smartOut.ok === true && smartOut.provider === "deepseek" && smartOut.attempts === 1 && cdOpened.length === 1 && cdOpened[0] === SUBAGENT_PROVIDER_URLS.deepseek
    );

    // Manual cancellation must NOT put a provider on cooldown.
    clearBrowserProviderCooldown();
    const cancelNoCdPromise = spawnSubagentTab({ task: "Cancelled should not cool", provider: "qwen", timeout_ms: 5000 }, {});
    await new Promise((r) => setTimeout(r, 20));
    const qwenSess = [...subagentSessions.entries()].find(([, s]) => s.provider === "qwen");
    if (qwenSess) cancelSubagent(qwenSess[0], "Manual stop");
    await cancelNoCdPromise;
    ok(
      "manual cancellation does not trigger browser provider cooldown",
      getBrowserProviderCooldown("qwen") === null && listBrowserCooldowns().length === 0
    );

    // Clear cooldown restores normal priority.
    markBrowserProviderFailure("gemini", "stalled", { cooldownMs: 5000, stalled: true });
    const cleared = clearBrowserProviderCooldown("gemini");
    ok(
      "clearBrowserProviderCooldown removes active cooldown cleanly",
      cleared === true && getBrowserProviderCooldown("gemini") === null
    );
    chrome.tabs.create = origTabsCreate;
    chrome.tabs.get = origTabsGet;

    // Priority 3: fetchGatewayMetrics security boundary and /metrics parsing.
    const origFetch = global.fetch;
    internals.setConnected(false);
    internals.setGatewayUrl("http://127.0.0.1:17614/v1");
    const offlineMetrics = await fetchGatewayMetrics();
    ok(
      "fetchGatewayMetrics fails cleanly when bridge is disconnected",
      offlineMetrics && offlineMetrics.ok === false
    );

    internals.setConnected(true);
    internals.setGatewayUrl("https://evil.example.com/v1");
    const blockedMetrics = await fetchGatewayMetrics();
    ok(
      "fetchGatewayMetrics rejects non-localhost gateway hosts",
      blockedMetrics && blockedMetrics.ok === false && /not allowed/i.test(blockedMetrics.error)
    );

    let fetchedUrl = null;
    let fetchedOpts = null;
    global.fetch = async (url, opts) => {
      fetchedUrl = url;
      fetchedOpts = opts;
      return {
        ok: true,
        status: 200,
        json: async () => ({ total_requests: 7, total_rate_limits: 1, tool_cache_hits: 3, tool_cache_misses: 1 }),
      };
    };
    saveBridgeToken("ext-pair-token-42", "ext-approver-99");
    ok(
      "buildBridgeWsUrl never puts credentials in WebSocket query string",
      buildBridgeWsUrl() === "ws://127.0.0.1:17613"
    );
    const subprotos = buildBridgeWsSubprotocols();
    ok(
      "buildBridgeWsSubprotocols prefers approver token over Sec-WebSocket-Protocol",
      Array.isArray(subprotos) && subprotos[0] === "snapgent.v1" && subprotos[1] === "snapgent-auth.ext-approver-99"
    );
    const b64Subprotos = buildBridgeWsSubprotocols("abc+123/=");
    ok(
      "buildBridgeWsSubprotocols encodes non-tchar tokens safely via snapgent-auth-b64",
      Array.isArray(b64Subprotos) && b64Subprotos[1].startsWith("snapgent-auth-b64.")
    );
    // Out-of-DOM approval isolation: pending approvals are hidden from untrusted content tabs,
    // and content tabs cannot submit approval_decision frames.
    handleBridgeMessage({
      type: "approval_request",
      approval_id: "appr-test-1",
      server: "vscode",
      tool: "run_command",
      category: "destructive_tool",
      reason: "High impact",
      args_hash: "deadbeef",
      arguments_preview: '{"command":"echo hi"}',
    });
    ok(
      "pending approvals appear in popup statusObj(false) and are stripped from content tab statusObj(true)",
      statusObj(false).pendingApprovals.length === 1 && statusObj(true).pendingApprovals.length === 0
    );
    const tabApprovalAttempt = await new Promise((resolve) => {
      handler({ type: "approval_decision", approval_id: "appr-test-1", approved: true }, { tab: { id: 99 } }, resolve);
    });
    ok(
      "untrusted web tab cannot submit approval_decision messages",
      tabApprovalAttempt && tabApprovalAttempt.ok === false
    );
    // A command that waits for approval: only the tab that asked hears of it, and
    // that tab can ask for the panel, never answer.
    {
      const told = [];
      const keep = global.chrome.tabs.sendMessage;
      global.chrome.tabs.sendMessage = (id, m) => { if (m && m.type === "zs-approval") told.push([id, m]); return Promise.resolve({ ok: true }); };
      internals.setConnected(true);
      const frames = [];
      internals.setWs({ readyState: 1, send: (raw) => frames.push(JSON.parse(raw)), close: () => { } });
      const answer = new Promise((resolve) => {
        handler({ type: "call_tool", name: "run_command", arguments: { command: "x" }, timeout: 5000 }, { tab: { id: 41, windowId: 3 } }, resolve);
      });
      await new Promise((r) => setTimeout(r, 10));
      const call = frames.find((f) => f.type === "call_tool");
      ok("the bridge is not told which tab asked", call && !("tabId" in call));
      handleBridgeMessage({ type: "tool_approval_required", id: 99999, tool: "run_command" });
      ok("an approval for somebody else's command is not this tab's", told.length === 0);
      handleBridgeMessage({ type: "tool_approval_required", id: call.id, server: "vscode", tool: "run_command", reason: "High impact" });
      ok("the tab whose command waits is told, with nothing but the fact",
        told.length === 1 && told[0][0] === 41 && JSON.stringify(told[0][1]) === '{"type":"zs-approval","waiting":true}');
      handleBridgeMessage({ type: "tool_progress", id: call.id, phase: "start" });
      ok("... and again when the command starts", told.length === 2 && told[1][1].waiting === false);
      handleBridgeMessage({ type: "tool_progress", id: call.id, phase: "end" });
      ok("... once", told.length === 2);
      handleBridgeMessage({ type: "tool_result", id: call.id, ok: true, text: "done" });
      await answer;
      global.chrome.tabs.sendMessage = keep;

      const opened = [];
      const ask = () => {
        let reply; // the panel opens inside the click only: nothing may be awaited first
        const p = new Promise((resolve) => handler({ type: "zs-open-approvals" }, { tab: { id: 41, windowId: 3 } }, (r) => { reply = r; resolve(r); }));
        return { now: opened.length, p };
      };
      internals.setCanApprove(true);
      global.chrome.sidePanel = { open: (o) => { opened.push(o); return Promise.resolve(); } };
      const first = ask();
      ok("the panel opens in the click itself, in the window of that tab", first.now === 1 && JSON.stringify(opened[0]) === '{"windowId":3}');
      ok("... and the page hears that it did", (await first.p).ok === true);
      global.chrome.sidePanel = { open: () => Promise.reject(new Error("no gesture")) };
      ok("a panel that will not open is an answer, not silence", (await ask().p).ok === false);
      delete global.chrome.sidePanel;
      ok("... as is a browser without one", (await ask().p).ok === false);
      internals.setCanApprove(false);
      global.chrome.sidePanel = { open: (o) => { opened.push(o); return Promise.resolve(); } };
      const none = await ask().p;
      ok("when this extension may not approve, the panel stays shut and the page can say where to go",
        none.ok === false && none.kind === "not_approver" && opened.length === 1);
      delete global.chrome.sidePanel;
    }
    // The shortcut: it reaches the page the user looks at, and says nothing else.
    {
      const told = [];
      const keep = global.chrome.tabs.sendMessage;
      global.chrome.tabs.sendMessage = (id, m, o) => { told.push([id, m, o]); return Promise.reject(new Error("no receiver")); };
      ok("the shortcut has a listener", typeof commandHandler === "function");
      if (commandHandler) {
        commandHandler("toggle-bar", { id: 41 });
        commandHandler("toggle-queue", { id: 41 });
        commandHandler("something-else", { id: 41 });
        commandHandler("constructor", { id: 41 });
        commandHandler("toggle-bar", undefined);
      }
      ok("... that tells the tab in front, once for each key, and lives with a page that has no bar",
        JSON.stringify(told) === '[[41,{"type":"zs-toggle-bar"},{"frameId":0}],[41,{"type":"zs-toggle-queue"},{"frameId":0}]]');
      global.chrome.tabs.sendMessage = keep;
      const key = () => new Promise((resolve) => handler({ type: "zs-shortcut" }, { tab: { id: 41 } }, resolve));
      ok("a page can ask which keys are set", (await key()).key === "Alt+Period" && (await key()).queueKey === "Alt+Comma");
      const all = global.chrome.commands.getAll;
      global.chrome.commands.getAll = () => Promise.reject(new Error("x"));
      ok("... and gets an answer when the browser gives none", (await key()).key === "" && (await key()).queueKey === "");
      global.chrome.commands.getAll = all;
    }
    for (const privType of ["restart_mcp", "update_ai_provider", "chat_completion", "add_server", "remove_server", "get_gateway_metrics", "get_gateway_api_key"]) {
      const blocked = await new Promise((resolve) => {
        handler({ type: privType }, { tab: { id: 99 } }, resolve);
      });
      ok(
        `untrusted web tab blocked from calling privileged '${privType}'`,
        blocked && blocked.ok === false && /Restricted/i.test(blocked.error || "")
      );
    }
    // What "My files" changed: for the popup, never for a page.
    {
      const frames = [];
      internals.setConnected(true);
      internals.setWs({ readyState: 1, send: (raw) => frames.push(JSON.parse(raw)), close: () => { } });
      for (const type of ["file_changes", "undo_file_change", "empty_file_history"]) {
        const blocked = await new Promise((resolve) => handler({ type, change: "x" }, { tab: { id: 99 } }, resolve));
        ok(`a web page cannot send '${type}'`, blocked && blocked.ok === false && frames.length === 0);
      }
      const answer = new Promise((resolve) => handler({ type: "undo_file_change", change: "c1" }, {}, resolve));
      await new Promise((r) => setTimeout(r, 10));
      ok("the popup's Undo reaches the bridge", frames.length === 1 && frames[0].type === "undo_file_change" && frames[0].change === "c1");
      handleBridgeMessage({ type: "file_changes", id: frames[0].id, ok: true, changes: [{ id: "c2" }], bytes: 5, days: 30 });
      const got = await answer;
      ok("... and the list comes back", got.ok === true && got.changes[0].id === "c2" && got.bytes === 5 && got.days === 30);
      const before = statusObj(false).fileTick;
      handleBridgeMessage({ type: "tool_progress", id: 1, phase: "end", server: "vscode" });
      ok("work on another target is no news for the card", statusObj(false).fileTick === before);
      handleBridgeMessage({ type: "tool_progress", id: 1, phase: "end", server: "files" });
      ok("a finished command on My files is", statusObj(false).fileTick === before + 1 && !("fileTick" in statusObj(true)));
    }
    const gwKeyResp = await new Promise((resolve) => {
      handler({ type: "get_gateway_api_key" }, {}, resolve);
    });
    ok(
      "privileged popup gets gateway API key via get_gateway_api_key",
      gwKeyResp && gwKeyResp.ok === true && gwKeyResp.token === "ext-pair-token-42"
    );
    const popupHtml = fs.readFileSync(__dirname + "/popup.html", "utf8");
    ok("popup.html exposes copy-gateway-key-btn", popupHtml.includes('id="copy-gateway-key-btn"'));
    handleBridgeMessage({ type: "approval_resolved", approval_id: "appr-test-1", approved: false });
    ok(
      "approval_resolved dismisses pending approval cleanly",
      pendingApprovals.size === 0
    );
    const mainJsSrc = fs.readFileSync(__dirname + "/core/main.js", "utf8");
    ok("core/main.js no longer uses blocking window.confirm()", !/window\.confirm\s*\(/.test(mainJsSrc));
    internals.setGatewayUrl("http://127.0.0.1:17614/v1");
    const okMetrics = await fetchGatewayMetrics();
    global.fetch = origFetch;
    internals.setGatewayUrl(null);
    saveBridgeToken("", "");
    ok(
      "fetchGatewayMetrics resolves /metrics on localhost with Bearer token and returns parsed payload",
      fetchedUrl === "http://127.0.0.1:17614/metrics"
      && fetchedOpts && fetchedOpts.headers && fetchedOpts.headers.Authorization === "Bearer ext-pair-token-42"
      && okMetrics && okMetrics.ok === true && okMetrics.metrics && okMetrics.metrics.total_requests === 7
    );

    // Priority 4: zs-subagent-progress live relay to parentTabId.
    {
      const parentTabId = 777;
      const progressEvents = [];
      const prevSendMessage = chrome.tabs.sendMessage;
      const prevCreate = chrome.tabs.create;
      const prevGet = chrome.tabs.get;
      let nextTabId = 880;
      chrome.tabs.create = async () => ({ id: nextTabId++ });
      chrome.tabs.get = (id, cb) => {
        const tab = { id, status: "complete" };
        if (typeof cb === "function") cb(tab);
        return Promise.resolve(tab);
      };
      chrome.tabs.sendMessage = (tabId, payload, cb) => {
        if (tabId === parentTabId && payload && payload.type === "zs-subagent-progress") {
          progressEvents.push(payload);
          if (typeof cb === "function") cb({ ok: true });
          return Promise.resolve({ ok: true });
        }
        if (payload && payload.type === "zs-subagent-start") {
          const res = { ok: true, provider: "gemini" };
          if (typeof cb === "function") cb(res);
          return Promise.resolve(res);
        }
        if (typeof cb === "function") cb({ ok: true });
        return prevSendMessage ? prevSendMessage(tabId, payload, cb) : Promise.resolve({ ok: true });
      };
      try {
        const browserProgPromise = spawnSubagentTab(
          { task: "Progress relay browser check", provider: "gemini", timeout_ms: 5000 },
          { tab: { id: parentTabId } }
        );
        await new Promise((r) => setTimeout(r, 25));
        const activeEntry = [...subagentSessions.entries()].find(([, s]) => s.parentTabId === parentTabId);
        const activeId = activeEntry ? activeEntry[0] : null;
        if (activeId) {
          await new Promise((resolve) => {
            handler({ type: "zs-subagent-heartbeat", subagentId: activeId, stage: "streaming_reply", detail: "42 tokens" }, {}, resolve);
          });
          settleSubagent(activeId, { ok: true, provider: "gemini", result: "ok" });
        }
        await browserProgPromise;
        const stages = progressEvents.map((e) => e.stage);
        const hasLifecycle = ["creating_tab", "loading_tab", "handshaking_content_script", "running_task", "streaming_reply", "done"]
          .every((s) => stages.includes(s));
        const hbEv = progressEvents.find((e) => e.stage === "streaming_reply");
        ok(
          "browser subagent relays zs-subagent-progress stages, heartbeat detail, and done to parentTabId",
          hasLifecycle && hbEv && hbEv.detail === "42 tokens" && progressEvents[progressEvents.length - 1].status === "done"
        );

        // Gateway path progress relay.
        progressEvents.length = 0;
        internals.setConnected(true);
        internals.setAiProvidersCache([{ id: "openai", enabled: true }]);
        internals.setWs({
          readyState: 1,
          send(raw) {
            const parsed = JSON.parse(raw);
            setTimeout(() => {
              const entry = pending.get(parsed.id);
              if (entry) {
                pending.delete(parsed.id);
                clearTimeout(entry.timer);
                entry.resolve({ ok: true, provider: "openai", model: "gpt-4o-mini", result: "gw-ok" });
              }
            }, 5);
          },
        });
        const gwProgRes = await spawnSubagentTab(
          { task: "Progress relay gateway check", provider: "openai", model: "gpt-4o-mini", timeout_ms: 5000 },
          { tab: { id: parentTabId } }
        );
        ok(
          "gateway subagent relays gateway_request and done progress events to parentTabId",
          gwProgRes && gwProgRes.ok === true
          && progressEvents.some((e) => e.via === "gateway" && e.stage === "gateway_request" && e.status === "running")
          && progressEvents.some((e) => e.via === "gateway" && e.stage === "done" && e.status === "done")
        );
      } finally {
        chrome.tabs.sendMessage = prevSendMessage;
        chrome.tabs.create = prevCreate;
        chrome.tabs.get = prevGet;
      }
    }

    // Capability advertisement + browser_chat pure-inference forwarding.
    ok(
      "EXT_CAPABILITIES includes browser_chat_pure_inference and subagent_editor_wait",
      Array.isArray(EXT_CAPABILITIES)
      && EXT_CAPABILITIES.includes("browser_chat_pure_inference")
      && EXT_CAPABILITIES.includes("subagent_editor_wait")
    );
    {
      const prevSendMessage = chrome.tabs.sendMessage;
      const prevCreate = chrome.tabs.create;
      const prevGet = chrome.tabs.get;
      const prevRemove = chrome.tabs.remove;
      let startPayload = null;
      let wsResult = null;
      let removedTabId = null;
      let bTabId = 980;
      chrome.tabs.create = async () => ({ id: bTabId++ });
      chrome.tabs.get = (id, cb) => {
        const tab = { id, status: "complete" };
        if (typeof cb === "function") cb(tab);
        return Promise.resolve(tab);
      };
      chrome.tabs.remove = (id) => {
        removedTabId = id;
        return Promise.resolve();
      };
      chrome.tabs.sendMessage = (_tabId, payload, cb) => {
        if (payload && payload.type === "zs-subagent-start") {
          startPayload = payload;
          const res = { ok: true, provider: "claude" };
          if (typeof cb === "function") cb(res);
          return Promise.resolve(res);
        }
        if (typeof cb === "function") cb({ ok: true });
        return Promise.resolve({ ok: true });
      };
      internals.setConnected(true);
      internals.setAiProvidersCache([]);
      internals.setWs({
        readyState: 1,
        send(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.type === "browser_chat_result") wsResult = parsed;
        },
      });
      try {
        handleBridgeMessage({
          type: "browser_chat",
          id: "bchat-pure-1",
          provider: "claude",
          task: "Pure check",
          timeout: 5000,
        });
        await new Promise((r) => setTimeout(r, 25));
        const sess = startPayload && startPayload.subagentId ? subagentSessions.get(startPayload.subagentId) : null;
        if (startPayload && startPayload.subagentId) {
          settleSubagent(startPayload.subagentId, { ok: true, provider: "claude", result: "pure-ok" });
          await new Promise((r) => setTimeout(r, 15));
        }
        ok(
          "browser_chat forwards allow_tools:false and auto_close:true and returns browser_chat_result",
          !!startPayload
          && startPayload.allowTools === false
          && !!sess && sess.autoClose === true
          && removedTabId === 980
          && wsResult && wsResult.ok === true && wsResult.id === "bchat-pure-1" && wsResult.result === "pure-ok"
        );
      } finally {
        chrome.tabs.sendMessage = prevSendMessage;
        chrome.tabs.create = prevCreate;
        chrome.tabs.get = prevGet;
        chrome.tabs.remove = prevRemove;
      }
    }

    // Phase 4: EXT_CAPABILITIES, privileged browser prefs, worker-tab pool reuse, queue serialization, and browser_chat_cancel.
    {
      ok(
        "EXT_CAPABILITIES advertises temporary_worker_pool, model_picker, and aimode_provider",
        EXT_CAPABILITIES.includes("temporary_worker_pool")
        && EXT_CAPABILITIES.includes("model_picker")
        && EXT_CAPABILITIES.includes("aimode_provider")
      );

      const handler = listeners[0];
      for (const privPref of ["get_browser_prefs", "set_browser_prefs"]) {
        const blocked = await new Promise((resolve) => {
          handler({ type: privPref }, { tab: { id: 99 } }, resolve);
        });
        ok(
          `untrusted web tab blocked from calling '${privPref}'`,
          blocked && blocked.ok === false && /Restricted/i.test(blocked.error || "")
        );
      }

      const initPrefs = await new Promise((resolve) => handler({ type: "get_browser_prefs" }, {}, resolve));
      ok(
        "get_browser_prefs returns default aimode/4-Carbon and temporaryPool=true",
        initPrefs && initPrefs.ok === true
        && initPrefs.prefs.temporaryPool === true
        && initPrefs.prefs.defaultProvider === "aimode"
        && initPrefs.prefs.providerPresets.aimode.model === "4 Carbon"
      );

      const savedPrefs = await new Promise((resolve) => handler({
        type: "set_browser_prefs",
        prefs: {
          temporaryPool: true,
          defaultProvider: "gemini",
          providerPresets: { gemini: { model: "4 Argon", thinking: "high" } },
        },
      }, {}, resolve));
      const effectivePreset = getEffectiveModelPreset("gemini", "", "");
      ok(
        "set_browser_prefs updates default model preset and thinking level",
        savedPrefs && savedPrefs.ok === true
        && effectivePreset.modelPreset === "4 Argon"
        && effectivePreset.thinkingLevel === "high"
      );
      await new Promise((resolve) => handler({ type: "set_browser_prefs", prefs: DEFAULT_BROWSER_PREFS }, {}, resolve));

      const prevSendMessage = chrome.tabs.sendMessage;
      const prevCreate = chrome.tabs.create;
      const prevGet = chrome.tabs.get;
      const prevRemove = chrome.tabs.remove;
      let createCount = 0;
      let createdUrls = [];
      let resetCount = 0;
      let abortSent = false;
      const starts = [];
      const wsResults = [];
      let nextWorkerId = 1200;

      chrome.tabs.create = async (opts) => {
        createCount++;
        createdUrls.push(opts && opts.url);
        return { id: nextWorkerId++ };
      };
      chrome.tabs.get = (id, cb) => {
        const tab = { id, status: "complete" };
        if (typeof cb === "function") cb(tab);
        return Promise.resolve(tab);
      };
      chrome.tabs.remove = () => Promise.resolve();
      chrome.tabs.sendMessage = (_tabId, payload, cb) => {
        if (payload && payload.type === "zs-subagent-abort") {
          abortSent = true;
          const res = { ok: true };
          if (typeof cb === "function") cb(res);
          return Promise.resolve(res);
        }
        if (payload && payload.type === "zs-worker-reset") {
          resetCount++;
          const res = { ok: true };
          if (typeof cb === "function") cb(res);
          return Promise.resolve(res);
        }
        if (payload && payload.type === "zs-subagent-start") {
          starts.push(payload);
          const res = { ok: true, provider: "claude" };
          if (typeof cb === "function") cb(res);
          return Promise.resolve(res);
        }
        if (typeof cb === "function") cb({ ok: true });
        return Promise.resolve({ ok: true });
      };
      internals.setConnected(true);
      internals.setAiProvidersCache([]);
      internals.setWs({
        readyState: 1,
        send(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.type === "browser_chat_result") wsResults.push(parsed);
        },
      });
      try {
        // Two concurrent pooled browser_chat requests to the SAME provider serialize and reuse 1 tab.
        handleBridgeMessage({
          type: "browser_chat",
          id: "pool-1",
          provider: "claude",
          task: "First turn",
          reuse_worker: true,
          model_preset: "custom-model",
          timeout: 5000,
        });
        handleBridgeMessage({
          type: "browser_chat",
          id: "pool-2",
          provider: "claude",
          task: "Second turn",
          reuse_worker: true,
          timeout: 5000,
        });
        await new Promise((r) => setTimeout(r, 35));
        const startedBeforeSettle = starts.length;
        const firstId = starts[0] && starts[0].subagentId;
        if (firstId) settleSubagent(firstId, { ok: true, provider: "claude", result: "turn-1-ok" });
        await new Promise((r) => setTimeout(r, 35));
        const secondId = starts[1] && starts[1].subagentId;
        if (secondId) settleSubagent(secondId, { ok: true, provider: "claude", result: "turn-2-ok" });
        await new Promise((r) => setTimeout(r, 25));

        ok(
          "pooled browser_chat defaults temporary URL, serializes concurrent turns, and reuses 1 tab via zs-worker-reset",
          createCount === 1
          && createdUrls[0] === SUBAGENT_TEMP_URLS.claude
          && startedBeforeSettle === 1
          && starts.length === 2
          && starts[0].modelPreset === "custom-model"
          && resetCount === 1
          && wsResults.some((r) => r.id === "pool-1" && r.ok === true && r.result === "turn-1-ok")
          && wsResults.some((r) => r.id === "pool-2" && r.ok === true && r.result === "turn-2-ok")
        );

        // A worker tab that refuses the reset (it is hidden) is loaded again in the same tab.
        const prevUpdate = chrome.tabs.update;
        const answerAll = chrome.tabs.sendMessage;
        const loads = [];
        chrome.tabs.update = async (id, props) => { if (props && props.url) loads.push({ id, url: props.url }); return { id, status: "complete" }; };
        chrome.tabs.sendMessage = (tabId, payload, cb) => {
          if (!payload || payload.type !== "zs-worker-reset") return answerAll(tabId, payload, cb);
          cb({ ok: false });
          return Promise.resolve({ ok: false });
        };
        handleBridgeMessage({ type: "browser_chat", id: "pool-hidden", provider: "claude", task: "Hidden turn", reuse_worker: true, timeout: 5000 });
        await new Promise((r) => setTimeout(r, 60));
        const hiddenTurn = starts.find((s) => s.task === "Hidden turn");
        if (hiddenTurn) settleSubagent(hiddenTurn.subagentId, { ok: true, provider: "claude", result: "hidden-ok" });
        await new Promise((r) => setTimeout(r, 25));
        chrome.tabs.update = prevUpdate;
        chrome.tabs.sendMessage = answerAll;
        ok(
          "a worker tab that refuses its reset is loaded again instead of opening another tab",
          createCount === 1 && loads.length === 1 && loads[0].url === SUBAGENT_TEMP_URLS.claude
          && wsResults.some((r) => r.id === "pool-hidden" && r.ok === true && r.result === "hidden-ok")
        );

        // browser_chat_cancel aborts active pooled session cleanly.
        abortSent = false;
        handleBridgeMessage({
          type: "browser_chat",
          id: "pool-cancel-1",
          provider: "claude",
          task: "Abort me",
          reuse_worker: true,
          timeout: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        handleBridgeMessage({ type: "browser_chat_cancel", id: "pool-cancel-1", reason: "gateway_timeout" });
        await new Promise((r) => setTimeout(r, 25));
        const cancelRes = wsResults.find((r) => r.id === "pool-cancel-1");
        ok(
          "browser_chat_cancel aborts active pooled request and emits cancelled browser_chat_result",
          abortSent === true && Boolean(cancelRes) && cancelRes.ok === false && cancelRes.cancelled === true
        );
      } finally {
        for (const [prov, ent] of workerTabs.entries()) {
          if (ent && ent.idleTimer) clearTimeout(ent.idleTimer);
          workerTabs.delete(prov);
        }
        chrome.tabs.sendMessage = prevSendMessage;
        chrome.tabs.create = prevCreate;
        chrome.tabs.get = prevGet;
        chrome.tabs.remove = prevRemove;
      }
    }

    // Phase 5 (F4-bg): MV3 chrome.alarms fallback, alarm-backed timeout/stall/idle, tab.discarded, aimode mtid & /sorry, and fast-fail policies.
    {
      // 1. chrome.alarms-absent & chrome.storage.session-absent fallback in a clean second sandbox.
      const noAlarmListeners = [];
      const noAlarmLocalStore = {};
      const noAlarmRemoved = [];
      const noAlarmChrome = {
        runtime: {
          onMessage: { addListener: (fn) => noAlarmListeners.push(fn) },
          onStartup: noEvent,
          onInstalled: noEvent,
          sendMessage: () => Promise.resolve(),
        },
        tabs: {
          query: (_f, cb) => cb && cb([]),
          sendMessage: (_id, payload, cb) => {
            const res = payload && payload.type === "zs-subagent-start" ? { ok: true, provider: "claude" } : { ok: true };
            if (typeof cb === "function") cb(res);
            return Promise.resolve(res);
          },
          get: (id, cb) => {
            const tab = { id, status: "complete", discarded: false };
            if (typeof cb === "function") cb(tab);
            return Promise.resolve(tab);
          },
          create: async () => ({ id: 3100 }),
          update: () => Promise.resolve({}),
          remove: (id) => {
            noAlarmRemoved.push(id);
            return Promise.resolve();
          },
          onRemoved: noEvent,
          onUpdated: noEvent,
        },
        storage: {
          local: {
            get: (_k, cb) => cb && cb({ ...noAlarmLocalStore }),
            set: (obj) => Object.assign(noAlarmLocalStore, obj || {}),
          },
        },
      };
      let noAlarmErr = null;
      let noAlarmMod = null;
      try {
        noAlarmMod = new Function(
          "chrome",
          "WebSocket",
          "ZSGuard",
          src + "\n; return { spawnSubagentTab, settleSubagent, scheduleWorkerIdleClose, closeWorkerTab, runLifecycleWatchdogSweep, subagentSessions, workerTabs };"
        )(noAlarmChrome, global.WebSocket, ZSGuard);
      } catch (e) {
        noAlarmErr = e;
      }
      ok("F4-bg: background.js boots cleanly when chrome.alarms and chrome.storage.session are undefined", noAlarmErr === null && Boolean(noAlarmMod));
      if (noAlarmMod) {
        const p = noAlarmMod.spawnSubagentTab({
          provider: "claude",
          task: "No alarms fallback check",
          reuse_worker: true,
          timeout_ms: 5000,
          stall_timeout_ms: 1500,
        });
        await new Promise((r) => setTimeout(r, 25));
        const activeId = [...noAlarmMod.subagentSessions.keys()][0];
        const persistedBefore = Array.isArray(noAlarmLocalStore.zs_active_subagent_tabs) && noAlarmLocalStore.zs_active_subagent_tabs.includes(3100);
        noAlarmMod.settleSubagent(activeId, { ok: true, provider: "claude", result: "fallback-ok" });
        const res = await p;
        noAlarmMod.runLifecycleWatchdogSweep(Date.now() + 600000);
        ok(
          "F4-bg: alarms-absent sandbox completes pooled turn, persists session tab IDs to storage.local, and sweeps idle worker tab",
          res && res.ok === true
          && res.result === "fallback-ok"
          && persistedBefore
          && !noAlarmMod.workerTabs.has("claude")
          && noAlarmRemoved.includes(3100)
        );
      }
    }

    {
      // 2. chrome.alarms-backed timeout, stall (stale vs current alarm), and worker idle close.
      const prevSendMessage = chrome.tabs.sendMessage;
      const prevCreate = chrome.tabs.create;
      const prevGet = chrome.tabs.get;
      const prevRemove = chrome.tabs.remove;
      const prevUpdate = chrome.tabs.update;
      let nextTab = 4000;
      const removedIds = [];
      const tabUpdates = [];
      chrome.tabs.create = async () => ({ id: nextTab++ });
      chrome.tabs.get = (id, cb) => {
        const tab = { id, status: "complete", discarded: false };
        if (typeof cb === "function") cb(tab);
        return Promise.resolve(tab);
      };
      chrome.tabs.update = (id, props, cb) => {
        tabUpdates.push({ id, props });
        const res = { id, ...props };
        if (typeof cb === "function") cb(res);
        return Promise.resolve(res);
      };
      chrome.tabs.remove = (id) => {
        removedIds.push(id);
        return Promise.resolve();
      };
      chrome.tabs.sendMessage = (_id, payload, cb) => {
        const res = payload && payload.type === "zs-subagent-start" ? { ok: true, provider: "claude" } : { ok: true };
        if (typeof cb === "function") cb(res);
        return Promise.resolve(res);
      };

      try {
        alarmsCreated.length = 0;
        alarmsCleared.length = 0;
        const p1 = spawnSubagentTab({
          provider: "claude",
          task: "Alarm timeout test",
          reuse_worker: true,
          timeout_ms: 8000,
          stall_timeout_ms: 3000,
        });
        await new Promise((r) => setTimeout(r, 25));
        const sa1 = [...subagentSessions.keys()][0];
        const createdTimeoutAlarm = alarmsCreated.some((a) => a.name === `zs-subagent-timeout:${sa1}`);
        const createdStallAlarm = alarmsCreated.some((a) => a.name === `zs-subagent-stall:${sa1}`);
        chrome.alarms.onAlarm.dispatch({ name: `zs-subagent-timeout:${sa1}` });
        const r1 = await p1;
        const clearedOnTimeout = alarmsCleared.includes(`zs-subagent-timeout:${sa1}`)
          && alarmsCleared.includes(`zs-subagent-stall:${sa1}`);
        const createdIdleAlarm = alarmsCreated.some((a) => a.name === "zs-worker-idle:claude");
        ok(
          "F4-bg: chrome.alarms schedules timeout/stall/idle alarms and onAlarm timeout settles session cleanly",
          createdTimeoutAlarm && createdStallAlarm && clearedOnTimeout && createdIdleAlarm
          && r1 && r1.ok === false && r1.timed_out === true
        );

        // Heartbeat updates stallDeadlineAt; stale alarm does NOT stall, current alarm DOES stall.
        alarmsCleared.length = 0;
        alarmsCreated.length = 0;
        const p2 = spawnSubagentTab({
          provider: "claude",
          task: "Alarm stall test",
          reuse_worker: true,
          timeout_ms: 8000,
          stall_timeout_ms: 2000,
        });
        await new Promise((r) => setTimeout(r, 25));
        const sa2 = [...subagentSessions.keys()][0];
        const clearedIdleOnReuse = alarmsCleared.includes("zs-worker-idle:claude");
        const initialStallWhen = alarmsCreated.find((a) => a.name === `zs-subagent-stall:${sa2}`).info.when;
        await new Promise((r) => setTimeout(r, 15));
        const handler = listeners[0];
        await new Promise((resolve) => handler({ type: "zs-subagent-heartbeat", subagentId: sa2, stage: "streaming_reply" }, {}, resolve));
        // Dispatch stale alarm with exact initial scheduledTime after a sub-50ms (+15ms) heartbeat.
        chrome.alarms.onAlarm.dispatch({ name: `zs-subagent-stall:${sa2}`, scheduledTime: initialStallWhen });
        const stillRunningAfterRealisticStale = subagentSessions.has(sa2);
        // Dispatch alarm with missing scheduledTime before stallDeadlineAt; must NOT kill active turn.
        chrome.alarms.onAlarm.dispatch({ name: `zs-subagent-stall:${sa2}` });
        const stillRunningAfterNoSchedTime = subagentSessions.has(sa2);
        // Dispatch current alarm at updated scheduledTime.
        const updatedStallWhen = alarmsCreated.filter((a) => a.name === `zs-subagent-stall:${sa2}`).pop().info.when;
        chrome.alarms.onAlarm.dispatch({ name: `zs-subagent-stall:${sa2}`, scheduledTime: updatedStallWhen });
        const r2 = await p2;
        // Dispatch idle alarm with missing scheduledTime before idleDeadlineAt; must NOT close tab early.
        chrome.alarms.onAlarm.dispatch({ name: "zs-worker-idle:claude" });
        const tabSurvivedEarlyNoSchedIdle = workerTabs.has("claude");
        const currentIdleWhen = alarmsCreated.filter((a) => a.name === "zs-worker-idle:claude").pop().info.when;
        chrome.alarms.onAlarm.dispatch({ name: "zs-worker-idle:claude", scheduledTime: currentIdleWhen });
        ok(
          "F4-bg: heartbeat guards realistic/no-schedTime stale stall alarms, current stall alarm settles, and idle alarm guards early firing before closing worker tab",
          clearedIdleOnReuse
          && stillRunningAfterRealisticStale
          && stillRunningAfterNoSchedTime
          && tabSurvivedEarlyNoSchedIdle
          && r2 && r2.ok === false && r2.stalled === true
          && !workerTabs.has("claude")
          && removedIds.includes(4000)
          && tabUpdates.some((u) => u.id === 4000 && u.props && u.props.autoDiscardable === false)
        );
        clearBrowserProviderCooldown("claude");

        // Stale zs-worker-idle:<provider> alarm within <50ms of Turn 2 reuse must NOT close worker tab.
        alarmsCreated.length = 0;
        const pIdle1 = spawnSubagentTab({
          provider: "claude",
          task: "Idle alarm Turn 1",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 20));
        const idleSa1 = [...subagentSessions.keys()][0];
        settleSubagent(idleSa1, { ok: true, provider: "claude", result: "t1-ok" });
        await pIdle1;
        const idleWhen1 = alarmsCreated.filter((a) => a.name === "zs-worker-idle:claude").pop().info.when;
        await new Promise((r) => setTimeout(r, 15));
        const pIdle2 = spawnSubagentTab({
          provider: "claude",
          task: "Idle alarm Turn 2",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 15));
        const idleSa2 = [...subagentSessions.keys()][0];
        settleSubagent(idleSa2, { ok: true, provider: "claude", result: "t2-ok" });
        await pIdle2;
        const idleWhen2 = alarmsCreated.filter((a) => a.name === "zs-worker-idle:claude").pop().info.when;
        chrome.alarms.onAlarm.dispatch({ name: "zs-worker-idle:claude", scheduledTime: idleWhen1 });
        const survivedStaleIdle = workerTabs.has("claude");
        chrome.alarms.onAlarm.dispatch({ name: "zs-worker-idle:claude", scheduledTime: idleWhen2 });
        const closedOnCurrentIdle = !workerTabs.has("claude");
        ok(
          "F4-bg: stale zs-worker-idle alarm within <50ms of Turn 2 reuse is ignored/rescheduled without closing pooled tab",
          idleWhen2 > idleWhen1 && survivedStaleIdle && closedOnCurrentIdle
        );
        clearBrowserProviderCooldown("claude");
      } finally {
        for (const [prov, ent] of workerTabs.entries()) {
          if (ent && ent.idleTimer) clearTimeout(ent.idleTimer);
          workerTabs.delete(prov);
        }
        chrome.tabs.sendMessage = prevSendMessage;
        chrome.tabs.create = prevCreate;
        chrome.tabs.get = prevGet;
        chrome.tabs.remove = prevRemove;
        chrome.tabs.update = prevUpdate;
      }
    }

    {
      // 3. tab.discarded pre-turn recovery & mid-turn fast-fail + aimode mtid expiry & /sorry + 7 fast-fail error codes.
      const prevSendMessage = chrome.tabs.sendMessage;
      const prevCreate = chrome.tabs.create;
      const prevGet = chrome.tabs.get;
      const prevRemove = chrome.tabs.remove;
      const prevUpdate = chrome.tabs.update;
      let nextAiTab = 5100;
      const tabStateMap = new Map();
      const removedTabs = [];
      const abortsSent = [];
      const wsResults = [];
      let resetShouldFail = false;

      chrome.tabs.create = async (opts) => {
        const id = nextAiTab++;
        tabStateMap.set(id, { id, status: "complete", discarded: false, url: (opts && opts.url) || "https://www.google.com/ai" });
        return { id };
      };
      chrome.tabs.get = (id, cb) => {
        const tab = tabStateMap.get(id) || { id, status: "complete", discarded: false };
        if (typeof cb === "function") cb(tab);
        return Promise.resolve(tab);
      };
      chrome.tabs.update = (id, props, cb) => {
        const cur = tabStateMap.get(id) || { id, status: "complete", discarded: false };
        if (props && typeof props.url === "string") cur.url = props.url;
        tabStateMap.set(id, cur);
        if (typeof cb === "function") cb(cur);
        return Promise.resolve(cur);
      };
      chrome.tabs.remove = (id) => {
        removedTabs.push(id);
        tabStateMap.delete(id);
        return Promise.resolve();
      };
      chrome.tabs.sendMessage = (tabId, payload, cb) => {
        if (payload && payload.type === "zs-subagent-abort") {
          abortsSent.push(tabId);
          const r = { ok: true };
          if (typeof cb === "function") cb(r);
          return Promise.resolve(r);
        }
        if (payload && payload.type === "zs-worker-reset") {
          const r = resetShouldFail ? { ok: false, error: "reset failed" } : { ok: true };
          if (typeof cb === "function") cb(r);
          return Promise.resolve(r);
        }
        if (payload && payload.type === "zs-subagent-start") {
          const r = { ok: true, provider: "aimode" };
          if (typeof cb === "function") cb(r);
          return Promise.resolve(r);
        }
        if (typeof cb === "function") cb({ ok: true });
        return Promise.resolve({ ok: true });
      };
      internals.setConnected(true);
      internals.setAiProvidersCache([]);
      internals.setWs({
        readyState: 1,
        send(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.type === "browser_chat_result") wsResults.push(parsed);
        },
      });

      try {
        clearBrowserProviderCooldown();
        // 3a. Pre-turn discarded pooled tab recovers transparently with fresh tab.
        tabStateMap.set(5099, { id: 5099, status: "complete", discarded: true, url: "https://www.google.com/search?udm=50&mtid=stale" });
        workerTabs.set("aimode", { tabId: 5099, windowId: null, url: "https://www.google.com/ai", busy: false, temporary: true, lastUsedAt: Date.now(), idleTimer: null });
        const recoverPromise = spawnSubagentTab({
          provider: "aimode",
          task: "Recover pre-turn discarded tab",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        const recSessId = [...subagentSessions.keys()][0];
        const recSess = subagentSessions.get(recSessId);
        settleSubagent(recSessId, { ok: true, provider: "aimode", result: "recovered-ok" });
        const recRes = await recoverPromise;
        ok(
          "F4-bg: pre-turn discarded pooled tab is evicted and replaced transparently",
          removedTabs.includes(5099)
          && recSess && recSess.childTabId === 5100
          && recRes && recRes.ok === true && recRes.result === "recovered-ok"
          && getBrowserProviderCooldown("aimode") === null
        );

        // 3b. Mid-turn tab.discarded fast-fails with tab_discarded, skips abort, evicts tab, 0 cooldown.
        abortsSent.length = 0;
        const midDiscardPromise = spawnSubagentTab({
          provider: "aimode",
          task: "Mid-turn discard",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        tabStateMap.get(5100).discarded = true;
        chrome.tabs.onUpdated.dispatch(5100, { discarded: true }, { id: 5100, discarded: true });
        const midDiscardRes = await midDiscardPromise;
        ok(
          "F4-bg: mid-turn tab.discarded fast-fails with tab_discarded, skips abort, evicts tab, 0 cooldown",
          midDiscardRes && midDiscardRes.ok === false
          && midDiscardRes.error_code === "tab_discarded"
          && midDiscardRes.fast_failed === true
          && !abortsSent.includes(5100)
          && !workerTabs.has("aimode")
          && removedTabs.includes(5100)
          && getBrowserProviderCooldown("aimode") === null
        );

        // 3c. aimode mtid-expiry: Turn 0 without mtid= does NOT false-trip; post-sawMtid loss fast-fails with mtid_expired.
        const mtidPromise = spawnSubagentTab({
          provider: "aimode",
          task: "Turn 0 mint then expire",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        const mtidSaId = [...subagentSessions.keys()][0];
        const mtidTabId = subagentSessions.get(mtidSaId).childTabId;
        // Turn 0 navigation without mtid= must NOT trip.
        chrome.tabs.onUpdated.dispatch(mtidTabId, { url: "https://www.google.com/search?udm=50&aep=11", status: "complete" }, { id: mtidTabId, url: "https://www.google.com/search?udm=50&aep=11", status: "complete" });
        const survivedTurn0 = subagentSessions.has(mtidSaId);
        // Minted mtid latches sawMtid = true.
        chrome.tabs.onUpdated.dispatch(mtidTabId, { url: "https://www.google.com/search?udm=50&mtid=abc123", status: "complete" }, { id: mtidTabId, url: "https://www.google.com/search?udm=50&mtid=abc123", status: "complete" });
        const survivedMinted = subagentSessions.has(mtidSaId) && subagentSessions.get(mtidSaId).sawMtid === true;
        // Subsequent reversion to /ai triggers mtid_expired.
        chrome.tabs.onUpdated.dispatch(mtidTabId, { url: "https://www.google.com/ai", status: "complete" }, { id: mtidTabId, url: "https://www.google.com/ai", status: "complete" });
        const mtidRes = await mtidPromise;
        ok(
          "F4-bg: aimode Turn 0 without mtid does not false-trip, while post-sawMtid reversion fast-fails as mtid_expired with 0 cooldown",
          survivedTurn0 && survivedMinted
          && mtidRes && mtidRes.ok === false
          && mtidRes.error_code === "mtid_expired"
          && !workerTabs.has("aimode")
          && getBrowserProviderCooldown("aimode") === null
        );

        // 3c-2. aimode pooled Turn 2 reuse: async zs-worker-reset navigation to /search?udm=50 (15ms after { ok: true }) must NOT false-trip mtid_expired.
        let asyncResetTimer = null;
        const prevSendForReset = chrome.tabs.sendMessage;
        chrome.tabs.sendMessage = (tabId, payload, cb) => {
          if (payload && payload.type === "zs-worker-reset") {
            asyncResetTimer = setTimeout(() => {
              const cur = tabStateMap.get(tabId);
              if (cur) cur.url = "https://www.google.com/search?udm=50";
              chrome.tabs.onUpdated.dispatch(
                tabId,
                { url: "https://www.google.com/search?udm=50", status: "complete" },
                { id: tabId, url: "https://www.google.com/search?udm=50", status: "complete" }
              );
            }, 15);
            const r = { ok: true };
            if (typeof cb === "function") cb(r);
            return Promise.resolve(r);
          }
          return prevSendForReset(tabId, payload, cb);
        };
        try {
          // Turn 1: create pooled aimode tab and leave tab.url on mtid=xyz.
          const t1Promise = spawnSubagentTab({
            provider: "aimode",
            task: "Pooled Turn 1 mint xyz",
            reuse_worker: true,
            timeout_ms: 5000,
          });
          await new Promise((r) => setTimeout(r, 30));
          const t1SaId = [...subagentSessions.keys()][0];
          const t1TabId = subagentSessions.get(t1SaId).childTabId;
          tabStateMap.get(t1TabId).url = "https://www.google.com/search?udm=50&mtid=xyz";
          chrome.tabs.onUpdated.dispatch(
            t1TabId,
            { url: "https://www.google.com/search?udm=50&mtid=xyz", status: "complete" },
            { id: t1TabId, url: "https://www.google.com/search?udm=50&mtid=xyz", status: "complete" }
          );
          settleSubagent(t1SaId, { ok: true, provider: "aimode", result: "turn1-ok" });
          await t1Promise;

          // Turn 2: reuse pooled tab while tab.url still holds mtid=xyz; async reset fires 15ms later.
          const t2Promise = spawnSubagentTab({
            provider: "aimode",
            task: "Pooled Turn 2 async reset",
            reuse_worker: true,
            timeout_ms: 5000,
          });
          await new Promise((r) => setTimeout(r, 5));
          const t2SaId = [...subagentSessions.keys()][0];
          const t2Sess = subagentSessions.get(t2SaId);
          const sawMtidNotPremature = Boolean(t2Sess && t2Sess.sawMtid === false && t2Sess.preTurnMtid === "xyz");
          // Wait for the 15ms async reset navigation to /search?udm=50 to complete.
          await new Promise((r) => setTimeout(r, 30));
          const survivedAsyncReset = subagentSessions.has(t2SaId) && workerTabs.has("aimode");
          // Turn 2 Turn 0 mints mtid=new456.
          tabStateMap.get(t1TabId).url = "https://www.google.com/search?udm=50&mtid=new456";
          chrome.tabs.onUpdated.dispatch(
            t1TabId,
            { url: "https://www.google.com/search?udm=50&mtid=new456", status: "complete" },
            { id: t1TabId, url: "https://www.google.com/search?udm=50&mtid=new456", status: "complete" }
          );
          const latchedNewMtid = Boolean(
            subagentSessions.get(t2SaId)
            && subagentSessions.get(t2SaId).sawMtid === true
            && subagentSessions.get(t2SaId).lastMtid === "new456"
          );
          // Subsequent loss of mtid=new456 MUST fast-fail as mtid_expired.
          tabStateMap.get(t1TabId).url = "https://www.google.com/search?udm=50";
          chrome.tabs.onUpdated.dispatch(
            t1TabId,
            { url: "https://www.google.com/search?udm=50", status: "complete" },
            { id: t1TabId, url: "https://www.google.com/search?udm=50", status: "complete" }
          );
          const t2Res = await t2Promise;
          ok(
            "F4-bg: aimode pooled Turn 2 async thread reset does not false-trip mtid_expired, latches new456, and detects subsequent loss",
            sawMtidNotPremature
            && survivedAsyncReset
            && latchedNewMtid
            && t2Res && t2Res.ok === false
            && t2Res.error_code === "mtid_expired"
            && !workerTabs.has("aimode")
            && getBrowserProviderCooldown("aimode") === null
          );
        } finally {
          if (asyncResetTimer) clearTimeout(asyncResetTimer);
          chrome.tabs.sendMessage = prevSendForReset;
        }

        // 3c-3. EdgeCase-D: aimode pooled Turn 2 reuse in-place (tab.url stays on mtid=xyz) latches sawMtid on zs-subagent-submitted and catches mid-turn expiry.
        const submitHandler = listeners[0];
        // Turn 1: create pooled aimode tab and leave tab.url on mtid=xyz.
        const ipTurn1Promise = spawnSubagentTab({
          provider: "aimode",
          task: "In-place Turn 1 mint xyz",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        const ipTurn1SaId = [...subagentSessions.keys()][0];
        const ipTabId = subagentSessions.get(ipTurn1SaId).childTabId;
        tabStateMap.get(ipTabId).url = "https://www.google.com/search?udm=50&mtid=xyz";
        chrome.tabs.onUpdated.dispatch(
          ipTabId,
          { url: "https://www.google.com/search?udm=50&mtid=xyz", status: "complete" },
          { id: ipTabId, url: "https://www.google.com/search?udm=50&mtid=xyz", status: "complete" }
        );
        settleSubagent(ipTurn1SaId, { ok: true, provider: "aimode", result: "inplace-turn1-ok" });
        await ipTurn1Promise;

        // Turn 2: reuse pooled tab without changing URL (zs-worker-reset returns { ok: true } leaving mtid=xyz).
        const ipTurn2Promise = spawnSubagentTab({
          provider: "aimode",
          task: "In-place Turn 2 reuse on xyz",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        const ipTurn2SaId = [...subagentSessions.keys()][0];
        const ipTurn2Sess = subagentSessions.get(ipTurn2SaId);
        const ipBeforeSubmit = Boolean(
          ipTurn2Sess
          && ipTurn2Sess.sawMtid === false
          && ipTurn2Sess.preTurnMtid === "xyz"
          && ipTurn2Sess.reusedPendingReset === true
        );
        await new Promise((resolve) => {
          submitHandler({ type: "zs-subagent-submitted", subagentId: ipTurn2SaId }, {}, resolve);
        });
        const ipAfterSubmit = Boolean(
          ipTurn2Sess
          && ipTurn2Sess.submitted === true
          && ipTurn2Sess.reusedPendingReset === false
          && ipTurn2Sess.sawMtid === true
          && ipTurn2Sess.lastMtid === "xyz"
          && ipTurn2Sess.preTurnMtid === ""
        );
        // Subsequent mid-turn navigation to /search?udm=50 MUST fast-fail as mtid_expired with 0 cooldown and evict worker.
        tabStateMap.get(ipTabId).url = "https://www.google.com/search?udm=50";
        chrome.tabs.onUpdated.dispatch(
          ipTabId,
          { url: "https://www.google.com/search?udm=50", status: "complete" },
          { id: ipTabId, url: "https://www.google.com/search?udm=50", status: "complete" }
        );
        const ipTurn2Res = await ipTurn2Promise;
        ok(
          "F4-bg (EdgeCase-D): aimode in-place Turn 2 reuse latches sawMtid on zs-subagent-submitted and fast-fails mid-turn mtid loss as mtid_expired",
          ipBeforeSubmit
          && ipAfterSubmit
          && ipTurn2Res && ipTurn2Res.ok === false
          && ipTurn2Res.error_code === "mtid_expired"
          && !workerTabs.has("aimode")
          && getBrowserProviderCooldown("aimode") === null
        );

        // 3c-4. aimode zs-subagent-submitted inspects getTabState when preTurnMtid is empty and no tabs.onUpdated fired for mtid_active.
        const noEvtPromise = spawnSubagentTab({
          provider: "aimode",
          task: "Submit with mtid already in tab state",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        const noEvtSaId = [...subagentSessions.keys()][0];
        const noEvtTabId = subagentSessions.get(noEvtSaId).childTabId;
        const noEvtSess = subagentSessions.get(noEvtSaId);
        tabStateMap.get(noEvtTabId).url = "https://www.google.com/search?udm=50&mtid=abc999";
        await new Promise((resolve) => {
          submitHandler({ type: "zs-subagent-submitted", subagentId: noEvtSaId }, {}, resolve);
        });
        const noEvtLatched = Boolean(
          noEvtSess
          && noEvtSess.submitted === true
          && noEvtSess.sawMtid === true
          && noEvtSess.lastMtid === "abc999"
        );
        tabStateMap.get(noEvtTabId).url = "https://www.google.com/ai";
        chrome.tabs.onUpdated.dispatch(
          noEvtTabId,
          { url: "https://www.google.com/ai", status: "complete" },
          { id: noEvtTabId, url: "https://www.google.com/ai", status: "complete" }
        );
        const noEvtRes = await noEvtPromise;
        ok(
          "F4-bg: aimode zs-subagent-submitted with empty preTurnMtid latches sawMtid via getTabState and detects subsequent /ai reversion",
          noEvtLatched
          && noEvtRes && noEvtRes.ok === false
          && noEvtRes.error_code === "mtid_expired"
          && !workerTabs.has("aimode")
          && getBrowserProviderCooldown("aimode") === null
        );

        // 3d. /sorry redirect fast-fails immediately with captcha_sorry, evicts tab, applies cooldown.
        const sorryPromise = spawnSubagentTab({
          provider: "aimode",
          task: "Hit sorry captcha",
          reuse_worker: true,
          timeout_ms: 5000,
        });
        await new Promise((r) => setTimeout(r, 30));
        const sorrySaId = [...subagentSessions.keys()][0];
        const sorryTabId = subagentSessions.get(sorrySaId).childTabId;
        chrome.tabs.onUpdated.dispatch(sorryTabId, { url: "https://www.google.com/sorry/index?continue=https://www.google.com/ai" }, { id: sorryTabId, url: "https://www.google.com/sorry/index?continue=https://www.google.com/ai" });
        const sorryRes = await sorryPromise;
        const sorryCd = getBrowserProviderCooldown("aimode");
        const sorryRem = sorryCd ? sorryCd.until - Date.now() : 0;
        ok(
          "F4-bg: /sorry navigation fast-fails immediately with captcha_sorry, evicts tab, and applies captcha cooldown",
          sorryRes && sorryRes.ok === false
          && sorryRes.error_code === "captcha_sorry"
          && !workerTabs.has("aimode")
          && Boolean(sorryCd) && sorryRem > 120000
        );
        clearBrowserProviderCooldown("aimode");

        // 3e. All 7 fast-fail error codes via zs-subagent-done -> browser_chat_result with exact eviction & cooldown policies.
        const handler = listeners[0];
        const policyCases = [
          { code: "http_413_too_long", expectEvict: false, expectCooldown: "none" },
          { code: "http_429_rate_limit", expectEvict: false, expectCooldown: "rate" },
          { code: "captcha_sorry", expectEvict: true, expectCooldown: "captcha" },
          { code: "google_refusal", expectEvict: false, expectCooldown: "none" },
          { code: "empty_reply", expectEvict: false, expectCooldown: "std" },
          { code: "mtid_expired", expectEvict: true, expectCooldown: "none" },
          { code: "tab_discarded", expectEvict: true, expectCooldown: "none" },
        ];
        for (const tc of policyCases) {
          clearBrowserProviderCooldown("aimode");
          const reqId = `ff-${tc.code}`;
          handleBridgeMessage({
            type: "browser_chat",
            id: reqId,
            provider: "aimode",
            task: `Test ${tc.code}`,
            reuse_worker: true,
            timeout: 5000,
          });
          await new Promise((r) => setTimeout(r, 30));
          const saId = [...subagentSessions.keys()][0];
          await new Promise((resolve) => {
            handler({
              type: "zs-subagent-done",
              subagentId: saId,
              ok: false,
              provider: "aimode",
              errorCode: tc.code,
              fastFailed: true,
              discarded: tc.code === "tab_discarded",
              error: `Simulated ${tc.code}`,
            }, {}, resolve);
          });
          await new Promise((r) => setTimeout(r, 20));
          const bRes = wsResults.find((r) => r.id === reqId);
          const hasWorker = workerTabs.has("aimode");
          const cd = getBrowserProviderCooldown("aimode");
          const rem = cd ? cd.until - Date.now() : 0;
          const cdOk = tc.expectCooldown === "none"
            ? cd === null
            : tc.expectCooldown === "std"
              ? Boolean(cd) && rem <= 61000 && rem > 30000
              : tc.expectCooldown === "rate"
                ? Boolean(cd) && rem <= 121000 && rem > 90000
                : Boolean(cd) && rem <= 181000 && rem > 150000;
          ok(
            `F4-bg policy [${tc.code}]: browser_chat_result preserves error_code, evict=${tc.expectEvict}, cooldown=${tc.expectCooldown}`,
            Boolean(bRes)
            && bRes.ok === false
            && bRes.error_code === tc.code
            && bRes.fast_failed === true
            && hasWorker === !tc.expectEvict
            && cdOk
          );
        }
        clearBrowserProviderCooldown();
      } finally {
        for (const [prov, ent] of workerTabs.entries()) {
          if (ent && ent.idleTimer) clearTimeout(ent.idleTimer);
          workerTabs.delete(prov);
        }
        chrome.tabs.sendMessage = prevSendMessage;
        chrome.tabs.create = prevCreate;
        chrome.tabs.get = prevGet;
        chrome.tabs.remove = prevRemove;
        chrome.tabs.update = prevUpdate;
      }
    }

    ok(
      "F4-bg hygiene: background.js and test-background.js contain zero em dashes",
      !/\u2014/.test(src) && !/\u2014/.test(fs.readFileSync(__filename, "utf8"))
    );

    // Cleanup fake socket state.
    internals.setWs(null);
    internals.setConnected(false);
    internals.setAiProvidersCache([]);
  }

  // ── progress frames (pushFrame) ──────────────────────────────────────
  // A progress frame is advisory: it must go out, it must carry no id (the
  // bridge sends no reply), and it must NEVER register a pending request -
  // otherwise a successful run would later "time out" for no reason.
  {
    const sent = [];
    internals.setConnected(true);
    internals.setWs({ readyState: 1, send: (t) => sent.push(t), close() {}, addEventListener() {} });
    const before = pending.size;
    const pushed = internals.pushFrame({ phase: "tool_loading", tool: "run_command" });
    let frame = {};
    try { frame = JSON.parse(sent[0] || "{}"); } catch (e) { frame = {}; }
    ok("stream: pushFrame puts a frame on the socket",
      pushed === true && frame.type === "stream");
    ok("stream: the frame keeps its phase", frame.frame && frame.frame.phase === "tool_loading");
    ok("stream: no id is attached (bridge must stay silent)", frame.id === undefined);
    ok("stream: no pending request is registered", pending.size === before);
  }

  // ── bridge profile registry (2026-12-29) ─────────────────────────────
  // The bridge lists connected Chrome profiles; each profile keeps its own
  // label in its own chrome.storage.local and sees the same list.
  {
    handleBridgeMessage({ type: "profiles", profiles: [
      { profile_id: "prof-a", label: "Claude A", focused: true },
      { profile_id: "prof-b", label: "Claude B", focused: false },
    ] });
    const listed = statusObj(false).profiles;
    ok("profiles: a profiles frame lands in the popup status",
      Array.isArray(listed) && listed.length === 2 && listed[0].label === "Claude A" && listed[1].profile_id === "prof-b");
    handleBridgeMessage({ type: "connected", profiles: [
      { profile_id: "prof-a", label: "Claude Alpha", focused: true },
    ] });
    ok("profiles: the connected frame carries the current registry",
      statusObj(false).profiles.length === 1 && statusObj(false).profiles[0].label === "Claude Alpha");
    ok("profiles: statusObj exposes this profile's id, label and registry",
      "profileId" in statusObj(false) && "profileLabel" in statusObj(false) &&
      Array.isArray(statusObj(false).profiles));
  }

  // ── approval mode survives an extension reload (report 2026-12-02) ───
  // The bridge keeps its mode when the extension reloads. A fresh service
  // worker only hears the "connected" frame, so it must take the mode from
  // there; otherwise the popup shows Ask while Turbo is still live.
  {
    handleBridgeMessage({ type: "connected", approval_mode: "turbo" });
    ok("approval mode: the connected frame sets the live mode",
      statusObj(false).approvalMode === "turbo");
    handleBridgeMessage({ type: "connected" });
    ok("approval mode: an older bridge without the field keeps the last known mode",
      statusObj(false).approvalMode === "turbo");
    handleBridgeMessage({ type: "connected", approval_mode: "ask" });
    ok("approval mode: a reset back to ask is taken too",
      statusObj(false).approvalMode === "ask");
  }

  // ── auto-reload: the bridge asks the extension to reload ──────────────
  {
    handleBridgeMessage({ type: "extension_reload", reason: "core/main.js" });
    await new Promise((resolve) => setTimeout(resolve, 260));
    ok("auto-reload: an extension_reload frame reloads the extension", extensionReloadCalls === 1);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
