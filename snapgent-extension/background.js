// SPDX-License-Identifier: GPL-3.0-or-later
// background.js - service worker.
// Owns ONE resilient WebSocket to the local bridge (ws://127.0.0.1:PORT).
// Keeping the socket here (not in the content script) avoids https→ws mixed
// content issues and centralises reconnect / timeout logic.
//
// Contract with content.js: every sendMessage ALWAYS gets a response object,
// even when the bridge is offline. The agentic loop must never hang waiting.

// Shared execution policy, so the heartbeat runs the SAME rule the tests pin.
// core/guard.js is plain top-level script (no modules), so importing it here
// defines the identical `ZSGuard` binding in the worker global scope that the
// content scripts get from manifest.json. Without this the worker carried an
// inline copy of the rule while the tests covered the guard.js one - the very
// "tested logic is not the running logic" mistake the retry path already had.
//
// `importScripts` only exists in the worker; node-based tests inject ZSGuard
// themselves (see test-background.js), so the absence of it is not an error.
if (typeof importScripts === "function" && typeof ZSGuard === "undefined") {
  try { importScripts("core/guard.js"); } catch (e) { console.warn("guard.js not loaded:", e); }
}
if (typeof importScripts === "function" && typeof ZSHandoff === "undefined") {
  try { importScripts("core/handoff.js"); } catch (e) { console.warn("handoff.js not loaded:", e); }
}
if (typeof importScripts === "function" && typeof ZSTarget === "undefined") {
  try { importScripts("core/target-resolver.js"); } catch (e) { console.warn("target-resolver.js not loaded:", e); }
}
if (typeof importScripts === "function" && typeof ZSSdd === "undefined") {
  try { importScripts("core/sdd.js"); } catch (e) { console.warn("sdd.js not loaded:", e); }
}

const PORT = 17613;
const BASE_WS_URL = `ws://127.0.0.1:${PORT}`;
// Firefox may resolve the bridge over IPv6 loopback, so connect() alternates between
// 127.0.0.1 and localhost after a failed attempt (upstream V3.9.14).
const BRIDGE_WS_URLS = [BASE_WS_URL, `ws://localhost:${PORT}`];
let currentUrlIndex = 0;
const WS_SUBPROTOCOL = "snapgent.v1";
const BRIDGE_TOKEN_STORAGE_KEY = "zs_bridge_token";
const BRIDGE_APPROVER_TOKEN_STORAGE_KEY = "zs_bridge_approver_token";
const PROFILE_ID_STORAGE_KEY = "zs_profile_id";
const PROFILE_LABEL_STORAGE_KEY = "zs_profile_label";
const NATIVE_HOST_NAME = "com.snapgent.bridge";
const EXT_CAPABILITIES = [
  "browser_chat_pure_inference",
  "subagent_editor_wait",
  "temporary_worker_pool",
  "model_picker",
  "aimode_provider",
];
let windowFocused = true;

function sendClientHello() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    const extVer = chrome && chrome.runtime && typeof chrome.runtime.getManifest === "function"
      ? chrome.runtime.getManifest().version
      : "";
    ws.send(JSON.stringify({
      type: "client_hello",
      client_type: "extension",
      client_version: extVer,
      profile_id: profileId || "default",
      profile_label: profileLabel,
      focused: windowFocused,
      capabilities: EXT_CAPABILITIES,
    }));
  } catch (_) { }
}

// Chat sites where a snapgentV3 provider content script runs. Status pushes go
// to every tab matching these. Add the new provider's URL pattern here (and in
// manifest.json content_scripts + host_permissions) when integrating another AI.
const PROVIDER_URLS = [
  "https://chat.deepseek.com/*",
  "https://chatgpt.com/*",
  "https://chat.openai.com/*",
  "https://claude.ai/*",
  "https://gemini.google.com/*",
  "https://www.google.com/ai*",
  "https://www.google.com/aimode*",
  "https://www.google.com/search*",
  "https://www.kimi.ai/*",
  "https://kimi.ai/*",
  "https://chat.z.ai/*",
  "https://chat.qwen.ai/*",
  "https://coder.qwen.ai/*",
  "https://arena.ai/*",
  "https://www.meta.ai/*",
  "https://meta.ai/*",
  "https://ptero.pro/*",
  "https://grok.com/*",
  "https://chat.mistral.ai/*",
];

const SUBAGENT_PROVIDER_URLS = {
  chatgpt: "https://chatgpt.com/",
  claude: "https://claude.ai/new",
  gemini: "https://gemini.google.com/app",
  aimode: "https://www.google.com/ai",
  deepseek: "https://chat.deepseek.com/",
  kimi: "https://www.kimi.ai/",
  glm: "https://chat.z.ai/",
  qwen: "https://chat.qwen.ai/",
  arena: "https://arena.ai/text/direct",
  meta: "https://www.meta.ai/",
  ptero: "https://ptero.pro/",
  grok: "https://grok.com/",
  mistral: "https://chat.mistral.ai/code",
};

const SUBAGENT_TEMP_URLS = {
  chatgpt: "https://chatgpt.com/?temporary-chat=true",
  claude: "https://claude.ai/new?incognito",
  grok: "https://grok.com/?private=true",
};

const SUBAGENT_PROVIDER_ALIASES = {
  gpt: "chatgpt",
  openai: "chatgpt",
  "chatgpt-cm": "chatgpt",
  anthropic: "claude",
  google: "gemini",
  "ai-mode": "aimode",
  "google-ai-mode": "aimode",
  "google-ai": "aimode",
  "google_ai_mode": "aimode",
  aim: "aimode",
  carbon: "aimode",
  zai: "glm",
  "z.ai": "glm",
  chatglm: "glm",
  "qwen-net": "qwen",
  "meta-ai": "meta",
  lechat: "mistral",
};

const BROWSER_PREFS_STORAGE_KEY = "zs_browser_prefs";
const WORKER_TABS_SESSION_KEY = "zs_worker_tab_ids";
const ACTIVE_SUBAGENT_TABS_SESSION_KEY = "zs_active_subagent_tabs";
const WORKER_IDLE_TTL_MS = 5 * 60 * 1000;
const SUBAGENT_TIMEOUT_ALARM_PREFIX = "zs-subagent-timeout:";
const SUBAGENT_STALL_ALARM_PREFIX = "zs-subagent-stall:";
const WORKER_IDLE_ALARM_PREFIX = "zs-worker-idle:";
const SUBAGENT_WATCHDOG_ALARM = "zs-subagent-watchdog";
const AUTO_JB_STORAGE_KEY = "zsAutoJb";
let lastAutoJbSig = "";
let applyingRemoteAutoJb = false;

function autoJbSignature(raw) {
  if (!raw || typeof raw !== "object") return "";
  try {
    const presets = Array.isArray(raw.presets)
      ? raw.presets
          .filter((p) => p && typeof p.name === "string" && p.name.trim() && typeof p.content === "string" && p.content.trim())
          .map((p) => ({
            name: p.name.trim(),
            content: p.content,
            providers: Array.isArray(p.providers)
              ? [...new Set(p.providers.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean))].sort()
              : [],
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
    return JSON.stringify({
      enabled: raw.enabled !== false,
      activePreset: typeof raw.activePreset === "string" ? raw.activePreset.trim() : "",
      content: typeof raw.content === "string" ? raw.content : "",
      presets,
    });
  } catch (_) {
    return "";
  }
}

function applyRemoteAutoJb(remote) {
  if (!remote || typeof remote !== "object") return;
  const sig = autoJbSignature(remote);
  if (!sig || sig === lastAutoJbSig) return;
  lastAutoJbSig = sig;
  applyingRemoteAutoJb = true;
  try {
    const clean = {
      enabled: remote.enabled !== false,
      activePreset: typeof remote.activePreset === "string" ? remote.activePreset.trim() : "",
      content: typeof remote.content === "string" ? remote.content : "",
      presets: Array.isArray(remote.presets)
        ? remote.presets.map((p) => ({
            name: p.name,
            content: p.content,
            providers: Array.isArray(p.providers) ? p.providers : [],
          }))
        : [],
    };
    const done = chrome.storage.local.set({ [AUTO_JB_STORAGE_KEY]: clean });
    if (done && typeof done.finally === "function") {
      done.finally(() => { applyingRemoteAutoJb = false; });
    } else {
      setTimeout(() => { applyingRemoteAutoJb = false; }, 150);
    }
  } catch (_) {
    applyingRemoteAutoJb = false;
  }
}

function pushLocalAutoJb(raw) {
  if (applyingRemoteAutoJb) return;
  const sig = autoJbSignature(raw);
  if (!sig || sig === lastAutoJbSig) return;
  lastAutoJbSig = sig;
  if (!ws || ws.readyState !== WebSocket.OPEN || !canApprove) return;
  try {
    // Never infer deletions from storage diffs; stale tabs/popups can omit a newly synced
    // preset. Deletions travel exclusively via explicit zs-auto-jb-delete-preset messages.
    ws.send(JSON.stringify({
      type: "set_auto_jb",
      merge_presets: true,
      auto_jb: { ...raw, updated_at: Date.now() },
    }));
  } catch (_) { }
}

try {
  if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes || !changes[AUTO_JB_STORAGE_KEY]) return;
      pushLocalAutoJb(changes[AUTO_JB_STORAGE_KEY].newValue);
    });
  }
} catch (_) { }

const LIFECYCLE_WATCHDOG_INTERVAL_MS = 10000;
const DEFAULT_BROWSER_PREFS = {
  temporaryPool: true,
  defaultProvider: "aimode",
  providerPresets: {
    aimode: { model: "4 Carbon", thinking: "" },
    gemini: { model: "4 Argon", thinking: "high" },
  },
};
let browserPrefs = {
  temporaryPool: DEFAULT_BROWSER_PREFS.temporaryPool,
  defaultProvider: DEFAULT_BROWSER_PREFS.defaultProvider,
  providerPresets: {
    aimode: { ...DEFAULT_BROWSER_PREFS.providerPresets.aimode },
    gemini: { ...DEFAULT_BROWSER_PREFS.providerPresets.gemini },
  },
};
try {
  chrome.storage.local.get([BROWSER_PREFS_STORAGE_KEY], (res) => {
    if (res && res[BROWSER_PREFS_STORAGE_KEY] && typeof res[BROWSER_PREFS_STORAGE_KEY] === "object") {
      const stored = res[BROWSER_PREFS_STORAGE_KEY];
      browserPrefs = {
        temporaryPool: stored.temporaryPool !== false,
        defaultProvider: typeof stored.defaultProvider === "string" && stored.defaultProvider.trim()
          ? stored.defaultProvider.trim().toLowerCase()
          : DEFAULT_BROWSER_PREFS.defaultProvider,
        providerPresets: {
          aimode: { ...DEFAULT_BROWSER_PREFS.providerPresets.aimode },
          gemini: { ...DEFAULT_BROWSER_PREFS.providerPresets.gemini },
          ...(stored.providerPresets && typeof stored.providerPresets === "object" ? stored.providerPresets : {}),
        },
      };
    }
  });
} catch (_) { }

function saveBrowserPrefs(next) {
  if (!next || typeof next !== "object") return browserPrefs;
  const mergedPresets = {
    aimode: { ...DEFAULT_BROWSER_PREFS.providerPresets.aimode },
    gemini: { ...DEFAULT_BROWSER_PREFS.providerPresets.gemini },
    ...(browserPrefs.providerPresets || {}),
  };
  if (next.providerPresets && typeof next.providerPresets === "object") {
    for (const [k, v] of Object.entries(next.providerPresets)) {
      if (v && typeof v === "object") {
        mergedPresets[String(k).trim().toLowerCase()] = {
          model: typeof v.model === "string" ? v.model.trim() : "",
          thinking: typeof v.thinking === "string" ? v.thinking.trim().toLowerCase() : "",
        };
      }
    }
  }
  browserPrefs = {
    temporaryPool: next.temporaryPool !== undefined ? Boolean(next.temporaryPool) : browserPrefs.temporaryPool,
    defaultProvider: typeof next.defaultProvider === "string" && next.defaultProvider.trim()
      ? next.defaultProvider.trim().toLowerCase()
      : browserPrefs.defaultProvider,
    providerPresets: mergedPresets,
  };
  try {
    chrome.storage.local.set({ [BROWSER_PREFS_STORAGE_KEY]: browserPrefs });
  } catch (_) { }
  return browserPrefs;
}

function getEffectiveModelPreset(provider, explicitModel, explicitThinking) {
  const stored = (browserPrefs.providerPresets && browserPrefs.providerPresets[provider]) || {};
  const modelPreset = typeof explicitModel === "string" && explicitModel.trim()
    ? explicitModel.trim()
    : (stored.model || "");
  const thinkingLevel = typeof explicitThinking === "string" && explicitThinking.trim()
    ? explicitThinking.trim().toLowerCase()
    : (stored.thinking || "");
  return { modelPreset, thinkingLevel };
}

// Reusable temporary worker pool: 1 leased tab per provider serialized by workerQueues.
const workerTabs = new Map();
const workerQueues = new Map();
let workerWindowId = null;
let pendingWorkerBlankTabId = null;
let lifecycleWatchdogTimer = null;

function hasChromeAlarms() {
  return Boolean(
    typeof chrome !== "undefined"
    && chrome
    && chrome.alarms
    && typeof chrome.alarms.create === "function"
    && typeof chrome.alarms.clear === "function"
  );
}

function safeAlarmCreate(name, alarmInfo) {
  if (!hasChromeAlarms() || !name) return;
  try {
    Promise.resolve(chrome.alarms.create(name, alarmInfo)).catch(() => { });
  } catch (_) { }
}

function safeAlarmClear(name) {
  if (!hasChromeAlarms() || !name) return;
  try {
    Promise.resolve(
      chrome.alarms.clear(name, () => {
        void (chrome.runtime && chrome.runtime.lastError);
      })
    ).catch(() => { });
  } catch (_) { }
}

function getTabState(tabId) {
  return new Promise((resolve) => {
    if (typeof tabId !== "number" || !chrome.tabs || typeof chrome.tabs.get !== "function") {
      resolve(null);
      return;
    }
    try {
      chrome.tabs.get(tabId, (tab) => {
        resolve((chrome.runtime && chrome.runtime.lastError) ? null : (tab || null));
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function protectWorkerTabFromDiscard(tabId) {
  if (typeof tabId !== "number" || !chrome.tabs || typeof chrome.tabs.update !== "function") return;
  try {
    Promise.resolve(
      chrome.tabs.update(tabId, { autoDiscardable: false }, () => {
        void (chrome.runtime && chrome.runtime.lastError);
      })
    ).catch(() => { });
  } catch (_) { }
}

function inspectAimodeTabUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { kind: "unknown", hasMtid: false, mtid: "" };
  }
  try {
    const u = new globalThis.URL(rawUrl);
    if (u.hostname === "sorry.google.com" || /^\/sorry(?:\/|$)/i.test(u.pathname)) {
      return { kind: "captcha_sorry", hasMtid: false, mtid: "" };
    }
    if (/^\/ai(?:mode)?\/?$/i.test(u.pathname)) {
      return { kind: "ai_root", hasMtid: false, mtid: "" };
    }
    if (u.pathname === "/search" && u.searchParams.get("udm") === "50") {
      const mtid = (u.searchParams.get("mtid") || "").trim();
      if (mtid) return { kind: "mtid_active", hasMtid: true, mtid };
      return { kind: "search_no_mtid", hasMtid: false, mtid: "" };
    }
    return { kind: "other", hasMtid: false, mtid: "" };
  } catch (_) {
    if (/\/sorry(?:\/|$|\?)/i.test(rawUrl)) {
      return { kind: "captcha_sorry", hasMtid: false, mtid: "" };
    }
    return { kind: "unknown", hasMtid: false, mtid: "" };
  }
}

function persistWorkerTabIds() {
  try {
    const workerIds = [];
    for (const entry of workerTabs.values()) {
      if (entry && typeof entry.tabId === "number") workerIds.push(entry.tabId);
    }
    const activeSubagentIds = [];
    if (typeof subagentSessions !== "undefined" && subagentSessions) {
      for (const sess of subagentSessions.values()) {
        if (sess && typeof sess.childTabId === "number") activeSubagentIds.push(sess.childTabId);
      }
    }
    const payload = {
      [WORKER_TABS_SESSION_KEY]: workerIds,
      [ACTIVE_SUBAGENT_TABS_SESSION_KEY]: activeSubagentIds,
    };
    if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.set === "function") {
      Promise.resolve(chrome.storage.session.set(payload)).catch(() => { });
    } else if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
      chrome.storage.local.set(payload);
    }
  } catch (_) { }
}

function sweepOrphanWorkerTabs() {
  const clean = (res) => {
    const workerIds = res && Array.isArray(res[WORKER_TABS_SESSION_KEY]) ? res[WORKER_TABS_SESSION_KEY] : [];
    const activeIds = res && Array.isArray(res[ACTIVE_SUBAGENT_TABS_SESSION_KEY]) ? res[ACTIVE_SUBAGENT_TABS_SESSION_KEY] : [];
    const allIds = [...new Set([...workerIds, ...activeIds])];
    if (allIds.length === 0) return;
    for (const tid of allIds) {
      if (typeof tid !== "number") continue;
      let active = false;
      for (const entry of workerTabs.values()) {
        if (entry && entry.tabId === tid) {
          active = true;
          break;
        }
      }
      if (!active && typeof subagentSessions !== "undefined" && subagentSessions) {
        for (const sess of subagentSessions.values()) {
          if (sess && sess.childTabId === tid) {
            active = true;
            break;
          }
        }
      }
      if (!active && chrome.tabs && typeof chrome.tabs.remove === "function") {
        Promise.resolve(chrome.tabs.remove(tid)).catch(() => { });
      }
    }
    if (workerTabs.size === 0 && (!subagentSessions || subagentSessions.size === 0)) persistWorkerTabIds();
  };
  try {
    const keys = [WORKER_TABS_SESSION_KEY, ACTIVE_SUBAGENT_TABS_SESSION_KEY];
    if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === "function") {
      chrome.storage.session.get(keys, (r) => clean(r));
    } else if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === "function") {
      chrome.storage.local.get(keys, (r) => clean(r));
    }
  } catch (_) { }
}

