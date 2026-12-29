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
ok("a text that carries a message of the user is known", Q.hasNote("Output of 'x': ok" + Q.injectNote(["hi"])) && !Q.hasNote("Output of 'x': ok"));

// Saved messages: a plain list of texts, newest first, no doubles.
{
  const S = Q.saved;
  ok("a saved message is trimmed and goes first", S.add(["old"], "  new \n").join("|") === "new|old");
  ok("saving one again moves it up instead of keeping it twice", S.add(["a", "b", "c"], "c").join("|") === "c|a|b");
  ok("nothing to save leaves the list as it is", S.add(["a"], "  ").join("|") === "a");
  const many = Array.from({ length: S.max }, (_, i) => "m" + i);
  ok("a full list takes no more, and says so with null", S.add(many, "one more") === null && S.add(many, "m3").length === S.max);
  ok("a removed message can go back to its place", S.remove(["a", "b", "c"], "b").join("|") === "a|c" &&
    S.add(["a", "c"], "b", 1).join("|") === "a|b|c");
  ok("what comes from storage is checked", S.clean({ a: 1 }).length === 0 && S.clean(["a", "", 5, null, "a", " b "]).join("|") === "a|b");
  ok("a saved message fills an empty field, and takes the place of another saved one",
    S.into("", "x", ["x"]) === "x" && S.into(" y ", "x", ["x", "y"]) === "x");
  ok("... but never throws away what the user typed", S.into("my text", "x", ["x"]) === "my text\nx");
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
  const plain = q.add("plain", "k");
  const urg = q.add("urg", "k");
  q.sendNow(urg.id);
  ok("moveUp blocks swapping non-urgent above urgent",
    q.moveUp(plain.id) === false && texts(q).join() === "urg,plain" &&
    q.shift("k", { urgentOnly: true }) === "urg");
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
  /toSend = withSysResend\(toSend\);\s*\n\s*toSend = withUserNotes\(toSend\);[\s\S]{0,1200}submitAndGetBase\(toSend, images\)/.test(src));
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

