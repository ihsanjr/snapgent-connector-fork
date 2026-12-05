// SPDX-License-Identifier: GPL-3.0-or-later
const SUPPORTED_HOSTS = [
  "chat.deepseek.com", "deepseek.com", "chatgpt.com", "chat.openai.com", "claude.ai",
  "gemini.google.com", "www.google.com", "www.kimi.ai", "kimi.ai",
  "chat.z.ai", "chat.qwen.ai", "coder.qwen.ai", "arena.ai", "www.meta.ai", "meta.ai", "ptero.pro", "grok.com", "chat.mistral.ai",
];
// const DEFAULT_AI_URL = "https://chat.deepseek.com/"; // DeepSeek hidden (disabled, not deleted)
const DEFAULT_AI_URL = "https://chatgpt.com/";



function formatAge(ts) {
  if (!ts) return "-";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function renderSubagents(subagents) {
  const card = document.getElementById("subagentsCard");
  const countEl = document.getElementById("subagentsCount");
  const listEl = document.getElementById("subagentsList");
  if (!card || !listEl) return;
  const items = Array.isArray(subagents) ? subagents : [];
  card.hidden = items.length === 0;
  if (countEl) countEl.textContent = String(items.length);
  listEl.textContent = "";
  for (const sa of items) {
    const row = document.createElement("div");
    row.className = "sa-item";

    const meta = document.createElement("div");
    meta.className = "sa-meta";

    const title = document.createElement("div");
    title.className = "sa-title";
    const prov = document.createElement("span");
    prov.textContent = sa.provider || "unknown";
    const stage = document.createElement("span");
    stage.className = "sa-stage";
    stage.textContent = sa.stage || "running";
    title.append(prov, stage);

    const sub = document.createElement("div");
    sub.className = "sa-sub";
    const hbText = sa.lastHeartbeatAt ? `hb ${formatAge(sa.lastHeartbeatAt)} ago` : "hb -";
    sub.textContent = `${formatAge(sa.startedAt)} \u00b7 ${hbText}`;

    meta.append(title, sub);

    const btns = document.createElement("div");
    btns.className = "sa-btns";

    if (typeof sa.childTabId === "number") {
      const focusBtn = document.createElement("button");
      focusBtn.className = "sa-btn";
      focusBtn.type = "button";
      focusBtn.dataset.action = "focus";
      focusBtn.dataset.id = sa.id;
      focusBtn.title = "Jump to subagent tab";
      focusBtn.textContent = "Tab";
      btns.appendChild(focusBtn);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.className = "sa-btn danger";
    cancelBtn.type = "button";
    cancelBtn.dataset.action = "cancel";
    cancelBtn.dataset.id = sa.id;
    cancelBtn.title = "Cancel this subagent";
    cancelBtn.textContent = "\u2715";
    btns.appendChild(cancelBtn);

    row.append(meta, btns);
    listEl.appendChild(row);
  }
}

function formatDuration(secInput) {
  const sec = Math.max(0, Math.floor(Number(secInput) || 0));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function renderBrowserCooldowns(cooldowns) {
  const card = document.getElementById("cooldownsCard");
  const listEl = document.getElementById("cooldownsList");
  if (!card || !listEl) return;
  const items = Array.isArray(cooldowns) ? cooldowns : [];
  card.hidden = items.length === 0;
  if (items.length === 0) {
    listEl.textContent = "";
    return;
  }
  listEl.textContent = items
    .map((c) => {
      const remSec = Math.max(1, Math.ceil((c.remainingMs || 0) / 1000));
      const failInfo = c.failures > 1 ? ` (${c.failures}x)` : "";
      return `${c.provider}${failInfo} \u00b7 ${remSec}s left \u00b7 ${c.reason || "cooldown"}`;
    })
    .join("\n");
}

function makeMetricBox(label, value, tone = "") {
  const box = document.createElement("div");
  box.className = "metric-box";
  const lbl = document.createElement("div");
  lbl.className = "metric-label";
  lbl.textContent = label;
  const val = document.createElement("div");
  val.className = tone ? `metric-val ${tone}` : "metric-val";
  val.textContent = value;
  box.append(lbl, val);
  return box;
}

let lastMetricsGridKey = "";
let lastMetricsDetail = "";

function renderGatewayMetrics(metrics) {
  const card = document.getElementById("metricsCard");
  const uptimeEl = document.getElementById("metricsUptime");
  const gridEl = document.getElementById("metricsGrid");
  const detailEl = document.getElementById("metricsDetail");
  if (!card || !gridEl || !detailEl) return;
  if (!metrics || typeof metrics !== "object") {
    if (!card.hidden) card.hidden = true;
    if (lastMetricsGridKey !== "") {
      lastMetricsGridKey = "";
      gridEl.textContent = "";
    }
    if (lastMetricsDetail !== "") {
      lastMetricsDetail = "";
      detailEl.textContent = "";
    }
    return;
  }
  if (card.hidden) card.hidden = false;
  const upText = `up ${formatDuration(metrics.uptime_s)}`;
  if (uptimeEl && uptimeEl.textContent !== upText) uptimeEl.textContent = upText;
  const reqs = Number(metrics.total_requests || 0);
  const errs = Number(metrics.total_errors || 0);
  const fbs = Number(metrics.total_fallbacks || 0);
  const rls = Number(metrics.total_rate_limits || 0);
  const hits = Number(metrics.tool_cache_hits || 0);
  const misses = Number(metrics.tool_cache_misses || 0);
  const cacheTotal = hits + misses;
  const hitPct = cacheTotal > 0 ? `${Math.round((hits / cacheTotal) * 100)}%` : "-";
  const cdCount = Object.keys(metrics.active_cooldowns || {}).length;
  const gridKey = `${reqs}|${errs}|${fbs}|${rls}|${hits}|${cacheTotal}|${cdCount}`;

  if (gridKey !== lastMetricsGridKey) {
    lastMetricsGridKey = gridKey;
    gridEl.textContent = "";
    gridEl.append(
      makeMetricBox("Requests / Err", `${reqs} / ${errs}`, errs > 0 ? "bad" : ""),
      makeMetricBox("Fallbacks / 429", `${fbs} / ${rls}`, rls > 0 ? "warn" : ""),
      makeMetricBox("Tool Cache", `${hits}/${cacheTotal} (${hitPct})`),
      makeMetricBox("API Cooldowns", String(cdCount), cdCount > 0 ? "warn" : "")
    );
  }

  const lines = [];
  const activeCd = metrics.active_cooldowns || {};
  for (const [pid, rem] of Object.entries(activeCd)) {
    lines.push(`429 cooldown: ${pid} (${Math.ceil(Number(rem) || 0)}s)`);
  }
  const providers = metrics.providers || {};
  for (const [pid, st] of Object.entries(providers)) {
    const pReq = Number(st.requests || 0);
    const pErr = Number(st.errors || 0);
    const pLat = Number(st.avg_latency_ms || 0);
    lines.push(`${pid}: ${pReq} req \u00b7 ${pErr} err \u00b7 ${pLat}ms`);
  }
  const detailText = lines.join("\n");
  if (detailText !== lastMetricsDetail) {
    lastMetricsDetail = detailText;
    detailEl.textContent = detailText;
  }
}

function sendBg(payload, cb) {
  try {
    chrome.runtime.sendMessage(payload, (res) => {
      if (chrome.runtime && chrome.runtime.lastError) return;
      if (typeof cb === "function") cb(res);
    });
  } catch (_) {}
}

// Chrome keeps running the service worker from the build the extension was
// last reloaded with, while this popup is read fresh from disk. A background
// older than approval modes (2026-11-28) never reports approvalMode and answers
// set_approval_mode with "unknown message", so Turbo showed up here but snapped
// back to Ask without a word (report 2026-12-02).
const STALE_BG_HINT = "This Chrome profile still runs an old Sub-In Connect background. Open chrome://extensions and click Reload on Sub-In Connect.";
const APPROVAL_MODES = ["ask", "auto_edit", "turbo"];
// Why the last mode change failed; shown until the next attempt.
let approvalModeErr = "";

// What the approval-mode control shows for a status snapshot.
function approvalModeView(s, err) {
  const mode = APPROVAL_MODES.includes(s.approvalMode) ? s.approvalMode : "ask";
  if (typeof s.approvalMode !== "string") {
    return { mode, disabled: true, hint: STALE_BG_HINT, alert: true };
  }
  const disabled = !s.connected || !s.canApprove;
  if (err) return { mode, disabled, hint: err, alert: true };
  const hint = !s.canApprove
    ? "Approver access required to change the mode."
    : mode === "turbo" ? "TURBO ON: everything is approved automatically, sensitive paths included."
    : mode === "auto_edit" ? "Auto-accept edits: file edits skip approval; commands and sensitive paths still ask."
    : "Ask: every gated action needs your approval.";
  return { mode, disabled, hint, alert: mode === "turbo" };
}

// The reason shown when set_approval_mode does not succeed.
function approvalModeError(r) {
  if (!r || r.error === "unknown message") return STALE_BG_HINT;
  return `Mode not changed: ${r.error || "the bridge refused the change."}`;
}

function refreshMetrics(connected, gatewayUrl) {
  if (!connected || !gatewayUrl) {
    renderGatewayMetrics(null);
    return;
  }
  sendBg({ type: "get_gateway_metrics" }, (res) => {
    if (res && res.ok && res.metrics) renderGatewayMetrics(res.metrics);
    else renderGatewayMetrics(null);
  });
}

function renderPendingApprovals(approvals) {
  const card = document.getElementById("approvalsCard");
  const countEl = document.getElementById("approvalsCount");
  const listEl = document.getElementById("approvalsList");
  if (!card || !listEl) return;
  const items = Array.isArray(approvals) ? approvals : [];
  card.hidden = items.length === 0;
  if (countEl) countEl.textContent = String(items.length);
  listEl.textContent = "";
  for (const item of items) {
    const box = document.createElement("div");
    box.className = "approval-item";

    const title = document.createElement("div");
    title.className = "approval-title";
    title.textContent = `${item.server || "mcp"}/${item.tool || "tool"} (${item.category || "gated"})`;

    const reason = document.createElement("div");
    reason.className = "approval-reason";
    reason.textContent = item.reason || "High-impact action requires approval.";

    const args = document.createElement("div");
    args.className = "approval-args";
    args.textContent = item.arguments_preview || "{}";

    const actions = document.createElement("div");
    actions.className = "approval-actions";

    const approveBtn = document.createElement("button");
    approveBtn.className = "approval-approve";
    approveBtn.type = "button";
    approveBtn.dataset.approvalAction = "approve";
    approveBtn.dataset.approvalId = item.approval_id || "";
    approveBtn.dataset.argsHash = item.args_hash || "";
    approveBtn.textContent = "Approve";

    const denyBtn = document.createElement("button");
    denyBtn.className = "danger approval-deny";
    denyBtn.type = "button";
    denyBtn.dataset.approvalAction = "deny";
    denyBtn.dataset.approvalId = item.approval_id || "";
    denyBtn.dataset.argsHash = item.args_hash || "";
    denyBtn.textContent = "Deny";

    actions.append(approveBtn, denyBtn);
    box.append(title, reason, args, actions);
    listEl.appendChild(box);
  }
}

function render(s) {
  const state = document.getElementById("state");
  const tools = document.getElementById("tools");
  const servers = document.getElementById("servers");
  const gateway = document.getElementById("gateway");
  const list = s.servers || [];
  const aiList = Array.isArray(s.aiProviders) ? s.aiProviders : [];
  const up = list.filter((x) => x.alive).length;
  const mcpOk = s.connected && (s.mcpAlive || up > 0 || s.tools > 0);
  const studioOff = mcpOk && s.studio === false; // MCP up but no Studio attached
  const ok = mcpOk && !studioOff;
  const dot = document.getElementById("dot");
  dot.className = "dot " + (!s.connected ? "bad" : ok ? "ok" : "warn");
  state.textContent = s.connected
    ? (s.emergencyStopped ? "Emergency Stopped"
        : ok ? (s.canApprove ? "Connected (Approver)" : "Connected (Caller-only)")
        : studioOff ? "No Studio"
        : "Open Studio")
    : (s.authErrorCode === "forbidden_origin"
        ? "Reload Extension Required"
        : (s.authNeeded || s.authHalted) ? "Pairing Required" : "Bridge offline");
  const authCard = document.getElementById("authCard");
  if (authCard && !authCard.dataset.manual) {
    authCard.hidden = !(!s.connected && (!s.hasBridgeToken || s.authNeeded || s.authHalted));
  }
  const authMsg = document.getElementById("authMsg");
  if (authMsg) {
    if (s.connected) {
      authMsg.textContent = "";
      delete authMsg.dataset.userAction;
    } else if (s.authErrorCode && !authMsg.dataset.userAction) {
      if (s.authErrorCode === "forbidden_origin") {
        authMsg.textContent = "Extension ID mismatch. Reload Sub-In Connect in chrome://extensions to apply the pinned key.";
      } else if (s.authErrorCode === "query_token_deprecated") {
        authMsg.textContent = "Reload extension to use subprotocol auth.";
      } else if (s.authHalted) {
        authMsg.textContent = "Auto-reconnect paused after 401. Click Auto Pair or paste token.";
      }
    }
  }
  renderPendingApprovals(s.pendingApprovals || []);
  const emStopBtn = document.getElementById("emergencyStop");
  if (emStopBtn) {
    emStopBtn.hidden = !s.connected;
    emStopBtn.textContent = s.emergencyStopped ? "▶ Clear Emergency Stop" : "■ Emergency Stop";
    emStopBtn.dataset.active = s.emergencyStopped ? "1" : "0";
  }
  const modeSel = document.getElementById("approvalMode");
  const modeHint = document.getElementById("approvalModeHint");
  if (modeSel) {
    const view = approvalModeView(s, approvalModeErr);
    if (document.activeElement !== modeSel) modeSel.value = view.mode;
    modeSel.disabled = view.disabled;
    modeSel.dataset.mode = view.mode;
    if (modeHint) {
      modeHint.textContent = view.hint;
      modeHint.style.color = view.alert ? "#d33" : "";
    }
  }
  const ver = document.getElementById("ver");
  const extVer = chrome.runtime.getManifest().version;
  ver.textContent = !s.connected ? `ext v${extVer}`
    : s.bridgeVersion ? `ext v${extVer} \u00b7 bridge v${s.bridgeVersion}`
    : `ext v${extVer} \u00b7 bridge old`;
  const activeSubagents = Number(s.activeSubagents || 0);
  tools.textContent = s.connected
    ? `${s.tools || 0} tools${activeSubagents > 0 ? ` \u00b7 ${activeSubagents} subagent${activeSubagents > 1 ? "s" : ""}` : ""}`
    : "Run start.bat";
  const cancelBtn = document.getElementById("cancelSubagents");
  if (cancelBtn) {
    cancelBtn.hidden = activeSubagents <= 0;
    cancelBtn.textContent = `Cancel Subagents (${activeSubagents})`;
  }
  renderSubagents(s.subagents || []);
  renderBrowserCooldowns(s.browserCooldowns || []);
  if (!s.connected || !s.gatewayUrl) renderGatewayMetrics(null);
  servers.textContent = s.connected
    ? list.map((x) => `${x.alive ? "\u25cf" : "\u25cb"} ${x.id} (${x.alive ? x.tools + " tools" : "down"})`).join("\n")
    : "";
  if (gateway) {
    if (s.connected && (aiList.length > 0 || s.gatewayUrl)) {
      const lines = [];
      if (s.gatewayUrl) lines.push(`Gateway: ${s.gatewayUrl}`);
      for (const p of aiList) {
        const modelInfo = p.defaultModel ? ` (${p.defaultModel})` : "";
        lines.push(`${p.enabled ? "\u25cf" : "\u25cb"} ${p.id}${modelInfo}`);
      }
      gateway.textContent = lines.join("\n");
    } else {
      gateway.textContent = "";
    }
  }
}

function refresh() {
  sendBg({ type: "status" }, (s) => {
    if (!s) return;
    render(s);
    refreshMetrics(s.connected, s.gatewayUrl);
  });
}

document.getElementById("reconnect").addEventListener("click", () => {
  sendBg({ type: "reconnect" }, () => setTimeout(refresh, 600));
});
document.getElementById("restart").addEventListener("click", (e) => {
  e.target.textContent = "Restarting\u2026";
  sendBg({ type: "restart_mcp" }, () => {
    e.target.textContent = "\u27f3 Restart";
    setTimeout(refresh, 600);
  });
});
const approvalsListEl = document.getElementById("approvalsList");
if (approvalsListEl) {
  approvalsListEl.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("button[data-approval-action]") : null;
    if (!btn) return;
    const approvalId = btn.dataset.approvalId;
    const argsHash = btn.dataset.argsHash || "";
    const approved = btn.dataset.approvalAction === "approve";
    if (!approvalId) return;
    btn.disabled = true;
    sendBg(
      { type: "approval_decision", approval_id: approvalId, args_hash: argsHash, approved },
      () => setTimeout(refresh, 150)
    );
  });
}

const subagentsListEl = document.getElementById("subagentsList");
if (subagentsListEl) {
  subagentsListEl.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn) return;
    const subagentId = btn.dataset.id;
    const action = btn.dataset.action;
    if (!subagentId) return;
    if (action === "focus") {
      sendBg({ type: "focus_subagent_tab", subagentId });
    } else if (action === "cancel") {
      btn.disabled = true;
      sendBg({ type: "cancel_subagent", subagentId, reason: "Cancelled from popup." }, () => {
        setTimeout(refresh, 200);
      });
    }
  });
}

