const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const STATE_DIR = path.join(os.homedir(), '.snapgent');
const STATE_FILE = path.join(STATE_DIR, 'active-workspace.json');
const WORKSPACES_DIR = path.join(STATE_DIR, 'workspaces');
const DIAGNOSTICS_FILE = path.join(STATE_DIR, 'diagnostics.json');
const AUTH_TOKEN_FILE = path.join(STATE_DIR, 'auth-token');
const APPROVER_TOKEN_FILE = path.join(STATE_DIR, 'approver-token');
const WS_SUBPROTOCOL = 'snapgent.v1';
const COMPANION_VERSION = '0.5.0';
const MAX_LOGS = 80;
const MAX_DIAGNOSTICS = 200;

function readBridgeAuthToken(tokenFile = AUTH_TOKEN_FILE) {
  const envTok = String(process.env.SNAPGENT_AUTH_TOKEN || '').trim();
  if (envTok) {
    return envTok;
  }
  try {
    if (fs.existsSync(tokenFile)) {
      const tok = fs.readFileSync(tokenFile, 'utf8').trim();
      if (tok) return tok;
    }
  } catch {
    // Ignore read errors
  }
  return '';
}

function readBridgeApproverToken(approverFile = APPROVER_TOKEN_FILE, fallbackFile = AUTH_TOKEN_FILE) {
  const envTok = String(process.env.SNAPGENT_APPROVER_TOKEN || '').trim();
  if (envTok) {
    return envTok;
  }
  try {
    if (fs.existsSync(approverFile)) {
      const tok = fs.readFileSync(approverFile, 'utf8').trim();
      if (tok) return tok;
    }
  } catch {
    // Ignore read errors
  }
  return readBridgeAuthToken(fallbackFile);
}

function buildBridgeWsUrl(port) {
  // Never pass tokens in WebSocket query strings; credentials use Sec-WebSocket-Protocol.
  return `ws://127.0.0.1:${port}`;
}

function buildBridgeWsSubprotocols(token) {
  const cleaned = typeof token === 'string' ? token.trim() : '';
  if (!cleaned) {
    return [WS_SUBPROTOCOL];
  }
  if (/^[A-Za-z0-9._-]+$/.test(cleaned)) {
    return [WS_SUBPROTOCOL, `snapgent-auth.${cleaned}`];
  }
  const encoded = Buffer.from(cleaned, 'utf8').toString('base64url');
  return [WS_SUBPROTOCOL, `snapgent-auth-b64.${encoded}`];
}

let statusBarItem = null;
let sidebarProvider = null;
let socket = null;
let reconnectTimer = null;
let failedConnects = 0;
let workspaceSyncTimer = null;
let diagnosticsSyncTimer = null;
let isDisposing = false;
let snapgentTerminal = null;

const MAX_RUNS = 15;

let bridgeState = {
  connected: false,
  connecting: false,
  canApprove: false,
  authHalted: false,
  busy: false,
  busyText: '',
  bridgeVersion: null,
  servers: [],
  tools: [],
  toolCount: 0,
  activeTasks: [],
  recentRuns: [],
  pendingApprovals: [],
  lastSyncAt: null,
  logs: [],
};

function addLog(level, message) {
  const now = new Date();
  const time = now.toTimeString().slice(0, 8);
  bridgeState.logs.unshift({ time, level, message });
  if (bridgeState.logs.length > MAX_LOGS) {
    bridgeState.logs.length = MAX_LOGS;
  }
  pushSidebarState();
}

function detectIdeId() {
  const appName = String(vscode.env.appName || '').toLowerCase();
  return appName.includes('antigravity') ? 'antigravity' : 'vscode';
}

function getPrimaryWorkspacePath() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  return folders[0].uri.fsPath;
}

function getBridgePort() {
  const config = vscode.workspace.getConfiguration('snapgent');
  const port = Number(config.get('bridgePort', 17613));
  return Number.isFinite(port) && port > 0 ? port : 17613;
}

function listWorkspaceSkills() {
  const workspacePath = getPrimaryWorkspacePath();
  if (!workspacePath) {
    return [];
  }
  const skillsRoot = path.join(workspacePath, '.snapgent', 'skills');
  if (!fs.existsSync(skillsRoot)) {
    return [];
  }
  try {
    const entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    const skills = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const skillFile = path.join(skillsRoot, entry.name, 'SKILL.md');
      if (fs.existsSync(skillFile)) {
        skills.push({
          name: entry.name,
          file: skillFile,
        });
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function normalizeToolList(rawTools) {
  if (!Array.isArray(rawTools)) {
    return [];
  }
  return rawTools
    .map((item) => {
      if (typeof item === 'string') {
        return { name: item, description: '' };
      }
      if (item && typeof item === 'object') {
        return {
          name: String(item.name || item.id || ''),
          description: String(item.description || ''),
        };
      }
      return null;
    })
    .filter((t) => t && t.name);
}

function pushSidebarState() {
  if (!sidebarProvider) {
    return;
  }
  sidebarProvider.postState({
    ide: detectIdeId(),
    port: getBridgePort(),
    workspace: getPrimaryWorkspacePath(),
    connected: bridgeState.connected,
    connecting: bridgeState.connecting,
    canApprove: bridgeState.canApprove,
    authHalted: bridgeState.authHalted,
    busy: bridgeState.busy,
    busyText: bridgeState.busyText,
    bridgeVersion: bridgeState.bridgeVersion,
    servers: bridgeState.servers,
    tools: bridgeState.tools,
    toolCount: bridgeState.toolCount,
    activeTasks: bridgeState.activeTasks,
    recentRuns: bridgeState.recentRuns,
    pendingApprovals: bridgeState.pendingApprovals,
    skills: listWorkspaceSkills(),
    lastSyncAt: bridgeState.lastSyncAt,
    logs: bridgeState.logs,
  });
}

function setBusy(busy, busyText = '') {
  bridgeState.busy = busy;
  bridgeState.busyText = busyText;
  updateStatusBar();
  pushSidebarState();
}

function getActiveEditorContext() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    return null;
  }
  const doc = editor.document;
  const sel = editor.selection;
  return {
    file: doc.uri.fsPath,
    relative_path: vscode.workspace.asRelativePath(doc.uri, false),
    language: doc.languageId || '',
    line: sel.active.line + 1,
    column: sel.active.character + 1,
    selection: {
      start_line: sel.start.line + 1,
      start_column: sel.start.character + 1,
      end_line: sel.end.line + 1,
      end_column: sel.end.character + 1,
      is_empty: sel.isEmpty,
    },
  };
}

function scheduleWorkspaceSync(delayMs = 250) {
  if (isDisposing) {
    return;
  }
  if (workspaceSyncTimer) {
    clearTimeout(workspaceSyncTimer);
  }
  workspaceSyncTimer = setTimeout(() => {
    workspaceSyncTimer = null;
    syncActiveWorkspace(true);
  }, delayMs);
}

function severityLabel(severity) {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'unknown';
  }
}

function collectDiagnostics() {
  const all = vscode.languages.getDiagnostics();
  const items = [];
  let errors = 0;
  let warnings = 0;

  for (const [uri, diags] of all) {
    if (!Array.isArray(diags) || diags.length === 0) {
      continue;
    }
    const relPath = vscode.workspace.asRelativePath(uri, false);
    for (const d of diags) {
      const sev = severityLabel(d.severity);
      if (sev === 'error') errors += 1;
      if (sev === 'warning') warnings += 1;
      if (items.length < MAX_DIAGNOSTICS) {
        items.push({
          file: relPath,
          abs_path: uri.fsPath,
          severity: sev,
          message: String(d.message || ''),
          source: d.source ? String(d.source) : '',
          code: d.code && typeof d.code === 'object' ? String(d.code.value || '') : String(d.code || ''),
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          end_line: d.range.end.line + 1,
          end_column: d.range.end.character + 1,
        });
      }
    }
  }

  return {
    ide: detectIdeId(),
    workspace: getPrimaryWorkspacePath(),
    updated_at: Date.now(),
    summary: { errors, warnings, total: items.length },
    diagnostics: items,
  };
}

