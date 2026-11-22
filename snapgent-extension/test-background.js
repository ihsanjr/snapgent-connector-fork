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
const noEvent = { addListener: () => {}, removeListener: () => {} };
global.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onStartup: noEvent,
    onInstalled: noEvent,
    sendMessage: () => Promise.resolve(),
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
    onUpdated: noEvent,
  },
  storage: { local: { get: (_k, cb) => cb && cb({}), set: () => {} } },
  alarms: { create: () => {}, onAlarm: noEvent, clear: () => {} },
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
  close() {}
  addEventListener() {}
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
  src + "\n; return { send, failAllPending, resolvePending, handleBridgeMessage, pending, SUBAGENT_PROVIDER_URLS, SUBAGENT_PROVIDER_ALIASES, resolveSubagentProvider, isGatewayApiProvider, spawnSubagentTab, spawnSubagentBatch, settleSubagent, cancelSubagent, focusSubagentTab, listActiveSubagents, cancelAllSubagents, getBrowserProviderCooldown, markBrowserProviderFailure, clearBrowserProviderCooldown, listBrowserCooldowns, orderBrowserCandidates, fetchGatewayMetrics, buildBridgeWsUrl, buildBridgeWsSubprotocols, saveBridgeToken, statusObj, pendingApprovals, subagentSessions, EXT_CAPABILITIES, setConnected: (v) => { connected = v; }, setWs: (w) => { ws = w; }, setAiProvidersCache: (list) => { aiProvidersCache = list; }, setGatewayUrl: (u) => { gatewayUrl = u; } };"
)(global.chrome, global.WebSocket, ZSGuard);

const { send, failAllPending, resolvePending, handleBridgeMessage, pending, SUBAGENT_PROVIDER_URLS, SUBAGENT_PROVIDER_ALIASES, resolveSubagentProvider, isGatewayApiProvider, spawnSubagentTab, spawnSubagentBatch, settleSubagent, cancelSubagent, focusSubagentTab, listActiveSubagents, cancelAllSubagents, getBrowserProviderCooldown, markBrowserProviderFailure, clearBrowserProviderCooldown, listBrowserCooldowns, orderBrowserCandidates, fetchGatewayMetrics, buildBridgeWsUrl, buildBridgeWsSubprotocols, saveBridgeToken, statusObj, pendingApprovals, subagentSessions, EXT_CAPABILITIES } = internals;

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
    const live = { readyState: 1, send: () => {}, close: () => {} };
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
      close: () => {},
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
    ok("all 12 canonical subagent providers have URLs", Object.keys(SUBAGENT_PROVIDER_URLS).length === 12);
    const gpt = resolveSubagentProvider("gpt");
    const lechat = resolveSubagentProvider("lechat");
    const zai = resolveSubagentProvider("z.ai");
    ok("aliases normalize to canonical providers", gpt.ok && gpt.provider === "chatgpt" && lechat.provider === "mistral" && zai.provider === "glm");

    const unknown = resolveSubagentProvider("nonexistent-ai");
    ok("unknown provider returns explicit error with supported list", unknown.ok === false && /Supported providers:/i.test(unknown.error) && /claude/i.test(unknown.error));

    const emptyTask = await spawnSubagentTab({ task: "   " }, {});
    ok("spawnSubagentTab rejects blank task", emptyTask && emptyTask.ok === false);

    const tooMany = await spawnSubagentBatch({ tasks: ["a", "b", "c", "d", "e", "f", "g"] }, {});
    ok("spawnSubagentBatch enforces max parallel cap", tooMany && tooMany.ok === false && /maximum is 6/i.test(tooMany.error));

    let closedTabId = null;
    chrome.tabs.remove = (tabId) => { closedTabId = tabId; return Promise.resolve(); };
    let settledPayload = null;
    const fakeTimer = setTimeout(() => {}, 60000);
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
    const gwWs = { readyState: 1, send: (data) => sentFrames.push(data), close: () => {} };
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
      handler({ type: "zs-subagent-heartbeat", subagentId: hbSess[0], stage: "streaming" }, {}, () => {});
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
    for (const privType of ["restart_mcp", "update_ai_provider", "chat_completion", "add_server", "remove_server", "get_gateway_metrics", "get_gateway_api_key"]) {
      const blocked = await new Promise((resolve) => {
        handler({ type: privType }, { tab: { id: 99 } }, resolve);
      });
      ok(
        `untrusted web tab blocked from calling privileged '${privType}'`,
        blocked && blocked.ok === false && /Restricted/i.test(blocked.error || "")
      );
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

    // Cleanup fake socket state.
    internals.setWs(null);
    internals.setConnected(false);
    internals.setAiProvidersCache([]);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
