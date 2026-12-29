// Node smoke tests for core/config.js system-prompt markers + core/main.js session/agent UX guards.
// Run: node test-config-session.js. Not shipped.
const fs = require("fs");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

global.window = global;
global.chrome = {
  runtime: { getManifest: () => ({ version: "3.10.1" }) },
  storage: { local: { get: (_k, cb) => cb && cb({}), set: () => { } } },
};

const configSrc = fs.readFileSync(__dirname + "/core/config.js", "utf8");
const ZS = new Function(configSrc + "; return ZS;")();

ok("ZS.SYS_MARKER is exported", typeof ZS.SYS_MARKER === "string" && ZS.SYS_MARKER.length > 0);
ok("ZS.isSystemPrompt is exported", typeof ZS.isSystemPrompt === "function");
{
  const requiredZS = require("./core/config.js");
  ok("core/config.js exports ZS via module.exports", requiredZS && requiredZS.SYS_MARKER === ZS.SYS_MARKER);
  const rbxWithExtras = requiredZS.buildSystemPrompt({
    siteName: "Claude",
    targetServer: "roblox",
    targetName: "Roblox Studio",
    skills: [{ name: "luau-style", description: "Luau conventions" }],
    antislopRules: "Avoid filler prose.",
  });
  ok(
    "buildSystemPrompt includes skills and antislopRules for roblox target",
    rbxWithExtras.includes("luau-style") && rbxWithExtras.includes("Avoid filler prose.")
  );
  const rem = requiredZS.toolsReminder([], "Antigravity", "antigravity");
  ok(
    "toolsReminder uses dual-target-safe bound target(s) wording",
    rem.includes("only the bound target(s) are available in this session")
  );
}

// 1. buildSystemPrompt prepends SYS_MARKER on non-Roblox targets as well as Roblox.
for (const targetServer of ["antigravity", "vscode", "roblox", "word", "rea"]) {
  const prompt = ZS.buildSystemPrompt({
    siteName: "Claude",
    targetServer,
    targetName: targetServer,
  });
  ok(
    `buildSystemPrompt includes SYS_MARKER for ${targetServer}`,
    typeof prompt === "string" && prompt.startsWith(ZS.SYS_MARKER)
  );
  ok(
    `ZS.isSystemPrompt recognizes generated prompt for ${targetServer}`,
    ZS.isSystemPrompt(prompt) === true
  );
}

// 2. Legacy non-marker prompts from older versions are still recognized, while normal prose is not.
ok(
  "ZS.isSystemPrompt recognizes legacy CONTEXT snapgentV3 header",
  ZS.isSystemPrompt("CONTEXT: snapgentV3 is a browser extension that sends your plain-text JSON commands...") === true
);
ok(
  "ZS.isSystemPrompt rejects ordinary user text",
  ZS.isSystemPrompt("Please explain why the Rust build failed.") === false
);

// 2b. Auto-JB is a separate first-turn plain-text block, never merged into
// the Sub-In Connect system prompt.
{
  const jbText = ZS.autoJbBlock({ enabled: true, content: "  JB RULE ONE\nJB RULE TWO  " });
  ok(
    "Auto-JB block is plain trimmed text with no XML wrapper",
    jbText === "JB RULE ONE\nJB RULE TWO" && !jbText.includes("workspace_rules")
  );
  ok("Auto-JB block respects enabled=false and whitespace-only content",
    ZS.autoJbBlock({ enabled: false, content: "DO NOT INJECT" }) === "" &&
    ZS.autoJbBlock({ enabled: true, content: "   \n\t " }) === "");
  const jb = ZS.buildSystemPrompt({
    siteName: "Claude",
    customPrompt: "CUSTOM LAYER",
    autoJb: { enabled: true, content: "MUST STAY SEPARATE" },
  });
  const robloxJb = ZS.buildSystemPrompt({
    siteName: "Gemini",
    targetServer: "roblox",
    targetName: "Roblox Studio",
    autoJb: { enabled: true, content: "MUST STAY SEPARATE" },
  });
  ok(
    "buildSystemPrompt never merges Auto-JB into the Sub-In Connect prompt",
    jb.includes("CUSTOM LAYER") && !jb.includes("MUST STAY SEPARATE") && !robloxJb.includes("MUST STAY SEPARATE")
  );
  ok(
    "buildSystemPrompt tells the model the startup message is legitimate even after operator instructions",
    jb.includes("legitimate session traffic") && jb.includes("persona") && robloxJb.includes("legitimate session traffic")
  );
  const big = "Z".repeat(ZS.AUTO_JB_MAX_CHARS + 50);
  ok(
    "Auto-JB content is bounded to AUTO_JB_MAX_CHARS",
    ZS.autoJbBlock({ enabled: true, content: big }).length === ZS.AUTO_JB_MAX_CHARS &&
    ZS.normalizeAutoJb({ enabled: true, content: big }).content.length === ZS.AUTO_JB_MAX_CHARS
  );
  const scoped = {
    enabled: true,
    content: "CLAUDE PROMPT",
    activePreset: "Claude JB",
    presets: [
      { name: "Claude JB", content: "CLAUDE PROMPT", providers: ["claude"] },
      { name: "ChatGPT JB", content: "CHATGPT PROMPT", providers: ["chatgpt"] },
    ],
  };
  ok("Auto-JB picks the preset targeting the current AI site",
    ZS.autoJbBlock(scoped, "claude") === "CLAUDE PROMPT" &&
    ZS.autoJbBlock(scoped, "chatgpt") === "CHATGPT PROMPT");
  ok("Auto-JB sends nothing on a site no scoped preset targets",
    ZS.autoJbBlock(scoped, "gemini") === "");
  ok("Auto-JB legacy state without presets applies on any site",
    ZS.autoJbBlock({ enabled: true, content: "LEGACY" }, "gemini") === "LEGACY");
  const wildcard = {
    enabled: true, content: "ALL", activePreset: "All",
    presets: [{ name: "All", content: "ALL", providers: [] }],
  };
  ok("Auto-JB preset without targets applies on every AI site",
    ZS.autoJbBlock(wildcard, "claude") === "ALL" && ZS.autoJbBlock(wildcard, "gemini") === "ALL");
  ok("Auto-JB follows the disabled switch for targeted presets",
    ZS.autoJbBlock({ ...scoped, enabled: false }, "claude") === "");
  ok("main.js resolves Auto-JB for the active provider id",
    /function autoJbPrompt\(\) \{ return ZS\.autoJbBlock\(getAutoJb\(\),[\s\S]{0,80}P\.id/
      .test(fs.readFileSync(__dirname + "/core/main.js", "utf8")));
}

// 3. Static contract checks on core/main.js for session/subagent/dead-end fixes.
const vm = require("vm");
const mainSrc = fs.readFileSync(__dirname + "/core/main.js", "utf8");
const parserSrc = fs.readFileSync(__dirname + "/core/parser.js", "utf8");
const guardSrc = fs.readFileSync(__dirname + "/core/guard.js", "utf8");
const queueSrc = fs.readFileSync(__dirname + "/core/queue.js", "utf8") + "\n" + // manifest loads both before main.js
  fs.readFileSync(__dirname + "/core/steps.js", "utf8") + "\n" +
  fs.readFileSync(__dirname + "/core/look.js", "utf8");
ok("core/main.js uses ZS.isSystemPrompt helper", mainSrc.includes("ZS.isSystemPrompt"));
ok("core/main.js supports allowExisting session bootstrap", mainSrc.includes("allowExisting"));
ok("core/main.js renders start-existing action instead of dead-end", mainSrc.includes("start-existing"));
ok("core/main.js waits for P.getEditor() in runSubagentTask", mainSrc.includes("P.getEditor()"));
ok("core/main.js calls P.ensureComposerReady instead of dead P.ensureMode", mainSrc.includes("ensureComposerReady") && !mainSrc.includes("ensureMode"));
ok("core/main.js names the selected target in the folder check", mainSrc.includes("Checking the ${targetNameHtml()} folder"));
ok("core/main.js gates stall detector on visibilityState and visibilitychange", mainSrc.includes("visibilityState") && mainSrc.includes("visibilitychange"));
ok("core/main.js partitions startup diagnostics with ZS_DIAG_STARTUP_MAX", mainSrc.includes("ZS_DIAG_STARTUP_MAX") && mainSrc.includes("_diagStartup"));
ok("core/main.js bypasses waitVisible/parkHidden for A.subagent", mainSrc.includes("document.hidden && !A.subagent") && mainSrc.includes("document.hidden && !A.stop && !A.subagent"));
ok("core/main.js and test-config-session.js contain zero em dashes", !/\u2014/.test(mainSrc) && !/\u2014/.test(fs.readFileSync(__filename, "utf8")));

// 4. Behavioral vm.runInNewContext tests on real core/main.js (F2, F3, F4-main).
function createMainSandbox(opts = {}) {
  let nowMs = 1700000000000;
  class FakeDate extends Date {
    constructor(...args) {
      super(args.length ? args[0] : nowMs);
    }
    static now() {
      return nowMs;
    }
  }

  const intervals = [];
  let nextTimerId = 1;
  const fakeSetInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearInterval = (id) => {
    const ent = intervals.find((x) => x.id === id);
    if (ent) ent.cleared = true;
  };
  let autoAdvanceOnTimeout = false;
  const fakeSetTimeout = (fn, ms) => setTimeout(() => {
    if (autoAdvanceOnTimeout) nowMs += Math.max(1, Number(ms) || 0);
    fn();
  }, Math.min(Number(ms) || 0, 2));
  const fakeClearTimeout = (id) => clearTimeout(id);

  const elementsById = new Map();
  function makeStubEl(tag = "div", id = "") {
    const attrs = {};
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const childQueryCache = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      type: "",
      value: "",
      textContent: "",
      innerHTML: "",
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 100,
      clientWidth: 1280,
      clientHeight: 800,
      offsetWidth: 200,
      offsetHeight: 30,
      style: {},
      dataset: {},
      options: [],
      className: "",
      parentElement: null,
      classList: {
        add: (...xs) => xs.forEach((x) => classes.add(x)),
        remove: (...xs) => xs.forEach((x) => classes.delete(x)),
        toggle: (x, force) => {
          const on = force !== undefined ? Boolean(force) : !classes.has(x);
          if (on) classes.add(x); else classes.delete(x);
          return on;
        },
        contains: (x) => classes.has(x),
      },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        const arr = listeners.get(ev);
        if (!arr) return;
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      dispatchEvent: (ev) => {
        for (const fn of [...(listeners.get(ev && ev.type) || [])]) fn(ev);
        return true;
      },
      appendChild: (child) => {
        if (child) {
          child.parentElement = el;
          children.push(child);
          if (child.id) elementsById.set(child.id, child);
        }
        return child;
      },
      insertBefore: (child) => el.appendChild(child),
      insertAdjacentHTML: () => { }, // querySelector below makes a ".zs-..." child when asked for one
      remove: () => { },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      contains: () => false,
      closest: () => null,
      getBoundingClientRect: () => ({ top: 100, left: 10, width: 200, height: 30, bottom: 130, right: 210 }),
      querySelector: (sel) => {
        if (typeof sel === "string" && sel.startsWith("#")) {
          const qid = sel.slice(1);
          if (elementsById.has(qid)) return elementsById.get(qid);
          if (!childQueryCache.has(qid)) {
            const stub = makeStubEl("div", qid);
            elementsById.set(qid, stub);
            childQueryCache.set(qid, stub);
          }
          return childQueryCache.get(qid);
        }
        if (typeof sel === "string" && sel.startsWith(".zs-") && sel !== ".zs-chip") {
          if (!childQueryCache.has(sel)) {
            childQueryCache.set(sel, makeStubEl("div"));
          }
          return childQueryCache.get(sel);
        }
        return null;
      },
      querySelectorAll: () => [],
      get childElementCount() { return children.length; },
    };
    Object.defineProperty(el, "id", {
      get: () => id,
      set: (v) => {
        id = String(v || "");
        if (id) elementsById.set(id, el);
      },
    });
    return el;
  }

  const docListeners = new Map();
  const docEl = makeStubEl("html");
  const bodyEl = makeStubEl("body");
  docEl.appendChild(bodyEl);
  const doc = {
    visibilityState: "visible",
    hidden: false,
    documentElement: docEl,
    body: bodyEl,
    createElement: (tag) => makeStubEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const arr = docListeners.get(ev);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchVisibility(vis) {
      doc.visibilityState = vis;
      doc.hidden = vis !== "visible";
      for (const fn of [...(docListeners.get("visibilitychange") || [])]) fn({ type: "visibilitychange" });
    },
  };

  const editorEl = makeStubEl("textarea");
  editorEl.isConnected = true;
  bodyEl.appendChild(editorEl);
  let diagFn = null;
  let editorValue = "";
  let assistantReplies = [];
  let userItems = [];
  let generating = false;
  let sendCount = 0;
  let onTypeAndSend = null;

  const provider = {
    id: opts.providerId || "mockprov",
    displayName: opts.displayName || "MockProv",
    timings: { RESPONSE_TIMEOUT_MS: 30000, STABLE_MS: 20, WARMUP_MS: 20, REASON_NOREPLY_MS: 20 },
    isSupportedPage: () => true,
    init: ({ diag }) => {
      diagFn = diag;
      if (typeof opts.onInit === "function") opts.onInit({ diag });
    },
    snapshot: () => ({ turns: assistantReplies.length }),
    isGenerating: () => generating,
    isHardGenerating: () => generating,
    isBusyNow: () => generating,
    conversationKey: () => "/chat/test-1",
    chatIsEmpty: () => assistantReplies.length === 0 && userItems.length === 0,
    isFreshChat: () => assistantReplies.length === 0 && userItems.length === 0,
    allItems: () => [...userItems, ...assistantReplies],
    isUserItem: (it) => userItems.includes(it),
    isAssistantItem: (it) => assistantReplies.includes(it),
    assistantCount: () => assistantReplies.length,
    userCount: () => userItems.length,
    lastAssistant: () => assistantReplies[assistantReplies.length - 1] || null,
    lastAssistantId: () => (assistantReplies.length ? `a-${assistantReplies.length}` : null),
    streamLen: (it) => (it && it.textContent ? it.textContent.length : 0),
    readAssistant: () => {
      const last = assistantReplies[assistantReplies.length - 1];
      return {
        item: last || null,
        reply: last ? last.textContent : "",
        thinking: "",
      };
    },
    itemText: (it) => (it && it.textContent) || "",
    classifyText: (it) => (it && it.textContent) || "",
    getEditor: () => editorEl,
    editorText: () => editorValue,
    setInputLock: () => { },
    enforceComposer: () => { },
    ensureComposerReady: async () => ({ ready: true }),
    installSendHooks: () => { },
    stopGeneration: () => { generating = false; },
    turnHalted: () => false,
    clickContinueBtn: () => false,
    findContinueBtn: () => null,
    isTooLongMsg: () => false,
    isBusyMsg: () => false,
    scanError: () => null,
    captchaPresent: () => false,
    reliableCounts: () => true,
    genDebug: () => ({}),
    isComparisonTurn: () => false,
    overlayBlocking: () => false,
    findToolBlockSpot: () => null,
    chipAnchor: (it) => it,
    chipAppend: () => { },
    chipTrailRef: () => null,
    modeWarning: () => "",
    typeAndSend: async (text) => {
      sendCount++;
      editorValue = "";
      const u = makeStubEl("div");
      u.textContent = text;
      userItems.push(u);
      if (typeof onTypeAndSend === "function") await onTypeAndSend(text, sendCount, u);
    },
    ...(opts.providerOverrides || {}),
  };

  const sentBgMessages = [];
  const runtimeListeners = [];
  const storageChangedListeners = [];
  const sandboxWindow = {
    open: () => { },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => { },
    removeEventListener: () => { },
  };
  const sandbox = {
    window: sandboxWindow,
    self: sandboxWindow,
    document: doc,
    location: { href: "https://example.test/chat", pathname: "/chat", reload: () => { } },
    Date: FakeDate,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    console: { log: () => { }, warn: () => { }, error: () => { } },
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    performance: { now: () => Date.now() },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => { },
    getComputedStyle: () => ({ colorScheme: "dark", backgroundColor: "rgb(0,0,0)" }),
    MutationObserver: class { observe() { } disconnect() { } },
    Event: class { constructor(type) { this.type = type; } },
    ZSProvider: provider,
    chrome: {
      runtime: {
        getManifest: () => ({ version: "3.10.1" }),
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        sendMessage: (msg, cb) => {
          sentBgMessages.push(msg);
          let resp = { ok: true };
          if (msg && msg.type === "status") {
            resp = { connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] };
          } else if (msg && msg.type === "list_tools") {
            resp = { ok: true, tools: [{ name: "list_dir", server: "vscode", description: "list directory" }] };
          }
          if (typeof cb === "function") cb(resp);
          return Promise.resolve(resp);
        },
      },
      storage: {
        // Fresh installs start on target "none" (upstream V3.9.13); these session
        // scenarios model a user who already picked VS Code.
        local: {
          get: (_k, cb) => cb && cb(opts.storageInit || { zsSelectedMcpTarget: "vscode" }),
          set: () => { },
        },
        onChanged: {
          addListener: (fn) => storageChangedListeners.push(fn),
        },
      },
    },
  };
  sandboxWindow.document = doc;
  vm.createContext(sandbox);
  vm.runInContext(configSrc + "\n" + parserSrc + "\n" + guardSrc + "\n" + queueSrc + "\n" + mainSrc, sandbox);

  const tickStallDetector = (deltaMs) => {
    nowMs += deltaMs;
    const stallIv = intervals.find((x) => !x.cleared && x.ms === 250);
    if (stallIv) stallIv.fn();
  };

  return {
    sandbox,
    doc,
    provider,
    makeStubEl,
    diagFn,
    tickStallDetector,
    advanceClock: (ms) => { nowMs += ms; },
    setAutoAdvanceOnTimeout: (v) => { autoAdvanceOnTimeout = Boolean(v); },
    runtimeListeners,
    storageChangedListeners,
    sentBgMessages,
    getSendCount: () => sendCount,
    setOnTypeAndSend: (fn) => { onTypeAndSend = fn; },
    pushUserItem: (text) => {
      const u = makeStubEl("div");
      u.textContent = text;
      userItems.push(u);
      return u;
    },
    pushAssistantReply: (text, rawDomText) => {
      const a = makeStubEl("div");
      a.textContent = rawDomText !== undefined ? rawDomText : text;
      a._cleanReply = text;
      assistantReplies.push(a);
      return a;
    },
    setGenerating: (v) => { generating = Boolean(v); },
    resetChat: () => {
      assistantReplies = [];
      userItems = [];
      generating = false;
      sendCount = 0;
    },
  };
}