function syncDiagnostics() {
  const payload = collectDiagnostics();
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmpFile = `${DIAGNOSTICS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpFile, DIAGNOSTICS_FILE);
    return payload;
  } catch (error) {
    addLog('error', `Diagnostics sync failed: ${error.message}`);
    return payload;
  }
}

function scheduleDiagnosticsSync(delayMs = 400) {
  if (isDisposing) {
    return;
  }
  if (diagnosticsSyncTimer) {
    clearTimeout(diagnosticsSyncTimer);
  }
  diagnosticsSyncTimer = setTimeout(() => {
    diagnosticsSyncTimer = null;
    syncDiagnostics();
  }, delayMs);
}

async function copyDiagnosticsToClipboard() {
  const payload = syncDiagnostics();
  if (!payload.diagnostics.length) {
    vscode.window.showInformationMessage('Snapgent: No problems diagnostics found');
    return;
  }
  const lines = payload.diagnostics.map(
    (d) => `[${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column} ${d.message}${d.source ? ` (${d.source})` : ''}`
  );
  const text = `Problems (${payload.summary.errors} errors, ${payload.summary.warnings} warnings):\n${lines.join('\n')}`;
  await vscode.env.clipboard.writeText(text);
  addLog('info', `Copied ${payload.diagnostics.length} diagnostics`);
  vscode.window.showInformationMessage(
    `Snapgent: Copied ${payload.diagnostics.length} diagnostics (${payload.summary.errors} errors, ${payload.summary.warnings} warnings)`
  );
}

let lastHelloSignature = '';

function workspaceStateFileFor(ideId) {
  return path.join(WORKSPACES_DIR, `${ideId}.json`);
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function removeOwnedWorkspaceFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && raw.pid === process.pid) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors on shutdown
  }
}

function syncActiveWorkspace(silent = true) {
  const ideId = detectIdeId();
  const ideStateFile = workspaceStateFileFor(ideId);
  const workspacePath = getPrimaryWorkspacePath();
  if (!workspacePath) {
    removeOwnedWorkspaceFile(ideStateFile);
    removeOwnedWorkspaceFile(STATE_FILE);
    if (bridgeState.connected && lastHelloSignature !== 'none|') {
      sendClientHello();
    }
    addLog('warn', 'No open workspace folder to sync');
    if (!silent) {
      vscode.window.showWarningMessage('Snapgent: No open workspace folder to sync');
    }
    return false;
  }

  const activeEditor = getActiveEditorContext();
  const payload = {
    ide: ideId,
    workspace: workspacePath,
    active_editor: activeEditor,
    pid: process.pid,
    updated_at: Date.now(),
  };

  try {
    writeJsonAtomic(STATE_FILE, payload);
    writeJsonAtomic(ideStateFile, payload);
    bridgeState.lastSyncAt = payload.updated_at;
    const nextSig = `${workspacePath}|${activeEditor ? activeEditor.relative_path : ''}`;
    if (bridgeState.connected && nextSig !== lastHelloSignature) {
      sendClientHello();
    }
    addLog('info', `Synced workspace: ${path.basename(workspacePath)}`);
    if (!silent) {
      vscode.window.showInformationMessage(`Snapgent: Synced workspace (${path.basename(workspacePath)})`);
    }
    return true;
  } catch (error) {
    addLog('error', `Workspace sync failed: ${error.message}`);
    if (!silent) {
      vscode.window.showErrorMessage(`Snapgent: Failed to sync workspace: ${error.message}`);
    }
    return false;
  }
}

function updateStatusBar() {
  if (!statusBarItem) {
    return;
  }
  if (bridgeState.activeTasks.length > 0) {
    const active = bridgeState.activeTasks[0];
    const suffix = bridgeState.activeTasks.length > 1 ? ` (+${bridgeState.activeTasks.length - 1})` : '';
    statusBarItem.text = `$(sync~spin) Snapgent: ${active.tool}${suffix}`;
    statusBarItem.tooltip = `Running ${active.server}/${active.tool}`;
    statusBarItem.backgroundColor = undefined;
    return;
  }
  if (bridgeState.busy || bridgeState.connecting) {
    const label = bridgeState.busyText || 'Connecting';
    statusBarItem.text = `$(sync~spin) Snapgent: ${label}`;
    statusBarItem.tooltip = `SnapgentV3 Bridge (${label})`;
    statusBarItem.backgroundColor = undefined;
    return;
  }
  if (!bridgeState.connected) {
    statusBarItem.text = '$(plug) Snapgent: Offline';
    statusBarItem.tooltip = `SnapgentV3 Bridge offline on port ${getBridgePort()}`;
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    return;
  }

  const ver = bridgeState.bridgeVersion ? `v${bridgeState.bridgeVersion}` : 'Connected';
  statusBarItem.text = `$(radio-tower) Snapgent: ${ver} (${bridgeState.toolCount} tools)`;
  const serverSummary = bridgeState.servers.length
    ? bridgeState.servers.map((s) => `${s.id}: ${s.alive ? `${s.tools} tools` : 'offline'}`).join('\n')
    : 'No MCP servers reported';
  statusBarItem.tooltip = `SnapgentV3 Bridge (${ver})\n${serverSummary}`;
  statusBarItem.backgroundColor = undefined;
}

function scheduleReconnect() {
  if (isDisposing || reconnectTimer || bridgeState.authHalted) {
    return;
  }
  // Back off 5s -> 60s while handshakes keep failing (bridge down)
  // so offline retries stay quiet; terminal 401/403 halts retries completely.
  const delay = Math.min(5000 * 2 ** Math.min(failedConnects, 4), 60000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delay);
}

async function probeBridgeAuthError(port, token) {
  if (typeof fetch !== 'function') {
    return { status: 0, code: '' };
  }
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1500) : null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'GET',
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const code = res.headers && typeof res.headers.get === 'function'
      ? String(res.headers.get('X-Snapgent-Auth-Error') || '').trim()
      : '';
    return { status: res.status, code };
  } catch {
    return { status: 0, code: '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sendClientHello() {
  const workspacePath = getPrimaryWorkspacePath();
  const activeEditor = getActiveEditorContext();
  const activeFile = activeEditor ? activeEditor.relative_path : null;
  lastHelloSignature = `${workspacePath || 'none'}|${activeFile || ''}`;
  sendBridgeMessage({
    type: 'client_hello',
    client_type: detectIdeId(),
    client_version: COMPANION_VERSION,
    focused: Boolean(vscode.window.state && vscode.window.state.focused),
    workspace: workspacePath || null,
    active_file: activeFile,
  });
}

function resolveApprovalDecision(approvalId, argsHash, approved) {
  if (!approvalId) {
    return;
  }
  const idx = bridgeState.pendingApprovals.findIndex((a) => a.approval_id === approvalId);
  if (idx < 0) {
    return;
  }
  bridgeState.pendingApprovals.splice(idx, 1);
  sendBridgeMessage({
    type: 'approval_decision',
    id: `approval-${Date.now()}`,
    approval_id: approvalId,
    args_hash: argsHash || '',
    approved: Boolean(approved),
  });
  addLog(approved ? 'info' : 'warn', `${approved ? 'Approved' : 'Denied'} gated tool (${approvalId.slice(0, 8)})`);
  pushSidebarState();
}

function handleIncomingApprovalRequest(data) {
  const approvalId = String(data.approval_id || '').trim();
  if (!approvalId) {
    return;
  }
  const entry = {
    approval_id: approvalId,
    server: String(data.server || 'mcp'),
    tool: String(data.tool || 'tool'),
    category: String(data.category || 'gated'),
    reason: String(data.reason || 'High-impact action requires approval.'),
    args_hash: String(data.args_hash || ''),
    arguments_preview: String(data.arguments_preview || '{}'),
    requester: String(data.requester || 'local'),
    timeout_seconds: Number(data.timeout_seconds || 60),
  };
  bridgeState.pendingApprovals = bridgeState.pendingApprovals.filter((a) => a.approval_id !== approvalId);
  bridgeState.pendingApprovals.unshift(entry);
  addLog('warn', `Approval requested: ${entry.server}/${entry.tool} (${entry.category})`);
  pushSidebarState();

  const summary = `Snapgent approval required: ${entry.server}/${entry.tool} — ${entry.reason} | Args: ${entry.arguments_preview.slice(0, 140)}`;
  Promise.resolve(
    vscode.window.showWarningMessage(summary, 'Approve', 'Deny')
  ).then((choice) => {
    if (!choice) {
      return;
    }
    resolveApprovalDecision(approvalId, entry.args_hash, choice === 'Approve');
  }).catch(() => {});
}

function sendBridgeMessage(message) {
  if (!socket || socket.readyState !== 1) {
    return false;
  }
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function connectBridge(forceRetry = false) {
  if (isDisposing) {
    return;
  }
  if (forceRetry) {
    bridgeState.authHalted = false;
    failedConnects = 0;
  }
  if (typeof WebSocket !== 'function') {
    bridgeState.connected = false;
    bridgeState.connecting = false;
    addLog('error', 'WebSocket API unavailable in this runtime');
    updateStatusBar();
    pushSidebarState();
    return;
  }
  if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
    return;
  }

  const port = getBridgePort();
  const authToken = readBridgeApproverToken();
  const url = buildBridgeWsUrl(port);
  const subprotocols = buildBridgeWsSubprotocols(authToken);
  bridgeState.connecting = true;
  updateStatusBar();
  pushSidebarState();

  try {
    const ws = new WebSocket(url, subprotocols);
    socket = ws;

    ws.addEventListener('open', () => {
      failedConnects = 0;
      bridgeState.connected = true;
      bridgeState.connecting = false;
      bridgeState.authHalted = false;
      addLog('info', `Connected to bridge on port ${port}`);
      sendClientHello();
      updateStatusBar();
      pushSidebarState();
    });

    ws.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(String(event.data || '{}'));
        if (data.type === 'connected' || data.type === 'tools' || data.type === 'mcp_status') {
          bridgeState.connected = true;
          bridgeState.connecting = false;
          if (typeof data.can_approve === 'boolean') {
            bridgeState.canApprove = data.can_approve;
          }
          if (Array.isArray(data.pending_approvals)) {
            bridgeState.pendingApprovals = data.pending_approvals;
          }
          if (data.bridge_version) {
            bridgeState.bridgeVersion = data.bridge_version;
          }
          if (Array.isArray(data.servers)) {
            bridgeState.servers = data.servers;
          }
          if (Array.isArray(data.tools)) {
            bridgeState.tools = normalizeToolList(data.tools);
            bridgeState.toolCount = bridgeState.tools.length;
          }
          addLog('info', `Update (${data.type}): ${bridgeState.toolCount} tools, ${bridgeState.servers.length} servers`);
          updateStatusBar();
          pushSidebarState();
        } else if (data.type === 'client_hello_ack') {
          if (typeof data.can_approve === 'boolean') {
            bridgeState.canApprove = data.can_approve;
          }
          if (Array.isArray(data.pending_approvals)) {
            bridgeState.pendingApprovals = data.pending_approvals;
          }
          pushSidebarState();
        } else if (data.type === 'approval_request') {
          handleIncomingApprovalRequest(data);
        } else if (data.type === 'approval_resolved') {
          const aid = String(data.approval_id || '');
          const before = bridgeState.pendingApprovals.length;
          bridgeState.pendingApprovals = bridgeState.pendingApprovals.filter((a) => a.approval_id !== aid);
          if (before !== bridgeState.pendingApprovals.length) {
            addLog('info', `Approval ${aid.slice(0, 8)} ${data.approved ? 'approved' : (data.reason || 'denied')} by ${data.resolved_by || 'ui'}`);
            pushSidebarState();
          }
        } else if (data.type === 'tool_progress') {
          const taskId = String(data.id || `${data.tool || 'tool'}-${Date.now()}`);
          const toolName = String(data.tool || data.name || 'unknown');
          const serverName = String(data.server || 'mcp');
          const nowTime = new Date().toTimeString().slice(0, 8);
          if (data.phase === 'start') {
            bridgeState.activeTasks = bridgeState.activeTasks.filter((t) => t.id !== taskId);
            bridgeState.activeTasks.unshift({ id: taskId, tool: toolName, server: serverName, time: nowTime });
            addLog('info', `Running ${serverName}/${toolName}`);
          } else if (data.phase === 'end') {
            bridgeState.activeTasks = bridgeState.activeTasks.filter((t) => t.id !== taskId);
            const ok = Boolean(data.ok);
            const durationMs = Number.isFinite(Number(data.duration_ms)) ? Number(data.duration_ms) : 0;
            bridgeState.recentRuns.unshift({
              id: taskId,
              tool: toolName,
              server: serverName,
              ok,
              durationMs,
              time: nowTime,
            });
            if (bridgeState.recentRuns.length > MAX_RUNS) {
              bridgeState.recentRuns.length = MAX_RUNS;
            }
            addLog(ok ? 'info' : 'error', `${ok ? 'Done' : 'Failed'} ${serverName}/${toolName} (${durationMs}ms)`);
          }
          updateStatusBar();
          pushSidebarState();
        } else if (data.type === 'tool_approval_required') {
          addLog('warn', `Approval required for gated tool: ${data.server || 'mcp'}/${data.tool || data.name || 'unknown'}`);
          pushSidebarState();
        } else if (data.type === 'run_terminal' && typeof data.command === 'string' && data.command.trim()) {
          const cmd = data.command.trim();
          const cwd = data.cwd || getPrimaryWorkspacePath();
          vscode.window.showWarningMessage(
            `Snapgent Bridge requests running command in Integrated Terminal:\n${cmd}`,
            { modal: true },
            'Run Command',
            'Cancel'
          ).then((choice) => {
            if (choice === 'Run Command') {
              runCommandInTerminal(cmd, cwd);
            } else {
              addLog('warn', `Declined bridge terminal command: ${cmd}`);
            }
          });
        }
      } catch {
        // Ignore malformed frames
      }
    });

    ws.addEventListener('close', () => {
      if (socket === ws) {
        socket = null;
      }
      const wasConnected = bridgeState.connected;
      bridgeState.connected = false;
      bridgeState.connecting = false;
      bridgeState.canApprove = false;
      bridgeState.activeTasks = [];
      bridgeState.pendingApprovals = [];
      if (wasConnected) {
        addLog('warn', 'Bridge closed; retry scheduled in 5s');
        updateStatusBar();
        pushSidebarState();
        scheduleReconnect();
        return;
      }
      failedConnects += 1;
      probeBridgeAuthError(port, authToken).then((probe) => {
        if (probe.status === 401 || probe.status === 403) {
          const freshToken = readBridgeApproverToken();
          if (freshToken && freshToken !== authToken) {
            failedConnects = 0;
            connectBridge();
            return;
          }
          bridgeState.authHalted = true;
          addLog(
            'error',
            `Bridge rejected connection (${probe.status} ${probe.code || 'auth'}). Check ~/.snapgent/approver-token and click Refresh bridge.`
          );
          updateStatusBar();
          pushSidebarState();
          return;
        }
        if (failedConnects === 1 && !authToken) {
          addLog('warn', 'No bridge token found (~/.snapgent/approver-token); start the bridge once to create it');
        }
        updateStatusBar();
        pushSidebarState();
        scheduleReconnect();
      });
    });

    ws.addEventListener('error', () => {
      bridgeState.connected = false;
      bridgeState.connecting = false;
      updateStatusBar();
      pushSidebarState();
    });
  } catch (error) {
    bridgeState.connected = false;
    bridgeState.connecting = false;
    addLog('error', `Connect error: ${error.message}`);
    updateStatusBar();
    pushSidebarState();
    scheduleReconnect();
  }
}

async function runWithProgress(title, task) {
  setBusy(true, title);
  try {
    return await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Snapgent: ${title}`,
        cancellable: false,
      },
      async () => task()
    );
  } finally {
    setBusy(false, '');
  }
}

