// SPDX-License-Identifier: GPL-3.0-or-later
// Snapgent standalone app - main process.
// Runs the canonical Snapgent bridge spine (bridge.py or packaged bridge.exe)
// with an ephemeral per-launch auth token rather than duplicating bridge/MCP code.
const { app, BrowserWindow, BrowserView, ipcMain, dialog, session } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const net = require("net");
const path = require("path");
const fs = require("fs");

const START_URL = "https://claude.ai/";
const TOP_BAR_H = 44;
const APP_VERSION = "0.2.0";

// Never let the renderer be throttled when the window is minimised or covered.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-background-timer-throttling");

let win = null;
let view = null; // the AI site

// ---------------------------------------------------------------- data dir
const DATA_DIR = path.join(app.getPath("userData"), "snapgent-data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const STORE_FILE = path.join(DATA_DIR, "storage.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf-8");
  fs.renameSync(tmp, tmp.slice(0, -4));
}

let store = readJson(STORE_FILE, {});
let history = readJson(HISTORY_FILE, []);
let workspace = store.__workspace || "";

function logLine(m) {
  try { fs.appendFileSync(path.join(DATA_DIR, "app.log"), new Date().toISOString() + " " + m + "\n"); } catch {}
}

// Crash diagnostics: everything below is written to snapgent-data/app.log
process.on("uncaughtException", (e) => logLine("uncaughtException: " + ((e && e.stack) || e)));
process.on("unhandledRejection", (e) => logLine("unhandledRejection: " + ((e && e.stack) || e)));
app.on("render-process-gone", (_e, wc, d) => logLine("render-process-gone: " + JSON.stringify(d) + " url=" + (wc && !wc.isDestroyed() ? wc.getURL() : "?")));
app.on("child-process-gone", (_e, d) => logLine("child-process-gone: " + JSON.stringify(d)));

// ---------------------------------------------------------------- canonical bridge client
const EPHEMERAL_TOKEN = crypto.randomBytes(24).toString("base64url");
const EPHEMERAL_APPROVER_TOKEN = crypto.randomBytes(24).toString("base64url");
const WS_SUBPROTOCOL = "snapgent.v1";
const activeApprovals = new Set();
let bridgeProc = null;
let bridgePort = null;
let bridgeWs = null;
let bridgeConnected = false;
let bridgeMcpAlive = false;
let bridgeCatalog = [];
let bridgeServers = [];
let nextReqId = 1;
const pendingReqs = new Map();

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 17623;
      srv.close(() => resolve(port));
    });
  });
}

function resolveBridgeLaunch() {
  const packagedExe = path.join(process.resourcesPath || "", "bin", "bridge.exe");
  if (fs.existsSync(packagedExe)) return { command: packagedExe, args: [], cwd: path.dirname(packagedExe) };
  const devRoot = path.resolve(__dirname, "..", "..");
  const devBridgePy = path.join(devRoot, "bridge.py");
  if (fs.existsSync(devBridgePy)) {
    const pyCmd = process.platform === "win32" ? "python" : "python3";
    return { command: pyCmd, args: [devBridgePy], cwd: devRoot };
  }
  return null;
}

function statusObj() {
  return {
    type: "zs-status",
    connected: bridgeConnected,
    mcpAlive: bridgeMcpAlive,
    bridgeVersion: APP_VERSION,
    studio: null,
    studioApp: null,
    studioProc: null,
    tools: bridgeCatalog.length,
    servers: bridgeServers,
  };
}

function broadcastStatus() {
  if (view && !view.webContents.isDestroyed()) view.webContents.send("zs:push", statusObj());
}

