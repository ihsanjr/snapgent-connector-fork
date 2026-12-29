// Node tests for core/handoff.js (run: node test-handoff.js). Not shipped.
// Pins the three decisions Context Relay makes: WHEN a loop end is worth a
// handoff, WHAT the next AI receives, and WHERE the task goes next.
const fs = require("fs");
const path = require("path");
const H = require("./core/handoff.js");

let failed = 0;
const ok = (name, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) { failed++; process.exitCode = 1; }
};

// ── WHEN ───────────────────────────────────────────────────────────────────
ok("rate-limit fast fail hands off", H.reasonFor({ kind: "fast_fail", errorCode: "http_429_rate_limit" }) === "rate_limit");
ok("captcha fast fail hands off as blocked", H.reasonFor({ kind: "fast_fail", errorCode: "captcha_sorry" }) === "blocked");
ok("unknown fast fail is a provider error", H.reasonFor({ kind: "fast_fail", errorCode: "weird" }) === "provider_error");
ok("context limit hands off", H.reasonFor({ kind: "context_limit" }) === "context_limit");
ok("busy context limit counts as a rate limit",
  H.reasonFor({ kind: "context_limit" }, { errorCode: "http_429_rate_limit" }) === "rate_limit");
ok("too long hands off", H.reasonFor({ kind: "too_long" }) === "context_limit");
ok("timeout hands off", H.reasonFor({ kind: "timeout" }) === "timeout");
ok("dead placeholder turn hands off", H.reasonFor({ kind: "fallback_turn" }) === "stalled");
ok("empty reply hands off", H.reasonFor({ kind: "empty" }) === "empty_reply");
ok("a normal final answer does not hand off", H.reasonFor({ kind: "text", text: "Done. I updated app.js." }) === null);
ok("a short usage-cap notice hands off",
  H.reasonFor({ kind: "text", text: "You've reached your usage limit. Your limit resets at 5:00 PM." }) === "usage_limit");
ok("Claude's out-of-messages notice is a limit", H.isUsageLimitText("You are out of free messages until 9 PM"));
ok("ChatGPT usage cap is a limit", H.isUsageLimitText("You've hit the current usage cap for GPT-5. Upgrade to continue."));
ok("Indonesian limit notice is a limit", H.isUsageLimitText("Anda telah mencapai batas penggunaan. Coba lagi nanti."));
ok("a LONG answer that discusses rate limits is not a limit",
  !H.isUsageLimitText("Here is how to handle 429 Too Many Requests in your API client. ".repeat(40)));
ok("no result means no handoff", H.reasonFor(null) === null);
ok("a tool turn is never a handoff", H.reasonFor({ kind: "tool" }) === null);

// ── WHAT ───────────────────────────────────────────────────────────────────
{
  const turns = [
    { role: "user", text: "Build a todo app in src/ with tests." },
    { role: "assistant", text: '{"command":"list_dir","params":{"path":"src"}}' },
    { role: "tool", text: "Output of 'list_dir': app.js\nindex.html" },
    { role: "assistant", text: "Now writing the tests." },
  ];
  const pkt = H.buildPacket({ fromProvider: "chatgpt", fromName: "ChatGPT", reason: "usage_limit", target: "vscode", turns, hop: 0 });
  ok("packet names the previous AI and why it stopped", pkt.includes("ChatGPT reached its usage limit"));
  ok("packet carries the original request", pkt.includes("== Original request ==\nBuild a todo app in src/ with tests."));
  ok("packet carries tool results", pkt.includes("TOOL RESULT: Output of 'list_dir'"));
  ok("packet keeps reading order", pkt.indexOf("list_dir") < pkt.indexOf("Now writing the tests."));
  ok("packet names the workspace target", pkt.includes("(vscode)"));
  ok("first handoff is numbered #1", pkt.startsWith("[SNAPGENT HANDOFF #1]"));
  ok("packet does not repeat the goal as a transcript line", (pkt.match(/Build a todo app/g) || []).length === 1);

  const many = [{ role: "user", text: "Goal: migrate the DB." }];
  for (let i = 0; i < 400; i++) many.push({ role: i % 2 ? "assistant" : "tool", text: `step ${i} ` + "x".repeat(300) });
  const big = H.buildPacket({ fromProvider: "claude", reason: "context_limit", turns: many, maxChars: 8000, hop: 2 });
  ok("packet respects its size budget", big.length <= 8000);
  ok("packet keeps the NEWEST turns when trimming", big.includes("step 399") && !big.includes("step 10 "));
  ok("packet says older turns were omitted", /\(\d+ older turns omitted\)/.test(big));
  ok("third handoff is numbered #3", big.startsWith("[SNAPGENT HANDOFF #3]"));
  ok("goal survives trimming", big.includes("Goal: migrate the DB."));

  const tiny = H.buildPacket({
    fromProvider: "claude",
    reason: "context_limit",
    goal: "G".repeat(3000),
    turns: [{ role: "user", text: "G".repeat(3000) }, { role: "assistant", text: "working" }],
    maxChars: 2000,
    hop: 0,
  });
  ok("packet with small maxChars and huge goal still respects maxChars", tiny.length <= 2000);

  const shortTurns = [
    { role: "user", text: "Fix login bug" },
    { role: "assistant", text: "Inspecting auth.js" },
    { role: "tool", text: "Output: ok" },
  ];
  const shortPkt = H.buildPacket({ fromProvider: "claude", reason: "usage_limit", turns: shortTurns, hop: 0 });
  ok("omitted count excludes skipped firstUser", !/older turns omitted/.test(shortPkt));
}

