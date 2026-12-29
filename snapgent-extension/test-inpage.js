// Guards how the in-page UI sits on each AI site (run: node test-inpage.js).
// Not shipped.
//
// The rules here come from looking at the real sites with the extension loaded
// (2026-12-24): on Grok the bar was painted over the message box, on Kimi and
// Qwen it floated loose above the card, on Ptero it covered the consent dialog,
// and in light mode it threw a hard shadow slab over GLM and Qwen.
const fs = require("fs");

const read = (rel) => fs.readFileSync(__dirname + rel, "utf8").replace(/\r\n/g, "\n");
const css = read("/overlay.css");
const main = read("/core/main.js");
const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name); }
}

// Every rule whose selector list holds `sel` exactly, merged in source order.
function rule(sel) {
  const out = {};
  for (const m of bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(/,(?![^(]*\))/).map((s) => s.trim().replace(/\s+/g, " ")).includes(sel)) continue;
    for (const d of m[2].split(";")) {
      const i = d.indexOf(":");
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}

// ── Stub page: one editor whose ancestors are looked up by selector ─────────
function loadProvider(id, { ancestors = {}, all = {}, styles = new Map() } = {}) {
  const editor = {
    tagName: "TEXTAREA", nodeType: 1, isConnected: true, value: "", textContent: "",
    parentElement: null, offsetParent: {}, className: "",
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 600, bottom: 40, width: 600, height: 40 }),
    closest: (sel) => {
      for (const s of sel.split(",").map((x) => x.trim())) if (ancestors[s]) return ancestors[s];
      return null;
    },
    querySelector: () => null, querySelectorAll: () => [],
  };
  const document = {
    body: { querySelectorAll: () => [] }, documentElement: { classList: { contains: () => false } },
    querySelector: (sel) => (all[sel] || [])[0] || (/editor|input|textarea|ProseMirror/i.test(sel) ? editor : null),
    querySelectorAll: (sel) => all[sel] || (/editor|input|textarea|ProseMirror/i.test(sel) ? [editor] : []),
    addEventListener() {}, createElement: () => ({ style: {}, classList: { add() {} } }),
  };
  const location = { pathname: "/", hostname: "x", href: "https://x/", search: "", hash: "" };
  class Field {}
  Object.defineProperty(Field.prototype, "value", { get() { return ""; }, set() {} });
  const window = { addEventListener() {}, location, HTMLTextAreaElement: Field, HTMLInputElement: Field };
  const getComputedStyle = (el) => styles.get(el) ||
    { display: "block", visibility: "visible", opacity: "1" };
  const make = new Function("document", "window", "location", "getComputedStyle", "Node", "MutationObserver",
    read(`/providers/${id}.js`) + "; return ZSProvider;");
  return make(document, window, location, getComputedStyle, { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    class { observe() {} disconnect() {} });
}
const box = (name, w = 600, h = 120) => ({
  name, isConnected: true, closest: () => null, getClientRects: () => [{}],
  getBoundingClientRect: () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h }),
});

// ── Kimi: hug the card that is actually drawn ──────────────────────────────
{
  const outer = box("chat-editor"), inner = box("chat-editor-content");
  const now = loadProvider("kimi", { ancestors: { ".chat-editor": outer, ".chat-editor-content": inner } });
  ok("Kimi: the bar hugs .chat-editor-content, the rounded card of today", now.barAnchor() === inner);
  const old = loadProvider("kimi", { ancestors: { ".chat-editor": outer } });
  ok("Kimi: it falls back to .chat-editor when the inner card is not there", old.barAnchor() === outer);
}

// ── Grok: the form is a one-row grid of fixed height, padding moves nothing ─
{
  const form = box("form");
  const grok = loadProvider("grok", { ancestors: { form } });
  ok("Grok: the bar sits above the message box, not on it",
    grok.barAnchor() === form && grok.barDock === "above");
  ok("core: a bar docked above takes its room from the outside of the box",
    /style\.marginTop = /.test(main) && /barDock/.test(main));
}

// ── Qwen: the clamped card must not be padded; the bar gets its own surface ─
{
  const wrapper = box("wrapper");
  const qwen = loadProvider("qwen", { ancestors: { ".message-input-wrapper": wrapper } });
  ok("Qwen: the bar keeps the wrapper as its anchor", qwen.barAnchor() === wrapper);
  ok("Qwen: it is drawn as its own card above the message box", qwen.barDock === "strip");
}

// ── Ptero: get out of the way of the consent dialog ────────────────────────
{
  const shown = box("shown", 500, 400), gone = box("gone", 500, 400);
  const styles = new Map([[gone, { display: "none", visibility: "visible", opacity: "1" }]]);
  const sel = ".chat-consent-modal, .chat-legal-modal";
  const up = loadProvider("ptero", { all: { [sel]: [gone, shown] }, styles });
  ok("Ptero: a visible consent dialog hides the bar", !!up.overlayBlocking && up.overlayBlocking() === true);
  const down = loadProvider("ptero", { all: { [sel]: [gone] }, styles });
  ok("Ptero: a dismissed dialog left in the page does not", !!down.overlayBlocking && down.overlayBlocking() === false);
}

