// Unit tests for snapgent-vscode Companion extension (run: node snapgent-vscode/test-extension.js).
const fs = require("fs");
const Module = require("module");
const os = require("os");
const path = require("path");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

// Stub the 'vscode' module so extension.js can be imported in plain Node CI.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return {
      env: { appName: "Visual Studio Code", clipboard: { writeText: async () => {} } },
      workspace: {
        workspaceFolders: [],
        getConfiguration: () => ({ get: (_k, d) => d }),
        asRelativePath: (u) => String(u),
      },
      window: {
        state: { focused: true },
        showInformationMessage: () => {},
        showWarningMessage: () => Promise.resolve(undefined),
        createStatusBarItem: () => ({ show: () => {}, dispose: () => {} }),
      },
      languages: { getDiagnostics: () => [] },
      commands: { registerCommand: () => ({ dispose: () => {} }) },
      DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
      StatusBarAlignment: { Right: 2 },
    };
  }
  return origLoad.apply(this, arguments);
};

const ext = require("./extension.js");
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));

ok(
  "extension exports activate, deactivate, and split auth/subprotocol helpers",
  typeof ext.activate === "function"
    && typeof ext.readBridgeAuthToken === "function"
    && typeof ext.readBridgeApproverToken === "function"
    && typeof ext.buildBridgeWsUrl === "function"
    && typeof ext.buildBridgeWsSubprotocols === "function"
);

// WebSocket URL & subprotocol transport (zero ?token= query strings)
ok("buildBridgeWsUrl never embeds ?token= query parameter", ext.buildBridgeWsUrl(17613, "secret") === "ws://127.0.0.1:17613");
const subPlain = ext.buildBridgeWsSubprotocols("my_token-123");
ok("buildBridgeWsSubprotocols sends snapgent.v1 + snapgent-auth.<token>", subPlain[0] === "snapgent.v1" && subPlain[1] === "snapgent-auth.my_token-123");
const subEncoded = ext.buildBridgeWsSubprotocols("abc+123/=");
ok("buildBridgeWsSubprotocols base64url-encodes non-tchar tokens safely", subEncoded[0] === "snapgent.v1" && subEncoded[1].startsWith("snapgent-auth-b64."));
const subEmpty = ext.buildBridgeWsSubprotocols("");
ok("buildBridgeWsSubprotocols falls back to [snapgent.v1] when token is empty", subEmpty.length === 1 && subEmpty[0] === "snapgent.v1");

// Split caller vs approver token file reading
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "snapgent-vscode-test-"));
const tokFile = path.join(tmpDir, "auth-token");
const approverFile = path.join(tmpDir, "approver-token");
fs.writeFileSync(tokFile, "test-caller-token-xyz\n", "utf8");
fs.writeFileSync(approverFile, "test-approver-token-999\n", "utf8");
const prevAuthEnv = process.env.SNAPGENT_AUTH_TOKEN;
const prevApproverEnv = process.env.SNAPGENT_APPROVER_TOKEN;
delete process.env.SNAPGENT_AUTH_TOKEN;
delete process.env.SNAPGENT_APPROVER_TOKEN;
try {
  ok("readBridgeAuthToken reads caller token from disk file", ext.readBridgeAuthToken(tokFile) === "test-caller-token-xyz");
  ok("readBridgeApproverToken reads distinct approver token from disk file", ext.readBridgeApproverToken(approverFile, tokFile) === "test-approver-token-999");
  process.env.SNAPGENT_AUTH_TOKEN = "env-override-token";
  process.env.SNAPGENT_APPROVER_TOKEN = "env-approver-token";
  ok("readBridgeAuthToken prefers SNAPGENT_AUTH_TOKEN env var", ext.readBridgeAuthToken(tokFile) === "env-override-token");
  ok("readBridgeApproverToken prefers SNAPGENT_APPROVER_TOKEN env var", ext.readBridgeApproverToken(approverFile, tokFile) === "env-approver-token");
} finally {
  if (prevAuthEnv !== undefined) process.env.SNAPGENT_AUTH_TOKEN = prevAuthEnv;
  else delete process.env.SNAPGENT_AUTH_TOKEN;
  if (prevApproverEnv !== undefined) process.env.SNAPGENT_APPROVER_TOKEN = prevApproverEnv;
  else delete process.env.SNAPGENT_APPROVER_TOKEN;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Tool normalization
const norm = ext.normalizeToolList(["read_file", { name: "write_file", description: "Write" }, null]);
ok("normalizeToolList handles strings, objects, and ignores invalid entries", norm.length === 2 && norm[0].name === "read_file" && norm[1].description === "Write");

// Manifest commands check
const cmds = (pkg.contributes && pkg.contributes.commands || []).map((c) => c.command);
ok("package.json registers copyAuthToken and clearEmergencyStop commands", cmds.includes("snapgent.copyAuthToken") && cmds.includes("snapgent.clearEmergencyStop"));

// SA-01 & SA-09: Webview CSP nonce, single-quote escape, run_terminal modal prompt, skill containment
const sidebar = new ext.SnapgentSidebarProvider();
const html = sidebar._getHtml();
const cspMatch = html.match(/Content-Security-Policy" content="([^"]+)"/);
const nonceMatch = cspMatch && cspMatch[1].match(/script-src 'nonce-([^']+)'/);
ok(
  "webview HTML enforces strict nonce CSP matching script tag",
  Boolean(nonceMatch) && html.includes(`<script nonce="${nonceMatch[1]}">`) && html.includes("default-src 'none'")
);
const extSrc = fs.readFileSync(path.join(__dirname, "extension.js"), "utf8");
ok("escapeHtml escapes single quotes", /\.replace\(\/'\/g,\s*'&#39;'\)/.test(extSrc));
ok("run_terminal prompts with modal warning confirmation", /showWarningMessage[\s\S]{0,200}modal:\s*true/.test(extSrc));
ok("openSkillFile confines opened paths inside .snapgent/skills", /\.snapgent', 'skills'[\s\S]{0,250}startsWith\(prefix\)/.test(extSrc));
