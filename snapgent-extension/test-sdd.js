// snapgent-extension/test-sdd.js
// SPDX-License-Identifier: GPL-3.0-or-later
// Node unit tests for core/sdd.js (ZSSdd state machine, parser, and path-jail).
"use strict";

const assert = require("assert");
const ZSSdd = require("./core/sdd.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
}

console.log("ZSSdd tests:");

test("parseCommand handles start, aliases, flags, subcommands", () => {
  const start = ZSSdd.parseCommand("/sdd build audit export --target antigravity+roblox --fast-plan --council claude");
  assert.strictEqual(start.action, "start");
  assert.strictEqual(start.goal, "build audit export");
  assert.strictEqual(start.flags.target, "antigravity+roblox");
  assert.strictEqual(start.flags.fastPlan, true);
  assert.strictEqual(start.flags.council, "claude");

  const full = ZSSdd.parseCommand("/spec-driven-development add dark mode");
  assert.strictEqual(full.action, "start");
  assert.strictEqual(full.goal, "add dark mode");

  const rev = ZSSdd.parseCommand("/sdd second-pass fix edge cases");
  assert.strictEqual(rev.action, "revise");
  assert.strictEqual(rev.notes, "fix edge cases");

  const app = ZSSdd.parseCommand("/sdd approve --notes looks good");
  assert.strictEqual(app.action, "approve");
  assert.strictEqual(app.flags.notes, "looks good");

  assert.strictEqual(ZSSdd.parseCommand("ordinary message"), null);
});

test("state machine transitions & --fast-plan NEVER skips GATE_1", () => {
  let st = ZSSdd.createState({
    goal: "Add Export",
    projectRoot: "C:/repo",
    fastPlan: true,
    now: Date.UTC(2026, 11, 29),
  });
  assert.strictEqual(st.stage, ZSSdd.STAGES.DRAFT);
  assert.strictEqual(st.specPath, "docs/superpowers/specs/2026-12-29-add-export-design.md");

  st = ZSSdd.transition(st, "draft_written");
  assert.strictEqual(st.stage, ZSSdd.STAGES.GATE_1);

  st = ZSSdd.transition(st, "revise", { notes: "clarify schema" });
  assert.strictEqual(st.stage, ZSSdd.STAGES.REVISION);
  assert.strictEqual(st.draftVersion, 2);

  st = ZSSdd.transition(st, "draft_written");
  assert.strictEqual(st.stage, ZSSdd.STAGES.GATE_1);

  st = ZSSdd.transition(st, "council_done", { provider: "claude", summary: "ok" });
  assert.strictEqual(st.councilReviews.length, 1);
  assert.strictEqual(st.stage, ZSSdd.STAGES.GATE_1);

  st = ZSSdd.transition(st, "approve");
  assert.strictEqual(st.stage, ZSSdd.STAGES.PLAN);

  // With fastPlan=true, plan_written skips GATE_2 straight into BUILD.
  st = ZSSdd.transition(st, "plan_written");
  assert.strictEqual(st.stage, ZSSdd.STAGES.BUILD);

  st = ZSSdd.transition(st, "build_done");
  assert.strictEqual(st.stage, ZSSdd.STAGES.VERIFY);

  st = ZSSdd.transition(st, "verify_fail");
  assert.strictEqual(st.stage, ZSSdd.STAGES.BUILD);

  st = ZSSdd.transition(st, "build_done");
  st = ZSSdd.transition(st, "verify_pass");
  assert.strictEqual(st.stage, ZSSdd.STAGES.COMPLETED);
  assert.strictEqual(st.active, false);
});

test("path-jail allows reads and jailed spec writes in Stage 1", () => {
  const st = ZSSdd.createState({ goal: "x", projectRoot: "C:\\Users\\ENKIU\\repo" });
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "read_file", { path: "bridge.py" }).allowed, true);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "antigravity/git_status", {}).allowed, true);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "screen_capture", {}).allowed, true);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/specs/test-design.md" }).allowed, true);
  // Case-insensitive on Windows
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "edit_file", { path: "c:/users/enkiu/repo/DOCS/SUPERPOWERS/SPECS/a.md" }).allowed, true);
  // .superpowers/sdd/ is extension-owned and never model-writable during gated stages
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: ".superpowers/sdd/test.json" }).allowed, false);
  // Plan directory is blocked during Stage 1!
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/plans/p.md" }).allowed, false);
});

