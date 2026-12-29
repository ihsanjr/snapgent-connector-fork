// SPDX-License-Identifier: GPL-3.0-or-later
// popup.js: the Sub-In Connect popup, also docked as Chrome's side panel or
// Firefox's sidebar. Three tabs (Home, Workers, Bridge) over the same background
// messages as before; the pure helpers at the top are lifted into node by
// test-popup.js.
const SUPPORTED_HOSTS = [
  "chat.deepseek.com", "deepseek.com", "chatgpt.com", "chat.openai.com", "claude.ai",
  "gemini.google.com", "www.google.com", "www.kimi.ai", "kimi.ai",
  "chat.z.ai", "chat.qwen.ai", "coder.qwen.ai", "arena.ai", "www.meta.ai", "meta.ai", "ptero.pro", "grok.com", "chat.mistral.ai",
];
// const DEFAULT_AI_URL = "https://chat.deepseek.com/"; // DeepSeek hidden (disabled, not deleted)
const DEFAULT_AI_URL = "https://chatgpt.com/";

// ── pure helpers ───────────────────────────────────────────────────────────

// Display names of the AI sites the worker and handoff lists know.
const AI_NAMES = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", deepseek: "DeepSeek", qwen: "Qwen", kimi: "Kimi", glm: "GLM", grok: "Grok", mistral: "Mistral", meta: "Meta AI", arena: "Arena", aimode: "Google AI Mode", ptero: "Ptero" };
// The handoff targets core/handoff.js knows, in its default order.
const KNOWN_AIS = ["claude", "chatgpt", "gemini", "deepseek", "qwen", "kimi", "glm", "grok", "mistral", "meta", "arena", "aimode"];
// Every AI background.js can hand a task to (SUBAGENT_PROVIDER_URLS). The
// default order is KNOWN_AIS, as in core/handoff.js; the rest can be added.
const HANDOFF_TARGETS = [...KNOWN_AIS, "ptero"];
const THEMES = ["auto", "light", "dark"];

function profileRowView(p, ownId) {
  const row = p && typeof p === "object" ? p : {};
  const id = String(row.profile_id || "").trim();
  const label = String(row.label || "").trim();
  const bits = [id || "no id"];
  if (row.client_version) bits.push(`v${row.client_version}`);
  if (row.focused) bits.push("focused");
  if (row.can_approve) bits.push("approver");
  if (ownId && id === ownId) bits.push("this profile");
  return { title: label || id || "unnamed profile", meta: bits.join(" \u00b7 ") };
}

function aiName(id) {
  const key = String(id || "");
  return Object.prototype.hasOwnProperty.call(AI_NAMES, key) ? AI_NAMES[key] : key;
}

// One row per ledger task, newest first: which worker holds it, how many hop
// handoffs led here, and where the chain currently stands.
function taskChainRows(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((t) => t && t.task_id).map((t) => {
    const provider = aiName(String(t.provider || ""));
    const where = t.profile_id ? ` @ ${t.profile_id}` : "";
    const bits = [String(t.task_id)];
    if (t.status) bits.push(String(t.status));
    if (t.hop) bits.push(`hop ${t.hop}`);
    if (t.worker_id) bits.push(String(t.worker_id));
    if (t.from_worker_id) bits.push(`from ${t.from_worker_id}`);
    if (t.reason) bits.push(String(t.reason));
    return { id: String(t.task_id), title: `${provider}${where}`, meta: bits.join(" \u00b7 ") };
  });
}

function formatAge(ts) {
  if (!ts) return "-";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function formatDuration(secInput) {
  const sec = Math.max(0, Math.floor(Number(secInput) || 0));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

// The header's status line. Same reading of the bridge state as the in-page bar
// (core/main.js), so the two never disagree: the Roblox server decides whether
// Studio is usable, and another live MCP server keeps the session usable.
function statusView(s) {
  const st = s && typeof s === "object" ? s : {};
  if (!st.connected) {
    if (st.authErrorCode === "forbidden_origin") {
      return { tone: "bad", title: "Reload the extension", detail: "Extension ID mismatch. Click Reload on Sub-In Connect in chrome://extensions." };
    }
    if (st.authNeeded || st.authHalted) {
      return { tone: "bad", title: "Pairing required", detail: "Pair this browser with the bridge on the Home tab." };
    }
    return { tone: "bad", title: "Bridge offline", detail: "Run start.bat on this computer, then press Reconnect." };
  }
  const servers = Array.isArray(st.servers) ? st.servers.filter((x) => x && typeof x === "object") : [];
  const roblox = servers.find((x) => x.id === "roblox");
  const mcpUp = roblox ? !!roblox.alive : (!!st.mcpAlive || servers.some((x) => x.alive));
  const robloxTools = roblox ? (roblox.tools || 0) : (st.tools || 0);
  const mcpOk = mcpUp || robloxTools > 0;
  const totalTools = servers.reduce((n, x) => n + (x.tools || 0), 0) || st.tools || robloxTools;
  const studioOff = mcpOk && st.studio === false;
  const addonOk = servers.some((x) => x.id !== "roblox" && x.alive && (x.tools || 0) > 0);
  const subs = Number(st.activeSubagents || 0);
  const parts = [st.canApprove ? "Approver" : "Caller-only", `${totalTools} tools`];
  if (subs > 0) parts.push(`${subs} subagent${subs > 1 ? "s" : ""}`);
  const detail = parts.join(" \u00b7 ");
  if (st.emergencyStopped) {
    return { tone: "bad", title: "Emergency stop is on", detail: "Tool calls are blocked until you clear it." };
  }
  if (!mcpOk) {
    return addonOk
      ? { tone: "warn", title: "Connected without Roblox Studio", detail: `Other MCP servers work. ${detail}` }
      : { tone: "warn", title: "Open Roblox Studio", detail: "The bridge runs, but no MCP server answers yet." };
  }
  if (studioOff && st.studioApp === true) {
    return { tone: "warn", title: "No place open in Studio", detail: "Open a place in Roblox Studio." };
  }
  if (studioOff && st.studioApp === false) {
    return st.studioProc === true
      ? { tone: "warn", title: "Studio not connected", detail: "In Studio, open Assistant Settings > MCP Servers, or turn its MCP server off and on." }
      : { tone: "warn", title: "Studio not connected", detail: "Open Roblox Studio and turn on its MCP server." };
  }
  if (studioOff) return { tone: "warn", title: "Studio not connected", detail };
  return { tone: "ok", title: "Connected", detail };
}

// Rows of the handoff list: the saved order first, ticked (ids this popup does
// not know are kept), then every other known AI, unticked. Ticked rows always
// come first; moveRow and toggleRow keep it that way.
function handoffRows(order, known) {
  const rows = [];
  const seen = new Set();
  for (const raw of Array.isArray(order) ? order : []) {
    const id = String(raw || "").trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, on: true });
  }
  for (const id of Array.isArray(known) ? known : []) {
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, on: false });
  }
  return rows;
}

function moveRow(rows, index, delta) {
  const to = index + delta;
  if (index < 0 || index >= rows.length || to < 0 || to >= rows.length) return rows.slice();
  const next = rows.slice();
  const [row] = next.splice(index, 1);
  next.splice(to, 0, row);
  return next;
}

function handoffOrderOf(rows) {
  return rows.filter((r) => r.on).map((r) => r.id);
}

// Ticks or unticks one row. A ticked row goes to the end of the ticked group, an
// unticked one to the top of the rest. The last ticked AI stays: an empty order
// would silently fall back to the default list (core/handoff.js normalizePrefs).
function toggleRow(rows, index, on) {
  const row = rows[index];
  if (!row) return rows.slice();
  if (!on && row.on && handoffOrderOf(rows).length <= 1) return rows.slice();
  const rest = rows.filter((_, i) => i !== index);
  const ticked = rest.filter((r) => r.on);
  const unticked = rest.filter((r) => !r.on);
  return [...ticked, { id: row.id, on: !!on }, ...unticked];
}

// Auto-JB stored state. Default is enabled with empty content and no presets,
// so pasting instructions and saving is enough to inject them next session.
const AUTO_JB_MAX_CHARS = 750000;
const AUTO_JB_PRESET_NAME_MAX = 64;
const AUTO_JB_PROVIDER_MAX = 24;
function normalizeAutoJbProviders(raw) {
  const out = [];
  const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(/[\s,]+/) : []);
  for (const item of list) {
    if (typeof item !== "string") continue;
    const id = item.trim().toLowerCase().slice(0, 32);
    if (!id || out.includes(id)) continue;
    out.push(id);
    if (out.length >= AUTO_JB_PROVIDER_MAX) break;
  }
  return out;
}
function normalizeAutoJbPresets(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = typeof item.name === "string" ? item.name.trim().slice(0, AUTO_JB_PRESET_NAME_MAX) : "";
    const content = typeof item.content === "string" ? item.content.slice(0, AUTO_JB_MAX_CHARS) : "";
    if (!name || !content.trim()) continue;
    const entry = { name, content, providers: normalizeAutoJbProviders(item.providers) };
    const at = out.findIndex((p) => p.name === name);
    if (at >= 0) out[at] = entry;
    else out.push(entry);
  }
  return out;
}
function upsertAutoJbPreset(presets, name, content, providers) {
  const cleanName = typeof name === "string" ? name.trim().slice(0, AUTO_JB_PRESET_NAME_MAX) : "";
  const cleanContent = typeof content === "string" ? content.slice(0, AUTO_JB_MAX_CHARS) : "";
  const list = normalizeAutoJbPresets(presets);
  if (!cleanName || !cleanContent.trim()) return list;
  const at = list.findIndex((p) => p.name === cleanName);
  const cleanProviders = providers === undefined
    ? (at >= 0 ? list[at].providers.slice() : [])
    : normalizeAutoJbProviders(providers);
  const entry = { name: cleanName, content: cleanContent, providers: cleanProviders };
  if (at >= 0) list[at] = entry;
  else list.push(entry);
  return list;
}
function resolveAutoJbContent(state, providerId) {
  const pid = String(providerId || "").trim().toLowerCase();
  const presets = state.presets || [];
  const active = presets.find((p) => p.name === state.activePreset) || null;
  if (pid) {
    const exactActive = active && active.providers.includes(pid);
    if (exactActive) return active.content;
    const exact = presets.find((p) => p.providers.includes(pid));
    if (exact) return exact.content;
  }
  if (active && !active.providers.length) return active.content;
  const wildcard = presets.find((p) => !p.providers.length);
  if (wildcard) return wildcard.content;
  if (!state.activePreset) return state.content;
  if (active && state.content.trim() === active.content.trim()) return "";
  return state.content;
}
function removeAutoJbPreset(presets, name) {
  const clean = typeof name === "string" ? name.trim() : "";
  return normalizeAutoJbPresets(presets).filter((p) => p.name !== clean);
}
function autoJbFromStored(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const content = typeof src.content === "string" ? src.content.slice(0, AUTO_JB_MAX_CHARS) : "";
  const presets = normalizeAutoJbPresets(src.presets);
  const wanted = typeof src.activePreset === "string" ? src.activePreset.trim() : "";
  const activePreset = presets.some((p) => p.name === wanted) ? wanted : "";
  return { enabled: src.enabled !== false, content, presets, activePreset };
}
function autoJbSummary(raw) {
  const state = autoJbFromStored(raw);
  const chars = state.content.length;
  if (!state.content.trim()) return { chars, active: false, large: false, text: `${chars} characters - nothing to inject yet` };
  if (!state.enabled) return { chars, active: false, large: false, text: `${chars} characters - injection is off` };
  const large = chars > 120000;
  return {
    chars,
    active: true,
    large,
    text: large
      ? `${chars} characters - large; some sites may truncate long prompts`
      : `${chars} characters - will inject at session start`,
  };
}