async function sendSelectionToSnapgent() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage('Snapgent: No active editor');
    return;
  }
  const selection = editor.selection;
  const selectedText = editor.document.getText(selection);
  if (!selectedText.trim()) {
    vscode.window.showWarningMessage('Snapgent: Select some code first');
    return;
  }

  const relPath = vscode.workspace.asRelativePath(editor.document.uri, false);
  const startLine = selection.start.line + 1;
  const endLine = selection.end.line + 1;
  const lang = editor.document.languageId || '';
  const formatted = `File: \`${relPath}\` (L${startLine}-L${endLine})\n\`\`\`${lang}\n${selectedText}\n\`\`\``;

  await vscode.env.clipboard.writeText(formatted);
  addLog('info', `Copied selection: ${relPath} (L${startLine}-L${endLine})`);
  vscode.window.showInformationMessage(`Snapgent: Copied ${relPath} (L${startLine}-L${endLine})`);
}

async function createNewSkill() {
  const workspacePath = getPrimaryWorkspacePath();
  if (!workspacePath) {
    vscode.window.showWarningMessage('Snapgent: Open a workspace folder to create a skill');
    return;
  }
  const name = await vscode.window.showInputBox({
    prompt: 'Skill folder name (letters, numbers, hyphens)',
    validateInput: (val) => (/^[a-z0-9-]+$/i.test(val.trim()) ? null : 'Use letters, numbers, and hyphens only'),
  });
  if (!name) {
    return;
  }
  const skillsRoot = path.join(workspacePath, '.snapgent', 'skills');
  const dir = path.join(skillsRoot, name.trim());
  const file = path.join(dir, 'SKILL.md');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) {
    fs.writeFileSync(
      file,
      `# ${name.trim()}\n\nDescribe when the AI should use this skill and what rules it must follow.\n`,
      'utf8'
    );
  }
  addLog('info', `Created skill: ${name.trim()}`);
  pushSidebarState();
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
}