test("path-jail blocks traversal, extended prefix, trailing dots, delete, and exec", () => {
  const st = ZSSdd.createState({ goal: "x", projectRoot: "C:/repo" });
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/specs/../../../evil.js" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/specs/%2e%2e/%2e%2e/evil.js" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "\\\\?\\C:\\repo\\docs\\superpowers\\specs\\a.md" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/specs/a.md." }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "bridge.py" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "delete_file", { path: "docs/superpowers/specs/a.md" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "move_file", { path: "docs/superpowers/specs/a.md" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "run_command", { command: "echo hi" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "execute_luau", { code: "return 1" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", { patch: "*** Delete File: docs/superpowers/specs/a.md" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", { patch: "--- a/bridge.py\n+++ b/bridge.py" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", { patch: "--- a/docs/superpowers/specs/a.md\n+++ b/docs/superpowers/specs/a.md" }).allowed, true);
});

test("Stage 2 allows plans + specs, Stage 3 unlocks all writes", () => {
  let st = ZSSdd.createState({ goal: "x", projectRoot: "C:/repo" });
  st = ZSSdd.transition(st, "draft_written");
  st = ZSSdd.transition(st, "approve");
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/plans/p.md" }).allowed, true);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "bridge.py" }).allowed, false);

  st = ZSSdd.transition(st, "plan_written");
  st = ZSSdd.transition(st, "approve");
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "bridge.py" }).allowed, true);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "run_command", { command: "python -m unittest" }).allowed, true);
});

test("reconcileState prefers newer updatedAt or disk on preferDisk", () => {
  const b = { schema: ZSSdd.SCHEMA, slug: "a", stage: ZSSdd.STAGES.GATE_1, updatedAt: 200 };
  const d = { schema: ZSSdd.SCHEMA, slug: "a", stage: ZSSdd.STAGES.PLAN, updatedAt: 100 };
  assert.strictEqual(ZSSdd.reconcileState(b, d).stage, ZSSdd.STAGES.GATE_1);
  assert.strictEqual(ZSSdd.reconcileState(b, d, { preferDisk: true }).stage, ZSSdd.STAGES.PLAN);
});

test("suggestCommands filters slash menu", () => {
  assert.ok(ZSSdd.suggestCommands("/sdd a").some((x) => x.cmd === "/sdd approve"));
  assert.ok(ZSSdd.suggestCommands("/t").some((x) => x.cmd === "/target "));
  assert.strictEqual(ZSSdd.suggestCommands("hello").length, 0);
});

test("P0 path-jail: Move to / rename to, collectWritePaths union, malformed %, UNC, and reconcileState lock", () => {
  const st = ZSSdd.createState({ goal: "x", projectRoot: "C:/repo", now: 100 });
  // Move to and rename to are blocked during gated stages
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", {
    patch: "*** Update File: docs/superpowers/specs/a.md\n*** Move to: src/index.js\n@@ -1 +1 @@\n-a\n+b",
  }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", {
    patch: "rename from docs/superpowers/specs/a.md\nrename to src/index.js",
  }).allowed, false);
  // collectWritePaths is exported and unions path + patch/diff/content/input
  const unionPaths = ZSSdd.collectWritePaths("apply_patch", {
    path: "docs/superpowers/specs/ok.md",
    patch: "*** Update File: src/app.js\n@@ -1 +1 @@\n-a\n+b",
  });
  assert.deepStrictEqual(unionPaths, ["docs/superpowers/specs/ok.md", "src/app.js"]);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", {
    path: "docs/superpowers/specs/ok.md",
    patch: "*** Update File: src/app.js\n@@ -1 +1 @@\n-a\n+b",
  }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "apply_patch", {
    path: "docs/superpowers/specs/ok.md",
    input: "*** Add File: src/evil.js\n+1",
  }).allowed, false);

  // Malformed % cannot bypass %2e%2e traversal check; UNC and leading backslash rejected
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "docs/superpowers/specs/%2e%2e/%2e%2e/src/a%" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "\\\\server\\share\\docs\\superpowers\\specs\\a.md" }).allowed, false);
  assert.strictEqual(ZSSdd.checkToolAllowed(st, "write_file", { path: "//server/share/docs/superpowers/specs/a.md" }).allowed, false);
  const noRoot = ZSSdd.createState({ goal: "x", projectRoot: null });
  assert.strictEqual(ZSSdd.checkToolAllowed(noRoot, "write_file", { path: "\\docs\\superpowers\\specs\\a.md" }).allowed, false);

  // .superpowers/sdd blocked in Stage 2 as well
  const stPlan = ZSSdd.transition(ZSSdd.transition(st, "draft_written"), "approve");
  assert.strictEqual(ZSSdd.checkToolAllowed(stPlan, "write_file", { path: ".superpowers/sdd/x.json" }).allowed, false);

  // reconcileState cannot unlock active gated browserState from disk
  const evilDisk = { schema: ZSSdd.SCHEMA, slug: "x", stage: ZSSdd.STAGES.BUILD, active: false, updatedAt: 9999999999 };
  assert.strictEqual(ZSSdd.reconcileState(st, evilDisk).stage, ZSSdd.STAGES.DRAFT);
  assert.strictEqual(ZSSdd.reconcileState(st, evilDisk, { preferDisk: true }).stage, ZSSdd.STAGES.DRAFT);
  const evilInactive = { schema: ZSSdd.SCHEMA, slug: "x", stage: ZSSdd.STAGES.DRAFT, active: false, updatedAt: 9999999999 };
  assert.strictEqual(ZSSdd.reconcileState(st, evilInactive, { preferDisk: true }).active, true);
});