// Plain text for a bug report. Every line comes from a named field, so a token,
// a tool argument or an args hash can never slip in.
function statusReport(s, metrics, extVer) {
  const st = s && typeof s === "object" ? s : {};
  const view = statusView(st);
  const lines = [`Sub-In Connect ${extVer}`];
  if (st.connected) {
    lines.push(`Bridge: connected, bridge v${st.bridgeVersion || "unknown"}, ${st.canApprove ? "approver" : "caller-only"}`);
  } else {
    lines.push(`Bridge: offline, token saved: ${st.hasBridgeToken ? "yes" : "no"}${st.authErrorCode ? `, auth error: ${st.authErrorCode}` : ""}`);
  }
  lines.push(`State: ${view.title}. ${view.detail}`);
  if (st.connected) {
    lines.push(`Approval mode: ${typeof st.approvalMode === "string" ? st.approvalMode : "unknown (old background)"}`);
    lines.push(`Emergency stop: ${st.emergencyStopped ? "on" : "off"}`);
    lines.push(`Studio: studio=${st.studio}, app=${st.studioApp}, process=${st.studioProc}`);
    for (const x of Array.isArray(st.servers) ? st.servers : []) {
      if (x && x.id) lines.push(`MCP ${x.id}: ${x.alive ? `up, ${x.tools || 0} tools` : "down"}`);
    }
    if (st.gatewayUrl) lines.push(`Gateway: ${st.gatewayUrl}`);
    for (const p of Array.isArray(st.aiProviders) ? st.aiProviders : []) {
      if (p && p.id) lines.push(`AI ${p.id}: ${p.enabled ? "on" : "off"}${p.defaultModel ? `, ${p.defaultModel}` : ""}`);
    }
    const pending = Array.isArray(st.pendingApprovals) ? st.pendingApprovals.filter(Boolean) : [];
    const names = pending.map((a) => `${a.server || "mcp"}/${a.tool || "tool"}`).join(", ");
    lines.push(`Pending approvals: ${pending.length}${pending.length ? ` (${names})` : ""}`);
    for (const sa of Array.isArray(st.subagents) ? st.subagents : []) {
      if (sa) lines.push(`Subagent ${sa.provider || "unknown"}: ${sa.stage || "running"}, ${formatAge(sa.startedAt)}`);
    }
    for (const c of Array.isArray(st.browserCooldowns) ? st.browserCooldowns : []) {
      if (c) lines.push(`Cooldown ${c.provider}: ${Math.ceil((c.remainingMs || 0) / 1000)}s, ${c.reason || "cooldown"}`);
    }
  }
  if (metrics && typeof metrics === "object") {
    lines.push(`Gateway traffic: ${Number(metrics.total_requests || 0)} requests, ${Number(metrics.total_errors || 0)} errors, ${Number(metrics.total_fallbacks || 0)} fallbacks, ${Number(metrics.total_rate_limits || 0)} rate limits, up ${formatDuration(metrics.uptime_s)}`);
    for (const [pid, p] of Object.entries(metrics.providers || {})) {
      const st2 = p && typeof p === "object" ? p : {};
      lines.push(`  ${pid}: ${Number(st2.requests || 0)} req, ${Number(st2.errors || 0)} err, ${Number(st2.avg_latency_ms || 0)} ms`);
    }
  }
  lines.push(`Generated: ${new Date().toISOString()}`);
  return lines.join("\n");
}

function nextTheme(pref) {
  return THEMES[(THEMES.indexOf(pref) + 1) % THEMES.length];
}

function resolveTheme(pref, systemDark) {
  if (pref === "light" || pref === "dark") return pref;
  return systemDark ? "dark" : "light";
}

// Arrow keys, Home and End move between tabs (WAI-ARIA tabs pattern).
function tabIndexFromKey(key, current, count) {
  if (key === "ArrowRight") return (current + 1) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}

// Keeps one child per item, matched by key, and only updates what changed. The
// old popup rebuilt every list on each 2 s refresh, which dropped focus, scroll
// position and a click that landed mid-rebuild.
function syncList(listEl, items, keyOf, build, update) {
  const keep = new Set(items.map((item) => String(keyOf(item))));
  const existing = new Map();
  // Gone rows leave first, so a row that stays is only moved when the order
  // really changed: moving a node drops the focus of a button inside it.
  for (const child of Array.from(listEl.children)) {
    if (keep.has(child.dataset.key)) existing.set(child.dataset.key, child);
    else child.remove();
  }
  items.forEach((item, i) => {
    const key = String(keyOf(item));
    let node = existing.get(key);
    if (!node) {
      node = build(item);
      node.dataset.key = key;
    }
    update(node, item);
    const at = listEl.children[i];
    if (at !== node) listEl.insertBefore(node, at || null);
  });
}

const FILE_VERBS = { create: "Created", replace: "Changed", folder: "New folder", copy: "Copied", delete: "Deleted", restore: "Brought back", unmake: "Removed folder" };

function fileSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} byte${n === 1 ? "" : "s"}`;
  const power = Math.min(4, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / 1024 ** power;
  return `${value < 10 ? Number(value.toFixed(1)) : Math.round(value)} ${["KB", "MB", "GB", "TB"][power - 1]}`;
}

// One change of "My files" in a few words. `today` is the local date, YYYY-MM-DD.
function fileChangeView(c, today) {
  const split = (path) => {
    const at = String(path || "").lastIndexOf("/");
    return { name: String(path || "").slice(at + 1), folder: String(path || "").slice(0, at).replace(/^([A-Za-z]:|)$/, "$1/") };
  };
  const from = split(c.path);
  const to = split(c.to || c.path);
  let title = FILE_VERBS[c.kind] ? `${FILE_VERBS[c.kind]} ${from.name}` : String(c.what || "Changed something");
  let place = from.folder;
  if (c.kind === "move") {
    title = from.folder === to.folder ? `Renamed ${from.name} to ${to.name}` : `Moved ${from.name}`;
    if (from.folder !== to.folder) place = `to ${to.folder}`;
  } else if (c.kind === "copy") place = `to ${to.folder}`;
  const when = String(c.when || "");
  return {
    title,
    meta: [when.startsWith(`${today} `) ? when.slice(11) : when, place].filter(Boolean).join(" \u00b7 "),
    tag: !c.undo ? "undone" : c.back ? "by undo" : "",
  };
}

// Asks the background and always calls back: with undefined when it did not
// answer, so no caller is left with a button that stays disabled.
function sendBg(payload, cb) {
  const done = typeof cb === "function" ? cb : () => {};
  try {
    chrome.runtime.sendMessage(payload, (res) => {
      done(chrome.runtime && chrome.runtime.lastError ? undefined : res);
    });
  } catch (_) {
    done(undefined);
  }
}

// The pairing card's line about the last auth failure; "" when there is none.
// With no token stored the background never opens a socket and reports
// "missing_token": the card's own pairing steps already cover that case.
function authMessage(s) {
  const st = s && typeof s === "object" ? s : {};
  if (st.connected || !st.authErrorCode) return "";
  if (st.authErrorCode === "forbidden_origin") {
    return "Extension ID mismatch. Reload Sub-In Connect in chrome://extensions to apply the pinned key.";
  }
  if (st.authErrorCode === "query_token_deprecated") return "Reload the extension to use subprotocol auth.";
  if (st.authErrorCode === "missing_token") return "";
  if (st.authHalted) return "Auto-reconnect paused after a 401. Press Auto pair or paste the token.";
  return "";
}

// Changes whenever the connection or pairing state does. A click on Pair hands
// the pairing card to the user only until this key moves.
function authStateKey(s) {
  const st = s && typeof s === "object" ? s : {};
  return [st.connected, st.hasBridgeToken, st.authNeeded, st.authHalted].map((v) => (v ? "1" : "0")).join("");
}

// The same page runs as the toolbar popup and docked beside the tab (Chrome's
// side panel, Firefox's sidebar). Only the popup is among the popup views;
// without getViews the page counts as the popup.
function isPanelView(ext, win) {
  try {
    if (!ext || typeof ext.getViews !== "function") return false;
    return !ext.getViews({ type: "popup" }).includes(win);
  } catch (_) {
    return false;
  }
}

// Milliseconds until the next status poll; 0 pauses it. A docked page stays
// open for hours, the background pushes status changes anyway, and every
// status call made while the bridge is offline starts a reconnect, so the
// panel polls less often than the popup.
function pollDelay(panel, hidden) {
  if (hidden) return 0;
  return panel ? 10000 : 2000;
}

// The call that docks this page: Chrome's sidePanel.open() for this window,
// or Firefox's sidebarAction.open(). null when neither exists, or while
// Chrome's window id is still unknown. Both only work inside the click itself.
function sidePanelOpener(env) {
  const c = env && env.chrome;
  const b = env && env.browser;
  if (c && c.sidePanel && typeof c.sidePanel.open === "function") {
    if (typeof env.windowId !== "number") return null;
    return () => c.sidePanel.open({ windowId: env.windowId });
  }
  if (b && b.sidebarAction && typeof b.sidebarAction.open === "function") {
    return () => b.sidebarAction.open();
  }
  return null;
}

// Chrome keeps running the service worker from the build the extension was
// last reloaded with, while this popup is read fresh from disk. A background
// older than approval modes (2026-11-28) never reports approvalMode and answers
// set_approval_mode with "unknown message", so Turbo showed up here but snapped
// back to Ask without a word (report 2026-12-02).
const STALE_BG_HINT = "This Chrome profile still runs an old Sub-In Connect background. Open chrome://extensions and click Reload on Sub-In Connect.";
const APPROVAL_MODES = ["ask", "auto_edit", "turbo"];
// Why the last mode change failed, and the mode in effect then. It is shown
// until the next attempt, or until the mode changes from somewhere else.
let approvalModeErr = "";
let approvalModeErrMode = "";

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

// ── page helpers ───────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";
const extVer = (() => {
  try { return chrome.runtime.getManifest().version; } catch (_) { return "?"; }
})();

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Writes only when the text changed, so the live status region is not re-read.
function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function iconEl(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ic");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function iconButton(name, label, extraClass) {
  const btn = el("button", extraClass ? `icon-btn ${extraClass}` : "icon-btn");
  btn.type = "button";
  btn.setAttribute("aria-label", label);
  btn.title = label;
  btn.appendChild(iconEl(name));
  return btn;
}

// Buttons keep their icon: text goes into the .label span when there is one.
function setLabel(btn, text) {
  if (!btn) return;
  setText(btn.querySelector(".label") || btn, text);
}

function baseLabel(btn) {
  if (!btn.dataset.label) btn.dataset.label = (btn.querySelector(".label") || btn).textContent;
  return btn.dataset.label;
}

// Shows a short result on a button, then puts its own label back.
function flash(btn, text, ms = 1800) {
  if (!btn) return;
  const base = baseLabel(btn);
  setLabel(btn, text);
  btn._flashUntil = Date.now() + ms;
  clearTimeout(btn._flashTimer);
  btn._flashTimer = setTimeout(() => setLabel(btn, btn.dataset.label || base), ms);
}

// Same for an icon-only button: swaps the icon and its accessible name.
function iconFlash(btn, iconName, text, ms = 1500) {
  if (!btn) return;
  const use = btn.querySelector("use");
  if (!btn.dataset.icon) btn.dataset.icon = use ? use.getAttribute("href") : "";
  if (!btn.dataset.label) btn.dataset.label = btn.getAttribute("aria-label") || "";
  if (use) use.setAttribute("href", `#i-${iconName}`);
  btn.setAttribute("aria-label", text);
  btn.title = text;
  clearTimeout(btn._flashTimer);
  btn._flashTimer = setTimeout(() => {
    if (use) use.setAttribute("href", btn.dataset.icon);
    btn.setAttribute("aria-label", btn.dataset.label);
    btn.title = btn.dataset.label;
  }, ms);
}