async function openSkillFile(filePath) {
  const workspacePath = getPrimaryWorkspacePath();
  if (!workspacePath || !filePath) {
    vscode.window.showWarningMessage('Snapgent: Skill file not found');
    pushSidebarState();
    return;
  }
  const allowedDir = path.resolve(workspacePath, '.snapgent', 'skills');
  const resolvedTarget = path.resolve(String(filePath));
  const prefix = allowedDir.endsWith(path.sep) ? allowedDir : (allowedDir + path.sep);
  if (!resolvedTarget.startsWith(prefix)) {
    vscode.window.showErrorMessage('Snapgent: Refusing to open file outside .snapgent/skills');
    pushSidebarState();
    return;
  }
  if (!fs.existsSync(resolvedTarget)) {
    vscode.window.showWarningMessage('Snapgent: Skill file not found');
    pushSidebarState();
    return;
  }
  const doc = await vscode.workspace.openTextDocument(resolvedTarget);
  await vscode.window.showTextDocument(doc);
}

async function manageSkills() {
  const workspacePath = getPrimaryWorkspacePath();
  if (!workspacePath) {
    vscode.window.showWarningMessage('Snapgent: Open a workspace folder to manage skills');
    return;
  }

  const skills = listWorkspaceSkills();
  const items = skills.map((s) => ({
    label: `$(book) ${s.name}`,
    description: `.snapgent/skills/${s.name}/SKILL.md`,
    skillFile: s.file,
  }));

  items.push({
    label: '$(add) Create new skill',
    description: 'Create .snapgent/skills/<name>/SKILL.md',
    createNew: true,
  });

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select a skill to open or create a new one',
  });
  if (!picked) {
    return;
  }

  if (picked.createNew) {
    await createNewSkill();
    return;
  }

  await openSkillFile(picked.skillFile);
}

async function configureBridgePort() {
  const currentPort = String(getBridgePort());
  const input = await vscode.window.showInputBox({
    prompt: 'SnapgentV3 Bridge WebSocket port',
    value: currentPort,
    validateInput: (val) => {
      const num = Number(val.trim());
      return Number.isInteger(num) && num > 0 && num <= 65535 ? null : 'Enter a valid port (1-65535)';
    },
  });
  if (!input) {
    return;
  }
  const newPort = Number(input.trim());
  await vscode.workspace.getConfiguration('snapgent').update('bridgePort', newPort, vscode.ConfigurationTarget.Global);
  addLog('info', `Bridge port updated to ${newPort}`);
}

async function refreshBridge() {
  await runWithProgress('Refreshing bridge', async () => {
    if (!sendBridgeMessage({ type: 'list_tools', id: `vscode-${Date.now()}` })) {
      connectBridge();
    } else {
      addLog('info', 'Requested tool list refresh');
    }
    await new Promise((r) => setTimeout(r, 400));
  });
}

function execGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || 'git error').trim()));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function getOrCreateSnapgentTerminal(cwd) {
  if (snapgentTerminal && snapgentTerminal.exitStatus === undefined) {
    return snapgentTerminal;
  }
  const existing = vscode.window.terminals.find((t) => t.name === 'SnapgentV3');
  if (existing && existing.exitStatus === undefined) {
    snapgentTerminal = existing;
    return snapgentTerminal;
  }
  snapgentTerminal = vscode.window.createTerminal({
    name: 'SnapgentV3',
    cwd: cwd || getPrimaryWorkspacePath() || undefined,
  });
  return snapgentTerminal;
}

async function runCommandInTerminal(presetCommand, presetCwd) {
  const cwd = presetCwd || getPrimaryWorkspacePath();
  let cmd = typeof presetCommand === 'string' ? presetCommand.trim() : '';
  if (!cmd) {
    const input = await vscode.window.showInputBox({
      title: 'Snapgent: Run Command in Integrated Terminal',
      prompt: 'Enter shell command to run visibly in the SnapgentV3 terminal (interruptible with Ctrl+C)',
      placeHolder: 'e.g. npm test, pytest -q, git status',
      ignoreFocusOut: true,
    });
    if (!input || !input.trim()) {
      return;
    }
    cmd = input.trim();
  }
  const term = getOrCreateSnapgentTerminal(cwd);
  term.show(true);
  term.sendText(cmd, true);
  addLog('info', `Terminal exec: ${cmd}`);
}

async function previewGitChanges() {
  const root = getPrimaryWorkspacePath();
  if (!root) {
    vscode.window.showWarningMessage('Snapgent: Open a workspace folder first');
    return;
  }
  let rawStatus = '';
  try {
    rawStatus = await execGit(['status', '--porcelain'], root);
  } catch (err) {
    vscode.window.showErrorMessage(`Snapgent: Git status failed (${err.message})`);
    return;
  }
  const entries = rawStatus
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => ({
      code: line.slice(0, 2).trim() || 'M',
      file: line.slice(3).trim().replace(/^"|"$/g, ''),
    }))
    .filter((item) => item.file);

  if (!entries.length) {
    vscode.window.showInformationMessage('Snapgent: Working tree is clean (no Git changes to preview)');
    return;
  }

  const picked = await vscode.window.showQuickPick(
    entries.map((e) => ({
      label: `$(diff) ${e.file}`,
      description: e.code,
      entry: e,
    })),
    { placeHolder: `Select a modified file to preview diff (${entries.length} changed)` }
  );
  if (!picked) {
    return;
  }

  const relFile = picked.entry.file.replace(/\\/g, '/');
  const absFile = path.join(root, picked.entry.file);
  let headContent = '';
  try {
    headContent = await execGit(['show', `HEAD:${relFile}`], root);
  } catch {
    headContent = '';
  }

  const tempDir = path.join(os.tmpdir(), 'snapgent-diff-preview');
  fs.mkdirSync(tempDir, { recursive: true });
  const safeName = relFile.replace(/[^a-zA-Z0-9._-]/g, '_');
  const headTempPath = path.join(tempDir, `HEAD_${safeName}`);
  fs.writeFileSync(headTempPath, headContent, 'utf8');

  const leftUri = vscode.Uri.file(headTempPath);
  const rightUri = vscode.Uri.file(absFile);
  await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `Snapgent Diff: ${relFile} (HEAD â†” Working)`);
  addLog('info', `Opened diff preview: ${relFile}`);

  const choice = await vscode.window.showInformationMessage(
    `Previewing changes in ${relFile}`,
    'Keep Changes',
    'Revert File'
  );
  if (choice === 'Revert File') {
    try {
      await execGit(['checkout', '--', picked.entry.file], root);
      addLog('warn', `Reverted file: ${relFile}`);
      vscode.window.showInformationMessage(`Snapgent: Reverted ${relFile}`);
    } catch (err) {
      vscode.window.showErrorMessage(`Snapgent: Revert failed (${err.message})`);
    }
  }
}

async function copyWorkspaceContextBundle() {
  const root = getPrimaryWorkspacePath();
  const editorCtx = getActiveEditorContext();
  const diags = collectDiagnostics();
  let branch = 'unknown';
  let gitFiles = [];
  if (root) {
    try {
      branch = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], root)).trim() || 'unknown';
      const st = await execGit(['status', '--porcelain'], root);
      gitFiles = st.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 20);
    } catch {
      // Not a git repo or git unavailable
    }
  }
  const errors = diags.filter((d) => d.severity === 'error').length;
  const warnings = diags.filter((d) => d.severity === 'warning').length;
  const lines = [
    '### SnapgentV3 Workspace Context Bundle',
    `- **IDE:** ${detectIdeId()}`,
    `- **Workspace:** ${root || '(none)'}`,
    `- **Git Branch:** ${branch}`,
    `- **Modified Files (${gitFiles.length}):** ${gitFiles.length ? gitFiles.join(', ') : 'clean'}`,
    `- **Active Editor:** ${editorCtx ? `${editorCtx.relative_path || editorCtx.file} (L${editorCtx.line}:C${editorCtx.column}, ${editorCtx.language})` : '(none)'}`,
    `- **Problems:** ${errors} error(s), ${warnings} warning(s)`,
  ];
  if (diags.length) {
    lines.push('', '**Top Diagnostics:**');
    for (const d of diags.slice(0, 10)) {
      lines.push(`- [${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column} - ${d.message}`);
    }
  }
  await vscode.env.clipboard.writeText(lines.join('\n'));
  addLog('info', 'Copied workspace context bundle to clipboard');
  vscode.window.showInformationMessage('Snapgent: Copied Workspace Context Bundle to clipboard');
}