function sendBridgeRequest(payload, timeoutMs = 120000) {
  return new Promise((resolve) => {
    if (!bridgeWs || bridgeWs.readyState !== 1) {
      resolve({ ok: false, kind: "disconnected", sent: false, error: "Canonical bridge not connected." });
      return;
    }
    const id = nextReqId++;
    const timer = setTimeout(() => {
      pendingReqs.delete(id);
      resolve({ ok: false, kind: "timeout", error: "Bridge request timed out." });
    }, timeoutMs);
    pendingReqs.set(id, { resolve, timer });
    try {
      bridgeWs.send(JSON.stringify({ ...payload, id }));
    } catch (e) {
      clearTimeout(timer);
      pendingReqs.delete(id);
      resolve({ ok: false, kind: "disconnected", sent: false, error: String(e) });
    }
  });
}

function connectBridgeWs(port) {
  if (typeof WebSocket !== "function") {
    logLine("WebSocket global unavailable in this Electron runtime.");
    return;
  }
  const url = `ws://127.0.0.1:${port}`;
  const ws = new WebSocket(url, [WS_SUBPROTOCOL, `snapgent-auth.${EPHEMERAL_APPROVER_TOKEN}`]);
  bridgeWs = ws;

  ws.addEventListener("open", () => {
    bridgeConnected = true;
    try {
      ws.send(JSON.stringify({
        type: "client_hello",
        client_type: "snapgent-app",
        client_version: APP_VERSION,
        focused: Boolean(win && !win.isDestroyed() && win.isFocused()),
      }));
    } catch {}
    broadcastStatus();
  });

  ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data || "{}")); } catch { return; }
    if (msg.type === "connected" || msg.type === "tools" || msg.type === "mcp_status") {
      bridgeMcpAlive = Boolean(msg.mcp_alive ?? msg.alive);
      if (Array.isArray(msg.tools)) bridgeCatalog = msg.tools;
      if (Array.isArray(msg.servers)) bridgeServers = msg.servers;
      broadcastStatus();
    } else if (msg.type === "approval_request" && msg.approval_id) {
      activeApprovals.add(msg.approval_id);
      const targetWin = win && !win.isDestroyed() ? win : undefined;
      dialog.showMessageBox(targetWin, {
        type: "warning",
        buttons: ["Deny", "Approve"],
        defaultId: 0,
        cancelId: 0,
        title: "Sub-In Connect Security Approval",
        message: `Allow ${msg.server || "mcp"}/${msg.tool || "tool"}?`,
        detail: `${msg.reason || "High-impact action requires approval."}\n\nArguments:\n${msg.arguments_preview || "{}"}`,
      }).then((choice) => {
        if (!activeApprovals.delete(msg.approval_id)) return;
        if (bridgeWs && bridgeWs.readyState === 1) {
          bridgeWs.send(JSON.stringify({
            type: "approval_decision",
            approval_id: msg.approval_id,
            args_hash: msg.args_hash || "",
            approved: choice.response === 1,
          }));
        }
      }).catch(() => {
        activeApprovals.delete(msg.approval_id);
      });
    } else if (msg.type === "approval_resolved" && msg.approval_id) {
      activeApprovals.delete(msg.approval_id);
    }
    if (msg.id != null && pendingReqs.has(msg.id)) {
      const entry = pendingReqs.get(msg.id);
      pendingReqs.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  ws.addEventListener("close", () => {
    if (bridgeWs === ws) bridgeWs = null;
    bridgeConnected = false;
    bridgeMcpAlive = false;
    for (const [, entry] of pendingReqs) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, kind: "disconnected", error: "Bridge connection closed." });
    }
    pendingReqs.clear();
    broadcastStatus();
    if (bridgeProc && bridgeProc.exitCode === null) {
      setTimeout(() => connectBridgeWs(port), 1200);
    }
  });
}