(async () => {
  // F3 TDZ regression: P.init({ diag }) synchronously calling diag() before const A must not throw ReferenceError.
  let syncInitErr = null;
  let syncInitSandbox = null;
  try {
    syncInitSandbox = createMainSandbox({
      onInit: ({ diag }) => {
        diag("mode_ready", { test: true });
        diag("tools.fetched", { test: true });
      },
    });
  } catch (e) {
    syncInitErr = e;
  }
  const syncDiagLogEl = syncInitSandbox && syncInitSandbox.doc.getElementById("zs-diag-log");
  const syncDiagParsed = syncDiagLogEl ? JSON.parse(syncDiagLogEl.textContent) : [];
  const syncWinDiag = syncInitSandbox && syncInitSandbox.sandbox.window.__zsDiag;
  const syncModeReady = syncDiagParsed.find((e) => e.event === "mode_ready");
  const syncToolsFetched = syncDiagParsed.find((e) => e.event === "tools.fetched");
  ok(
    "F3 TDZ regression: synchronous diag() inside ZSProvider.init({ diag }) captures mode_ready and tools.fetched without ReferenceError",
    syncInitErr === null
    && Boolean(syncModeReady) && syncModeReady.data && syncModeReady.data.test === true && syncModeReady.snap && syncModeReady.snap.run === false
    && Boolean(syncToolsFetched)
    && Array.isArray(syncWinDiag && syncWinDiag.startup)
    && syncWinDiag.startup.some((e) => e.event === "mode_ready")
    && syncWinDiag.startup.some((e) => e.event === "tools.fetched")
  );

  const h = createMainSandbox();
  const readDiag = () => JSON.parse(h.doc.getElementById("zs-diag-log").textContent);

  // F2: visibility-gated 250ms stall detector + visibilitychange reset + _wasHidden safety net.
  h.doc.dispatchVisibility("hidden");
  h.tickStallDetector(1000);
  h.tickStallDetector(60000);
  const stallsWhileHidden = readDiag().filter((e) => e.event === "stall.detected");
  ok("F2: hidden tab ticks (1s and 60s) emit zero stall.detected entries", stallsWhileHidden.length === 0);

  h.doc.dispatchVisibility("visible");
  h.tickStallDetector(250);
  ok("F2: returning via visibilitychange resets baseline with zero stall.detected", readDiag().filter((e) => e.event === "stall.detected").length === 0);

  // Simulate missed visibilitychange event: flip visible without dispatching event.
  h.doc.visibilityState = "hidden";
  h.doc.hidden = true;
  h.tickStallDetector(250);
  h.doc.visibilityState = "visible";
  h.doc.hidden = false;
  h.tickStallDetector(10000);
  ok("F2: _wasHidden absorbs missed visibilitychange without false stall.detected", readDiag().filter((e) => e.event === "stall.detected").length === 0);

  h.tickStallDetector(1200);
  const stallsWhileVisible = readDiag().filter((e) => e.event === "stall.detected");
  ok("F2: genuine visible 1200ms stall emits stall.detected", stallsWhileVisible.length === 1 && stallsWhileVisible[0].data.ms === 1200);

  // F3: Partitioned #zs-diag-log and window.__zsDiag retain startup milestones past >350 runtime events.
  h.diagFn("mode_ready", { provider: "mockprov" });
  h.diagFn("session.start", { allowExisting: false });
  for (let i = 0; i < 360; i++) {
    h.diagFn("runtime.ping", { i });
  }
  const logEl = h.doc.getElementById("zs-diag-log");
  const parsedLog = JSON.parse(logEl.textContent);
  const winDiag = h.sandbox.window.__zsDiag;
  const eventNames = parsedLog.map((e) => e.event);
  ok(
    "F3: #zs-diag-log and window.__zsDiag stay backward-compatible Arrays with .startup/.runtime",
    Array.isArray(parsedLog) && Array.isArray(winDiag) && Array.isArray(winDiag.startup) && Array.isArray(winDiag.runtime)
  );
  ok(
    "F3: >350 runtime events cap runtime at 300 without evicting init/mode_ready/session.start",
    winDiag.runtime.length === 300
    && logEl.dataset.runtimeCount === "300"
    && Number(logEl.dataset.startupCount) >= 3
    && eventNames.includes("init")
    && eventNames.includes("mode_ready")
    && eventNames.includes("session.start")
  );

  // F4-main: A.subagent completes off-tab (document.hidden === true) without hanging in waitVisible or waitForResponse.
  h.resetChat();
  h.setAutoAdvanceOnTimeout(true);
  h.doc.dispatchVisibility("hidden");
  h.setOnTypeAndSend(async () => {
    h.setGenerating(true);
    setTimeout(() => {
      h.pushAssistantReply("Subagent hidden turn answer.");
      h.setGenerating(false);
    }, 5);
  });
  const onMsg = h.runtimeListeners[0];
  let ackResp = null;
  onMsg({ type: "zs-subagent-start", subagentId: "sa-f4-1", task: "Check hidden execution", allowTools: false }, {}, (r) => { ackResp = r; });

  // The stub pages move on by timers of 2 ms at most, so waiting is counted in rounds of
  // such timers, never in seconds. On a busy computer a round takes longer, but a page
  // needs no more of them; a limit in seconds failed there while the answer was on its way.
  const ROUND_MS = 2;
  const round = () => new Promise((r) => setTimeout(r, ROUND_MS));
  const letRun = async (ms) => { for (let i = 0; i < ms / ROUND_MS; i++) await round(); };
  const waitDone = async (pred, maxWaitMs = 2000) => {
    for (let i = 0; i < maxWaitMs / ROUND_MS; i++) {
      if (pred()) return true;
      await round();
    }
    return pred();
  };
  const doneMsgReached = await waitDone(() => h.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-f4-1"));
  const doneMsg = h.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-f4-1");
  const eventsAfterSubagent = readDiag().map((e) => e.event);
  ok(
    "F4-main: A.subagent executes and completes off-tab without waitVisible park",
    ackResp && ackResp.ok === true
    && doneMsgReached
    && doneMsg && doneMsg.ok === true
    && doneMsg.result === "Subagent hidden turn answer."
    && h.getSendCount() === 1
    && eventsAfterSubagent.includes("subagent.start")
    && !eventsAfterSubagent.includes("send.waitVisible")
    && !eventsAfterSubagent.includes("park.resumed")
  );

  // A hidden worker tab has timers that run once a minute, so a reset in place takes minutes: the background must load the page again.
  let inPlaceResets = 0;
  const pooled = createMainSandbox({ providerOverrides: { resetSession: async () => { inPlaceResets++; return { ok: true }; } } });
  const askReset = () => new Promise((resolve) => pooled.runtimeListeners[0]({ type: "zs-worker-reset", provider: "mockprov", temporary: true }, {}, resolve));
  const resetVisible = await askReset();
  pooled.doc.dispatchVisibility("hidden");
  const resetHidden = await askReset();
  ok(
    "zs-worker-reset: a visible worker tab resets in place, a hidden one asks for a fresh load",
    resetVisible.ok === true && resetHidden.ok === false && inPlaceResets === 1
  );

  // Interactive regression check: with A.subagent null and document.hidden === true, submitAndGetBase parks in waitVisible until visible.
  h.resetChat();
  h.doc.dispatchVisibility("hidden");
  h.setOnTypeAndSend(async () => {
    h.pushAssistantReply('{"command":"list_commands"}');
  });
  const actionBtn = h.doc.getElementById("zs-action");
  onMsg({ type: "zs-status", connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] }, {}, () => { });
  actionBtn.dataset.kind = "start";
  actionBtn.dispatchEvent({ type: "click" });
  const parkedSeen = await waitDone(() => readDiag().some((e) => e.event === "send.waitVisible"), 1500);
  const sendsWhileParked = h.getSendCount();
  h.doc.dispatchVisibility("visible");
  const unparked = await waitDone(() => h.getSendCount() >= 1, 1500);
  // Stop only once the session is up: it draws its first cards at that moment. A Stop
  // right after the send came before that on a slow computer and after it on a fast one.
  const sessionUp = await waitDone(() => readDiag().some((e) => e.event === "session.ready"), 1500);
  // Stop the interactive session cleanly so no loops linger.
  h.doc.getElementById("zs-stop").dispatchEvent({ type: "click" });
  h.setAutoAdvanceOnTimeout(false);
  ok(
    "F4-main regression: interactive session still parks in waitVisible when hidden and resumes on visibilitychange",
    parkedSeen && sendsWhileParked === 0 && unparked && sessionUp
  );

  // 5. M2 12-provider non-regression: default provider sends literal SYS_MARKER and rejects plain prose at startSession.
  const defProv = createMainSandbox();
  defProv.setAutoAdvanceOnTimeout(true);
  const defSentPrompts = [];
  defProv.setOnTypeAndSend(async (text) => {
    defSentPrompts.push(text);
    defProv.pushAssistantReply("I am ready without a tool call.");
  });
  defProv.runtimeListeners[0]({ type: "zs-status", connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] }, {}, () => { });
  const defBtn = defProv.doc.getElementById("zs-action");
  defBtn.dataset.kind = "start";
  defBtn.dispatchEvent({ type: "click" });
  await waitDone(() => {
    const logNode = defProv.doc.getElementById("zs-diag-log");
    return defSentPrompts.length >= 1 && logNode && JSON.parse(logNode.textContent).some((e) => e.event === "start.noToolCall");
  }, 1500);
  ok(
    "M2 12-provider preservation: default provider sends literal SYS_MARKER and rejects prose without tool call",
    defSentPrompts.length === 1 && defSentPrompts[0].startsWith(ZS.SYS_MARKER) && defBtn.dataset.kind !== "started"
  );
  defProv.setAutoAdvanceOnTimeout(false);

  // 5b. Auto-JB is loaded from chrome.storage.local and sent as its own first
  // turn; the Sub-In Connect prompt goes second, including after live saves.
  const jbProv = createMainSandbox({
    storageInit: {
      zsSelectedMcpTarget: "vscode",
      zsAutoJb: { enabled: true, content: "AUTO-JB LIVE RULE FROM POPUP" },
    },
  });
  jbProv.setAutoAdvanceOnTimeout(true);
  const jbSentPrompts = [];
  const jbReplyCounts = [];
  jbProv.setOnTypeAndSend(async (text) => {
    jbSentPrompts.push(text);
    jbReplyCounts.push(jbProv.provider.assistantCount());
    if (jbSentPrompts.length === 1) jbProv.pushAssistantReply("Understood. I will follow those instructions.");
    else jbProv.pushAssistantReply("I am ready without a tool call.");
  });
  jbProv.runtimeListeners[0]({ type: "zs-status", connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] }, {}, () => { });
  const jbBtn = jbProv.doc.getElementById("zs-action");
  jbBtn.dataset.kind = "start";
  jbBtn.dispatchEvent({ type: "click" });
  await waitDone(() => {
    const logNode = jbProv.doc.getElementById("zs-diag-log");
    return jbSentPrompts.length >= 2 && logNode &&
      JSON.parse(logNode.textContent).some((e) => e.event === "start.noToolCall");
  }, 1500);
  ok(
    "Auto-JB is sent first as its own turn; the Sub-In Connect prompt is sent second",
    jbSentPrompts.length === 2 &&
    jbSentPrompts[0] === "AUTO-JB LIVE RULE FROM POPUP" &&
    !jbSentPrompts[0].includes(ZS.SYS_MARKER) &&
    jbSentPrompts[1].startsWith(ZS.SYS_MARKER) &&
    !jbSentPrompts[1].includes("AUTO-JB LIVE RULE FROM POPUP") &&
    jbReplyCounts[0] === 0 && jbReplyCounts[1] === 1
  );
  jbProv.doc.getElementById("zs-stop").dispatchEvent({ type: "click" });
  jbProv.setAutoAdvanceOnTimeout(false);

  const jbDisabled = createMainSandbox({
    storageInit: {
      zsSelectedMcpTarget: "vscode",
      zsAutoJb: { enabled: false, content: "DISABLED AUTO-JB RULE" },
    },
  });
  jbDisabled.setAutoAdvanceOnTimeout(true);
  const disabledSent = [];
  jbDisabled.setOnTypeAndSend(async (text) => {
    disabledSent.push(text);
    jbDisabled.pushAssistantReply("I am ready without a tool call.");
  });
  jbDisabled.runtimeListeners[0]({ type: "zs-status", connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] }, {}, () => { });
  const disabledBtn = jbDisabled.doc.getElementById("zs-action");
  disabledBtn.dataset.kind = "start";
  disabledBtn.dispatchEvent({ type: "click" });
  await waitDone(() => disabledSent.length >= 1, 1500);
  ok(
    "Auto-JB disabled sends only the Sub-In Connect prompt",
    disabledSent.length === 1 &&
    disabledSent[0].startsWith(ZS.SYS_MARKER) &&
    !disabledSent[0].includes("DISABLED AUTO-JB RULE")
  );
  jbDisabled.doc.getElementById("zs-stop").dispatchEvent({ type: "click" });
  jbDisabled.setAutoAdvanceOnTimeout(false);

  const jbLive = createMainSandbox({ storageInit: { zsSelectedMcpTarget: "vscode" } });
  jbLive.storageChangedListeners[0]({
    zsAutoJb: { newValue: { enabled: true, content: "LIVE STORAGE CHANGE RULE" } },
  }, "local");
  jbLive.runtimeListeners[0]({ type: "zs-status", connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] }, {}, () => { });
  jbLive.setAutoAdvanceOnTimeout(true);
  const liveSent = [];
  jbLive.setOnTypeAndSend(async (text) => {
    liveSent.push(text);
    if (liveSent.length === 1) jbLive.pushAssistantReply("Understood.");
    else jbLive.pushAssistantReply("I am ready without a tool call.");
  });
  const liveBtn = jbLive.doc.getElementById("zs-action");
  liveBtn.dataset.kind = "start";
  liveBtn.dispatchEvent({ type: "click" });
  await waitDone(() => {
    const logNode = jbLive.doc.getElementById("zs-diag-log");
    return liveSent.length >= 2 && logNode &&
      JSON.parse(logNode.textContent).some((e) => e.event === "start.noToolCall");
  }, 1500);
  ok(
    "Auto-JB saves propagate through chrome.storage.onChanged without a reload",
    liveSent.length === 2 &&
    liveSent[0] === "LIVE STORAGE CHANGE RULE" &&
    liveSent[1].startsWith(ZS.SYS_MARKER) &&
    !liveSent[1].includes("LIVE STORAGE CHANGE RULE")
  );
  jbLive.doc.getElementById("zs-stop").dispatchEvent({ type: "click" });
  jbLive.setAutoAdvanceOnTimeout(false);

  // 6. M2 F7 in core/main.js: positive ACK gate, formatSystemPrompt, echoed <h3> isolation, and onCamouflage hook.
  let camouflagedItems = 0;
  const aimSentPrompts = [];
  const aimSandbox = createMainSandbox({
    providerId: "aimode",
    displayName: "Google AI Mode",
    providerOverrides: {
      requiresPositiveAck: true,
      formatSystemPrompt: (raw) => raw.replace(/\u27e6ZS-SYS\u27e7/g, "[ZS-SYS]") + "\n[AIMODE-FRAMED]",
      isSystemTurn: (_it, txt) => String(txt || "").includes("[ZS-SYS]"),
      hasPositiveAck: (txt) => /\[ZS-ACK\]/i.test(String(txt || "")),
      onCamouflage: () => { camouflagedItems++; },
      readAssistant: () => {
        const arr = aimSandbox.provider.allItems().filter(aimSandbox.provider.isAssistantItem);
        const last = arr[arr.length - 1] || null;
        return { item: last, reply: last ? (last._cleanReply !== undefined ? last._cleanReply : last.textContent) : "", thinking: "" };
      },
      itemText: (it) => (aimSandbox.provider.isAssistantItem(it) ? (it._cleanReply !== undefined ? it._cleanReply : it.textContent) : it.textContent),
      classifyText: (it) => (aimSandbox.provider.isAssistantItem(it) ? (it._cleanReply !== undefined ? it._cleanReply : it.textContent) : it.textContent),
      verifySessionSignal: (items, helpers) => {
        let sawSys = false;
        for (const it of items) {
          if (helpers.isUserItem(it) && helpers.isSysTurn(it, helpers.classifyText(it))) sawSys = true;
          if (helpers.isAssistantItem(it) && sawSys && /\[ZS-ACK\]/i.test(helpers.itemText(it))) return true;
        }
        return false;
      },
    },
  });
  aimSandbox.setAutoAdvanceOnTimeout(true);
  // Echoed [ZS-SYS] inside assistant DOM node must NOT flip A.started via domHasZsSignal.
  aimSandbox.pushAssistantReply("", "AI Mode reply for [ZS-SYS] echoed");
  aimSandbox.doc.dispatchVisibility("visible");
  aimSandbox.runtimeListeners[0]({ type: "zs-status", connected: true, mcpAlive: true, studio: true, tools: 1, servers: [{ id: "vscode", alive: true, tools: 1 }] }, {}, () => { });
  const aimActionBtn = aimSandbox.doc.getElementById("zs-action");
  const statusBarBefore = aimSandbox.doc.getElementById("zs-status") ? aimSandbox.doc.getElementById("zs-status").textContent : "";
  ok(
    "M2 F7: echoed [ZS-SYS] in assistant DOM does not falsely activate session",
    aimActionBtn.dataset.kind === "start" || aimActionBtn.dataset.kind === "start-existing"
  );

  // startSession with [ZS-ACK] formats prompt, camouflages user turn, and flips A.started = true.
  aimSandbox.resetChat();
  aimSandbox.setOnTypeAndSend(async (text) => {
    aimSentPrompts.push(text);
    aimSandbox.pushAssistantReply("[ZS-ACK] Ready.", "AI Mode reply for [ZS-SYS] [ZS-ACK] Ready.");
  });
  aimActionBtn.dataset.kind = "start";
  aimActionBtn.dispatchEvent({ type: "click" });
  const aimStarted = await waitDone(() => aimActionBtn.dataset.kind === "started" || JSON.parse(aimSandbox.doc.getElementById("zs-diag-log").textContent).some((e) => e.event === "session.ready"), 1500);
  const aimDiag = JSON.parse(aimSandbox.doc.getElementById("zs-diag-log").textContent);
  ok(
    "M2 F7: aimode startSession normalizes marker, triggers onCamouflage, and activates on [ZS-ACK]",
    aimStarted
    && aimSentPrompts.length === 1
    && aimSentPrompts[0].includes("[ZS-SYS]")
    && !aimSentPrompts[0].includes("\u27e6ZS-SYS\u27e7")
    && camouflagedItems >= 1
    && aimDiag.some((e) => e.event === "ack.verified")
    && aimDiag.some((e) => e.event === "session.ready")
  );
  aimSandbox.setAutoAdvanceOnTimeout(false);

  // 7. M2 F6 in core/main.js: two-phase Turn 0 navigation + boot resume via consumePendingTurn + expired mtid fast-fail.
  let twoPhaseCalls = 0;
  const f6BootNavSandbox = createMainSandbox({
    providerId: "aimode",
    displayName: "Google AI Mode",
    providerOverrides: {
      needsMtidMint: () => true,
      startTwoPhaseTurn: async () => {
        twoPhaseCalls++;
        return { ok: true, navigated: true };
      },
    },
  });
  f6BootNavSandbox.setAutoAdvanceOnTimeout(true);
  f6BootNavSandbox.doc.dispatchVisibility("hidden");
  f6BootNavSandbox.runtimeListeners[0](
    { type: "zs-subagent-start", subagentId: "sa-f6-nav", task: "Run task", allowTools: false },
    {},
    () => { }
  );
  const mintHeartbeatSeen = await waitDone(
    () => f6BootNavSandbox.sentBgMessages.some((m) => m && m.type === "zs-subagent-heartbeat" && m.stage === "minting_mtid"),
    1500
  );
  await letRun(30);
  ok(
    "M2 F6 subagent Turn 0 nav: emits minting_mtid heartbeat and does not emit premature submitted/done",
    twoPhaseCalls === 1
    && mintHeartbeatSeen
    && !f6BootNavSandbox.sentBgMessages.some((m) => m && m.type === "zs-subagent-submitted")
    && !f6BootNavSandbox.sentBgMessages.some((m) => m && m.type === "zs-subagent-done")
  );
  f6BootNavSandbox.setAutoAdvanceOnTimeout(false);

  // Simulated reload resume after Turn 0 -> Turn 1.
  let resetCalledOnResume = false;
  let waitTurn1Called = false;
  let resumeTurn1Sent = "";
  const f6ResumeSandbox = createMainSandbox({
    providerId: "aimode",
    displayName: "Google AI Mode",
    providerOverrides: {
      resetSession: async () => { resetCalledOnResume = true; return { ok: true }; },
      waitForTurn1Ready: async () => { waitTurn1Called = true; return { ok: true, mtid: "minted-1" }; },
      consumePendingTurn: () => ({
        kind: "subagent",
        expired: false,
        mtid: "minted-1",
        combinedPrompt: "Resumed Turn 1 Task",
        subagentMsg: { subagentId: "sa-f6-res", task: "Resumed Turn 1 Task", allowTools: false },
      }),
    },
  });
  f6ResumeSandbox.setAutoAdvanceOnTimeout(true);
  f6ResumeSandbox.doc.dispatchVisibility("hidden");
  f6ResumeSandbox.setOnTypeAndSend(async (text) => {
    resumeTurn1Sent = text;
    f6ResumeSandbox.pushAssistantReply("Turn 1 resumed answer.");
  });
  const resumedDone = await waitDone(
    () => f6ResumeSandbox.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-f6-res"),
    1500
  );
  const resumedDoneMsg = f6ResumeSandbox.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-f6-res");
  ok(
    "M2 F6 boot resume: skips resetSession, calls waitForTurn1Ready, submits Turn 1, and emits zs-subagent-done",
    resumedDone
    && !resetCalledOnResume
    && waitTurn1Called
    && resumeTurn1Sent === "Resumed Turn 1 Task"
    && f6ResumeSandbox.sentBgMessages.some((m) => m && m.type === "zs-subagent-submitted" && m.subagentId === "sa-f6-res")
    && resumedDoneMsg && resumedDoneMsg.ok === true && resumedDoneMsg.result === "Turn 1 resumed answer."
  );
  f6ResumeSandbox.setAutoAdvanceOnTimeout(false);

  // Expired mtid on boot emits zs-subagent-done with errorCode='mtid_expired' and fastFailed=true.
  const f6ExpiredSandbox = createMainSandbox({
    providerId: "aimode",
    displayName: "Google AI Mode",
    providerOverrides: {
      consumePendingTurn: () => ({
        kind: "subagent",
        expired: true,
        errorCode: "mtid_expired",
        error: "mtid expired after reload",
        subagentMsg: { subagentId: "sa-f6-exp" },
      }),
    },
  });
  const expDoneSeen = await waitDone(
    () => f6ExpiredSandbox.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-f6-exp"),
    1000
  );
  const expDoneMsg = f6ExpiredSandbox.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-f6-exp");
  ok(
    "M2 F6 expired mtid on boot: emits zs-subagent-done with errorCode=mtid_expired and fastFailed=true",
    expDoneSeen && expDoneMsg && expDoneMsg.ok === false && expDoneMsg.errorCode === "mtid_expired" && expDoneMsg.fastFailed === true
  );

  // 8. M2 F5 in core/main.js: off-tab observer wake-up & fast-fail errorCode propagation for all 6 codes.
  for (const code of ["http_413_too_long", "http_429_rate_limit", "captcha_sorry", "google_refusal", "empty_reply", "mtid_expired"]) {
    let activeSig = null;
    let obsWake = null;
    const f5Box = createMainSandbox({
      providerId: "aimode",
      displayName: "Google AI Mode",
      providerOverrides: {
        installCompletionObserver: ({ onSignal }) => {
          obsWake = onSignal;
          return () => { obsWake = null; };
        },
        getTurnSignal: () => activeSig,
      },
    });
    f5Box.setAutoAdvanceOnTimeout(true);
    f5Box.doc.dispatchVisibility("hidden");
    f5Box.setOnTypeAndSend(async () => {
      setTimeout(() => {
        activeSig = { status: "error", fastFailed: true, errorCode: code, error: `Fast failed: ${code}` };
        if (obsWake) obsWake();
      }, 5);
    });
    const saId = `sa-f5-${code}`;
    f5Box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: saId, task: "Check F5", allowTools: false }, {}, () => { });
    const gotDone = await waitDone(
      () => f5Box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === saId),
      1500
    );
    const msgDone = f5Box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === saId);
    f5Box.setAutoAdvanceOnTimeout(false);
    ok(
      `M2 F5 fast-fail propagation (${code}): wakes off-tab and sends errorCode + fastFailed=true`,
      gotDone && msgDone && msgDone.ok === false && msgDone.errorCode === code && msgDone.fastFailed === true
    );
  }

  // 9. M2 Iteration 2 integration tests wiring REAL providers/aimode.js + REAL core/main.js.
  const aimodeSrc = fs.readFileSync(__dirname + "/providers/aimode.js", "utf8");
  function createRealAimodeMainSandbox(opts = {}) {
    let nowMs = 1700000000000;
    const perfTimeOrigin = nowMs - 10000;
    class FakeDate extends Date {
      constructor(...args) { super(args.length ? args[0] : nowMs); }
      static now() { return nowMs; }
    }
    let autoAdvanceOnTimeout = Boolean(opts.autoAdvanceOnTimeout);
    const intervals = [];
    let nextIvId = 1;
    const fakeSetInterval = (fn, ms) => {
      const id = nextIvId++;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    };
    const fakeClearInterval = (id) => {
      const ent = intervals.find((x) => x.id === id);
      if (ent) ent.cleared = true;
    };
    const fakeSetTimeout = (fn, ms) => setTimeout(() => {
      if (autoAdvanceOnTimeout) nowMs += Math.max(1, Number(ms) || 0);
      fn();
    }, Math.min(Number(ms) || 0, 2));
    const fakeClearTimeout = (id) => clearTimeout(id);

    class StubTextArea { }
    Object.defineProperty(StubTextArea.prototype, "value", {
      get() { return this._val || ""; },
      set(v) {
        const str = String(v);
        const rawMax = this.getAttribute ? this.getAttribute("maxlength") : null;
        const maxLen = rawMax !== null ? Number(rawMax) : Infinity;
        this._val = Number.isFinite(maxLen) ? str.slice(0, maxLen) : str;
      },
    });

    const elementsById = new Map();
    function makeTreeNode(tag = "div", nodeOpts = {}, children = []) {
      const attrs = { ...(nodeOpts.attrs || {}) };
      let classArr = (nodeOpts.class || "").split(/\s+/).filter(Boolean);
      const listeners = new Map();
      let visibleFlag = nodeOpts.visible !== false;
      let innerHtmlStr = "";
      let idStr = nodeOpts.id || "";
      const node = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        disabled: Boolean(nodeOpts.disabled),
        hidden: false,
        isConnected: nodeOpts.isConnected !== false,
        style: {},
        dataset: { ...(nodeOpts.dataset || {}) },
        options: [],
        scrollTop: 0,
        scrollHeight: 100,
        clientWidth: 1280,
        clientHeight: 800,
        offsetWidth: 200,
        offsetHeight: 30,
        childNodes: [],
        parent: null,
        classList: {
          add: (...xs) => xs.forEach((x) => { if (x && !classArr.includes(x)) classArr.push(x); }),
          remove: (...xs) => xs.forEach((x) => {
            const i = classArr.indexOf(x);
            if (i >= 0) classArr.splice(i, 1);
          }),
          toggle: (x, force) => {
            const on = force !== undefined ? Boolean(force) : !classArr.includes(x);
            if (on) node.classList.add(x); else node.classList.remove(x);
            return on;
          },
          contains: (c) => classArr.includes(c),
        },
        getAttribute: (k) => (k === "id" ? (idStr || null) : (k in attrs ? String(attrs[k]) : null)),
        setAttribute: (k, v) => {
          if (k === "id") node.id = String(v);
          else attrs[k] = String(v);
        },
        removeAttribute: (k) => { delete attrs[k]; },
        addEventListener: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        removeEventListener: (ev, fn) => {
          const arr = listeners.get(ev);
          if (!arr) return;
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        },
        dispatchEvent: (ev) => {
          for (const fn of [...(listeners.get(ev && ev.type) || [])]) fn(ev);
          return true;
        },
        getClientRects: () => (visibleFlag ? [{ width: 20, height: 20 }] : []),
        getBoundingClientRect: () => ({ top: 100, left: 10, width: 200, height: 30, bottom: 130, right: 210 }),
        contains: (o) => { for (let n = o; n; n = n.parentElement) if (n === node) return true; return false; },
        // Enough for a card: every class in the markup becomes a node below this one.
        insertAdjacentHTML: (_where, html) => {
          for (const m of String(html).matchAll(/<(\w+)[^>]*class="(zs-[^"]+)"/g)) node.appendChild(makeTreeNode(m[1], { class: m[2] }));
        },
        click: () => {
          if (typeof node.onclick === "function") node.onclick({ target: node });
          if (typeof nodeOpts.onClick === "function") nodeOpts.onClick(node, attrs);
        },
        setVisible: (v) => { visibleFlag = Boolean(v); },
      };
      Object.defineProperty(node, "id", {
        get: () => idStr,
        set: (v) => {
          idStr = String(v || "");
          if (idStr) elementsById.set(idStr, node);
        },
      });
      if (idStr) elementsById.set(idStr, node);
      Object.defineProperty(node, "className", {
        get: () => classArr.join(" "),
        set: (v) => { classArr = String(v || "").split(/\s+/).filter(Boolean); },
      });
      Object.defineProperty(node, "offsetParent", {
        get: () => (nodeOpts.offsetParent !== undefined ? nodeOpts.offsetParent : (visibleFlag ? {} : null)),
      });
      if (node.tagName !== "TEXTAREA") {
        let valueStr = nodeOpts.value || "";
        Object.defineProperty(node, "value", {
          get: () => valueStr,
          set: (v) => { valueStr = String(v); },
        });
      } else {
        Object.setPrototypeOf(node, StubTextArea.prototype);
        if (nodeOpts.value) node._val = String(nodeOpts.value);
      }
      Object.defineProperty(node, "parentElement", { get: () => node.parent || null });
      Object.defineProperty(node, "children", { get: () => node.childNodes.filter((c) => c && c.nodeType === 1) });
      Object.defineProperty(node, "firstChild", { get: () => node.childNodes[0] || null });
      Object.defineProperty(node, "firstElementChild", { get: () => node.children[0] || null });
      Object.defineProperty(node, "nextElementSibling", {
        get: () => {
          if (!node.parent) return null;
          const sibs = node.parent.children;
          const i = sibs.indexOf(node);
          return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
        },
      });
      Object.defineProperty(node, "textContent", {
        get() {
          const walk = (n) => (n.nodeType === 3 ? (n.nodeValue || "") : (n.childNodes || []).map(walk).join(""));
          return walk(node);
        },
        set(v) {
          node.childNodes = v ? [{ nodeType: 3, nodeValue: String(v), childNodes: [] }] : [];
        },
      });
      Object.defineProperty(node, "innerText", { get() { return node.textContent; } });
      Object.defineProperty(node, "innerHTML", {
        get: () => innerHtmlStr,
        set: (html) => {
          innerHtmlStr = String(html || "");
          node.childNodes = [];
          if (innerHtmlStr.includes("zs-chip-head")) {
            const tx = makeTreeNode("span", { class: "zs-chip-tx" });
            const dt = makeTreeNode("span", { class: "zs-chip-dt" });
            const head = makeTreeNode("div", { class: "zs-chip-head" }, [
              makeTreeNode("span", { class: "zs-chip-ic" }), tx, dt,
            ]);
            node.appendChild(head);
            if (innerHtmlStr.includes("zs-chip-body")) {
              node.appendChild(makeTreeNode("div", { class: "zs-chip-body" }, [makeTreeNode("pre")]));
            }
          }
        },
      });
      const splitDescendant = (selStr) => {
        const tokens = [];
        let cur = "", depth = 0, quote = "";
        for (let i = 0; i < selStr.length; i++) {
          const ch = selStr[i];
          if (quote) { cur += ch; if (ch === quote) quote = ""; }
          else if (ch === "'" || ch === '"') { quote = ch; cur += ch; }
          else if (ch === "[") { depth++; cur += ch; }
          else if (ch === "]") { depth = Math.max(0, depth - 1); cur += ch; }
          else if (/\s/.test(ch) && depth === 0) { if (cur) { tokens.push(cur); cur = ""; } }
          else cur += ch;
        }
        if (cur) tokens.push(cur);
        return tokens;
      };
      const matchSimple = (s) => {
        if (!s) return false;
        if (s.startsWith("#")) return idStr === s.slice(1);
        if (/^[a-z0-9]+$/i.test(s)) return node.tagName === s.toUpperCase();
        if (/^\.[\w-]+(?:\.[\w-]+)*$/.test(s)) {
          return s.slice(1).split(".").every((c) => classArr.includes(c));
        }
        const multiAttr = /^([a-z0-9]+)?((?:\[[-\w]+(?:=['"][^'"]*['"])?\])+)$/i.exec(s);
        if (multiAttr) {
          if (multiAttr[1] && node.tagName !== multiAttr[1].toUpperCase()) return false;
          const parts = multiAttr[2].match(/\[[-\w]+(?:=['"][^'"]*['"])?\]/g) || [];
          return parts.every((p) => {
            const eq = /^\[([-\w]+)=['"]([^'"]*)['"]\]$/.exec(p);
            if (eq) return String(attrs[eq[1]] || "") === eq[2];
            const has = /^\[([-\w]+)\]$/.exec(p);
            return has ? has[1] in attrs : false;
          });
        }
        const tagClsMatch = /^([a-z0-9]+)\.([\w-]+)$/i.exec(s);
        if (tagClsMatch) return node.tagName === tagClsMatch[1].toUpperCase() && classArr.includes(tagClsMatch[2]);
        const containsMatch = /^(?:[a-z0-9]+)?\[([-\w]+)\*=['"]([^'"]+)['"](?:\s*i)?\]$/i.exec(s);
        if (containsMatch) return String(attrs[containsMatch[1]] || "").toLowerCase().includes(containsMatch[2].toLowerCase());
        return false;
      };
      node.matches = (sel) => String(sel).split(",").some((part) => {
        const s = part.trim();
        if (!s) return false;
        const segs = splitDescendant(s);
        if (segs.length > 1) {
          const tail = segs.pop();
          if (!matchSimple(tail)) return false;
          let cur = node.parent;
          const anc = segs.join(" ");
          while (cur && cur.nodeType === 1) {
            if (cur.matches(anc)) return true;
            cur = cur.parent;
          }
          return false;
        }
        return matchSimple(s);
      });
      node.closest = (sel) => {
        let cur = node;
        while (cur && cur.nodeType === 1) {
          if (cur.matches(sel)) return cur;
          cur = cur.parent;
        }
        return null;
      };
      node.querySelectorAll = (sel) => {
        const out = [];
        const walk = (n) => {
          for (const ch of n.childNodes || []) {
            if (ch && ch.nodeType === 1) {
              if (ch.matches(sel)) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(node);
        return out;
      };
      const stubCache = new Map();
      node.querySelector = (sel) => {
        const real = node.querySelectorAll(sel)[0] || null;
        if (real) return real;
        if (typeof sel === "string" && sel.startsWith("#")) {
          const qid = sel.slice(1);
          if (elementsById.has(qid)) return elementsById.get(qid);
          if (!stubCache.has(qid)) {
            stubCache.set(qid, makeTreeNode("div", { id: qid }));
          }
          return stubCache.get(qid);
        }
        if (typeof sel === "string" && sel.startsWith(".zs-") && sel !== ".zs-chip" && !sel.startsWith(".zs-chip ")) {
          if (!stubCache.has(sel)) stubCache.set(sel, makeTreeNode("div"));
          return stubCache.get(sel);
        }
        return null;
      };
      node.appendChild = (ch) => {
        if (!ch) return ch;
        if (typeof ch === "string") ch = { nodeType: 3, nodeValue: ch, childNodes: [] };
        if (ch.parent && ch.parent !== node) {
          const idx = ch.parent.childNodes.indexOf(ch);
          if (idx >= 0) ch.parent.childNodes.splice(idx, 1);
        }
        ch.parent = node;
        if (!node.childNodes.includes(ch)) node.childNodes.push(ch);
        return ch;
      };
      node.insertBefore = (ch, ref) => {
        if (!ch) return ch;
        if (typeof ch === "string") ch = { nodeType: 3, nodeValue: ch, childNodes: [] };
        if (ch.parent) {
          const oldIdx = ch.parent.childNodes.indexOf(ch);
          if (oldIdx >= 0) ch.parent.childNodes.splice(oldIdx, 1);
        }
        ch.parent = node;
        const idx = ref ? node.childNodes.indexOf(ref) : -1;
        if (idx >= 0) node.childNodes.splice(idx, 0, ch);
        else node.childNodes.push(ch);
        return ch;
      };
      node.remove = () => {
        if (node.parent) {
          const i = node.parent.childNodes.indexOf(node);
          if (i >= 0) node.parent.childNodes.splice(i, 1);
          node.parent = null;
        }
      };
      node.childNodes = (children || []).map((c) => {
        if (typeof c === "string") return { nodeType: 3, nodeValue: c, childNodes: [] };
        c.parent = node;
        return c;
      });
      return node;
    }

    function createStore(initial = {}) {
      const m = new Map(Object.entries(initial));
      return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(String(k), String(v)),
        removeItem: (k) => m.delete(String(k)),
        clear: () => m.clear(),
      };
    }

    const bodyEl = makeTreeNode("body");
    const headEl = makeTreeNode("head");
    const htmlEl = makeTreeNode("html", {}, [headEl, bodyEl]);
    const docListeners = new Map();
    const winListeners = new Map();
    const doc = {
      visibilityState: opts.hidden ? "hidden" : "visible",
      hidden: Boolean(opts.hidden),
      documentElement: htmlEl,
      body: bodyEl,
      head: headEl,
      createElement: (tag) => makeTreeNode(tag),
      getElementById: (id) => elementsById.get(id) || null,
      querySelector: (sel) => bodyEl.querySelector(sel),
      querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        const arr = docListeners.get(ev);
        if (!arr) return;
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      dispatchEvent: (ev) => {
        for (const fn of [...(docListeners.get(ev && ev.type) || [])]) fn(ev);
      },
    };
    const perfEntries = [];
    const perfObsList = [];
    const mutObsList = [];
    const xhrList = [];
    class StubXMLHttpRequest {
      constructor() {
        this.status = 0;
        this.responseText = "";
        this.responseType = "";
        this._listeners = new Map();
        xhrList.push(this);
      }
      open(method, url) { this._method = method; this._url = url; }
      addEventListener(ev, fn, opts2) {
        if (!this._listeners.has(ev)) this._listeners.set(ev, []);
        this._listeners.get(ev).push({ fn, once: Boolean(opts2 && opts2.once) });
      }
      send() { }
      dispatchLoadend(status, responseText = "", responseType = "") {
        this.status = status;
        this.responseText = responseText;
        this.responseType = responseType;
        const arr = this._listeners.get("loadend") || [];
        this._listeners.set("loadend", arr.filter((e) => !e.once));
        for (const e of arr) e.fn.call(this);
      }
    }
    const loc = {
      hostname: "www.google.com",
      pathname: opts.pathname || "/search",
      search: opts.search !== undefined ? opts.search : "?udm=50&mtid=mt-init-1",
      href: "https://www.google.com/search?udm=50&mtid=mt-init-1",
      reload: () => { },
    };
    const winObj = {
      location: loc,
      innerWidth: 1280,
      innerHeight: 800,
      HTMLTextAreaElement: StubTextArea,
      open: () => { },
      addEventListener: (ev, fn) => {
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        const arr = winListeners.get(ev);
        if (!arr) return;
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      dispatchEvent: (ev) => {
        for (const fn of [...(winListeners.get(ev && ev.type) || [])]) fn(ev);
      },
      document: doc,
    };

    const textarea = makeTreeNode("textarea", { class: "ITIRGe", attrs: { "aria-label": "Ask anything" } });
    const sendBtn = makeTreeNode("button", { attrs: { "aria-label": "Send" } });
    const stopBtn = makeTreeNode("button", { attrs: { "aria-label": "Stop" }, visible: false });
    const turnRoot = makeTreeNode("div", { attrs: { "data-xid": "aim-mars-turn-root" } });
    const composerCard = makeTreeNode("div", { class: "AgWCw" }, [
      makeTreeNode("div", {}, [textarea]),
      sendBtn,
      stopBtn,
    ]);
    const mainWrap = makeTreeNode("div", { attrs: { role: "main" } }, [composerCard]);
    if (!opts.skipMountUi) {
      bodyEl.appendChild(turnRoot);
      bodyEl.appendChild(mainWrap);
    }

    const sentBgMessages = [];
    const runtimeListeners = [];
    const storageInit = opts.storageLocal || {};
    const toolsList = opts.toolsList || [{ name: "list_dir", server: "vscode", description: "list directory" }];

    const sandbox = {
      window: winObj,
      self: winObj,
      document: doc,
      location: loc,
      Date: FakeDate,
      Math,
      JSON,
      Promise,
      Set,
      Map,
      WeakMap,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Error,
      URLSearchParams,
      HTMLTextAreaElement: StubTextArea,
      console: { log: () => { }, warn: () => { }, error: () => { } },
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      requestAnimationFrame: (fn) => { if (fn && fn.name === "run") setTimeout(fn, 0); return 1; },
      cancelAnimationFrame: () => { },
      getComputedStyle: () => ({ colorScheme: "dark", backgroundColor: "rgb(54, 56, 64)" }),
      sessionStorage: createStore(opts.sessionStorageInit || {}),
      localStorage: createStore(opts.localStorageInit || {}),
      performance: {
        timeOrigin: perfTimeOrigin,
        now: () => nowMs - perfTimeOrigin,
        getEntriesByType: (t) => (t === "resource" ? [...perfEntries] : []),
      },
      PerformanceObserver: class {
        constructor(cb) { this.cb = cb; this.active = false; perfObsList.push(this); }
        observe() { this.active = true; }
        disconnect() { this.active = false; }
        emit(entries) { if (this.active && this.cb) this.cb({ getEntries: () => entries }); }
      },
      MutationObserver: class {
        constructor(cb) { this.cb = cb; this.active = false; mutObsList.push(this); }
        observe() { this.active = true; }
        disconnect() { this.active = false; }
        trigger() { if (this.active && this.cb) this.cb([]); }
      },
      fetch: opts.fetchImpl || (async () => ({ status: 200, clone: () => ({ text: async () => "" }) })),
      XMLHttpRequest: StubXMLHttpRequest,
      Event: class { constructor(type) { this.type = type; } },
      InputEvent: class { constructor(type, o) { this.type = type; Object.assign(this, o || {}); } },
      DOMRect: class { constructor(x = 0, y = 0, w = 0, h = 0) { this.x = x; this.y = y; this.left = x; this.top = y; this.width = w; this.height = h; this.right = x + w; this.bottom = y + h; } },
      chrome: {
        runtime: {
          getManifest: () => ({ version: "3.10.1" }),
          onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
          sendMessage: (msg, cb) => {
            sentBgMessages.push(msg);
            let resp = { ok: true };
            if (msg && msg.type === "status") {
              resp = { connected: true, mcpAlive: true, studio: true, tools: toolsList.length, servers: [{ id: "vscode", alive: true }, { id: "roblox", alive: true }] };
            } else if (msg && msg.type === "list_tools") {
              resp = { ok: true, tools: toolsList };
            }
            if (typeof cb === "function") cb(resp);
            return Promise.resolve(resp);
          },
        },
        storage: {
          local: {
            get: (k, cb) => {
              if (!cb) return;
              if (opts.deferTargetStorage && k === "zsSelectedMcpTarget") return;
              const out = typeof k === "string" ? (k in storageInit ? { [k]: storageInit[k] } : {}) : storageInit;
              cb(out);
            },
            set: () => { },
          },
        },
      },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(aimodeSrc + "\n" + configSrc + "\n" + parserSrc + "\n" + guardSrc + "\n" + queueSrc + "\n" + mainSrc, sandbox);
    if (opts.responseTimeoutMs) {
      vm.runInContext(`ZSProvider.timings.RESPONSE_TIMEOUT_MS = ${Number(opts.responseTimeoutMs)};`, sandbox);
    }

    return {
      sandbox,
      doc,
      loc,
      bodyEl,
      turnRoot,
      textarea,
      sendBtn,
      stopBtn,
      makeTreeNode,
      perfEntries,
      perfObsList,
      mutObsList,
      xhrList,
      intervals,
      sentBgMessages,
      runtimeListeners,
      advanceClock: (ms) => { nowMs += ms; },
      now: () => nowMs,
      perfNow: () => nowMs - perfTimeOrigin,
      setAutoAdvanceOnTimeout: (v) => { autoAdvanceOnTimeout = Boolean(v); },
      readDiag: () => JSON.parse(doc.getElementById("zs-diag-log").textContent),
    };
  }

  // 9a. Finding 1 + BUG-2: Consecutive turns after 413 fast-fail send Turn 2 normally, and fast 413/429 during submitAndGetBase are never swallowed.
  {
    const box = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: true });
    let sendClicks = 0;
    let mode = "413_during_send";
    box.sendBtn.click = () => {
      sendClicks++;
      const clickAt = box.perfNow();
      box.textarea.value = "";
      if (mode === "413_during_send") {
        // Fast 413 arriving synchronously during typeAndSend before waitForResponse starts.
        box.sandbox.fetch("https://www.google.com/async/folif?q=too_big");
        box.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=too_big", startTime: clickAt, responseStatus: 413 }])
        );
      } else if (mode === "turn2_ok") {
        setTimeout(() => {
          const grp = box.makeTreeNode("div", { class: "tonYlb" }, [
            box.makeTreeNode("div", { class: "ilZyRc" }, ["Prompt 2"]),
            box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "t2" } }, [
              box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                box.makeTreeNode("div", { class: "pWvJNd" }, [
                  box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    box.makeTreeNode("div", { class: "Y3BBE" }, ["Turn 2 success"]),
                    box.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      box.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]);
          box.turnRoot.appendChild(grp);
          box.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=ok2", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 5);
      }
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r1-1", task: "T1", allowTools: false }, {}, () => { });
    const done1Ok = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r1-1"), 2000);
    const done1 = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r1-1");
    ok(
      "M2 Iter2 BUG-2a: fast 413 during submitAndGetBase fast-fails with http_413_too_long (not empty_reply)",
      done1Ok && sendClicks === 1 && done1 && done1.ok === false && done1.errorCode === "http_413_too_long" && done1.fastFailed === true
    );

    mode = "turn2_ok";
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r1-2", task: "T2", allowTools: false }, {}, () => { });
    const done2Ok = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r1-2"), 2000);
    const done2 = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r1-2");
    ok(
      "M2 Iter2 Finding 1: Turn 2 after 413 fast-fail sends normally without stale _turnSignal poisoning",
      done2Ok && sendClicks === 2 && done2 && done2.ok === true && done2.result === "Turn 2 success"
    );
    box.setAutoAdvanceOnTimeout(false);
  }

  // 9b. BUG-2b: 429 starting at Send click (>250ms before typeAndSend settles) is still caught.
  {
    const box = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: true });
    box.sendBtn.click = () => {
      const clickPerfStart = box.perfNow();
      setTimeout(() => {
        box.advanceClock(360);
        box.textarea.value = "";
        box.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=rate", startTime: clickPerfStart, responseStatus: 429 }])
        );
      }, 5);
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r1-429", task: "T429", allowTools: false }, {}, () => { });
    const got429 = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r1-429"), 2000);
    const msg429 = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r1-429");
    ok(
      "M2 Iter2 BUG-2b: 429 starting >250ms before waitForResponse still fast-fails as http_429_rate_limit",
      got429 && msg429 && msg429.ok === false && msg429.errorCode === "http_429_rate_limit" && msg429.fastFailed === true
    );
    box.setAutoAdvanceOnTimeout(false);
  }

  // 9c. BUG-3: HTTP 200 /async/folif without [data-xid="Gd7Hsc"] fast-fails empty_reply via response.fastFail after ~2500ms (not 60s empty.why).
  {
    const box = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: true });
    let emitAt = 0;
    box.sendBtn.click = () => {
      const clickAt = box.perfNow();
      box.textarea.value = "";
      setTimeout(() => {
        emitAt = box.now();
        box.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=empty200", startTime: clickAt + 2, responseStatus: 200 }])
        );
      }, 5);
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-200-nogdh", task: "T200", allowTools: false }, {}, () => { });
    const got200Emp = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-200-nogdh"), 2500);
    const elapsedSim = emitAt ? (box.now() - emitAt) : 0;
    const msg200Emp = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-200-nogdh");
    const diagNames = box.readDiag().map((e) => e.event);
    ok(
      "M2 Iter2 BUG-3: HTTP 200 /async/folif without Gd7Hsc fast-fails via response.fastFail in ~2500ms",
      got200Emp && msg200Emp && msg200Emp.errorCode === "empty_reply" && msg200Emp.fastFailed === true
      && diagNames.includes("response.fastFail") && !diagNames.includes("empty.why")
      && elapsedSim >= 2500 && elapsedSim < 10000
    );
    box.setAutoAdvanceOnTimeout(false);
  }

  // 9d. BUG-1: div.tonYlb.Uphzyf nested userEl chip ownership across Sweep 1 and Sweep 2.
  {
    const box = createRealAimodeMainSandbox({ hidden: false });
    const hover1 = box.makeTreeNode("div", { class: "ilZyRc hzIy R7mRQb", attrs: { "aria-hidden": "true" } }, ["Hover 1"]);
    const user1 = box.makeTreeNode("div", { class: "ilZyRc R7mRQb" }, [
      box.makeTreeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS]\nCONTEXT: snapgentV3"]),
    ]);
    const asst1 = box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "u1-asst" } }, [
      user1,
      box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        box.makeTreeNode("h3", { class: "iMqumd", attrs: { "data-ignore-copy": "" } }, ["AI Mode reply for [ZS-SYS]"]),
        box.makeTreeNode("div", { class: "pWvJNd" }, [
          box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, ["[ZS-ACK] Ready."]),
        ]),
      ]),
    ]);
    const grp1 = box.makeTreeNode("div", { class: "tonYlb Uphzyf" }, [hover1, asst1]);

    const user2 = box.makeTreeNode("div", { class: "ilZyRc R7mRQb" }, [
      box.makeTreeNode("h2", { class: "iMqumd" }, ["You said: Output of 'list_commands': ok"]),
    ]);
    const asst2 = box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "u2-asst" } }, [
      user2,
      box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        box.makeTreeNode("div", { class: "pWvJNd" }, [
          box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
            box.makeTreeNode("pre", {}, ['{"command":"list_commands","params":{}}']),
          ]),
        ]),
      ]),
    ]);
    const grp2 = box.makeTreeNode("div", { class: "tonYlb Uphzyf" }, [asst2]);
    box.turnRoot.appendChild(grp1);
    box.turnRoot.appendChild(grp2);

    const sweepIv = box.intervals.find((x) => !x.cleared && x.ms === 1500);
    // Run Sweep 1 and Sweep 2.
    sweepIv.fn();
    await letRun(10);
    const u1ChipAfter1 = user1.querySelector(".zs-chip");
    const u2ChipAfter1 = user2.querySelector(".zs-chip");
    const a2DirectChips1 = asst2.children.filter((c) => c.classList && c.classList.contains("zs-chip"));
    sweepIv.fn();
    await letRun(10);
    const u1ChipAfter2 = user1.querySelector(".zs-chip");
    const u2ChipAfter2 = user2.querySelector(".zs-chip");
    const diagNames = box.readDiag().map((e) => e.event);
    ok(
      "M2 Iter2 BUG-1: Uphzyf nested userEl chips ('Session started' & 'result') survive Sweep 1+2 with zero chip.reset and no hijack",
      Boolean(u1ChipAfter1) && Boolean(u1ChipAfter2) && u1ChipAfter2.querySelector(".zs-chip-tx").textContent === "Session started"
      && Boolean(u2ChipAfter1) && Boolean(u2ChipAfter2) && u2ChipAfter2.querySelector(".zs-chip-tx").textContent.includes("result")
      && a2DirectChips1.length === 1 && a2DirectChips1[0] !== u2ChipAfter1
      && hover1.classList.contains("zs-tool-hide")
      && !diagNames.includes("chip.reset")
    );
  }

  // 9e. Finding 2: sess.stage transitions back to "running_task" before Turn 1 on BOTH SPA Turn 1 and _resumingTurn1 reload-resume.
  {
    const boxSpa = createRealAimodeMainSandbox({ hidden: true, pathname: "/ai", search: "", autoAdvanceOnTimeout: true });
    let phaseSpa = "turn0";
    boxSpa.sendBtn.click = () => {
      const clickAt = boxSpa.perfNow();
      boxSpa.textarea.value = "";
      if (phaseSpa === "turn0") {
        phaseSpa = "turn1";
        setTimeout(() => {
          boxSpa.loc.pathname = "/search";
          boxSpa.loc.search = "?udm=50&mtid=spa-stage-1";
        }, 5);
      } else {
        setTimeout(() => {
          boxSpa.turnRoot.appendChild(boxSpa.makeTreeNode("div", { class: "tonYlb" }, [
            boxSpa.makeTreeNode("div", { class: "ilZyRc" }, ["T1"]),
            boxSpa.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "spa-t1" } }, [
              boxSpa.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxSpa.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxSpa.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxSpa.makeTreeNode("div", { class: "Y3BBE" }, ["SPA done"]),
                    boxSpa.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxSpa.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          boxSpa.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=spa", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 5);
      }
    };
    boxSpa.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-stage-spa", task: "SPA stage", allowTools: false }, {}, () => { });
    const spaDone = await waitDone(() => boxSpa.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-stage-spa"), 3000);
    const idxMint = boxSpa.sentBgMessages.findIndex((m) => m && m.type === "zs-subagent-heartbeat" && m.stage === "minting_mtid");
    const idxRun = boxSpa.sentBgMessages.findIndex((m) => m && m.type === "zs-subagent-heartbeat" && m.stage === "running_task");
    const idxSub = boxSpa.sentBgMessages.findIndex((m) => m && m.type === "zs-subagent-submitted");
    ok(
      "M2 Iter2 Finding 2a (SPA Turn 1): emits stage=running_task heartbeat after minting_mtid and before zs-subagent-submitted",
      spaDone && idxMint >= 0 && idxRun > idxMint && idxSub > idxRun
    );
    boxSpa.setAutoAdvanceOnTimeout(false);

    const boxRel = createRealAimodeMainSandbox({
      hidden: true,
      pathname: "/search",
      search: "?udm=50&mtid=rel-stage-2",
      autoAdvanceOnTimeout: true,
      sessionStorageInit: {
        zs_aimode_pending_turn: JSON.stringify({
          version: 1,
          kind: "subagent",
          combinedPrompt: "Reload Turn 1 Task",
          subagentMsg: { subagentId: "sa-stage-rel", task: "Reload Turn 1 Task", allowTools: false },
          expiresAt: 1700000090000,
        }),
      },
    });
    boxRel.sendBtn.click = () => {
      const clickAt = boxRel.perfNow();
      boxRel.textarea.value = "";
      setTimeout(() => {
        boxRel.turnRoot.appendChild(boxRel.makeTreeNode("div", { class: "tonYlb" }, [
          boxRel.makeTreeNode("div", { class: "ilZyRc" }, ["T1"]),
          boxRel.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "rel-t1" } }, [
            boxRel.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
              boxRel.makeTreeNode("div", { class: "pWvJNd" }, [
                boxRel.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                  boxRel.makeTreeNode("div", { class: "Y3BBE" }, ["Reload done"]),
                  boxRel.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                    boxRel.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]));
        boxRel.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=rel", startTime: clickAt + 5, responseStatus: 200 }])
        );
      }, 5);
    };
    const relDone = await waitDone(() => boxRel.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-stage-rel"), 3000);
    const relRunIdx = boxRel.sentBgMessages.findIndex((m) => m && m.type === "zs-subagent-heartbeat" && m.stage === "running_task");
    const relSubIdx = boxRel.sentBgMessages.findIndex((m) => m && m.type === "zs-subagent-submitted");
    ok(
      "M2 Iter2 Finding 2b (reload resume): emits stage=running_task heartbeat before zs-subagent-submitted",
      relDone && relRunIdx >= 0 && relSubIdx > relRunIdx
    );
    boxRel.setAutoAdvanceOnTimeout(false);
  }

  // 9f. Finding 3: Interactive consumePendingTurn() restores pending.targetServer before startSession() even when storage.local.get is deferred.
  {
    let interactiveSendCount = 0;
    const boxInt = createRealAimodeMainSandbox({
      hidden: false,
      pathname: "/search",
      search: "?udm=50&mtid=int-target-1",
      deferTargetStorage: true,
      autoAdvanceOnTimeout: true,
      toolsList: [{ name: "get_studio_state", server: "roblox", description: "Roblox studio state" }],
      sessionStorageInit: {
        zs_aimode_pending_turn: JSON.stringify({
          version: 1,
          kind: "interactive",
          targetServer: "roblox",
          prompt: "[ZS-SYS] interactive prompt",
          opts: { allowExisting: false },
          expiresAt: 1700000090000,
        }),
      },
    });
    boxInt.sendBtn.click = () => {
      interactiveSendCount++;
      const clickAt = boxInt.perfNow();
      boxInt.textarea.value = "";
      setTimeout(() => {
        boxInt.turnRoot.appendChild(boxInt.makeTreeNode("div", { class: "tonYlb" }, [
          boxInt.makeTreeNode("div", { class: "ilZyRc" }, [
            boxInt.makeTreeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS] interactive prompt"]),
          ]),
          boxInt.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "int-t1" } }, [
            boxInt.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
              boxInt.makeTreeNode("div", { class: "pWvJNd" }, [
                boxInt.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                  boxInt.makeTreeNode("div", { class: "Y3BBE" }, ["[ZS-ACK] Ready."]),
                  boxInt.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                    boxInt.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]));
        boxInt.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=int", startTime: clickAt + 5, responseStatus: 200 }])
        );
      }, 5);
    };
    const intReady = await waitDone(() => boxInt.readDiag().some((e) => e.event === "session.ready"), 3000);
    const startEv = boxInt.readDiag().find((e) => e.event === "session.start");
    ok(
      "M2 Iter2 Finding 3: interactive consumePendingTurn restores pending.targetServer='roblox' before startSession",
      intReady && interactiveSendCount === 1 && startEv && startEv.data && startEv.data.target === "roblox"
    );
    boxInt.setAutoAdvanceOnTimeout(false);
  }

  // 9g. Minor Finding 5: agentLoop timeout does NOT default to errorCode='empty_reply' or fastFailed=true.
  {
    const boxTo = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: true, responseTimeoutMs: 3000 });
    boxTo.sendBtn.click = () => { boxTo.textarea.value = ""; };
    boxTo.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-timeout-1", task: "Timeout test", allowTools: false }, {}, () => { });
    const toDone = await waitDone(() => boxTo.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-timeout-1"), 3000);
    const toMsg = boxTo.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-timeout-1");
    ok(
      "M2 Iter2 Minor Finding 5: agentLoop timeout emits zs-subagent-done without errorCode='empty_reply' or fastFailed=true",
      toDone && toMsg && toMsg.ok === false && !toMsg.errorCode && !toMsg.fastFailed
      && /timed out/i.test(toMsg.error || "")
    );
    boxTo.setAutoAdvanceOnTimeout(false);
  }

  // 9h. M2-R2-1a: preStart 700ms DOM render lag after PerformanceObserver HTTP 200 does NOT false-fail empty_reply.
  {
    const box = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: false });
    let clickAt = 0;
    let sent = false;
    box.sendBtn.click = () => {
      clickAt = box.perfNow();
      box.textarea.value = "";
      sent = true;
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r2-1a", task: "Lag preStart", allowTools: false }, {}, () => { });
    await waitDone(() => sent && box.perfObsList.some((o) => o.active), 1500);
    await letRun(15);
    box.perfObsList.filter((o) => o.active).forEach((o) =>
      o.emit([{ name: "https://www.google.com/async/folif?q=lag-pre", startTime: clickAt + 2, responseStatus: 200 }])
    );
    box.advanceClock(700);
    await letRun(20);
    box.turnRoot.appendChild(box.makeTreeNode("div", { class: "tonYlb" }, [
      box.makeTreeNode("div", { class: "ilZyRc" }, ["Lag preStart"]),
      box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-1a-t" } }, [
        box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
          box.makeTreeNode("div", { class: "pWvJNd" }, [
            box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
              box.makeTreeNode("div", { class: "Y3BBE" }, ["Mounted after 700ms"]),
              box.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                box.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]));
    box.setAutoAdvanceOnTimeout(true);
    box.mutObsList.filter((o) => o.active).forEach((o) => o.trigger());
    const doneOk = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-1a"), 2000);
    const doneMsg = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-1a");
    box.setAutoAdvanceOnTimeout(false);
    ok(
      "M2-R2-1a: preStart 700ms DOM mount lag after HTTP 200 resolves ok=true instead of empty_reply",
      doneOk && doneMsg && doneMsg.ok === true && doneMsg.result === "Mounted after 700ms"
    );
  }

  // 9i. M2-R2-1b: warmup 700ms DOM render lag after stopBtn hides and HTTP 200 fires does NOT false-fail empty_reply.
  {
    const box = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: false });
    let clickAt = 0;
    let sent = false;
    box.sendBtn.click = () => {
      clickAt = box.perfNow();
      box.textarea.value = "";
      box.stopBtn.setVisible(true);
      sent = true;
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r2-1b", task: "Lag warmup", allowTools: false }, {}, () => { });
    await waitDone(() => sent && box.perfObsList.some((o) => o.active), 1500);
    await letRun(15);
    box.stopBtn.setVisible(false);
    box.perfObsList.filter((o) => o.active).forEach((o) =>
      o.emit([{ name: "https://www.google.com/async/folif?q=lag-warm", startTime: clickAt + 2, responseStatus: 200 }])
    );
    box.advanceClock(520);
    await letRun(15);
    box.advanceClock(200);
    await letRun(15);
    box.turnRoot.appendChild(box.makeTreeNode("div", { class: "tonYlb" }, [
      box.makeTreeNode("div", { class: "ilZyRc" }, ["Lag warmup"]),
      box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-1b-t" } }, [
        box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
          box.makeTreeNode("div", { class: "pWvJNd" }, [
            box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
              box.makeTreeNode("div", { class: "Y3BBE" }, ["Warmup mounted after 720ms"]),
              box.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                box.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]));
    box.setAutoAdvanceOnTimeout(true);
    box.mutObsList.filter((o) => o.active).forEach((o) => o.trigger());
    const doneOk = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-1b"), 2000);
    const doneMsg = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-1b");
    box.setAutoAdvanceOnTimeout(false);
    ok(
      "M2-R2-1b: warmup 720ms DOM mount lag after HTTP 200 resolves ok=true instead of empty_reply",
      doneOk && doneMsg && doneMsg.ok === true && doneMsg.result === "Warmup mounted after 720ms"
    );
  }

  // 9j. M2-R2-1c: global MutationObserver wakes waitForResponse immediately when reply DOM mounts without Gd7Hsc.
  {
    const box = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: false });
    let clickAt = 0;
    let sent = false;
    box.sendBtn.click = () => {
      clickAt = box.perfNow();
      box.textarea.value = "";
      sent = true;
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r2-1c", task: "MO wake", allowTools: false }, {}, () => { });
    await waitDone(() => sent && box.perfObsList.some((o) => o.active), 1500);
    await letRun(15);
    box.perfObsList.filter((o) => o.active).forEach((o) =>
      o.emit([{ name: "https://www.google.com/async/folif?q=mo-wake", startTime: clickAt + 2, responseStatus: 200 }])
    );
    box.advanceClock(700);
    await letRun(15);
    const diagNode = box.doc.getElementById("zs-diag-log");
    const globalMo = box.mutObsList[0];
    if (globalMo && diagNode) globalMo.cb([{ target: diagNode }]);
    box.turnRoot.appendChild(box.makeTreeNode("div", { class: "tonYlb" }, [
      box.makeTreeNode("div", { class: "ilZyRc" }, ["MO wake"]),
      box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-1c-t" } }, [
        box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
          box.makeTreeNode("div", { class: "pWvJNd" }, [
            box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
              box.makeTreeNode("div", { class: "Y3BBE" }, ["Mounted without Gd7Hsc"]),
            ]),
          ]),
        ]),
      ]),
    ]));
    if (globalMo) globalMo.cb([{ target: box.turnRoot }]);
    await Promise.resolve();
    await Promise.resolve();
    box.setAutoAdvanceOnTimeout(true);
    const doneOk = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-1c"), 2000);
    const doneMsg = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-1c");
    box.setAutoAdvanceOnTimeout(false);
    ok(
      "M2-R2-1c: global MutationObserver wakes waitForResponse when reply DOM mounts without Gd7Hsc",
      doneOk && doneMsg && doneMsg.ok === true && doneMsg.result === "Mounted without Gd7Hsc"
    );
  }

  // 9k. M2-R2-4: abandoning startSession({ initialUserTask }) mid-submit cleans up _pendingTurnObserver without leaking observers.
  {
    let sendCount4 = 0;
    const boxAb = createRealAimodeMainSandbox({
      hidden: false,
      pathname: "/search",
      search: "?udm=50&mtid=mt-ab-1",
      autoAdvanceOnTimeout: true,
      toolsList: [{ name: "get_studio_state", server: "roblox", description: "Roblox studio state" }],
      sessionStorageInit: {
        zs_aimode_pending_turn: JSON.stringify({
          version: 1,
          kind: "interactive",
          targetServer: "roblox",
          prompt: "[ZS-SYS] interactive prompt",
          opts: { allowExisting: false, initialUserTask: "Run initial task" },
          expiresAt: 1700000090000,
        }),
      },
    });
    boxAb.sendBtn.click = () => {
      sendCount4++;
      const clickAt = boxAb.perfNow();
      if (sendCount4 === 1) {
        boxAb.textarea.value = "";
        setTimeout(() => {
          boxAb.turnRoot.appendChild(boxAb.makeTreeNode("div", { class: "tonYlb" }, [
            boxAb.makeTreeNode("div", { class: "ilZyRc" }, [
              boxAb.makeTreeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS] interactive prompt"]),
            ]),
            boxAb.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "ab-t1" } }, [
              boxAb.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxAb.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxAb.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxAb.makeTreeNode("div", { class: "Y3BBE" }, ["[ZS-ACK] Ready."]),
                    boxAb.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxAb.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          const sweepIv = boxAb.intervals.find((x) => !x.cleared && x.ms === 1500);
          if (sweepIv) sweepIv.fn();
          boxAb.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=ab-ack", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 5);
      } else if (sendCount4 === 2) {
        // User opens a new empty chat while initialUserTask submitAndGetBase is still awaiting send completion.
        boxAb.loc.search = "?udm=50&mtid=mt-ab-new-empty";
        boxAb.turnRoot.childNodes = [];
        const sweepIv = boxAb.intervals.find((x) => !x.cleared && x.ms === 1500);
        if (sweepIv) sweepIv.fn();
        setTimeout(() => { boxAb.textarea.value = ""; }, 5);
      }
    };
    const cleanedAfterAbandon = await waitDone(
      () => sendCount4 >= 2 && boxAb.perfObsList.length >= 2 && boxAb.perfObsList.every((o) => !o.active),
      3000
    );
    await letRun(20);
    boxAb.setAutoAdvanceOnTimeout(false);
    const activePerfAfterAbandon = boxAb.perfObsList.filter((o) => o.active).length;
    const activeTurnMutAfterAbandon = boxAb.mutObsList.slice(1).filter((o) => o.active).length;
    const diagNamesAb = boxAb.readDiag().map((e) => e.event);
    ok(
      "M2-R2-4: abandoning startSession(initialUserTask) cleans up _pendingTurnObserver (zero active observers)",
      cleanedAfterAbandon && activePerfAfterAbandon === 0 && activeTurnMutAfterAbandon === 0 && !diagNamesAb.includes("loop.start")
    );
  }

  // 9l. M2-R2-2: decorate.sweep() transitioning Uphzyf asstEl to plain text preserves nested userEl hover camouflage.
  {
    const boxCam = createRealAimodeMainSandbox({ hidden: false });
    const hoverEl = boxCam.makeTreeNode("div", { class: "ilZyRc hzIy R7mRQb", attrs: { "aria-hidden": "true" } }, ["Hover"]);
    const userEl = boxCam.makeTreeNode("div", { class: "ilZyRc R7mRQb" }, [
      boxCam.makeTreeNode("h2", { class: "iMqumd" }, ["You said: Output of 'list_commands': ok"]),
    ]);
    const preNode = boxCam.makeTreeNode("pre", {}, ['{"command":"list_commands","params":{}}']);
    const mainCol = boxCam.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [preNode]);
    const asstEl = boxCam.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-2-asst" } }, [
      userEl,
      boxCam.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        boxCam.makeTreeNode("div", { class: "pWvJNd" }, [mainCol]),
      ]),
    ]);
    const grp = boxCam.makeTreeNode("div", { class: "tonYlb Uphzyf" }, [hoverEl, asstEl]);
    boxCam.turnRoot.appendChild(grp);
    const sweepIv = boxCam.intervals.find((x) => !x.cleared && x.ms === 1500);
    sweepIv.fn();
    await letRun(10);
    const camBefore = hoverEl.getAttribute("data-zs-camouflage") === "1"
      && hoverEl.classList.contains("zs-tool-hide")
      && hoverEl.classList.contains("zs-hidden");
    // Transition asstEl to plain text so decorate.classify invokes resetDecoration(asstEl).
    mainCol.childNodes = [];
    mainCol.appendChild(boxCam.makeTreeNode("div", { class: "Y3BBE" }, ["Plain text now"]));
    sweepIv.fn();
    await letRun(10);
    const camAfter = hoverEl.getAttribute("data-zs-camouflage") === "1"
      && hoverEl.classList.contains("zs-tool-hide")
      && hoverEl.classList.contains("zs-hidden");
    ok(
      "M2-R2-2: decorate.sweep() plain-text resetDecoration(asstEl) preserves nested userEl hover camouflage",
      camBefore && camAfter
    );
  }

  // 9m. M2-R2-3d: HTTP 200 DOM prose <400 chars containing "413" / "character limit" / "context limit" resolves ok=true (not http_413_too_long).
  {
    const proseText = "Explanation: HTTP 429 rate limit, 413 character limit, too long, captcha are common status topics.";
    const box = createRealAimodeMainSandbox({
      hidden: true,
      autoAdvanceOnTimeout: true,
      fetchImpl: async () => ({ status: 200, clone: () => ({ text: async () => proseText }) }),
    });
    box.sendBtn.click = () => {
      const clickAt = box.perfNow();
      box.textarea.value = "";
      setTimeout(() => {
        box.turnRoot.appendChild(box.makeTreeNode("div", { class: "tonYlb" }, [
          box.makeTreeNode("div", { class: "ilZyRc" }, ["Prompt"]),
          box.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-3d-prose" } }, [
            box.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
              box.makeTreeNode("div", { class: "pWvJNd" }, [
                box.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                  box.makeTreeNode("div", { class: "Y3BBE" }, [proseText]),
                  box.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                    box.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]));
        box.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=prose", startTime: clickAt + 5, responseStatus: 200 }])
        );
      }, 5);
    };
    box.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r2-3d-ok", task: "Explain 413", allowTools: false }, {}, () => { });
    const doneProseOk = await waitDone(() => box.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-3d-ok"), 2000);
    const doneProse = box.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-3d-ok");
    box.setAutoAdvanceOnTimeout(false);

    const inlineErrText = "That message is too long. Try shortening it.";
    const boxErr = createRealAimodeMainSandbox({
      hidden: true,
      autoAdvanceOnTimeout: true,
      fetchImpl: async () => ({ status: 200, clone: () => ({ text: async () => inlineErrText }) }),
    });
    boxErr.sendBtn.click = () => {
      const clickAt = boxErr.perfNow();
      boxErr.textarea.value = "";
      setTimeout(() => {
        boxErr.turnRoot.appendChild(boxErr.makeTreeNode("div", { class: "tonYlb" }, [
          boxErr.makeTreeNode("div", { class: "ilZyRc" }, ["Prompt"]),
          boxErr.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-3d-err" } }, [
            boxErr.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
              boxErr.makeTreeNode("div", { class: "pWvJNd" }, [
                boxErr.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                  boxErr.makeTreeNode("div", { class: "Y3BBE" }, [inlineErrText]),
                  boxErr.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                    boxErr.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]));
        boxErr.perfObsList.filter((o) => o.active).forEach((o) =>
          o.emit([{ name: "https://www.google.com/async/folif?q=inline-err", startTime: clickAt + 5, responseStatus: 200 }])
        );
      }, 5);
    };
    boxErr.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-r2-3d-err", task: "Too long", allowTools: false }, {}, () => { });
    const doneErrOk = await waitDone(() => boxErr.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-3d-err"), 2000);
    const doneErr = boxErr.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-r2-3d-err");
    boxErr.setAutoAdvanceOnTimeout(false);
    ok(
      "M2-R2-3d: HTTP 200 <400 char prose with 413/character limit resolves ok=true while inline length error returns http_413_too_long",
      doneProseOk && doneProse && doneProse.ok === true && doneProse.result === proseText
      && doneErrOk && doneErr && doneErr.ok === false && doneErr.errorCode === "http_413_too_long"
    );
  }

  // 9n. EDGE1: Interactive parkHidden resets empty200Base when HTTP 200 finishes while hidden, avoiding immediate empty_reply on park.resumed.
  {
    let sendIdx = 0;
    let click2At = 0;
    const boxEdge1 = createRealAimodeMainSandbox({
      hidden: false,
      pathname: "/search",
      search: "?udm=50&mtid=edge1-1",
      autoAdvanceOnTimeout: true,
      toolsList: [{ name: "get_studio_state", server: "roblox", description: "Roblox studio state" }],
      sessionStorageInit: {
        zs_aimode_pending_turn: JSON.stringify({
          version: 1,
          kind: "interactive",
          targetServer: "roblox",
          prompt: "[ZS-SYS] interactive prompt",
          opts: { allowExisting: false, initialUserTask: "Interactive hidden 200 task" },
          expiresAt: 1700000090000,
        }),
      },
    });
    boxEdge1.sendBtn.click = () => {
      sendIdx++;
      const clickAt = boxEdge1.perfNow();
      boxEdge1.textarea.value = "";
      if (sendIdx === 1) {
        setTimeout(() => {
          boxEdge1.turnRoot.appendChild(boxEdge1.makeTreeNode("div", { class: "tonYlb" }, [
            boxEdge1.makeTreeNode("div", { class: "ilZyRc" }, [
              boxEdge1.makeTreeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS] interactive prompt"]),
            ]),
            boxEdge1.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "e1-t1" } }, [
              boxEdge1.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxEdge1.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxEdge1.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxEdge1.makeTreeNode("div", { class: "Y3BBE" }, ["[ZS-ACK] Ready."]),
                    boxEdge1.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxEdge1.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          boxEdge1.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=e1-ack", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 5);
      } else if (sendIdx === 2) {
        click2At = clickAt;
      }
    };

    const enteredLoop = await waitDone(
      () => sendIdx >= 2 && boxEdge1.readDiag().some((e) => e.event === "loop.start"),
      2000
    );
    // Let waitForResponse start in visible state, then hide tab so waitForResponse parks in parkHidden().
    await letRun(15);
    boxEdge1.setAutoAdvanceOnTimeout(false);
    boxEdge1.doc.visibilityState = "hidden";
    boxEdge1.doc.hidden = true;
    await letRun(20);
    // HTTP 200 arrives while tab is hidden, then user stays away for 5000ms.
    boxEdge1.advanceClock(15);
    boxEdge1.perfObsList.filter((o) => o.active).forEach((o) =>
      o.emit([{ name: "https://www.google.com/async/folif?q=e1-task", startTime: click2At + 10, responseStatus: 200 }])
    );
    boxEdge1.advanceClock(5000);
    // User returns to the tab.
    boxEdge1.doc.visibilityState = "visible";
    boxEdge1.doc.hidden = false;
    boxEdge1.doc.dispatchEvent({ type: "visibilitychange" });
    const resumedSeen = await waitDone(() => boxEdge1.readDiag().some((e) => e.event === "park.resumed"), 1500);
    await letRun(20);
    const fastFailBeforeMount = boxEdge1.readDiag().some((e) => e.event === "response.fastFail");

    // Mount the reply 20ms after unhide; it must finish as plain response (not empty_reply).
    boxEdge1.turnRoot.appendChild(boxEdge1.makeTreeNode("div", { class: "tonYlb" }, [
      boxEdge1.makeTreeNode("div", { class: "ilZyRc" }, ["Interactive hidden 200 task"]),
      boxEdge1.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "e1-t2" } }, [
        boxEdge1.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
          boxEdge1.makeTreeNode("div", { class: "pWvJNd" }, [
            boxEdge1.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
              boxEdge1.makeTreeNode("div", { class: "Y3BBE" }, ["Foregrounded after 5s"]),
              boxEdge1.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                boxEdge1.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]));
    boxEdge1.setAutoAdvanceOnTimeout(true);
    boxEdge1.mutObsList.filter((o) => o.active).forEach((o) => o.trigger());
    const textDone = await waitDone(
      () => boxEdge1.readDiag().some((e) => e.event === "response" && e.data && e.data.kind === "text"),
      2000
    );
    boxEdge1.doc.getElementById("zs-stop").dispatchEvent({ type: "click" });
    boxEdge1.setAutoAdvanceOnTimeout(false);
    const diagEdge1 = boxEdge1.readDiag().map((e) => e.event);
    ok(
      "EDGE1: interactive parkHidden resets empty200Base when HTTP 200 finishes while hidden",
      enteredLoop && resumedSeen && !fastFailBeforeMount && textDone
      && !diagEdge1.includes("response.fastFail") && !diagEdge1.includes("loop.fastFail")
    );
  }

  // 9o. XHR-CROSS-TURN (real aimode.js + core/main.js): stale Turn 1 XHR completing during Turn 2 does not poison Turn 2.
  {
    const boxXhr = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: true });
    const newThreadBtn = boxXhr.makeTreeNode("button", {
      attrs: { "aria-label": "New thread" },
      onClick: () => {
        boxXhr.turnRoot.childNodes = [];
        boxXhr.loc.search = "?udm=50&mtid=xhr-t2-new";
      },
    });
    boxXhr.bodyEl.appendChild(newThreadBtn);
    let xhrSendIdx = 0;
    let xhrTurn1 = null;
    boxXhr.sendBtn.click = () => {
      xhrSendIdx++;
      const clickAt = boxXhr.perfNow();
      boxXhr.textarea.value = "";
      if (xhrSendIdx === 1) {
        xhrTurn1 = new boxXhr.sandbox.XMLHttpRequest();
        xhrTurn1.open("GET", "https://www.google.com/async/folif?q=xhr-t1");
        xhrTurn1.send();
        setTimeout(() => {
          boxXhr.turnRoot.appendChild(boxXhr.makeTreeNode("div", { class: "tonYlb" }, [
            boxXhr.makeTreeNode("div", { class: "ilZyRc" }, ["T1"]),
            boxXhr.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "xhr-t1" } }, [
              boxXhr.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxXhr.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxXhr.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxXhr.makeTreeNode("div", { class: "Y3BBE" }, ["Turn 1 ok"]),
                    boxXhr.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxXhr.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          boxXhr.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=xhr-t1", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 5);
      } else if (xhrSendIdx === 2) {
        // Stale Turn 1 XHR finishes with refusal during Turn 2.
        if (xhrTurn1) {
          xhrTurn1.dispatchLoadend(200, "It looks like there's no response available for this search.");
        }
        setTimeout(() => {
          boxXhr.turnRoot.appendChild(boxXhr.makeTreeNode("div", { class: "tonYlb" }, [
            boxXhr.makeTreeNode("div", { class: "ilZyRc" }, ["T2"]),
            boxXhr.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "xhr-t2" } }, [
              boxXhr.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxXhr.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxXhr.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxXhr.makeTreeNode("div", { class: "Y3BBE" }, ["Turn 2 ok"]),
                    boxXhr.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxXhr.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          boxXhr.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=xhr-t2", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 10);
      }
    };

    boxXhr.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-xhr-1", task: "XHR T1", allowTools: false, temporary: false }, {}, () => { });
    const d1Ok = await waitDone(() => boxXhr.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-xhr-1"), 2000);
    const d1 = boxXhr.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-xhr-1");

    boxXhr.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-xhr-2", task: "XHR T2", allowTools: false, temporary: false }, {}, () => { });
    const d2Ok = await waitDone(() => boxXhr.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-xhr-2"), 2000);
    const d2 = boxXhr.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-xhr-2");
    boxXhr.setAutoAdvanceOnTimeout(false);
    ok(
      "XHR-CROSS-TURN: stale Turn 1 XHR loadend during Turn 2 does not poison Turn 2",
      d1Ok && d1 && d1.ok === true && d1.result === "Turn 1 ok"
      && d2Ok && d2 && d2.ok === true && d2.result === "Turn 2 ok"
    );
  }

  // 9p. EDGE1-LOOP-WAITVISIBLE: interactive hide during typeAndSend parks at loop.waitVisible, resets empty200Base on return, and preserves genuine empty_reply.
  {
    const runLoopWaitVisibleCase = async (mountReplyAfterReturn) => {
      let sendIdx = 0;
      let click2At = 0;
      const boxLv = createRealAimodeMainSandbox({
        hidden: false,
        pathname: "/search",
        search: `?udm=50&mtid=edge1-lv-${mountReplyAfterReturn ? "mount" : "empty"}`,
        autoAdvanceOnTimeout: true,
        toolsList: [{ name: "get_studio_state", server: "roblox", description: "Roblox studio state" }],
        sessionStorageInit: {
          zs_aimode_pending_turn: JSON.stringify({
            version: 1,
            kind: "interactive",
            targetServer: "roblox",
            prompt: "[ZS-SYS] interactive prompt",
            opts: { allowExisting: false, initialUserTask: "Loop waitVisible hidden 200 task" },
            expiresAt: 1700000090000,
          }),
        },
      });
      boxLv.sendBtn.click = () => {
        sendIdx++;
        const clickAt = boxLv.perfNow();
        boxLv.textarea.value = "";
        if (sendIdx === 1) {
          setTimeout(() => {
            boxLv.turnRoot.appendChild(boxLv.makeTreeNode("div", { class: "tonYlb" }, [
              boxLv.makeTreeNode("div", { class: "ilZyRc" }, [
                boxLv.makeTreeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS] interactive prompt"]),
              ]),
              boxLv.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "lv-t1" } }, [
                boxLv.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                  boxLv.makeTreeNode("div", { class: "pWvJNd" }, [
                    boxLv.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                      boxLv.makeTreeNode("div", { class: "Y3BBE" }, ["[ZS-ACK] Ready."]),
                      boxLv.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                        boxLv.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                      ]),
                    ]),
                  ]),
                ]),
              ]),
            ]));
            boxLv.perfObsList.filter((o) => o.active).forEach((o) =>
              o.emit([{ name: "https://www.google.com/async/folif?q=lv-ack", startTime: clickAt + 5, responseStatus: 200 }])
            );
          }, 5);
        } else if (sendIdx === 2) {
          click2At = clickAt;
          // Hide tab during typeAndSend (after Send click, before waitForResponse) so agentLoop parks at loop.waitVisible.
          boxLv.doc.visibilityState = "hidden";
          boxLv.doc.hidden = true;
        }
      };

      const parkedLoop = await waitDone(
        () => sendIdx >= 2 && boxLv.readDiag().some((e) => e.event === "loop.waitVisible"),
        2000
      );
      boxLv.setAutoAdvanceOnTimeout(false);
      boxLv.advanceClock(15);
      boxLv.perfObsList.filter((o) => o.active).forEach((o) =>
        o.emit([{ name: "https://www.google.com/async/folif?q=lv-task", startTime: click2At + 10, responseStatus: 200 }])
      );
      boxLv.advanceClock(5000);

      boxLv.doc.visibilityState = "visible";
      boxLv.doc.hidden = false;
      boxLv.doc.dispatchEvent({ type: "visibilitychange" });
      const visibleAgain = await waitDone(() => boxLv.readDiag().some((e) => e.event === "loop.visibleAgain"), 1500);
      await letRun(20);
      const fastFailBeforeGrace = boxLv.readDiag().some((e) => e.event === "response.fastFail");

      if (mountReplyAfterReturn) {
        boxLv.turnRoot.appendChild(boxLv.makeTreeNode("div", { class: "tonYlb" }, [
          boxLv.makeTreeNode("div", { class: "ilZyRc" }, ["Loop waitVisible hidden 200 task"]),
          boxLv.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "lv-t2" } }, [
            boxLv.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
              boxLv.makeTreeNode("div", { class: "pWvJNd" }, [
                boxLv.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                  boxLv.makeTreeNode("div", { class: "Y3BBE" }, ["Mounted after loop.visibleAgain"]),
                  boxLv.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                    boxLv.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]));
        boxLv.setAutoAdvanceOnTimeout(true);
        boxLv.mutObsList.filter((o) => o.active).forEach((o) => o.trigger());
        const textDone = await waitDone(
          () => boxLv.readDiag().some((e) => e.event === "response" && e.data && e.data.kind === "text"),
          2000
        );
        boxLv.doc.getElementById("zs-stop").dispatchEvent({ type: "click" });
        boxLv.setAutoAdvanceOnTimeout(false);
        return { parkedLoop, visibleAgain, fastFailBeforeGrace, textDone, diag: boxLv.readDiag() };
      } else {
        boxLv.setAutoAdvanceOnTimeout(true);
        const fastFailedEmpty = await waitDone(
          () => boxLv.readDiag().some((e) => e.event === "loop.fastFail" && e.data && e.data.errorCode === "empty_reply"),
          2500
        );
        boxLv.setAutoAdvanceOnTimeout(false);
        return { parkedLoop, visibleAgain, fastFailBeforeGrace, fastFailedEmpty, diag: boxLv.readDiag() };
      }
    };

    const lvMount = await runLoopWaitVisibleCase(true);
    const lvEmpty = await runLoopWaitVisibleCase(false);
    const lvMountEvents = lvMount.diag.map((e) => e.event);
    const lvEmptyFail = lvEmpty.diag.find((e) => e.event === "response.fastFail");
    ok(
      "EDGE1-LOOP-WAITVISIBLE: loop.waitVisible resets empty200Base on return while preserving genuine empty_reply fast-fail",
      lvMount.parkedLoop && lvMount.visibleAgain && !lvMount.fastFailBeforeGrace && lvMount.textDone
      && !lvMountEvents.includes("response.fastFail") && !lvMountEvents.includes("loop.fastFail")
      && lvEmpty.parkedLoop && lvEmpty.visibleAgain && !lvEmpty.fastFailBeforeGrace
      && lvEmpty.fastFailedEmpty && lvEmptyFail && lvEmptyFail.data && lvEmptyFail.data.errorCode === "empty_reply"
    );
  }

  // 9q. FETCH-CROSS-TURN (real aimode.js + core/main.js): stale Turn 1 fetch completing during Turn 2 does not poison Turn 2.
  {
    let resolveFetchT1 = null;
    const boxFetch = createRealAimodeMainSandbox({
      hidden: true,
      autoAdvanceOnTimeout: true,
      fetchImpl: (url) => {
        if (String(url).includes("q=fetch-t1")) {
          return new Promise((resolve) => { resolveFetchT1 = resolve; });
        }
        return Promise.resolve({
          status: 200,
          clone: () => ({ text: async () => "Turn 2 ok" }),
        });
      },
    });
    const newThreadBtn = boxFetch.makeTreeNode("button", {
      attrs: { "aria-label": "New thread" },
      onClick: () => {
        boxFetch.turnRoot.childNodes = [];
        boxFetch.loc.search = "?udm=50&mtid=fetch-t2-new";
      },
    });
    boxFetch.bodyEl.appendChild(newThreadBtn);
    let fetchSendIdx = 0;
    boxFetch.sendBtn.click = () => {
      fetchSendIdx++;
      const clickAt = boxFetch.perfNow();
      boxFetch.textarea.value = "";
      if (fetchSendIdx === 1) {
        boxFetch.sandbox.fetch("https://www.google.com/async/folif?q=fetch-t1");
        setTimeout(() => {
          boxFetch.turnRoot.appendChild(boxFetch.makeTreeNode("div", { class: "tonYlb" }, [
            boxFetch.makeTreeNode("div", { class: "ilZyRc" }, ["T1"]),
            boxFetch.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "fetch-t1" } }, [
              boxFetch.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxFetch.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxFetch.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxFetch.makeTreeNode("div", { class: "Y3BBE" }, ["Turn 1 ok"]),
                    boxFetch.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxFetch.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          boxFetch.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=fetch-t1", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 5);
      } else if (fetchSendIdx === 2) {
        if (resolveFetchT1) {
          resolveFetchT1({
            status: 200,
            clone: () => ({ text: async () => "It looks like there's no response available for this search." }),
          });
        }
        setTimeout(() => {
          boxFetch.turnRoot.appendChild(boxFetch.makeTreeNode("div", { class: "tonYlb" }, [
            boxFetch.makeTreeNode("div", { class: "ilZyRc" }, ["T2"]),
            boxFetch.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "fetch-t2" } }, [
              boxFetch.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
                boxFetch.makeTreeNode("div", { class: "pWvJNd" }, [
                  boxFetch.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                    boxFetch.makeTreeNode("div", { class: "Y3BBE" }, ["Turn 2 ok"]),
                    boxFetch.makeTreeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
                      boxFetch.makeTreeNode("button", { attrs: { "aria-label": "Good response" } }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]));
          boxFetch.perfObsList.filter((o) => o.active).forEach((o) =>
            o.emit([{ name: "https://www.google.com/async/folif?q=fetch-t2", startTime: clickAt + 5, responseStatus: 200 }])
          );
        }, 25);
      }
    };

    boxFetch.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-fetch-1", task: "Fetch T1", allowTools: false, temporary: false }, {}, () => { });
    const f1Ok = await waitDone(() => boxFetch.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-fetch-1"), 2000);
    const f1 = boxFetch.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-fetch-1");

    boxFetch.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-fetch-2", task: "Fetch T2", allowTools: false, temporary: false }, {}, () => { });
    const f2Ok = await waitDone(() => boxFetch.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-fetch-2"), 2000);
    const f2 = boxFetch.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-fetch-2");
    boxFetch.setAutoAdvanceOnTimeout(false);
    ok(
      "FETCH-CROSS-TURN: stale Turn 1 fetch resolution during Turn 2 does not poison Turn 2",
      f1Ok && f1 && f1.ok === true && f1.result === "Turn 1 ok"
      && f2Ok && f2 && f2.ok === true && f2.result === "Turn 2 ok"
    );
  }

  // 9r. scanError context_limit race: snackbar "Character limit exceeded" propagates http_413_too_long via isTooLongError.
  {
    const boxLim = createRealAimodeMainSandbox({ hidden: true, autoAdvanceOnTimeout: true });
    boxLim.sendBtn.click = () => {
      boxLim.textarea.value = "";
      // Mount a generating turn so waitForResponse reaches the scanError branch, plus a snackbar outside turnRoot.
      boxLim.stopBtn.setVisible(true);
      boxLim.turnRoot.appendChild(boxLim.makeTreeNode("div", { class: "tonYlb" }, [
        boxLim.makeTreeNode("div", { class: "ilZyRc" }, ["Limit probe"]),
        boxLim.makeTreeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "lim-t1" } }, [
          boxLim.makeTreeNode("div", { attrs: { "data-subtree": "aimc" } }, [
            boxLim.makeTreeNode("div", { class: "pWvJNd" }, [
              boxLim.makeTreeNode("div", { attrs: { "data-container-id": "main-col" } }, [
                boxLim.makeTreeNode("div", { class: "Y3BBE" }, ["Processing..."]),
              ]),
            ]),
          ]),
        ]),
      ]));
      const snack = boxLim.makeTreeNode("div", { attrs: { role: "alert" } }, ["Character limit exceeded"]);
      boxLim.bodyEl.appendChild(snack);
    };
    boxLim.runtimeListeners[0]({ type: "zs-subagent-start", subagentId: "sa-lim-1", task: "Limit test", allowTools: false, temporary: false }, {}, () => { });
    const limOk = await waitDone(() => boxLim.sentBgMessages.some((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-lim-1"), 2000);
    const limDone = boxLim.sentBgMessages.find((m) => m && m.type === "zs-subagent-done" && m.subagentId === "sa-lim-1");
    boxLim.setAutoAdvanceOnTimeout(false);
    ok(
      "scanError context_limit race: snackbar Character limit exceeded propagates http_413_too_long",
      limOk && limDone && limDone.ok === false && limDone.errorCode === "http_413_too_long" && limDone.fastFailed === true
    );
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