const clearCooldownsBtn = document.getElementById("clearCooldowns");
if (clearCooldownsBtn) {
  clearCooldownsBtn.addEventListener("click", () => {
    sendBg({ type: "clear_browser_cooldowns" }, () => {
      setTimeout(refresh, 150);
    });
  });
}

const cancelSubagentsBtn = document.getElementById("cancelSubagents");
if (cancelSubagentsBtn) {
  cancelSubagentsBtn.addEventListener("click", () => {
    cancelSubagentsBtn.textContent = "Cancelling\u2026";
    sendBg({ type: "cancel_all_subagents", reason: "Cancelled from popup." }, () => {
      setTimeout(refresh, 250);
    });
  });
}
const pairToggleBtn = document.getElementById("pairToggle");
if (pairToggleBtn) {
  pairToggleBtn.addEventListener("click", () => {
    const card = document.getElementById("authCard");
    if (!card) return;
    card.dataset.manual = "1";
    card.hidden = !card.hidden;
  });
}

const saveTokenBtn = document.getElementById("saveTokenBtn");
if (saveTokenBtn) {
  saveTokenBtn.addEventListener("click", () => {
    const input = document.getElementById("tokenInput");
    const msgEl = document.getElementById("authMsg");
    const token = input ? input.value.trim() : "";
    if (!token) {
      if (msgEl) msgEl.textContent = "Enter the token from ~/.snapgent/auth-token.";
      return;
    }
    sendBg({ type: "set_bridge_token", token }, () => {
      if (input) input.value = "";
      if (msgEl) {
        msgEl.dataset.userAction = "1";
        msgEl.textContent = "Token saved; reconnecting…";
      }
      setTimeout(refresh, 500);
    });
  });
}

