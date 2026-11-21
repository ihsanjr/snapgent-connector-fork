// SPDX-License-Identifier: GPL-3.0-or-later
const SUPPORTED_HOSTS = [
  "chat.deepseek.com", "deepseek.com", "chatgpt.com", "chat.openai.com", "claude.ai",
  "gemini.google.com", "www.kimi.ai", "kimi.ai",
  "chat.z.ai", "chat.qwen.ai", "arena.ai", "www.meta.ai", "meta.ai", "ptero.pro", "grok.com", "chat.mistral.ai",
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

function refreshMetrics(connected, gatewayUrl) {
  if (!connected || !gatewayUrl) {
    renderGatewayMetrics(null);
    return;
  }
  chrome.runtime.sendMessage({ type: "get_gateway_metrics" }, (res) => {
    if (res && res.ok && res.metrics) renderGatewayMetrics(res.metrics);
    else renderGatewayMetrics(null);
  });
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
    ? (ok ? "Connected"
        : studioOff ? "No Studio"
        : "Open Studio")
    : "Bridge offline";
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
  chrome.runtime.sendMessage({ type: "status" }, (s) => {
    if (!s) return;
    render(s);
    refreshMetrics(s.connected, s.gatewayUrl);
  });
}

document.getElementById("reconnect").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "reconnect" }, () => setTimeout(refresh, 600));
});
document.getElementById("restart").addEventListener("click", (e) => {
  e.target.textContent = "Restarting\u2026";
  chrome.runtime.sendMessage({ type: "restart_mcp" }, () => {
    e.target.textContent = "\u27f3 Restart";
    setTimeout(refresh, 600);
  });
});
const subagentsListEl = document.getElementById("subagentsList");
if (subagentsListEl) {
  subagentsListEl.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn) return;
    const subagentId = btn.dataset.id;
    const action = btn.dataset.action;
    if (!subagentId) return;
    if (action === "focus") {
      chrome.runtime.sendMessage({ type: "focus_subagent_tab", subagentId });
    } else if (action === "cancel") {
      btn.disabled = true;
      chrome.runtime.sendMessage({ type: "cancel_subagent", subagentId, reason: "Cancelled from popup." }, () => {
        setTimeout(refresh, 200);
      });
    }
  });
}

const clearCooldownsBtn = document.getElementById("clearCooldowns");
if (clearCooldownsBtn) {
  clearCooldownsBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "clear_browser_cooldowns" }, () => {
      setTimeout(refresh, 150);
    });
  });
}

const cancelSubagentsBtn = document.getElementById("cancelSubagents");
if (cancelSubagentsBtn) {
  cancelSubagentsBtn.addEventListener("click", () => {
    cancelSubagentsBtn.textContent = "Cancelling\u2026";
    chrome.runtime.sendMessage({ type: "cancel_all_subagents", reason: "Cancelled from popup." }, () => {
      setTimeout(refresh, 250);
    });
  });
}
document.getElementById("settings").addEventListener("click", () => {
  // Tries the in-page panel on an already-open supported AI tab first, so
  // opening it doesn't require a conversation to already be started there.
  chrome.tabs.query({}, (tabs) => {
    const active = tabs.find((t) => t.active && t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h)));
    const anySupported = active || tabs.find((t) => t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h)));
    if (anySupported) {
      chrome.tabs.sendMessage(anySupported.id, { type: "zs-open-menu" });
      chrome.tabs.update(anySupported.id, { active: true });
    } else {
      chrome.tabs.create({ url: DEFAULT_AI_URL });
    }
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "zs-status") render(msg);
});
refresh();
setInterval(refresh, 2000);
