// Guards the popup's approval-mode control (report 2026-12-02:
//   "untuk approval mode aku sudah klik turbo lalu ketika dia menyuruh
//    konfirmasi, aku klik oke, dan hasilnya masih berada di mode ask").
//
// Chrome keeps running an extension's service worker from the build it was
// last reloaded with, while popup.html and popup.js are read fresh from disk.
// A profile last reloaded on 2026-11-22, before approval modes existed
// (2026-11-28), showed the Turbo option. Its background answered
// set_approval_mode with "unknown message", and the popup snapped back to Ask
// without a word (measured: the bridge log held no "approval mode" line at all).
//
// popup.js is a browser page script, so the two pure helpers are lifted out of
// the source and run in a sandbox; the wiring is checked at source level.
// Run: node test-popup.js
const fs = require("fs");
const vm = require("vm");

const src = fs.readFileSync(__dirname + "/popup.js", "utf8");

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name); }
}

// Returns the full text of a top-level `function name(...) { ... }`.
function liftFunction(name) {
  const start = src.indexOf("function " + name + "(");
  if (start < 0) return "";
  const open = src.indexOf(") {", start) + 2;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  return "";
}

function liftConst(name) {
  const m = src.match(new RegExp("const " + name + " = [^;]+;"));
  return m ? m[0] : "";
}

const lifted = [
  liftConst("STALE_BG_HINT"),
  liftConst("APPROVAL_MODES"),
  liftFunction("approvalModeView"),
  liftFunction("approvalModeError"),
].join("\n");
const box = {};
let loaded = true;
try {
  vm.runInNewContext(lifted + "\nthis.out = { STALE_BG_HINT, approvalModeView, approvalModeError };", box);
} catch (e) {
  loaded = false;
  console.log("      could not load the helpers: " + e.message);
}
ok("popup.js defines the approval-mode helpers", loaded && box.out);

if (loaded && box.out) {
  const { STALE_BG_HINT, approvalModeView, approvalModeError } = box.out;
  const live = { connected: true, canApprove: true };

  // ── 1. A background without approval modes is named, not hidden ──────────
  const stale = approvalModeView({ connected: true, canApprove: true });
  ok("a background that does not report approvalMode locks the control",
    stale.disabled === true && stale.mode === "ask");
  ok("and tells the user to reload the extension",
    stale.hint === STALE_BG_HINT && /chrome:\/\/extensions/.test(STALE_BG_HINT) && /Reload/.test(STALE_BG_HINT));
  ok("that hint is shown as a warning", stale.alert === true);

  // ── 2. A current background keeps today's behaviour ──────────────────────
  const turbo = approvalModeView({ ...live, approvalMode: "turbo" });
  ok("turbo is shown, enabled and flagged",
    turbo.mode === "turbo" && turbo.disabled === false && turbo.alert === true && /^TURBO ON/.test(turbo.hint));
  const ask = approvalModeView({ ...live, approvalMode: "ask" });
  ok("ask is shown plainly", ask.mode === "ask" && ask.alert === false && /^Ask:/.test(ask.hint));
  const edits = approvalModeView({ ...live, approvalMode: "auto_edit" });
  ok("auto_edit keeps its hint", edits.mode === "auto_edit" && /^Auto-accept edits/.test(edits.hint));
  const caller = approvalModeView({ connected: true, canApprove: false, approvalMode: "ask" });
  ok("a caller-only connection cannot change the mode",
    caller.disabled === true && /Approver access required/.test(caller.hint));
  const offline = approvalModeView({ connected: false, canApprove: true, approvalMode: "ask" });
  ok("the control is locked while the bridge is offline", offline.disabled === true);

  // ── 3. A refused change says why ─────────────────────────────────────────
  const err = "Mode not changed: bridge did not respond in time";
  const failed = approvalModeView({ ...live, approvalMode: "ask" }, err);
  ok("a refused change shows its reason as a warning",
    failed.hint === err && failed.alert === true && failed.mode === "ask");
  ok("'unknown message' from an old background maps to the reload hint",
    approvalModeError({ ok: false, error: "unknown message" }) === STALE_BG_HINT);
  ok("no reply at all maps to the reload hint", approvalModeError(undefined) === STALE_BG_HINT);
  ok("a bridge refusal keeps the bridge's own reason",
    /^Mode not changed: Client is not authorized/.test(
      approvalModeError({ ok: false, error: "Client is not authorized to change the approval mode (approver token required)." })));
}

// ── 4. The popup is wired to the helpers ───────────────────────────────────
const renderBody = (src.match(/function render\(s\) \{[\s\S]*?\n\}\r?\n/) || [""])[0];
ok("render() draws the control from approvalModeView",
  /approvalModeView\(s, approvalModeErr\)/.test(renderBody));
const changeBody = (src.match(/approvalModeSel\.addEventListener\("change"[\s\S]*?\n  \}\);/) || [""])[0];
ok("a failed change records its reason instead of reverting silently",
  /approvalModeErr = approvalModeError\(/.test(changeBody));
ok("a missing reply (chrome.runtime.lastError) counts as a failure",
  /chrome\.runtime\.lastError/.test(changeBody));
ok("a new attempt clears the old reason", /approvalModeErr = "";/.test(changeBody));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