const pairNativeBtn = document.getElementById("pairNativeBtn");
if (pairNativeBtn) {
  pairNativeBtn.addEventListener("click", () => {
    const msgEl = document.getElementById("authMsg");
    sendBg({ type: "pair_native_token" }, (res) => {
      if (msgEl) msgEl.dataset.userAction = "1";
      if (res && res.ok) {
        if (msgEl) msgEl.textContent = res.hasApproverToken ? "Paired as Approver UI via Native Messaging." : "Paired via Native Messaging host.";
        setTimeout(refresh, 500);
      } else if (msgEl) {
        msgEl.textContent = (res && res.error) || "Native host not installed; run start.bat or paste token manually.";
      }
    });
  });
}

const emStopBtn = document.getElementById("emergencyStop");
if (emStopBtn) {
  emStopBtn.addEventListener("click", () => {
    const isStopped = emStopBtn.dataset.active === "1";
    sendBg(
      { type: "emergency_stop", active: !isStopped, reason: "Toggled from extension popup." },
      () => setTimeout(refresh, 250)
    );
  });
}

const approvalModeSel = document.getElementById("approvalMode");
if (approvalModeSel) {
  approvalModeSel.addEventListener("change", () => {
    const next = approvalModeSel.value;
    const prev = approvalModeSel.dataset.mode || "ask";
    if (next === "turbo" && !window.confirm("Turbo approves EVERYTHING automatically, including commands, deletes and sensitive files (.env, SSH keys, workflows). It resets to Ask on bridge restart or Emergency Stop. Enable Turbo?")) {
      approvalModeSel.value = prev;
      return;
    }
    approvalModeErr = "";
    const done = (r) => {
      if (!r || !r.ok) {
        approvalModeSel.value = prev;
        approvalModeErr = approvalModeError(r);
      }
      setTimeout(refresh, 250);
    };
    try {
      chrome.runtime.sendMessage({ type: "set_approval_mode", mode: next }, (r) => {
        done(chrome.runtime.lastError ? undefined : r);
      });
    } catch (_) {
      done(undefined);
    }
  });
}

