// snapgent-extension/test-target-resolver.js
// SPDX-License-Identifier: GPL-3.0-or-later
// Node unit tests for core/target-resolver.js (ZSTarget).
"use strict";

const assert = require("assert");
const ZSTarget = require("./core/target-resolver.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
}

const serversAllReady = [
  { id: "antigravity", alive: true, ready: true, tools: 26, workspace: "C:/Users/dev/HutanLarangan", active_file: "STUDIO_SETUP_GUIDE.md", focused: true, checked_at: 200 },
  { id: "vscode", alive: true, ready: true, tools: 26, workspace: "C:/Users/dev/OtherRepo", active_file: "index.ts", focused: false, checked_at: 100 },
  { id: "files", alive: true, ready: true, tools: 12, workspace: null, focused: false, checked_at: 150 },
  { id: "roblox", alive: true, ready: true, tools: 27, workspace: null, focused: false, checked_at: 150 },
  { id: "android", alive: true, ready: false, tools: 20, workspace: null, focused: false, checked_at: 150 },
  { id: "rea", alive: true, ready: true, tools: 10, workspace: null, focused: false, checked_at: 150 },
];

console.log("ZSTarget tests:");

test("parseTargetSpec handles auto, none, single, dual", () => {
  assert.deepStrictEqual(ZSTarget.parseTargetSpec("auto"), { mode: "auto", primary: null, companion: null });
  assert.deepStrictEqual(ZSTarget.parseTargetSpec("none"), { mode: "none", primary: "none", companion: null });
  assert.deepStrictEqual(ZSTarget.parseTargetSpec("antigravity"), { mode: "pinned", primary: "antigravity", companion: null });
  assert.deepStrictEqual(ZSTarget.parseTargetSpec("antigravity+roblox"), { mode: "pinned", primary: "antigravity", companion: "roblox" });
});

test("parseCommand detects /target and inline flags", () => {
  const slash = ZSTarget.parseCommand("/target antigravity+roblox");
  assert.strictEqual(slash.kind, "target");
  assert.strictEqual(slash.spec.primary, "antigravity");
  assert.strictEqual(slash.spec.companion, "roblox");

  const flag = ZSTarget.parseCommand("fix my script --target files");
  assert.strictEqual(flag.kind, "flag");
  assert.strictEqual(flag.spec.primary, "files");

  const at = ZSTarget.parseCommand("@target:rea inspect foo.exe");
  assert.strictEqual(at.kind, "flag");
  assert.strictEqual(at.spec.primary, "rea");
});

test("dual-domain auto-pairing: HutanLarangan + Roblox Studio", () => {
  const res = ZSTarget.resolve({
    prompt: "overhaul campfire stamina in Roblox Studio .luau script",
    servers: serversAllReady,
    isSdd: true,
  });
  assert.strictEqual(res.mode, "auto");
  assert.strictEqual(res.primary, "antigravity");
  assert.strictEqual(res.companion, "roblox");
  assert.strictEqual(res.pendingCompanion, null);
  assert.strictEqual(res.projectRoot, "C:/Users/dev/HutanLarangan");
});

test("dual-domain with offline companion records pendingCompanion", () => {
  const offlineRbx = serversAllReady.map((s) => s.id === "roblox" ? { ...s, ready: false } : s);
  const res = ZSTarget.resolve({
    prompt: "overhaul Roblox Studio DataModel script",
    servers: offlineRbx,
    isSdd: true,
  });
  assert.strictEqual(res.primary, "antigravity");
  assert.strictEqual(res.companion, null);
  assert.strictEqual(res.pendingCompanion, "roblox");
  assert.ok(res.warning.includes("roblox"));
});

test("readiness fallback ladder: closed IDEs fall back to files", () => {
  const closed = serversAllReady.map((s) => (s.id === "antigravity" || s.id === "vscode") ? { ...s, ready: false } : s);
  const res = ZSTarget.resolve({ prompt: "write a helper script", servers: closed });
  assert.strictEqual(res.primary, "files");
  assert.strictEqual(res.fallbackFrom, "antigravity");
  assert.strictEqual(res.confidence, "fallback");
});

test("explicit path outside ready workspaces selects files", () => {
  const res = ZSTarget.resolve({
    prompt: "organize files in C:\\Users\\ENKIU\\Downloads\\invoices\\scan.pdf",
    servers: serversAllReady,
  });
  assert.strictEqual(res.primary, "files");
  assert.strictEqual(res.projectRoot, "C:/Users/ENKIU/Downloads/invoices");
});

test("workspace path affinity beats focused IDE", () => {
  const res = ZSTarget.resolve({
    prompt: "refactor C:/Users/dev/OtherRepo/src/app.ts",
    servers: serversAllReady,
  });
  assert.strictEqual(res.primary, "vscode");
  assert.strictEqual(res.projectRoot, "C:/Users/dev/OtherRepo");
});

test("explicit pin warns instead of silently overriding when offline", () => {
  const res = ZSTarget.resolve({
    prompt: "check logcat",
    slashTarget: "android",
    servers: serversAllReady,
  });
  assert.strictEqual(res.mode, "pinned");
  assert.strictEqual(res.primary, "android");
  assert.strictEqual(res.lockedByUser, true);
  assert.ok(res.warning.includes("offline"));
});

test("session continuity preserves healthy auto target on follow-up", () => {
  const prev = {
    mode: "auto",
    primary: "vscode",
    companion: null,
    pendingCompanion: null,
    projectRoot: "C:/Users/dev/OtherRepo",
    reason: "workspace:vscode",
    lockedByUser: false,
  };
  const res = ZSTarget.resolve({
    prompt: "continue and fix that test",
    sessionTarget: prev,
    servers: serversAllReady,
  });
  assert.strictEqual(res.primary, "vscode");
});