async function cancelSubagents() {
  const sentStop = sendBridgeMessage({
    type: 'emergency_stop',
    active: true,
    reason: 'Emergency stop triggered from VS Code Companion.',
    id: `vscode-stop-${Date.now()}`,
  });
  if (!sentStop) {
    addLog('warn', 'Emergency stop skipped: bridge offline');
    vscode.window.showWarningMessage('Snapgent: Bridge is offline');
    return;
  }
  addLog('warn', 'Sent Emergency Stop (emergency_stop + cancel_subagents) to bridge');
  vscode.window.showWarningMessage('Snapgent: Emergency Stop activated (subagents cancelled and tool execution paused)');
}

async function clearEmergencyStop() {
  if (!sendBridgeMessage({ type: 'clear_emergency_stop', id: `vscode-resume-${Date.now()}` })) {
    vscode.window.showWarningMessage('Snapgent: Bridge is offline');
    return;
  }
  addLog('info', 'Cleared bridge Emergency Stop');
  vscode.window.showInformationMessage('Snapgent: Emergency Stop cleared');
}

async function copyBridgeAuthToken() {
  const token = readBridgeAuthToken();
  if (!token) {
    vscode.window.showWarningMessage('Snapgent: No bridge auth token found at ~/.snapgent/auth-token. Start bridge.py first.');
    return;
  }
  await vscode.env.clipboard.writeText(token);
  addLog('info', 'Copied bridge pairing token to clipboard');
  vscode.window.showInformationMessage('Snapgent: Copied bridge pairing token (~/.snapgent/auth-token) to clipboard');
}

async function restartMcpServers() {
  await runWithProgress('Restarting MCP servers', async () => {
    if (!sendBridgeMessage({ type: 'restart_mcp', id: `vscode-${Date.now()}` })) {
      addLog('warn', 'Restart skipped: bridge offline');
      vscode.window.showWarningMessage('Snapgent: Bridge is offline');
      return;
    }
    addLog('info', 'Sent restart_mcp command');
    vscode.window.showInformationMessage('Snapgent: Requested MCP server restart');
    await new Promise((r) => setTimeout(r, 600));
  });
}

async function openBridgeMenu() {
  const items = [
    {
      label: '$(sync) Sync active workspace',
      description: getPrimaryWorkspacePath() || 'No workspace open',
      action: () => syncActiveWorkspace(false),
    },
    {
      label: '$(refresh) Refresh bridge status',
      description: bridgeState.connected ? 'Connected' : 'Reconnect',
      action: () => refreshBridge(),
    },
    {
      label: '$(debug-restart) Restart MCP servers',
      description: 'Send restart_mcp to bridge',
      action: () => restartMcpServers(),
    },
    {
      label: '$(book) Manage workspace skills',
      description: '.snapgent/skills/*/SKILL.md',
      action: () => manageSkills(),
    },
    {
      label: '$(clippy) Send selection to Snapgent',
      description: 'Copy code with path and line range',
      action: () => sendSelectionToSnapgent(),
    },
    {
      label: '$(warning) Copy problems diagnostics',
      description: 'Copy current errors & warnings from Problems panel',
      action: () => copyDiagnosticsToClipboard(),
    },
    {
      label: '$(terminal) Run command in integrated terminal',
      description: 'Execute visibly in SnapgentV3 terminal (Ctrl+C ready)',
      action: () => runCommandInTerminal(),
    },
    {
      label: '$(diff) Preview Git changes (Diff / Revert)',
      description: 'Open native side-by-side diff with quick revert',
      action: () => previewGitChanges(),
    },
    {
      label: '$(package) Copy workspace context bundle',
      description: 'Workspace + Git + active editor + diagnostics summary',
      action: () => copyWorkspaceContextBundle(),
    },
    {
      label: '$(stop-circle) Emergency stop subagents & tools',
      description: 'Activate bridge emergency stop & cancel subagents',
      action: () => cancelSubagents(),
    },
    {
      label: '$(play-circle) Clear emergency stop',
      description: 'Resume bridge tool execution',
      action: () => clearEmergencyStop(),
    },
    {
      label: '$(key) Copy bridge pairing token',
      description: 'Copy ~/.snapgent/auth-token for browser extension pairing',
      action: () => copyBridgeAuthToken(),
    },
  ];

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: bridgeState.connected
      ? `SnapgentV3 Bridge (${bridgeState.toolCount} tools)`
      : 'SnapgentV3 Bridge (Offline)',
  });
  if (picked && picked.action) {
    await picked.action();
  }
}