function enqueueProviderWorker(provider, fn) {
  const key = String(provider || "default");
  const prev = workerQueues.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.catch(() => { });
  workerQueues.set(key, settled);
  settled.finally(() => {
    if (workerQueues.get(key) === settled) workerQueues.delete(key);
  });
  return run;
}

async function ensureWorkerWindowId() {
  if (!(chrome.windows && typeof chrome.windows.create === "function")) return null;
  if (typeof workerWindowId === "number" && typeof chrome.windows.get === "function") {
    const existing = await new Promise((resolve) => {
      try {
        chrome.windows.get(workerWindowId, (w) => {
          resolve(chrome.runtime && chrome.runtime.lastError ? null : w);
        });
      } catch (_) {
        resolve(null);
      }
    });
    if (existing && typeof existing.id === "number") return existing.id;
    workerWindowId = null;
    pendingWorkerBlankTabId = null;
  }
  try {
    const win = await new Promise((resolve) => {
      let handled = false;
      const done = (w) => {
        if (handled) return;
        handled = true;
        resolve(w || null);
      };
      const maybeP = chrome.windows.create(
        { url: "about:blank", focused: false, type: "normal", width: 1120, height: 840 },
        (w) => done(chrome.runtime && chrome.runtime.lastError ? null : w)
      );
      if (maybeP && typeof maybeP.then === "function") {
        maybeP.then(done, () => done(null));
      }
    });
    if (win && typeof win.id === "number") {
      workerWindowId = win.id;
      const firstTab = Array.isArray(win.tabs) && win.tabs[0];
      pendingWorkerBlankTabId = firstTab && typeof firstTab.id === "number" ? firstTab.id : null;
      return workerWindowId;
    }
  } catch (_) { }
  return null;
}

function closeWorkerTab(provider) {
  const entry = workerTabs.get(provider);
  if (!entry) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleDeadlineAt = 0;
  safeAlarmClear(WORKER_IDLE_ALARM_PREFIX + provider);
  workerTabs.delete(provider);
  persistWorkerTabIds();
  if (typeof entry.tabId === "number" && chrome.tabs && typeof chrome.tabs.remove === "function") {
    Promise.resolve(chrome.tabs.remove(entry.tabId)).catch(() => { });
  }
  stopLifecycleWatchdogIfIdle();
}

function scheduleWorkerIdleClose(provider) {
  const entry = workerTabs.get(provider);
  if (!entry) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleDeadlineAt = Date.now() + WORKER_IDLE_TTL_MS;
  entry.idleTimer = setTimeout(() => {
    const cur = workerTabs.get(provider);
    if (cur && !cur.busy) closeWorkerTab(provider);
  }, WORKER_IDLE_TTL_MS);
  safeAlarmCreate(WORKER_IDLE_ALARM_PREFIX + provider, { when: entry.idleDeadlineAt });
  ensureLifecycleWatchdog();
}

const MAX_PARALLEL_SUBAGENTS = 6;
const BROWSER_COOLDOWN_MS = 60000;
const BROWSER_RATE_LIMIT_COOLDOWN_MS = 120000;
const BROWSER_CAPTCHA_COOLDOWN_MS = 180000;
// provider -> { until, reason, failures }
const browserProviderCooldowns = new Map();

const WORKER_FAILURE_POLICIES = {
  http_413_too_long: { fastFail: true, evictWorkerTab: false, cooldownMs: 0 },
  http_429_rate_limit: { fastFail: true, evictWorkerTab: false, cooldownMs: BROWSER_RATE_LIMIT_COOLDOWN_MS },
  captcha_sorry: { fastFail: true, evictWorkerTab: true, cooldownMs: BROWSER_CAPTCHA_COOLDOWN_MS },
  google_refusal: { fastFail: true, evictWorkerTab: false, cooldownMs: 0 },
  empty_reply: { fastFail: true, evictWorkerTab: false, cooldownMs: BROWSER_COOLDOWN_MS },
  mtid_expired: { fastFail: true, evictWorkerTab: true, cooldownMs: 0 },
  tab_discarded: { fastFail: true, evictWorkerTab: true, cooldownMs: 0 },
};

function normalizeWorkerErrorCode(payload) {
  if (!payload || typeof payload !== "object") return "";
  const raw = String(
    payload.errorCode || payload.error_code || payload.code || payload.reason || ""
  ).trim().toLowerCase();
  if (raw) {
    if (WORKER_FAILURE_POLICIES[raw]) return raw;
    if (raw === "413" || raw === "http_413" || raw === "too_long" || raw === "payload_too_large") return "http_413_too_long";
    if (raw === "429" || raw === "http_429" || raw === "rate_limit" || raw === "rate_limited") return "http_429_rate_limit";
    if (raw === "sorry" || raw === "captcha" || raw === "recaptcha") return "captcha_sorry";
    if (raw === "refusal" || raw === "no_response_available") return "google_refusal";
    if (raw === "empty" || raw === "empty_response") return "empty_reply";
    if (raw === "mtid_missing" || raw === "mtid_lost") return "mtid_expired";
    if (raw === "discarded" || raw === "tab_discard") return "tab_discarded";
  }
  if (payload.discarded === true) return "tab_discarded";
  const errText = String(payload.error || "").trim();
  if (errText) {
    if (/\b413\b|too long|request entity too large|shorten/i.test(errText)) return "http_413_too_long";
    if (/\b429\b|rate[\s-]?limit|too many requests/i.test(errText)) return "http_429_rate_limit";
    if (/\/sorry\b|captcha/i.test(errText)) return "captcha_sorry";
    if (/no response available|google_refusal/i.test(errText)) return "google_refusal";
    if (/\bmtid\b.*(?:expired|reverted|lost|missing)|mtid_expired/i.test(errText)) return "mtid_expired";
    if (/discarded|tab_discarded/i.test(errText)) return "tab_discarded";
    if (/empty_reply|empty reply|without producing a final text/i.test(errText)) return "empty_reply";
  }
  return "";
}

function classifyWorkerFailure(payload) {
  const errorCode = normalizeWorkerErrorCode(payload);
  if (errorCode && WORKER_FAILURE_POLICIES[errorCode]) {
    return { errorCode, ...WORKER_FAILURE_POLICIES[errorCode] };
  }
  return {
    errorCode: "",
    fastFail: Boolean(payload && (payload.fastFailed || payload.fast_failed)),
    evictWorkerTab: false,
    cooldownMs: null,
  };
}

// Active multi-tab subagent registry: subagentId -> { parentTabId, childTabId, provider, autoClose, stage, resolve, timer }
const subagentSessions = new Map();
let nextSubagentSeq = 1;
// Serialized foreground-hydration queue so parallel subagents open and handshake
// one tab at a time without focus races, then restore focus to parentTabId once
// the queue drains.
let subagentFocusChain = Promise.resolve();
let subagentFocusPending = 0;

const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 5000;
const HEARTBEAT_MS = 10000;
// If no message (incl. pong) arrives within this window while we believe we're
// connected, the socket is half-open: force a reconnect instead of letting
// pending requests slowly time out. Kept at 60s so a very large frame in flight
// (big project data) does not delay the pong past the limit and cause a false
// reconnect. Must stay below the bridge ping_timeout (90s).
const STALE_SOCKET_MS = 60000;
const REQUEST_TIMEOUT_DEFAULT = 130000; // a bit above the 120s tool timeout
// Cheap probe types (liveness pings, status reads) must not inherit the full
// tool budget: a local bridge answers in single-digit milliseconds, so waiting
// two minutes for a ping only delays the "offline" report the UI needs.
//
// MEASURED on a live bridge (v3.9.4, port 17613, 16 Nov 2026), including the
// worst case of a target server that is NOT connected:
//
//   ping              0.4 ms     list_tools                   2.3 ms (0.8 ms again)
//   get_tools         0.4 ms     get_tools(roblox, offline)   0.3 ms
//   capabilities      0.3 ms     studio_status               46.3 ms (0.2 ms again)
//   list_mcp_servers  0.8 ms     get_servers                  0.5 ms
//
// The slowest observed answer is one cold studio_status at 46 ms - three orders
// of magnitude below the 6000 ms cap. A false timeout therefore needs a bridge
// that is genuinely stuck, which is exactly what the cap is meant to surface.
const FAST_TIMEOUT = 6000;
// Probes the bridge answers instantly (single-digit ms on a healthy local
// socket). They must not inherit the full tool budget, otherwise the loop sits
// waiting two minutes just to learn the bridge is offline.
const FAST_TYPES = new Set([
  "ping", "studio_status", "list_mcp_servers", "get_servers",
  "list_tools", "get_tools", "capabilities", "list_ai_providers",
]);
// How long to wait for a socket that is not open before declaring it offline.
// The reconnect ceiling is 2s and connecting to a LOCAL socket takes a few ms,
// so a healthy bridge reconnects well inside this window; waiting longer is
// exactly the "bridge is unreachable" delay users complained about.
//
// DELIBERATELY shorter than the 4314 ms measured for a socket that was MID-
// RECONNECT: the first probe is expected to lose that race, and runTool's
// preflight allows one more attempt.
//
// Be precise about what the two attempts cover. The 8000 ms in the preflight is
// only the RACE timeout around bg({type:"ping"}); the second ping still waits at
// most CONNECT_WAIT_MS (2.5 s) for the socket itself. So the two attempts spend
// roughly 2 x 2.5 s = 5 s waiting on the connection, which is what makes the
// measured 4.3 s case land on the retry. Without the retry, blocking the FIRST
// attempt for 4.3 s would tax every ordinary cold start to cover a case the
// second attempt already handles.
const CONNECT_WAIT_MS = 2500;

let ws = null;
let connected = false;
let bridgeToken = "";
let approverToken = "";
let profileId = "";
let profileLabel = "";
let profilesCache = [];
let tasksCache = [];
let canApprove = false;
let bridgeTokenLoaded = false;
let authNeeded = false;
let authHalted = false; // terminal 401/403 received; stop automatic retries until re-paired
let authErrorCode = "";
let nativeRetryAfter401 = false;
let emergencyStopped = false;
let nativePairAttempted = false;
let authBootPromise = null;
const pendingApprovals = new Map(); // approval_id -> request payload
let fileTick = 0; // finished commands on "My files": the popup asks for its list again when this moves
let approvalMode = "ask"; // runtime approval mode mirrored from the bridge ("ask" | "auto_edit" | "turbo")
let reconnectDelay = RECONNECT_MIN;
let reconnectTimer = null;
let extensionReloadTimer = null;
let heartbeatTimer = null;
let lastMessageAt = 0; // timestamp of the last frame received from the bridge
let nextId = 1;
const pending = new Map(); // id -> {resolve, timer}
let toolsCache = [];
let mcpAlive = false;
let serversCache = [];
let aiProvidersCache = [];
let routingCache = null;
let gatewayUrl = null;
let bridgeVersion = null;
// true/false = a PLACE is loaded and usable in Roblox Studio; null = unknown.
// The MCP process stays alive when Studio is closed or its MCP option is off,
// so this is probed separately (bridge "studio_status").
let studioConnected = null;
// true/false = a Roblox Studio app is connected to the MCP server at all; null =
// unknown. studioApp=true with studioConnected=false means "Studio open but no
// place"; studioApp=false means "Studio closed OR its MCP option disabled".
let studioApp = null;
// true/false = a Roblox Studio WINDOW/PROCESS exists on this machine (checked
// bridge-side via tasklist); null = unknown/old bridge. Distinguishes the two
// studioApp=false sub-cases the UI must word differently: Studio genuinely not
// launched ("open Roblox Studio") vs Studio OPEN but its MCP plugin never
// registered with the bridge - the documented fix for the latter is opening
// Assistant Settings > MCP Servers inside Studio (validated live 3x), which
// "open Roblox Studio" wording completely fails to convey.
let studioProc = null;

function log(...a) {
  console.log("[zs-bg]", ...a);
}

function encodeBase64Url(str) {
  try {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  } catch (_) {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(str, "utf8").toString("base64url");
    }
    return "";
  }
}

function activeWsToken() {
  return (approverToken || bridgeToken || "").trim();
}

function buildBridgeWsUrl() {
  // Never place credentials in WebSocket query strings; credentials travel via Sec-WebSocket-Protocol.
  return BRIDGE_WS_URLS[currentUrlIndex % BRIDGE_WS_URLS.length];
}

function buildBridgeWsSubprotocols(tokenOverride) {
  const tok = typeof tokenOverride === "string" ? tokenOverride.trim() : activeWsToken();
  if (!tok) return [WS_SUBPROTOCOL];
  if (/^[A-Za-z0-9._-]+$/.test(tok)) {
    return [WS_SUBPROTOCOL, `snapgent-auth.${tok}`];
  }
  const encoded = encodeBase64Url(tok);
  return encoded ? [WS_SUBPROTOCOL, `snapgent-auth-b64.${encoded}`] : [WS_SUBPROTOCOL];
}

function updateActionBadge() {
  try {
    if (!chrome || !chrome.action || typeof chrome.action.setBadgeText !== "function") return;
    const count = pendingApprovals.size;
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
    if (count > 0 && typeof chrome.action.setBadgeBackgroundColor === "function") {
      chrome.action.setBadgeBackgroundColor({ color: "#d9534f" });
    }
  } catch (_) { }
}