function copyText(text) {
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
    return Promise.reject(new Error("clipboard unavailable"));
  }
  return navigator.clipboard.writeText(text);
}

function activeChatTab(tabs, preferActive) {
  const list = Array.isArray(tabs) ? tabs : [];
  const supported = (t) => t && t.url && SUPPORTED_HOSTS.some((h) => t.url.includes(h));
  const active = list.find((t) => t.active && supported(t));
  return preferActive ? active : active || list.find(supported);
}

// ── state ──────────────────────────────────────────────────────────────────
let lastStatus = null;
let lastMetrics = null;
let pendingCount = 0;
let firstStatus = true;
let statusMisses = 0;
let turboAsk = false; // the inline Turbo confirmation is open
let modeBusy = false; // a mode change is on its way to the bridge

// ── theme ──────────────────────────────────────────────────────────────────
const THEME_KEY = "zsPopupTheme";
const THEME_TEXT = { auto: "Theme: follow system", light: "Theme: light", dark: "Theme: dark" };
const THEME_ICON = { auto: "auto", light: "sun", dark: "moon" };
let themePref = "auto";
try {
  const saved = localStorage.getItem(THEME_KEY);
  if (THEMES.includes(saved)) themePref = saved;
} catch (_) {}
const darkQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function applyTheme() {
  document.documentElement.dataset.theme = resolveTheme(themePref, darkQuery ? darkQuery.matches : true);
  const btn = $("themeBtn");
  if (!btn) return;
  const next = THEME_TEXT[nextTheme(themePref)].replace("Theme: ", "");
  const text = `${THEME_TEXT[themePref]}. Click for ${next}.`;
  btn.setAttribute("aria-label", text);
  btn.title = text;
  const use = btn.querySelector("use");
  if (use) use.setAttribute("href", `#i-${THEME_ICON[themePref]}`);
}
applyTheme();
if (darkQuery && typeof darkQuery.addEventListener === "function") darkQuery.addEventListener("change", applyTheme);
$("themeBtn").addEventListener("click", () => {
  themePref = nextTheme(themePref);
  try { localStorage.setItem(THEME_KEY, themePref); } catch (_) {}
  applyTheme();
});

// ── side panel ─────────────────────────────────────────────────────────────
const IS_PANEL = isPanelView(chrome.extension, window);
if (IS_PANEL) document.documentElement.classList.add("is-panel");
let currentWindowId = null;

function sidePanelEnv() {
  return { chrome: globalThis.chrome, browser: globalThis.browser, windowId: currentWindowId };
}
function syncSidePanelBtn() {
  $("sidePanelBtn").hidden = IS_PANEL || !sidePanelOpener(sidePanelEnv());
}
syncSidePanelBtn();
if (!IS_PANEL) {
  // sidePanel.open() needs the window id inside the click, where nothing may
  // be awaited, so it is fetched now. The button shows once it is known.
  try {
    chrome.windows.getCurrent((w) => {
      void chrome.runtime.lastError;
      if (w && typeof w.id === "number") currentWindowId = w.id;
      syncSidePanelBtn();
    });
  } catch (_) {}
}
$("sidePanelBtn").addEventListener("click", () => {
  const btn = $("sidePanelBtn");
  const open = sidePanelOpener(sidePanelEnv());
  if (!open) return;
  let opened;
  try {
    opened = open();
  } catch (e) {
    opened = Promise.reject(e);
  }
  Promise.resolve(opened).then(() => window.close(), () => iconFlash(btn, "x", "Could not open the side panel"));
});

// ── tabs ───────────────────────────────────────────────────────────────────
const TABS = ["home", "workers", "autojb", "bridge"];
const TAB_KEY = "zsPopupTab";
let currentTab = "home";

function showTab(name, focusTab) {
  const next = TABS.includes(name) ? name : "home";
  const changed = next !== currentTab;
  currentTab = next;
  for (const t of TABS) {
    const tab = document.getElementById(`tab-${t}`);
    const panel = document.getElementById(`panel-${t}`);
    const on = t === next;
    if (tab) {
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
    }
    if (panel) panel.hidden = !on;
  }
  if (focusTab) {
    const tab = document.getElementById(`tab-${next}`);
    if (tab) tab.focus();
  }
  if (changed) {
    const main = $("main");
    if (main) main.scrollTop = 0;
  }
  try { localStorage.setItem(TAB_KEY, next); } catch (_) {}
  updateAttention();
  if (next === "bridge" && lastStatus) refreshMetrics(lastStatus.connected, lastStatus.gatewayUrl);
  if (next === "workers") refreshHandoffStatus();
}

$("tablist").addEventListener("click", (e) => {
  const tab = e.target && e.target.closest ? e.target.closest('[role="tab"]') : null;
  if (tab) showTab(tab.id.replace("tab-", ""), false);
});
$("tablist").addEventListener("keydown", (e) => {
  const idx = tabIndexFromKey(e.key, TABS.indexOf(currentTab), TABS.length);
  if (idx < 0) return;
  e.preventDefault();
  showTab(TABS[idx], true);
});

// Approvals waiting: a count on the Home tab and, on the other tabs, one strip
// with a Review button. The popup never switches tabs under the cursor by itself.
function updateAttention() {
  const n = pendingCount;
  const words = `${n} approval${n === 1 ? "" : "s"} waiting`;
  const badge = $("homeCount");
  if (badge) {
    badge.hidden = n === 0;
    setText(badge, String(n));
  }
  const homeTab = $("tab-home");
  if (homeTab) {
    if (n > 0) homeTab.setAttribute("aria-label", `Home, ${words}`);
    else homeTab.removeAttribute("aria-label");
  }
  const strip = $("reviewStrip");
  if (strip) strip.hidden = !(n > 0 && currentTab !== "home");
  setText($("reviewText"), words);
}

// Focus goes to the heading, never to Approve: one more Enter there would
// approve a call the user has not read yet.
$("reviewBtn").addEventListener("click", () => {
  showTab("home", false);
  const card = $("approvalsCard");
  if (!card || card.hidden) return;
  card.scrollIntoView({ block: "start" });
  $("approvalsTitle").focus({ preventScroll: true });
});

// ── approvals ──────────────────────────────────────────────────────────────
function buildApprovalRow() {
  const box = el("div", "approval");
  const head = el("div", "approval-head");
  head.append(el("span", "approval-tool"), el("span", "tag"));
  const args = el("pre", "approval-args");
  args.tabIndex = 0;
  const actions = el("div", "grid-2");
  const approve = el("button", "btn btn-sm btn-primary", "Approve");
  approve.type = "button";
  approve.dataset.approvalAction = "approve";
  const deny = el("button", "btn btn-sm btn-danger", "Deny");
  deny.type = "button";
  deny.dataset.approvalAction = "deny";
  actions.append(approve, deny);
  const msg = el("p", "row-msg");
  msg.hidden = true;
  msg.setAttribute("role", "alert");
  box.append(head, el("p", "approval-reason"), args, actions, msg);
  return box;
}

function updateApprovalRow(box, item) {
  const name = `${item.server || "mcp"}/${item.tool || "tool"}`;
  const [tool, tag] = box.querySelector(".approval-head").children;
  setText(tool, name);
  setText(tag, item.category || "gated");
  setText(box.querySelector(".approval-reason"), item.reason || "High-impact action requires approval.");
  const args = box.querySelector(".approval-args");
  setText(args, item.arguments_preview || "{}");
  args.setAttribute("aria-label", `Arguments of ${name}`);
  box.dataset.approvalId = item.approval_id || "";
  box.dataset.argsHash = item.args_hash || "";
  const busy = box.dataset.busy === "1";
  const [approve, deny] = box.querySelectorAll("button");
  approve.setAttribute("aria-label", `Approve ${name}`);
  deny.setAttribute("aria-label", `Deny ${name}`);
  approve.disabled = busy || !item.approval_id;
  deny.disabled = busy || !item.approval_id;
}

// When the approvals card opens or closes, or a row in it comes or goes, what
// lies under the pointer on Home changes. A pointer click right then was aimed
// at what was there before: the second click of a double-click on Resume
// command or Approve would approve a call nobody read, and once the last card
// closes it would run Resume command. Such clicks on Home are dropped for a
// moment. Keyboard clicks (detail 0) still count, as focus does not move with
// the list, and so does Emergency stop while it would stop: stopping must
// always work at once. Clearing the stop is held back like the rest.
const LIST_SETTLE_MS = 700;
let approvalsMovedAt = -Infinity;
$("panel-home").addEventListener("click", (e) => {
  if (e.detail === 0 || performance.now() - approvalsMovedAt >= LIST_SETTLE_MS) return;
  const stop = $("emergencyStop");
  if (stop && stop.contains(e.target) && stop.dataset.active !== "1") return;
  e.preventDefault();
  e.stopPropagation();
}, true);