async function startCanonicalBridge() {
  stopCanonicalBridge();
  const launch = resolveBridgeLaunch();
  if (!launch) {
    logLine("Could not locate canonical bridge.py or packaged bridge.exe.");
    return;
  }
  bridgePort = await findFreePort();
  const gwPort = await findFreePort();
  const env = {
    ...process.env,
    ZS_BRIDGE_PORT: String(bridgePort),
    ZS_GATEWAY_PORT: String(gwPort),
    SNAPGENT_AUTH_TOKEN: EPHEMERAL_TOKEN,
    SNAPGENT_APPROVER_TOKEN: EPHEMERAL_APPROVER_TOKEN,
    ...(workspace ? { ZS_WORKSPACE: workspace } : {}),
  };
  bridgeProc = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  bridgeProc.stdout.on("data", (d) => logLine("[bridge] " + String(d).trim().slice(0, 500)));
  bridgeProc.stderr.on("data", (d) => logLine("[bridge:err] " + String(d).trim().slice(0, 500)));
  bridgeProc.on("exit", (code) => {
    logLine(`Canonical bridge exited (${code})`);
    bridgeConnected = false;
    broadcastStatus();
  });
  setTimeout(() => connectBridgeWs(bridgePort), 600);
}

function stopCanonicalBridge() {
  if (bridgeWs) {
    try { bridgeWs.close(); } catch {}
    bridgeWs = null;
  }
  if (bridgeProc && bridgeProc.exitCode === null) {
    try { bridgeProc.kill(); } catch {}
  }
  bridgeProc = null;
}

// Same message contract as extension background.js
async function handleRuntimeMessage(msg) {
  switch (msg.type) {
    case "status": return statusObj();
    case "ping": return sendBridgeRequest({ type: "ping" }, 6000);
    case "list_tools": return { ok: true, tools: bridgeCatalog };
    case "call_tool": return sendBridgeRequest({
      type: "call_tool",
      name: msg.name,
      arguments: msg.arguments || {},
      timeout: msg.timeout || 120000,
      server: msg.server || "vscode",
    }, (msg.timeout || 120000) + 70000);
    case "restart_mcp": return sendBridgeRequest({ type: "restart_mcp" }, 30000);
    case "reconnect":
      if (bridgePort) connectBridgeWs(bridgePort);
      return { ok: true };
    default: return { ok: false, error: "unknown message" };
  }
}

// Only the main frame of an allow-listed provider host may talk to the bridge.
const PROVIDER_HOSTS = new Set([
  "chat.deepseek.com", "chatgpt.com", "chat.openai.com", "claude.ai", "gemini.google.com",
  "www.google.com", "www.kimi.ai", "kimi.ai", "chat.z.ai", "chat.qwen.ai", "coder.qwen.ai", "arena.ai",
  "www.meta.ai", "meta.ai", "ptero.pro", "grok.com", "chat.mistral.ai",
]);
const HOST_TO_PROVIDER = {
  "chat.deepseek.com": "deepseek",
  "chatgpt.com": "chatgpt",
  "chat.openai.com": "chatgpt",
  "claude.ai": "claude",
  "gemini.google.com": "gemini",
  "www.google.com": "aimode",
  "www.kimi.ai": "kimi",
  "kimi.ai": "kimi",
  "chat.z.ai": "glm",
  "chat.qwen.ai": "qwen",
  "coder.qwen.ai": "qwen-coder",
  "arena.ai": "arena",
  "www.meta.ai": "meta",
  "meta.ai": "meta",
  "ptero.pro": "ptero",
  "grok.com": "grok",
  "chat.mistral.ai": "mistral",
};
const MAIN_WORLD = {
  "chatgpt.com": "chatgpt-cm",
  "chat.openai.com": "chatgpt-cm",
  "chat.qwen.ai": "qwen-net",
};

function isAllowedProviderUrl(urlObj) {
  if (urlObj.protocol !== "https:" || !PROVIDER_HOSTS.has(urlObj.hostname)) return false;
  if (urlObj.hostname === "www.google.com") {
    if (/^\/ai(?:mode)?\/?$/i.test(urlObj.pathname)) return true;
    return urlObj.pathname === "/search" && urlObj.searchParams.get("udm") === "50";
  }
  return true;
}

