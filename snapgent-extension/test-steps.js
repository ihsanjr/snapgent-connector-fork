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

// ── 5. The record ──────────────────────────────────────────────────────────
{
  let now = 1000;
  const r = S.create({ max: 5, bodyMax: 40, now: () => now });
  let changes = 0;
  r.onChange(() => { changes++; });
  const a = r.open({ key: "/c/1", turn: "k1", name: "read_file", target: "a.ts", card: { text: '{"path":"a.ts"}' } });
  ok("an open step is running, and the listeners hear of it", r.list("/c/1")[0].phase === "run" && changes === 1);
  eq("the elapsed time of a running step is live", (now = 1400, r.list("/c/1")[0].ms), 400);
  r.settle(a, { phase: "done", detail: "a.ts · 6 lines", returned: "x".repeat(90), tokIn: 9, tokOut: 50, ms: 313 });
  const one = r.list("/c/1")[0];
  ok("a settled step keeps its words, its numbers and what came back", one.phase === "done" && one.detail === "a.ts · 6 lines" && one.ms === 313 && one.tokOut === 50);
  ok("a long body is cut, and says so", one.returned.length < 90 && /50 more characters/.test(one.returned));
  r.settle(a, { phase: "err", detail: "late" });
  eq("a step settles once", r.list("/c/1")[0].phase, "done");

  r.open({ key: "/c/1", turn: "k2", name: "grep_search", target: "x" });
  r.open({ key: "/c/1", turn: "k3", name: "get_errors", target: "" });
  eq("two steps never run at once: the one left behind was stopped", r.list("/c/1")[1].phase, "stopped");
  r.closeOpen("stopped");
  ok("the end of a run leaves nothing running", r.list("/c/1").every((s) => s.phase !== "run"));
  ok("another chat has its own list", r.list("/c/2").length === 0);
  ok("a caller cannot change the record", (() => { r.list("/c/1")[0].name = "zz"; return r.list("/c/1")[0].name === "read_file"; })());
  eq("found by its turn, the latest call of that turn", r.byTurn("/c/1", "k2").name, "grep_search");
  ok("no such turn", r.byTurn("/c/1", "k9") === null && r.byTurn("/c/2", "k1") === null);

  // A new chat has no address until the site gives it one, in the middle of a run.
  const fresh = S.create({ now: () => now });
  fresh.settle(fresh.open({ key: "", turn: "k1", name: "one" }), { phase: "done", ms: 5 });
  fresh.settle(fresh.open({ key: "/c/9", turn: "k2", name: "two" }), { phase: "err", detail: "no", ms: 7 });
  eq("steps taken before the chat had an address stay with it", fresh.list("/c/9").map((s) => s.name).join(), "one,two");
  eq("... and the next new chat starts empty", fresh.list("").length, 0);

  for (let i = 0; i < 9; i++) r.settle(r.open({ key: "/c/1", turn: "m" + i, name: "n" + i }), { phase: "done", ms: 1 });
  ok("the record has an end: the oldest steps go first", r.list("/c/1").length === 5 && r.list("/c/1")[4].name === "n8");

  const sum = S.summary([
    { phase: "done", ms: 61000, tokIn: 10, tokOut: 1000 }, { phase: "err", ms: 19000, tokIn: 5, tokOut: 200 },
    { phase: "stopped", ms: 0 }, { phase: "run", ms: 3000 }]);
  ok("the summary counts steps, failures and time", sum.total === 4 && sum.failed === 1 && sum.ms === 83000 && sum.running === true);
  eq("... in words", S.summaryLine(sum), "4 steps, 1 failed · 1m 23s of tool time · ~1.2k tokens returned");
  eq("... for one step", S.summaryLine(S.summary([{ phase: "done", ms: 313 }])), "1 step · 313ms of tool time");
  eq("... for none", S.summaryLine(S.summary([])), "No steps yet");
  eq("times", [0, 313, 1400, 59900, 60000, 3725000].map(S.duration).join("|"), "0ms|313ms|1.4s|59.9s|1m 0s|1h 2m");

  const log = S.log([
    { name: "read_file", phase: "done", detail: "a.ts · 6 lines", ms: 313 },
    { name: "grep_search", phase: "err", target: "x in src", detail: "no such folder", ms: 320 },
    { name: "run_command", phase: "stopped", target: "npm test", ms: 2000 }], "Claude");
  ok("the log reads without the page", log.startsWith("Sub-In Connect, Claude\n3 steps, 1 failed") &&
    /\n1\. read_file: a\.ts · 6 lines \(313ms\)/.test(log) && /\n2\. grep_search: x in src\n   failed: no such folder \(320ms\)/.test(log) &&
    /\n3\. run_command: npm test\n   stopped \(2\.0s\)/.test(log));
}