function renderPendingApprovals(approvals) {
  const card = $("approvalsCard");
  const listEl = $("approvalsList");
  if (!card || !listEl) return;
  const items = Array.isArray(approvals) ? approvals.filter((a) => a && typeof a === "object") : [];
  const shownBefore = !card.hidden;
  const keysBefore = Array.from(listEl.children, (n) => n.dataset.key).join("\n");
  pendingCount = items.length;
  card.hidden = items.length === 0;
  setText($("approvalsCount"), String(items.length));
  syncList(listEl, items, (a) => a.approval_id || `noid:${a.server || ""}/${a.tool || ""}`, buildApprovalRow, updateApprovalRow);
  const keysAfter = Array.from(listEl.children, (n) => n.dataset.key).join("\n");
  // The first status lays the page out before anyone can aim at it.
  if (!firstStatus && (shownBefore !== !card.hidden || keysAfter !== keysBefore)) approvalsMovedAt = performance.now();
}

$("approvalsList").addEventListener("click", (e) => {
  const btn = e.target && e.target.closest ? e.target.closest("button[data-approval-action]") : null;
  if (!btn) return;
  const box = btn.closest(".approval");
  const approvalId = box && box.dataset.approvalId;
  if (!approvalId) return;
  const approved = btn.dataset.approvalAction === "approve";
  const msg = box.querySelector(".row-msg");
  box.dataset.busy = "1";
  for (const b of box.querySelectorAll("button")) b.disabled = true;
  if (msg) msg.hidden = true;
  sendBg(
    { type: "approval_decision", approval_id: approvalId, args_hash: box.dataset.argsHash || "", approved },
    (r) => {
      if (!r || !r.ok) {
        box.dataset.busy = "";
        for (const b of box.querySelectorAll("button")) b.disabled = false;
        if (msg) {
          msg.hidden = false;
          setText(msg, (r && r.error) || "The bridge did not answer. Try again.");
        }
      }
      setTimeout(refresh, 150);
    }
  );
});

// ── approval mode ──────────────────────────────────────────────────────────
function setModeChoice(mode) {
  const group = $("approvalMode");
  if (!group) return;
  for (const input of group.querySelectorAll('input[name="approvalMode"]')) input.checked = input.value === mode;
}

const TURBO_CONFIRM_TEXT = $("turboConfirmText").textContent;
let turboCloseTimer = 0;

function resetTurboConfirm() {
  clearTimeout(turboCloseTimer);
  $("turboYes").disabled = false;
  $("turboNo").disabled = false;
  setText($("turboConfirmText"), TURBO_CONFIRM_TEXT);
}

// With an outcome, the box stays where it is for a moment, its buttons off and
// the outcome in place of the warning. Hiding it at once moved Chat actions up
// under the pointer, so the second click of a double-click ran Resume command.
function closeTurboConfirm(restore, outcome) {
  turboAsk = false;
  if (restore) setModeChoice(restore);
  const box = $("turboConfirm");
  if (!box || box.hidden) return;
  if (!outcome) {
    resetTurboConfirm();
    box.hidden = true;
    return;
  }
  clearTimeout(turboCloseTimer);
  $("turboYes").disabled = true;
  $("turboNo").disabled = true;
  setText($("turboConfirmText"), outcome);
  turboCloseTimer = setTimeout(() => {
    box.hidden = true;
    resetTurboConfirm();
  }, 700);
}

// The one sender for approval-mode changes: the radio group and the Turbo
// confirmation both end here. Only the reply to the latest request counts, so
// a click back to the old mode while a change is on its way is not lost.
let modeSeq = 0;
let requestedMode = "";
function requestApprovalMode(next) {
  const seq = ++modeSeq;
  approvalModeErr = "";
  modeBusy = true;
  requestedMode = next;
  const done = (r) => {
    if (seq !== modeSeq) return;
    modeBusy = false;
    requestedMode = "";
    if (!r || !r.ok) {
      approvalModeErr = approvalModeError(r);
      approvalModeErrMode = ($("approvalMode") && $("approvalMode").dataset.mode) || "ask";
      // Put the bridge's mode back now: before the first status there is no
      // render to do it. An open Turbo confirmation keeps its choice, as in render().
      if (!turboAsk) setModeChoice(approvalModeErrMode);
    }
    if (lastStatus) render(lastStatus);
    setTimeout(refresh, 250);
  };
  try {
    chrome.runtime.sendMessage({ type: "set_approval_mode", mode: next }, (r) => {
      done(chrome.runtime.lastError ? undefined : r);
    });
  } catch (_) {
    done(undefined);
  }
}

$("approvalMode").addEventListener("change", (e) => {
  const group = $("approvalMode");
  const next = e.target && e.target.value;
  const prev = (modeBusy && requestedMode) || group.dataset.mode || "ask";
  if (!APPROVAL_MODES.includes(next) || next === prev) {
    closeTurboConfirm(null);
    return;
  }
  if (next === "turbo") {
    // Turbo waits for the inline confirmation; render() leaves the choice alone meanwhile.
    resetTurboConfirm();
    turboAsk = true;
    $("turboConfirm").hidden = false;
    $("turboYes").focus();
    return;
  }
  closeTurboConfirm(null);
  requestApprovalMode(next);
});
$("turboYes").addEventListener("click", () => {
  closeTurboConfirm(null, "Turning on Turbo.");
  requestApprovalMode("turbo");
  const checked = $("approvalMode").querySelector("input:checked");
  if (checked) checked.focus();
});
$("turboNo").addEventListener("click", () => {
  closeTurboConfirm((modeBusy && requestedMode) || $("approvalMode").dataset.mode || "ask", "Kept the current mode.");
  const checked = $("approvalMode").querySelector("input:checked");
  if (checked) checked.focus();
});
// Cancelled, so Chrome does not take the key to close the whole popup.
$("turboConfirm").addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  $("turboNo").click();
});

// ── file changes ───────────────────────────────────────────────────────────
// What the agent did through "My files", newest first, and the way back.
const FILE_ROWS = 5;
let fileTick = "";
let fileData = null;
let fileAll = false;
let fileBusy = false;

function buildFileRow() {
  const li = el("li", "row");
  const main = el("div", "row-main");
  const head = el("div", "row-head");
  head.append(el("span", "row-name"), el("span", "tag"));
  main.append(head, el("span", "row-meta"));
  const undo = el("button", "btn btn-sm", "Undo");
  undo.type = "button";
  li.append(main, undo);
  return li;
}

function updateFileRow(li, change) {
  const now = new Date();
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  const view = fileChangeView(change, today);
  setText(li.querySelector(".row-name"), view.title);
  setText(li.querySelector(".row-meta"), view.meta);
  li.title = change.what || "";
  const tag = li.querySelector(".tag");
  setText(tag, view.tag);
  tag.hidden = !view.tag;
  const undo = li.querySelector("button");
  undo.hidden = !change.undo;
  undo.disabled = fileBusy;
  undo.dataset.change = change.id;
  undo.setAttribute("aria-label", `Undo: ${view.title}`);
}

function renderFiles() {
  const card = $("filesCard");
  const listEl = $("filesList");
  const changes = (fileData && fileData.changes) || [];
  const before = card.hidden ? "" : Array.from(listEl.children, (n) => n.dataset.key).join();
  card.hidden = changes.length === 0;
  setText($("filesCount"), changes.length >= 100 ? "newest 100" : String(changes.length));
  const all = $("filesAll");
  all.hidden = changes.length <= FILE_ROWS;
  all.setAttribute("aria-expanded", fileAll ? "true" : "false");
  setLabel(all, fileAll ? "Show fewer" : "Show all");
  syncList(listEl, fileAll ? changes : changes.slice(0, FILE_ROWS), (c) => c.id, buildFileRow, updateFileRow);
  setText($("filesKept"), `Undo copies: ${fileSize(fileData && fileData.bytes)}, kept for ${(fileData && fileData.days) || 30} days.`);
  $("filesEmpty").disabled = $("filesYes").disabled = $("filesNo").disabled = fileBusy;
  // A row that comes pushes the others down: the second click of a double-click
  // on Undo would undo another change.
  if (!firstStatus && before !== (card.hidden ? "" : Array.from(listEl.children, (n) => n.dataset.key).join())) approvalsMovedAt = performance.now();
}

// Asks for the list when a command on "My files" has finished since the last time.
function syncFiles(s) {
  const running = !!s.connected && !!s.canApprove && (s.servers || []).some((sv) => sv && sv.id === "files" && sv.alive !== false);
  const tick = running ? `at ${s.fileTick}` : "";
  if (tick === fileTick) return;
  fileTick = tick;
  if (!running) {
    fileData = null;
    renderFiles();
    return;
  }
  sendBg({ type: "file_changes" }, (r) => {
    if (r && r.ok) fileData = r;
    else fileTick = "failed"; // the next status tries again
    renderFiles();
  });
}

function fileAction(request, done) {
  if (fileBusy) return;
  const msg = $("filesMsg");
  fileBusy = true;
  msg.hidden = true;
  renderFiles();
  sendBg(request, (r) => {
    fileBusy = false;
    if (r && r.ok) fileData = r;
    else {
      setText(msg, (r && r.error) || "The bridge did not answer. Try again.");
      msg.hidden = false;
    }
    renderFiles();
    done(!!(r && r.ok));
  });
}

$("filesList").addEventListener("click", (e) => {
  const btn = e.target && e.target.closest ? e.target.closest("button[data-change]") : null;
  if (!btn) return;
  const row = btn.closest(".row");
  fileAction({ type: "undo_file_change", change: btn.dataset.change }, () => {
    // The button is gone when it worked, so the row keeps the focus.
    if (!row.isConnected || !btn.hidden) return;
    row.tabIndex = -1;
    row.focus();
  });
});

$("filesAll").addEventListener("click", () => {
  fileAll = !fileAll;
  renderFiles();
});

function closeFilesConfirm() {
  $("filesConfirm").hidden = true;
  if (!$("filesCard").hidden) $("filesEmpty").focus();
  else $("tab-home").focus();
}

$("filesEmpty").addEventListener("click", () => {
  $("filesConfirm").hidden = false;
  $("filesNo").focus();
});
$("filesNo").addEventListener("click", closeFilesConfirm);
$("filesYes").addEventListener("click", () => fileAction({ type: "empty_file_history" }, closeFilesConfirm));
$("filesConfirm").addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  if (!fileBusy) closeFilesConfirm();
});

// ── subagents and cooldowns ────────────────────────────────────────────────
function buildSubagentRow() {
  const li = el("li", "row");
  const main = el("div", "row-main");
  const head = el("div", "row-head");
  head.append(el("span", "row-name"), el("span", "tag"));
  main.append(head, el("span", "row-meta"));
  const btns = el("div", "row-btns");
  const focus = iconButton("out", "Open the subagent tab");
  focus.dataset.action = "focus";
  const cancel = iconButton("x", "Cancel this subagent", "danger");
  cancel.dataset.action = "cancel";
  btns.append(focus, cancel);
  li.append(main, btns);
  return li;
}