// ── Light mode: only the floating bar casts a shadow ───────────────────────
//     `html.zs-light #zs-bar` is more specific than `#zs-bar.zs-bar-inline`, so a
//     shadow declared there reaches the in-page bar unless it is reset again.
for (const mode of ["zs-bar-inline", "zs-bar-anchored"]) {
  const forced = rule("html.zs-light #zs-bar")["box-shadow"];
  ok(`light mode: .${mode} casts no shadow`, rule(`#zs-bar.${mode}`)["box-shadow"] === "none" &&
    (!forced || rule(`html.zs-light #zs-bar.${mode}`)["box-shadow"] === "none"));
}

// ── One palette, readable on every composer colour we accept ───────────────
const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
{
  const dark = rule("html"), light = { ...dark, ...rule("html.zs-light") };
  const range = (main.match(/const HOST_TONE = \{ dark: \[(\d+), (\d+)\], light: \[(\d+), (\d+)\] \}/) || []).slice(1).map(Number);
  ok("the accepted composer colours are bounded in the code", range.length === 4);
  for (const [name, set, tones] of [["dark", dark, range.slice(0, 2)], ["light", light, range.slice(2)]]) {
    for (const token of ["--zs-fg", "--zs-fg-2", "--zs-fg-3", "--zs-accent", "--zs-warn", "--zs-bad"]) {
      const worst = Math.min(...tones.map((t) => contrast(hex(set[token] || "#808080"), [t, t, t])));
      ok(`${name}: ${token} reads on every accepted surface (${worst.toFixed(2)}:1)`, worst >= 4.5);
    }
    ok(`${name}: the label on the accent button reads`,
      contrast(hex(set["--zs-accent-ink"] || "#808080"), hex(set["--zs-accent"] || "#808080")) >= 4.5);
  }
}

// ── The bar ────────────────────────────────────────────────────────────────
{
  const build = main.slice(main.indexOf("    function build() {"), main.indexOf("document.documentElement.appendChild(root);"));
  const bar = build.slice(build.indexOf('<div id="zs-bar"'), build.indexOf('<button id="zs-dot"'));
  const order = ["zs-state", "zs-target-btn", "zs-switch", "zs-action", "zs-stop", "zs-bar-hide"].map((id) => bar.indexOf(`id="${id}"`));
  ok("the bar reads: state, target, AI, main action, hide", order.every((at, i) => at > 0 && (!i || at > order[i - 1])));
  ok("the unstable warning lives in the bar, not on a line of its own", /id="zs-unstable"/.test(bar));
  ok("no emoji-capable symbols in the bar, its toasts or the composer lock text",
    !/[\u25B6\u25A0\u23F3\u26A0\u2605\u2699\u2715]/.test(
      [main, ...["arena", "deepseek", "glm", "kimi", "qwen"].map((id) => read(`/providers/${id}.js`))].join("\n")
        .split("\n").filter((line) => !/^\s*(\/\/|\*)/.test(line)).map((line) => line.replace(/\s\/\/ .*$/, "")).join("\n")
        .replace(/const noteStr = .*/, "")));
  ok("before the first answer from the bridge the bar says so, instead of 'run start.bat'",
    /Connecting…/.test(main) && /statusKnown/.test(main));
}