// ── WHERE ──────────────────────────────────────────────────────────────────
{
  const order = ["claude", "chatgpt", "gemini", "deepseek"];
  ok("next provider skips the failing one", H.pickNext({ order, from: "claude" }) === "chatgpt");
  ok("next provider skips the whole chain", H.pickNext({ order, from: "chatgpt", chain: ["claude"] }) === "gemini");
  ok("next provider skips cooling providers",
    H.pickNext({ order, from: "claude", cooldowns: { chatgpt: Date.now() + 60000 } }) === "gemini");
  ok("an expired cooldown is ignored",
    H.pickNext({ order, from: "claude", cooldowns: { chatgpt: Date.now() - 1 } }) === "chatgpt");
  ok("unknown providers in the order are skipped",
    H.pickNext({ order: ["nope", "gemini"], from: "claude", available: ["gemini", "claude"] }) === "gemini");
  ok("pickNext available set is case-insensitive",
    H.pickNext({ order: ["claude", "gemini"], from: "claude", available: ["Gemini", "Claude"] }) === "gemini");
  ok("no candidate left returns null", H.pickNext({ order: ["claude"], from: "claude" }) === null);

  const prefs = H.normalizePrefs({ enabled: false, maxHops: 99, order: [" Claude ", "", "GEMINI"] });
  ok("prefs keep the user's switch", prefs.enabled === false);
  ok("prefs clamp max hops", prefs.maxHops === 10);
  ok("prefs normalise the order", prefs.order.join(",") === "claude,gemini");
  ok("default prefs are on with 3 hops", H.normalizePrefs(null).enabled && H.normalizePrefs(null).maxHops === 3);
}

// ── Wiring ─────────────────────────────────────────────────────────────────
{
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
  const scripts = manifest.content_scripts.filter((c) => c.js.includes("core/main.js"));
  ok("every provider loads handoff.js before main.js",
    scripts.length > 0 && scripts.every((c) => c.js.indexOf("core/handoff.js") > -1 && c.js.indexOf("core/handoff.js") < c.js.indexOf("core/main.js")));
  ok("Firefox background loads handoff.js", manifest.background.scripts.includes("core/handoff.js"));
  const bg = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  ok("service worker imports handoff.js", bg.includes('importScripts("core/handoff.js")'));
  ok("background answers handoff requests and claims",
    bg.includes('case "zs-handoff-request"') && bg.includes('case "zs-handoff-claim"'));
  const main = fs.readFileSync(path.join(__dirname, "core", "main.js"), "utf8");
  ok("loop end offers a handoff only outside subagents and user stops",
    /if \(!A\.subagent && !A\.userStopped && typeof ZSHandoff !== "undefined"\)/.test(main));
  ok("a new tab claims a pending handoff at boot", main.includes('bg({ type: "zs-handoff-claim" })'));

  // Relay-home + screenshot carry-over
  const now = Date.now();
  ok("homeReady is true once cooldown expired on another provider",
    H.homeReady({ provider: "claude", until: now - 1 }, "chatgpt", now) === true);
  ok("homeReady is false while still cooling down",
    H.homeReady({ provider: "claude", until: now + 60000 }, "chatgpt", now) === false);
  ok("homeReady is false when already on home provider (case-insensitive)",
    H.homeReady({ provider: "Claude", until: now - 1 }, "claude", now) === false);
  ok("homeReady is false without a valid until timestamp",
    H.homeReady({ provider: "claude", until: 0 }, "chatgpt", now) === false);
  ok("cooldown_over has a human reason", H.describeReason("cooldown_over") === "is handing the task back");
  const backPkt = H.buildPacket({
    fromProvider: "chatgpt",
    fromName: "ChatGPT",
    reason: "cooldown_over",
    back: true,
    target: "vscode",
    turns: [{ role: "note", text: "--- ChatGPT worked from here ---" }, { role: "tool", text: "Output of 'run': ok" }],
    hop: 1,
  });
  ok("return packet announces cooldown ended", backPkt.includes("Your cooldown ended, so this task is back with you."));
  ok("background matches usage_limit and rate_limit as rate limits",
    bg.includes("rate[\\s_-]?limit|usage[\\s_-]?limit"));
  ok("background carries home, relayLog, and images on handoff entries",
    bg.includes("home: nextHome,") && bg.includes("relayLog:") && bg.includes("images: Array.isArray(msg.images)"));
  ok("main.js marks back only on cooldown_over", main.includes('const back = reason === "cooldown_over";'));
  ok("main.js passes initialImages and checks homeReady before sending tool feedback",
    main.includes("initialImages: images") && main.includes("handoff.homeReady()"));
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