document.getElementById("resume").addEventListener("click", (e) => {
  // Resume the command the active AI tab is still sitting on. After a page
  // reload the reply is on screen but no loop is running, and the auto-resume
  // watchdog refuses it (stale "fresh turn" clock) - this asks explicitly.
  const label = e.target.textContent;
  e.target.textContent = "▶ Resuming…";
  chrome.tabs.query({}, (tabs) => {
    const active = tabs.find((t) => t.active && t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h)));
    const anySupported = active || tabs.find((t) => t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h)));
    if (!anySupported) { e.target.textContent = label; return; }
    chrome.tabs.sendMessage(anySupported.id, { type: "zs-resume", force: true }, (r) => {
      e.target.textContent = r && r.ok ? "✓ Resumed" : "▶ Resume";
      setTimeout(() => { e.target.textContent = label; }, 1800);
    });
  });
});
document.getElementById("settings").addEventListener("click", () => {
  // Tries the in-page panel on an already-open supported AI tab first, so
  // opening it doesn't require a conversation to already be started there.
  chrome.tabs.query({}, (tabs) => {
    if ((chrome.runtime && chrome.runtime.lastError) || !Array.isArray(tabs)) return;
    const active = tabs.find((t) => t.active && t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h)));
    const anySupported = active || tabs.find((t) => t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h)));
    if (anySupported) {
      try {
        const p = chrome.tabs.sendMessage(anySupported.id, { type: "zs-open-menu" });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (_) {}
      chrome.tabs.update(anySupported.id, { active: true });
    } else {
      chrome.tabs.create({ url: DEFAULT_AI_URL });
    }
  });
});