function resolveExtensionRoot() {
  const staged = path.join(__dirname, "..", "extension");
  if (fs.existsSync(path.join(staged, "core", "main.js"))) return staged;
  const canonical = path.resolve(__dirname, "..", "..", "snapgent-extension");
  if (fs.existsSync(path.join(canonical, "core", "main.js"))) return canonical;
  return staged;
}
const EXTENSION_DIR = resolveExtensionRoot();

function readExtFile(rel) {
  try { return fs.readFileSync(path.join(EXTENSION_DIR, rel), "utf-8"); } catch { return null; }
}

function trustedSender(e) {
  try {
    if (!view || e.sender !== view.webContents) return false;
    if (e.senderFrame && e.senderFrame !== view.webContents.mainFrame) return false;
    const u = new URL(e.senderFrame ? e.senderFrame.url : view.webContents.getURL());
    return isAllowedProviderUrl(u);
  } catch { return false; }
}
const ALLOWED_RUNTIME = new Set(["status", "ping", "list_tools", "call_tool", "restart_mcp", "reconnect"]);

ipcMain.handle("zs:get-extension-bundle", (e) => {
  if (!trustedSender(e)) return null;
  let host = "";
  try {
    const u = new URL(e.senderFrame ? e.senderFrame.url : view.webContents.getURL());
    host = u.hostname;
  } catch { return null; }
  const provider = HOST_TO_PROVIDER[host];
  if (!provider) return null;
  const css = readExtFile("overlay.css") || "";
  const mainWorldScripts = [];
  const mainName = MAIN_WORLD[host];
  if (mainName) {
    const rel = `providers/${mainName}.js`;
    const code = readExtFile(rel);
    if (code) mainWorldScripts.push({ rel, code });
  }
  const isolatedOrder = [
    "core/config.js",
    "core/antislop-data.js",
    "core/parser.js",
    "core/guard.js",
    "core/handoff.js",
    `providers/${provider}.js`,
    "core/main.js",
  ];
  const isolatedScripts = [];
  for (const rel of isolatedOrder) {
    const code = readExtFile(rel);
    if (!code) {
      logLine(`missing extension script ${rel} under ${EXTENSION_DIR}`);
      return null;
    }
    isolatedScripts.push({ rel, code });
  }
  return { provider, css, mainWorldScripts, isolatedScripts };
});

ipcMain.handle("zs:runtime", (e, msg) => {
  if (!trustedSender(e)) return { ok: false, error: "untrusted sender" };
  if (!msg || typeof msg !== "object" || !ALLOWED_RUNTIME.has(msg.type)) return { ok: false, error: "message not allowed" };
  if (msg.type === "call_tool") {
    if (typeof msg.name !== "string" || (msg.server && msg.server !== "vscode")) return { ok: false, error: "tool not allowed" };
    msg = { ...msg, server: "vscode" };
  }
  return handleRuntimeMessage(msg);
});
ipcMain.handle("zs:storage-get", (e, keys) => {
  if (!trustedSender(e)) return {};
  if (keys == null) return Object.fromEntries(Object.entries(store).filter(([k]) => !k.startsWith("__")));
  const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
  const out = {};
  for (const k of list) if (!String(k).startsWith("__") && k in store) out[k] = store[k];
  return out;
});
ipcMain.handle("zs:storage-set", (e, items) => {
  if (!trustedSender(e)) return false;
  if (!items || typeof items !== "object") return false;
  for (const [k, v] of Object.entries(items)) {
    if (k.startsWith("__")) continue;
    store[k] = v;
  }
  writeJson(STORE_FILE, store);
  return true;
});

