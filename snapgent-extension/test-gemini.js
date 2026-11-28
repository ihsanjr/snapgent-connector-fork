// Node regression tests for providers/gemini.js and overlay.css pointer-events on Gemini.
// Run: node test-gemini.js. Not shipped.
const fs = require("fs");
const assert = require("assert");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

const cssSrc = fs.readFileSync(__dirname + "/overlay.css", "utf8");
const geminiSrc = fs.readFileSync(__dirname + "/providers/gemini.js", "utf8");

// 1. Verify overlay.css restores pointer-events: auto on #zs-bar and interactive popovers.
const peMatch = cssSrc.match(/:is\(([^)]+)\)\s*\{\s*pointer-events:\s*auto;/);
const peTargets = peMatch ? peMatch[1] : "";
ok(
  "overlay.css sets pointer-events: auto on #zs-bar and interactive overlays",
  Boolean(peMatch)
  && peTargets.includes("#zs-bar")
  && peTargets.includes("#zs-unstable")
  && peTargets.includes("#zs-menu")
  && peTargets.includes("#zs-target-menu")
);
ok(
  "overlay.css keeps #zs-bar non-interactive when Gemini hides .input-area-container (.hide-input)",
  /\.input-area-container\.hide-input\s*>\s*#zs-bar\s*\{\s*pointer-events:\s*none;/.test(cssSrc)
);
ok(
  "overlay.css hides #zs-unstable when [hidden] is set",
  /#zs-unstable\[hidden\]\s*\{\s*display:\s*none;/.test(cssSrc)
);

// 2. Verify providers/gemini.js barMount mounts directly before input-area-v2 inside .input-area-container.
const inputAreaEl = { tagName: "INPUT-AREA-V2" };
const containerEl = {
  tagName: "DIV",
  className: "input-area-container ng-trigger ng-trigger-inputAreaAnimation is-zero-state",
  children: [inputAreaEl],
};
inputAreaEl.parentElement = containerEl;

global.window = {};
global.location = { pathname: "/app" };
global.document = {
  querySelector(sel) {
    if (sel === "input-area-v2") return inputAreaEl;
    return null;
  },
  querySelectorAll() { return []; },
  addEventListener() {},
};

const provider = new Function(geminiSrc + "; return ZSProvider;")();
const mount = provider.barMount();
assert.ok(mount, "barMount should return a mount descriptor");
ok(
  "gemini.js barMount targets .input-area-container before input-area-v2",
  mount.parent === containerEl && mount.before === inputAreaEl
);
