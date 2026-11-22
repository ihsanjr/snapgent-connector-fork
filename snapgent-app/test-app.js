// Smoke tests for snapgent-app single-sourced architecture (run: node snapgent-app/test-app.js).
const fs = require("fs");
const path = require("path");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

const appDir = __dirname;
const repoRoot = path.resolve(appDir, "..");

// 1. Duplicated runtime files must not exist in snapgent-app source tree.
ok("no duplicated bridge-core.js in snapgent-app/src", !fs.existsSync(path.join(appDir, "src", "bridge-core.js")));
ok("no duplicated mcp/ directory in snapgent-app", !fs.existsSync(path.join(appDir, "mcp")));

// 2. Canonical extension source is present and has all preload scripts.
const canonicalExt = path.join(repoRoot, "snapgent-extension");
const requiredScripts = [
  "overlay.css",
  "core/config.js",
  "core/antislop-data.js",
  "core/parser.js",
  "core/guard.js",
  "core/main.js",
  "providers/claude.js",
  "providers/gemini.js",
];
ok(
  "canonical snapgent-extension contains all scripts required by preload.js",
  requiredScripts.every((rel) => fs.existsSync(path.join(canonicalExt, rel)))
);

// 3. main.js uses canonical bridge.py/bridge.exe with split ephemeral tokens, subprotocol auth, and out-of-DOM approvals.
const mainSrc = fs.readFileSync(path.join(appDir, "src", "main.js"), "utf8");
ok("main.js references canonical bridge.py", /bridge\.py/.test(mainSrc));
ok("main.js passes ephemeral SNAPGENT_AUTH_TOKEN and SNAPGENT_APPROVER_TOKEN", /SNAPGENT_AUTH_TOKEN/.test(mainSrc) && /SNAPGENT_APPROVER_TOKEN/.test(mainSrc));
ok("main.js authenticates WS via Sec-WebSocket-Protocol (no ?token= URL)", /snapgent-auth\./.test(mainSrc) && !/\?token=/.test(mainSrc));
ok("main.js handles approval_request via native Electron dialog", /approval_request/.test(mainSrc) && /showMessageBox/.test(mainSrc));
ok("main.js enforces allow-listed PROVIDER_HOSTS", /PROVIDER_HOSTS\.has/.test(mainSrc));

// 4. SA-04 isolation: BrowserView runs contextIsolation: true and sandbox: true, serving scripts via IPC bundle.
const preloadSrc = fs.readFileSync(path.join(appDir, "src", "preload.js"), "utf8");
ok("main.js enables contextIsolation and sandbox on BrowserView", /contextIsolation:\s*true[\s\S]{0,80}sandbox:\s*true/.test(mainSrc));
ok("main.js exposes zs:get-extension-bundle gated by trustedSender", /ipcMain\.handle\("zs:get-extension-bundle"[\s\S]{0,80}trustedSender\(e\)/.test(mainSrc));
ok("preload.js uses no direct fs or path modules (sandbox-safe)", !/require\(["']fs["']\)/.test(preloadSrc) && !/require\(["']path["']\)/.test(preloadSrc));
ok("preload.js loads canonical snapgent-extension scripts over IPC", /zs:get-extension-bundle/.test(preloadSrc) && /snapgent-extension/.test(preloadSrc));
ok(
  "preload.js documents core/antislop-data.js and core/guard.js injection order",
  preloadSrc.includes("core/antislop-data.js") && preloadSrc.includes("core/guard.js")
);

// 5. sync-assets.js loads cleanly as a module.
const { syncAssets } = require(path.join(appDir, "scripts", "sync-assets.js"));
ok("sync-assets.js exports syncAssets function", typeof syncAssets === "function");
