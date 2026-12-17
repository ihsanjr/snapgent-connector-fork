// Node tests for providers/gemini-idle.js: idle callbacks of a hidden Gemini tab.
// Run: node test-gemini-idle.js. Not shipped.
const fs = require("fs");
const vm = require("vm");

const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

const src = fs.existsSync(__dirname + "/providers/gemini-idle.js")
  ? fs.readFileSync(__dirname + "/providers/gemini-idle.js", "utf8")
  : "";

// A page whose own idle callbacks run only when the test says so, as in a hidden Chrome tab.
function createPage({ hidden }) {
  const listeners = [];
  const native = new Map();
  let nextId = 1;
  const document = {
    hidden,
    addEventListener: (type, fn) => { if (type === "visibilitychange") listeners.push(fn); },
  };
  const window = {
    requestIdleCallback: (fn, options) => { const id = nextId++; native.set(id, { fn, options }); return id; },
    cancelIdleCallback: (id) => { native.delete(id); },
  };
  vm.runInNewContext(src, { window, document, performance, MessageChannel, Map, Math });
  return {
    window,
    native,
    hide: () => { document.hidden = true; for (const fn of listeners) fn(); },
    browserIsIdle: (deadline) => {
      const due = [...native.values()];
      native.clear();
      for (const job of due) job.fn(deadline);
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

(async () => {
  const visible = createPage({ hidden: false });
  const seen = [];
  const nativeDeadline = { didTimeout: false, timeRemaining: () => 7 };
  visible.window.requestIdleCallback((d) => seen.push(d), { timeout: 900 });
  await settle();
  ok("a visible page keeps waiting for the browser", seen.length === 0 && [...visible.native.values()][0].options.timeout === 900);
  visible.browserIsIdle(nativeDeadline);
  ok("a visible page gets the browser's own deadline", seen.length === 1 && seen[0] === nativeDeadline);

  const hidden = createPage({ hidden: true });
  const runs = [];
  hidden.window.requestIdleCallback((d) => runs.push(d.timeRemaining()));
  await settle();
  ok("a hidden page runs the callback without the browser", runs.length === 1 && runs[0] > 0 && runs[0] <= 50);
  hidden.browserIsIdle(nativeDeadline);
  ok("a hidden page runs the callback once", runs.length === 1);

  let cancelled = 0;
  const id = hidden.window.requestIdleCallback(() => { cancelled++; });
  hidden.window.cancelIdleCallback(id);
  await settle();
  ok("a cancelled callback does not run in a hidden page", cancelled === 0 && !hidden.native.has(id));

  const covered = createPage({ hidden: false });
  let late = 0;
  covered.window.requestIdleCallback(() => { late++; });
  covered.hide();
  await settle();
  ok("a page that becomes hidden runs what was waiting", late === 1);

  const looping = createPage({ hidden: true });
  let rounds = 0;
  const again = () => { rounds++; looping.window.requestIdleCallback(again); };
  looping.window.requestIdleCallback(again);
  await settle();
  const after = rounds;
  await settle();
  ok("a callback that asks for itself again does not spin in a hidden page", after > 1 && after <= 100 && rounds === after && looping.native.size === 1);

  const manifest = JSON.parse(fs.readFileSync(__dirname + "/manifest.json", "utf8"));
  const entry = manifest.content_scripts.find((c) => c.js.includes("providers/gemini-idle.js"));
  ok(
    "the manifest loads it in Gemini's own world before the page starts",
    Boolean(entry) && entry.world === "MAIN" && entry.run_at === "document_start"
    && entry.js.length === 1 && entry.matches.join() === "https://gemini.google.com/*"
  );
  process.exit(); // the message channels would keep Node running
})();