const copyGatewayKeyBtn = document.getElementById("copy-gateway-key-btn");
if (copyGatewayKeyBtn) {
  copyGatewayKeyBtn.addEventListener("click", () => {
    const label = "🗝 Copy Gateway API Key (:17614)";
    sendBg({ type: "get_gateway_api_key" }, async (res) => {
      if (!res || !res.ok || !res.token) {
        copyGatewayKeyBtn.textContent = "Pair or start bridge first";
        setTimeout(() => { copyGatewayKeyBtn.textContent = label; }, 1800);
        return;
      }
      try {
        await navigator.clipboard.writeText(res.token);
        copyGatewayKeyBtn.textContent = "✓ Copied Gateway API Key";
      } catch (_) {
        copyGatewayKeyBtn.textContent = "Copy failed (clipboard blocked)";
      }
      setTimeout(() => { copyGatewayKeyBtn.textContent = label; }, 1800);
    });
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "zs-status") render(msg);
});

const tempPoolToggle = document.getElementById("tempPoolToggle");
const pickerProviderEl = document.getElementById("pickerProvider");
const pickerThinkingEl = document.getElementById("pickerThinking");
const pickerModelEl = document.getElementById("pickerModel");
const pickerSaveBtn = document.getElementById("pickerSaveBtn");
const pickerSaveStatusEl = document.getElementById("pickerSaveStatus");
let cachedBrowserPrefs = null;

