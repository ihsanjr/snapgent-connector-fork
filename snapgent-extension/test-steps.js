// Node tests for core/steps.js (run: node test-steps.js). Not shipped.
// Part 1: the words on a tool card. Part 2: the record of steps.
const S = require("./core/steps.js");
const fs = require("fs");
const read = (rel) => fs.readFileSync(__dirname + rel, "utf8").replace(/\r\n/g, "\n");
const main = read("/core/main.js");

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name); }
}
const eq = (name, got, want) => ok(name + (got === want ? "" : `  got ${JSON.stringify(got)}`), got === want);
const call = (tool, args) => ({ tool, arguments: args });

// ── 1. What a call is about ────────────────────────────────────────────────
// A card used to say `path: src/core/parser.ts` while it ran and then swapped
// that for the first line of the output, so a finished read_file card no longer
// said WHICH file was read.
eq("a file tool names the file, without the argument's own name", S.target(call("read_file", { path: "src/core/parser.ts" })), "src/core/parser.ts");
eq("... with the lines that were asked for", S.target(call("read_file_lines", { path: "a.ts", start_line: 1, end_line: 80 })), "a.ts:1-80");
eq("... in either spelling", S.target(call("read_file", { path: "a.ts", startLine: 5 })), "a.ts:5");
eq("a search names what it looks for, and where", S.target(call("search_files", { path: "src", query: "parseToolCalls" })), "parseToolCalls in src");
eq("... and leaves out a place that says nothing", S.target(call("search_files", { path: ".", query: "x1" })), "x1");
eq("... with a file pattern", S.target(call("grep_search", { query: "parse", includePattern: "src/**" })), "parse in src/**");
eq("a move names both ends", S.target(call("move_file", { source: "a.ts", destination: "b.ts" })), "a.ts to b.ts");
eq("a command shows the whole command", S.target(call("run_command", { command: "npm", args: ["run", "test"] })), "npm run test");
eq("several files: the first and the rest as a number", S.target(call("read_files", { paths: ["a.ts", "b.ts", "c.ts"] })), "a.ts and 2 more");
eq("code: its first real line", S.target(call("execute_luau", { code: "\n-- set up\nlocal p = workspace.Part\nprint(p)" })), "local p = workspace.Part");
eq("an argument nobody planned for keeps its name", S.target(call("spin", { speed: 4 })), "speed: 4");
eq("no arguments, nothing to say", S.target(call("git_status", {})), "");
eq("no call, nothing to say", S.target(null), "");
ok("a long path keeps its file name", /^….*\/very-long-file-name\.ts$/.test(S.target(call("read_file", { path: "packages/one/two/three/four/five/six/seven/eight/nine/very-long-file-name.ts" }))));
ok("a long command is cut at its end", (() => { const t = S.target(call("run_command", { command: "x".repeat(400) })); return t.length <= 90 && t.endsWith("…"); })());
eq("line breaks never reach the card", S.target(call("run_command", { command: "git  status\n --short" })), "git status --short");

// ── 2. Why a call failed ───────────────────────────────────────────────────
eq("the reason, without our own wrapper", S.reason("ERROR calling 'grep_search': Pattern folder src/** was not found."), "Pattern folder src/** was not found.");
eq("... also for a plain ERROR", S.reason("ERROR: the command was not run - stopped by the user."), "the command was not run - stopped by the user.");
eq("... and for a tool that reports its own failure", S.reason("Output of 'x':\nTraceback: boom\nmore"), "Traceback: boom");
eq("... first line that says something", S.reason("ERROR calling 'x':\n\n  no such file  \nhint"), "no such file");
ok("a very long reason is cut", S.reason("ERROR: " + "y".repeat(900)).length <= 200);

// ── 3. The numbers of a call ───────────────────────────────────────────────
{
  const n = (t) => JSON.stringify(S.splitDetail(t));
  eq("the time stands apart from the summary and the token counts",
    n("src/a.ts · 6 lines · in ~38 tok · out ~50 tok · 313ms"), JSON.stringify({ main: "src/a.ts · 6 lines", tokens: "in ~38 tok · out ~50 tok", time: "313ms" }));
  eq("a time alone", n("src/core · 2.0s"), JSON.stringify({ main: "src/core", tokens: "", time: "2.0s" }));
  eq("while the command is being written the count IS the news", n("~37 tokens · 1s"), JSON.stringify({ main: "~37 tokens", tokens: "", time: "1s" }));
  eq("nothing", n(""), JSON.stringify({ main: "", tokens: "", time: "" }));
  eq("a summary that merely looks like a number is left alone", n("timeout: 30s · retries"), JSON.stringify({ main: "timeout: 30s · retries", tokens: "", time: "" }));
  eq("the opened card spells the numbers out", S.numbers("in ~38 tok · out ~1.2k tok", "313ms"), "Sent ~38 tokens. Returned ~1.2k tokens. Took 313ms.");
  eq("... only the ones it has", S.numbers("in ~38 tok", ""), "Sent ~38 tokens.");
  eq("... and nothing when it has none", S.numbers("", ""), "");
}

// ── 4. Wiring ──────────────────────────────────────────────────────────────
{
  const lists = JSON.parse(read("/manifest.json")).content_scripts.map((c) => c.js).filter((js) => js.includes("core/main.js"));
  ok("manifest loads core/steps.js before core/main.js in every content script",
    lists.length >= 14 && lists.every((js) => js.includes("core/steps.js") && js.indexOf("core/steps.js") < js.indexOf("core/main.js")));
  const settled = (main.match(/function settledDetail\([\s\S]*?\n  \}/) || [""])[0];
  ok("a finished card says what it worked on, a failed one says why",
    /ZSSteps\.reason\(/.test(settled) && /argSummary\(call\)/.test(settled));
  ok("the loop and a reloaded chat use the same words", (main.match(/settledDetail\(/g) || []).length >= 3);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