function ensureProfileId(storedId) {
  if (typeof storedId === "string" && storedId.trim()) return storedId.trim();
  const gen = `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    if (chrome && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
      chrome.storage.local.set({ [PROFILE_ID_STORAGE_KEY]: gen });
    }
  } catch (_) { }
  return gen;
}

function normalizeProfileLabel(value) {
  return String(value == null ? "" : value).trim().slice(0, 64);
}

function workerIdFor(profile, provider) {
  const pid = String(profile || profileId || "default").trim();
  const prov = String(provider || "").trim().toLowerCase();
  return prov ? `${pid}:${prov}` : pid;
}

function loadStoredBridgeToken() {
  return new Promise((resolve) => {
    try {
      if (!chrome || !chrome.storage || !chrome.storage.local || typeof chrome.storage.local.get !== "function") {
        profileId = ensureProfileId(profileId);
        bridgeTokenLoaded = true;
        resolve(activeWsToken());
        return;
      }
      chrome.storage.local.get(
        [BRIDGE_TOKEN_STORAGE_KEY, BRIDGE_APPROVER_TOKEN_STORAGE_KEY, PROFILE_ID_STORAGE_KEY, PROFILE_LABEL_STORAGE_KEY],
        (items) => {
          const stored = items && typeof items[BRIDGE_TOKEN_STORAGE_KEY] === "string"
            ? items[BRIDGE_TOKEN_STORAGE_KEY].trim()
            : "";
          const storedApprover = items && typeof items[BRIDGE_APPROVER_TOKEN_STORAGE_KEY] === "string"
            ? items[BRIDGE_APPROVER_TOKEN_STORAGE_KEY].trim()
            : "";
          profileId = ensureProfileId(items && items[PROFILE_ID_STORAGE_KEY]);
          profileLabel = normalizeProfileLabel(items && items[PROFILE_LABEL_STORAGE_KEY]);
          if (stored) bridgeToken = stored;
          if (storedApprover) approverToken = storedApprover;
          if (bridgeToken || approverToken) authNeeded = false;
          bridgeTokenLoaded = true;
          resolve(activeWsToken());
        }
      );
    } catch (_) {
      profileId = ensureProfileId(profileId);
      bridgeTokenLoaded = true;
      resolve(activeWsToken());
    }
  });
}

function saveBridgeToken(token, nextApproverToken) {
  const cleaned = typeof token === "string" ? token.trim() : "";
  bridgeToken = cleaned;
  if (typeof nextApproverToken === "string") {
    approverToken = nextApproverToken.trim();
  } else if (!cleaned) {
    approverToken = "";
  }
  authNeeded = !activeWsToken();
  authHalted = false;
  authErrorCode = "";
  try {
    if (chrome && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
      chrome.storage.local.set({
        [BRIDGE_TOKEN_STORAGE_KEY]: bridgeToken,
        [BRIDGE_APPROVER_TOKEN_STORAGE_KEY]: approverToken,
      });
    }
  } catch (_) { }
}

function tryNativeHostToken() {
  return new Promise((resolve) => {
    try {
      if (!chrome || !chrome.runtime || typeof chrome.runtime.sendNativeMessage !== "function") {
        resolve({ ok: false, error: "Chrome Native Messaging API not available (reload extension to grant permission)." });
        return;
      }
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { type: "get_auth_token" }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok || (!resp.token && !resp.approver_token)) {
          resolve({
            ok: false,
            error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || (resp && resp.error) || "Native host unavailable. Run start.bat or bridge.py --install-native-host.",
          });
          return;
        }
        const prevWsTok = activeWsToken();
        saveBridgeToken(resp.token || "", resp.approver_token || "");
        const changed = activeWsToken() !== prevWsTok;
        resolve({
          ok: true,
          token: resp.token || "",
          hasApproverToken: Boolean(resp.approver_token),
          changed,
        });
      });
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

// ── WebSocket lifecycle ─────────────────────────────────────────────────
function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (authBootPromise) {
    return;
  }
  clearTimeout(reconnectTimer);
  if (!bridgeTokenLoaded) {
    authBootPromise = loadStoredBridgeToken()
      .then(async () => {
        if (!activeWsToken() && !nativePairAttempted) {
          nativePairAttempted = true;
          await tryNativeHostToken();
        }
      })
      .finally(() => {
        authBootPromise = null;
        connect();
      });
    return;
  }
  if (!activeWsToken()) {
    authNeeded = true;
    authHalted = true;
    authErrorCode = authErrorCode || "missing_token";
    broadcastStatus();
    return;
  }
  let openedThisAttempt = false;
  try {
    ws = new WebSocket(buildBridgeWsUrl(), buildBridgeWsSubprotocols());
  } catch (e) {
    log("WebSocket ctor failed for " + buildBridgeWsUrl(), e);
    currentUrlIndex++;
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    openedThisAttempt = true;
    connected = true;
    authNeeded = false;
    authHalted = false;
    authErrorCode = "";
    nativeRetryAfter401 = false;
    reconnectDelay = RECONNECT_MIN;
    lastMessageAt = Date.now();
    log("connected to bridge at " + buildBridgeWsUrl());
    sendClientHello();
    startHeartbeat();
    broadcastStatus();
  };

  ws.onmessage = (ev) => {
    lastMessageAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleBridgeMessage(msg);
  };

  ws.onclose = () => {
    if (!openedThisAttempt && !activeWsToken()) {
      authNeeded = true;
    }
    const neverOpened = !openedThisAttempt;
    connected = false;
    canApprove = false;
    mcpAlive = false;
    emergencyStopped = false;
    studioConnected = null;
    studioApp = null;
    studioProc = null;
    serversCache = [];
    aiProvidersCache = [];
    profilesCache = [];
    tasksCache = [];
    routingCache = null;
    gatewayUrl = null;
    bridgeVersion = null;
    pendingApprovals.clear();
    updateActionBadge();
    stopHeartbeat();
    failAllPending("bridge connection closed");
    broadcastStatus();
    if (!neverOpened) {
      authHalted = false;
      scheduleReconnect();
      return;
    }
    // A WebSocket handshake failure hides the HTTP status, so distinguish
    // "bridge offline" from terminal 401/403 auth/origin rejection via HTTP.
    probeAuthStatus().then(async (probe) => {
      if (probe.status === 401) {
        if (!nativeRetryAfter401) {
          nativeRetryAfter401 = true;
          const refreshed = await tryNativeHostToken();
          if (refreshed.ok && refreshed.changed) {
            reconnectDelay = RECONNECT_MIN;
            connect();
            return;
          }
        }
        // Terminal auth rejection: halt blind reconnect storms until user or Native Messaging re-pairs.
        authHalted = true;
        authNeeded = true;
        authErrorCode = probe.code || "invalid_token";
        broadcastStatus();
        return;
      }
      if (probe.status === 403) {
        authHalted = true;
        authNeeded = true;
        authErrorCode = probe.code || "forbidden_origin";
        broadcastStatus();
        return;
      }
      authHalted = false;
      authErrorCode = "";
      broadcastStatus();
      currentUrlIndex++; // bridge unreachable: try the other loopback name next
      scheduleReconnect();
    });
  };

  ws.onerror = () => {
    // onclose will follow; nothing to do here but avoid an unhandled error.
    try { ws.close(); } catch { }
  };
}

// Inspect HTTP response from the bridge port to detect terminal 401/403 errors cleanly.
async function probeAuthStatus() {
  if (typeof fetch !== "function") return { status: 0, code: "" };
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1500) : null;
  try {
    const tok = activeWsToken();
    const res = await fetch(`${BASE_WS_URL.replace(/^ws/i, "http")}/`, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      headers: {
        "X-Snapgent-Probe": "1",
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const code = res.headers && typeof res.headers.get === "function"
      ? String(res.headers.get("X-Snapgent-Auth-Error") || "").trim()
      : "";
    return { status: res.status, code };
  } catch (_) {
    return { status: 0, code: "" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (authHalted) {
    return;
  }
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 1.7, RECONNECT_MAX);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (connected) {
      // Half-open socket: the WS still reports OPEN but nothing comes through.
      //
      // STALENESS IS PROVED, NOT GUESSED. Chrome suspends an idle MV3 service
      // worker and setInterval does not run while suspended, so on wake-up
      // lastMessageAt is ALWAYS older than STALE_SOCKET_MS. Closing on elapsed
      // time alone therefore killed a perfectly healthy socket, onclose
      // reconnected, the worker idled again and the cycle repeated (measured:
      // 203 connect/disconnect events in a day while a manual ping answered in
      // 1 ms). So ask the bridge for a real pong and close only when it does
      // not answer.
      //
      // The decision itself lives in ZSGuard.heartbeatDecision (imported at the
      // top of this file) so the tested rule is the rule that runs.
      const decision = ZSGuard.heartbeatDecision({
        now: Date.now(),
        lastMessageAt,
        staleMs: STALE_SOCKET_MS,
      });
      if (decision.shouldProbe) {
        const pong = await send({ type: "ping" }, 4000).catch(() => null);
        const answered = !!(pong && pong.ok);
        const final = ZSGuard.heartbeatDecision({
          now: Date.now(),
          lastMessageAt,
          staleMs: STALE_SOCKET_MS,
          pongAnswered: answered,
        });
        if (connected && final.close) {
          log("socket stale after failed ping, forcing reconnect");
          try { ws.close(); } catch { }
        } else {
          // The bridge answered, so the socket is healthy: the gap was the
          // suspended worker, not a dead half-open socket.
          lastMessageAt = Date.now();
        }
        return;
      }
      // Keeps the MV3 service worker alive AND detects a half-open socket.
      send({ type: "ping" }).catch(() => { });
      refreshStudioStatus();
    }
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

// Resolve once the socket is OPEN, or false after `timeout` ms.
function waitForConnection(timeout = 8000) {
  return new Promise((resolve) => {
    if (connected && ws && ws.readyState === WebSocket.OPEN) return resolve(true);
    connect(); // nudge a (re)connection - important after a worker wake-up
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (connected && ws && ws.readyState === WebSocket.OPEN) {
        clearInterval(iv);
        resolve(true);
      } else if (Date.now() - t0 > timeout) {
        clearInterval(iv);
        resolve(false);
      }
    }, 100);
  });
}

// ── request/response over the socket ────────────────────────────────────
async function send(obj, timeout = REQUEST_TIMEOUT_DEFAULT, tabId) {
  // The MV3 service worker can be suspended; the first message after a wake-up
  // arrives before the socket has re-opened. Wait for it instead of failing -
  // otherwise Kimi wrongly hears "bridge offline". Probe types fail fast so the
  // loop learns "offline" quickly instead of staring at a spinner; a real tool
  // run still waits the longer budget.
  const fast = FAST_TYPES.has(obj && obj.type);
  if (!connected || !ws || ws.readyState !== WebSocket.OPEN) {
    await waitForConnection(fast ? CONNECT_WAIT_MS : 8000);
  }
  return new Promise((resolve) => {
    if (!connected || !ws || ws.readyState !== WebSocket.OPEN) {
      resolve({ ok: false, kind: "disconnected", sent: false, error: "bridge not connected" });
      return;
    }
    const id = nextId++;
    const payload = { ...obj, id };
    // A probe the bridge answers in milliseconds must not inherit the full tool
    // budget; otherwise "offline" takes two minutes to surface.
    const effectiveTimeout = fast ? Math.min(timeout, FAST_TIMEOUT) : timeout;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve({ ok: false, kind: "timeout", error: "bridge did not respond in time" });
      }
    }, effectiveTimeout);
    pending.set(id, { resolve, timer, sent: false, tabId, waiting: false });
    try {
      ws.send(JSON.stringify(payload));
      // Past this line the bridge may already have executed the request. A
      // caller that retries has to know the difference: retrying a write_file
      // or a git_commit that did land would apply it twice.
      const entry = pending.get(id);
      if (entry) entry.sent = true;
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, kind: "disconnected", sent: false, error: String(e) });
    }
  });
}

// The tab whose command waits for an approval is told so, and told when it is
// over. Only the fact: what waits, and the answer to it, stay in the popup and
// the companion.
function markWaiting(id, waiting) {
  const p = pending.get(id);
  if (!p || typeof p.tabId !== "number" || p.waiting === waiting) return;
  p.waiting = waiting;
  try {
    const sent = chrome.tabs.sendMessage(p.tabId, { type: "zs-approval", waiting });
    if (sent && typeof sent.catch === "function") sent.catch(() => { });
  } catch (_) { }
}

// Opens the panel that holds the approvals, for a click in a page. It only works
// inside that click, so nothing may be awaited before open().
function openApprovals(sender) {
  if (!canApprove) return Promise.resolve({ ok: false, kind: "not_approver" });
  const windowId = sender && sender.tab && sender.tab.windowId;
  try {
    if (typeof windowId !== "number") throw new Error("no window");
    return chrome.sidePanel.open({ windowId }).then(() => ({ ok: true }), () => ({ ok: false, kind: "no_panel" }));
  } catch (_) {
    return Promise.resolve({ ok: false, kind: "no_panel" }); // Firefox, or an old Chrome
  }
}

// The keyboard shortcut shows and hides the bar of the page in front, a second one
// its message queue. They can do nothing else: no key starts, stops or approves
// anything.
const SHOW_HIDE = new Map([["toggle-bar", "zs-toggle-bar"], ["toggle-queue", "zs-toggle-queue"]]);
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    const type = SHOW_HIDE.get(command);
    if (!type || !tab || typeof tab.id !== "number") return;
    chrome.tabs.sendMessage(tab.id, { type }, { frameId: 0 }).catch(() => { });
  });
}
// The keys as they are set now: the user can change them, and Chrome leaves one
// empty when another extension already has it.
async function showHideKeys() {
  let all = [];
  try { all = await chrome.commands.getAll(); } catch (_) { }
  const key = (name) => (all.find((c) => c.name === name) || {}).shortcut || "";
  return { key: key("toggle-bar"), queueKey: key("toggle-queue") };
}

// ── fire-and-forget progress frames ─────────────────────────────────────
// A progress frame is advisory: it carries no result and the bridge answers it with
// silence (no id, no reply). It must therefore NEVER register a pending request -
// doing that would fabricate a "timeout" a minute later for something that worked.
function pushFrame(frame) {
  if (!connected || !ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify({ type: "stream", frame }));
    return true;
  } catch (e) {
    return false;
  }
}

// Ask the bridge whether a Roblox Studio instance is actually connected to the
// MCP server. Broadcasts only on change so the UI updates promptly but quietly.
let studioProbing = false;
async function refreshStudioStatus() {
  if (studioProbing || !connected) return;
  studioProbing = true;
  try {
    const r = await send({ type: "studio_status" }, 12000);
    const v = r && r.ok && typeof r.studio === "boolean" ? r.studio : null;
    if (v !== studioConnected) {
      studioConnected = v;
      broadcastStatus();
    }
  } finally {
    studioProbing = false;
  }
}

function requestExtensionReload(reason) {
  if (extensionReloadTimer) return;
  log("bridge requested an extension reload" + (reason ? ": " + reason : ""));
  try {
    chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
      if ((chrome.runtime && chrome.runtime.lastError) || !Array.isArray(tabs)) return;
      for (const tab of tabs) {
        try {
          const pending = chrome.tabs.sendMessage(tab.id, { type: "zs-extension-reload", reason: reason || "" });
          if (pending && typeof pending.catch === "function") pending.catch(() => { });
        } catch (_) { }
      }
    });
  } catch (_) { }
  extensionReloadTimer = setTimeout(() => {
    extensionReloadTimer = null;
    try {
      if (chrome.runtime && typeof chrome.runtime.reload === "function") chrome.runtime.reload();
    } catch (e) {
      log("extension reload failed", e);
    }
  }, 200);
}

function handleBridgeMessage(msg) {
  if (msg.type === "extension_reload") {
    requestExtensionReload(msg.reason || "");
    return;
  }
  if ("studio" in msg && (typeof msg.studio === "boolean" || msg.studio === null)) {
    studioConnected = msg.studio;
  }
  if ("studio_app" in msg && (typeof msg.studio_app === "boolean" || msg.studio_app === null)) {
    studioApp = msg.studio_app;
  }
  if ("studio_proc" in msg && (typeof msg.studio_proc === "boolean" || msg.studio_proc === null)) {
    studioProc = msg.studio_proc;
  }
  if (msg.type === "studio_status") {
    resolvePending(msg.id, { ok: true, studio: studioConnected });
    broadcastStatus();
    return;
  }
  if (msg.type === "profiles") {
    if (Array.isArray(msg.profiles)) profilesCache = msg.profiles;
    resolvePending(msg.id, { ok: true, profiles: profilesCache });
    broadcastStatus();
    return;
  }
  if (msg.type === "connected") {
    bridgeVersion = typeof msg.bridge_version === "string" ? msg.bridge_version : null;
    mcpAlive = !!msg.mcp_alive;
    emergencyStopped = !!msg.emergency_stopped;
    // The bridge keeps its approval mode across an extension reload; without
    // this a fresh worker shows Ask while Turbo is still live. Older bridges
    // omit the field, so the last known mode stays.
    if (typeof msg.approval_mode === "string" && msg.approval_mode) approvalMode = msg.approval_mode;
    if (typeof msg.can_approve === "boolean") canApprove = msg.can_approve;
    if (Array.isArray(msg.pending_approvals)) {
      pendingApprovals.clear();
      for (const item of msg.pending_approvals) {
        if (item && item.approval_id) pendingApprovals.set(item.approval_id, item);
      }
      updateActionBadge();
    }
    if (Array.isArray(msg.tools)) toolsCache = msg.tools;
    if (Array.isArray(msg.servers)) serversCache = msg.servers;
    if (Array.isArray(msg.ai_providers)) aiProvidersCache = msg.ai_providers;
    if (Array.isArray(msg.profiles)) profilesCache = msg.profiles;
    if (msg.routing && typeof msg.routing === "object") routingCache = msg.routing;
    if (typeof msg.gateway_url === "string") gatewayUrl = msg.gateway_url;
    broadcastStatus();
    return;
  }
  if (msg.type === "client_hello_ack") {
    if (typeof msg.can_approve === "boolean") canApprove = msg.can_approve;
    if (Array.isArray(msg.pending_approvals)) {
      pendingApprovals.clear();
      for (const item of msg.pending_approvals) {
        if (item && item.approval_id) pendingApprovals.set(item.approval_id, item);
      }
      updateActionBadge();
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (canApprove) {
        try {
          chrome.storage.local.get([AUTO_JB_STORAGE_KEY], (r) => {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            const local = r && r[AUTO_JB_STORAGE_KEY];
            if (local && typeof local === "object") {
              lastAutoJbSig = autoJbSignature(local);
              ws.send(JSON.stringify({ type: "merge_auto_jb", auto_jb: local }));
            } else {
              ws.send(JSON.stringify({ type: "get_auto_jb" }));
            }
          });
        } catch (_) {
          try { ws.send(JSON.stringify({ type: "get_auto_jb" })); } catch (__) { }
        }
      } else {
        try { ws.send(JSON.stringify({ type: "get_auto_jb" })); } catch (_) { }
      }
    }
    broadcastStatus();
    return;
  }
  if (msg.type === "auto_jb_updated" || (msg.type === "auto_jb_state" && msg.ok)) {
    const remote = msg.auto_jb;
    if (remote && typeof remote === "object") {
      applyRemoteAutoJb(remote);
    }
    return;
  }
  if (msg.type === "approval_request") {
    if (msg.approval_id) {
      pendingApprovals.set(msg.approval_id, {
        approval_id: msg.approval_id,
        server: msg.server || "mcp",
        tool: msg.tool || "tool",
        category: msg.category || "gated",
        reason: msg.reason || "",
        args_hash: msg.args_hash || "",
        arguments_preview: msg.arguments_preview || "{}",
        requester: msg.requester || "",
        timeout_seconds: msg.timeout_seconds || 60,
      });
      updateActionBadge();
      broadcastStatus();
    }
    return;
  }
  if (msg.type === "approval_resolved") {
    if (msg.approval_id) {
      pendingApprovals.delete(msg.approval_id);
      updateActionBadge();
      broadcastStatus();
    }
    return;
  }
  if (msg.type === "approval_mode") {
    if (msg.mode) approvalMode = String(msg.mode);
    resolvePending(msg.id, { ok: !!msg.ok, mode: approvalMode, error: msg.error });
    broadcastStatus();
    return;
  }
  if (msg.type === "approval_mode_changed") {
    if (msg.mode) approvalMode = String(msg.mode);
    broadcastStatus();
    return;
  }
  if (msg.type === "approval_decision_ack") {
    resolvePending(msg.id, { ok: !!msg.ok, approval_id: msg.approval_id, approved: !!msg.approved, error: msg.error });
    return;
  }
  if (msg.type === "emergency_stop_ack") {
    emergencyStopped = !!msg.emergency_stopped;
    resolvePending(msg.id, { ok: !!msg.ok, emergency_stopped: emergencyStopped });
    broadcastStatus();
    return;
  }
  if (msg.type === "pong") {
    resolvePending(msg.id, { ok: true });
    return;
  }
  if (msg.type === "cancel_subagents") {
    cancelAllSubagents("Cancelled from VS Code Companion.");
    broadcastStatus();
    return;
  }
  if (msg.type === "tools") {
    if (Array.isArray(msg.tools)) toolsCache = msg.tools;
    if (Array.isArray(msg.servers)) serversCache = msg.servers;
    mcpAlive = !!msg.mcp_alive;
    resolvePending(msg.id, { ok: true, tools: toolsCache });
    broadcastStatus();
    return;
  }
  if (msg.type === "tool_approval_required") {
    markWaiting(msg.id, true);
    return;
  }
  if (msg.type === "tool_progress") {
    markWaiting(msg.id, false);
    if (msg.phase === "end" && msg.server === "files") {
      fileTick++;
      broadcastStatus();
    }
    return;
  }
  if (msg.type === "file_changes") {
    resolvePending(msg.id, { ok: !!msg.ok, changes: msg.changes || [], bytes: msg.bytes || 0, days: msg.days || 0, error: msg.error });
    return;
  }
  if (msg.type === "tool_result") {
    resolvePending(msg.id, msg.ok
      ? { ok: true, text: msg.text, images: msg.images || [] }
      : {
        ok: false,
        kind: msg.kind,
        requires_approval: !!msg.requires_approval,
        server: msg.server,
        tool: msg.tool,
        error: msg.error,
      });
    return;
  }
  if (msg.type === "mcp_status") {
    mcpAlive = !!msg.alive;
    if (Array.isArray(msg.tools)) toolsCache = msg.tools;
    if (Array.isArray(msg.servers)) serversCache = msg.servers;
    resolvePending(msg.id, { ok: !!msg.ok, alive: msg.alive, error: msg.error });
    broadcastStatus();
    return;
  }
  if (msg.type === "server_changed") {
    // The bridge acks, then restarts itself to reload config.json. The socket
    // will drop right after this - the content script shows a spinner until the
    // reconnect lands and a fresh status arrives.
    resolvePending(msg.id, { ok: !!msg.ok, error: msg.error, restarting: !!msg.restarting });
    return;
  }
  if (msg.type === "ai_providers") {
    if (Array.isArray(msg.providers)) aiProvidersCache = msg.providers;
    if (msg.routing && typeof msg.routing === "object") routingCache = msg.routing;
    if (typeof msg.gateway_url === "string") gatewayUrl = msg.gateway_url;
    resolvePending(msg.id, {
      ok: !!msg.ok,
      providers: aiProvidersCache,
      routing: routingCache,
      models: msg.models || [],
      gateway_url: gatewayUrl,
    });
    broadcastStatus();
    return;
  }
  if (msg.type === "ai_provider_updated") {
    if (Array.isArray(msg.providers)) aiProvidersCache = msg.providers;
    if (msg.routing && typeof msg.routing === "object") routingCache = msg.routing;
    resolvePending(msg.id, { ok: !!msg.ok, providers: aiProvidersCache, routing: routingCache, error: msg.error });
    broadcastStatus();
    return;
  }
  if (msg.type === "chat_completion_result" || msg.type === "gateway_subagent_result" || msg.type === "gateway_subagents_result" || msg.type === "insomnia_control_result") {
    resolvePending(msg.id, msg);
    return;
  }
  if (msg.type === "browser_chat") {
    const reuseWorker = msg.reuse_worker === true;
    const temporary = msg.temporary !== undefined
      ? Boolean(msg.temporary)
      : Boolean(reuseWorker && browserPrefs.temporaryPool);
    const autoClose = reuseWorker ? false : (msg.auto_close !== false);
    spawnSubagentTab(
      {
        provider: msg.provider || browserPrefs.defaultProvider || "gemini",
        task: msg.task || "",
        timeout: msg.timeout || 300000,
        auto_close: autoClose,
        reuse_worker: reuseWorker,
        bridge_req_id: msg.id || "",
        temporary,
        model_preset: msg.model_preset || "",
        thinking_level: msg.thinking_level || "",
        fallback: false,
        force_browser: true,
        allow_tools: msg.allow_tools === true,
        target_server: msg.target_server || "antigravity",
      },
      null
    )
      .then((res) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "browser_chat_result", id: msg.id, ...res }));
        }
      })
      .catch((err) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "browser_chat_result",
              id: msg.id,
              ok: false,
              error: (err && err.message) || String(err),
            })
          );
        }
      });
    return;
  }
  if (msg.type === "browser_chat_cancel") {
    const targetBridgeId = msg.id || msg.request_id || "";
    const reason = msg.reason || "Cancelled by gateway.";
    let found = false;
    if (targetBridgeId) {
      for (const [saId, sess] of subagentSessions.entries()) {
        if (sess && sess.bridgeReqId === targetBridgeId) {
          cancelSubagent(saId, reason);
          found = true;
        }
      }
    }
    if (!found && ws && ws.readyState === WebSocket.OPEN && targetBridgeId) {
      ws.send(JSON.stringify({
        type: "browser_chat_result",
        id: targetBridgeId,
        ok: false,
        cancelled: true,
        error: reason,
      }));
    }
    return;
  }
  if (msg.type === "handoff_result") {
    resolvePending(msg.id, msg);
    return;
  }
  if (msg.type === "handoff_dispatch") {
    handleRemoteHandoffDispatch(msg).catch(() => { });
    return;
  }
  if (msg.type === "sdd_command") {
    try {
      chrome.tabs.query({}, (tabs) => {
        for (const t of tabs || []) {
          if (t && typeof t.id === "number") {
            chrome.tabs.sendMessage(t.id, {
              type: "zs-sdd-command",
              task_id: msg.task_id || "",
              command: msg.command || "",
              notes: msg.notes || "",
            }).catch(() => { });
          }
        }
      });
    } catch (_) { }
    return;
  }
  if (msg.type === "handoff_status") {
    if (Array.isArray(msg.tasks)) tasksCache = msg.tasks;
    resolvePending(msg.id, msg);
    broadcastStatus();
    return;
  }
  if (msg.type === "tasks") {
    if (Array.isArray(msg.tasks)) tasksCache = msg.tasks;
    resolvePending(msg.id, msg);
    broadcastStatus();
    return;
  }
  if (msg.type === "task") {
    resolvePending(msg.id, msg);
    return;
  }
  if (msg.type === "task_updated") {
    if (msg.task && msg.task.task_id) {
      const idx = tasksCache.findIndex((t) => t && t.task_id === msg.task.task_id);
      if (idx >= 0) tasksCache[idx] = msg.task;
      else tasksCache.unshift(msg.task);
      tasksCache = tasksCache.slice(0, 50);
    }
    if (msg.id !== undefined) resolvePending(msg.id, msg);
    broadcastStatus();
    return;
  }
  if (msg.type === "error") {
    resolvePending(msg.id, { ok: false, error: msg.error });
    return;
  }
}

function resolvePending(id, value) {
  const p = pending.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(id);
  p.resolve(value);
}

function failAllPending(reason) {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    // `sent` tells the caller whether the frame left the extension. A request
    // still waiting on waitForConnection never reached the bridge, so it is
    // safe to re-send; one that had gone out may already have run.
    p.resolve({ ok: false, kind: "disconnected", sent: !!p.sent, error: reason });
  }
  pending.clear();
}

// ── status push to any open DeepSeek tab + popup ─────────────────────────
function listActiveSubagents() {
  const out = [];
  for (const [id, s] of subagentSessions.entries()) {
    out.push({
      id,
      provider: s.provider || "unknown",
      stage: s.stage || "unknown",
      childTabId: typeof s.childTabId === "number" ? s.childTabId : null,
      startedAt: s.startedAt || 0,
      lastHeartbeatAt: s.lastHeartbeatAt || 0,
      stallTimeoutMs: s.stallTimeoutMs || 0,
    });
  }
  return out;
}

function getBrowserProviderCooldown(provider) {
  if (!provider) return null;
  const entry = browserProviderCooldowns.get(provider);
  if (!entry) return null;
  if (entry.until <= Date.now()) {
    browserProviderCooldowns.delete(provider);
    return null;
  }
  return entry;
}

function markBrowserProviderFailure(provider, reason = "", opts = {}) {
  if (!provider) return null;
  const text = String(reason || "");
  const isRateLimit = /429|rate[\s_-]?limit|usage[\s_-]?limit|too many requests|quota|limit reached/i.test(text);
  const defaultMs = isRateLimit ? BROWSER_RATE_LIMIT_COOLDOWN_MS : BROWSER_COOLDOWN_MS;
  const durationMs = Number.isFinite(opts.cooldownMs) && opts.cooldownMs > 0 ? opts.cooldownMs : defaultMs;
  const prev = getBrowserProviderCooldown(provider);
  const entry = {
    until: Date.now() + durationMs,
    reason: text || (opts.stalled ? "stalled" : opts.timedOut ? "timed_out" : "failed"),
    failures: (prev ? prev.failures : 0) + 1,
  };
  browserProviderCooldowns.set(provider, entry);
  broadcastStatus();
  return entry;
}

function clearBrowserProviderCooldown(provider) {
  if (!provider) {
    const had = browserProviderCooldowns.size > 0;
    browserProviderCooldowns.clear();
    if (had) broadcastStatus();
    return had;
  }
  const deleted = browserProviderCooldowns.delete(provider);
  if (deleted) broadcastStatus();
  return deleted;
}

function listBrowserCooldowns() {
  const now = Date.now();
  const out = [];
  for (const [provider, entry] of browserProviderCooldowns.entries()) {
    if (entry.until <= now) {
      browserProviderCooldowns.delete(provider);
      continue;
    }
    out.push({
      provider,
      remainingMs: entry.until - now,
      until: entry.until,
      reason: entry.reason,
      failures: entry.failures,
    });
  }
  return out;
}

function orderBrowserCandidates(candidates) {
  if (!Array.isArray(candidates) || candidates.length <= 1) return candidates;
  const healthy = [];
  const cooled = [];
  for (const cand of candidates) {
    const cd = getBrowserProviderCooldown(cand.provider);
    if (cd) cooled.push({ cand, until: cd.until });
    else healthy.push(cand);
  }
  if (healthy.length === 0 || cooled.length === 0) {
    return cooled.length > 0
      ? cooled.sort((a, b) => a.until - b.until).map((x) => x.cand)
      : healthy;
  }
  cooled.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooled.map((x) => x.cand)];
}

async function fetchGatewayMetrics() {
  if (!connected || !gatewayUrl) {
    return { ok: false, error: "Gateway URL not available." };
  }
  let metricsUrl;
  try {
    const u = new globalThis.URL(gatewayUrl);
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
      return { ok: false, error: "Gateway host not allowed." };
    }
    const basePath = u.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
    metricsUrl = `${u.origin}${basePath}/metrics`;
  } catch (e) {
    return { ok: false, error: "Invalid gateway URL." };
  }
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 2500) : null;
  try {
    const gwTok = (bridgeToken || approverToken || "").trim();
    const fetchHeaders = gwTok ? { Authorization: `Bearer ${gwTok}` } : undefined;
    const res = await fetch(metricsUrl, {
      method: "GET",
      credentials: "omit",
      ...(fetchHeaders ? { headers: fetchHeaders } : {}),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const metrics = await res.json();
    return { ok: true, metrics };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function statusObj(forContentTab = false) {
  return {
    type: "zs-status",
    connected,
    canApprove,
    mcpAlive,
    bridgeVersion,
    studio: studioConnected,
    studioApp,
    studioProc,
    tools: toolsCache.length,
    servers: serversCache,
    aiProviders: aiProvidersCache,
    routing: routingCache,
    gatewayUrl,
    activeSubagents: subagentSessions.size,
    subagents: listActiveSubagents(),
    browserCooldowns: listBrowserCooldowns(),
    profileId,
    profileLabel,
    profiles: profilesCache,
    tasks: tasksCache,
    hasBridgeToken: Boolean(activeWsToken()),
    authNeeded,
    authHalted,
    authErrorCode,
    emergencyStopped,
    approvalMode,
    pendingApprovalCount: pendingApprovals.size,
    pendingApprovals: forContentTab ? [] : [...pendingApprovals.values()],
    ...(forContentTab ? {} : { fileTick }),
  };
}

function broadcastStatus() {
  try {
    const p = chrome.runtime.sendMessage(statusObj(false));
    if (p && typeof p.catch === "function") p.catch(() => { });
  } catch (_) { }
  const tabPayload = statusObj(true);
  try {
    chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
      if ((chrome.runtime && chrome.runtime.lastError) || !Array.isArray(tabs)) return;
      for (const t of tabs) {
        try {
          const tp = chrome.tabs.sendMessage(t.id, tabPayload);
          if (tp && typeof tp.catch === "function") tp.catch(() => { });
        } catch (_) { }
      }
    });
  } catch (_) { }
}

// ── messages from content.js / popup.js ─────────────────────────────────
// -- Multi-tab subagent orchestration --
function emitSubagentProgress(parentTabId, event) {
  if (typeof parentTabId !== "number") return;
  chrome.tabs.sendMessage(parentTabId, {
    type: "zs-subagent-progress",
    ...event,
    ts: Date.now(),
  }).catch(() => { });
}

// Keep Windows awake while browser subagents run (Insomnia-Windows via bridge).
// Gateway subagents are handled bridge-side; this covers the browser path only.
let insomniaHeld = false;
function syncInsomniaKeepAwake(justStarted = false) {
  if (!connected) return;
  const active = subagentSessions.size > 0;
  if (active && !insomniaHeld) {
    insomniaHeld = true;
    send({ type: "insomnia_control", action: "start", seconds: 660 }, 15000).catch(() => { });
  } else if (active && justStarted) {
    send({ type: "insomnia_control", action: "extend", seconds: 660 }, 15000).catch(() => { });
  } else if (!active && insomniaHeld) {
    insomniaHeld = false;
    send({ type: "insomnia_control", action: "end" }, 15000).catch(() => { });
  }
}

function settleSubagent(subagentId, payload) {
  const session = subagentSessions.get(subagentId);
  if (!session) return false;
  subagentSessions.delete(subagentId);
  session.settled = true;
  clearTimeout(session.timer);
  if (session.stallTimer) clearTimeout(session.stallTimer);
  safeAlarmClear(SUBAGENT_TIMEOUT_ALARM_PREFIX + subagentId);
  safeAlarmClear(SUBAGENT_STALL_ALARM_PREFIX + subagentId);
  if (typeof session.releaseFocus === "function") {
    try { session.releaseFocus(); } catch (_) { }
    session.releaseFocus = null;
  }
  const resolvedPayload = payload && typeof payload === "object" ? { ...payload } : { ok: false };
  const isOk = Boolean(resolvedPayload.ok);
  const isCancelled = Boolean(resolvedPayload.cancelled);
  const failurePolicy = (!isOk && !isCancelled) ? classifyWorkerFailure(resolvedPayload) : null;
  if (!isOk && !isCancelled && failurePolicy && failurePolicy.errorCode) {
    resolvedPayload.errorCode = failurePolicy.errorCode;
    resolvedPayload.error_code = failurePolicy.errorCode;
    resolvedPayload.fast_failed = Boolean(
      failurePolicy.fastFail || resolvedPayload.fastFailed || resolvedPayload.fast_failed
    );
  }
  const isDiscarded = Boolean(
    resolvedPayload.discarded || (failurePolicy && failurePolicy.errorCode === "tab_discarded")
  );
  if (session.pooledWorkerProvider) {
    if (!isOk && typeof session.childTabId === "number" && !isDiscarded) {
      try {
        Promise.resolve(
          chrome.tabs.sendMessage(
            session.childTabId,
            { type: "zs-subagent-abort", subagentId },
            () => { void (chrome.runtime && chrome.runtime.lastError); }
          )
        ).catch(() => { });
      } catch (_) { }
    }
    if (failurePolicy && failurePolicy.evictWorkerTab) {
      closeWorkerTab(session.pooledWorkerProvider);
    } else {
      const entry = workerTabs.get(session.pooledWorkerProvider);
      if (entry && entry.tabId === session.childTabId) {
        entry.busy = false;
        entry.lastUsedAt = Date.now();
        entry.temporary = Boolean(session.temporary);
        scheduleWorkerIdleClose(session.pooledWorkerProvider);
      }
    }
  } else if (session.autoClose && typeof session.childTabId === "number") {
    Promise.resolve(chrome.tabs.remove(session.childTabId)).catch(() => { });
  }
  persistWorkerTabIds();
  stopLifecycleWatchdogIfIdle();
  emitSubagentProgress(session.parentTabId, {
    subagentId,
    provider: resolvedPayload.provider || session.provider,
    childTabId: session.childTabId,
    via: "browser",
    status: isOk ? "done" : (isCancelled ? "cancelled" : "error"),
    stage: isOk ? "done" : (isCancelled ? "cancelled" : "failed"),
    error: !isOk && resolvedPayload.error ? String(resolvedPayload.error) : "",
    ...(resolvedPayload.error_code ? { error_code: resolvedPayload.error_code } : {}),
    elapsedMs: Date.now() - (session.startedAt || Date.now()),
  });
  session.resolve(resolvedPayload);
  broadcastStatus();
  syncInsomniaKeepAwake();
  return true;
}

function cancelSubagent(subagentId, reason = "Cancelled by user.") {
  if (!subagentId || !subagentSessions.has(subagentId)) {
    return { ok: false, cancelled: false, error: "Subagent session not found." };
  }
  const ok = settleSubagent(subagentId, { ok: false, cancelled: true, error: reason });
  return { ok, cancelled: ok, subagentId };
}

async function focusSubagentTab(subagentId) {
  const sess = subagentSessions.get(subagentId);
  if (!sess || typeof sess.childTabId !== "number") {
    return { ok: false, error: "Subagent tab not available." };
  }
  try {
    await chrome.tabs.update(sess.childTabId, { active: true });
    return { ok: true, tabId: sess.childTabId };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function cancelAllSubagents(reason = "Cancelled by user.") {
  const ids = [...subagentSessions.keys()];
  let cancelled = 0;
  for (const id of ids) {
    if (settleSubagent(id, { ok: false, cancelled: true, error: reason })) {
      cancelled++;
    }
  }
  return { ok: true, cancelled };
}

chrome.tabs.onRemoved.addListener((tabId) => { pendingHandoffs.delete(tabId); });
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [prov, entry] of workerTabs.entries()) {
    if (entry && entry.tabId === tabId) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      safeAlarmClear(WORKER_IDLE_ALARM_PREFIX + prov);
      workerTabs.delete(prov);
      persistWorkerTabIds();
    }
  }
  for (const [subagentId, session] of subagentSessions.entries()) {
    if (session.childTabId === tabId) {
      session.childTabId = null;
      settleSubagent(subagentId, {
        ok: false,
        error: "Subagent tab was closed before finishing.",
      });
    }
  }
  stopLifecycleWatchdogIfIdle();
});

if (chrome.windows && chrome.windows.onRemoved && typeof chrome.windows.onRemoved.addListener === "function") {
  chrome.windows.onRemoved.addListener((winId) => {
    if (winId === workerWindowId) {
      workerWindowId = null;
      pendingWorkerBlankTabId = null;
      for (const [prov, entry] of workerTabs.entries()) {
        if (entry && entry.windowId === winId) {
          if (entry.idleTimer) clearTimeout(entry.idleTimer);
          safeAlarmClear(WORKER_IDLE_ALARM_PREFIX + prov);
          workerTabs.delete(prov);
        }
      }
      persistWorkerTabIds();
      stopLifecycleWatchdogIfIdle();
    }
  });
}

function handleTabUpdated(tabId, changeInfo, tab) {
  const info = changeInfo || {};
  const isDiscarded = info.discarded === true || Boolean(tab && tab.discarded === true);
  if (isDiscarded) {
    for (const [prov, entry] of [...workerTabs.entries()]) {
      if (entry && entry.tabId === tabId) {
        closeWorkerTab(prov);
      }
    }
    for (const [saId, sess] of [...subagentSessions.entries()]) {
      if (sess && sess.childTabId === tabId) {
        settleSubagent(saId, {
          ok: false,
          errorCode: "tab_discarded",
          discarded: true,
          fastFailed: true,
          error: "Worker tab was discarded mid-turn.",
        });
      }
    }
    return;
  }

  const rawUrl = (typeof info.url === "string" && info.url)
    || (tab && typeof tab.url === "string" && tab.url)
    || "";
  if (!rawUrl) return;
  const urlInfo = inspectAimodeTabUrl(rawUrl);

  for (const [prov, entry] of workerTabs.entries()) {
    if (entry && entry.tabId === tabId && prov === "aimode") {
      entry.url = rawUrl;
      if (urlInfo.kind === "mtid_active") {
        entry.hasMtid = true;
        entry.lastMtid = urlInfo.mtid;
      } else if (urlInfo.kind === "ai_root" || urlInfo.kind === "search_no_mtid") {
        entry.hasMtid = false;
        entry.lastMtid = "";
      }
    }
  }

  for (const [saId, sess] of [...subagentSessions.entries()]) {
    if (!sess || sess.childTabId !== tabId) continue;
    if (urlInfo.kind === "captcha_sorry") {
      settleSubagent(saId, {
        ok: false,
        errorCode: "captcha_sorry",
        fastFailed: true,
        error: "Google /sorry CAPTCHA challenge detected.",
      });
      continue;
    }
    if (sess.provider === "aimode") {
      if (urlInfo.kind === "ai_root" || urlInfo.kind === "search_no_mtid") {
        if (sess.sawMtid !== true) {
          sess.sawReset = true;
          sess.preTurnMtid = "";
          sess.reusedPendingReset = false;
        } else if (
          sess.stage === "running_task"
          && (typeof info.url === "string" || info.status === "complete")
        ) {
          settleSubagent(saId, {
            ok: false,
            errorCode: "mtid_expired",
            fastFailed: true,
            error: "Google AI Mode mtid expired or reverted mid-turn.",
          });
        }
      } else if (urlInfo.kind === "mtid_active") {
        const canLatchMtid = !sess.preTurnMtid
          || sess.sawReset === true
          || urlInfo.mtid !== sess.preTurnMtid
          || sess.submitted === true;
        if (canLatchMtid) {
          sess.sawMtid = true;
          sess.lastMtid = urlInfo.mtid;
          sess.reusedPendingReset = false;
        }
      } else if (
        sess.sawMtid === true
        && sess.stage === "running_task"
        && urlInfo.kind === "other"
        && (typeof info.url === "string" || info.status === "complete")
      ) {
        settleSubagent(saId, {
          ok: false,
          errorCode: "mtid_expired",
          fastFailed: true,
          error: "Google AI Mode mtid expired or reverted mid-turn.",
        });
      }
    }
  }
}

if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.addListener === "function") {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    handleTabUpdated(tabId, changeInfo, tab);
  });
}

function stopLifecycleWatchdogIfIdle() {
  if (subagentSessions.size === 0 && workerTabs.size === 0) {
    if (lifecycleWatchdogTimer) {
      clearInterval(lifecycleWatchdogTimer);
      lifecycleWatchdogTimer = null;
    }
    safeAlarmClear(SUBAGENT_WATCHDOG_ALARM);
  }
}

function runLifecycleWatchdogSweep(now = Date.now()) {
  for (const [saId, sess] of [...subagentSessions.entries()]) {
    if (!sess) continue;
    if (sess.deadlineAt > 0 && now >= sess.deadlineAt) {
      settleSubagent(saId, {
        ok: false,
        timed_out: true,
        error: `Subagent timed out after ${Math.round((sess.timeoutMs || 0) / 1000)}s (last stage: ${sess.stage || "unknown"}).`,
      });
      continue;
    }
    if (sess.stallDeadlineAt > 0 && now >= sess.stallDeadlineAt) {
      settleSubagent(saId, {
        ok: false,
        stalled: true,
        error: `Subagent stalled (no heartbeat for ${Math.round((sess.stallTimeoutMs || 0) / 1000)}s; last stage: ${sess.stage || "unknown"}).`,
      });
      continue;
    }
    if (typeof sess.childTabId === "number" && sess.stage === "running_task") {
      getTabState(sess.childTabId).then((tab) => {
        if (!tab || !subagentSessions.has(saId)) return;
        if (tab.discarded === true) {
          handleTabUpdated(sess.childTabId, { discarded: true }, tab);
        } else if (typeof tab.url === "string" && tab.url) {
          handleTabUpdated(sess.childTabId, { url: tab.url, status: tab.status }, tab);
        }
      }).catch(() => { });
    }
  }
  for (const [prov, entry] of [...workerTabs.entries()]) {
    if (entry && !entry.busy && entry.idleDeadlineAt > 0 && now >= entry.idleDeadlineAt) {
      closeWorkerTab(prov);
    }
  }
  stopLifecycleWatchdogIfIdle();
}

function ensureLifecycleWatchdog() {
  if (subagentSessions.size === 0 && workerTabs.size === 0) {
    stopLifecycleWatchdogIfIdle();
    return;
  }
  if (!lifecycleWatchdogTimer) {
    lifecycleWatchdogTimer = setInterval(() => {
      runLifecycleWatchdogSweep();
    }, LIFECYCLE_WATCHDOG_INTERVAL_MS);
    if (lifecycleWatchdogTimer && typeof lifecycleWatchdogTimer.unref === "function") {
      lifecycleWatchdogTimer.unref();
    }
  }
  safeAlarmCreate(SUBAGENT_WATCHDOG_ALARM, { periodInMinutes: 1 });
}

function handleAlarm(alarm) {
  const name = alarm && typeof alarm.name === "string" ? alarm.name : "";
  if (!name) return;
  if (name.startsWith(SUBAGENT_TIMEOUT_ALARM_PREFIX)) {
    const saId = name.slice(SUBAGENT_TIMEOUT_ALARM_PREFIX.length);
    const sess = subagentSessions.get(saId);
    if (sess) {
      settleSubagent(saId, {
        ok: false,
        timed_out: true,
        error: `Subagent timed out after ${Math.round((sess.timeoutMs || 0) / 1000)}s (last stage: ${sess.stage || "unknown"}).`,
      });
    }
    return;
  }
  if (name.startsWith(SUBAGENT_STALL_ALARM_PREFIX)) {
    const saId = name.slice(SUBAGENT_STALL_ALARM_PREFIX.length);
    const sess = subagentSessions.get(saId);
    if (!sess || !sess.stallTimeoutMs || sess.stallTimeoutMs <= 0) return;
    const sched = typeof (alarm && alarm.scheduledTime) === "number" ? alarm.scheduledTime : 0;
    const now = Date.now();
    const isStaleAlarm = sched > 0
      ? sess.stallDeadlineAt > sched
      : (sess.stallDeadlineAt > 0 && now < sess.stallDeadlineAt);
    if (isStaleAlarm) {
      safeAlarmCreate(name, { when: sess.stallDeadlineAt });
      return;
    }
    settleSubagent(saId, {
      ok: false,
      stalled: true,
      error: `Subagent stalled (no heartbeat for ${Math.round(sess.stallTimeoutMs / 1000)}s; last stage: ${sess.stage || "unknown"}).`,
    });
    return;
  }
  if (name.startsWith(WORKER_IDLE_ALARM_PREFIX)) {
    const prov = name.slice(WORKER_IDLE_ALARM_PREFIX.length);
    const cur = workerTabs.get(prov);
    if (cur && !cur.busy) {
      const sched = typeof (alarm && alarm.scheduledTime) === "number" ? alarm.scheduledTime : 0;
      const now = Date.now();
      const idleDeadlineAt = cur.idleDeadlineAt || 0;
      const isStaleAlarm = sched > 0
        ? idleDeadlineAt > sched
        : (idleDeadlineAt > 0 && now < idleDeadlineAt);
      if (isStaleAlarm) {
        safeAlarmCreate(name, { when: idleDeadlineAt });
        return;
      }
      closeWorkerTab(prov);
    }
    if (workerTabs.size === 0 && subagentSessions.size === 0) {
      sweepOrphanWorkerTabs();
      stopLifecycleWatchdogIfIdle();
    }
    return;
  }
  if (name === SUBAGENT_WATCHDOG_ALARM) {
    runLifecycleWatchdogSweep();
  }
}

if (hasChromeAlarms() && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === "function") {
  chrome.alarms.onAlarm.addListener((alarm) => {
    handleAlarm(alarm);
  });
}

function waitTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.removeListener === "function") {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      }
      resolve(res);
    };
    const onUpdated = (updatedId, info, tab) => {
      if (updatedId !== tabId) return;
      if ((info && info.discarded === true) || (tab && tab.discarded === true)) {
        finish({ ok: false, errorCode: "tab_discarded", discarded: true, error: "Worker tab was discarded while loading." });
        return;
      }
      const u = (info && info.url) || (tab && tab.url) || "";
      if (u && inspectAimodeTabUrl(u).kind === "captcha_sorry") {
        finish({ ok: false, errorCode: "captcha_sorry", fastFailed: true, error: "Google /sorry CAPTCHA challenge detected while loading." });
        return;
      }
      if (info && info.status === "complete") finish({ ok: true });
    };
    const timer = setTimeout(() => finish({ ok: false, error: "Subagent tab failed to finish loading." }), timeoutMs);
    if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.addListener === "function") {
      chrome.tabs.onUpdated.addListener(onUpdated);
    }
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime && chrome.runtime.lastError) {
        finish({ ok: false, error: "Subagent tab closed while loading." });
      } else if (tab && tab.discarded === true) {
        finish({ ok: false, errorCode: "tab_discarded", discarded: true, error: "Worker tab was discarded while loading." });
      } else if (tab && typeof tab.url === "string" && tab.url && inspectAimodeTabUrl(tab.url).kind === "captcha_sorry") {
        finish({ ok: false, errorCode: "captcha_sorry", fastFailed: true, error: "Google /sorry CAPTCHA challenge detected while loading." });
      } else if (tab && tab.status === "complete") {
        finish({ ok: true });
      }
    });
  });
}

async function deliverSubagentBoot(tabId, bootMsg, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ack = await new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, bootMsg, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp || null);
      });
    });
    if (ack && ack.ok) return { ok: true };
    if (ack && ack.error) {
      return {
        ok: false,
        error: ack.error,
        ...(ack.errorCode || ack.error_code ? { errorCode: ack.errorCode || ack.error_code } : {}),
      };
    }
    const tab = await getTabState(tabId);
    if (tab && tab.discarded === true) {
      return {
        ok: false,
        errorCode: "tab_discarded",
        discarded: true,
        fastFailed: true,
        error: "Worker tab was discarded before content script handshake.",
      };
    }
    if (tab && typeof tab.url === "string" && tab.url && inspectAimodeTabUrl(tab.url).kind === "captcha_sorry") {
      return {
        ok: false,
        errorCode: "captcha_sorry",
        fastFailed: true,
        error: "Google /sorry CAPTCHA challenge detected before handshake.",
      };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, error: "Subagent content script did not respond in time." };
}

function resolveSubagentProvider(rawInput, fallback = "gemini", temporary = false) {
  const raw = typeof rawInput === "string" ? rawInput.trim().toLowerCase() : "";
  const normalized = SUBAGENT_PROVIDER_ALIASES[raw] || raw || fallback;
  const baseUrl = SUBAGENT_PROVIDER_URLS[normalized];
  if (!baseUrl) {
    const supported = Object.keys(SUBAGENT_PROVIDER_URLS).join(", ");
    return { ok: false, rawProvider: raw, error: `Unknown subagent provider "${raw}". Supported providers: ${supported}.` };
  }
  const url = (temporary && SUBAGENT_TEMP_URLS[normalized]) || baseUrl;
  return { ok: true, provider: normalized, url };
}

function enqueueSubagentFocus(parentTabId, fn) {
  subagentFocusPending++;
  const run = subagentFocusChain.then(async () => {
    try {
      return await fn();
    } finally {
      subagentFocusPending = Math.max(0, subagentFocusPending - 1);
      if (subagentFocusPending === 0 && typeof parentTabId === "number") {
        try { await chrome.tabs.update(parentTabId, { active: true }); } catch (_) { }
      }
    }
  });
  subagentFocusChain = run.catch(() => { });
  return run;
}

function isGatewayApiProvider(rawInput, modelInput) {
  const raw = typeof rawInput === "string" ? rawInput.trim() : "";
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "gateway") {
    return aiProvidersCache.some((p) => p && p.enabled);
  }
  const pid = raw.includes("/") ? raw.split("/", 1)[0] : raw;
  if (pid && aiProvidersCache.some((p) => p && p.enabled && p.id === pid)) {
    return true;
  }
  if (typeof modelInput === "string" && modelInput.includes("/")) {
    const mpid = modelInput.split("/", 1)[0];
    if (aiProvidersCache.some((p) => p && p.enabled && p.id === mpid)) return true;
  }
  return false;
}

function resetSubagentStallTimer(subagentId) {
  const sess = subagentSessions.get(subagentId);
  if (!sess || !sess.stallTimeoutMs || sess.stallTimeoutMs <= 0) return;
  if (sess.stallTimer) clearTimeout(sess.stallTimer);
  sess.stallDeadlineAt = Date.now() + sess.stallTimeoutMs;
  sess.stallTimer = setTimeout(() => {
    const current = subagentSessions.get(subagentId);
    const stage = current ? current.stage : "unknown";
    settleSubagent(subagentId, {
      ok: false,
      stalled: true,
      error: `Subagent stalled (no heartbeat for ${Math.round(sess.stallTimeoutMs / 1000)}s; last stage: ${stage}).`,
    });
  }, sess.stallTimeoutMs);
  safeAlarmCreate(SUBAGENT_STALL_ALARM_PREFIX + subagentId, { when: sess.stallDeadlineAt });
}

async function runSingleBrowserSubagent(msg, sender, resolvedProvider, url, timeoutMs, stallTimeoutMs) {
  const task = typeof msg.task === "string" ? msg.task.trim() : "";
  const reuseWorker = msg.reuse_worker === true;
  const temporary = msg.temporary !== undefined || msg.auto_delete !== undefined
    ? Boolean(msg.temporary || msg.auto_delete)
    : Boolean(reuseWorker && browserPrefs.temporaryPool);
  const autoClose = reuseWorker ? false : (msg.auto_close !== false);
  const { modelPreset, thinkingLevel } = getEffectiveModelPreset(resolvedProvider, msg.model_preset, msg.thinking_level);
  const parentTabId = sender && sender.tab ? sender.tab.id : null;
  const subagentId = `sa_${Date.now()}_${nextSubagentSeq++}`;

  const executeAttempt = () => new Promise(async (resolve) => {
    let stage = "creating_tab";
    const startedAt = Date.now();
    const deadlineAt = startedAt + timeoutMs;
    const stallDeadlineAt = stallTimeoutMs > 0 ? startedAt + stallTimeoutMs : 0;
    const timer = setTimeout(() => {
      settleSubagent(subagentId, {
        ok: false,
        timed_out: true,
        error: `Subagent timed out after ${Math.round(timeoutMs / 1000)}s (last stage: ${stage}).`,
      });
    }, timeoutMs);

    subagentSessions.set(subagentId, {
      parentTabId,
      childTabId: null,
      provider: resolvedProvider,
      autoClose,
      bridgeReqId: msg.bridge_req_id || "",
      temporary,
      pooledWorkerProvider: reuseWorker ? resolvedProvider : "",
      stage,
      startedAt,
      lastHeartbeatAt: startedAt,
      timeoutMs,
      deadlineAt,
      stallTimeoutMs: stallTimeoutMs > 0 ? stallTimeoutMs : 0,
      stallDeadlineAt,
      stallTimer: null,
      sawMtid: false,
      lastMtid: "",
      preTurnMtid: "",
      sawReset: false,
      reusedPendingReset: false,
      submitted: false,
      resolve,
      timer,
    });
    safeAlarmCreate(SUBAGENT_TIMEOUT_ALARM_PREFIX + subagentId, { when: deadlineAt });
    ensureLifecycleWatchdog();
    emitSubagentProgress(parentTabId, {
      subagentId,
      provider: resolvedProvider,
      childTabId: null,
      via: "browser",
      status: "running",
      stage,
      elapsedMs: 0,
    });
    broadcastStatus();
    syncInsomniaKeepAwake(true);
    if (stallTimeoutMs > 0) resetSubagentStallTimer(subagentId);

    const runHydration = async () => {
      if (!subagentSessions.has(subagentId)) return { ok: false, error: "Subagent cancelled before tab creation." };
      let childTabId = null;
      let usedWorkerWindow = false;
      let reusedExistingTab = false;
      let needsTabLoad = true;

      if (reuseWorker) {
        const existingEntry = workerTabs.get(resolvedProvider);
        if (existingEntry && typeof existingEntry.tabId === "number") {
          const liveTab = await getTabState(existingEntry.tabId);
          if (liveTab && liveTab.discarded === true) {
            closeWorkerTab(resolvedProvider);
          } else if (
            liveTab
            && resolvedProvider === "aimode"
            && typeof liveTab.url === "string"
            && liveTab.url
          ) {
            const urlInfo = inspectAimodeTabUrl(liveTab.url);
            if (urlInfo.kind === "captcha_sorry") {
              closeWorkerTab("aimode");
              return {
                ok: false,
                errorCode: "captcha_sorry",
                fastFailed: true,
                error: "Google AI Mode worker tab hit /sorry CAPTCHA.",
              };
            }
            if (urlInfo.kind === "other") {
              closeWorkerTab("aimode");
            } else {
              childTabId = existingEntry.tabId;
            }
          } else if (liveTab) {
            childTabId = existingEntry.tabId;
          } else {
            workerTabs.delete(resolvedProvider);
            persistWorkerTabIds();
          }

          if (typeof childTabId === "number") {
            usedWorkerWindow = typeof existingEntry.windowId === "number";
            if (existingEntry.idleTimer) clearTimeout(existingEntry.idleTimer);
            existingEntry.idleDeadlineAt = 0;
            safeAlarmClear(WORKER_IDLE_ALARM_PREFIX + resolvedProvider);
            existingEntry.busy = true;
            existingEntry.lastUsedAt = Date.now();
            existingEntry.hasMtid = false;
            existingEntry.lastMtid = "";
            protectWorkerTabFromDiscard(childTabId);
            const sess = subagentSessions.get(subagentId);
            if (sess) {
              sess.childTabId = childTabId;
              sess.lastHeartbeatAt = Date.now();
              if (resolvedProvider === "aimode" && liveTab && typeof liveTab.url === "string" && liveTab.url) {
                const reuseUrlInfo = inspectAimodeTabUrl(liveTab.url);
                if (reuseUrlInfo.kind === "mtid_active") {
                  sess.preTurnMtid = reuseUrlInfo.mtid;
                  sess.reusedPendingReset = true;
                } else if (reuseUrlInfo.kind === "ai_root" || reuseUrlInfo.kind === "search_no_mtid") {
                  sess.sawReset = true;
                  sess.preTurnMtid = "";
                  sess.reusedPendingReset = false;
                }
              }
            }
            persistWorkerTabIds();
            const canResetInPlace = existingEntry.temporary === temporary || !SUBAGENT_TEMP_URLS[resolvedProvider];
            if (canResetInPlace) {
              const resetAck = await new Promise((r) => {
                try {
                  chrome.tabs.sendMessage(
                    childTabId,
                    { type: "zs-worker-reset", provider: resolvedProvider, temporary, timeoutMs: 12000 },
                    (resp) => r(chrome.runtime && chrome.runtime.lastError ? null : resp)
                  );
                } catch (_) {
                  r(null);
                }
              });
              if (resetAck && resetAck.ok) {
                reusedExistingTab = true;
                needsTabLoad = false;
              }
            }
            if (!reusedExistingTab) {
              try {
                await chrome.tabs.update(childTabId, { url, active: true });
                reusedExistingTab = true;
                needsTabLoad = true;
                existingEntry.url = url;
                existingEntry.temporary = temporary;
                if (sess) {
                  sess.preTurnMtid = "";
                  sess.reusedPendingReset = false;
                }
              } catch (_) {
                closeWorkerTab(resolvedProvider);
                childTabId = null;
              }
            }
          }
        }
      }

      if (typeof childTabId !== "number") {
        let createdTab = null;
        let winId = null;
        if (reuseWorker) {
          winId = await ensureWorkerWindowId();
          usedWorkerWindow = typeof winId === "number";
        }
        try {
          if (typeof winId === "number") {
            if (typeof pendingWorkerBlankTabId === "number") {
              const blankId = pendingWorkerBlankTabId;
              pendingWorkerBlankTabId = null;
              try {
                createdTab = await chrome.tabs.update(blankId, { url, active: true });
              } catch (_) {
                createdTab = null;
              }
            }
            if (!createdTab || typeof createdTab.id !== "number") {
              createdTab = await chrome.tabs.create({ windowId: winId, url, active: true });
            }
          } else {
            // Open active briefly so Chromium/Edge hydrates the SPA without background throttling,
            // then serialize focus across concurrent spawns before restoring parentTabId.
            createdTab = await chrome.tabs.create({ url, active: true });
          }
        } catch (e) {
          return { ok: false, error: `Failed to open subagent tab: ${String((e && e.message) || e)}` };
        }
        childTabId = createdTab && createdTab.id;
        if (typeof childTabId !== "number") {
          return { ok: false, error: "Browser did not return a valid tab ID for subagent." };
        }
        if (reuseWorker) {
          protectWorkerTabFromDiscard(childTabId);
          workerTabs.set(resolvedProvider, {
            tabId: childTabId,
            windowId: winId,
            url,
            busy: true,
            temporary,
            lastUsedAt: Date.now(),
            idleTimer: null,
            idleDeadlineAt: 0,
            hasMtid: false,
            lastMtid: "",
          });
          persistWorkerTabIds();
          ensureLifecycleWatchdog();
        }
      }

      const sess = subagentSessions.get(subagentId);
      if (sess) {
        sess.childTabId = childTabId;
        sess.lastHeartbeatAt = Date.now();
        persistWorkerTabIds();
      }

      if (needsTabLoad) {
        stage = "loading_tab";
        if (sess) sess.stage = stage;
        emitSubagentProgress(parentTabId, {
          subagentId,
          provider: resolvedProvider,
          childTabId,
          via: "browser",
          status: "running",
          stage,
          elapsedMs: sess ? Date.now() - sess.startedAt : 0,
        });
        broadcastStatus();
        const loadRes = await waitTabComplete(childTabId, Math.min(30000, timeoutMs));
        if (!subagentSessions.has(subagentId)) return { ok: false, error: "Subagent closed during load." };
        if (!loadRes || !loadRes.ok) {
          if (reuseWorker && loadRes && (loadRes.errorCode === "tab_discarded" || loadRes.errorCode === "captcha_sorry")) {
            closeWorkerTab(resolvedProvider);
          }
          return {
            ok: false,
            errorCode: (loadRes && loadRes.errorCode) || "",
            discarded: Boolean(loadRes && loadRes.discarded),
            fastFailed: Boolean(loadRes && loadRes.fastFailed),
            error: (loadRes && loadRes.error) || "Subagent tab failed to finish loading.",
          };
        }
      }

      stage = "handshaking_content_script";
      if (sess) sess.stage = stage;
      emitSubagentProgress(parentTabId, {
        subagentId,
        provider: resolvedProvider,
        childTabId,
        via: "browser",
        status: "running",
        stage,
        elapsedMs: sess ? Date.now() - sess.startedAt : 0,
      });
      broadcastStatus();
      const boot = await deliverSubagentBoot(childTabId, {
        type: "zs-subagent-start",
        subagentId,
        task,
        targetServer: msg.target_server || "antigravity",
        allowTools: msg.allow_tools !== false,
        temporary,
        modelPreset,
        thinkingLevel,
        strictModel: false,
      }, Math.min(20000, timeoutMs));
      if (!boot || !boot.ok) return boot;

      stage = "running_task";
      if (sess) {
        sess.stage = stage;
        sess.lastHeartbeatAt = Date.now();
        if (resolvedProvider === "aimode") {
          const curTab = await getTabState(childTabId);
          if (curTab && curTab.discarded === true) {
            return {
              ok: false,
              errorCode: "tab_discarded",
              discarded: true,
              fastFailed: true,
              error: "Worker tab was discarded before task execution.",
            };
          }
          if (curTab && typeof curTab.url === "string" && curTab.url) {
            const urlInfo = inspectAimodeTabUrl(curTab.url);
            if (urlInfo.kind === "captcha_sorry") {
              return {
                ok: false,
                errorCode: "captcha_sorry",
                fastFailed: true,
                error: "Google /sorry CAPTCHA challenge detected.",
              };
            }
            if (urlInfo.kind === "mtid_active") {
              if (
                reusedExistingTab
                && !sess.sawReset
                && (!sess.preTurnMtid || urlInfo.mtid === sess.preTurnMtid)
              ) {
                sess.preTurnMtid = urlInfo.mtid;
                sess.reusedPendingReset = true;
              } else {
                sess.sawMtid = true;
                sess.lastMtid = urlInfo.mtid;
                sess.reusedPendingReset = false;
              }
            } else if (urlInfo.kind === "ai_root" || urlInfo.kind === "search_no_mtid") {
              if (!sess.sawMtid) {
                sess.sawReset = true;
                sess.preTurnMtid = "";
                sess.reusedPendingReset = false;
              }
            }
          }
        }
      }
      emitSubagentProgress(parentTabId, {
        subagentId,
        provider: resolvedProvider,
        childTabId,
        via: "browser",
        status: "running",
        stage,
        elapsedMs: sess ? Date.now() - sess.startedAt : 0,
      });
      broadcastStatus();
      if (stallTimeoutMs > 0) resetSubagentStallTimer(subagentId);

      // Keep the child tab active until prompt submission (or full completion for
      // SPA providers that throttle streaming/DOM updates in background).
      // Dedicated background worker windows stay unfocused so they never steal foreground focus.
      if (!usedWorkerWindow) {
        const holdUntilDone = ["chatgpt", "gemini", "aimode", "qwen", "deepseek"].includes(resolvedProvider);
        await new Promise((done) => {
          let finished = false;
          const release = () => {
            if (finished) return;
            finished = true;
            if (focusGuard) clearTimeout(focusGuard);
            done();
          };
          const focusGuard = holdUntilDone ? null : setTimeout(release, 35000);
          const activeSess = subagentSessions.get(subagentId);
          if (!activeSess) {
            release();
            return;
          }
          activeSess.releaseFocus = release;
        });
      }
      return boot;
    };

    const hydrated = await (reuseWorker
      ? runHydration()
      : enqueueSubagentFocus(parentTabId, runHydration));

    if (!subagentSessions.has(subagentId)) return;
    if (!hydrated || !hydrated.ok) {
      settleSubagent(subagentId, {
        ok: false,
        error: (hydrated && hydrated.error) || "Failed to initialize subagent.",
        ...(hydrated && (hydrated.errorCode || hydrated.error_code)
          ? { errorCode: hydrated.errorCode || hydrated.error_code }
          : {}),
        ...(hydrated && hydrated.discarded ? { discarded: true } : {}),
        ...(hydrated && (hydrated.fastFailed || hydrated.fast_failed) ? { fastFailed: true } : {}),
      });
      return;
    }
    stage = "running_task";
    const sess = subagentSessions.get(subagentId);
    if (sess) sess.stage = stage;
    log(`subagent ${subagentId} started on ${resolvedProvider} (tab ${sess ? sess.childTabId : "?"})`);
  });

  if (reuseWorker) {
    return enqueueProviderWorker(resolvedProvider, executeAttempt);
  }
  return executeAttempt();
}

async function spawnSubagentTab(msg, sender) {
  const startedAt = Date.now();
  const task = typeof msg.task === "string" ? msg.task.trim() : "";
  if (!task) return { ok: false, error: "Subagent 'task' parameter is required." };
  const reuseWorker = msg.reuse_worker === true;
  const temporary = msg.temporary !== undefined || msg.auto_delete !== undefined
    ? Boolean(msg.temporary || msg.auto_delete)
    : Boolean(reuseWorker && browserPrefs.temporaryPool);
  const rawTimeout = msg.timeout_ms !== undefined ? msg.timeout_ms : msg.timeout;
  const parsedTimeout = Number(rawTimeout);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.max(100, Math.min(parsedTimeout, 600000))
    : 240000;
  const rawStall = Number(msg.stall_timeout_ms);
  const stallTimeoutMs = Number.isFinite(rawStall) && rawStall > 0
    ? Math.max(50, Math.min(rawStall, timeoutMs))
    : 0;
  const allowFallback = msg.fallback !== false;
  const attemptErrors = [];
  let attempts = 0;

  const parentTabId = sender && sender.tab ? sender.tab.id : null;
  // Hybrid Gateway path: run headless via bridge OpenAI-compatible API when provider/model matches.
  if (!msg.force_browser && connected && isGatewayApiProvider(msg.provider, msg.model)) {
    attempts++;
    const gwSubagentId = `gw_${Date.now()}_${nextSubagentSeq++}`;
    emitSubagentProgress(parentTabId, {
      subagentId: gwSubagentId,
      provider: msg.provider,
      model: msg.model || "",
      via: "gateway",
      status: "running",
      stage: "gateway_request",
      elapsedMs: 0,
    });
    const gwRes = await send(
      {
        type: "gateway_subagent",
        task,
        provider: msg.provider,
        model: msg.model,
        target_server: defaultSubagentTarget(msg.target_server),
        allow_tools: msg.allow_tools !== false,
        timeout: timeoutMs,
      },
      timeoutMs + 10000
    );
    if (gwRes && gwRes.ok) {
      emitSubagentProgress(parentTabId, {
        subagentId: gwSubagentId,
        provider: gwRes.provider || msg.provider,
        model: gwRes.model || msg.model || "",
        via: "gateway",
        status: "done",
        stage: "done",
        elapsedMs: Date.now() - startedAt,
      });
      return {
        ok: true,
        provider: gwRes.provider || msg.provider,
        model: gwRes.model || msg.model || "",
        result: gwRes.result || "",
        via: "gateway",
        attempts,
        elapsed_ms: Date.now() - startedAt,
      };
    }
    const gwErr = (gwRes && gwRes.error) || "Gateway subagent failed.";
    attemptErrors.push({ provider: (gwRes && gwRes.provider) || msg.provider, via: "gateway", error: gwErr });
    if (!allowFallback || !(gwRes && gwRes.fallback_browser)) {
      emitSubagentProgress(parentTabId, {
        subagentId: gwSubagentId,
        provider: (gwRes && gwRes.provider) || msg.provider,
        model: msg.model || "",
        via: "gateway",
        status: "error",
        stage: "failed",
        error: gwErr,
        elapsedMs: Date.now() - startedAt,
      });
      return {
        ok: false,
        error: gwErr,
        provider: (gwRes && gwRes.provider) || msg.provider,
        attempts,
        attempt_errors: attemptErrors,
        elapsed_ms: Date.now() - startedAt,
      };
    }
    emitSubagentProgress(parentTabId, {
      subagentId: gwSubagentId,
      provider: (gwRes && gwRes.provider) || msg.provider,
      model: msg.model || "",
      via: "gateway",
      status: "failover",
      stage: "failover",
      detail: `-> browser:${gwRes.fallback_browser}`,
      elapsedMs: Date.now() - startedAt,
    });
    log(`gateway subagent failed (${gwErr}); falling back to browser:${gwRes.fallback_browser}`);
    msg = { ...msg, provider: gwRes.fallback_browser };
  }

  const primaryProv = resolveSubagentProvider(msg.provider, "gemini", temporary);
  if (!primaryProv.ok) return { ok: false, error: primaryProv.error };

  const browserCandidates = [primaryProv];
  const seenProviders = new Set([primaryProv.provider]);
  if (allowFallback && Array.isArray(msg.fallback_providers)) {
    for (const fbRaw of msg.fallback_providers) {
      if (typeof fbRaw !== "string" || !fbRaw.trim()) continue;
      const resolvedFb = resolveSubagentProvider(fbRaw, "gemini", temporary);
      if (resolvedFb.ok && !seenProviders.has(resolvedFb.provider)) {
        seenProviders.add(resolvedFb.provider);
        browserCandidates.push(resolvedFb);
      }
    }
  }

  const orderedCandidates = allowFallback && browserCandidates.length > 1
    ? orderBrowserCandidates(browserCandidates)
    : browserCandidates;
  const cooldownOverrideMs = Number(msg.cooldown_ms);

  let lastRes = null;
  for (let idx = 0; idx < orderedCandidates.length; idx++) {
    const cand = orderedCandidates[idx];
    attempts++;
    const res = await runSingleBrowserSubagent(msg, sender, cand.provider, cand.url, timeoutMs, stallTimeoutMs);
    if (res && res.ok) {
      clearBrowserProviderCooldown(cand.provider);
      return {
        ...res,
        provider: res.provider || cand.provider,
        via: "browser",
        attempts,
        elapsed_ms: Date.now() - startedAt,
        ...(attemptErrors.length > 0 ? { attempt_errors: attemptErrors } : {}),
      };
    }
    lastRes = res;
    const errMsg = (res && res.error) || `Subagent failed on ${cand.provider}.`;
    const failurePolicy = classifyWorkerFailure(res);
    attemptErrors.push({
      provider: cand.provider,
      via: "browser",
      error: errMsg,
      ...(failurePolicy.errorCode ? { error_code: failurePolicy.errorCode } : {}),
    });
    if (res && res.cancelled) {
      return {
        ...res,
        provider: cand.provider,
        attempts,
        attempt_errors: attemptErrors,
        elapsed_ms: Date.now() - startedAt,
      };
    }
    const hasCooldownOverride = Number.isFinite(cooldownOverrideMs) && cooldownOverrideMs > 0;
    const shouldCooldown = hasCooldownOverride || failurePolicy.cooldownMs === null || failurePolicy.cooldownMs > 0;
    if (shouldCooldown) {
      markBrowserProviderFailure(cand.provider, errMsg, {
        stalled: Boolean(res && res.stalled),
        timedOut: Boolean(res && res.timed_out),
        cooldownMs: hasCooldownOverride
          ? cooldownOverrideMs
          : (failurePolicy.cooldownMs && failurePolicy.cooldownMs > 0 ? failurePolicy.cooldownMs : undefined),
      });
    }
    if (idx + 1 < orderedCandidates.length) {
      emitSubagentProgress(parentTabId, {
        subagentId: `failover_${cand.provider}_${idx}`,
        provider: cand.provider,
        via: "browser",
        status: "failover",
        stage: "failover",
        detail: `-> ${orderedCandidates[idx + 1].provider}`,
        elapsedMs: Date.now() - startedAt,
      });
      log(`subagent on ${cand.provider} failed (${errMsg}); failing over to ${orderedCandidates[idx + 1].provider}`);
    }
  }

  const lastErr = attemptErrors.length > 0 ? attemptErrors[attemptErrors.length - 1].error : "Subagent failed.";
  const finalPolicy = classifyWorkerFailure(lastRes);
  return {
    ok: false,
    error: lastErr,
    ...(finalPolicy.errorCode ? { error_code: finalPolicy.errorCode } : {}),
    ...(finalPolicy.fastFail || (lastRes && (lastRes.fast_failed || lastRes.fastFailed)) ? { fast_failed: true } : {}),
    ...(lastRes && lastRes.stalled ? { stalled: true } : {}),
    ...(lastRes && lastRes.timed_out ? { timed_out: true } : {}),
    provider: browserCandidates[browserCandidates.length - 1].provider,
    attempts,
    attempt_errors: attemptErrors,
    elapsed_ms: Date.now() - startedAt,
  };
}

async function spawnSubagentBatch(msg, sender) {
  const rawTasks = Array.isArray(msg.tasks) ? msg.tasks : null;
  if (!rawTasks || rawTasks.length === 0) {
    return { ok: false, error: "Batch 'tasks' parameter must be a non-empty array." };
  }
  if (rawTasks.length > MAX_PARALLEL_SUBAGENTS) {
    return { ok: false, error: `Too many parallel subagents (${rawTasks.length}); maximum is ${MAX_PARALLEL_SUBAGENTS}.` };
  }
  const defaultProvider = typeof msg.provider === "string" && msg.provider.trim() ? msg.provider.trim() : "gemini";
  const defaultAutoClose = msg.auto_close !== false;
  const defaultTemporary = Boolean(msg.temporary || msg.auto_delete);
  const defaultTimeout = typeof msg.timeout_ms === "number" ? msg.timeout_ms : (typeof msg.timeout === "number" ? msg.timeout : 240000);
  const defaultStallTimeout = typeof msg.stall_timeout_ms === "number" ? msg.stall_timeout_ms : 0;
  const defaultFallbacks = Array.isArray(msg.fallback_providers) ? msg.fallback_providers : undefined;

  const normalized = [];
  for (let i = 0; i < rawTasks.length; i++) {
    const item = rawTasks[i];
    const isObj = item && typeof item === "object";
    const task = isObj ? String(item.task || "").trim() : String(item || "").trim();
    if (!task) {
      return { ok: false, error: `Batch task at index ${i} must be a non-empty string.` };
    }
    const rawProv = isObj && item.provider ? item.provider : defaultProvider;
    const itemModel = (isObj && item.model) || msg.model;
    const useApi = connected && isGatewayApiProvider(rawProv, itemModel);
    let resolvedProvName = rawProv;
    if (!useApi) {
      const prov = resolveSubagentProvider(rawProv, "gemini");
      if (!prov.ok) {
        return { ok: false, error: `Batch task at index ${i}: ${prov.error}` };
      }
      resolvedProvName = prov.provider;
    }
    const itemTemp = isObj && (typeof item.temporary === "boolean" || typeof item.auto_delete === "boolean")
      ? Boolean(item.temporary || item.auto_delete)
      : defaultTemporary;
    const itemTimeout = isObj && typeof item.timeout_ms === "number"
      ? item.timeout_ms
      : (isObj && typeof item.timeout === "number" ? item.timeout : defaultTimeout);
    normalized.push({
      task,
      provider: resolvedProvName,
      model: itemModel,
      fallback: isObj && typeof item.fallback === "boolean" ? item.fallback : (msg.fallback !== false),
      fallback_providers: isObj && Array.isArray(item.fallback_providers) ? item.fallback_providers : defaultFallbacks,
      auto_close: isObj && typeof item.auto_close === "boolean" ? item.auto_close : defaultAutoClose,
      temporary: itemTemp,
      timeout_ms: itemTimeout,
      stall_timeout_ms: isObj && typeof item.stall_timeout_ms === "number" ? item.stall_timeout_ms : defaultStallTimeout,
      target_server: defaultSubagentTarget((isObj && item.target_server) || msg.target_server),
      allow_tools: isObj && typeof item.allow_tools === "boolean" ? item.allow_tools : (msg.allow_tools !== false),
    });
  }

  const allGateway = connected && normalized.every((entry) => isGatewayApiProvider(entry.provider, entry.model));
  if (allGateway && !msg.force_browser) {
    const gwBatch = await send(
      {
        type: "gateway_subagents",
        tasks: normalized.map((entry) => ({
          task: entry.task,
          provider: entry.provider,
          model: entry.model,
          target_server: entry.target_server,
          allow_tools: entry.allow_tools,
          timeout: Math.round(entry.timeout_ms / 1000),
        })),
        provider: defaultProvider,
        model: msg.model,
        target_server: defaultSubagentTarget(msg.target_server),
        allow_tools: msg.allow_tools !== false,
        timeout: defaultTimeout,
      },
      defaultTimeout + 15000
    );
    if (gwBatch && Array.isArray(gwBatch.results) && gwBatch.results.length === normalized.length) {
      return {
        ok: Boolean(gwBatch.ok),
        succeeded: gwBatch.succeeded,
        failed: gwBatch.failed,
        results: gwBatch.results.map((r, idx) => ({
          index: typeof r.index === "number" ? r.index : idx,
          provider: r.provider || normalized[idx].provider,
          ...r,
        })),
        via: "gateway",
      };
    }
  }

  const results = await Promise.all(
    normalized.map((entry, index) =>
      spawnSubagentTab(entry, sender).then((r) => ({ index, provider: entry.provider, ...r }))
    )
  );
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  return {
    ok: failed === 0,
    succeeded,
    failed,
    results,
  };
}

// ── Context Relay: move a stuck session to another AI chat ─────────────────
// The content script that gave up sends its packed transcript here. The
// failing provider gets a cooldown, the next provider in the user's order opens
// in a new tab next to it, and that tab claims the packet once its content
// script is up (zs-handoff-claim) and starts a session with it as the task.
const HANDOFF_PREFS_KEY = "zsHandoffPrefs";
const HANDOFF_TTL_MS = 5 * 60 * 1000;
const pendingHandoffs = new Map(); // tabId -> packet entry
const handoffTaskUpdates = new Map(); // tabId -> bridge task_id for pending entries
const handoffLog = []; // last few handoffs for the popup

function defaultSubagentTarget(requested) {
  const explicit = typeof requested === "string" ? requested.trim() : "";
  if (explicit && explicit !== "auto" && explicit !== "none") return explicit;
  const list = Array.isArray(serversCache) ? serversCache : [];
  const readyIdes = list.filter((s) => s && (s.id === "antigravity" || s.id === "vscode") && s.alive && s.ready !== false);
  if (readyIdes.length) {
    readyIdes.sort((a, b) => (a.focused === b.focused ? (a.id === "antigravity" ? -1 : 1) : (a.focused ? -1 : 1)));
    return readyIdes[0].id;
  }
  if (list.some((s) => s && s.id === "files" && s.alive && s.ready !== false)) return "files";
  const firstAlive = list.find((s) => s && s.alive && s.id);
  return (firstAlive && firstAlive.id) || "vscode";
}

function handoffApi() {
  return typeof ZSHandoff !== "undefined" ? ZSHandoff : null;
}

function loadHandoffPrefs() {
  const api = handoffApi();
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(HANDOFF_PREFS_KEY, (r) => {
        resolve(api ? api.normalizePrefs(r && r[HANDOFF_PREFS_KEY]) : null);
      });
    } catch (_) {
      resolve(api ? api.normalizePrefs(null) : null);
    }
  });
}

function prunePendingHandoffs(now = Date.now()) {
  for (const [tabId, entry] of pendingHandoffs) {
    if (now - entry.at > HANDOFF_TTL_MS) pendingHandoffs.delete(tabId);
  }
}

async function startLocalHandoff(msg, sender) {
  const api = handoffApi();
  if (!api) return { ok: false, error: "Handoff module is not loaded." };
  const packet = typeof msg.packet === "string" ? msg.packet : "";
  if (!packet.trim()) return { ok: false, error: "Empty handoff packet." };
  const fromRaw = String(msg.fromProvider || "").toLowerCase();
  const from = SUBAGENT_PROVIDER_ALIASES[fromRaw] || fromRaw;
  const prefs = (await loadHandoffPrefs()) || api.normalizePrefs(null);
  const manual = msg.reason === "manual";
  if (!manual && !prefs.enabled) return { ok: false, error: "Auto-handoff is turned off." };
  const hop = Math.max(0, Number(msg.hop) || 0);
  if (!manual && hop >= prefs.maxHops) {
    return { ok: false, error: `Stopped after ${prefs.maxHops} handoffs in a row.` };
  }
  const homeRaw = msg.home && typeof msg.home === "object" && msg.home.provider
    ? String(msg.home.provider).toLowerCase()
    : "";
  const homeProvider = homeRaw ? (SUBAGENT_PROVIDER_ALIASES[homeRaw] || homeRaw) : "";
  const homeProfile = String((msg.home && msg.home.profile_id) || profileId || "default");
  const home = homeRaw
    ? {
      provider: homeProvider,
      until: Number(msg.home.until) || 0,
      profile_id: homeProfile,
      worker_id: String((msg.home && msg.home.worker_id) || workerIdFor(homeProfile, homeProvider)),
    }
    : null;
  // A worker on another Chrome profile cannot be reached by opening a tab here.
  const homeLocal = !home || homeProfile === profileId;
  const returning = msg.reason === "cooldown_over";
  if (from && !manual && !returning) markBrowserProviderFailure(from, `handoff:${msg.reason || "failed"}`);
  const goingHome = !manual && homeLocal && api.homeReady(home, from)
    && !!SUBAGENT_PROVIDER_URLS[home.provider] && !getBrowserProviderCooldown(home.provider);
  if (returning && !goingHome) return { ok: false, error: "The original AI is not ready yet." };
  const cooldowns = {};
  for (const [prov, entry] of browserProviderCooldowns) cooldowns[prov] = entry.until;
  const chain = Array.isArray(msg.chain) ? msg.chain.map((x) => String(x).toLowerCase()) : [];
  const next = goingHome ? home.provider : api.pickNext({
    order: prefs.order,
    from,
    chain,
    cooldowns,
    available: Object.keys(SUBAGENT_PROVIDER_URLS),
  });
  if (!next) return { ok: false, error: "No other AI is available (all tried or cooling down)." };
  const limited = msg.reason === "rate_limit" || msg.reason === "usage_limit";
  const cd = getBrowserProviderCooldown(from);
  const nextHome = goingHome ? null
    : (homeLocal ? home : null) || (limited && cd
      ? { provider: from, until: cd.until, profile_id: profileId, worker_id: workerIdFor(profileId, from) }
      : null);
  const url = SUBAGENT_PROVIDER_URLS[next];
  let tab = null;
  try {
    const opts = { url, active: true };
    if (sender && sender.tab) {
      opts.windowId = sender.tab.windowId;
      opts.index = sender.tab.index + 1;
    }
    tab = await chrome.tabs.create(opts);
  } catch (e) {
    return { ok: false, error: `Could not open ${next}: ${String((e && e.message) || e)}` };
  }
  prunePendingHandoffs();
  const entry = {
    packet,
    target: typeof msg.target === "string" ? msg.target : "",
    targetMode: typeof msg.targetMode === "string" ? msg.targetMode : "",
    companion: msg.companion || null,
    projectRoot: typeof msg.projectRoot === "string" ? msg.projectRoot : null,
    sddState: msg.sddState && typeof msg.sddState === "object" ? msg.sddState : null,
    goal: typeof msg.goal === "string" ? msg.goal.slice(0, 4000) : "",
    hop: hop + 1,
    chain: goingHome ? [next] : [...new Set([...chain, from, next].filter(Boolean))],
    home: nextHome,
    relayLog: Array.isArray(msg.relayLog) ? msg.relayLog.slice(-60) : [],
    images: Array.isArray(msg.images) ? msg.images.slice(-4) : null,
    from,
    fromName: String(msg.fromName || from || "previous AI"),
    reason: String(msg.reason || ""),
    to: next,
    at: Date.now(),
    worker_id: workerIdFor(profileId, next),
    profile_id: profileId,
  };
  // Record the local handoff in the bridge task ledger so the popup and the
  // Android console see one chain across every profile.
  if (connected && ws && ws.readyState === WebSocket.OPEN) {
    try {
      const tr = await send({
        type: "record_task",
        provider: next,
        profile_id: profileId,
        worker_id: entry.worker_id,
        packet,
        goal: entry.goal,
        target: entry.target,
        resolved_target: entry.companion ? `${entry.target}+${entry.companion}` : entry.target,
        sdd: entry.sddState ? { slug: entry.sddState.slug, stage: entry.sddState.stage, draftVersion: entry.sddState.draftVersion, specPath: entry.sddState.specPath } : null,
        chain: entry.chain,
        home: entry.home,
        hop: entry.hop,
        reason: entry.reason,
        from_provider: from,
      }, 4000);
      if (tr && tr.ok && tr.task && tr.task.task_id) entry.taskId = tr.task.task_id;
    } catch (_) { }
  }
  if (entry.taskId) handoffTaskUpdates.set(tab.id, entry.taskId);
  pendingHandoffs.set(tab.id, entry);
  handoffLog.unshift({
    from, to: next, reason: entry.reason, hop: entry.hop, at: entry.at,
    profile_id: profileId, worker_id: entry.worker_id, task_id: entry.taskId || "", via: "local",
  });
  handoffLog.length = Math.min(handoffLog.length, 10);
  log(`handoff #${entry.hop}: ${from || "?"} -> ${next} (${entry.reason})`);
  return { ok: true, to: next, tabId: tab.id, hop: entry.hop, worker_id: entry.worker_id, task_id: entry.taskId || "" };
}