function applyPrefsToPicker(prefs, keepProviderSelection = false) {
  if (!prefs || typeof prefs !== "object") return;
  cachedBrowserPrefs = prefs;
  if (tempPoolToggle) tempPoolToggle.checked = prefs.temporaryPool !== false;
  if (pickerProviderEl && !keepProviderSelection && prefs.defaultProvider) {
    pickerProviderEl.value = prefs.defaultProvider;
  }
  const prov = pickerProviderEl ? pickerProviderEl.value : (prefs.defaultProvider || "aimode");
  const presets = (prefs.providerPresets && prefs.providerPresets[prov]) || {};
  if (pickerModelEl) pickerModelEl.value = presets.model || "";
  if (pickerThinkingEl) pickerThinkingEl.value = presets.thinking || "";
}

function loadBrowserPrefs() {
  sendBg({ type: "get_browser_prefs" }, (res) => {
    if (res && res.ok && res.prefs) {
      applyPrefsToPicker(res.prefs, false);
    }
  });
}

function savePickerPrefs(statusLabel = "Saved") {
  const prov = pickerProviderEl ? pickerProviderEl.value : "aimode";
  const model = pickerModelEl ? pickerModelEl.value.trim() : "";
  const thinking = pickerThinkingEl ? pickerThinkingEl.value : "";
  const temporaryPool = tempPoolToggle ? Boolean(tempPoolToggle.checked) : true;
  const prefs = {
    temporaryPool,
    defaultProvider: prov,
    providerPresets: {
      ...(cachedBrowserPrefs && cachedBrowserPrefs.providerPresets ? cachedBrowserPrefs.providerPresets : {}),
      [prov]: { model, thinking },
    },
  };
  sendBg({ type: "set_browser_prefs", prefs }, (res) => {
    if (res && res.ok && res.prefs) {
      cachedBrowserPrefs = res.prefs;
      if (pickerSaveStatusEl) {
        pickerSaveStatusEl.textContent = statusLabel;
        setTimeout(() => {
          if (pickerSaveStatusEl.textContent === statusLabel) pickerSaveStatusEl.textContent = "";
        }, 1800);
      }
    }
  });
}