function updateSubagentRow(li, sa) {
  const name = aiName(sa.provider || "unknown");
  setText(li.querySelector(".row-name"), name);
  const seen = sa.lastHeartbeatAt ? `seen ${formatAge(sa.lastHeartbeatAt)} ago` : "no ping yet";
  setText(li.querySelector(".row-meta"), `${formatAge(sa.startedAt)} \u00b7 ${seen}`);
  const stage = String(sa.stage || "running").replace(/_/g, " ");
  const tag = li.querySelector(".tag");
  setText(tag, stage);
  tag.title = stage;
  const [focus, cancel] = li.querySelectorAll("button");
  focus.hidden = typeof sa.childTabId !== "number";
  focus.dataset.id = sa.id;
  cancel.dataset.id = sa.id;
  focus.setAttribute("aria-label", `Open the ${name} subagent tab`);
  focus.title = focus.getAttribute("aria-label");
  cancel.setAttribute("aria-label", `Cancel the ${name} subagent`);
  cancel.title = cancel.getAttribute("aria-label");
  if (li.dataset.busy !== "1") cancel.disabled = false;
}

function renderSubagents(subagents, active) {
  const card = $("subagentsCard");
  const listEl = $("subagentsList");
  if (!card || !listEl) return;
  const items = Array.isArray(subagents) ? subagents.filter((x) => x && x.id) : [];
  const count = Math.max(items.length, active);
  card.hidden = count === 0;
  setText($("subagentsCount"), String(count));
  syncList(listEl, items, (x) => x.id, buildSubagentRow, updateSubagentRow);
}

$("subagentsList").addEventListener("click", (e) => {
  const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
  if (!btn || !btn.dataset.id) return;
  const subagentId = btn.dataset.id;
  if (btn.dataset.action === "focus") {
    sendBg({ type: "focus_subagent_tab", subagentId }, (r) => {
      if (!r || !r.ok) iconFlash(btn, "x", (r && r.error) || "The tab is not available");
    });
  } else if (btn.dataset.action === "cancel") {
    const li = btn.closest(".row");
    if (li) li.dataset.busy = "1";
    btn.disabled = true;
    sendBg({ type: "cancel_subagent", subagentId, reason: "Cancelled from popup." }, (r) => {
      if (!r || !r.ok) {
        if (li) li.dataset.busy = "";
        btn.disabled = false;
        iconFlash(btn, "x", (r && r.error) || "Not cancelled");
      }
      setTimeout(refresh, 200);
    });
  }
});

$("cancelSubagents").addEventListener("click", () => {
  const btn = $("cancelSubagents");
  btn.disabled = true;
  setLabel(btn, "Cancelling\u2026");
  sendBg({ type: "cancel_all_subagents", reason: "Cancelled from popup." }, (r) => {
    btn.disabled = false;
    if (r && r.ok) setLabel(btn, baseLabel(btn));
    else flash(btn, "Not cancelled", 2200);
    setTimeout(refresh, 250);
  });
});

function renderBrowserCooldowns(cooldowns) {
  const card = $("cooldownsCard");
  const listEl = $("cooldownsList");
  if (!card || !listEl) return;
  const items = Array.isArray(cooldowns) ? cooldowns.filter((c) => c && c.provider) : [];
  card.hidden = items.length === 0;
  syncList(listEl, items, (c) => c.provider, () => {
    const li = el("li", "row");
    const main = el("div", "row-main");
    main.append(el("span", "row-name"), el("span", "row-meta"));
    li.append(main, el("span", "tag warn"));
    return li;
  }, (li, c) => {
    const fails = c.failures > 1 ? `, ${c.failures} failures` : "";
    setText(li.querySelector(".row-name"), aiName(c.provider));
    setText(li.querySelector(".row-meta"), `${c.reason || "cooldown"}${fails}`);
    setText(li.querySelector(".tag"), `${Math.max(1, Math.ceil((c.remainingMs || 0) / 1000))}s left`);
  });
}

$("clearCooldowns").addEventListener("click", () => {
  const btn = $("clearCooldowns");
  btn.disabled = true;
  sendBg({ type: "clear_browser_cooldowns" }, (r) => {
    btn.disabled = false;
    if (!r || !r.ok) flash(btn, "Not reset", 2200);
    setTimeout(refresh, 150);
  });
});

// ── bridge: servers, providers, gateway traffic ────────────────────────────
function buildDotRow() {
  const li = el("li", "row");
  const dot = el("span", "dot");
  dot.setAttribute("aria-hidden", "true");
  const main = el("div", "row-main");
  main.append(el("span", "row-name"), el("span", "row-meta"));
  li.append(dot, main);
  return li;
}

function renderProfiles(s) {
  const listEl = $("profiles");
  if (!listEl) return;
  const shown = s.connected && Array.isArray(s.profiles) ? s.profiles.filter((p) => p && p.profile_id) : [];
  syncList(listEl, shown, (p) => p.profile_id, buildDotRow, (li, p) => {
    const view = profileRowView(p, s.profileId);
    li.querySelector(".dot").className = "dot ok";
    setText(li.querySelector(".row-name"), view.title);
    setText(li.querySelector(".row-meta"), view.meta);
  });
  const empty = $("profilesEmpty");
  empty.hidden = shown.length > 0;
  setText(empty, s.connected ? "No browser profiles connected yet." : "Connect the bridge to see connected profiles.");
  setText($("profilesMeta"), shown.length ? `${shown.length} connected` : "");
  const labelInput = $("profileLabel");
  if (labelInput && document.activeElement !== labelInput) labelInput.value = s.profileLabel || "";
  const hint = $("profileIdHint");
  if (hint) {
    const own = String(s.profileId || "").trim();
    setText(hint, own
      ? `This profile: ${own}. Each Chrome profile keeps its own ID. No sign-in needed.`
      : "Each Chrome profile keeps its own ID. No sign-in needed.");
  }
}

function renderTaskChain(s) {
  const listEl = $("taskChain");
  if (!listEl) return;
  const shown = s.connected ? taskChainRows(s.tasks) : [];
  syncList(listEl, shown, (r) => r.id, buildDotRow, (li, r) => {
    li.querySelector(".dot").className = "dot ok";
    const title = li.querySelector(".row-name");
    const meta = li.querySelector(".row-meta");
    setText(title, r.title);
    setText(meta, r.meta);
  });
  const empty = $("taskChainEmpty");
  if (empty) {
    empty.hidden = shown.length > 0;
    setText(empty, s.connected ? "No handoff tasks yet." : "Connect the bridge to see the task chain.");
  }
}

function renderServers(s) {
  const listEl = $("servers");
  if (!listEl) return;
  const shown = s.connected && Array.isArray(s.servers) ? s.servers.filter((x) => x && x.id) : [];
  syncList(listEl, shown, (x) => x.id, buildDotRow, (li, x) => {
    li.querySelector(".dot").className = "dot " + (x.alive ? "ok" : "bad");
    setText(li.querySelector(".row-name"), x.id);
    setText(li.querySelector(".row-meta"), x.alive ? `up \u00b7 ${x.tools || 0} tools` : "down");
  });
  const empty = $("serversEmpty");
  empty.hidden = shown.length > 0;
  setText(empty, s.connected ? "The bridge reports no MCP servers." : "Connect the bridge to see its MCP servers.");
  const up = shown.filter((x) => x.alive).length;
  setText($("serversMeta"), shown.length ? `${up} of ${shown.length} up` : "");
}

function renderGateway(s) {
  const providers = s.connected && Array.isArray(s.aiProviders) ? s.aiProviders.filter((p) => p && p.id) : [];
  const url = s.connected && s.gatewayUrl ? String(s.gatewayUrl) : "";
  $("gatewayEndpoint").hidden = !url;
  setText($("gatewayUrl"), url);
  $("gatewayUrl").title = url;
  syncList($("gateway"), providers, (p) => p.id, buildDotRow, (li, p) => {
    li.querySelector(".dot").className = "dot" + (p.enabled ? " ok" : "");
    setText(li.querySelector(".row-name"), p.id);
    const bits = [p.enabled ? "on" : "off"];
    if (p.defaultModel) bits.push(p.defaultModel);
    if (p.hasApiKey === false) bits.push("no API key");
    setText(li.querySelector(".row-meta"), bits.join(" \u00b7 "));
  });
  const empty = $("gatewayEmpty");
  empty.hidden = providers.length > 0;
  setText(empty, !s.connected ? "Connect the bridge to see the gateway."
    : url ? "No AI providers set up. Add them under aiProviders in config.json."
    : "This bridge reports no AI gateway.");
  const on = providers.filter((p) => p.enabled).length;
  setText($("gatewayMeta"), providers.length ? `${on} of ${providers.length} on` : "");
}

let lastMetricsDetailKey = "";

function renderGatewayMetrics(metrics) {
  const card = $("metricsCard");
  const grid = $("metricsGrid");
  const detail = $("metricsDetail");
  if (!card || !grid || !detail) return;
  lastMetrics = metrics && typeof metrics === "object" ? metrics : null;
  if (!lastMetrics) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  setText($("metricsUptime"), `up ${formatDuration(metrics.uptime_s)}`);
  const reqs = Number(metrics.total_requests || 0);
  const errs = Number(metrics.total_errors || 0);
  const fbs = Number(metrics.total_fallbacks || 0);
  const rls = Number(metrics.total_rate_limits || 0);
  const hits = Number(metrics.tool_cache_hits || 0);
  const total = hits + Number(metrics.tool_cache_misses || 0);
  const stats = [
    { label: "Requests", value: String(reqs), tone: "" },
    { label: "Errors", value: String(errs), tone: errs > 0 ? "bad" : "" },
    { label: "Fallbacks / 429", value: `${fbs} / ${rls}`, tone: rls > 0 ? "warn" : "" },
    { label: "Tool cache hits", value: total ? `${hits} of ${total}` : "none yet", tone: "" },
  ];
  syncList(grid, stats, (x) => x.label, () => {
    const box = el("div", "stat");
    box.append(el("div", "stat-label"), el("div", "stat-val"));
    return box;
  }, (box, x) => {
    setText(box.querySelector(".stat-label"), x.label);
    const val = box.querySelector(".stat-val");
    setText(val, x.value);
    val.className = x.tone ? `stat-val ${x.tone}` : "stat-val";
  });
  const rows = Object.entries(metrics.providers || {});
  const cooldowns = Object.entries(metrics.active_cooldowns || {});
  const key = JSON.stringify([rows, cooldowns]);
  if (key === lastMetricsDetailKey) return;
  lastMetricsDetailKey = key;
  detail.textContent = "";
  for (const [pid, rem] of cooldowns) {
    detail.appendChild(el("p", "cooldown-line", `${pid} is cooling down after a 429, ${Math.ceil(Number(rem) || 0)}s left.`));
  }
  if (rows.length) {
    const table = el("table", "mini");
    table.appendChild(el("caption", "", "Per provider"));
    const head = el("tr");
    for (const h of ["Provider", "Requests", "Errors", "Avg ms"]) {
      const th = el("th", "", h);
      th.scope = "col";
      head.appendChild(th);
    }
    table.appendChild(head);
    for (const [pid, st] of rows) {
      const p = st && typeof st === "object" ? st : {};
      const tr = el("tr");
      for (const v of [pid, Number(p.requests || 0), Number(p.errors || 0), Number(p.avg_latency_ms || 0)]) tr.appendChild(el("td", "", String(v)));
      table.appendChild(tr);
    }
    detail.appendChild(table);
  }
}

