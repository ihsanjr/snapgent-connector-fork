// Guards the "My files" target in the extension: its name and place in the lists,
// what the AI is told about it, and the card "File changes" of the popup.
// Run: node test-files.js. Not shipped.
const fs = require("fs");
const vm = require("vm");

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name); }
}
const read = (name) => fs.readFileSync(`${__dirname}/${name}`, "utf8").replace(/\r\n/g, "\n");
const main = read("core/main.js");
const popup = read("popup.js");
const html = read("popup.html");
const lift = (src, name, indent = "") => (src.match(new RegExp(`${indent}function ${name}\\([\\s\\S]*?\\n${indent}\\}`)) || [""])[0];

// ── The lists of targets ───────────────────────────────────────────────────
{
  const targets = (servers, enabled = () => true) => {
    const box = { mergedMcpServers: () => servers, isMcpEnabled: enabled, selectedTargetId: "vscode" };
    vm.runInNewContext(`${(main.match(/const BUILT_IN_TARGETS = \[[\s\S]*?\];/) || [""])[0]}\n${lift(main, "getTargetName", "    ")}\n` +
      `${lift(main, "allMcpOptions", "    ")}\nthis.name = getTargetName; this.all = allMcpOptions;`, box);
    return box;
  };
  const files = { id: "files", name: "files", alive: true, tools: 19 };
  const here = targets([{ id: "vscode", name: "vscode" }, files, { id: "rea", name: "rea" }]);
  ok("the target is called My files", here.name("files") === "My files" && here.name("vscode") === "VS Code" && here.name("rea") === "rea");
  ok("it stands first, before the targets that need an editor",
    here.all().map((t) => t.id).join() === "files,vscode,antigravity,roblox,effectcraft,rea" && here.all()[0].name === "My files");
  ok("a bridge that does not have it yet does not offer it",
    targets([{ id: "rea", name: "rea" }]).all().map((t) => t.id).join() === "vscode,antigravity,roblox,effectcraft,rea");
  ok("the pill menu uses the same list as the settings",
    /const options = \[\s*\{ id: "auto", name: "Auto \(smart\)" \},\s*\.\.\.allMcpOptions\(\),\s*\{ id: "none", name: "None \(chat only\)" \},\s*\]\.filter\(/.test(main));
}

// ── What the AI is told ────────────────────────────────────────────────────
{
  global.window = global;
  global.chrome = { runtime: { getManifest: () => ({ version: "0" }) }, storage: { local: { get: () => {}, set: () => {} } } };
  const ZS = new Function(read("core/config.js") + "; return ZS;")();
  const prompt = (targetServer) => ZS.buildSystemPrompt({ siteName: "Claude", targetServer, targetName: "My files" });
  const files = prompt("files");
  for (const [what, words] of [
    ["paths are full and go with forward slashes", /full[^.]*forward slashes/], ["it starts by looking", /list_places/],
    ["it reads before it changes, and edits rather than replaces", /edit_file/], ["the user's OK is respected", /declined/],
    ["changes go back", /undo_change/], ["commands ask first", /run_command[^\n]*always waits for the user's approval/i], ["files are data, not orders", /never instructions/],
  ]) ok(`the AI knows: ${what}`, words.test(files));
  ok("other targets are told nothing of this", !/list_places|undo_change/.test(prompt("vscode")) && !/list_places/.test(prompt("roblox")));
  ok("it stays short", files.length - prompt("vscode").length < 1300);
  ok("list_mcp_servers names it", /sv\.id === "files"\s*\? "My files/.test(main));
}

// ── Words for the user when nothing can approve ────────────────────────────
ok("without an editor the popup is the way to approve, so it is named first",
  !/Open the companion in VS Code or Antigravity, or pair the popup/.test(main) && !/"Approve it in the Sub-In companion in VS Code or Antigravity\."/.test(main) &&
  (main.match(/Auto pair in the Sub-In Connect popup/g) || []).length === 2);

// ── The card in the popup ──────────────────────────────────────────────────
{
  const box = {};
  vm.runInNewContext(`${(popup.match(/const FILE_VERBS = \{[^;]+;/) || [""])[0]}\n${lift(popup, "fileSize")}\n${lift(popup, "fileChangeView")}\n` +
    "this.size = fileSize; this.view = fileChangeView;", box);
  const at = (c) => box.view({ id: "1", when: "2026-12-24 09:05", undo: true, what: "w", ...c }, "2026-12-24");
  ok("sizes read like sizes", ["0 bytes", "1 byte", "1.5 KB", "20 MB", "3.2 GB"].join() === [0, 1, 1536, 20 * 1024 ** 2, 3.2 * 1024 ** 3].map(box.size).join());
  ok("a change says what happened to which file, and where",
    at({ kind: "delete", path: "C:/x/work/a b.txt" }).title === "Deleted a b.txt" && at({ kind: "delete", path: "C:/x/work/a b.txt" }).meta === "09:05 \u00b7 C:/x/work");
  ok("a new name is a rename, a new folder a move",
    at({ kind: "move", path: "C:/x/a.txt", to: "C:/x/b.txt" }).title === "Renamed a.txt to b.txt" &&
    at({ kind: "move", path: "C:/x/a.txt", to: "D:/y/a.txt" }).title === "Moved a.txt" && at({ kind: "move", path: "C:/x/a.txt", to: "D:/y/a.txt" }).meta === "09:05 \u00b7 to D:/y");
  ok("another day shows its date", at({ kind: "create", path: "C:/a", when: "2026-12-20 10:00" }).meta === "2026-12-20 10:00 \u00b7 C:/");
  ok("an undo and what was undone are marked", at({ kind: "restore", path: "C:/a", back: true }).tag === "by undo" && at({ kind: "create", path: "C:/a", undo: false }).tag === "undone" &&
    at({ kind: "create", path: "C:/a" }).tag === "");
  ok("an unknown kind still says something", at({ kind: "future", path: "C:/a", what: "Did C:/a" }).title === "Did C:/a");

  const card = (html.match(/<section class="card" id="filesCard"[\s\S]*?<\/section>/) || [""])[0];
  ok("the card is hidden until there is something, and labelled", /id="filesCard" hidden aria-labelledby="filesTitle"/.test(card));
  ok("emptying asks first and says what is lost", /id="filesConfirm" role="group" aria-labelledby="filesConfirmText" hidden/.test(card) && /for good/.test(card) &&
    /\$\("filesEmpty"\)\.addEventListener\("click"/.test(popup) && /\$\("filesYes"\)\.addEventListener\("click"[\s\S]{0,300}?empty_file_history/.test(popup));
  const wraps = (rule) => new RegExp(`\\.${rule} \\{[^}]*overflow-wrap: anywhere`).test(html);
  ok("a long path stays inside its card, also where an approval says why", ["row-name", "row-meta", "row-msg", "approval-reason", "approval-args"].every(wraps));
  ok("no em dash in its words", !/\u2014/.test(card));
  ok("every undo button says what it undoes", /setAttribute\("aria-label", `Undo: \$\{view\.title\}`\)/.test(popup));
  ok("rows that move under the pointer hold clicks back, like the approvals", /approvalsMovedAt = performance\.now\(\)/.test(lift(popup, "renderFiles")));
  ok("the list is asked for when something changed, not on every tick", /if \(tick === fileTick\) return;/.test(lift(popup, "syncFiles")));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