if (pickerProviderEl) {
  pickerProviderEl.addEventListener("change", () => {
    if (cachedBrowserPrefs) applyPrefsToPicker(cachedBrowserPrefs, true);
  });
}
if (tempPoolToggle) {
  tempPoolToggle.addEventListener("change", () => {
    savePickerPrefs(tempPoolToggle.checked ? "Pool temp ON" : "Pool temp OFF");
  });
}
if (pickerSaveBtn) {
  pickerSaveBtn.addEventListener("click", () => {
    savePickerPrefs("Preset saved");
  });
}

loadBrowserPrefs();
refresh();
setInterval(refresh, 2000);


// ── Context Relay settings (zsHandoffPrefs) and the manual "move task" button ──
(() => {
  const KEY = "zsHandoffPrefs";
  const DEFAULT_ORDER = ["claude", "chatgpt", "gemini", "deepseek", "qwen", "kimi", "glm", "grok", "mistral", "meta", "arena", "aimode"];
  const enabledEl = document.getElementById("handoffEnabled");
  const orderEl = document.getElementById("handoffOrder");
  const hopsEl = document.getElementById("handoffMaxHops");
  const hintEl = document.getElementById("handoffHint");
  const nowBtn = document.getElementById("handoffNow");
  if (!enabledEl || !orderEl || !hopsEl) return;

  const parseOrder = (text) => String(text || "")
    .split(/[\s,>]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

  function save() {
    const order = parseOrder(orderEl.value);
    const prefs = {
      enabled: enabledEl.checked,
      maxHops: Number(hopsEl.value) || 3,
      order: order.length ? order : DEFAULT_ORDER,
    };
    try { chrome.storage.local.set({ [KEY]: prefs }); } catch (_) { }
  }

  try {
    chrome.storage.local.get(KEY, (r) => {
      const p = (r && r[KEY]) || {};
      enabledEl.checked = p.enabled !== false;
      orderEl.value = (Array.isArray(p.order) && p.order.length ? p.order : DEFAULT_ORDER).join(", ");
      hopsEl.value = String(p.maxHops || 3);
    });
  } catch (_) { }
  enabledEl.addEventListener("change", save);
  orderEl.addEventListener("change", save);
  hopsEl.addEventListener("change", save);

  try {
    chrome.runtime.sendMessage({ type: "zs-handoff-status" }, (r) => {
      if (!r || !r.ok || !Array.isArray(r.recent) || !r.recent.length || !hintEl) return;
      const last = r.recent[0];
      hintEl.textContent = `Last handoff: ${last.from || "?"} \u2192 ${last.to} (${last.reason || "manual"}).`;
    });
  } catch (_) { }

  if (nowBtn) {
    nowBtn.addEventListener("click", () => {
      const label = nowBtn.textContent;
      nowBtn.textContent = "\u21c4 Moving\u2026";
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab || !tab.url || !SUPPORTED_HOSTS.some((h) => tab.url.includes(h))) {
          nowBtn.textContent = "Open an AI chat first";
          setTimeout(() => { nowBtn.textContent = label; }, 1800);
          return;
        }
        chrome.tabs.sendMessage(tab.id, { type: "zs-handoff-now" }, (r) => {
          nowBtn.textContent = r && r.ok ? `\u2713 Moved to ${r.to}` : "\u2715 Could not move";
          setTimeout(() => { nowBtn.textContent = label; }, 2200);
        });
      });
    });
  }
})();