// The bridge routes handoffs across Chrome profiles: it picks the target
// worker, sends `handoff_dispatch` here, and this profile opens the provider
// tab and claims the task exactly like a local handoff.
async function handleRemoteHandoffDispatch(msg) {
  const providerRaw = String(msg.provider || "").toLowerCase();
  const next = SUBAGENT_PROVIDER_ALIASES[providerRaw] || providerRaw;
  const dispatchId = String(msg.dispatch_id || msg.id || "");
  const reply = (payload) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: "handoff_dispatch_result", dispatch_id: dispatchId, id: dispatchId, ...payload }));
    } catch (_) { }
  };
  if (!SUBAGENT_PROVIDER_URLS[next]) {
    reply({ ok: false, error: `Unknown target AI: ${next || "?"}` });
    return;
  }
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url: SUBAGENT_PROVIDER_URLS[next], active: true });
  } catch (e) {
    reply({ ok: false, error: `Could not open ${next}: ${String((e && e.message) || e)}` });
    return;
  }
  prunePendingHandoffs();
  const fromRaw = String(msg.fromProvider || "").toLowerCase();
  const from = SUBAGENT_PROVIDER_ALIASES[fromRaw] || fromRaw;
  const chain = Array.isArray(msg.chain) ? msg.chain.map((x) => String(x).toLowerCase()) : [];
  const hop = Math.max(0, Number(msg.hop) || 0);
  const entry = {
    packet: typeof msg.packet === "string" ? msg.packet : "",
    target: typeof msg.target === "string" ? msg.target : "",
    targetMode: typeof msg.targetMode === "string" ? msg.targetMode : "",
    companion: msg.companion || null,
    projectRoot: typeof msg.projectRoot === "string" ? msg.projectRoot : null,
    sddState: msg.sddState && typeof msg.sddState === "object" ? msg.sddState : null,
    goal: typeof msg.goal === "string" ? msg.goal.slice(0, 4000) : "",
    hop: hop + 1,
    chain: [...new Set([...chain, from, next].filter(Boolean))],
    home: msg.home && typeof msg.home === "object" ? msg.home : null,
    relayLog: Array.isArray(msg.relayLog) ? msg.relayLog.slice(-60) : [],
    images: Array.isArray(msg.images) ? msg.images.slice(-4) : null,
    from,
    fromName: String(msg.fromName || from || "previous AI"),
    reason: String(msg.reason || ""),
    to: next,
    at: Date.now(),
    taskId: String(msg.task_id || ""),
    worker_id: String(msg.task_home_worker || workerIdFor(profileId, next)),
    profile_id: profileId,
    from_worker_id: String(msg.from_worker_id || ""),
  };
  pendingHandoffs.set(tab.id, entry);
  if (entry.taskId) handoffTaskUpdates.set(tab.id, entry.taskId);
  handoffLog.unshift({
    from, to: next, reason: entry.reason, hop: entry.hop, at: entry.at,
    profile_id: profileId, worker_id: entry.worker_id, task_id: entry.taskId, via: "bridge",
  });
  handoffLog.length = Math.min(handoffLog.length, 10);
  reply({ ok: true, tabId: tab.id, hop: entry.hop, chain: entry.chain, to: next });
  log(`handoff #${entry.hop} (cross-profile): ${from || "?"} -> ${next}`);
}

