// Guards the popup's approval-mode control (report 2026-12-02:
//   "untuk approval mode aku sudah klik turbo lalu ketika dia menyuruh
//    konfirmasi, aku klik oke, dan hasilnya masih berada di mode ask").
//
// Chrome keeps running an extension's service worker from the build it was
// last reloaded with, while popup.html and popup.js are read fresh from disk.
// A profile last reloaded on 2026-11-22, before approval modes existed
// (2026-11-28), showed the Turbo option. Its background answered
// set_approval_mode with "unknown message", and the popup snapped back to Ask
// without a word (measured: the bridge log held no "approval mode" line at all).
//
// The redesign of 2026-12-23 (tabs, themes, side panel, handoff checklist) adds
// more pure helpers: the status wording, the handoff list, the status report,
// the theme cycle, tab keys, keyed list rendering and sendBg. They are pinned
// here the same way.
//
// popup.js is a browser page script, so the pure helpers are lifted out of
// the source and run in a sandbox; the wiring is checked at source level.
// Run: node test-popup.js
const fs = require("fs");
const vm = require("vm");

const src = fs.readFileSync(__dirname + "/popup.js", "utf8");
const html = fs.readFileSync(__dirname + "/popup.html", "utf8");

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name); }
}

// Returns the full text of a top-level `function name(...) { ... }`.
function liftFunction(name) {
  const start = src.indexOf("function " + name + "(");
  if (start < 0) return "";
  const open = src.indexOf(") {", start) + 2;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  return "";
}

function liftConst(name) {
  const m = src.match(new RegExp("const " + name + " = [^;]+;"));
  return m ? m[0] : "";
}

const lifted = [
  liftConst("STALE_BG_HINT"),
  liftConst("APPROVAL_MODES"),
  liftFunction("approvalModeView"),
  liftFunction("approvalModeError"),
].join("\n");
const box = {};
let loaded = true;
try {
  vm.runInNewContext(lifted + "\nthis.out = { STALE_BG_HINT, approvalModeView, approvalModeError };", box);
} catch (e) {
  loaded = false;
  console.log("      could not load the helpers: " + e.message);
}
ok("popup.js defines the approval-mode helpers", loaded && box.out);

if (loaded && box.out) {
  const { STALE_BG_HINT, approvalModeView, approvalModeError } = box.out;
  const live = { connected: true, canApprove: true };

  // ── 1. A background without approval modes is named, not hidden ──────────
  const stale = approvalModeView({ connected: true, canApprove: true });
  ok("a background that does not report approvalMode locks the control",
    stale.disabled === true && stale.mode === "ask");
  ok("and tells the user to reload the extension",
    stale.hint === STALE_BG_HINT && /chrome:\/\/extensions/.test(STALE_BG_HINT) && /Reload/.test(STALE_BG_HINT));
  ok("that hint is shown as a warning", stale.alert === true);

  // ── 2. A current background keeps today's behaviour ──────────────────────
  const turbo = approvalModeView({ ...live, approvalMode: "turbo" });
  ok("turbo is shown, enabled and flagged",
    turbo.mode === "turbo" && turbo.disabled === false && turbo.alert === true && /^TURBO ON/.test(turbo.hint));
  const ask = approvalModeView({ ...live, approvalMode: "ask" });
  ok("ask is shown plainly", ask.mode === "ask" && ask.alert === false && /^Ask:/.test(ask.hint));
  const edits = approvalModeView({ ...live, approvalMode: "auto_edit" });
  ok("auto_edit keeps its hint", edits.mode === "auto_edit" && /^Auto-accept edits/.test(edits.hint));
  const caller = approvalModeView({ connected: true, canApprove: false, approvalMode: "ask" });
  ok("a caller-only connection cannot change the mode",
    caller.disabled === true && /Approver access required/.test(caller.hint));
  const offline = approvalModeView({ connected: false, canApprove: true, approvalMode: "ask" });
  ok("the control is locked while the bridge is offline", offline.disabled === true);

  // ── 3. A refused change says why ─────────────────────────────────────────
  const err = "Mode not changed: bridge did not respond in time";
  const failed = approvalModeView({ ...live, approvalMode: "ask" }, err);
  ok("a refused change shows its reason as a warning",
    failed.hint === err && failed.alert === true && failed.mode === "ask");
  ok("'unknown message' from an old background maps to the reload hint",
    approvalModeError({ ok: false, error: "unknown message" }) === STALE_BG_HINT);
  ok("no reply at all maps to the reload hint", approvalModeError(undefined) === STALE_BG_HINT);
  ok("a bridge refusal keeps the bridge's own reason",
    /^Mode not changed: Client is not authorized/.test(
      approvalModeError({ ok: false, error: "Client is not authorized to change the approval mode (approver token required)." })));
}

// ── 4. The popup is wired to the helpers ───────────────────────────────────
const renderBody = (src.match(/function render\(s\) \{[\s\S]*?\n\}\r?\n/) || [""])[0];
ok("render() draws the control from approvalModeView",
  /approvalModeView\(s, approvalModeErr\)/.test(renderBody));