class SnapgentSidebarProvider {
  constructor() {
    this._view = null;
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this._getHtml();

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || !msg.type) {
        return;
      }
      switch (msg.type) {
        case 'ready':
          pushSidebarState();
          break;
        case 'syncWorkspace':
          syncActiveWorkspace(false);
          break;
        case 'refreshBridge':
          connectBridge(true);
          await refreshBridge();
          break;
        case 'approvalDecision':
          resolveApprovalDecision(msg.approval_id, msg.args_hash, Boolean(msg.approved));
          break;
        case 'restartMcp':
          await restartMcpServers();
          break;
        case 'manageSkills':
          await manageSkills();
          break;
        case 'createSkill':
          await createNewSkill();
          break;
        case 'openSkill':
          await openSkillFile(msg.file);
          break;
        case 'sendSelection':
          await sendSelectionToSnapgent();
          break;
        case 'changePort':
          await configureBridgePort();
          break;
        case 'runTerminal':
          await runCommandInTerminal();
          break;
        case 'previewChanges':
          await previewGitChanges();
          break;
        case 'copyContextBundle':
          await copyWorkspaceContextBundle();
          break;
        case 'cancelSubagents':
          await cancelSubagents();
          break;
        case 'copyWorkspace': {
          const ws = getPrimaryWorkspacePath();
          if (ws) {
            await vscode.env.clipboard.writeText(ws);
            addLog('info', 'Copied workspace path');
          }
          break;
        }
        case 'copyTool': {
          if (msg.name) {
            const snippet = JSON.stringify({ command: msg.name, params: {} });
            await vscode.env.clipboard.writeText(snippet);
            addLog('info', `Copied command template: ${msg.name}`);
            vscode.window.showInformationMessage(`Snapgent: Copied template for ${msg.name}`);
          }
          break;
        }
        case 'copyLogs': {
          const text = bridgeState.logs.map((l) => `[${l.time}] [${l.level}] ${l.message}`).join('\n');
          await vscode.env.clipboard.writeText(text || 'No logs');
          vscode.window.showInformationMessage('Snapgent: Copied activity log');
          break;
        }
        case 'clearLogs':
          bridgeState.logs = [];
          pushSidebarState();
          break;
        default:
          break;
      }
    });

    webviewView.onDidDispose(() => {
      this._view = null;
    });

    pushSidebarState();
  }

  postState(state) {
    if (!this._view) {
      return;
    }
    this._view.webview.postMessage({ type: 'state', payload: state });
  }

  _getHtml() {
    const nonce = crypto.randomBytes(16).toString('base64');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    :root {
      --card: color-mix(in srgb, var(--vscode-foreground, #e4e4e7) 3%, transparent);
      --card-hover: color-mix(in srgb, var(--vscode-foreground, #e4e4e7) 6%, transparent);
      --hairline: color-mix(in srgb, var(--vscode-foreground, #e4e4e7) 9%, transparent);
      --text-primary: var(--vscode-foreground, #e4e4e7);
      --text-secondary: color-mix(in srgb, var(--vscode-foreground, #e4e4e7) 72%, transparent);
      --text-muted: var(--vscode-descriptionForeground, #a1a1aa);
      --accent: var(--vscode-focusBorder, #60a5fa);
      --ok: color-mix(in srgb, var(--vscode-testing-iconPassed, #4ade80) 78%, var(--text-primary));
      --warn: color-mix(in srgb, var(--vscode-editorWarning-foreground, #eab308) 80%, var(--text-primary));
      --err: color-mix(in srgb, var(--vscode-editorError-foreground, #f87171) 80%, var(--text-primary));
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 16px;
      font-family: var(--vscode-font-family, sans-serif);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.45;
      color: var(--text-primary);
      background: transparent;
    }

    .stack { display: flex; flex-direction: column; gap: 16px; }

    .panel {
      background: var(--card);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: 12px;
    }

    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .section-label {
      font-size: 11px;
      font-weight: 500;
      color: var(--text-secondary);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .section-label svg {
      width: 16px;
      height: 16px;
      stroke-width: 1.5;
      color: var(--text-muted);
      flex-shrink: 0;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--card);
      font-size: 11px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      color: var(--text-primary);
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--err);
      transition: background-color 160ms var(--ease);
    }
    .dot.online { background: var(--ok); }
    .dot.busy { background: var(--warn); }

    .metrics {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      margin-top: 12px;
    }

    .metric {
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: transparent;
      text-align: left;
      font-family: inherit;
      color: inherit;
    }

    .metric.clickable {
      cursor: pointer;
      transition: background-color 140ms var(--ease);
    }
    .metric.clickable:hover { background: var(--card-hover); }

    .metric-label { font-size: 11px; color: var(--text-muted); }
    .metric-val {
      margin-top: 2px;
      font-size: 14px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      font-family: var(--vscode-editor-font-family, monospace);
      color: var(--text-primary);
    }

    .progress-wrap {
      margin-top: 12px;
      height: 4px;
      border-radius: 2px;
      background: var(--hairline);
      overflow: hidden;
      opacity: 0;
      transition: opacity 160ms var(--ease);
    }
    .progress-wrap.active { opacity: 1; }

    .progress-fill {
      height: 100%;
      width: 36%;
      border-radius: 2px;
      background: var(--accent);
      animation: track-sweep 1.2s var(--ease) infinite;
    }

    @keyframes track-sweep {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(360%); }
    }

    .tabs {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 4px;
      border-radius: 10px;
      border: 1px solid var(--hairline);
      background: var(--card);
    }

    .tab-btn {
      border: none;
      border-radius: 8px;
      padding: 6px 6px;
      font-size: 11px;
      font-weight: 500;
      font-family: inherit;
      color: var(--text-secondary);
      background: transparent;
      cursor: pointer;
      transition: background-color 140ms var(--ease), color 140ms var(--ease);
    }
    .tab-btn:hover { color: var(--text-primary); }
    .tab-btn.active {
      background: var(--card-hover);
      color: var(--text-primary);
      box-shadow: inset 0 0 0 1px var(--hairline);
    }

    .actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border: 1px solid var(--hairline);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 11px;
      font-weight: 500;
      font-family: inherit;
      color: var(--text-primary);
      background: var(--card);
      cursor: pointer;
      transition: background-color 140ms var(--ease), transform 100ms var(--ease);
    }
    .action-btn:hover { background: var(--card-hover); }
    .action-btn:active { transform: scale(0.98); }
    .action-btn.primary {
      background: var(--vscode-button-background, var(--text-primary));
      color: var(--vscode-button-foreground, #111113);
      border-color: transparent;
    }
    .action-btn.primary:hover { opacity: 0.92; }
    .action-btn.wide { grid-column: span 2; }

    .action-btn svg {
      width: 14px;
      height: 14px;
      stroke-width: 1.5;
      flex-shrink: 0;
    }

    .path-box {
      margin-top: 8px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: var(--text-secondary);
      word-break: break-all;
      padding: 8px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
    }

    .list-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-height: 32px;
      padding: 4px;
      border-bottom: 1px solid var(--hairline);
      font-size: 11px;
    }
    .list-row:last-child { border-bottom: none; }

    .skill-row {
      width: 100%;
      border: none;
      background: transparent;
      color: var(--text-primary);
      font-family: inherit;
      font-size: 11px;
      text-align: left;
      cursor: pointer;
      border-radius: 6px;
      padding: 6px 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      transition: background-color 140ms var(--ease);
    }
    .skill-row:hover { background: var(--card-hover); }

    .tool-row {
      width: 100%;
      border: 1px solid var(--hairline);
      border-radius: 8px;
      background: transparent;
      color: var(--text-primary);
      text-align: left;
      padding: 8px;
      cursor: pointer;
      font-family: inherit;
      transition: background-color 140ms var(--ease);
    }
    .tool-row:hover { background: var(--card-hover); }
    .tool-name {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      font-weight: 500;
      color: var(--text-primary);
    }
    .tool-desc {
      margin-top: 2px;
      font-size: 11px;
      color: var(--text-muted);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .search-input {
      width: 100%;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: transparent;
      color: var(--text-primary);
      font-family: inherit;
      font-size: 11px;
      margin-bottom: 8px;
      outline: none;
    }
    .search-input:focus { border-color: var(--accent); }

    .mono-num {
      font-family: var(--vscode-editor-font-family, monospace);
      font-variant-numeric: tabular-nums;
      color: var(--text-muted);
    }

    .chip-btn {
      border: 1px solid var(--hairline);
      border-radius: 8px;
      padding: 3px 8px;
      font-size: 11px;
      font-family: inherit;
      color: var(--text-muted);
      background: transparent;
      cursor: pointer;
      transition: color 140ms var(--ease), background-color 140ms var(--ease);
    }
    .chip-btn:hover { color: var(--text-primary); }
    .chip-btn.active {
      color: var(--text-primary);
      background: var(--card-hover);
    }

    .scroll-list {
      max-height: 280px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .log-item {
      display: flex;
      align-items: baseline;
      gap: 8px;
      padding: 4px 6px;
      border-radius: 8px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--text-secondary);
    }
    .log-item.warn { color: var(--warn); }
    .log-item.error { color: var(--err); }
    .log-time { color: var(--text-muted); flex-shrink: 0; }
    .run-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-height: 28px;
      padding: 4px;
      border-bottom: 1px solid var(--hairline);
      font-size: 11px;
    }
    .run-row:last-child { border-bottom: none; }
    .run-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .run-name {
      font-family: var(--vscode-editor-font-family, monospace);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .muted { font-size: 11px; color: var(--text-muted); }
    .hidden { display: none; }
    .approval-panel { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
    .approval-card {
      padding: 8px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--card-hover);
      margin-bottom: 8px;
    }
    .approval-card:last-child { margin-bottom: 0; }
    .approval-title { font-weight: 600; color: var(--warn); font-size: 11.5px; }
    .approval-reason { font-size: 11px; color: var(--text-secondary); margin-top: 3px; }
    .approval-args {
      margin-top: 6px;
      padding: 6px;
      border-radius: 6px;
      background: color-mix(in srgb, var(--vscode-foreground, #e4e4e7) 4%, transparent);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10.5px;
      word-break: break-all;
      max-height: 64px;
      overflow-y: auto;
    }
    .approval-btns { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; }
    .approval-btn {
      padding: 5px 8px;
      border-radius: 6px;
      border: 1px solid var(--hairline);
      background: var(--card);
      color: var(--text-primary);
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .approval-btn.approve { border-color: color-mix(in srgb, var(--ok) 45%, transparent); color: var(--ok); }
    .approval-btn.deny { border-color: color-mix(in srgb, var(--err) 45%, transparent); color: var(--err); }
  </style>
</head>
<body>
  <div class="stack">
    <div class="panel">
      <div class="row">
        <div class="section-label">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 12h4l2-5 4 10 2-5h4"/></svg>
          <span>Bridge status</span>
        </div>
        <div class="status-pill">
          <span class="dot" id="statusDot"></span>
          <span id="statusText">Offline</span>
        </div>
      </div>

      <div class="metrics">
        <button class="metric clickable" id="btnPort" title="Change bridge port">
          <div class="metric-label">Port</div>
          <div class="metric-val" id="portVal">17613</div>
        </button>
        <div class="metric">
          <div class="metric-label">Tools</div>
          <div class="metric-val" id="toolVal">0</div>
        </div>
      </div>

      <div class="progress-wrap" id="progressWrap">
        <div class="progress-fill"></div>
      </div>
    </div>

    <div class="tabs" role="tablist">
      <button class="tab-btn active" id="tabOverview" role="tab">Overview</button>
      <button class="tab-btn" id="tabTools" role="tab">Tools</button>
      <button class="tab-btn" id="tabLogs" role="tab">Logs</button>
    </div>

    <div id="viewOverview" class="stack">
      <div class="actions">
        <button class="action-btn primary" id="btnSync">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>
          <span>Sync workspace</span>
        </button>
        <button class="action-btn" id="btnRefresh">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
          <span>Refresh bridge</span>
        </button>
        <button class="action-btn" id="btnRestart">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="m16.2 16.2 2.9 2.9"/><path d="M12 18v4"/><path d="m4.9 19.1 2.9-2.9"/><path d="M2 12h4"/><path d="m4.9 4.9 2.9 2.9"/></svg>
          <span>Restart mcp</span>
        </button>
        <button class="action-btn" id="btnSelection">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <span>Send selection</span>
        </button>
        <button class="action-btn" id="btnTerminal">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
          <span>Run terminal</span>
        </button>
        <button class="action-btn" id="btnDiff">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 3v18"/><path d="M5 8h4"/><path d="M7 6v4"/><path d="M15 16h4"/></svg>
          <span>Preview diff</span>
        </button>
        <button class="action-btn" id="btnContext">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>
          <span>Context bundle</span>
        </button>
        <button class="action-btn" id="btnStopSubagents">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="10"/><rect x="9" y="9" width="6" height="6"/></svg>
          <span>Stop subagents</span>
        </button>
      </div>

      <div class="panel approval-panel hidden" id="approvalPanel">
        <div class="row" style="margin-bottom:8px">
          <div class="section-label">
            <span>Pending approvals</span>
          </div>
          <span class="mono-num" id="approvalCount">0</span>
        </div>
        <div id="approvalList"></div>
      </div>

      <div class="panel">
        <div class="row" style="margin-bottom:8px">
          <div class="section-label">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
            <span>Live web activity</span>
          </div>
          <span class="mono-num" id="activeCount">Idle</span>
        </div>
        <div id="activityFeed" class="muted">Waiting for web commands</div>
      </div>

      <div class="panel">
        <div class="row">
          <div class="section-label">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z"/></svg>
            <span>Active workspace</span>
          </div>
          <button class="chip-btn" id="btnCopyWs">Copy</button>
        </div>
        <div class="path-box" id="workspacePath">No workspace open</div>
      </div>

      <div class="panel">
        <div class="row" style="margin-bottom:8px">
          <div class="section-label">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>
            <span>Workspace skills</span>
          </div>
          <button class="chip-btn" id="btnNewSkill">New</button>
        </div>
        <div id="skillList" class="muted">No skills in .snapgent/skills</div>
      </div>

      <div class="panel">
        <div class="section-label" style="margin-bottom:8px">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="2" y="3" width="20" height="6" rx="2"/><rect x="2" y="15" width="20" height="6" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/></svg>
          <span>Mcp servers</span>
        </div>
        <div id="serverList" class="muted">No servers reported</div>
      </div>
    </div>

    <div id="viewTools" class="panel hidden">
      <input type="text" class="search-input" id="toolSearch" placeholder="Filter tools" />
      <div id="toolList" class="scroll-list">
        <div class="muted">No tools reported</div>
      </div>
    </div>

    <div id="viewLogs" class="panel hidden">
      <div class="row" style="margin-bottom:8px">
        <div style="display:inline-flex;gap:4px">
          <button class="chip-btn active" id="filterAll">All</button>
          <button class="chip-btn" id="filterIssues">Issues</button>
        </div>
        <div style="display:inline-flex;gap:4px">
          <button class="chip-btn" id="btnCopyLogs">Copy</button>
          <button class="chip-btn" id="btnClear">Clear</button>
        </div>
      </div>
      <div id="logList" class="scroll-list">
        <div class="muted">No events recorded</div>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let latestState = { logs: [], tools: [], skills: [] };
    let logFilter = 'all';
    let toolQuery = '';

    const statusDot = document.getElementById('statusDot');
    const statusText = document.getElementById('statusText');
    const portVal = document.getElementById('portVal');
    const toolVal = document.getElementById('toolVal');
    const progressWrap = document.getElementById('progressWrap');
    const workspacePath = document.getElementById('workspacePath');
    const skillList = document.getElementById('skillList');
    const activeCount = document.getElementById('activeCount');
    const activityFeed = document.getElementById('activityFeed');
    const approvalPanel = document.getElementById('approvalPanel');
    const approvalCount = document.getElementById('approvalCount');
    const approvalList = document.getElementById('approvalList');
    const serverList = document.getElementById('serverList');
    const toolList = document.getElementById('toolList');
    const toolSearch = document.getElementById('toolSearch');
    const logList = document.getElementById('logList');

    const views = {
      overview: document.getElementById('viewOverview'),
      tools: document.getElementById('viewTools'),
      logs: document.getElementById('viewLogs'),
    };
    const tabs = {
      overview: document.getElementById('tabOverview'),
      tools: document.getElementById('tabTools'),
      logs: document.getElementById('tabLogs'),
    };
    const filterAll = document.getElementById('filterAll');
    const filterIssues = document.getElementById('filterIssues');

    function setTab(name) {
      Object.keys(views).forEach((key) => {
        const active = key === name;
        views[key].classList.toggle('hidden', !active);
        tabs[key].classList.toggle('active', active);
      });
    }

    function setFilter(mode) {
      logFilter = mode;
      filterAll.classList.toggle('active', mode === 'all');
      filterIssues.classList.toggle('active', mode === 'issues');
      renderLogs(latestState.logs || []);
    }

    tabs.overview.addEventListener('click', () => setTab('overview'));
    tabs.tools.addEventListener('click', () => setTab('tools'));
    tabs.logs.addEventListener('click', () => setTab('logs'));
    filterAll.addEventListener('click', () => setFilter('all'));
    filterIssues.addEventListener('click', () => setFilter('issues'));

    toolSearch.addEventListener('input', (e) => {
      toolQuery = String(e.target.value || '').trim().toLowerCase();
      renderTools(latestState.tools || []);
    });

    document.getElementById('btnPort').addEventListener('click', () => vscode.postMessage({ type: 'changePort' }));
    document.getElementById('btnSync').addEventListener('click', () => vscode.postMessage({ type: 'syncWorkspace' }));
    document.getElementById('btnRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refreshBridge' }));
    document.getElementById('btnRestart').addEventListener('click', () => vscode.postMessage({ type: 'restartMcp' }));
    document.getElementById('btnSelection').addEventListener('click', () => vscode.postMessage({ type: 'sendSelection' }));
    document.getElementById('btnTerminal').addEventListener('click', () => vscode.postMessage({ type: 'runTerminal' }));
    document.getElementById('btnDiff').addEventListener('click', () => vscode.postMessage({ type: 'previewChanges' }));
    document.getElementById('btnContext').addEventListener('click', () => vscode.postMessage({ type: 'copyContextBundle' }));
    document.getElementById('btnStopSubagents').addEventListener('click', () => vscode.postMessage({ type: 'cancelSubagents' }));
    document.getElementById('btnCopyWs').addEventListener('click', () => vscode.postMessage({ type: 'copyWorkspace' }));
    document.getElementById('btnNewSkill').addEventListener('click', () => vscode.postMessage({ type: 'createSkill' }));
    document.getElementById('btnCopyLogs').addEventListener('click', () => vscode.postMessage({ type: 'copyLogs' }));
    document.getElementById('btnClear').addEventListener('click', () => vscode.postMessage({ type: 'clearLogs' }));

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function renderTools(tools) {
      const filtered = toolQuery
        ? tools.filter((t) => t.name.toLowerCase().includes(toolQuery) || t.description.toLowerCase().includes(toolQuery))
        : tools;

      if (!filtered || filtered.length === 0) {
        toolList.innerHTML = '<div class="muted">No matching tools</div>';
        return;
      }

      toolList.innerHTML = filtered.map((t) => {
        const desc = t.description ? '<div class="tool-desc">' + escapeHtml(t.description) + '</div>' : '';
        return '<button class="tool-row" data-tool="' + escapeHtml(t.name) + '"><div class="tool-name">' + escapeHtml(t.name) + '</div>' + desc + '</button>';
      }).join('');

      toolList.querySelectorAll('.tool-row').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'copyTool', name: btn.getAttribute('data-tool') });
        });
      });
    }

    function renderApprovals(items) {
      const list = Array.isArray(items) ? items : [];
      approvalPanel.classList.toggle('hidden', list.length === 0);
      approvalCount.textContent = String(list.length);
      if (list.length === 0) {
        approvalList.innerHTML = '';
        return;
      }
      approvalList.innerHTML = list.map((item) => {
        const aid = escapeHtml(item.approval_id || '');
        const hash = escapeHtml(item.args_hash || '');
        return '<div class="approval-card">'
          + '<div class="approval-title">' + escapeHtml((item.server || 'mcp') + '/' + (item.tool || 'tool')) + ' (' + escapeHtml(item.category || 'gated') + ')</div>'
          + '<div class="approval-reason">' + escapeHtml(item.reason || '') + '</div>'
          + '<div class="approval-args">' + escapeHtml(item.arguments_preview || '{}') + '</div>'
          + '<div class="approval-btns">'
          + '<button class="approval-btn approve" data-approval-id="' + aid + '" data-args-hash="' + hash + '" data-approved="1">Approve</button>'
          + '<button class="approval-btn deny" data-approval-id="' + aid + '" data-args-hash="' + hash + '" data-approved="0">Deny</button>'
          + '</div></div>';
      }).join('');
      approvalList.querySelectorAll('.approval-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({
            type: 'approvalDecision',
            approval_id: btn.getAttribute('data-approval-id'),
            args_hash: btn.getAttribute('data-args-hash'),
            approved: btn.getAttribute('data-approved') === '1',
          });
        });
      });
    }

    function renderSkills(skills) {
      if (!Array.isArray(skills) || skills.length === 0) {
        skillList.className = 'muted';
        skillList.textContent = 'No skills in .snapgent/skills';
        return;
      }
      skillList.className = '';
      skillList.innerHTML = skills.map((s) => {
        return '<button class="skill-row" data-file="' + escapeHtml(s.file) + '"><span>' + escapeHtml(s.name) + '</span><span class="mono-num">Open</span></button>';
      }).join('');

      skillList.querySelectorAll('.skill-row').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'openSkill', file: btn.getAttribute('data-file') });
        });
      });
    }

    function renderLogs(logs) {
      const filtered = logFilter === 'issues'
        ? logs.filter((entry) => entry.level === 'warn' || entry.level === 'error')
        : logs;

      if (!filtered || filtered.length === 0) {
        logList.innerHTML = '<div class="muted">No matching events</div>';
        return;
      }

      logList.innerHTML = filtered.map((entry) => {
        const cls = entry.level === 'error' ? 'error' : (entry.level === 'warn' ? 'warn' : '');
        return '<div class="log-item ' + cls + '"><span class="log-time">' + escapeHtml(entry.time) + '</span><span>' + escapeHtml(entry.message) + '</span></div>';
      }).join('');
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'state') return;
      const s = msg.payload;
      latestState = s;

      const activeTasks = Array.isArray(s.activeTasks) ? s.activeTasks : [];
      const recentRuns = Array.isArray(s.recentRuns) ? s.recentRuns : [];
      const isBusy = Boolean(s.busy || s.connecting || activeTasks.length > 0);
      progressWrap.classList.toggle('active', isBusy);

      statusDot.className = 'dot' + (isBusy ? ' busy' : (s.connected ? ' online' : ''));
      if (activeTasks.length > 0) {
        statusText.textContent = activeTasks[0].tool;
      } else if (s.busy || s.connecting) {
        statusText.textContent = s.busyText || 'Connecting';
      } else if (s.connected) {
        statusText.textContent = s.bridgeVersion ? 'v' + s.bridgeVersion : 'Connected';
      } else {
        statusText.textContent = 'Offline';
      }

      activeCount.textContent = activeTasks.length > 0 ? (activeTasks.length + ' running') : 'Idle';
      const feedRows = [];
      activeTasks.forEach((t) => {
        feedRows.push('<div class="run-row"><span class="run-left"><span class="dot busy"></span><span class="run-name">' + escapeHtml(t.tool) + '</span></span><span class="mono-num">running</span></div>');
      });
      recentRuns.slice(0, 6).forEach((r) => {
        const dotCls = r.ok ? 'online' : '';
        feedRows.push('<div class="run-row"><span class="run-left"><span class="dot ' + dotCls + '"></span><span class="run-name">' + escapeHtml(r.tool) + '</span></span><span class="mono-num">' + escapeHtml(r.durationMs + 'ms') + '</span></div>');
      });
      if (feedRows.length > 0) {
        activityFeed.className = '';
        activityFeed.innerHTML = feedRows.join('');
      } else {
        activityFeed.className = 'muted';
        activityFeed.textContent = 'Waiting for web commands';
      }

      portVal.textContent = String(s.port || 17613);
      toolVal.textContent = String(s.toolCount || 0);
      workspacePath.textContent = s.workspace || 'No workspace open';

      if (Array.isArray(s.servers) && s.servers.length > 0) {
        serverList.className = '';
        serverList.innerHTML = s.servers.map((srv) => {
          const detail = srv.alive ? (srv.tools + ' tools') : 'offline';
          return '<div class="list-row"><span>' + escapeHtml(srv.id) + '</span><span class="mono-num">' + escapeHtml(detail) + '</span></div>';
        }).join('');
      } else {
        serverList.className = 'muted';
        serverList.textContent = 'No servers reported';
      }

      renderApprovals(s.pendingApprovals || []);
      renderSkills(s.skills || []);
      renderTools(s.tools || []);
      renderLogs(s.logs || []);
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}