async function startHandoff(msg, sender) {
  const api = handoffApi();
  if (!api) return { ok: false, error: "Handoff module is not loaded." };
  const packet = typeof msg.packet === "string" ? msg.packet : "";
  if (!packet.trim()) return { ok: false, error: "Empty handoff packet." };
  const manual = msg.reason === "manual";
  const prefs = (await loadHandoffPrefs()) || api.normalizePrefs(null);
  if (!manual && !prefs.enabled) return { ok: false, error: "Auto-handoff is turned off." };
  const requestedHop = Math.max(0, Number(msg.hop) || 0);
  if (!manual && requestedHop >= prefs.maxHops) {
    return { ok: false, error: `Stopped after ${prefs.maxHops} handoffs in a row.` };
  }
  if (msg._localOnly !== true && msg.reason !== "cooldown_over" && connected && ws && ws.readyState === WebSocket.OPEN) {
    const r = await send({
      type: "handoff_request",
      packet,
      goal: typeof msg.goal === "string" ? msg.goal : "",
      fromProvider: String(msg.fromProvider || ""),
      fromName: String(msg.fromName || ""),
      reason: String(msg.reason || ""),
      target: typeof msg.target === "string" ? msg.target : "",
      targetMode: typeof msg.targetMode === "string" ? msg.targetMode : "",
      companion: msg.companion || null,
      projectRoot: typeof msg.projectRoot === "string" ? msg.projectRoot : null,
      sddState: msg.sddState && typeof msg.sddState === "object" ? msg.sddState : null,
      hop: Math.max(0, Number(msg.hop) || 0),
      chain: Array.isArray(msg.chain) ? msg.chain : [],
      home: msg.home || null,
      relayLog: Array.isArray(msg.relayLog) ? msg.relayLog.slice(-60) : [],
      images: Array.isArray(msg.images) ? msg.images.slice(-4) : null,
      order: prefs.order,
      profile_id: profileId,
      task_id: String(msg.taskId || ""),
    }, 14000);
    if (r && r.ok) {
      handoffLog.unshift({
        from: String(msg.fromProvider || ""), to: r.to, reason: String(msg.reason || ""),
        hop: Number(r.hop) || 1, at: Date.now(),
        profile_id: r.profile_id || "", worker_id: r.worker_id || "", task_id: r.task_id || "", via: "bridge",
      });
      handoffLog.length = Math.min(handoffLog.length, 10);
      return {
        ok: true,
        to: r.to,
        hop: r.hop,
        task_id: r.task_id,
        worker_id: r.worker_id,
        profile_id: r.profile_id,
        profile_label: r.profile_label,
        via: "bridge",
      };
    }
    // No other profile answered (single profile, fallback, old bridge): run the
    // original single-profile handoff so existing behaviour stays intact.
  }
  return startLocalHandoff(msg, sender);
}

