// Node tests for core/look.js (run: node test-look.js). Not shipped.
//
// A long chat was slow because every pass over it asked the page the same
// questions once for every turn. These tests count how often the page is asked,
// and check that nothing read before is used again after the page changed.
const fs = require("fs");
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; process.exitCode = 1; } console.log((cond ? "PASS" : "FAIL") + "  " + name); };

// A page that keeps its changes until it is asked for them or tells the observer.
let waiting = [], tell = null;
class Observer {
  constructor(fn) { tell = fn; }
  observe() { }
  takeRecords() { const r = waiting; waiting = []; return r; }
}
const change = (target, addedNodes = []) => waiting.push({ target, addedNodes });
const load = (globals) => new Function(...Object.keys(globals),
  fs.readFileSync(__dirname + "/core/look.js", "utf8").replace(/if \(typeof module[^\n]*/, "") + "; return ZSLook;")(...Object.values(globals));
let clock = 0;
const page = () => load({ MutationObserver: Observer, document: { documentElement: {} }, performance: { now: () => clock }, module: undefined });

function chat(count) {
  const asked = { allItems: 0, lastAssistant: 0, isGenerating: 0 };
  const main = { parentNode: null };
  const turns = Array.from({ length: count }, (_, i) => ({ parentNode: main, text: "turn " + i }));
  const P = {
    allItems: () => { asked.allItems++; return turns; },
    lastAssistant: () => { asked.lastAssistant++; return turns[turns.length - 1]; },
    isGenerating: () => { asked.isGenerating++; return false; },
    itemText: (t) => t.text,
  };
  return { P, turns, asked, main };
}

{
  const cost = (count) => {
    const { P, turns, asked } = chat(count), look = page().create(P);
    look.pass(() => { for (const t of turns) { P.lastAssistant(); P.isGenerating(); P.allItems().indexOf(t); } });
    return asked;
  };
  const small = cost(5), big = cost(200);
  ok("one pass asks the page once, however long the chat is",
    big.lastAssistant === 1 && big.isGenerating === 1 && big.allItems === 1 && small.lastAssistant === 1);
}
{
  const { P, turns, asked } = chat(3), look = page().create(P);
  P.lastAssistant(); P.lastAssistant();
  ok("outside a pass every question goes to the page", asked.lastAssistant === 2);
  look.pass(() => P.lastAssistant());
  turns.push({ text: "new" });
  ok("... and the next pass asks again", look.pass(() => P.lastAssistant()) === turns[3]);
  let thrown = false;
  try { look.pass(() => { P.lastAssistant(); throw new Error("x"); }); } catch { thrown = true; }
  const before = asked.lastAssistant;
  P.lastAssistant();
  ok("... also after a pass that failed", thrown && asked.lastAssistant === before + 1);
  const at = asked.lastAssistant;
  look.pass(() => { P.lastAssistant(); look.pass(() => P.lastAssistant()); P.lastAssistant(); });
  ok("a pass inside a pass is part of it", asked.lastAssistant === at + 1);
}
{
  const { P, turns, main } = chat(10), look = page().create(P);
  let reads = 0;
  const text = (t) => look.fact(t, "text", () => { reads++; return t.text; });
  const all = () => look.pass(() => turns.map(text));
  all();
  ok("what a turn says is read once", reads === 10);
  reads = 0; all();
  ok("... and only the three newest turns are read again on the next pass", reads === 3);
  turns[2].text = "edited";
  change({ parentNode: { parentNode: turns[2] } });
  reads = 0;
  ok("a change deep inside a turn makes it new, even before the browser tells of it", all()[2] === "edited" && reads === 4);
  turns[4].text = "told";
  tell([{ target: turns[4] }]);
  ok("... and so does a change it has told of", all()[4] === "told");
  // Lists that draw only what is in view take a turn out, write another one into it
  // and put it back: the page tells of the coming back only.
  turns[6].text = "used again";
  change(main, [turns[6]]);
  ok("a turn that was changed outside the page is read again when it comes back", all()[6] === "used again");
  turns[6].text = "in a wrapper";
  change(main, [{ parentNode: main, contains: (n) => n === turns[6], querySelectorAll: () => [turns[6]] }]);
  ok("... also inside something else", all()[6] === "in a wrapper");
  turns[5].text = "unseen";
  ok("a change nobody can see is missed at first", all()[5] === "turn 5");
  look.refresh(5); look.refresh(5);
  ok("... and found when the turns are read again in turn", all()[5] === "unseen");
  reads = 0; text(turns[0]);
  ok("outside a pass a turn is always read", reads === 1);
}
{
  const { P, turns } = chat(6), look = load({ MutationObserver: class { observe() { } }, document: { documentElement: {} }, performance, module: undefined }).create(P);
  let reads = 0;
  const all = () => look.pass(() => turns.map((t) => look.fact(t, "text", () => ++reads)));
  all(); all();
  ok("with nothing to watch the page with, every pass reads everything", reads === 12);
}
{
  let asks = 0;
  const L = page(), get = L.same(() => ++asks);
  get(); get(); get();
  ok("a provider's search is not repeated while the page stays the same", asks === 1);
  change({ parentNode: null });
  ok("... is repeated after a change", get() === 2 && get() === 2);
  clock += 1000;
  ok("... and after a quarter of a second in any case", get() === 3);
}
{
  const lists = JSON.parse(fs.readFileSync(__dirname + "/manifest.json", "utf8")).content_scripts.map((c) => c.js).filter((js) => js.includes("core/main.js"));
  ok("every site loads core/look.js before its provider and the core", lists.length >= 14 && lists.every((js) => {
    const at = js.indexOf("core/look.js");
    return at >= 0 && at < js.indexOf("core/main.js") && js.every((f, i) => !f.startsWith("providers/") || at < i);
  }));
}
console.log(`\n${pass} passed, ${fail} failed`);
