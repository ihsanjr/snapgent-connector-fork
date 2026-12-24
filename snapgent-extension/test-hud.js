// Guards the in-page status HUD (report 2026-11-18):
//   "background item di bikin transparant aja, di sebelah agent working tambahin
//    icon loading, trus yang card floating yang nembel ada active dsbnya tambahin
//    tombol hide jadi pindah bullet … nanti kalo di klik lagi floatingnya muncul"
//
// Three behaviours are pinned here, all source-level (core/main.js is a browser
// IIFE that needs the chrome.* runtime and a live page):
//   1. the composer cover is TRANSPARENT (the typed text is already invisible,
//      so a painted slab only read as a block dropped over the input),
//   2. the cover carries a live spinner next to "Agent is working…",
//   3. the floating status card can be hidden into a round button placed
//      OUTSIDE the text input, and that button brings the card back - with the
//      choice persisted.
// Run: node test-hud.js
const fs = require("fs");

const src = fs.readFileSync(__dirname + "/core/main.js", "utf8");
const css = fs.readFileSync(__dirname + "/overlay.css", "utf8");

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name); }
}

// ── 1. The cover surface is transparent ────────────────────────────────────
ok("cover has a transparent CSS surface",
  /#zs-input-cover \{[^}]*background: transparent/.test(css));
ok("cover is never repainted with a matched opaque colour",
  /cover\.style\.background = "transparent"/.test(src) &&
  !/cover\.style\.background = opaqueBg\(/.test(src));

// ── 2. A spinner sits beside "Agent is working…" ───────────────────────────
ok("cover markup includes the spinner before the label",
  /<span class="zs-cover-spin"[^>]*><\/span><span class="zs-cover-main">Agent is working…<\/span>/.test(src));
ok("cover spinner has a rotation animation",
  /#zs-input-cover \.zs-cover-spin \{[^}]*animation: zs-cover-spin/.test(css) &&
  /@keyframes zs-cover-spin \{ to \{ transform: rotate\(360deg\); \} \}/.test(css));

// ── 3. Hide button → round button → restore ───────────────────────────
ok("status card has a hide button",
  /<button id="zs-bar-hide"/.test(src) &&
  /#zs-bar-hide \{[^}]*border-radius/.test(css));
ok("collapsed trigger is a round floating button in the Sub-In mint",
  /<button id="zs-dot"/.test(src) &&
  /#zs-dot \{[^}]*border-radius: 50%/.test(css) &&
  /#zs-dot \{[^}]*color: var\(--zs-accent\)/.test(css));
ok("hide button collapses the card and reveals the dot",
  /for \(const b of \[hideBtn, dotBtn\]\) \{\s*if \(b\) b\.addEventListener\("click"/.test(src) &&
  /toggleBar = \(\) => \{\s*hudHidden = !hudHidden;\s*applyHud\(\);\s*persistHud\(\);/.test(src) &&
  /dotBtn\.hidden = !hudHidden/.test(src));
ok("the dot restores the card",
  /ev\.stopPropagation\(\);\s*toggleBar\(\);/.test(src) &&
  /bar\.style\.display = hudHidden \? "none" : "flex"/.test(src));
ok("the choice is persisted across reloads",
  /const HUD_HIDDEN_KEY = "zsHudHidden"/.test(src) &&
  /chrome\.storage\.local\.set\(\{ \[HUD_HIDDEN_KEY\]: hudHidden \}\)/.test(src) &&
  /chrome\.storage\.local\.get\(HUD_HIDDEN_KEY/.test(src));
ok("collapsed card is skipped by the positioning loop but the loop stays alive",
  /if \(hudHidden\) \{\s*bar\.style\.display = "none";/.test(src) &&
  /placeDot\(\);\s*return;/.test(src));
// Request 2026-12-24: "untuk tombol menampilkan aku mau diletakkin ke pojok kanan
// bawah jika tidak menggganggu sih". The corner, unless the site needs it.
{
  const nl = src.replace(/\r\n/g, "\n");
  const from = nl.indexOf("    // ── Where the round button stands"), to = nl.indexOf("    // ── end: where the round button stands");
  ok("the place of the round button is worked out in one spot", from > 0 && to > from);
  // A window with the message box and whatever else the site puts in it.
  const spot = (w, h, box, things = [], turns = []) => {
    const document = { documentElement: { clientWidth: w }, elementsFromPoint: (x, y) => things.filter((t) => x >= t.l && x <= t.r && y >= t.t && y <= t.b) };
    return new Function("document", "innerWidth", "innerHeight", "getComputedStyle", "getItemSet", nl.slice(Math.max(0, from), Math.max(0, to)) + "\n; return { dotStepNow, dotCorner };")(
      document, w, h, (e) => ({ position: e.fixed ? "fixed" : "static" }), () => new Set(turns));
  };
  const thing = (l, t, r, b, o = {}) => ({ l, t, r, b, parentElement: o.up || null, fixed: !!o.fixed, clientWidth: r - l, clientHeight: b - t, contains: (n) => n === o.holds, matches: () => o.control !== false, closest: () => (o.ours ? {} : null) });
  const HOME = {}; // the message box itself
  const box = (l, t, r, b) => ({ left: l, top: t, right: r, bottom: b, width: r - l });
  const step = (...a) => { const s = spot(...a); return s.dotStepNow(a[2], HOME); };
  if (to > from && from > 0) {
    const wide = box(406, 760, 1174, 870);
    const at = spot(1180 + 400, 900, wide).dotCorner(0);
    ok("the round button stands in the bottom right corner of the page", at.left + 34 === 1580 - 20 && at.top + 34 === 900 - 20 && step(1580, 900, wide) === 0);
    ok("... one step up when the site has a button there", step(1580, 900, wide, [thing(1530, 850, 1562, 882)]) === 1);
    ok("... text and empty boxes of the site do not count", step(1580, 900, wide, [thing(0, 0, 1580, 900, { control: false })]) === 0);
    ok("... nor does a link in the chat that scrolls past", (() => { const turn = { parentElement: null }; return step(1580, 900, wide, [thing(1400, 800, 1580, 900, { up: turn })], [turn]) === 0; })());
    const floats = (l, t, r, b, holds) => thing(l, t, r, b, { control: false, fixed: true, holds });
    ok("... a notice that floats there does, also where it has no button: it would cover ours", step(480, 860, box(24, 326, 456, 382), [floats(0, 644, 480, 860)]) === -1 &&
      step(1580, 900, wide, [floats(1300, 850, 1560, 890)]) === 1);
    ok("... but not the frame of the whole page, or the one that holds the message box", step(1580, 900, wide, [floats(0, 0, 1580, 900)]) === 0 &&
      step(1580, 900, wide, [floats(0, 740, 1580, 900, HOME)]) === 0);
    ok("... nor does our own UI", step(1580, 900, wide, [thing(1400, 800, 1580, 900, { ours: true })]) === 0);
    ok("a message box as wide as the window sends it above the box", step(380, 800, box(8, 720, 372, 790)) === 2 && step(380, 800, box(8, 640, 372, 790)) === -1);
    ok("... and so does a panel that fills the right side, such as a document beside the chat", step(1580, 900, wide, [thing(1200, 0, 1580, 900)]) === -1);
  }
  const body = (nl.match(/    function placeDot\(\) \{[\s\S]*?\n    \}\n/) || [""])[0];
  ok("... outside the box, at its right edge",
    /dotBtn\.style\.left = Math\.round\(r\.right - 38\) \+ "px"/.test(body) && /dotBtn\.style\.top = Math\.max\(4, Math\.round\(r\.top - 44\)\) \+ "px"/.test(body));
  ok("it does not stand over a login window or a bot check", /coveredNow\(\)/.test(body));
  ok("it moves only when two looks in a row agree, or when it would touch the message box", /next === dotNext/.test(body) && /dotTouches\(/.test(body));
}
ok("while the bar is hidden the round button tells what the bar would say",
  /dotBtn\.classList\.toggle\("zs-busy", works\)/.test(src) && /dotBtn\.classList\.toggle\("zs-wait", kind === "review"\)/.test(src) &&
  /#zs-dot\.zs-busy::after \{[^}]*animation: zs-rot/.test(css) &&
  /prefers-reduced-motion: reduce\) \{\s*#zs-dot\.zs-busy::after \{[^}]*animation: none/.test(css));

// ── 4. The composer's own placeholder is hidden while the agent works ──────
//       (report 2026-11-18: "place holder Ask Chat Gpt nya bisa di ilangin gak
//        ya kalo agent is working? nanti munculin lagi pas udah selesai")
ok("the cover hides the site's own placeholder via a root class",
  /html\.zs-cover-on \[data-placeholder\]/.test(css) &&
  /html\.zs-cover-on p\.placeholder \{[^}]*visibility: hidden !important/.test(css));
ok("the root class goes on while the cover is intended on",
  /document\.documentElement\.classList\.add\("zs-cover-on"\)/.test(src));
ok("the placeholder comes back when the loop ends",
  (src.match(/document\.documentElement\.classList\.remove\("zs-cover-on"\)/g) || []).length >= 2 &&
  /cover\.dataset\.on = "";[\s\S]{0,320}remove\("zs-cover-on"\)/.test(src));
ok("it also comes back while the cover is scroll-hidden",
  /if \(on && scrollSuppressed\(\)\) \{[\s\S]{0,60}cover\.style\.display = "none";[\s\S]{0,320}remove\("zs-cover-on"\)/.test(src));

// ── 5. Hiding the placeholder never hides the composer itself ──────────────
//       (report 2026-12-02: "untuk gemini, tidak ada sesuatu pesan yang
//        terkirim"). Gemini's Quill editor (.ql-editor) and Claude's
//       ProseMirror root carry data-placeholder on the contenteditable ITSELF.
//       A bare [data-placeholder] rule made the whole editor visibility:hidden
//       for the entire loop; a hidden element cannot take focus, so every
//       execCommand("insertText") landed nowhere and Start never sent the
//       system prompt (measured live: activeElement stayed BODY, editor empty,
//       send.click found:false).
const coverHides = [];
for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)) {
  if (!/visibility:\s*hidden/.test(m[2])) continue;
  for (const sel of m[1].split(",").map((s) => s.trim())) if (sel.includes("zs-cover-on")) coverHides.push(sel);
}
ok("no cover rule hides an editable element itself",
  coverHides.length > 0 &&
  coverHides.every((sel) => {
    if (/::(before|after)$/.test(sel)) return true; // only a pseudo-element
    const last = sel.split(/\s+/).pop();
    return !/\[data-placeholder\]/.test(last) ||
      (/:not\(\[contenteditable\]\)/.test(last) && /:not\(textarea\)/.test(last));
  }));
ok("an editor that carries its own data-placeholder hides only its ::before",
  coverHides.includes("html.zs-cover-on [contenteditable][data-placeholder]::before"));

// ── 6. The MCP target pill follows the selected target ─────────────────────
//       Providers with barMount() (Gemini) move #zs-bar into the site's
//       composer, out of #zs-root. setTarget() looked the pill label up with
//       root.querySelector, found nothing, and the pill kept saying "None"
//       while the session ran against the chosen target (measured live: select
//       "antigravity", pill "None", status "Active · Antigravity IDE").
const setTargetBody = (src.match(/function setTarget\(id = selectedTargetId\) \{[\s\S]*?\n    \}/) || [""])[0];
ok("setTarget finds the pill label through the cached button, not #zs-root",
  /targetBtn && targetBtn\.querySelector\("#zs-target-name"\)/.test(setTargetBody) &&
  !/root && root\.querySelector\("#zs-target-name"\)/.test(setTargetBody));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