// ── "Done" is only said when the agent really is ───────────────────────────
{
  const run = { clean: true, kind: "text", handoff: null, queued: 0, steps: 6, at: 1000, parked: 20000, now: 101000 };
  const done = (o) => S.finished({ ...run, ...o });
  ok("a clean end after some steps is done, without the time the tab was parked",
    JSON.stringify(done({})) === JSON.stringify({ steps: 6, failed: 0, ms: 80000 }));
  ok("not after a stop or an error", done({ clean: false }) === null);
  ok("not when the last thing was no answer", done({ kind: "timeout" }) === null && done({ kind: undefined }) === null);
  ok("not when the site ran into a limit", done({ handoff: "usage_limit" }) === null);
  ok("not while the queue still holds a message", done({ queued: 1 }) === null);
  ok("not after a plain answer without any step", done({ steps: 0 }) === null);
  eq("in words", S.doneLine({ steps: 6, failed: 0, ms: 80000 }), "6 steps in 1m 20s");
  eq("... with what went wrong on the way", S.doneLine({ steps: 1, failed: 1, ms: 900 }), "1 step in 900ms, 1 failed");
}

// ── The inside of a card: what was sent, and what a file change changes ────
{
  const show = (c) => c.change && c.change.lines.map((l) => l.k + l.t).join("\n");
  const plain = S.card({ tool: "read_file", arguments: { path: "src/a.ts", start_line: 1, deep: false, tags: ["x", 1], none: null, empty: "" } });
  eq("short arguments are rows, in their own order", plain.rows.map((r) => r.join("=")).join("|"), 'path=src/a.ts|start_line=1|deep=false|tags=["x",1]|none=null|empty=""');
  ok("... with nothing else to show", !plain.blocks.length && plain.change === null);
  eq("Copy still gives the exact arguments", plain.text, JSON.stringify({ path: "src/a.ts", start_line: 1, deep: false, tags: ["x", 1], none: null, empty: "" }, null, 2));
  const code = S.card({ tool: "execute_luau", arguments: { code: " print(1)\nprint(2) ", datamodel_type: "Edit" } });
  eq("text of several lines gets its own block", JSON.stringify(code.blocks), JSON.stringify([["code", " print(1)\nprint(2) "]]));
  ok("... and a script is copied as the script", code.text === "print(1)\nprint(2)" && code.rows.length === 1);
  ok("a call without arguments has nothing to show", (() => { const c = S.card({ tool: "git_status" }); return !c.rows.length && !c.blocks.length && !c.change && c.text === ""; })());

  const edit = S.card({ tool: "edit_file", arguments: { path: "a.ts", old_text: "one\ntwo\nthree", new_text: "one\n2\nthree\nfour" } });
  eq("an edit shows the lines that go and come between those that stay", show(edit), " one\n-two\n+2\n three\n+four");
  ok("... counts them, names the file, and does not repeat it below", edit.change.adds === 2 && edit.change.dels === 1 && edit.change.path === "a.ts" && !edit.rows.length && !edit.blocks.length);
  eq("... in short, for the head of the card", S.changeLine(edit.change) + "|" + S.changeLine(S.card({ tool: "write_file", arguments: { path: "a", content: "x\ny" } }).change) + "|" + S.changeLine(null), "+2 \u22121|2 lines|");
  eq("... and says so when every match changes", S.card({ tool: "edit_file", arguments: { path: "a", old_text: "x", new_text: "y", replace_all: true } }).change.note, "Every match");
  eq("a removal has no empty line to add", show(S.card({ tool: "edit_file", arguments: { path: "a", old_text: "x\ny", new_text: "" } })), "-x\n-y");
  const many = S.card({ tool: "apply_patch", arguments: { path: "a", edits: [{ old_text: "x", new_text: "y" }, { old_text: "p", new_text: "p\nq" }] } });
  eq("several edits stand apart", show(many), "-x\n+y\n…\n p\n+q");
  eq("the names another server uses work too", show(S.card({ tool: "multi_edit", arguments: { file_path: "a", edits: [{ old_string: "x", new_string: "y" }] } })), "-x\n+y");
  ok("an edit whose parts are missing is shown as it is", S.card({ tool: "apply_patch", arguments: { path: "a", edits: [{ old_text: "x" }] } }).change === null &&
    S.card({ tool: "apply_patch", arguments: { path: "a", edits: "x" } }).change === null && S.card({ tool: "edit_file", arguments: { path: "a", old_text: "x" } }).change === null);

  const made = S.card({ tool: "create_file", arguments: { path: "n.ts", content: "a\nb\n" } });
  eq("a new file is all new lines", show(made) + made.change.note, "+a\n+bNew file");
  const wrote = S.card({ tool: "vscode__write_file", arguments: { path: "n.ts", content: "a\nb" } });
  eq("a file that is written over shows its new content, for what was there is not known", show(wrote) + wrote.change.note, " a\n bNew content of the file");
  ok("a tool that only takes content is no file change", S.card({ tool: "send_note", arguments: { path: "x", content: "a" } }).change === null);

  const same = Array.from({ length: 40 }, (_, i) => "l" + i);
  const far = show(S.card({ tool: "edit_file", arguments: { path: "a", old_text: same.join("\n"), new_text: same.map((l, i) => (i === 20 ? "new" : l)).join("\n") } }));
  eq("lines far from a change are left out, and counted", far, "…17 unchanged lines\n l17\n l18\n l19\n-l20\n+new\n l21\n l22\n l23\n…16 unchanged lines");
  const long = S.card({ tool: "create_file", arguments: { path: "a", content: Array.from({ length: 5000 }, (_, i) => i).join("\n") } });
  ok("a long change is cut, and says how much is missing", long.change.lines.length === 301 && long.change.lines[300].t === "4700 more lines" && long.change.adds === 5000 &&
    S.changeLine(S.card({ tool: "write_file", arguments: { path: "a", content: "x\n".repeat(900) } }).change) === "900 lines");
  const t0 = Date.now();
  const big = S.card({ tool: "edit_file", arguments: { path: "a", old_text: Array.from({ length: 6000 }, (_, i) => "a" + i).join("\n"), new_text: Array.from({ length: 6000 }, (_, i) => "b" + i).join("\n") } });
  ok("a huge edit costs no time", Date.now() - t0 < 400 && big.change.adds === 6000 && big.change.dels === 6000);

  const rec = S.create({ bodyMax: 10 });
  rec.open({ key: "k", turn: "t", name: "edit_file", card: edit });
  const kept = rec.byTurn("k", "t");
  const id = rec.open({ key: "k", turn: "t2", name: "x" });
  ok("one step can be read back by its id", rec.get(id).turn === "t2" && rec.get(99) === null);
  ok("the record keeps the card", kept.card.change.adds === 2 && kept.sent === edit.text.slice(0, 10) + `\n… and ${edit.text.length - 10} more characters`);
}

// ── 6. The loop writes the record ──────────────────────────────────────────
{
  const loop = main.slice(main.indexOf("async function agentLoop("), main.indexOf("const halted = new Map()"));
  ok("the loop opens a step before the call and settles it after", loop.indexOf("steps.open(") > 0 && loop.indexOf("steps.open(") < loop.indexOf("await runTool(") &&
    loop.indexOf("steps.settle(", loop.indexOf("await runTool(")) > 0);
  ok("a loop that ends for any reason leaves no step running", /finally \{[\s\S]*steps\.closeOpen\(/.test(loop));
  ok("a run starts with no Done mark, and ends by asking for one",
    /A\.done = null;/.test(loop.slice(0, 900)) && /finally \{[\s\S]*ZSSteps\.finished\([\s\S]*A\.done = end/.test(loop));
  ok("the record stays in memory", !/storage[^;]*steps\./.test(main));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
