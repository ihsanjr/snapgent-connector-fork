// Node smoke tests for core/config.js system-prompt markers + core/main.js session/agent UX guards.
// Run: node test-config-session.js. Not shipped.
const fs = require("fs");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

global.window = global;
global.chrome = {
  runtime: { getManifest: () => ({ version: "3.10.1" }) },
  storage: { local: { get: (_k, cb) => cb && cb({}), set: () => {} } },
};

const configSrc = fs.readFileSync(__dirname + "/core/config.js", "utf8");
const ZS = new Function(configSrc + "; return ZS;")();

ok("ZS.SYS_MARKER is exported", typeof ZS.SYS_MARKER === "string" && ZS.SYS_MARKER.length > 0);
ok("ZS.isSystemPrompt is exported", typeof ZS.isSystemPrompt === "function");

// 1. buildSystemPrompt prepends SYS_MARKER on non-Roblox targets as well as Roblox.
for (const targetServer of ["antigravity", "vscode", "roblox", "word", "rea"]) {
  const prompt = ZS.buildSystemPrompt({
    siteName: "Claude",
    targetServer,
    targetName: targetServer,
  });
  ok(
    `buildSystemPrompt includes SYS_MARKER for ${targetServer}`,
    typeof prompt === "string" && prompt.startsWith(ZS.SYS_MARKER)
  );
  ok(
    `ZS.isSystemPrompt recognizes generated prompt for ${targetServer}`,
    ZS.isSystemPrompt(prompt) === true
  );
}

// 2. Legacy non-marker prompts from older versions are still recognized, while normal prose is not.
ok(
  "ZS.isSystemPrompt recognizes legacy CONTEXT snapgentV3 header",
  ZS.isSystemPrompt("CONTEXT: snapgentV3 is a browser extension that sends your plain-text JSON commands...") === true
);
ok(
  "ZS.isSystemPrompt rejects ordinary user text",
  ZS.isSystemPrompt("Please explain why the Rust build failed.") === false
);

// 3. Static contract checks on core/main.js for session/subagent/dead-end fixes.
const mainSrc = fs.readFileSync(__dirname + "/core/main.js", "utf8");
ok("core/main.js uses ZS.isSystemPrompt helper", mainSrc.includes("ZS.isSystemPrompt"));
ok("core/main.js supports allowExisting session bootstrap", mainSrc.includes("allowExisting"));
ok("core/main.js renders start-existing action instead of dead-end", mainSrc.includes("start-existing"));
ok("core/main.js waits for P.getEditor() in runSubagentTask", mainSrc.includes("P.getEditor()"));
ok("core/main.js calls P.ensureComposerReady instead of dead P.ensureMode", mainSrc.includes("ensureComposerReady") && !mainSrc.includes("ensureMode"));
ok("core/main.js uses dynamic targetNameHtml() workspace label", mainSrc.includes("${targetNameHtml()} workspace"));