// Every way to change the mode (the radio group and the inline Turbo
// confirmation) goes through one sender, so the three guarantees below hold for
// all of them.
const sendBody = liftFunction("requestApprovalMode");
ok("a failed change records its reason instead of reverting silently",
  /approvalModeErr = approvalModeError\(/.test(sendBody));
ok("a missing reply (chrome.runtime.lastError) counts as a failure",
  /chrome\.runtime\.lastError/.test(sendBody));
ok("a new attempt clears the old reason", /approvalModeErr = "";/.test(sendBody));
ok("the radio group and the Turbo confirmation both use that sender",
  (src.match(/requestApprovalMode\(/g) || []).length >= 3);
// The 2 s refresh used to be harmless because window.confirm() blocked the
// page. The inline confirmation does not block, so render() must leave the
// pending choice alone while it is open, or Turbo would snap back to Ask.
ok("render() leaves the choice alone while the Turbo confirmation is open",
  /!turboAsk/.test(renderBody));
ok("the popup never calls window.confirm()", !/window\.confirm\s*\(/.test(src));

// ── 5. Pure helpers of the redesign ────────────────────────────────────────
const helperNames = [
  "aiName", "formatAge", "formatDuration", "statusView", "handoffRows", "moveRow",
  "toggleRow", "handoffOrderOf", "statusReport", "nextTheme", "resolveTheme",
  "tabIndexFromKey", "syncList",
];
const helperSrc = [liftConst("THEMES"), liftConst("KNOWN_AIS"), liftConst("AI_NAMES"),
  ...helperNames.map(liftFunction)].join("\n");
const hbox = {};
let hloaded = true;
try {
  vm.runInNewContext(helperSrc + `\nthis.out = { THEMES, KNOWN_AIS, AI_NAMES, ${helperNames.join(", ")} };`, hbox);
} catch (e) {
  hloaded = false;
  console.log("      could not load the redesign helpers: " + e.message);
}
ok("popup.js defines the redesign helpers", hloaded && hbox.out);

if (hloaded && hbox.out) {
  const H = hbox.out;
  const servers = [{ id: "roblox", alive: true, tools: 24 }, { id: "blender", alive: true, tools: 7 }];
  const on = {
    connected: true, canApprove: true, mcpAlive: true, studio: true, studioApp: true,
    studioProc: true, tools: 24, servers, approvalMode: "ask", activeSubagents: 0,
  };
  const views = [];
  const view = (s) => { const v = H.statusView(s); views.push(v); return v; };

  // statusView: one place that words the bridge state, like the in-page bar.
  const off = view({ connected: false });
  ok("offline: red, named, and says what to run",
    off.tone === "bad" && off.title === "Bridge offline" && /start\.bat/.test(off.detail));
  ok("pairing needed is named", view({ connected: false, authNeeded: true }).title === "Pairing required");
  ok("a halted reconnect also asks for pairing", view({ connected: false, authHalted: true }).title === "Pairing required");
  ok("an extension id mismatch asks for a reload",
    view({ connected: false, authErrorCode: "forbidden_origin" }).title === "Reload the extension");
  const good = view(on);
  ok("connected approver: green, with the role and the tool count of every server",
    good.tone === "ok" && good.title === "Connected" && /Approver/.test(good.detail) && /31 tools/.test(good.detail));
  ok("a caller-only connection is named", /Caller-only/.test(view({ ...on, canApprove: false }).detail));
  ok("running subagents are counted", /2 subagents/.test(view({ ...on, activeSubagents: 2 }).detail));
  const stopped = view({ ...on, emergencyStopped: true });
  ok("an emergency stop is red and named", stopped.tone === "bad" && stopped.title === "Emergency stop is on");
  const plugin = view({ ...on, studio: false, studioApp: false, studioProc: true });
  ok("Studio open but its plugin silent: amber, with the fix that works",
    plugin.tone === "warn" && plugin.title === "Studio not connected" && /Assistant Settings > MCP Servers/.test(plugin.detail));
  ok("Studio closed says to open it",
    /Open Roblox Studio/.test(view({ ...on, studio: false, studioApp: false, studioProc: false }).detail));
  ok("Studio with no place says to open a place",
    view({ ...on, studio: false, studioApp: true }).title === "No place open in Studio");
  const addon = view({ ...on, servers: [{ id: "roblox", alive: false, tools: 0 }, servers[1]] });
  ok("Roblox down but another server alive: amber and usable",
    addon.tone === "warn" && addon.title === "Connected without Roblox Studio" && /other MCP servers/i.test(addon.detail));
  ok("Roblox down and nothing else: amber, open Studio",
    view({ ...on, mcpAlive: false, tools: 0, servers: [{ id: "roblox", alive: false, tools: 0 }] }).title === "Open Roblox Studio");
  ok("an old bridge without per-server health still reads connected",
    view({ connected: true, canApprove: true, mcpAlive: true, tools: 12 }).title === "Connected");
  ok("no status text uses an em dash", views.every((v) => !/\u2014/.test(v.title + v.detail)));

  // Handoff checklist: the storage schema stays { enabled, maxHops, order }.
  const rows = H.handoffRows(["chatgpt", "claude"], H.KNOWN_AIS);
  ok("saved order comes first, ticked",
    rows[0].id === "chatgpt" && rows[0].on && rows[1].id === "claude" && rows[1].on);
  ok("every other known AI follows, unticked",
    rows.length === H.KNOWN_AIS.length && rows.slice(2).every((r) => !r.on));
  const custom = H.handoffRows(["mycustom", "claude"], H.KNOWN_AIS);
  ok("an id the popup does not know is kept", custom[0].id === "mycustom" && custom[0].on);
  ok("duplicates, case and blanks are cleaned",
    H.handoffRows(["Claude", "claude", " "], H.KNOWN_AIS).filter((r) => r.id === "claude").length === 1);
  ok("an unknown id is shown by its id", H.aiName("mycustom") === "mycustom" && H.aiName("chatgpt") === "ChatGPT");
  const moved = H.moveRow(rows, 1, -1);
  ok("moveRow swaps neighbours", moved[0].id === "claude" && moved[1].id === "chatgpt");
  ok("moveRow ignores a move past the ends", H.moveRow(rows, 0, -1)[0].id === "chatgpt");
  const unticked = H.toggleRow(rows, 0, false);
  ok("unticking moves the row to the top of the unticked group",
    unticked[0].id === "claude" && unticked[1].id === "chatgpt" && !unticked[1].on);
  const ticked = H.toggleRow(rows, 2, true);
  ok("ticking moves the row to the end of the ticked group",
    ticked[2].id === rows[2].id && ticked[2].on && !ticked[3].on);
  const single = H.handoffRows(["claude"], H.KNOWN_AIS);
  ok("the last ticked AI cannot be unticked (an empty order would silently become the default)",
    H.toggleRow(single, 0, false)[0].on === true);
  ok("handoffOrderOf keeps only ticked ids, in order",
    JSON.stringify(H.handoffOrderOf(ticked)) === JSON.stringify(["chatgpt", "claude", rows[2].id]));

  // Status report: plain text a user can paste into a bug report.
  const secretStatus = {
    ...on, bridgeVersion: "3.12.0", gatewayUrl: "http://127.0.0.1:17614/v1",
    aiProviders: [{ id: "aimode", enabled: true, defaultModel: "4 Carbon" }],
    pendingApprovals: [{ approval_id: "a1", server: "ide", tool: "write_file", arguments_preview: "SECRET-ARG", args_hash: "HASH-1" }],
    bridgeToken: "tok-123", approverToken: "tok-456",
  };
  const report = H.statusReport(secretStatus, { total_requests: 5, total_errors: 1 }, "3.12.0");
  ok("the report names versions, state, mode, servers and providers",
    /Sub-In Connect 3\.12\.0/.test(report) && /bridge v3\.12\.0/.test(report) && /Connected/.test(report) &&
    /ask/.test(report) && /roblox/.test(report) && /aimode/.test(report));
  ok("the report never carries tool arguments, hashes or tokens",
    !/SECRET-ARG|HASH-1|tok-123|tok-456/.test(report));
  ok("an offline report says so", /offline/i.test(H.statusReport({ connected: false }, null, "3.12.0")));

  // Theme and tabs.
  ok("the theme button cycles auto, light, dark",
    H.nextTheme("auto") === "light" && H.nextTheme("light") === "dark" && H.nextTheme("dark") === "auto" &&
    H.nextTheme("bogus") === "auto");
  ok("auto follows the system; a choice wins",
    H.resolveTheme("auto", true) === "dark" && H.resolveTheme("auto", false) === "light" &&
    H.resolveTheme("light", true) === "light" && H.resolveTheme("dark", false) === "dark");
  ok("arrow keys wrap across the tabs",
    H.tabIndexFromKey("ArrowRight", 2, 3) === 0 && H.tabIndexFromKey("ArrowLeft", 0, 3) === 2);
  ok("Home and End jump to the ends, other keys do nothing",
    H.tabIndexFromKey("Home", 2, 3) === 0 && H.tabIndexFromKey("End", 0, 3) === 2 && H.tabIndexFromKey("a", 1, 3) === -1);

  // syncList keeps rows by key, so a refresh never rebuilds what the user points at.
  function fakeList() {
    const list = { children: [] };
    list.insertBefore = (node, ref) => {
      const at = list.children.indexOf(node);
      if (at >= 0) list.children.splice(at, 1);
      const idx = ref ? list.children.indexOf(ref) : -1;
      if (idx < 0) list.children.push(node); else list.children.splice(idx, 0, node);
      node.parent = list;
    };
    return list;
  }
  function fakeNode(label) {
    const node = { dataset: {}, label };
    node.remove = () => {
      const i = node.parent.children.indexOf(node);
      if (i >= 0) node.parent.children.splice(i, 1);
    };
    return node;
  }
  const list = fakeList();
  let built = 0;
  const build = (item) => { built++; return fakeNode(item.id); };
  const update = (node, item) => { node.text = item.text; };
  H.syncList(list, [{ id: "a", text: "1" }, { id: "b", text: "2" }], (x) => x.id, build, update);
  const firstA = list.children[0];
  H.syncList(list, [{ id: "b", text: "3" }, { id: "a", text: "4" }], (x) => x.id, build, update);
  ok("syncList builds each key once and reorders in place",
    built === 2 && list.children[1] === firstA && list.children[0].text === "3" && firstA.text === "4");
  H.syncList(list, [{ id: "a", text: "5" }], (x) => x.id, build, update);
  ok("syncList removes rows whose key is gone", list.children.length === 1 && list.children[0] === firstA);
}

// ── 6. sendBg always answers, so a failed action never leaves a button dead ─
{
  const sendSrc = liftFunction("sendBg");
  const run = (chrome) => {
    const sbox = { chrome, got: "unset" };
    vm.runInNewContext(sendSrc + "\nsendBg({ type: 'x' }, (r) => { got = r; });", sbox);
    return sbox.got;
  };
  const failing = { runtime: { lastError: { message: "no receiver" }, sendMessage: (p, cb) => cb(undefined) } };
  ok("sendBg calls back with undefined on chrome.runtime.lastError", sendSrc && run(failing) === undefined);
  const throwing = { runtime: { sendMessage: () => { throw new Error("context invalidated"); } } };
  ok("sendBg calls back with undefined when sendMessage throws", sendSrc && run(throwing) === undefined);
  const fine = { runtime: { sendMessage: (p, cb) => cb({ ok: true }) } };
  ok("sendBg passes a real reply through", sendSrc && JSON.stringify(run(fine)) === '{"ok":true}');
}

// ── 6b. Auto-JB helpers ────────────────────────────────────────────────────
{
  const jbSrc = [
    liftConst("AUTO_JB_MAX_CHARS"),
    liftConst("AUTO_JB_PRESET_NAME_MAX"),
    liftConst("AUTO_JB_PROVIDER_MAX"),
    liftFunction("normalizeAutoJbProviders"),
    liftFunction("normalizeAutoJbPresets"),
    liftFunction("upsertAutoJbPreset"),
    liftFunction("removeAutoJbPreset"),
    liftFunction("resolveAutoJbContent"),
    liftFunction("autoJbFromStored"),
    liftFunction("autoJbSummary"),
  ].join("\n");
  const jbBox = {};
  let jbLoaded = true;
  try {
    vm.runInNewContext(jbSrc + "\nthis.out = { AUTO_JB_MAX_CHARS, AUTO_JB_PRESET_NAME_MAX, AUTO_JB_PROVIDER_MAX, normalizeAutoJbProviders, normalizeAutoJbPresets, upsertAutoJbPreset, removeAutoJbPreset, resolveAutoJbContent, autoJbFromStored, autoJbSummary };", jbBox);
  } catch (e) {
    jbLoaded = false;
    console.log("      could not load the Auto-JB helpers: " + e.message);
  }
  ok("popup.js defines the Auto-JB helpers", jbLoaded && jbBox.out);
  if (jbLoaded && jbBox.out) {
    const {
      AUTO_JB_MAX_CHARS, AUTO_JB_PRESET_NAME_MAX, normalizeAutoJbProviders, normalizeAutoJbPresets,
      upsertAutoJbPreset, removeAutoJbPreset, resolveAutoJbContent, autoJbFromStored, autoJbSummary,
    } = jbBox.out;
    const empty = autoJbFromStored(null);
    ok("Auto-JB defaults to enabled, empty content and no presets",
      empty.enabled === true && empty.content === "" && empty.presets.length === 0 && empty.activePreset === "");
    const summaryEmpty = autoJbSummary(null);
    ok("empty Auto-JB says nothing will be injected",
      summaryEmpty.active === false && /nothing to inject/.test(summaryEmpty.text));
    const active = autoJbSummary({ enabled: true, content: "RULE" });
    ok("enabled Auto-JB reports it will inject at session start",
      active.active === true && active.large === false && /will inject/.test(active.text));
    const off = autoJbSummary({ enabled: false, content: "RULE" });
    ok("disabled Auto-JB reports injection is off", off.active === false && /injection is off/.test(off.text));
    const large = autoJbSummary({ enabled: true, content: "x".repeat(120001) });
    ok("oversized Auto-JB warns about truncation", large.active === true && large.large === true && /truncate/.test(large.text));
    const clipped = autoJbFromStored({ enabled: true, content: "y".repeat(AUTO_JB_MAX_CHARS + 10) });
    ok("Auto-JB content is clamped to AUTO_JB_MAX_CHARS", clipped.content.length === AUTO_JB_MAX_CHARS);

    const one = upsertAutoJbPreset([], "Claude JB", "PERSONA ONE");
    const two = upsertAutoJbPreset(one, "Gemini JB", "PERSONA TWO");
    const updated = upsertAutoJbPreset(two, "Claude JB", "PERSONA ONE UPDATED");
    ok("presets can be saved with names and updated in place",
      two.length === 2 && updated.length === 2 &&
      updated[0].name === "Claude JB" && updated[0].content === "PERSONA ONE UPDATED" &&
      updated[1].name === "Gemini JB");
    ok("presets ignore blank names and blank content",
      upsertAutoJbPreset(updated, "   ", "BODY").length === 2 &&
      upsertAutoJbPreset(updated, "Blank", "   \n ").length === 2);
    const longName = upsertAutoJbPreset([], "p".repeat(AUTO_JB_PRESET_NAME_MAX + 20), "BODY");
    ok("preset names are bounded", longName.length === 1 && longName[0].name.length === AUTO_JB_PRESET_NAME_MAX);
    const without = removeAutoJbPreset(updated, "Claude JB");
    ok("a preset can be deleted by name", without.length === 1 && without[0].name === "Gemini JB");
    const dedup = normalizeAutoJbPresets([
      { name: "A", content: "old" }, { name: "A", content: "new" }, { name: "", content: "skip" },
    ]);
    ok("duplicate and incomplete presets are normalised", dedup.length === 1 && dedup[0].content === "new");
    const stored = autoJbFromStored({ enabled: true, content: "BODY", presets: updated, activePreset: "Claude JB" });
    ok("stored presets survive the popup round-trip",
      stored.presets.length === 2 && stored.activePreset === "Claude JB" && stored.content === "BODY");
    const missing = autoJbFromStored({ presets: updated, activePreset: "Does Not Exist" });
    ok("a stale active preset falls back to custom", missing.activePreset === "");

    ok("preset target providers are normalised to unique lowercase ids",
      JSON.stringify(normalizeAutoJbProviders(["Claude", " claude ", "ChatGPT", "", 42])) === '["claude","chatgpt"]');
    const scoped = upsertAutoJbPreset([], "Claude JB", "CLAUDE PERSONA", ["claude"]);
    const scoped2 = upsertAutoJbPreset(scoped, "ChatGPT JB", "CHATGPT PERSONA", ["chatgpt"]);
    ok("a preset stores its target AI list",
      scoped2.length === 2 && JSON.stringify(scoped2[0].providers) === '["claude"]' &&
      JSON.stringify(scoped2[1].providers) === '["chatgpt"]');
    const updatedScoped = upsertAutoJbPreset(scoped2, "Claude JB", "CLAUDE PERSONA 2", ["claude", "gemini"]);
    ok("updating a preset replaces its target AI list",
      JSON.stringify(updatedScoped[0].providers) === '["claude","gemini"]' &&
      updatedScoped[0].content === "CLAUDE PERSONA 2");
    const keptScoped = upsertAutoJbPreset(scoped2, "Claude JB", "CLAUDE PERSONA 3");
    ok("updating a preset without a provider argument keeps its targets",
      JSON.stringify(keptScoped[0].providers) === '["claude"]');
    const storedScoped = autoJbFromStored({
      enabled: true, content: "CLAUDE PERSONA", presets: scoped2, activePreset: "Claude JB",
    });
    ok("target lists survive the popup round-trip",
      storedScoped.presets[0].providers.length === 1 && storedScoped.presets[0].providers[0] === "claude");
    ok("the resolver picks the preset targeting the current AI",
      resolveAutoJbContent(storedScoped, "chatgpt") === "CHATGPT PERSONA" &&
      resolveAutoJbContent(storedScoped, "claude") === "CLAUDE PERSONA");
    ok("the resolver sends nothing on a site no scoped preset targets",
      resolveAutoJbContent(storedScoped, "gemini") === "");
    const wildcardState = autoJbFromStored({
      enabled: true, content: "ALL SITES", presets: [{ name: "All", content: "ALL SITES", providers: [] }],
      activePreset: "All",
    });
    ok("a preset without targets applies on every AI site",
      resolveAutoJbContent(wildcardState, "gemini") === "ALL SITES" &&
      resolveAutoJbContent(wildcardState, "claude") === "ALL SITES");
    const customState = autoJbFromStored({ enabled: true, content: "CUSTOM ONLY", presets: scoped2, activePreset: "" });
    ok("custom instructions still apply on any AI site",
      resolveAutoJbContent(customState, "gemini") === "CUSTOM ONLY");
  }
  ok("the Auto-JB tab is registered in TABS and wired to chrome.storage.local",
    /const TABS = \["home", "workers", "autojb", "bridge"\]/.test(src) &&
    src.includes('chrome.storage.local.get(KEY') && src.includes('chrome.storage.local.set({ [KEY]: state }'));
  ok("the Auto-JB tab has preset save/load/delete wiring",
    html.includes('id="autoJbPreset"') && html.includes('id="autoJbPresetName"') &&
    html.includes('id="autoJbSavePreset"') && html.includes('id="autoJbDeletePreset"') &&
    html.includes('id="autoJbProviders"') &&
    src.includes("upsertAutoJbPreset") && src.includes("removeAutoJbPreset") &&
    src.includes("renderProviders"));
}

// ── 7. The page itself ─────────────────────────────────────────────────────
// Both document.getElementById("x") and the $("x") shorthand count.
const usedIds = [...new Set([...src.matchAll(/(?:getElementById|\$)\("([^"]+)"\)/g)].map((m) => m[1]))];
const missing = usedIds.filter((id) => !html.includes(`id="${id}"`));
ok("every id popup.js looks up exists in popup.html" + (missing.length ? ` (missing: ${missing.join(", ")})` : ""),
  usedIds.length > 0 && missing.length === 0);
ok("the page has a language, a title and the four landmarks",
  /<html lang="en"/.test(html) && /<title>[^<]+<\/title>/.test(html) &&
  /<header/.test(html) && /<nav/.test(html) && /<main/.test(html) && /<footer/.test(html));
ok("the page has exactly one h1", (html.match(/<h1[\s>]/g) || []).length === 1);
ok("tabs follow the ARIA tab pattern",
  /role="tablist"/.test(html) && (html.match(/role="tab"/g) || []).length === 4 &&
  (html.match(/role="tabpanel"/g) || []).length === 4 && /aria-selected/.test(html) && /aria-controls/.test(html));
const iconButtons = html.match(/<button[^>]*class="[^"]*icon-btn[^"]*"[^>]*>/g) || [];
ok("every icon-only button has an accessible name",
  iconButtons.length > 0 && iconButtons.every((b) => /aria-label="[^"]+"/.test(b)));
ok("decorative svg icons are hidden from screen readers",
  (html.match(/<svg/g) || []).length === (html.match(/<svg[^>]*aria-hidden="true"/g) || []).length);
ok("motion stops under prefers-reduced-motion", /prefers-reduced-motion: reduce/.test(html));
ok("no em dash in the page or its script", !/\u2014/.test(html) && !/\u2014/.test(src));
ok("no emoji in the page or its script",
  !/\p{Extended_Pictographic}/u.test(html.replace(/<!--[\s\S]*?-->/g, "")) && !/\p{Extended_Pictographic}/u.test(src));
ok("popup.html keeps copy-gateway-key-btn (test-background.js pins it)", html.includes('id="copy-gateway-key-btn"'));
// A file name such as auth-token must not break at its hyphen across two lines.
ok("inline code chips never wrap inside a name", /code\.inline\s*\{[^}]*white-space:\s*nowrap/.test(html));

// ── 8. Side panel (Chrome) and sidebar (Firefox) ───────────────────────────
// The same page runs as the toolbar popup or docked beside the tab. A header
// button docks it; docked, it fills its frame and polls less often, because it
// stays open for hours and every status call made while the bridge is offline
// starts a reconnect in the background.
const manifest = JSON.parse(fs.readFileSync(__dirname + "/manifest.json", "utf8"));
// Docked, the page can be narrower than the 360 px popup: Chrome's side panel
// goes down to 320 px and Firefox's sidebar lower still (the body stops at 280).
const segRule = (html.match(/fieldset\.seg \{[^}]*\}/) || [""])[0];
ok("the approval mode control wraps its labels instead of running out of its card",
  /grid-template-columns: minmax\(min-content, 1fr\) minmax\(min-content, max-content\) minmax\(min-content, 1fr\)/.test(segRule) &&
  !/\.seg-opt span \{[^}]*white-space: nowrap/.test(html));
const narrowAt = html.indexOf("@media (max-width: 339px)");
ok("two-column rows stack when the docked page is narrower than the popup",
  narrowAt > 0 && /\.grid-2 \{ grid-template-columns: 1fr; \}/.test(html.slice(narrowAt, narrowAt + 300)));
ok("the manifest asks for the sidePanel permission",
  Array.isArray(manifest.permissions) && manifest.permissions.includes("sidePanel"));
ok("the manifest keeps nativeMessaging (test_security.py pins it)",
  manifest.permissions.includes("nativeMessaging"));
ok("Chrome's side panel shows popup.html",
  !!manifest.side_panel && manifest.side_panel.default_path === "popup.html");
ok("Firefox's sidebar shows popup.html and stays closed on install",
  !!manifest.sidebar_action && manifest.sidebar_action.default_panel === "popup.html" &&
  manifest.sidebar_action.open_at_install === false);
const spTag = (html.match(/<button[^>]*id="sidePanelBtn"[^>]*>/) || [""])[0];
ok("the header has a named side panel button, hidden until it can work",
  spTag.includes('aria-label="Open in side panel"') && /\shidden(?=[\s>=])/.test(spTag));
ok("a docked page fills its frame (html.is-panel)", /html\.is-panel body\s*\{[^}]*height:\s*100vh/.test(html));

const panelNames = ["isPanelView", "pollDelay", "sidePanelOpener"];
const pbox = {};
let ploaded = false;
try {
  vm.runInNewContext(panelNames.map(liftFunction).join("\n") +
    `\nthis.out = { ${panelNames.join(", ")} };`, pbox);
  ploaded = true;
} catch (e) {
  console.error(e.message);
}
ok("popup.js defines the side panel helpers", ploaded && pbox.out);
if (ploaded && pbox.out) {
  const { isPanelView, pollDelay, sidePanelOpener } = pbox.out;
  const win = {};
  const ext = (views) => ({ getViews: (q) => (q && q.type === "popup" ? views : []) });
  ok("the toolbar popup is not a panel", isPanelView(ext([win]), win) === false);
  ok("a page outside the popup views is a panel", isPanelView(ext([]), win) === true);
  ok("without getViews the page counts as the popup",
    isPanelView(undefined, win) === false &&
    isPanelView({ getViews() { throw new Error("no"); } }, win) === false);

  ok("the popup polls every 2 s", pollDelay(false, false) === 2000);
  ok("the panel polls every 10 s", pollDelay(true, false) === 10000);
  ok("a hidden page does not poll", pollDelay(true, true) === 0 && pollDelay(false, true) === 0);

  const calls = [];
  const chromeSP = { sidePanel: { open: (o) => { calls.push(["chrome", o]); return Promise.resolve(); } } };
  const ffSB = { sidebarAction: { open: () => { calls.push(["firefox"]); return Promise.resolve(); } } };
  const openChrome = sidePanelOpener({ chrome: chromeSP, windowId: 7 });
  if (openChrome) openChrome();
  ok("Chrome opens the global side panel of this window",
    typeof openChrome === "function" && calls.length === 1 && calls[0][0] === "chrome" &&
    JSON.stringify(calls[0][1]) === '{"windowId":7}');
  ok("Chrome without a window id yet offers no opener", sidePanelOpener({ chrome: chromeSP }) === null);
  const openFf = sidePanelOpener({ chrome: {}, browser: ffSB });
  if (openFf) openFf();
  ok("Firefox opens the sidebar", typeof openFf === "function" && calls.length === 2 && calls[1][0] === "firefox");
  ok("no side panel API, no opener", sidePanelOpener({ chrome: {}, browser: {} }) === null &&
    sidePanelOpener(undefined) === null);
}
// sidePanel.open() and sidebarAction.open() only work inside the click's user
// gesture: nothing may be awaited before the call.
const spHandler = (src.match(/\$\("sidePanelBtn"\)\.addEventListener\("click",[\s\S]*?\n\}\);/) || [""])[0];
ok("the side panel button opens the panel inside the click, then closes the popup",
  spHandler !== "" && !/\bawait\b/.test(spHandler) && /open\(\)/.test(spHandler) &&
  spHandler.indexOf("open()") < spHandler.indexOf(".then(") && /window\.close\(\)/.test(spHandler));
ok("the poll is rescheduled from pollDelay and resumes when the page shows again",
  /pollDelay\(IS_PANEL, document\.hidden\)/.test(src) && /visibilitychange/.test(src) &&
  !/setInterval\(refresh/.test(src));

// ── 9. The pairing card names the real failure ─────────────────────────────
// Measured 2026-12-23 in a fresh profile: with no token stored, the background
// never opens a socket and reports authErrorCode "missing_token" with
// authHalted, and the old wording claimed "paused after a 401" for it.
const abox = {};
let aloaded = false;
try {
  vm.runInNewContext(liftFunction("authMessage") + "\nthis.out = { authMessage };", abox);
  aloaded = true;
} catch (e) {
  console.error(e.message);
}
ok("popup.js defines authMessage", aloaded && abox.out);
if (aloaded && abox.out) {
  const { authMessage } = abox.out;
  ok("no message once connected or with no error code",
    authMessage({ connected: true, authErrorCode: "invalid_token", authHalted: true }) === "" &&
    authMessage({ connected: false }) === "" && authMessage(null) === "");
  ok("a missing token adds nothing to the card's own pairing steps",
    authMessage({ connected: false, authErrorCode: "missing_token", authHalted: true }) === "");
  ok("a refused token says the bridge answered 401",
    /401/.test(authMessage({ connected: false, authErrorCode: "invalid_token", authHalted: true })));
  ok("an origin rejection says the extension ID does not match",
    /Extension ID mismatch/.test(authMessage({ connected: false, authErrorCode: "forbidden_origin", authHalted: true })));
  ok("the deprecated query token asks for a reload",
    /Reload the extension/.test(authMessage({ connected: false, authErrorCode: "query_token_deprecated" })));
  ok("a first 401 that is still being retried shows nothing yet",
    authMessage({ connected: false, authErrorCode: "invalid_token", authHalted: false }) === "");
}
ok("renderAuth takes its wording from authMessage",
  /setText\(authMsg, authMessage\(s\)\)/.test(liftFunction("renderAuth")));

// ── 10. A page docked for hours does not act on stale state ────────────────
// The popup lived seconds; the side panel lives for hours, next to popups
// that change the same settings.
const kbox = {};
let kloaded = false;
try {
  vm.runInNewContext(liftFunction("authStateKey") + "\nthis.out = { authStateKey };", kbox);
  kloaded = true;
} catch (e) {
  console.error(e.message);
}
ok("popup.js defines authStateKey", kloaded && kbox.out);
if (kloaded && kbox.out) {
  const { authStateKey } = kbox.out;
  const a = authStateKey({ connected: true, hasBridgeToken: true, authNeeded: false, authHalted: false });
  ok("the auth key changes when the connection or pairing state changes",
    a !== authStateKey({ connected: false, hasBridgeToken: true, authNeeded: true, authHalted: true }) &&
    a !== authStateKey({ connected: true, hasBridgeToken: false }) &&
    a === authStateKey({ connected: true, hasBridgeToken: true, authNeeded: false, authHalted: false, tools: 9 }));
}
// A click on Pair hands the card to the user only until the auth state moves:
// then the automatic rule shows it when pairing is needed and hides it after.
const authBody = liftFunction("renderAuth");
ok("renderAuth drops the manual flag when the auth state changes",
  /authStateKey\(s\)/.test(authBody) && /delete authCard\.dataset\.manual/.test(authBody));

// The background merges presets per provider, so the page sends only the one
// it edits; sending its whole cached map put back presets another page had
// changed since this one loaded.
{
  const saveSrc = liftFunction("savePickerPrefs");
  const sent = [];
  const sbox = {
    pickerProviderEl: { value: "gemini" },
    tempPoolToggle: { checked: true },
    pickerModelEl: { value: " 4 Argon " },
    pickerThinkingEl: { value: "high" },
    cachedBrowserPrefs: { temporaryPool: true, defaultProvider: "gemini",
      providerPresets: { aimode: { model: "stale", thinking: "" }, gemini: { model: "old", thinking: "" } } },
    sendBg: (p) => sent.push(p),
    showSaved: () => {},
  };
  let ran = false;
  try {
    vm.runInNewContext(saveSrc + "\nsavePickerPrefs('Preset saved');", sbox);
    ran = true;
  } catch (e) {
    console.error(e.message);
  }
  const p = ran && sent[0] && sent[0].prefs;
  ok("a saved preset carries only the provider being edited",
    !!p && sent[0].type === "set_browser_prefs" && JSON.stringify(Object.keys(p.providerPresets)) === '["gemini"]' &&
    p.providerPresets.gemini.model === "4 Argon" && p.providerPresets.gemini.thinking === "high");
}
ok("the page follows storage changes to the handoff order and the browser prefs",
  /chrome\.storage\.onChanged\.addListener/.test(src) && /zsHandoffPrefs/.test(src) && /zs_browser_prefs/.test(src));

// ── 12. Browser profiles: a label per Chrome profile, no extra sign-in ──────
{
  const P = {};
  let ploaded = false;
  try {
    vm.runInNewContext(liftFunction("profileRowView") + "\nthis.out = { profileRowView };", P);
    ploaded = true;
  } catch (e) {
    console.error(e.message);
  }
  ok("popup.js defines profileRowView", ploaded && P.out);
  if (ploaded && P.out) {
    const view = P.out.profileRowView;
    const own = view({ profile_id: "prof-a", label: "Claude A", client_version: "3.12.0",
      focused: true, can_approve: true }, "prof-a");
    ok("a named profile shows its label, id, version and that it is this profile",
      own.title === "Claude A" && /prof-a/.test(own.meta) && /v3\.12\.0/.test(own.meta) &&
      /focused/.test(own.meta) && /approver/.test(own.meta) && /this profile/.test(own.meta));
    const unnamed = view({ profile_id: "prof-b" }, "prof-a");
    ok("an unnamed profile falls back to its profile_id and is not marked as this one",
      unnamed.title === "prof-b" && /prof-b/.test(unnamed.meta) && !/this profile/.test(unnamed.meta));
  }
  const htmlCard = /id="profileCard"[\s\S]*?id="profileLabel"[\s\S]*?id="profiles"/.test(html);
  ok("Workers has a profile card with a name field and the connected profile list", htmlCard);
  ok("popup.js renders the profile list and saves the name through the background",
    /renderProfiles\(s\)/.test(src) && /type: "set_profile_label"/.test(src) &&
    /Each Chrome profile keeps its own ID\. No sign-in needed\./.test(html));
  const bg = fs.readFileSync(__dirname + "/background.js", "utf8");
  ok("background.js sends profile_id and profile_label in client_hello and handles profiles frames",
    /profile_id: profileId \|\| "default"/.test(bg) && /profile_label: profileLabel/.test(bg) &&
    /msg\.type === "profiles"/.test(bg) && /case "set_profile_label"/.test(bg) &&
    /profileId,\s*\n\s*profileLabel,?\s*\n\s*profiles: profilesCache,/.test(bg));
  ok("profile names persist per Chrome profile in chrome.storage.local",
    /PROFILE_LABEL_STORAGE_KEY = "zs_profile_label"/.test(bg) && /zs_profile_label/.test(bg));
}

// ── What shows in the chat page: the same switches as in the page's Settings ──
{
  const main = fs.readFileSync(__dirname + "/core/main.js", "utf8");
  const S = {};
  vm.runInNewContext(`${liftConst("PAGE_SWITCHES")}\n${liftFunction("pageSwitchOn")}\nthis.all = PAGE_SWITCHES; this.on = pageSwitchOn;`, S);
  const ids = Object.keys(S.all || {});
  ok("Home has one switch for each part of the page that can be hidden", ids.join() === "showBar,showQueue,showResults,compactCards" &&
    ids.every((id) => new RegExp(`<input class="switch" type="checkbox" role="switch" id="${id}"`).test(html)));
  ok("... they write what the page reads", ids.length > 0 && ids.every((id) => main.includes(`"${S.all[id].key}"`)));
  ok("... and on means shown, also before anything was saved", ids.length > 0 && S.on("showBar", undefined) && !S.on("showBar", true) && S.on("showQueue", false) &&
    S.on("showResults", undefined) && !S.on("compactCards", undefined) && S.on("compactCards", true));
}

// ── 11. Review of 2026-12-24: safety, focus and contrast ──────────────────
// Review jumps to the approvals; it must not put focus on Approve, where one
// more Enter would approve a call the user has not read.
{
  const at = src.indexOf('$("reviewBtn").addEventListener');
  const handler = at < 0 ? "" : src.slice(at, src.indexOf("\n});", at));
  ok("Review puts focus on the approvals heading, never on a decision button",
    /\$\("approvalsTitle"\)\.focus\(/.test(handler) && !/querySelector\("button/.test(handler) &&
    /id="approvalsTitle" tabindex="-1"/.test(html));
}

// A double-click must not turn into a decision, or into Resume command, when
// the approvals list moves under the pointer between its two clicks.
{
  const at = src.indexOf('$("panel-home").addEventListener("click"');
  const guard = at < 0 ? "" : src.slice(at, src.indexOf("\n}, true);", at) + 10);
  ok("pointer clicks on Home are dropped for a moment after the approvals list moved; keyboard clicks are not",
    /if \(e\.detail === 0 \|\| performance\.now\(\) - approvalsMovedAt >= LIST_SETTLE_MS\) return;/.test(guard) &&
    /e\.preventDefault\(\);\s*e\.stopPropagation\(\);/.test(guard) && guard.endsWith("}, true);"));
  ok("Emergency stop always gets through while it would stop, and other tabs are never held back",
    /if \(stop && stop\.contains\(e\.target\) && stop\.dataset\.active !== "1"\) return;/.test(guard) &&
    !/\$\("main"\)\.addEventListener\("click"/.test(src));
  const fn = src.slice(src.indexOf("function renderPendingApprovals"), src.indexOf("\n}\n", src.indexOf("function renderPendingApprovals")));
  ok("the list counts as moved when the card opens or closes or a row comes or goes, never on the first status",
    /if \(!firstStatus && \(shownBefore !== !card\.hidden \|\| keysAfter !== keysBefore\)\) approvalsMovedAt = performance\.now\(\);/.test(fn));
}

// A row that stays must not be detached: moving a node drops its focus.
{
  const H2 = {};
  vm.runInNewContext(liftFunction("syncList") + "\nthis.syncList = syncList;", H2);
  const list = { children: [] };
  let moves = 0;
  list.insertBefore = (node, ref) => {
    if (list.children.includes(node)) moves++;
    const at = list.children.indexOf(node);
    if (at >= 0) list.children.splice(at, 1);
    const idx = ref ? list.children.indexOf(ref) : -1;
    if (idx < 0) list.children.push(node); else list.children.splice(idx, 0, node);
    node.parent = list;
  };
  const mk = (item) => {
    const node = { dataset: {} };
    node.remove = () => { const i = node.parent.children.indexOf(node); if (i >= 0) node.parent.children.splice(i, 1); };
    return node;
  };
  H2.syncList(list, [{ id: "a" }, { id: "b" }, { id: "c" }], (x) => x.id, mk, () => {});
  moves = 0;
  H2.syncList(list, [{ id: "b" }, { id: "c" }], (x) => x.id, mk, () => {});
  ok("dropping the first row leaves the other rows where they are (no move, so focus stays)",
    moves === 0 && list.children.map((n) => n.dataset.key).join() === "b,c");
}

ok("Escape on the Turbo confirmation is cancelled, so it does not close the whole popup",
  /\$\("turboConfirm"\)\.addEventListener\("keydown", \(e\) => \{[\s\S]{0,200}?e\.preventDefault\(\)/.test(src));

// The Add list offers every AI the background can hand a task to.
{
  const bg = fs.readFileSync(__dirname + "/background.js", "utf8");
  const block = (bg.match(/const SUBAGENT_PROVIDER_URLS = \{([\s\S]*?)\};/) || ["", ""])[1];
  const bgIds = [...block.matchAll(/^\s*([a-z0-9_-]+):/gm)].map((m) => m[1]).sort();
  const T = {};
  vm.runInNewContext(`${liftConst("KNOWN_AIS")}\n${liftConst("HANDOFF_TARGETS")}\n` +
    `this.t = typeof HANDOFF_TARGETS === "undefined" ? null : HANDOFF_TARGETS;`, T);
  const offered = Array.isArray(T.t) ? T.t.slice().sort() : [];
  ok("the handoff list offers exactly the AIs background.js can hand off to (Ptero included)",
    bgIds.length > 10 && JSON.stringify(offered) === JSON.stringify(bgIds));
  ok("the handoff rows are built from that list everywhere",
    (src.match(/handoffRows\([^;]*?, HANDOFF_TARGETS\)/g) || []).length === 2 && !/handoffRows\([^;]*?, KNOWN_AIS\)/.test(src));
}

// Colour: the tokens themselves are checked, so a later tweak cannot slip.
function tokensOf(block) {
  const out = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
function rgbOf(c) {
  const h = c.match(/^#([0-9a-f]{6})$/i);
  if (h) return [0, 2, 4].map((i) => parseInt(h[1].slice(i, i + 2), 16));
  const r = c.match(/^rgba?\(([^)]+)\)$/);
  if (r) return r[1].split(",").map((x) => parseFloat(x));
  return null;
}
function overColor(fg, bg) {
  const a = fg.length > 3 ? fg[3] : 1;
  return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a)));
}
function lumOf(rgb) {
  const ch = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
}
function ratio(a, b) {
  const x = lumOf(a), y = lumOf(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
{
  const dark = tokensOf((html.match(/:root \{([\s\S]*?)\n    \}/) || ["", ""])[1]);
  const light = tokensOf((html.match(/:root\[data-theme="light"\] \{([\s\S]*?)\n    \}/) || ["", ""])[1]);
  const bad = [];
  for (const [name, t] of [["dark", dark], ["light", light]]) {
    const c = (k) => rgbOf(t[k] || "");
    if (!c("control")) { bad.push(`${name}: no --control`); continue; }
    const attention = overColor(c("warn-soft"), c("bg"));
    for (const [k, min] of [["text", 4.5], ["text-2", 4.5], ["muted", 4.5]]) {
      for (const surf of ["surface", "surface-2"]) if (ratio(c(k), c(surf)) < min) bad.push(`${name} ${k} on ${surf}`);
    }
    for (const [label, surf] of [["surface", c("surface")], ["surface-2", c("surface-2")], ["attention card", attention]]) {
      if (ratio(c("control"), surf) < 3) bad.push(`${name} control on ${label} ${ratio(c("control"), surf).toFixed(2)}`);
    }
    if (ratio([255, 255, 255], c("control")) < 3) bad.push(`${name} switch knob on control`);
    if (ratio(c("accent-ink"), c("accent")) < 3) bad.push(`${name} switch knob on accent`);
    if (ratio(c("warn"), c("surface")) < 4.5) bad.push(`${name} warn tag on surface`);
    if (ratio(c("warn"), c("surface-2")) < 3) bad.push(`${name} Turbo ring on surface-2`);
  }
  ok("control borders reach 3:1 and text 4.5:1 on every surface, both themes" + (bad.length ? ` (${bad.join("; ")})` : ""), bad.length === 0);
}
ok("fields, switches and the chosen mode are outlined with the 3:1 control colour",
  /select, input\[type="text"\], input\[type="password"\], textarea \{[^}]*border: 1px solid var\(--control\)/.test(html) &&
  /input\.switch \{[^}]*background: var\(--control\)/.test(html) &&
  /\.seg-opt input:checked \+ span \{[^}]*box-shadow: 0 0 0 1px var\(--control\)/.test(html) &&
  /\.seg-opt\.turbo input:checked \+ span \{[^}]*box-shadow: 0 0 0 1px var\(--warn\)/.test(html));
ok("the switch knob takes the accent's ink colour when on, so it stands out from the track",
  /input\.switch:checked::after \{[^}]*background: var\(--accent-ink\)/.test(html));
// WCAG exempts inactive controls, so the other options may fade. The chosen
// one may not: a caller without approver access sees the mode only there.
ok("the chosen mode stays readable while the mode control is disabled",
  /fieldset\.seg:disabled \.seg-opt input:checked \+ span \{[^}]*opacity: 1/.test(html) &&
  /fieldset\.seg:disabled \.seg-opt:hover input:not\(:checked\) \+ span \{/.test(html) &&
  !/fieldset\.seg:disabled \.seg-opt:hover span \{/.test(html));
ok("tags on the amber approvals card sit on an opaque surface", /\.card\.attention \.tag \{[^}]*background: var\(--surface\)/.test(html));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