function claimHandoff(sender) {
  prunePendingHandoffs();
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || !pendingHandoffs.has(tabId)) return { ok: false };
  const entry = pendingHandoffs.get(tabId);
  pendingHandoffs.delete(tabId);
  const taskId = entry.taskId || handoffTaskUpdates.get(tabId) || "";
  handoffTaskUpdates.delete(tabId);
  if (taskId && connected && ws && ws.readyState === WebSocket.OPEN) {
    send({ type: "update_task", task_id: taskId, status: "running" }, 4000).catch(() => { });
  }
  return { ok: true, ...entry, taskId };
}

function requeueHandoff(msg, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || !msg || !msg.entry || typeof msg.entry.packet !== "string") return { ok: false };
  pendingHandoffs.set(tabId, { ...msg.entry, at: Date.now() });
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case "spawn_subagent": {
        const r = await spawnSubagentTab(msg, sender);
        sendResponse(r);
        break;
      }
      case "zs-auto-jb-delete-preset": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Auto-JB preset deletion is restricted to the privileged extension UI." });
          break;
        }
        const presetName = typeof msg.name === "string" ? msg.name.trim() : "";
        if (presetName && ws && ws.readyState === WebSocket.OPEN && canApprove) {
          try { ws.send(JSON.stringify({ type: "delete_auto_jb_preset", name: presetName })); } catch (_) { }
        }
        sendResponse({ ok: Boolean(presetName) });
        break;
      }
      case "zs-sdd-council": {
        const prompt = typeof msg.prompt === "string" ? msg.prompt.trim() : "";
        if (!prompt) { sendResponse({ ok: false, error: "Council prompt is empty." }); break; }
        const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
        const r = await spawnSubagentTab({
          task: prompt,
          provider: provider || undefined,
          allow_tools: false,
          auto_close: true,
          temporary: true,
          timeout_ms: 120000,
        }, sender);
        sendResponse(r);
        break;
      }
      case "zs-handoff-request": {
        sendResponse(await startHandoff(msg, sender));
        break;
      }
      case "zs-handoff-claim": {
        sendResponse(claimHandoff(sender));
        break;
      }
      case "zs-handoff-requeue": {
        sendResponse(requeueHandoff(msg, sender));
        break;
      }
      case "zs-handoff-status": {
        const status = { ok: true, prefs: await loadHandoffPrefs(), recent: handoffLog.slice(0, 5) };
        if (connected && ws && ws.readyState === WebSocket.OPEN) {
          const hs = await send({ type: "handoff_status" }, 4000);
          if (hs && hs.ok) {
            if (Array.isArray(hs.cooldowns)) status.cooldowns = hs.cooldowns;
            if (Array.isArray(hs.tasks)) { tasksCache = hs.tasks; status.tasks = hs.tasks; }
            if (hs.routing) status.routing = hs.routing;
          }
        }
        sendResponse(status);
        break;
      }
      case "list_tasks": {
        const r = await send({ type: "list_tasks", status: msg.status || "", limit: msg.limit || 50 }, 5000);
        if (r && r.ok && Array.isArray(r.tasks)) tasksCache = r.tasks;
        sendResponse(r && r.ok ? { ok: true, tasks: r.tasks } : { ok: false, error: (r && r.error) || "bridge offline", tasks: tasksCache });
        break;
      }
      case "zs-task-update": {
        if (!msg.task_id) { sendResponse({ ok: false, error: "task_id is required" }); break; }
        const r = await send({
          type: "update_task",
          task_id: String(msg.task_id),
          ...(msg.status ? { status: String(msg.status) } : {}),
          ...(msg.goal ? { goal: String(msg.goal) } : {}),
          ...(msg.target ? { target: String(msg.target) } : {}),
          ...(msg.resolved_target ? { resolved_target: String(msg.resolved_target) } : {}),
          ...(msg.sdd && typeof msg.sdd === "object" ? { sdd: msg.sdd } : {}),
        }, 5000);
        sendResponse(r || { ok: false });
        break;
      }
      case "spawn_subagents": {
        const r = await spawnSubagentBatch(msg, sender);
        sendResponse(r);
        break;
      }
      case "zs-subagent-submitted": {
        const session = subagentSessions.get(msg.subagentId);
        if (session) {
          session.submitted = true;
          session.reusedPendingReset = false;
        }
        const holdUntilDone = session && ["chatgpt", "gemini", "aimode", "qwen", "deepseek"].includes(session.provider);
        if (session && !holdUntilDone && typeof session.releaseFocus === "function") {
          try { session.releaseFocus(); } catch (_) { }
          session.releaseFocus = null;
        }
        if (session && session.provider === "aimode" && session.sawMtid !== true) {
          if (session.preTurnMtid) {
            session.sawMtid = true;
            session.lastMtid = session.preTurnMtid;
            session.preTurnMtid = "";
          } else if (typeof session.childTabId === "number") {
            const tab = await getTabState(session.childTabId);
            if (
              tab
              && !session.settled
              && subagentSessions.get(msg.subagentId) === session
              && session.stage === "running_task"
            ) {
              if (tab.discarded === true) {
                handleTabUpdated(session.childTabId, { discarded: true }, tab);
              } else if (typeof tab.url === "string" && tab.url) {
                handleTabUpdated(session.childTabId, { url: tab.url, status: tab.status }, tab);
              }
            }
          }
        }
        sendResponse({ ok: Boolean(session) });
        break;
      }
      case "zs-subagent-heartbeat": {
        const session = subagentSessions.get(msg.subagentId);
        if (session) {
          const prevStage = session.stage;
          session.lastHeartbeatAt = Date.now();
          if (typeof msg.stage === "string" && msg.stage) session.stage = msg.stage;
          resetSubagentStallTimer(msg.subagentId);
          emitSubagentProgress(session.parentTabId, {
            subagentId: msg.subagentId,
            provider: session.provider,
            childTabId: session.childTabId,
            via: "browser",
            status: "running",
            stage: session.stage,
            detail: typeof msg.detail === "string" ? msg.detail : "",
            elapsedMs: Date.now() - (session.startedAt || Date.now()),
          });
          if (session.stage !== prevStage) broadcastStatus();
        }
        sendResponse({ ok: Boolean(session) });
        break;
      }
      case "cancel_subagent": {
        sendResponse(cancelSubagent(msg.subagentId, msg.reason || "Cancelled by user."));
        break;
      }
      case "focus_subagent_tab": {
        const r = await focusSubagentTab(msg.subagentId);
        sendResponse(r);
        break;
      }
      case "cancel_all_subagents": {
        sendResponse(cancelAllSubagents(msg.reason || "Cancelled by user."));
        break;
      }
      case "clear_browser_cooldowns": {
        clearBrowserProviderCooldown(msg.provider || null);
        sendResponse({ ok: true, browserCooldowns: listBrowserCooldowns() });
        break;
      }
      case "get_gateway_metrics": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const r = await fetchGatewayMetrics();
        sendResponse(r);
        break;
      }
      case "get_gateway_api_key": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const token = String(bridgeToken || "").trim();
        sendResponse({ ok: Boolean(token), token });
        break;
      }
      case "zs-subagent-done": {
        const handled = settleSubagent(msg.subagentId, {
          ok: !!msg.ok,
          result: msg.result || "",
          error: msg.error || "",
          provider: msg.provider || "",
          errorCode: msg.errorCode || msg.error_code || msg.code || "",
          fastFailed: Boolean(msg.fastFailed || msg.fast_failed),
          discarded: Boolean(msg.discarded),
        });
        sendResponse({ ok: handled });
        break;
      }
      case "status":
        if (!connected && !authHalted) connect(); // self-heal after a worker wake-up
        sendResponse(statusObj(Boolean(sender && sender.tab)));
        break;
      // Liveness probe for the content script. Without this case a
      // bg({type:"ping"}) falls through to `default:` and answers
      // {ok:false, error:"unknown message"} - which any caller reads as "the
      // bridge is down" even though it is perfectly healthy (measured: ping
      // 1 ms, 28 tools listed). Keeping the case here makes the answer
      // truthful: ok only when the bridge actually returned a pong.
      case "ping":
        send({ type: "ping" }, FAST_TIMEOUT).then((r) => {
          sendResponse(r && r.ok
            ? { ok: true }
            : { ok: false, kind: (r && r.kind) || "no_pong", error: (r && r.error) || "bridge did not answer the ping" });
        }).catch((e) => {
          sendResponse({ ok: false, kind: "error", error: String(e) });
        });
        break;
      case "list_tools": {
        // Prefer a live refresh; fall back to cache so the loop never stalls.
        // 10s, not 25s: a catalogue request only blocks this long when one of the
        // MCP servers is dead (typically Roblox in a degraded, Blender-only
        // session), and in that exact case we already hold a perfectly good cached
        // catalogue. Waiting the full 25s just froze the boot for no new data.
        const r = await send({ type: "list_tools" }, 10000);
        if (r.ok) sendResponse({ ok: true, tools: r.tools });
        else sendResponse({ ok: toolsCache.length > 0, tools: toolsCache, error: r.error });
        break;
      }
      case "call_tool": {
        const timeout = (msg.timeout || 120000) + 70000;
        const r = await send(
          {
            type: "call_tool",
            name: msg.name,
            arguments: msg.arguments,
            timeout: msg.timeout,
            server: msg.server,
            ...(Array.isArray(msg.allowed_servers) && msg.allowed_servers.length
              ? { allowed_servers: msg.allowed_servers.slice(0, 2) }
              : {}),
            turn: msg.turn,
          },
          timeout,
          sender && sender.tab ? sender.tab.id : undefined
        );
        sendResponse(r);
        break;
      }
      case "zs-shortcut":
        sendResponse({ ok: true, ...(await showHideKeys()) });
        break;
      case "zs-open-approvals":
        sendResponse(await openApprovals(sender));
        break;
      case "approval_decision": {
        // Strictly reject approval decisions originating from untrusted web page tabs.
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Approval decisions must originate from the privileged extension popup or IDE Companion." });
          break;
        }
        const r = await send({
          type: "approval_decision",
          approval_id: msg.approval_id,
          args_hash: msg.args_hash,
          approved: !!msg.approved,
        }, FAST_TIMEOUT);
        if (r && r.ok && msg.approval_id) {
          pendingApprovals.delete(msg.approval_id);
          updateActionBadge();
          broadcastStatus();
        }
        sendResponse(r);
        break;
      }
      case "file_changes":
      case "undo_file_change":
      case "empty_file_history": {
        // What the agent did to the user's files, and taking it back: never for web page tabs.
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "File changes can only be seen and undone in the privileged extension popup." });
          break;
        }
        const request = { type: msg.type };
        if (msg.type === "undo_file_change") request.change = String(msg.change || "");
        sendResponse(await send(request, 130000));
        break;
      }
      case "set_approval_mode":
      case "get_approval_mode": {
        // Mode changes are approver-only: never from web page tabs (content scripts).
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Approval mode can only be changed from the privileged extension popup or IDE Companion." });
          break;
        }
        const payload = { type: msg.type };
        if (msg.type === "set_approval_mode") payload.mode = String(msg.mode || "");
        const r = await send(payload, FAST_TIMEOUT);
        if (r && r.ok && r.mode) {
          approvalMode = r.mode;
          broadcastStatus();
        }
        sendResponse(r);
        break;
      }
      case "set_bridge_token": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Token updates are restricted to the privileged extension popup." });
          break;
        }
        saveBridgeToken(msg.token, "");
        if (ws) {
          try { ws.close(); } catch (_) { }
          ws = null;
        }
        connected = false;
        authHalted = false;
        nativeRetryAfter401 = false;
        reconnectDelay = RECONNECT_MIN;
        connect();
        sendResponse({ ok: true, hasBridgeToken: Boolean(activeWsToken()) });
        break;
      }
      case "set_profile_label": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Profile names are restricted to the privileged extension UI." });
          break;
        }
        profileLabel = normalizeProfileLabel(msg.label);
        try {
          chrome.storage.local.set({ [PROFILE_LABEL_STORAGE_KEY]: profileLabel });
        } catch (_) { }
        sendClientHello();
        broadcastStatus();
        sendResponse({ ok: true, profileId, profileLabel });
        break;
      }
      case "pair_native_token": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Native pairing is restricted to the privileged extension popup." });
          break;
        }
        const paired = await tryNativeHostToken();
        if (paired.ok) {
          if (ws) {
            try { ws.close(); } catch (_) { }
            ws = null;
          }
          connected = false;
          authHalted = false;
          nativeRetryAfter401 = false;
          reconnectDelay = RECONNECT_MIN;
          connect();
        }
        sendResponse(paired);
        break;
      }
      case "emergency_stop": {
        const active = msg.active !== false;
        if (!active && sender && sender.tab) {
          sendResponse({ ok: false, error: "Clearing emergency stop is restricted to privileged UI." });
          break;
        }
        if (active) cancelAllSubagents(msg.reason || "Emergency stop activated.");
        const r = await send({ type: active ? "emergency_stop" : "clear_emergency_stop", active, reason: msg.reason || "" }, FAST_TIMEOUT);
        sendResponse(r);
        break;
      }
      case "stream":
        // Loading/progress frame from the page. Answer immediately with whether it
        // went out; the caller uses it for UI only and never treats it as a result.
        sendResponse({ ok: pushFrame(msg.frame || {}) });
        break;
      case "restart_mcp": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const r = await send({ type: "restart_mcp" }, 30000);
        sendResponse(r);
        break;
      }
      case "list_ai_providers": {
        const r = await send({ type: "list_ai_providers" }, FAST_TIMEOUT);
        if (r && r.ok) sendResponse(r);
        else sendResponse({ ok: aiProvidersCache.length > 0, providers: aiProvidersCache, routing: routingCache, gateway_url: gatewayUrl, error: r && r.error });
        break;
      }
      case "update_ai_provider": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const r = await send({
          type: "update_ai_provider",
          provider_id: msg.provider_id,
          config: msg.config,
          remove: !!msg.remove,
          routing: msg.routing,
        }, 15000);
        sendResponse(r);
        break;
      }
      case "chat_completion": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const timeout = (msg.timeout || 120000) + 10000;
        const r = await send({
          type: "chat_completion",
          messages: msg.messages,
          provider: msg.provider,
          model: msg.model,
          temperature: msg.temperature,
          max_tokens: msg.max_tokens,
          tools: msg.tools,
          fallback: msg.fallback !== false,
          timeout: msg.timeout || 120000,
          profile: msg.profile,
        }, timeout);
        sendResponse(r);
        break;
      }
      case "add_server": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const r = await send({
          type: "add_server", server_id: msg.server_id,
          command: msg.command, args: msg.args, env: msg.env,
        }, 15000);
        sendResponse(r);
        break;
      }
      case "remove_server": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const r = await send({ type: "remove_server", server_id: msg.server_id }, 15000);
        sendResponse(r);
        break;
      }
      case "fetch_image": {
        // Only Google-hosted image URLs; the extension must not become a general proxy.
        try {
          const u = new URL(msg.url);
          if (!/(^|\.)googleusercontent\.com$|(^|\.)google\.com$/.test(u.hostname)) {
            sendResponse({ ok: false, error: "host not allowed" });
            break;
          }
          const res = await fetch(u.href, { credentials: "omit" });
          if (!res.ok) {
            sendResponse({ ok: false, error: `HTTP ${res.status}` });
            break;
          }
          const blob = await res.blob();
          const buf = new Uint8Array(await blob.arrayBuffer());
          let bin = "";
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
          }
          sendResponse({ ok: true, mimeType: blob.type || "image/png", data: btoa(bin) });
        } catch (e) {
          sendResponse({ ok: false, error: String(e) });
        }
        break;
      }
      case "get_browser_prefs": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        sendResponse({ ok: true, prefs: browserPrefs });
        break;
      }
      case "set_browser_prefs": {
        if (sender && sender.tab) {
          sendResponse({ ok: false, error: "Restricted to privileged extension UI." });
          break;
        }
        const saved = saveBrowserPrefs(msg.prefs || msg);
        sendResponse({ ok: true, prefs: saved });
        break;
      }
      case "reconnect":
        authHalted = false;
        authErrorCode = "";
        nativeRetryAfter401 = false;
        reconnectDelay = RECONNECT_MIN;
        if (!activeWsToken()) {
          tryNativeHostToken().finally(() => connect());
        } else {
          connect();
        }
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false, error: "unknown message" });
    }
  })().catch((err) => {
    try {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    } catch (_) { }
  });
  return true; // async sendResponse
});

// Wake/keepalive hooks.
chrome.runtime.onStartup.addListener(() => {
  sweepOrphanWorkerTabs();
  connect();
});
chrome.runtime.onInstalled.addListener(() => {
  sweepOrphanWorkerTabs();
  connect();
});

if (chrome.windows && chrome.windows.onFocusChanged && typeof chrome.windows.onFocusChanged.addListener === "function") {
  chrome.windows.onFocusChanged.addListener((winId) => {
    const noneId = typeof chrome.windows.WINDOW_ID_NONE === "number" ? chrome.windows.WINDOW_ID_NONE : -1;
    const focusedNow = winId !== noneId;
    if (focusedNow !== windowFocused) {
      windowFocused = focusedNow;
      sendClientHello();
    }
  });
}

sweepOrphanWorkerTabs();
connect();