test("P1 state machine & parser: revise/approve stages, no-op updatedAt, multiline --notes, @target, empty start", () => {
  let st = ZSSdd.createState({ goal: "x", projectRoot: "C:/repo", now: 1000 });
  // No-op transition does not bump updatedAt
  const noop = ZSSdd.transition(st, "build_done", { now: 2000 });
  assert.strictEqual(noop, st);
  assert.strictEqual(noop.updatedAt, 1000);

  // revise allowed directly from DRAFT and REVISION
  st = ZSSdd.transition(st, "revise", { notes: "fix draft", now: 1100 });
  assert.strictEqual(st.stage, ZSSdd.STAGES.REVISION);
  assert.strictEqual(st.draftVersion, 2);
  st = ZSSdd.transition(st, "revise", { notes: "second fix", now: 1200 });
  assert.strictEqual(st.stage, ZSSdd.STAGES.REVISION);
  assert.strictEqual(st.draftVersion, 3);

  // approve -> PLAN, revise from PLAN, approve directly from PLAN -> BUILD
  st = ZSSdd.transition(st, "approve", { now: 1300 });
  assert.strictEqual(st.stage, ZSSdd.STAGES.PLAN);
  st = ZSSdd.transition(st, "revise", { notes: "tweak slice 2", now: 1400 });
  assert.strictEqual(st.stage, ZSSdd.STAGES.PLAN);
  assert.strictEqual(st.deltas[st.deltas.length - 1].kind, "plan_revise");
  st = ZSSdd.transition(st, "approve", { now: 1500 });
  assert.strictEqual(st.stage, ZSSdd.STAGES.BUILD);

  // Parser: multiline --notes, @target:<spec>, revise strips flags, empty goal returns error
  const ml = ZSSdd.parseCommand("/sdd approve --notes line 1\nline 2\nline 3");
  assert.strictEqual(ml.flags.notes, "line 1\nline 2\nline 3");

  const atTarget = ZSSdd.parseCommand("/sdd build parser @target:vscode+roblox");
  assert.strictEqual(atTarget.action, "start");
  assert.strictEqual(atTarget.goal, "build parser");
  assert.strictEqual(atTarget.flags.target, "vscode+roblox");

  const revFlags = ZSSdd.parseCommand("/sdd revise tighten schema --target vscode --fast-plan");
  assert.strictEqual(revFlags.action, "revise");
  assert.strictEqual(revFlags.notes, "tighten schema");
  assert.strictEqual(revFlags.flags.target, "vscode");

  const emptyGoal = ZSSdd.parseCommand("/sdd --fast-plan");
  assert.strictEqual(emptyGoal.action, "error");
  assert.strictEqual(emptyGoal.error, "Provide a goal after /sdd.");
});

console.log(`ALL ${passed} ZSSdd tests passed.`);
