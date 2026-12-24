// Where the card of a command stands. Run: node test-cardspot.js. Not shipped.
//
// On eight sites the card was pinned as the first child of the turn, so it stood
// above the sentence that introduces it ("I will read the parser." came BELOW the
// card that reads it). It belongs right below the words it came with and above the
// site's own row of buttons, and it may not wander while the reply is written: a
// card that is moved starts its spinner again, which looks like blinking.
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/core/main.js", "utf8").replace(/\r\n/g, "\n");
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; process.exitCode = 1; } console.log((cond ? "PASS" : "FAIL") + "  " + name); };

// ── A small page: elements with a class, a style and an order ───────────────
function el(tag, cls, kids = [], style = {}) {
  const n = { nodeType: 1, tagName: tag.toUpperCase(), kids: [], up: null, style, names: new Set(cls.split(/\s+/).filter(Boolean)) };
  n.classList = { contains: (c) => n.names.has(c), add: (c) => n.names.add(c), remove: (c) => n.names.delete(c) };
  const one = (s) => {
    const role = /^\[role='(\w+)'\]$/.exec(s), part = /^\[class\*='([\w-]+)' i\]$/.exec(s);
    if (role) return style.role === role[1];
    if (s === "[data-zs-camouflage]") return !!style.camouflage;
    if (part) return [...n.names].some((c) => c.toLowerCase().includes(part[1]));
    return s[0] === "." ? n.names.has(s.slice(1)) : s.toUpperCase() === n.tagName;
  };
  n.matches = (sel) => sel.split(",").some((s) => one(s.trim()));
  n.closest = (sel) => { for (let e = n; e; e = e.up) if (e.matches(sel)) return e; return null; };
  n.contains = (o) => { for (let e = o; e; e = e.up) if (e === n) return true; return false; };
  n.querySelectorAll = (sel) => n.kids.flatMap((k) => [...(k.matches(sel) ? [k] : []), ...k.querySelectorAll(sel)]);
  n.querySelector = (sel) => n.querySelectorAll(sel)[0] || null;
  n.remove = () => { if (n.up) { n.up.kids = n.up.kids.filter((k) => k !== n); n.up = null; } };
  n.insertBefore = (k, ref) => { k.remove(); const i = ref ? n.kids.indexOf(ref) : -1; if (i < 0) n.kids.push(k); else n.kids.splice(i, 0, k); k.up = n; n.moves = (n.moves || 0) + 1; return k; };
  n.compareDocumentPosition = (o) => {
    const root = (e) => (e.up ? root(e.up) : e), all = (e) => [e, ...e.kids.flatMap(all)], order = all(root(n));
    return order.indexOf(o) > order.indexOf(n) ? 4 | (n.contains(o) ? 16 : 0) : 2;
  };
  const get = (name, fn) => Object.defineProperty(n, name, { get: fn });
  const beside = (d) => (n.up ? n.up.kids[n.up.kids.indexOf(n) + d] || null : null);
  get("parentElement", () => n.up); get("firstChild", () => n.kids[0] || null); get("firstElementChild", () => n.kids[0] || null);
  get("nextSibling", () => beside(1)); get("nextElementSibling", () => beside(1)); get("previousElementSibling", () => beside(-1));
  for (const k of kids) { k.up = n; n.kids.push(k); }
  return n;
}
const p = (cls = "") => el("p", cls), hid = (tag = "pre", kids) => el(tag, "zs-tool-hide", kids), chipEl = () => el("div", "zs-chip run");
const bar = () => el("div", "actions", [el("button", ""), el("button", "")]);
const FLEX_ROW = { display: "flex", flexDirection: "row" }, FLEX_COL = { display: "flex", flexDirection: "column" };

