// Node tests for the message queue (run: node test-queue.js). Not shipped.
// Part 1 pins core/queue.js (pure state). Later parts pin how core/main.js
// wires it into the agent loop and renders the panel.
const fs = require("fs");
const path = require("path");
const Q = require("./core/queue.js");

let failed = 0;
const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) { failed++; process.exitCode = 1; }
};
const texts = (q) => q.list().map((it) => it.text);
const NOTE = "\n\n[Message from the user, sent while you were working. Read it and adjust your plan:]\n";

// ── 1. ZSQueue state ───────────────────────────────────────────────────────
{
  const q = Q.create();
  ok("add trims and ignores blank",
    q.add("  hi  ", "k").text === "hi" && q.add("   ", "k") === null && q.add("", "k") === null && q.size() === 1);
}
{
  const q = Q.create();
  let all = true;
  for (let i = 0; i < 10; i++) all = all && !!q.add("m" + i, "k");
  ok("max 10", all && q.add("eleven", "k") === null && q.size() === 10);
  const small = Q.create({ max: 2 });
  small.add("a", "k"); small.add("b", "k");
  ok("max is configurable", small.add("c", "k") === null);
}
{
  const q = Q.create();
  const a = q.add("a", "k");
  q.add("b", "k");
  ok("edit replaces text", q.edit(a.id, "  x ") && texts(q).join() === "x,b");
  ok("empty edit removes", q.edit(a.id, " ") && texts(q).join() === "b");
  ok("edit of an unknown id is false", q.edit(9999, "z") === false);
}
{
  const q = Q.create();
  const a = q.add("a", "k"), b = q.add("b", "k");
  q.add("c", "k");
  ok("moveUp swaps with previous", q.moveUp(b.id) && texts(q).join() === "b,a,c");
  ok("moveUp of the first item stays", q.moveUp(b.id) === false && texts(q).join() === "b,a,c");
  ok("remove drops one item", q.remove(a.id) && texts(q).join() === "b,c");
  q.clear();
  ok("clear empties the queue", q.size() === 0);
}
{
  const q = Q.create();
  q.add("a", "k");
  const b = q.add("b", "k"), c = q.add("c", "k");
  ok("sendNow marks urgent and moves it first", q.sendNow(c.id).urgent === true && texts(q).join() === "c,a,b");
  q.sendNow(b.id);
  ok("a later sendNow goes behind earlier urgent items", texts(q).join() === "c,b,a" && q.hasUrgent("k"));
  ok("sendNow of an unknown id is null", q.sendNow(9999) === null);
}
{
  const q = Q.create();
  q.add("from a", "a");
  q.add("from b", "b");
  ok("shift drops items from another chat", q.shift("b") === "from b" && q.size() === 0);
  q.add("any chat", "");
  ok("an item with no chat key goes anywhere", q.shift("zzz") === "any chat");
}
{
  const q = Q.create();
  q.add("plain", "k");
  ok("shift urgentOnly returns empty for a non-urgent head", q.shift("k", { urgentOnly: true }) === "" && q.size() === 1);
  q.sendNow(q.add("now", "k").id);
  ok("shift urgentOnly returns an urgent head", q.shift("k", { urgentOnly: true }) === "now" && texts(q).join() === "plain");
}
{
  const q = Q.create();
  q.sendNow(q.add("for chat a", "a").id);
  ok("urgent item from another chat is dropped, not injected",
    q.takeUrgent("b").length === 0 && q.size() === 0 && !q.hasUrgent("b"));
}
{
  const q = Q.create();
  q.add("one", "k");
  q.sendNow(q.add("now1", "k").id);
  q.add("two", "k");
  q.sendNow(q.add("now2", "k").id);
  const taken = q.takeUrgent("k");
  ok("takeUrgent returns urgent texts in order and keeps the rest",
    taken.join() === "now1,now2" && texts(q).join() === "one,two" && !q.hasUrgent("k"));
}
ok("injectNote copy", Q.injectNote(["fix it"]) === NOTE + "fix it");
ok("injectNote with two texts gives two blocks", Q.injectNote(["a", "b"]) === NOTE + "a" + NOTE + "b");
ok("injectNote of nothing is empty", Q.injectNote([]) === "");
{
  const q = Q.create();
  let n = 0;
  q.onChange(() => n++);
  const a = q.add("a", "k"); const after = [n];
  q.edit(a.id, "a2"); after.push(n);
  q.sendNow(a.id); after.push(n);
  q.takeUrgent("k"); after.push(n);
  const b = q.add("b", "k"); q.add("c", "k"); const mid = n;
  q.remove(b.id); after.push(n - mid);
  q.shift("k"); after.push(n);
  q.add("d", "k"); const before = n; q.clear(); after.push(n - before);
  q.pause(); const p = n; q.resume(); after.push(n - p);
  ok("onChange fires on every mutation", after.join() === "1,2,3,4,1,8,1,1" && !q.isPaused());
}
{
  const q = Q.create();
  q.add("a", "k");
  const copy = q.list();
  copy[0].text = "changed";
  ok("list returns copies", q.list()[0].text === "a");
}
{
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
  const lists = manifest.content_scripts.map((c) => c.js).filter((js) => js.includes("core/main.js"));
  ok("manifest loads core/queue.js before core/main.js in every content script",
    lists.length >= 14 && lists.every((js) => js.indexOf("core/queue.js") >= 0 && js.indexOf("core/queue.js") < js.indexOf("core/main.js")));
}