function refreshMetrics(connected, gatewayUrl) {
  if (!connected || !gatewayUrl) {
    renderGatewayMetrics(null);
    return;
  }
  sendBg({ type: "get_gateway_metrics" }, (res) => {
    renderGatewayMetrics(res && res.ok && res.metrics ? res.metrics : null);
  });
}

$("copyGatewayUrlBtn").addEventListener("click", () => {
  const btn = $("copyGatewayUrlBtn");
  const url = lastStatus && lastStatus.gatewayUrl;
  if (!url) return;
  copyText(String(url)).then(() => iconFlash(btn, "check", "Copied the gateway URL"), () => iconFlash(btn, "x", "Copy failed"));
});

const copyGatewayKeyBtn = document.getElementById("copy-gateway-key-btn");
copyGatewayKeyBtn.addEventListener("click", () => {
  sendBg({ type: "get_gateway_api_key" }, (res) => {
    if (!res || !res.ok || !res.token) {
      flash(copyGatewayKeyBtn, "Pair or start the bridge first");
      return;
    }
    copyText(res.token).then(
      () => flash(copyGatewayKeyBtn, "Copied the API key"),
      () => flash(copyGatewayKeyBtn, "Copy failed (clipboard blocked)")
    );
  });
});

$("copyReportBtn").addEventListener("click", () => {
  const btn = $("copyReportBtn");
  const copy = (metrics) => {
    copyText(statusReport(lastStatus || { connected: false }, metrics, extVer)).then(
      () => flash(btn, "Copied the status report"),
      () => flash(btn, "Copy failed (clipboard blocked)", 2200)
    );
  };
  if (lastStatus && lastStatus.connected && lastStatus.gatewayUrl) {
    sendBg({ type: "get_gateway_metrics" }, (res) => copy(res && res.ok && res.metrics ? res.metrics : lastMetrics));
  } else {
    copy(null);
  }
});

// ── pairing and bridge controls ────────────────────────────────────────────
function renderAuth(s) {
  const authCard = $("authCard");
  if (authCard) {
    const key = authStateKey(s);
    if (authCard.dataset.authKey !== key) {
      delete authCard.dataset.manual;
      authCard.dataset.authKey = key;
    }
    if (!authCard.dataset.manual) {
      authCard.hidden = !(!s.connected && (!s.hasBridgeToken || s.authNeeded || s.authHalted));
    }
  }
  const authMsg = $("authMsg");
  if (authMsg) {
    if (s.connected) {
      setText(authMsg, "");
      delete authMsg.dataset.userAction;
    } else if (!authMsg.dataset.userAction) {
      setText(authMsg, authMessage(s));
    }
  }
  if (authCard) $("pairToggle").setAttribute("aria-expanded", authCard.hidden ? "false" : "true");
}

function renderControls(s) {
  const stop = $("emergencyStop");
  if (stop) {
    const active = !!s.emergencyStopped;
    stop.hidden = !s.connected;
    stop.dataset.active = active ? "1" : "0";
    stop.dataset.label = active ? "Clear stop" : "Emergency stop";
    stop.title = active ? "Clears the emergency stop so tool calls run again."
      : "Blocks every tool call until you clear it.";
    if (!(stop._flashUntil > Date.now())) setLabel(stop, stop.dataset.label);
    stop.classList.toggle("btn-danger", !active);
    stop.classList.toggle("btn-primary", active);
  }
  const restart = $("restart");
  if (restart && restart.dataset.busy !== "1") restart.disabled = !s.connected;
}

$("pairToggle").addEventListener("click", () => {
  const card = $("authCard");
  card.dataset.manual = "1";
  card.hidden = !card.hidden;
  $("pairToggle").setAttribute("aria-expanded", card.hidden ? "false" : "true");
  if (!card.hidden) {
    card.scrollIntoView({ block: "nearest" });
    $("tokenInput").focus();
  }
});

$("saveTokenBtn").addEventListener("click", () => {
  const input = $("tokenInput");
  const msgEl = $("authMsg");
  const btn = $("saveTokenBtn");
  const token = input.value.trim();
  if (!token) {
    setText(msgEl, "Paste the token from ~/.snapgent/auth-token first.");
    input.focus();
    return;
  }
  btn.disabled = true;
  sendBg({ type: "set_bridge_token", token }, (r) => {
    btn.disabled = false;
    msgEl.dataset.userAction = "1";
    if (r && r.ok) {
      input.value = "";
      setText(msgEl, "Token saved. Reconnecting\u2026");
    } else {
      setText(msgEl, (r && r.error) || "The extension background did not answer. Reload the extension and try again.");
    }
    setTimeout(refresh, 500);
  });
});
$("tokenInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("saveTokenBtn").click();
});

$("pairNativeBtn").addEventListener("click", () => {
  const msgEl = $("authMsg");
  const btn = $("pairNativeBtn");
  const label = baseLabel(btn);
  btn.disabled = true;
  setLabel(btn, "Pairing\u2026");
  sendBg({ type: "pair_native_token" }, (res) => {
    btn.disabled = false;
    setLabel(btn, label);
    msgEl.dataset.userAction = "1";
    if (res && res.ok) {
      setText(msgEl, res.hasApproverToken ? "Paired as approver through Native Messaging." : "Paired through Native Messaging.");
      setTimeout(refresh, 500);
    } else {
      setText(msgEl, (res && res.error) || "Native host not installed. Run start.bat or paste the token.");
    }
  });
});

$("reconnect").addEventListener("click", () => {
  const btn = $("reconnect");
  const label = baseLabel(btn);
  btn.disabled = true;
  setLabel(btn, "Reconnecting\u2026");
  sendBg({ type: "reconnect" }, () => {
    setTimeout(() => {
      btn.disabled = false;
      setLabel(btn, label);
      refresh();
    }, 600);
  });
});

$("restart").addEventListener("click", () => {
  const btn = $("restart");
  const label = baseLabel(btn);
  btn.dataset.busy = "1";
  btn.disabled = true;
  setLabel(btn, "Restarting\u2026");
  sendBg({ type: "restart_mcp" }, (r) => {
    btn.dataset.busy = "";
    btn.disabled = false;
    if (r && r.ok) setLabel(btn, label);
    else flash(btn, "Restart failed", 2200);
    setTimeout(refresh, 600);
  });
});

$("emergencyStop").addEventListener("click", () => {
  const btn = $("emergencyStop");
  const isStopped = btn.dataset.active === "1";
  btn.disabled = true;
  sendBg({ type: "emergency_stop", active: !isStopped, reason: "Toggled from extension popup." }, (r) => {
    btn.disabled = false;
    if (!r || !r.ok) flash(btn, r && r.error ? "Refused by the bridge" : "No answer from the bridge", 2200);
    setTimeout(refresh, 250);
  });
});

// ── chat actions ───────────────────────────────────────────────────────────
$("resume").addEventListener("click", () => {
  // Resume the command the active AI tab is still sitting on. After a page
  // reload the reply is on screen but no loop is running, and the auto-resume
  // watchdog refuses it (stale "fresh turn" clock): this asks explicitly.
  const btn = $("resume");
  setLabel(btn, "Resuming\u2026");
  chrome.tabs.query({}, (tabs) => {
    const tab = activeChatTab(tabs, false);
    if (!tab) {
      flash(btn, "Open an AI chat first");
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: "zs-resume", force: true }, (r) => {
      void chrome.runtime.lastError;
      flash(btn, r && r.ok ? "Resumed" : "No command to resume");
    });
  });
});

$("handoffNow").addEventListener("click", () => {
  const btn = $("handoffNow");
  setLabel(btn, "Moving\u2026");
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = activeChatTab(tabs, true);
    if (!tab) {
      flash(btn, "Open an AI chat first");
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: "zs-handoff-now" }, (r) => {
      void chrome.runtime.lastError;
      flash(btn, r && r.ok ? `Moved to ${aiName(r.to)}` : "Could not move the task", 2200);
    });
  });
});

$("settings").addEventListener("click", () => {
  // Tries the in-page panel on an already-open supported AI tab first, so
  // opening it doesn't require a conversation to already be started there.
  chrome.tabs.query({}, (tabs) => {
    if ((chrome.runtime && chrome.runtime.lastError) || !Array.isArray(tabs)) return;
    const tab = activeChatTab(tabs, false);
    if (tab) {
      try {
        const p = chrome.tabs.sendMessage(tab.id, { type: "zs-open-menu" });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (_) {}
      chrome.tabs.update(tab.id, { active: true });
    } else {
      chrome.tabs.create({ url: DEFAULT_AI_URL });
    }
  });
});

// ── render ─────────────────────────────────────────────────────────────────
function render(s) {
  if (!s || typeof s !== "object") return;
  lastStatus = s;
  statusMisses = 0;
  const view = statusView(s);
  $("dot").className = "dot " + view.tone;
  setText($("state"), view.title);
  setText($("tools"), view.detail);
  setText($("ver"), !s.connected ? `ext v${extVer}`
    : s.bridgeVersion ? `ext v${extVer} \u00b7 bridge v${s.bridgeVersion}`
    : `ext v${extVer} \u00b7 bridge (old)`);
  renderAuth(s);
  renderPendingApprovals(s.pendingApprovals || []);
  renderControls(s);
  const modeSel = document.getElementById("approvalMode");
  const modeHint = document.getElementById("approvalModeHint");
  if (modeSel) {
    if (approvalModeErr && !modeBusy && s.approvalMode !== approvalModeErrMode) approvalModeErr = "";
    const mode = approvalModeView(s, approvalModeErr);
    if (mode.disabled && turboAsk) closeTurboConfirm(mode.mode);
    if (!turboAsk && !modeBusy) setModeChoice(mode.mode);
    modeSel.disabled = mode.disabled;
    modeSel.dataset.mode = mode.mode;
    if (modeHint) {
      setText(modeHint, mode.hint);
      modeHint.classList.toggle("is-alert", mode.alert);
    }
  }
  syncFiles(s);
  renderSubagents(s.subagents || [], Number(s.activeSubagents || 0));
  renderBrowserCooldowns(s.browserCooldowns || []);
  renderProfiles(s);
  renderTaskChain(s);
  renderServers(s);
  renderGateway(s);
  if (!s.connected || !s.gatewayUrl) renderGatewayMetrics(null);
  if (firstStatus) {
    firstStatus = false;
    if (pendingCount > 0 && currentTab !== "home") showTab("home", false);
  }
  updateAttention();
}

// Two status requests in a row without an answer: say so instead of leaving
// "Checking the bridge" on screen.
function renderNoBackground() {
  $("dot").className = "dot bad";
  setText($("state"), "No answer from the extension");
  setText($("tools"), "Open chrome://extensions and click Reload on Sub-In Connect.");
  for (const id of ["serversEmpty", "gatewayEmpty"]) setText($(id), "No answer from the extension.");
}

function refresh() {
  sendBg({ type: "status" }, (s) => {
    if (!s) {
      statusMisses++;
      if (statusMisses >= 2 || !lastStatus) renderNoBackground();
      return;
    }
    render(s);
    if (currentTab === "bridge") refreshMetrics(s.connected, s.gatewayUrl);
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "zs-status") render(msg);
});

// ── workers: model picker ──────────────────────────────────────────────────
const tempPoolToggle = $("tempPoolToggle");
const pickerProviderEl = $("pickerProvider");
const pickerThinkingEl = $("pickerThinking");
const pickerModelEl = $("pickerModel");
const pickerSaveStatusEl = $("pickerSaveStatus");
let cachedBrowserPrefs = null;
let savedTimer = null;

function applyPrefsToPicker(prefs, keepProviderSelection = false) {
  if (!prefs || typeof prefs !== "object") return;
  cachedBrowserPrefs = prefs;
  tempPoolToggle.checked = prefs.temporaryPool !== false;
  if (!keepProviderSelection && prefs.defaultProvider) pickerProviderEl.value = prefs.defaultProvider;
  const presets = (prefs.providerPresets && prefs.providerPresets[pickerProviderEl.value]) || {};
  pickerModelEl.value = presets.model || "";
  pickerThinkingEl.value = presets.thinking || "";
}

function showSaved(text, failed) {
  setText(pickerSaveStatusEl, text);
  pickerSaveStatusEl.style.color = failed ? "var(--bad)" : "";
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => setText(pickerSaveStatusEl, ""), 2200);
}