function activate(context) {
  isDisposing = false;
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'snapgent.openMenu';
  statusBarItem.show();
  updateStatusBar();

  sidebarProvider = new SnapgentSidebarProvider();

  syncActiveWorkspace(true);
  syncDiagnostics();
  connectBridge();

  context.subscriptions.push(
    statusBarItem,
    vscode.window.registerWebviewViewProvider('snapgent.sidebarView', sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('snapgent.openMenu', openBridgeMenu),
    vscode.commands.registerCommand('snapgent.sendSelection', sendSelectionToSnapgent),
    vscode.commands.registerCommand('snapgent.manageSkills', manageSkills),
    vscode.commands.registerCommand('snapgent.syncWorkspace', () => syncActiveWorkspace(false)),
    vscode.commands.registerCommand('snapgent.restartMcp', restartMcpServers),
    vscode.commands.registerCommand('snapgent.copyDiagnostics', copyDiagnosticsToClipboard),
    vscode.commands.registerCommand('snapgent.runInTerminal', () => runCommandInTerminal()),
    vscode.commands.registerCommand('snapgent.previewChanges', previewGitChanges),
    vscode.commands.registerCommand('snapgent.copyContextBundle', copyWorkspaceContextBundle),
    vscode.commands.registerCommand('snapgent.cancelSubagents', cancelSubagents),
    vscode.commands.registerCommand('snapgent.clearEmergencyStop', clearEmergencyStop),
    vscode.commands.registerCommand('snapgent.copyAuthToken', copyBridgeAuthToken),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        syncActiveWorkspace(true);
      }
      if (bridgeState.connected) {
        sendClientHello();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      scheduleWorkspaceSync(150);
    }),
    vscode.window.onDidChangeTextEditorSelection(() => {
      scheduleWorkspaceSync(350);
    }),
    vscode.languages.onDidChangeDiagnostics(() => {
      scheduleDiagnosticsSync(400);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      syncActiveWorkspace(true);
      scheduleDiagnosticsSync(200);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('snapgent.bridgePort')) {
        if (socket) {
          socket.close();
        }
        connectBridge();
      }
    })
  );
}

function deactivate() {
  isDisposing = true;
  removeOwnedWorkspaceFile(workspaceStateFileFor(detectIdeId()));
  removeOwnedWorkspaceFile(STATE_FILE);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (workspaceSyncTimer) {
    clearTimeout(workspaceSyncTimer);
    workspaceSyncTimer = null;
  }
  if (diagnosticsSyncTimer) {
    clearTimeout(diagnosticsSyncTimer);
    diagnosticsSyncTimer = null;
  }
  if (socket) {
    try {
      socket.close();
    } catch {
      // Ignore
    }
    socket = null;
  }
}

module.exports = {
  activate,
  deactivate,
  readBridgeAuthToken,
  readBridgeApproverToken,
  buildBridgeWsUrl,
  buildBridgeWsSubprotocols,
  normalizeToolList,
  SnapgentSidebarProvider,
};