// ---------------------------------------------------------------- history / toolbar
function addHistory(url, title) {
  if (!/^https?:/.test(url)) return;
  history = history.filter((h) => h.url !== url);
  history.unshift({ url, title: title || url, at: Date.now() });
  history = history.slice(0, 500);
  writeJson(HISTORY_FILE, history);
  if (win && !win.isDestroyed()) win.webContents.send("app:history", history);
}
ipcMain.handle("app:get-history", () => history);
ipcMain.handle("app:clear-history", () => { history = []; writeJson(HISTORY_FILE, history); return true; });
ipcMain.handle("app:navigate", (_e, url) => { if (view && /^https?:\/\//i.test(String(url))) view.webContents.loadURL(url); });
ipcMain.handle("app:back", () => { if (view && view.webContents.canGoBack()) view.webContents.goBack(); });
ipcMain.handle("app:forward", () => { if (view && view.webContents.canGoForward()) view.webContents.goForward(); });
ipcMain.handle("app:reload", () => { if (view) view.webContents.reload(); });
ipcMain.handle("app:get-workspace", () => workspace);
ipcMain.handle("app:pick-workspace", async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openDirectory"], title: "Choose the project folder" });
  if (r.canceled || !r.filePaths[0]) return workspace;
  workspace = r.filePaths[0];
  store.__workspace = workspace; writeJson(STORE_FILE, store);
  await startCanonicalBridge();
  win.webContents.send("app:workspace", workspace);
  return workspace;
});

// ---------------------------------------------------------------- window
function layout() {
  if (!win || !view) return;
  const [w, h] = win.getContentSize();
  view.setBounds({ x: 0, y: TOP_BAR_H, width: w, height: Math.max(0, h - TOP_BAR_H) });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, title: "Sub-In Connect",
    webPreferences: { preload: path.join(__dirname, "toolbar-preload.js"), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, "toolbar.html"));

  view = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      partition: "persist:snapgent", // dedicated profile: logins stay inside the app
    },
  });
  win.setBrowserView(view);
  layout();
  win.on("resize", layout);
  const sendFocusState = (focused) => {
    if (bridgeWs && bridgeWs.readyState === 1) {
      try {
        bridgeWs.send(JSON.stringify({
          type: "client_hello",
          client_type: "snapgent-app",
          client_version: APP_VERSION,
          focused,
        }));
      } catch {}
    }
  };
  win.on("focus", () => sendFocusState(true));
  win.on("blur", () => sendFocusState(false));
  win.on("closed", () => { win = null; view = null; });

  view.webContents.on("did-navigate", (_e, url) => {
    addHistory(url, view.webContents.getTitle());
    store.__lastUrl = url; writeJson(STORE_FILE, store);
    if (win) win.webContents.send("app:url", url);
  });
  view.webContents.on("did-navigate-in-page", (_e, url) => { if (win) win.webContents.send("app:url", url); });
  view.webContents.on("page-title-updated", (_e, title) => addHistory(view.webContents.getURL(), title));
  view.webContents.setWindowOpenHandler(({ url }) => {
    let host = "";
    try { host = new URL(url).hostname; } catch {}
    if (host === "accounts.google.com") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 500, height: 680, parent: win, title: "Sign in",
          webPreferences: { partition: "persist:snapgent", contextIsolation: true, nodeIntegration: false },
        },
      };
    }
    if (/^https?:\/\//i.test(url)) view.webContents.loadURL(url);
    return { action: "deny" };
  });

  const ua = view.webContents.getUserAgent().replace(/\sElectron\/\S+/, "").replace(/\ssnapgent-app\/\S+/, "");
  view.webContents.setUserAgent(ua);
  session.fromPartition("persist:snapgent").setUserAgent(ua);

  let startUrl = START_URL;
  try {
    const u = new URL(store.__lastUrl || "");
    if (u.protocol === "https:" && PROVIDER_HOSTS.has(u.hostname)) startUrl = u.href;
  } catch {}
  view.webContents.loadURL(startUrl);
}

app.whenReady().then(() => {
  createWindow();
  startCanonicalBridge();
});

app.on("before-quit", () => { stopCanonicalBridge(); });
app.on("window-all-closed", () => app.quit());