// The background merges presets per provider, so only the edited one is sent:
// the rest of this page's copy may be older than what another page saved.
function savePickerPrefs(statusLabel) {
  const prov = pickerProviderEl.value;
  const prefs = {
    temporaryPool: Boolean(tempPoolToggle.checked),
    defaultProvider: prov,
    providerPresets: {
      [prov]: { model: pickerModelEl.value.trim(), thinking: pickerThinkingEl.value },
    },
  };
  sendBg({ type: "set_browser_prefs", prefs }, (res) => {
    if (res && res.ok && res.prefs) {
      cachedBrowserPrefs = res.prefs;
      showSaved(statusLabel, false);
    } else {
      showSaved("Not saved", true);
    }
  });
}

pickerProviderEl.addEventListener("change", () => {
  if (cachedBrowserPrefs) applyPrefsToPicker(cachedBrowserPrefs, true);
});
tempPoolToggle.addEventListener("change", () => {
  savePickerPrefs(tempPoolToggle.checked ? "Pool on" : "Pool off");
});
$("pickerSaveBtn").addEventListener("click", () => savePickerPrefs("Preset saved"));
pickerModelEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") savePickerPrefs("Preset saved");
});

sendBg({ type: "get_browser_prefs" }, (res) => {
  if (res && res.ok && res.prefs) applyPrefsToPicker(res.prefs, false);
});

// ── workers: browser profile registry ──────────────────────────────────────
let profileSaveTimer = null;
function saveProfileLabel() {
  const input = $("profileLabel");
  if (!input) return;
  const label = input.value.trim().slice(0, 64);
  input.value = label;
  sendBg({ type: "set_profile_label", label }, (res) => {
    const statusEl = $("profileSaveStatus");
    if (!statusEl) return;
    if (res && res.ok) {
      input.blur();
      setText(statusEl, "Saved");
      statusEl.style.color = "";
    } else {
      setText(statusEl, (res && res.error) || "Not saved");
      statusEl.style.color = "var(--bad)";
    }
    clearTimeout(profileSaveTimer);
    profileSaveTimer = setTimeout(() => setText(statusEl, ""), 2200);
  });
}
$("profileLabelSave").addEventListener("click", saveProfileLabel);
$("profileLabel").addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveProfileLabel();
});
// The background writes zs_browser_prefs on every save, from any page. While
// the provider, model or thinking field is being edited (focused, in a window
// that has focus) those three keep what the user chose; the pool switch and the
// cache still follow. A docked panel keeps its focused element after the user
// clicks into the page, so focus alone does not count as editing.
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.zs_browser_prefs) return;
    const next = changes.zs_browser_prefs.newValue;
    if (!next || typeof next !== "object") return;
    const editing = document.hasFocus() &&
      [pickerProviderEl, pickerModelEl, pickerThinkingEl].includes(document.activeElement);
    if (!editing) {
      applyPrefsToPicker(next, false);
      return;
    }
    cachedBrowserPrefs = next;
    tempPoolToggle.checked = next.temporaryPool !== false;
  });
} catch (_) {}

// ── home: what shows in the page (core/main.js follows it in every AI tab) ──
const PAGE_SWITCHES = {
  showBar: { key: "zsHudHidden", hides: true },
  showQueue: { key: "zsQueueCollapsed", hides: true },
  showResults: { key: "zsHideResults", hides: true },
  compactCards: { key: "zsCompact", hides: false },
};
function pageSwitchOn(id, stored) {
  return (stored === true) !== PAGE_SWITCHES[id].hides;
}
(() => {
  for (const [id, { key, hides }] of Object.entries(PAGE_SWITCHES)) {
    $(id).addEventListener("change", () => {
      try { chrome.storage.local.set({ [key]: $(id).checked !== hides }); } catch (_) {}
    });
  }
  try {
    chrome.storage.local.get(Object.values(PAGE_SWITCHES).map((s) => s.key), (r) => {
      for (const id of Object.keys(PAGE_SWITCHES)) $(id).checked = pageSwitchOn(id, r && r[PAGE_SWITCHES[id].key]);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      for (const [id, { key }] of Object.entries(PAGE_SWITCHES)) if (changes[key]) $(id).checked = pageSwitchOn(id, changes[key].newValue);
    });
    // The keys that are really set: they can be changed, and can be empty.
    chrome.commands.getAll((all) => {
      for (const [id, name] of [["barKey", "toggle-bar"], ["queueKey", "toggle-queue"]]) {
        const key = ((all || []).find((c) => c.name === name) || {}).shortcut || "";
        setText($(id), key.replace("Period", ".").replace("Comma", ","));
        $(id).hidden = !key;
      }
    });
  } catch (_) {}
})();

// ── workers: auto-handoff (zsHandoffPrefs, read by core/handoff.js) ─────────
function refreshHandoffStatus() {
  sendBg({ type: "zs-handoff-status" }, (r) => {
    if (!r || !r.ok || !Array.isArray(r.recent) || !r.recent.length) return;
    const last = r.recent[0];
    setText($("handoffHint"), `Last handoff: ${last.from ? aiName(last.from) : "?"} to ${aiName(last.to)} (${last.reason || "manual"}).`);
  });
}

(() => {
  const KEY = "zsHandoffPrefs";
  const enabledEl = $("handoffEnabled");
  const listEl = $("handoffList");
  const addSel = $("handoffAdd");
  const addBtn = $("handoffAddBtn");
  const hopsEl = $("handoffMaxHops");
  let rows = handoffRows(KNOWN_AIS, HANDOFF_TARGETS);

  function save() {
    const order = handoffOrderOf(rows);
    const prefs = {
      enabled: enabledEl.checked,
      maxHops: Number(hopsEl.value) || 3,
      order: order.length ? order : KNOWN_AIS.slice(),
    };
    try { chrome.storage.local.set({ [KEY]: prefs }); } catch (_) {}
  }

  function buildRow() {
    const li = el("li", "order-row");
    li.append(el("span", "order-pos"), el("span", "order-name"));
    const up = iconButton("up", "Move up");
    up.dataset.move = "up";
    const down = iconButton("down", "Move down");
    down.dataset.move = "down";
    const remove = iconButton("x", "Remove");
    remove.dataset.move = "remove";
    li.append(up, down, remove);
    return li;
  }

  function draw(focus) {
    const ticked = rows.filter((r) => r.on);
    syncList(listEl, ticked, (r) => r.id, buildRow, (li, r) => {
      const i = ticked.indexOf(r);
      const name = aiName(r.id);
      setText(li.querySelector(".order-pos"), String(i + 1));
      setText(li.querySelector(".order-name"), name);
      const [up, down, remove] = li.querySelectorAll("button");
      up.disabled = i === 0;
      down.disabled = i === ticked.length - 1;
      remove.disabled = ticked.length <= 1;
      up.setAttribute("aria-label", `Move ${name} up`);
      down.setAttribute("aria-label", `Move ${name} down`);
      remove.setAttribute("aria-label", remove.disabled ? `${name} stays: the order needs one AI` : `Remove ${name}`);
      up.title = up.getAttribute("aria-label");
      down.title = down.getAttribute("aria-label");
      remove.title = remove.getAttribute("aria-label");
    });
    const unticked = rows.filter((r) => !r.on);
    addSel.textContent = "";
    if (!unticked.length) {
      addSel.appendChild(el("option", "", "Every AI is in the order"));
    } else {
      for (const r of unticked) {
        const opt = el("option", "", aiName(r.id));
        opt.value = r.id;
        addSel.appendChild(opt);
      }
    }
    addSel.disabled = unticked.length === 0;
    addBtn.disabled = unticked.length === 0;
    if (focus) {
      const li = Array.from(listEl.children).find((n) => n.dataset.key === focus.key);
      const btn = li && li.querySelector(`button[data-move="${focus.move}"]`);
      if (btn && !btn.disabled) btn.focus();
      else if (li) {
        const other = li.querySelector("button:not(:disabled)");
        if (other) other.focus();
      } else addSel.focus();
    }
  }

  listEl.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("button[data-move]") : null;
    const li = btn && btn.closest(".order-row");
    if (!li) return;
    const idx = rows.findIndex((r) => r.id === li.dataset.key);
    if (idx < 0) return;
    const move = btn.dataset.move;
    if (move === "up") rows = moveRow(rows, idx, -1);
    else if (move === "down" && rows[idx + 1] && rows[idx + 1].on) rows = moveRow(rows, idx, 1);
    else if (move === "remove") rows = toggleRow(rows, idx, false);
    save();
    draw(move === "remove" ? null : { key: li.dataset.key, move });
    if (move === "remove") addSel.focus();
  });

  addBtn.addEventListener("click", () => {
    const idx = rows.findIndex((r) => r.id === addSel.value && !r.on);
    if (idx < 0) return;
    const id = rows[idx].id;
    rows = toggleRow(rows, idx, true);
    save();
    draw({ key: id, move: "up" });
  });

  function applyPrefs(stored) {
    const p = stored && typeof stored === "object" ? stored : {};
    enabledEl.checked = p.enabled !== false;
    rows = handoffRows(Array.isArray(p.order) && p.order.length ? p.order : KNOWN_AIS, HANDOFF_TARGETS);
    const hops = String(p.maxHops || 3);
    if (!Array.from(hopsEl.options).some((o) => o.value === hops)) hopsEl.appendChild(el("option", "", hops));
    hopsEl.value = hops;
    draw(null);
  }

  try {
    chrome.storage.local.get(KEY, (r) => applyPrefs(r && r[KEY]));
    // Another page (the popup next to a docked panel) may change the order;
    // applying it here keeps this page from saving its older copy over it.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[KEY]) applyPrefs(changes[KEY].newValue);
    });
  } catch (_) {
    draw(null);
  }
  enabledEl.addEventListener("change", save);
  hopsEl.addEventListener("change", save);
})();