// ── The queue panel ────────────────────────────────────────────────────────
ok("the queue panel does not throw a shadow over the bar below it", rule("#zs-queue")["box-shadow"] === "var(--zs-lift)");
//     Always on screen by the user's own choice (2026-12-02), so it has to be
//     small while it holds nothing: one row, not a header plus a row.
{
  const slim = "#zs-queue.zs-q-empty:not(.zs-q-collapsed):not([hidden])";
  ok("an empty queue is a single row", rule(slim).display === "grid" &&
    /classList\.toggle\("zs-q-empty", !items\.length\)/.test(main));
  ok("the slim row never beats [hidden]",
    ![...bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some((m) => /display:\s*(grid|flex)/.test(m[2]) &&
      m[1].split(",").some((s) => /^\s*#zs-queue\.[\w.:()-]+\s*$/.test(s) && !/:not\(\[hidden\]\)/.test(s))));
  ok("Send now is mint only when there is something to send",
    rule("#zs-queue:not(.zs-q-has-text) .zs-q-send").background === "var(--zs-fill-2)" &&
    /classList\.toggle\("zs-q-has-text"/.test(main));
  ok("the queue panel is drawn with the shared tokens",
    rule("#zs-queue").background === "var(--zs-surface)" && rule("#zs-queue").color === "var(--zs-fg)");
}

// ── How the chat looks: the user's own settings ────────────────────────────
{
  const panel = main.slice(main.indexOf("function openMcpSettings("), main.indexOf("function openSkillsSettings("));
  ok("the settings open with what is shown in the page, one switch for each part", (panel.match(/zs-sec-label">([^<]+)</) || [])[1] === "In the page" &&
    ["zs-show-bar", "zs-show-queue", "zs-show-results", "zs-compact"].every((id) => panel.includes(`'id="${id}"'`)));
  ok("... on means shown for all of them", /'id="zs-show-bar"', !hudHidden\)/.test(panel) && /'id="zs-show-queue"', !queueApi\.isCollapsed\(\)\)/.test(panel) &&
    /'id="zs-show-results"', !DISPLAY\.hideResults\.on\)/.test(panel));
  ok("... and every switch does something", /"#zs-show-bar", \(on\) => showBar\(on\)/.test(panel) && /"#zs-show-queue", \(on\) => queueApi\.setCollapsed\(!on, true\)/.test(panel) &&
    /"#zs-show-results", \(on\) => setDisplay\("hideResults", !on\)/.test(panel) && /"#zs-compact", \(on\) => setDisplay\("compact", on\)/.test(panel));
  ok("the look of the cards is as it was until the user changes it", /compact: \{ key: "zsCompact", cls: "zs-compact", on: false \}/.test(main) &&
    /hideResults: \{ key: "zsHideResults", cls: "zs-hide-results", on: false \}/.test(main));
  ok("... and stay when the site writes its own classes over ours", /function applyTheme\(\) \{\s*applyDisplay\(\);/.test(main));
  const quiet = [...bare.matchAll(/([^{}]*zs-hide-results[^{}]*)\{([^{}]*)\}/g)];
  ok("only a plain result can be hidden, with the row around it", quiet.length === 1 && /display: none !important/.test(quiet[0][2]) &&
    quiet[0][1].split(",").every((s) => /\.zs-chip\.result\[data-zquiet\]/.test(s)));
  const why = (main.match(/const quietResult = [^;]*;/) || [""])[0];
  ok("... never a failure, a picture, or a result that carries a message of the user",
    /!isErr/.test(why) && /!hasImg/.test(why) && /!ZSQueue\.hasNote\(txt\)/.test(why));
  ok("compact cards are still big enough to hit", parseInt(rule("html.zs-compact .zs-chip .zs-chip-head")["min-height"], 10) >= 28 &&
    parseInt(rule("html.zs-compact .zs-chip .zs-chip-head")["min-height"], 10) < 36);

  // The row of a turn: as far out as it holds this turn alone.
  const src = (main.match(/function turnRow\(item, items\) \{[\s\S]*?\n  \}/) || [])[0];
  const body = { name: "body" };
  const row = src ? new Function("document", src + "; return turnRow;")({ body }) : () => null;
  const node = (name, kids = [], text = "", field = false) => {
    const n = { name, kids, field, parentElement: null };
    kids.forEach((k) => { k.parentElement = n; });
    n.all = () => [n, ...kids.flatMap((k) => k.all())];
    n.contains = (o) => n.all().includes(o);
    n.querySelector = () => n.all().find((x) => x.field) || null;
    Object.defineProperty(n, "textContent", { get: () => text + kids.map((k) => k.textContent).join("") });
    return n;
  };
  {
    const a = node("a", [], "Output of 'x'"), b = node("b", [], "reply");
    const bubble = node("bubble", [a]), turn = node("turn", [bubble, node("buttons", [], "Edit")]);
    const list = node("list", [turn, node("turn2", [b])]);
    list.parentElement = body;
    ok("a hidden result takes its bubble and buttons along, and stops before the next turn", row(a, new Set([a, b])) === turn);
    ok("... is only itself when no other turn shows where it ends", row(a, new Set([a])) === a);
  }
  {
    const a = node("a", [], "Output of 'x'"), b = node("b", [], "reply");
    const list = node("list", [node("both", [a, node("other", [], "x".repeat(200))]), b]);
    list.parentElement = body;
    ok("... and never takes other text along", row(a, new Set([a, b])) === a);
  }
  {
    const a = node("a", [], "Output of 'x'"), b = node("b", [], "reply");
    const list = node("list", [node("all", [a, node("editor", [], "", true)]), b]);
    list.parentElement = body;
    ok("... or the field the user types in", row(a, new Set([a, b])) === a);
  }
  // A site may keep a question and its answer in one container (Gemini, AI Mode).
  // The mark is set before the answer is there, so it must never sit on that container.
  {
    const mark = (main.match(/const quietRows = new WeakMap\(\);\s*function markQuiet\([\s\S]*?\n  \}/) || [])[0];
    const chip = { dataset: {} };
    const markQuiet = src && mark ? new Function("document", "ownChip", "injectedHidePart", src + "\n" + mark + "; return markQuiet;")(
      { body }, () => chip, (it) => it.part || null) : () => { };
    const dom = (n) => { for (const x of n.all()) { x.dataset = {}; x.isConnected = true; x.cls = new Set(); x.classList = { contains: (c) => x.cls.has(c) }; } return n; };
    const add = (into, kid) => { into.kids.push(kid); kid.parentElement = into; };
    const old = node("old", [], "before"), a = node("a", [], "Output of 'x'"), bubble = node("bubble", [a]);
    const pair = node("pair", [bubble]), list = dom(node("list", [old, pair]));
    list.parentElement = body;
    a.cls.add("zs-hidden");
    const marked = () => list.all().filter((x) => x.dataset.zsRow).map((x) => x.name).join();
    markQuiet(a, null, new Set([old, a]), true);
    ok("a result that is still the newest turn hides itself only: the answer may come into its container", marked() === "a");
    const b = dom(node("b", [], "reply"));
    add(pair, b);
    markQuiet(a, b, new Set([old, a, b]), true);
    ok("... and its bubble too once the answer is there, never the container of both", marked() === "bubble");
    add(bubble, dom(node("c", [], "another reply")));
    markQuiet(a, b, new Set([old, a, b, bubble.kids[1]]), true);
    ok("... a mark is taken back when something else moves in", marked() === "a");
    markQuiet(a, b, new Set([old, a, b]), false);
    ok("... and when the turn is no longer a plain result", marked() === "" && !chip.dataset.zquiet);
    markQuiet(a, b, new Set([old, a, b]), true);
    a.part = bubble; a.cls.delete("zs-hidden");
    markQuiet(a, b, new Set([old, a, b]), true);
    ok("... or the answer turns up inside the turn itself, where only the card may go", marked() === "" && chip.dataset.zquiet === "1");
  }
}

// ── The same choice in every tab ───────────────────────────────────────────
{
  const at = main.indexOf("    function followShown("), end = main.indexOf("\n    }\n", at) + 7;
  ok("what is hidden in one tab is hidden in the others", at > 0 && /ui\.followShown\(changes\)/.test(main));
  if (at > 0) {
    const run = (changes, { hidden = false, folded = false, ago = 1000 } = {}) => {
      const log = [], s = { hidden };
      new Function("changes", "s", "log", "folded", "ago", `let hudHidden = s.hidden, shownAt = Date.now() - ago;
        const HUD_HIDDEN_KEY = "zsHudHidden", QUEUE_COLLAPSED_KEY = "zsQueueCollapsed";
        const DISPLAY = { compact: { key: "zsCompact", on: false }, hideResults: { key: "zsHideResults", on: false } };
        const applyHud = () => log.push("bar " + (hudHidden ? "hidden" : "shown")), applyDisplay = () => log.push("look " + DISPLAY.compact.on + DISPLAY.hideResults.on), markSwitch = () => {};
        const queueApi = { isCollapsed: () => folded, setCollapsed: (on, keep) => log.push("queue " + on + " " + keep) };
        ${main.slice(at, end)}; followShown(changes);`)(changes, s, log, folded, ago);
      return log.join("; ");
    };
    ok("... the bar, the queue and the look of the cards", run({ zsHudHidden: { newValue: true } }) === "bar hidden" &&
      run({ zsQueueCollapsed: { newValue: true } }) === "queue true false" && run({ zsCompact: { newValue: true } }) === "look truefalse");
    ok("... nothing is done twice, and other settings are not ours", run({ zsHudHidden: { newValue: true } }, { hidden: true }) === "" &&
      run({ zsQueueCollapsed: { newValue: true } }, { folded: true }) === "" && run({ zsSelectedMcpTarget: { newValue: "x" } }) === "");
    ok("... and the echo of a change made here does not undo the next one", run({ zsHudHidden: { newValue: true } }, { ago: 50 }) === "");
  }
  ok("the popup's chat menu opens although the bar is hidden", /openMenuFn = \(support\) => \{ showBar\(true\);/.test(main));
}

// ── The key that shows and hides the bar ───────────────────────────────────
{
  const manifest = JSON.parse(read("/manifest.json"));
  const cmds = manifest.commands || {};
  ok("two shortcuts, for show and hide only: nothing that starts, stops or approves", Object.keys(cmds).join() === "toggle-bar,toggle-queue" &&
    Object.values(cmds).every((c) => /^Show or hide /.test(c.description) && !!c.suggested_key.default));
  ok("... the queue's key opens it with the cursor in its field, with the bar when that is hidden", /msg\.type === "zs-toggle-queue"/.test(main) &&
    /ui\.queue\.toggle\(\)/.test(main) && /function toggleQueue\(\) \{\s*const open = hudHidden \|\| collapsed;\s*showBar\(true\);/.test(main));
  ok("... that does what the hide button does", /msg\.type === "zs-toggle-bar"/.test(main) && /ui\.toggleBar\(\)/.test(main));
  ok("auto-reload: an idle page reloads itself after the extension reloads",
    /msg\.type === "zs-extension-reload"/.test(main) && /reloadPageWhenExtensionReloads\(\)/.test(main) && /location\.reload\(\)/.test(main));
  ok("... and the page shows the key that is really set, or where to set one", /type: "zs-shortcut"/.test(main) &&
    /chrome:\/\/extensions\/shortcuts/.test(main));
}

// ── Saved messages ─────────────────────────────────────────────────────────
{
  const at = main.indexOf("function renderSaved(");
  const fn = at < 0 ? "" : main.slice(at, main.indexOf("function setCollapsed("));
  ok("saved messages open from the queue panel, as a menu like the others", /addMenu\(\{ el: savedMenu, btn: savedBtn, /.test(main) &&
    rule("#zs-saved-menu").background === "var(--zs-pop)" && rule("#zs-saved-menu")["z-index"] === rule("#zs-menu")["z-index"] &&
    /:is\([^)]*#zs-saved-menu[^)]*\) \{\s*pointer-events: auto/.test(bare));
  ok("... are never markup", /textContent = text/.test(fn) && !/innerHTML = [^;]*\$\{(text|saved)/.test(fn));
  ok("... and choosing one only fills the field, it does not send", /ZSQueue\.saved\.into\(/.test(fn) && !/submit\(|sendNow\(|q\.add\(/.test(fn));
  ok("removing one can be undone", /Undo/.test(fn));
  ok("every tab writes to the list as it is now, not as it was when the menu opened", /const changeSaved = /.test(main) &&
    /storage\.local\.get\(SAVED_KEY,[\s\S]{0,260}storage\.local\.set\(\{ \[SAVED_KEY\]/.test(main));
}

// ── Tool cards in the conversation ─────────────────────────────────────────
{
  ok("tool cards are neutral on every site; colour stays on the state icon",
    rule(".zs-chip").background === "var(--zs-fill)" && rule(".zs-chip-tx").color === "var(--zs-fg)" &&
    rule(".zs-chip-ic").color === "var(--cat)" && rule(".zs-chip.done")["--cat"] === "var(--zs-accent)" &&
    rule(".zs-chip.err")["--cat"] === "var(--zs-bad)");
  ok("tool cards share one width, the reading column", rule(".zs-chip").width === "min(100%, 768px)" &&
    rule(".zs-chip.zs-chip-whole").width === "fit-content");
  ok("ChatGPT: no second box around a result or the Starting Up card",
    rule("html.zs-site-chatgpt .zs-hidden:has(.zs-chip)").background === "transparent !important" &&
    /^0/.test(rule("html.zs-site-chatgpt .zs-hidden:has(.zs-chip)").border || ""));

  // The words themselves are pinned in test-steps.js.
  const paint = (main.match(/function paintDetail\([\s\S]*?\n  \}/) || [""])[0];
  ok("the head of a card holds the words and the time; token counts wait in the opened card",
    /b\.textContent = time/.test(paint) && /zs-chip-foot/.test(paint) && /ZSSteps\.numbers\(tokens, time\)/.test(paint) &&
    rule(".zs-chip-meta").flex === "none" && rule(".zs-chip-main")["text-overflow"] === "ellipsis");
  ok("what we sent stands on the user's side on ChatGPT, whatever it is",
    rule("html.zs-site-chatgpt .zs-chip.zs-chip-whole")["margin-left"] === "auto");
  ok("Claude's bubble stays the only box around it, also for a failure",
    rule("html.zs-site-claude .zs-chip.zs-chip-whole")["border-color"] === "transparent" &&
    bare.indexOf("html.zs-site-claude .zs-chip.zs-chip-whole {") > bare.indexOf(".zs-chip.zs-chip-whole.err {"));
  ok("a session that has started no longer says it is starting",
    /A\.starting \? "Starting up" : "Session started"/.test(main));
  ok("a failure is marked red once: on its card, not again on the answer we sent back",
    /--zs-bad/.test(rule(".zs-chip.err")["border-color"]) && rule(".zs-chip.zs-chip-whole.err")["border-color"] === "var(--zs-line)" &&
    !/:not\(\.result\)\.err \{ border-color/.test(bare));
  ok("every writer of the detail line goes through one painter",
    /function paintDetail\(/.test(main) && !/\bdt(El)?\.textContent = /.test(main.replace(/function paintDetail\([\s\S]*?\n  \}/, "")));
  ok("a card with a body works from the keyboard and says whether it is open",
    /head\.setAttribute\("role", "button"\)/.test(main) && /head\.setAttribute\("aria-expanded"/.test(main) &&
    /ev\.key !== "Enter" && ev\.key !== " "/.test(main) && !!rule(".zs-chip-head[role]:focus-visible").outline);
  const view = main.slice(main.indexOf("function cardView("), main.indexOf("const decorate = {"));
  ok("a card shows what was sent and what came back apart, each with its own Copy",
    /part\("Sent"/.test(view) && /part\("Returned"/.test(view) && /copyButton\(/.test(view));
  ok("... a file change as lines that go and come, told apart by a sign, not by colour only",
    /dataset\.k = l\.k/.test(view) && rule(".zs-d::before").content === "attr(data-k)");
  ok("... and no text of a page or a tool ever becomes markup", !/innerHTML|insertAdjacentHTML/.test(view.replace(/b\.innerHTML = [^;]+;/g, "")));
  ok("the head of a file change says how much it changes, not the path again", /ZSSteps\.changeLine\(ZSSteps\.card\(call\)\.change\)/.test(main));
  ok("the list of steps shows the same view", /appendChild\(cardView\(step\)\)/.test(main));
  ok("a card is drawn again only when what it holds changed", /cardSeen\.get\(box\)/.test(main));
  ok("a card's content can be copied", /zs-chip-copy/.test(main) && /navigator\.clipboard\.writeText\(/.test(main));
  ok("a failed call's result names the tool", /ERROR calling '\(\[\^'\]\+\)'/.test(main));
}

// ── Menus and panels ───────────────────────────────────────────────────────
{
  const shell = ["#zs-menu", "#zs-target-menu", ".zs-mcp-pop-card"];
  ok("the menus and the panels share one shell on the site's own colours",
    shell.every((s) => rule(s).background === "var(--zs-pop)" && rule(s).color === "var(--zs-fg)" &&
      rule(s)["border-radius"] === "min(var(--zs-card-r), 16px)"));
  // --zs-pop is the composer colour, mixed with white or not. Small grey text has
  // to read on it, and on the tint a row takes under the pointer.
  const over = ([r, g, b, a], base) => base.map((v, i) => [r, g, b][i] * a + v * (1 - a));
  const rgba = (s) => (s.match(/[\d.]+/g) || []).map(Number);
  const range = (main.match(/const HOST_TONE = \{ dark: \[(\d+), (\d+)\], light: \[(\d+), (\d+)\] \}/) || []).slice(1).map(Number);
  const dark = rule("html"), light = { ...dark, ...rule("html.zs-light") };
  for (const [name, set, tones] of [["dark", dark, range.slice(0, 2)], ["light", light, range.slice(2)]]) {
    const mix = (set["--zs-pop"].match(/var\(--zs-host\) (\d+)%/) || [0, 100])[1] / 100;
    const pops = tones.map((t) => { const v = t * mix + 255 * (1 - mix); return [v, v, v]; });
    const rest = Math.min(...pops.map((p) => contrast(hex(set["--zs-fg-3"]), p)));
    const hover = Math.min(...pops.map((p) => contrast(hex(set["--zs-fg-2"]), over(rgba(set["--zs-fill"]), p))));
    const here = Math.min(...pops.map((p) => contrast(hex(set["--zs-fg-2"]), over(rgba(set["--zs-accent-soft"]), p))));
    ok(`${name}: the small text in a menu reads at rest (${rest.toFixed(2)}), under the pointer (${hover.toFixed(2)}) and on the current row (${here.toFixed(2)})`,
      rest >= 4.5 && hover >= 4.5 && here >= 4.5);
  }
  ok("... because a hovered or current row takes the stronger grey",
    [".zs-site-opt:hover .zs-site-host", ".zs-mcp-row:hover .zs-mcp-row-meta", ".zs-site-here .zs-site-host", ".zs-target-cur .zs-site-host"]
      .every((s) => rule(s).color === "var(--zs-fg-2)"));
  ok("no colour is left written out in the menus",
    !/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css.slice(css.indexOf("/* ── menus and panels"), css.indexOf("/* ── composer mode enforcement")).replace(/\/\*[\s\S]*?\*\/|--[\w-]+: [^;]+;|box-shadow: [^;]+;|(#zs-mcp-pop \{[^}]*)background: [^;]+;|#zs-[\w-]+/g, "")));

  const src = (main.match(/function stepItem\(rects, at, key\) \{[\s\S]*?\n    \}/) || [])[0];
  const step = src ? new Function(src + "; return stepItem;")() : () => NaN;
  const cell = (c, r, w = 100) => ({ left: c * 104, right: c * 104 + w, top: r * 44, bottom: r * 44 + 40 });
  // Two buttons on top, a grid of 3 + 2 cells, one full-width row below.
  const at = [cell(1, 0), cell(2, 0), cell(0, 1), cell(1, 1), cell(2, 1), cell(0, 2), cell(1, 2), cell(0, 3, 308)];
  ok("arrow keys walk the grid by column and row",
    step(at, 2, "ArrowRight") === 3 && step(at, 2, "ArrowDown") === 5 && step(at, 4, "ArrowDown") === 6 &&
    step(at, 5, "ArrowDown") === 7 && step(at, 7, "ArrowUp") === 6 && step(at, 3, "ArrowUp") === 0);
  ok("... stop at the ends, and know Home, End and a menu nobody has entered yet",
    step(at, 7, "ArrowDown") === 7 && step(at, 0, "ArrowLeft") === 0 && step(at, 7, "ArrowRight") === 7 &&
    step(at, 3, "Home") === 0 && step(at, 3, "End") === 7 && step(at, -1, "ArrowDown") === 0 &&
    step(at, -1, "ArrowUp") === 7 && step([], -1, "ArrowDown") === -1);
  ok("every bar button says whether its menu is open, and Escape closes it",
    ["menuEl", "targetMenuEl", "stepsMenuEl"].every((m) => new RegExp(`addMenu\\(\\{ el: ${m}, btn: `).test(main)) &&
    /function setMenu\(el, open\) \{[\s\S]{0,320}setAttribute\("aria-expanded"/.test(main) && !/(menuEl|targetMenuEl|stepsMenuEl)\.hidden = /.test(main) &&
    /e\.key === "Escape"/.test(main));
  const put = main.slice(main.indexOf("function placeBar()"), main.indexOf("function updateStartGate()"));
  ok("a bar that goes away takes all of its menus with it", !/setMenu\(/.test(put) && (put.match(/closeMenus\(\)/g) || []).length >= 4);
  ok("an open menu is never under the queue panel", Number(rule("#zs-menu")["z-index"]) > Number(rule("#zs-queue")["z-index"] || 0) &&
    rule("#zs-menu")["z-index"] === rule("#zs-target-menu")["z-index"]);
  {
    const place = (main.match(/function menuSpot\(want, above, below\) \{[\s\S]*?\n    \}/) || [])[0];
    const spot = place ? new Function(place + "; return menuSpot;")() : () => null;
    ok("a menu opens above the bar when it fits there, else on the roomier side",
      spot(300, 340, 600) === "above" && spot(450, 340, 420) === "below" && spot(450, 340, 200) === "above");
  }
  {
    const fn = (main.match(/function serverMeta\(id\) \{[\s\S]*?\n    \}/) || [])[0];
    const meta = fn ? new Function("A", fn + "; return serverMeta;")({ bridge: { tools: 33, servers: [
      { id: "vscode", alive: true, tools: 12 }, { id: "roblox", alive: false, tools: 0 }, { id: "one", alive: true, tools: 1 }] } }) : () => null;
    ok("each target shows its own tools, not the total of all servers",
      meta("vscode") === "12 tools" && meta("roblox") === "Offline" && meta("one") === "1 tool" && meta("effectcraft") === "" && meta("none") === "No tools");
  }
  ok("a panel is a modal dialog that keeps Tab inside and gives the focus back",
    /role="dialog" aria-modal="true"/.test(main) && /e\.key !== "Tab"/.test(main) && /switchBtn\.focus\(/.test(main));
  ok("every option in the panels is a switch of the same kind",
    /id="zs-bg-sessions" class="zs-mcp-check"|class="zs-mcp-check" id="zs-bg-sessions"/.test(main.replace(/\$\{[^}]*\}/g, "")) ||
    /toggleRow\([^\n]*id="zs-bg-sessions"/.test(main));
  ok("the panels carry no inline styles", !/style="/.test(main.slice(main.indexOf("function openMcpSettings"), main.indexOf("function buildMenu"))));
  ok("no entity glyphs stand in for icons", !/&#(9733|9881|10005);|&rarr;/.test(main));
}

// ── The steps of the session ───────────────────────────────────────────────
{
  ok("the bar has a button for the steps, beside the state and not instead of it",
    /<span id="zs-state" role="status"><\/span>/.test(main) && /<button id="zs-steps" type="button" hidden aria-haspopup="dialog" aria-expanded="false"/.test(main));
  ok("its panel is a menu like the others", rule("#zs-steps-menu").background === "var(--zs-pop)" &&
    rule("#zs-steps-menu")["z-index"] === rule("#zs-menu")["z-index"] && /:is\([^)]*#zs-steps-menu[^)]*\) \{\s*pointer-events: auto/.test(bare));
  const fn = main.slice(main.indexOf("function renderSteps("), main.indexOf("function openStep("));
  ok("the list is rebuilt when a step changes, not on every beat, so a click lands",
    /dataset\.sig === sig/.test(fn) && /textContent !== /.test(fn));
  ok("... keeps its place at the newest step", /scrollTop = /.test(fn) && /scrollHeight/.test(fn));
  ok("a step leads to its card, or shows what it held when the card is gone",
    /scrollIntoView\(/.test(main) && /else openStep\(step\)/.test(main));
  ok("page text never becomes markup in the panel", /esc\(s\.name\)/.test(fn) && /\besc\(/.test(main.slice(main.indexOf("function openStep("), main.indexOf("function openStep(") + 1500)));
  ok("a failed step gives its reason in the list", /zs-step-why/.test(fn) && rule(".zs-step-why").color === "var(--zs-fg-2)");
  ok("the log can be copied, with an answer", /ZSSteps\.log\(/.test(main));
}

// ── What the bar says while the agent works, and when it is done ───────────
{
  const say = main.slice(main.indexOf("function renderBar()"), main.indexOf("function setStarted()"));
  ok("the bar says the agent works, and on what", /<b>Working<\/b>/.test(say) && /esc\(A\.toolName\)/.test(say));
  ok("... but not while the user reads back through the chat", /const live = \(A\.held \|\| !scrollSuppressed\(\)\) && \(A\.running \|\| A\.toolRunning\)/.test(say));
  ok("... and says when it is done, in this chat only", /A\.done && A\.done\.key === P\.conversationKey\(\)/.test(say) && /ZSSteps\.doneLine\(A\.done\)/.test(say));
  ok("a chat with an agent says Connecting too, before anything is known, instead of blaming the bridge",
    /else if \(!A\.statusKnown && !A\.starting && Date\.now\(\) - barBornAt < 8000\)/.test(say));
  ok("the sound at the end is off until the user turns it on", /const DONE_SOUND_KEY = "zsDoneSound"/.test(main) && /let doneSound = false;/.test(main) &&
    /id="zs-done-sound"/.test(main) && !/"(audio|tts|notifications)"/i.test(read("/manifest.json")));
}

// ── A command that waits for the user's approval ───────────────────────────
{
  const say = main.slice(main.indexOf("function renderBar()"), main.indexOf("function setStarted()"));
  ok("the bar says that a command waits for approval, and which", /A\.toolRunning && A\.waitsOk/.test(say) && /<b>Needs your OK<\/b>/.test(say) &&
    /label = "Review"; kind = "review"/.test(say));
  ok("... with the way to answer beside Stop, not instead of it", /\(busy && kind !== "review"\) \|\| !kind/.test(say));
  ok("... and room for the words in a narrow window", rule("#zs-bar.zs-bar-narrow.zs-asks :is(.zs-target-wrap, #zs-switch)").display === "none" &&
    /classList\.toggle\("zs-asks", kind === "review"\)/.test(say));
  ok("... and is a short one in a narrow window", /const narrow = queuePanel\.classList\.contains\("zs-q-narrow"\)/.test(main) &&
    /narrow \? \(A\.started \? "Message the agent" : "Queue a message"\)/.test(main));
  ok("the hint in the queue's field stays on one line", rule("#zs-q-input::placeholder")["white-space"] === "nowrap");
  const click = main.slice(main.indexOf("function onActionClick("), main.indexOf("// ── Custom prompt (persisted)"));
  ok("a script in the page cannot press Review", /kind === "review"/.test(click) && /ev\.isTrusted/.test(click) && /type: "zs-open-approvals"/.test(click));
  ok("... and when the panel cannot open the user is told where to go", /toast\(/.test(click));
  ok("the page itself can never approve", !/approval_decision/.test(main) && !/set_approval_mode/.test(main));
  ok("a call starts and ends with nothing to approve", (main.match(/A\.waitsOk = false;/g) || []).length >= 3);
  ok("the sound also calls when an approval is needed", /A\.waitsOk = !!msg\.waiting;[\s\S]{0,120}chime\(\)/.test(main));
  ok("what follows a refusal is said in plain words", !/requires out-of-DOM approval in/.test(main) && !/High-impact action blocked/.test(main));
}

// ── Messages, the setup card, the subagent list, the capture preview ───────
{
  ok("messages and cards share the shell of the menus",
    [".zs-banner", ".zs-toast", "#zs-setup", ".zs-sa-chip", ".zs-shot"].every((s) =>
      rule(s).background === "var(--zs-pop)" && rule(s).color === "var(--zs-fg)" && rule(s).border === "1px solid var(--zs-line)"));
  const part = css.slice(css.indexOf("/* ── messages at the top"), css.indexOf("/* ── ChatGPT tool card: readable in BOTH"));
  ok("... with no colour of their own", part.length > 500 &&
    !/(color|background|border[\w-]*): [^;]*(#[0-9a-f]{3,8}\b|rgba?\()/i.test(part));
  ok("two messages at once stand below each other", rule(".zs-stack").position === "fixed" &&
    rule(".zs-stack")["flex-direction"] === "column" && !rule(".zs-banner").position && !rule(".zs-toast").position);
  ok("a screen reader hears them", /setAttribute\("role", "alert"\)/.test(main) && /setAttribute\("role", "status"\)/.test(main));
  const action = main.slice(main.indexOf("function actionBanner("), main.indexOf("function banner("));
  ok("the countdown sits on the button it will press, not in the message",
    /label === timeoutAction/.test(action) && !/\.textContent = `\$\{msg\}/.test(action) && /finish\(label\)/.test(action));
  const tray = main.slice(main.indexOf("function updateSubagentProgress("), main.indexOf("    build();\n"));
  ok("subagent buttons survive a progress update, so a click lands", /acts\.dataset\.sig !== sig/.test(tray));
  ok("subagent progress reads: a spinner while it runs, a reason in full when it fails",
    /zs-spin/.test(tray) && /\.title = /.test(tray));
  ok("the setup card copies with an answer, and opens the page",
    /writeText\(GITHUB_URL\)\.then\(/.test(main) && /window\.open\(GITHUB_URL/.test(main));
  ok("the lock text over the message box reads on every composer",
    rule("#zs-input-cover").color === "var(--zs-fg-2)" && rule("#zs-input-cover .zs-cover-sub").color === "var(--zs-fg-3)");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