const from = src.indexOf("  // ── Where the card of a command goes"), to = src.indexOf("  // ── end: where the card goes");
ok("the place of a card is worked out in one spot of the core", from > 0 && to > from);
// What is known about a turn is read again every time here: this page has nothing that watches it.
const look = { fact: (turn, key, make) => make() };
const load = (P, items = new Set()) => new Function("P", "getComputedStyle", "isInsideOtherItem", "look",
  src.slice(Math.max(0, from), Math.max(0, to)) + "\n; return { seatCard, cardMoved };")(
  { chipAtItemLevel: true, ...P }, (e) => ({ display: "block", flexDirection: "row", gridTemplateColumns: "none", ...e.style }),
  (e, item) => { for (let x = e; x && x !== item; x = x.up) if (items.has(x)) return true; return false; }, look);
// Seats a new card and says where it stands: the nodes before and after it.
function seat(item, P = {}, items) {
  const core = load(P, items), chip = chipEl();
  core.seatCard(item, chip);
  return { core, chip, before: chip.previousElementSibling, after: chip.nextElementSibling, host: chip.parentElement };
}

if (to > from && from > 0) {
  {
    const words = p(), cmd = hid(), item = el("div", "turn", [words, cmd]);
    const s = seat(item);
    ok("the turn is the text itself: the card follows the sentence and its command", s.host === item && s.before === cmd);
    item.insertBefore(p(), null);
    ok("... words that come after the command do not move it", !s.core.cardMoved(item, s.chip));
    const moves = item.moves; s.core.seatCard(item, s.chip);
    ok("... and painting it again does not either", item.moves === moves);
  }
  {
    const body = el("div", "markdown", [p(), hid()]), item = el("div", "turn", [body]);
    const s = seat(item);
    ok("the text has a box of its own: the card stands below the box, where it survives a new render of the text", s.host === item && s.before === body);
    item.insertBefore(bar(), null);
    ok("... buttons that appear below it leave it there", !s.core.cardMoved(item, s.chip) && s.chip.nextElementSibling.matches(".actions"));
  }
  {
    const body = el("div", "markdown", [p(), hid()]), inner = el("div", "inner", [body]), item = el("div", "turn", [inner]);
    const s = seat(item);
    ok("the buttons are not there yet: the card stands below everything", s.before === inner);
    inner.insertBefore(bar(), null);
    ok("... they appear above it, deeper in the turn: it has to move", s.core.cardMoved(item, s.chip));
    s.core.seatCard(item, s.chip);
    ok("... to between the text and the buttons", s.chip.parentElement === inner && s.chip.previousElementSibling === body && s.chip.nextElementSibling.matches(".actions"));
    ok("... once", !s.core.cardMoved(item, s.chip));
    const row = inner.kids[2], moves = () => (item.moves || 0) + (inner.moves || 0);
    row.remove(); let n = moves(); const still = !s.core.cardMoved(item, s.chip); s.core.seatCard(item, s.chip);
    ok("... buttons that go away again, as on hover, do not send it back", still && moves() === n && s.chip.parentElement === inner);
    inner.insertBefore(row, null); n = moves(); s.core.seatCard(item, s.chip);
    ok("... and it does not care when they return", !s.core.cardMoved(item, s.chip) && moves() === n);
  }
  {
    const body = el("div", "text", [p(), hid()]), item = el("div", "turn", [el("img", "avatar"), body], FLEX_ROW);
    const s = seat(item);
    ok("picture and text side by side: the card does not become a third column", s.host === body && s.before === body.kids[1]);
    const grid = el("div", "g", [el("img", ""), body], { display: "grid", gridTemplateColumns: "32px 640px" });
    s.chip.remove(); ok("... nor in a grid", seat(el("div", "turn", [grid])).before === grid);
    const one = el("div", "g", [p(), hid()], { display: "grid", gridTemplateColumns: "640px" });
    ok("a grid of one column is a column", seat(one).before === one.kids[1]);
    const wrap = el("div", "w", [el("div", "text", [p(), hid()])], { display: "contents" });
    ok("a box without a layout of its own takes that of the box around it", seat(el("div", "turn", [wrap], FLEX_COL)).before === wrap);
  }
  {
    const think = el("details", "thinking", [el("button", ""), p()]), body = el("div", "markdown", [p(), hid()]), item = el("div", "turn", [think, body, bar()]);
    ok("a button above the text (show thinking) changes nothing", seat(item).before === body);
    const other = el("div", "markdown", [p(), hid(), el("div", "md-code-block", [el("button", ""), el("pre", "")])]);
    ok("the copy button of another code block is not the row of buttons", seat(el("div", "turn", [other])).before === other);
  }
  {
    const card = hid("div", [hid("pre")]), body = el("div", "markdown", [p(), card, bar()]), item = el("div", "turn", [body]);
    ok("a hidden box in a hidden box counts as one", seat(item).before === card);
    const cmd = hid(), echo = el("div", "zs-tool-hide", [], { camouflage: true });
    ok("the copy of a question that AI Mode shows on hover, hidden too, is not a command", seat(el("div", "turn", [p(), cmd, p(), echo])).before === cmd);
  }
  {
    const a = hid("p"), item = el("div", "turn", [p(), a]);
    const s = seat(item);
    item.insertBefore(hid("p"), null); item.insertBefore(hid("p"), null);
    ok("a command written over many paragraphs does not drag the card along", s.before === a && !s.core.cardMoved(item, s.chip));
  }
  {
    const quote = hid(), think = el("model-thoughts", "", [p(), quote]), body = el("message-content", "", [p(), hid()]);
    const content = el("div", "content", [think, body]), item = el("model-response", "", [el("div", "box", [content])]);
    const s = seat(item, { thinkingSel: "model-thoughts", chipAnchor: () => content });
    ok("an adapter can name the box: the card stands in it from the start", s.host === content && s.before === body);
    const later = el("div", "turn", [p(), hid(), el("div", "nested", [hid()])]);
    ok("a command of another turn inside this one is not ours", seat(later, {}, new Set([later.kids[2]])).before === later.kids[1]);
  }
  {
    const item = el("div", "turn", [p()]), words = item.kids[0], s = seat(item);
    ok("a command that is not hidden yet: below the text so far", s.before === words);
    const cmd = hid(); item.insertBefore(cmd, s.chip);
    ok("... and it stays", !s.core.cardMoved(item, s.chip));
    cmd.classList.remove("zs-tool-hide");
    ok("a site that drops our class for a moment does not move the card", !s.core.cardMoved(item, s.chip));
    const empty = el("div", "turn", []); ok("an empty turn takes the card as it is", seat(empty).host === empty);
  }
  {
    const row = el("div", "row"), col = el("div", "col", [p(), hid(), row]), item = el("div", "turn", [col]);
    const P = { chipAppend: true, chipAnchor: () => col, chipTrailRef: () => row };
    const s = seat(item, P);
    ok("Kimi, Qwen, GLM, Arena and Meta keep their own rule: last, but above the row they name", s.host === col && s.after === row);
    ok("... where it stays", !s.core.cardMoved(item, s.chip));
    col.insertBefore(p(), row);
    ok("... until text lands below it, then it goes last again", s.core.cardMoved(item, s.chip) && (s.core.seatCard(item, s.chip), s.chip.nextElementSibling === row));
  }
  {
    const s = load({ chipAtItemLevel: false });
    ok("DeepSeek, which puts the card into the text itself, is left alone", !s.cardMoved(el("div", "turn", [p(), hid()]), chipEl()));
  }
}

const body = (from, to) => { const i = src.indexOf(from); return src.slice(i, src.indexOf(to, i)); };
ok("painting, repairing and sweeping a card all ask the same question", /seatCard\(item, chip/.test(body("    chip(item, opts) {", "    ensureOwnedChip(")) &&
  /cardMoved\(item, chipEl/.test(body("    ensureOwnedChip(item, itemSet) {", "    toolBox(")) && /cardMoved\(item, chipNow/.test(body("    classify(item, next, itemSet) {", "    sweep() {")));
ok("no site pins the card above the text any more", !/anchor\.insertBefore\(chip, anchor\.firstChild\)/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