test("formatPillLabel & buildSwitchDelta", () => {
  const names = { antigravity: "Antigravity", roblox: "Studio", files: "My files" };
  assert.strictEqual(ZSTarget.formatPillLabel({ mode: "auto", primary: "antigravity", companion: "roblox" }, (id) => names[id]), "Auto · Antigravity + Studio");
  assert.strictEqual(ZSTarget.formatPillLabel({ mode: "pinned", primary: "files" }, (id) => names[id]), "My files");
  const delta = ZSTarget.buildSwitchDelta({
    prev: { primary: "vscode" },
    next: { primary: "files" },
    tools: [{ name: "list_dir", description: "List folder", inputSchema: { properties: { path: {} } } }],
    extraRules: "Use forward slashes.",
  });
  assert.ok(delta.includes("[SNAPGENT TARGET SWITCH]"));
  assert.ok(delta.includes("Removed target(s): vscode"));
  assert.ok(delta.includes("Added target(s): files"));
  assert.ok(delta.includes("list_dir(path)"));
});

test("domain-specific paths outside IDE workspace route to domain MCP before files", () => {
  const serversWithWordAndAndroid = [
    ...serversAllReady.map((s) => s.id === "android" ? { ...s, ready: true } : s),
    { id: "word", alive: true, ready: true, tools: 15, workspace: null, focused: false, checked_at: 150 },
  ];
  const reaRes = ZSTarget.resolve({
    prompt: "decompile C:/Users/me/Downloads/sample.exe",
    servers: serversWithWordAndAndroid,
  });
  assert.strictEqual(reaRes.primary, "rea");

  const wordRes = ZSTarget.resolve({
    prompt: "format C:/Users/me/Documents/doc.docx",
    servers: serversWithWordAndAndroid,
  });
  assert.strictEqual(wordRes.primary, "word");

  const apkRes = ZSTarget.resolve({
    prompt: "install C:/Users/me/Downloads/app.apk with adb",
    servers: serversWithWordAndAndroid,
  });
  assert.strictEqual(apkRes.primary, "android");
});

test("pendingCompanion promotes when online and demotes when offline in pinned and auto continuity", () => {
  const pinnedPending = {
    mode: "pinned",
    primary: "antigravity",
    companion: null,
    pendingCompanion: "roblox",
    projectRoot: "C:/Users/dev/HutanLarangan",
    lockedByUser: true,
  };
  const pinnedPromoted = ZSTarget.resolve({
    prompt: "next step",
    sessionTarget: pinnedPending,
    servers: serversAllReady,
  });
  assert.strictEqual(pinnedPromoted.companion, "roblox");
  assert.strictEqual(pinnedPromoted.pendingCompanion, null);

  const offlineRbx = serversAllReady.map((s) => s.id === "roblox" ? { ...s, ready: false } : s);
  const pinnedDemoted = ZSTarget.resolve({
    prompt: "next step",
    sessionTarget: pinnedPromoted,
    servers: offlineRbx,
  });
  assert.strictEqual(pinnedDemoted.companion, null);
  assert.strictEqual(pinnedDemoted.pendingCompanion, "roblox");

  const autoPending = {
    mode: "auto",
    primary: "vscode",
    companion: null,
    pendingCompanion: "roblox",
    projectRoot: "C:/Users/dev/OldRepo",
    lockedByUser: false,
  };
  const autoPromoted = ZSTarget.resolve({
    prompt: "keep going",
    sessionTarget: autoPending,
    servers: serversAllReady,
  });
  assert.strictEqual(autoPromoted.companion, "roblox");
  assert.strictEqual(autoPromoted.pendingCompanion, null);
  assert.strictEqual(autoPromoted.projectRoot, "C:/Users/dev/OtherRepo");
});

test("scoreDomains extension matching avoids false positives on .bin/.sol/.dockerignore", () => {
  const serversWithWord = [
    ...serversAllReady,
    { id: "word", alive: true, ready: true, tools: 15, workspace: null, focused: false, checked_at: 150 },
  ];
  const binRes = ZSTarget.resolve({ prompt: "check node_modules/.bin/eslint in repo", servers: serversWithWord });
  assert.strictEqual(binRes.primary, "antigravity");

  const solRes = ZSTarget.resolve({ prompt: "edit Token.sol contract", servers: serversWithWord });
  assert.strictEqual(solRes.primary, "antigravity");

  const dockRes = ZSTarget.resolve({ prompt: "update .dockerignore", servers: serversWithWord });
  assert.strictEqual(dockRes.primary, "antigravity");
});

test("edge cases: pathInside root '/', root file parentIfFile, dot-directory, parseTargetSpec('auto+vscode')", () => {
  assert.strictEqual(ZSTarget.pathInside("/a", "/"), true);
  const rootFileRes = ZSTarget.resolve({ prompt: "open C:/a.txt", servers: serversAllReady });
  assert.strictEqual(rootFileRes.primary, "files");
  assert.strictEqual(rootFileRes.projectRoot, "C:/");

  const dotDirRes = ZSTarget.resolve({ prompt: "open C:/me/app.v2", servers: serversAllReady });
  assert.strictEqual(dotDirRes.primary, "files");
  assert.strictEqual(dotDirRes.projectRoot, "C:/me/app.v2");

  const spec = ZSTarget.parseTargetSpec("auto+vscode");
  assert.deepStrictEqual(spec, { mode: "pinned", primary: "vscode", companion: null });
});

console.log(`ALL ${passed} ZSTarget tests passed.`);