// ── 3. Panel UI, placement and theme ───────────────────────────────────────
const css = fs.readFileSync(path.join(__dirname, "overlay.css"), "utf8");
{
  const at = src.indexOf("const queueApi = (() => {");
  const api = at >= 0 ? src.slice(at, src.indexOf("\n    })();", at)) : "";
  ok("panel is class-styled, no inline cssText", api.length > 0 && !/\.style\.cssText/.test(api));
  ok("panel lives in #zs-root as #zs-queue", /queuePanel\.id = "zs-queue"/.test(api) && /root\.appendChild\(queuePanel\)/.test(api));
  ok("queue input stops key events at the panel",
    /inputEl\.addEventListener\("keydown", \(e\) => \{\s*e\.stopPropagation\(\);/.test(api) &&
    /inputEl\.addEventListener\("keyup", stopKey\)/.test(api) &&
    /inputEl\.addEventListener\("keypress", stopKey\)/.test(api) &&
    /const stopKey = \(e\) => e\.stopPropagation\(\);/.test(api));
  ok("Enter queues, Ctrl or Cmd+Enter sends now, Shift+Enter is a new line",
    /e\.key === "Enter" && \(e\.ctrlKey \|\| e\.metaKey\)\) \{ e\.preventDefault\(\); submit\(true\);/.test(api) &&
    /e\.key === "Enter" && !e\.shiftKey\) \{ e\.preventDefault\(\); submit\(false\);/.test(api));
  ok("Send now is disabled before Start",
    /\.disabled = !A\.started/.test(api) && /"Press Start first"/.test(api));
  ok("urgent items say they go with the next step", /sending with the next step…/.test(api));
  ok("items can be edited, moved up, sent now and removed",
    ["zs-q-up", "zs-q-edit", "zs-q-now", "zs-q-del"].every((c) => api.includes(`"${c}"`)) &&
    /q\.moveUp\(it\.id\)/.test(api) && /q\.remove\(it\.id\)/.test(api) && /sendNow\(it\.id\)/.test(api) && /q\.edit\(/.test(api));
  ok("Clear and Resume live in the header", /zs-q-clear"/.test(api) && /q\.clear\(\)/.test(api) && /zs-q-resume"/.test(api));
  ok("panel shows before Start", !/A\.running \|\| A\.starting \|\| q\.size\(\)/.test(api));
  ok("panel can be hidden and shown, and remembers it",
    /const QUEUE_COLLAPSED_KEY = "zsQueueCollapsed";/.test(src) &&
    /"zs-q-toggle"/.test(api) &&
    /classList\.toggle\("zs-q-collapsed", collapsed\)/.test(api) &&
    /chrome\.storage\.local\.set\(\{ \[QUEUE_COLLAPSED_KEY\]: collapsed \}\)/.test(api) &&
    /chrome\.storage\.local\.get\(QUEUE_COLLAPSED_KEY/.test(api));
}
{
  const body = fnBody("placeQueue");
  ok("placeQueue follows the bar and hides with it",
    /bar\.getBoundingClientRect\(\)/.test(body) && /hudHidden/.test(body) &&
    /bar\.style\.display === "none"/.test(body) && /A\.subagent/.test(body) && /cardCache\.el/.test(body) &&
    /top - h - 6/.test(body));
  ok("placeBar places the queue every frame", /if \(!bar\) return;\s*\n\s*placeQueue\(\);/.test(fnBody("placeBar")));
}
// Both themes come from the --zs-* tokens (their contrast: test-inpage.js).
ok("overlay.css styles #zs-queue with tokens that have a light variant",
  /\n#zs-queue \{[^}]*background: var\(--zs-surface\);[^}]*color: var\(--zs-fg\);/.test(css) &&
  /html\.zs-light \{[^}]*--zs-fg: #/.test(css));
ok("the list scrolls after a few items",
  /#zs-queue \.zs-q-list \{[^}]*max-height:[^}]*overflow-y: auto/.test(css));
ok("collapsed panel shows its header only",
  /#zs-queue\.zs-q-collapsed \.zs-q-list,\s*#zs-queue\.zs-q-collapsed \.zs-q-row,\s*#zs-queue\.zs-q-collapsed \.zs-q-hint \{\s*display: none/.test(css));
{
  const at = src.indexOf("const queueApi = (() => {");
  const api = at >= 0 ? src.slice(at, src.indexOf("\n    })();", at)) : "";
  // Final review: with the panel always visible, a message queued while the
  // session is idle sat there forever (flush only ran when a loop ended).
  ok("Queue while the agent is idle sends at once",
    /function submit\(now\)[\s\S]{0,700}else if \(A\.started && !A\.running && !A\.starting\) queueMaybeFlush\(\)/.test(api));
  // Final review: Chrome fires blur when a focused node is removed, so a list
  // rebuild during an edit re-entered renderList (duplicate rows) and saved
  // a half-typed edit. The rebuild must not count as leaving the edit.
  ok("a list rebuild does not save or end an edit",
    /let rendering = false;/.test(api) &&
    /rendering = true;[\s\S]{0,40}try \{/.test(api) && /finally \{ rendering = false; \}/.test(api) &&
    /addEventListener\("blur", \(\) => \{ if \(!rendering && editingId === it\.id\)/.test(api));
}
ok("collapsed panel hides Clear, so nothing unseen gets wiped",
  /#zs-queue\.zs-q-collapsed \.zs-q-clear \{ display: none; \}/.test(css));
ok("Send now uses the mint accent with dark text", /#zs-queue \.zs-q-send \{[^}]*background: var\(--zs-accent\);[^}]*color: var\(--zs-accent-ink\);/.test(css) &&
  /\nhtml \{[^}]*--zs-accent: #34d399;[^}]*--zs-accent-ink: #04120c;/.test(css));

console.log(failed ? `\n${failed} failed` : "\nall passed");