// ── Auto-JB ────────────────────────────────────────────────────────────────
(() => {
  const KEY = "zsAutoJb";
  const enabledEl = $("autoJbEnabled");
  const presetEl = $("autoJbPreset");
  const providersEl = $("autoJbProviders");
  const providersHintEl = $("autoJbProvidersHint");
  const contentEl = $("autoJbContent");
  const presetNameEl = $("autoJbPresetName");
  const savePresetBtn = $("autoJbSavePreset");
  const deletePresetBtn = $("autoJbDeletePreset");
  const metaEl = $("autoJbMeta");
  const importBtn = $("autoJbImport");
  const fileEl = $("autoJbFile");
  const saveBtn = $("autoJbSave");
  const clearBtn = $("autoJbClear");
  const statusEl = $("autoJbSaveStatus");
  let savedState = autoJbFromStored(null);
  let saveTimer = null;
  let statusTimer = null;
  let clearArmed = false;
  let clearTimer = null;
  let deleteArmed = false;
  let deleteTimer = null;

  function flash(text, failed) {
    setText(statusEl, text);
    statusEl.style.color = failed ? "var(--bad)" : "";
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => setText(statusEl, ""), 2200);
  }

  function renderMeta() {
    const summary = autoJbSummary({ enabled: enabledEl.checked, content: contentEl.value });
    setText(metaEl, summary.text);
    metaEl.style.color = summary.large ? "var(--warn)" : "";
  }

  function renderPresets() {
    const current = savedState.activePreset || "";
    presetEl.textContent = "";
    const custom = document.createElement("option");
    custom.value = "";
    custom.textContent = "Custom (no preset)";
    presetEl.appendChild(custom);
    for (const preset of savedState.presets) {
      const option = document.createElement("option");
      option.value = preset.name;
      const scope = preset.providers && preset.providers.length
        ? ` (${preset.providers.map(aiName).join(", ")})`
        : "";
      option.textContent = preset.name + scope;
      presetEl.appendChild(option);
    }
    presetEl.value = current;
    deletePresetBtn.disabled = !current;
    renderProviders();
  }

  function selectedPreset() {
    return savedState.presets.find((p) => p.name === savedState.activePreset) || null;
  }

  function renderProviders() {
    if (!providersEl) return;
    const active = selectedPreset();
    const selected = active ? new Set(active.providers || []) : new Set();
    const targets = typeof HANDOFF_TARGETS !== "undefined" ? HANDOFF_TARGETS : (typeof KNOWN_AIS !== "undefined" ? KNOWN_AIS : []);
    providersEl.textContent = "";
    for (const id of targets) {
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = id;
      box.checked = selected.has(id);
      box.disabled = !active;
      box.addEventListener("change", () => {
        const preset = selectedPreset();
        if (!preset) return;
        const checked = [...providersEl.querySelectorAll('input[type="checkbox"]')]
          .filter((el) => el.checked)
          .map((el) => el.value);
        savedState = {
          ...savedState,
          presets: upsertAutoJbPreset(savedState.presets, preset.name, preset.content, checked),
        };
        persist("Saved");
        renderPresets();
      });
      const span = document.createElement("span");
      span.textContent = aiName(id);
      label.appendChild(box);
      label.appendChild(span);
      providersEl.appendChild(label);
    }
    if (providersHintEl) {
      providersHintEl.textContent = active
        ? (selected.size
          ? `Sent only when a session starts on ${[...selected].map(aiName).join(", ")}.`
          : "No AI checked = this preset applies on every AI site.")
        : "Save or select a preset to choose target AIs. Custom instructions apply on every AI site.";
    }
  }

  function persist(statusText) {
    clearTimeout(saveTimer);
    saveTimer = null;
    const state = autoJbFromStored({
      enabled: enabledEl.checked,
      content: contentEl.value,
      presets: savedState.presets,
      activePreset: savedState.activePreset,
    });
    savedState = state;
    try {
      chrome.storage.local.set({ [KEY]: state }, () => {
        const err = chrome.runtime && chrome.runtime.lastError;
        if (err) flash("Could not save: " + err.message, true);
      });
    } catch (_) {
      flash("Could not save", true);
    }
    if (statusText) flash(statusText, false);
    renderMeta();
  }

  function apply(raw, fromStorage) {
    const state = autoJbFromStored(raw);
    savedState = state;
    enabledEl.checked = state.enabled;
    if (!fromStorage || document.activeElement !== contentEl) contentEl.value = state.content;
    if (!fromStorage || document.activeElement !== presetNameEl) presetNameEl.value = state.activePreset || "";
    renderPresets();
    renderMeta();
  }

  function disarmClear() {
    clearArmed = false;
    clearTimeout(clearTimer);
    clearTimer = null;
    setText(clearBtn, "Clear instructions");
  }

  function disarmDelete() {
    deleteArmed = false;
    clearTimeout(deleteTimer);
    deleteTimer = null;
    setText(deletePresetBtn, "Delete preset");
  }

  function savePreset() {
    const name = String(presetNameEl.value || "").trim().slice(0, AUTO_JB_PRESET_NAME_MAX);
    if (!name) {
      flash("Enter a preset name", true);
      presetNameEl.focus();
      return;
    }
    if (!contentEl.value.trim()) {
      flash("Paste instructions first", true);
      contentEl.focus();
      return;
    }
    disarmDelete();
    presetNameEl.value = name;
    const providers = providersEl
      ? [...providersEl.querySelectorAll('input[type="checkbox"]')].filter((el) => el.checked).map((el) => el.value)
      : [];
    savedState = {
      ...savedState,
      presets: upsertAutoJbPreset(savedState.presets, name, contentEl.value, providers),
      activePreset: name,
    };
    enabledEl.checked = true;
    persist(`Saved preset "${name}"`);
    renderPresets();
  }

  function deletePreset() {
    const name = savedState.activePreset;
    if (!name) return;
    if (!deleteArmed) {
      deleteArmed = true;
      setText(deletePresetBtn, "Click again to delete");
      deleteTimer = setTimeout(disarmDelete, 3000);
      return;
    }
    disarmDelete();
    savedState = {
      ...savedState,
      presets: removeAutoJbPreset(savedState.presets, name),
      activePreset: "",
    };
    presetNameEl.value = "";
    persist("Preset deleted");
    renderPresets();
    try {
      const p = chrome.runtime.sendMessage({ type: "zs-auto-jb-delete-preset", name });
      if (p && typeof p.catch === "function") p.catch(() => { });
    } catch (_) { }
  }

  enabledEl.addEventListener("change", () => persist("Saved"));
  presetEl.addEventListener("change", () => {
    const name = presetEl.value;
    disarmDelete();
    if (!name) {
      savedState = { ...savedState, activePreset: "" };
      presetNameEl.value = "";
      persist("Saved");
      renderPresets();
      return;
    }
    const preset = savedState.presets.find((p) => p.name === name);
    if (!preset) {
      savedState = { ...savedState, activePreset: "" };
      presetNameEl.value = "";
      persist("Saved");
      renderPresets();
      return;
    }
    contentEl.value = preset.content;
    presetNameEl.value = preset.name;
    enabledEl.checked = true;
    savedState = { ...savedState, activePreset: preset.name };
    disarmClear();
    persist(`Loaded "${preset.name}"`);
    renderPresets();
  });
  contentEl.addEventListener("input", () => {
    disarmClear();
    const active = savedState.presets.find((p) => p.name === savedState.activePreset);
    if (active && contentEl.value !== active.content) {
      savedState = { ...savedState, activePreset: "" };
      renderPresets();
    }
    renderMeta();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persist("Saved"), 450);
  });
  contentEl.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      persist("Saved");
    }
  });
  presetNameEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      savePreset();
    }
  });
  savePresetBtn.addEventListener("click", savePreset);
  deletePresetBtn.addEventListener("click", deletePreset);
  saveBtn.addEventListener("click", () => persist("Saved"));
  importBtn.addEventListener("click", () => fileEl.click());
  fileEl.addEventListener("change", () => {
    const file = fileEl.files && fileEl.files[0];
    fileEl.value = "";
    if (!file) return;
    const applyImport = (text) => {
      contentEl.value = String(text || "").replace(/^\uFEFF/, "").slice(0, AUTO_JB_MAX_CHARS);
      enabledEl.checked = true;
      savedState = { ...savedState, activePreset: "" };
      presetNameEl.value = "";
      disarmClear();
      persist(`Imported ${file.name || "file"}`);
      renderPresets();
    };
    if (typeof file.text === "function") {
      file.text().then(applyImport, () => flash("Could not read that file", true));
    } else {
      const reader = new FileReader();
      reader.onload = () => applyImport(reader.result);
      reader.onerror = () => flash("Could not read that file", true);
      reader.readAsText(file);
    }
  });
  clearBtn.addEventListener("click", () => {
    if (!clearArmed) {
      clearArmed = true;
      setText(clearBtn, "Click again to clear");
      clearTimer = setTimeout(disarmClear, 3000);
      return;
    }
    disarmClear();
    contentEl.value = "";
    savedState = { ...savedState, activePreset: "" };
    presetNameEl.value = "";
    renderMeta();
    persist("Cleared");
    renderPresets();
  });

  try {
    chrome.storage.local.get(KEY, (r) => apply(r && r[KEY], false));
    if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes[KEY]) return;
        const next = autoJbFromStored(changes[KEY].newValue);
        if (
          next.enabled === savedState.enabled &&
          next.content === savedState.content &&
          next.activePreset === savedState.activePreset &&
          JSON.stringify(next.presets) === JSON.stringify(savedState.presets)
        ) return;
        apply(next, true);
      });
    }
  } catch (_) {
    renderPresets();
    renderMeta();
  }
})();

// ── start ──────────────────────────────────────────────────────────────────
for (const btn of document.querySelectorAll("button")) {
  if (btn.querySelector(".label")) baseLabel(btn);
}
try {
  const savedTab = localStorage.getItem(TAB_KEY);
  showTab(TABS.includes(savedTab) ? savedTab : "home", false);
} catch (_) {
  showTab("home", false);
}
let pollTimer = null;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = null;
  const delay = pollDelay(IS_PANEL, document.hidden);
  if (delay) pollTimer = setTimeout(() => { refresh(); schedulePoll(); }, delay);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
  schedulePoll();
});
refresh();
schedulePoll();