// ── 2. Loop wiring in core/main.js (source level: main.js is a browser IIFE) ──
const src = fs.readFileSync(path.join(__dirname, "core", "main.js"), "utf8");
const fnBody = (name) => {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) return "";
  const open = src.indexOf(") {", at) + 2; // skip default params like opts = {}
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(at, i + 1);
  }
  return "";
};
ok("queueClean starts true", /const A = \{[\s\S]{0,4000}?\n    queueClean: true,/.test(src));
{
  const body = fnBody("withUserNotes");
  ok("withUserNotes skips subagents and appends ZSQueue.injectNote",
    /if \(A\.subagent[^)]*\) return text;/.test(body) && /ZSQueue\.injectNote\(/.test(body) && /diag\("queue\.inject"/.test(body));
}
ok("note is appended after withSysResend",
  /toSend = withSysResend\(toSend\);\s*\n\s*toSend = withUserNotes\(toSend\);[\s\S]{0,400}submitAndGetBase\(toSend, images\)/.test(src));
ok("parse-error and multi-tool feedback carry user notes",
  src.includes("submitAndGetBase(withUserNotes(ZS.FEEDBACK.parseError(") &&
  src.includes("submitAndGetBase(withUserNotes(ZS.FEEDBACK.multiTool("));
{
  const body = fnBody("queueMaybeFlush");
  ok("flush sends urgent items even when paused or not clean",
    /const gated = ui\.queue\.isPaused\(\) \|\| !A\.queueClean;/.test(body) &&
    /ui\.queue\.hasUrgent\(\)/.test(body) &&
    /ui\.queue\.shift\(\{ urgentOnly: gated \}\)/.test(body) &&
    !/ui\.queue\.isPaused\(\)\) return;/.test(body));
  ok("flush is still gated on A.started", /A\.subagent \|\| !A\.started\) return;/.test(body));
}
{
  const body = fnBody("startSession");
  const fin = body.slice(body.lastIndexOf("} finally {"));
  ok("Start finishing flushes items queued before Start", /queueMaybeFlush\(\)/.test(fin));
}
{
  const at = src.indexOf("const queueApi = (() => {");
  const api = at >= 0 ? src.slice(at, src.indexOf("\n    })();", at)) : "";
  ok("queue state lives in ZSQueue", /ZSQueue\.create\(\{ max: 10 \}\)/.test(api) && !/const items = \[\];/.test(api));
  ok("sendNow flushes at once when idle",
    /function sendNow\(id\)[\s\S]{0,500}A\.started && !A\.running && !A\.starting[\s\S]{0,200}queueMaybeFlush\(\)/.test(api));
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
