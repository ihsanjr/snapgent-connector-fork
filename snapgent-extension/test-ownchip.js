// Our own card is never read back as the model's reply. Run: node test-ownchip.js. Not shipped.
//
// The card shows the arguments it sends as JSON. For run_command they hold a key
// named "command", so a reader that also takes the card's text finds
// {"command": "npm test"} BEFORE the real call and runs a tool called "npm test".
// Found on DeepSeek, whose card sits inside the markdown the reply is read from.
const fs = require("fs");
const read = (f) => fs.readFileSync(__dirname + f, "utf8");
const ok = (name, cond) => { console.log((cond ? "PASS" : "FAIL") + "  " + name); if (!cond) process.exitCode = 1; };
const ZSParse = new Function(read("/core/parser.js") + "; return ZSParse;")();

// Just enough DOM for the readers: classes, tag names, [attr=value] and lists of them.
const T = (v) => ({ nodeType: 3, nodeValue: v, textContent: v, childNodes: [], remove() { this.parent.childNodes = this.parent.childNodes.filter((c) => c !== this); } });
function E(tag, cls, kids, attrs = {}) {
  const n = { nodeType: 1, tagName: tag.toUpperCase(), className: cls, dataset: {}, childNodes: (kids || []).map((k) => (typeof k === "string" ? T(k) : k)) };
  const has = cls.split(/\s+/);
  n.classList = { contains: (c) => has.includes(c), add() { }, remove() { } };
  n.getAttribute = (a) => (a in attrs ? attrs[a] : null);
  n.matches = (sel) => sel.split(",").map((s) => s.trim()).some((s) =>
    /^\.[\w-]+$/.test(s) ? has.includes(s.slice(1)) : /^[a-z][\w-]*$/i.test(s) ? s.toUpperCase() === n.tagName
      : (([, k, v] = []) => !!k && attrs[k] === v)(/^\[([\w-]+)="([^"]+)"\]$/.exec(s) || undefined));
  n.closest = (sel) => { for (let e = n; e; e = e.parent) if (e.matches(sel)) return e; return null; };
  n.querySelectorAll = (sel) => n.childNodes.flatMap((c) => (c.nodeType !== 1 ? [] : [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]));
  n.querySelector = (sel) => n.querySelectorAll(sel)[0] || null;
  n.cloneNode = () => E(tag, cls, n.childNodes.map((c) => (c.nodeType === 3 ? T(c.nodeValue) : c.cloneNode())), attrs);
  n.remove = () => { n.parent.childNodes = n.parent.childNodes.filter((c) => c !== n); };
  const text = () => n.childNodes.map((c) => c.textContent).join("");
  Object.defineProperty(n, "textContent", { get: text });
  Object.defineProperty(n, "innerText", { get: text, configurable: true });
  Object.defineProperty(n, "children", { get: () => n.childNodes.filter((c) => c.nodeType === 1) });
  Object.defineProperty(n, "parentElement", { get: () => n.parent || null });
  n.childNodes.forEach((c) => { c.parent = n; });
  return n;
}
const call = JSON.stringify({ command: "run_command", params: { command: "npm test", timeout: 60 } }, null, 1);
const card = () => E("div", "zs-chip run open", [E("div", "zs-chip-head", ["run_command", "npm test", "3.0s"]),
  E("div", "zs-chip-body", [E("pre", "", [JSON.stringify({ command: "npm test", timeout: 60 }, null, 2)])])]);
const said = () => E("p", "", ["I run the tests now."]), sent = () => E("pre", "zs-tool-hide", [E("code", "", [call])]);
const body = () => [said(), card(), sent()]; // DeepSeek
const below = () => [said(), sent(), card()]; // every site the core places the card on

function load(file, turns) {
  global.location = { pathname: "/", hostname: "x", href: "https://x/" };
  global.window = { location, addEventListener() { } };
  global.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  global.MutationObserver = class { observe() { } disconnect() { } };
  global.CustomEvent = class { };
  global.getComputedStyle = () => ({});
  const root = E("main", "", turns);
  global.document = { documentElement: E("html", "", []), body: root, addEventListener() { }, dispatchEvent() { },
    querySelector: (s) => root.querySelector(s), querySelectorAll: (s) => root.querySelectorAll(s) };
  return new Function(read("/core/look.js") + read("/providers/" + file) + "; return ZSProvider;")();
}
const runs = (text) => { const c = ZSParse.parseToolCalls(text)[0]; return !!c && c.tool === "run_command" && c.arguments.command === "npm test"; };

{
  const turn = E("div", "ds-message", [E("div", "ds-markdown", body())]);
  const P = load("deepseek.js", [turn]);
  const seen = P.readAssistant();
  ok("DeepSeek: the reply holds the call, not our card", seen.item === turn && runs(seen.reply));
  ok("DeepSeek: the text of the turn too", runs(P.itemText(turn)) && !/3\.0s/.test(P.itemText(turn)));
  ok("DeepSeek: the clock on the card is not the model writing", !/3\.0s/.test(P.streamText ? P.streamText(turn) : "") && P.snapshot().rp === turn.textContent.length - card().textContent.length);
  ok("DeepSeek: the sweep that paints the card reads the call too", runs(P.classifyText(turn, ".zs-chip")));
  ok("DeepSeek: the label comes from the call", ZSParse.toolNameFromText(P.itemText(turn)) === "run_command");
}
{
  const turn = E("div", "assistant-message", below());
  const P = load("qwen-coder.js", [turn]);
  ok("Qwen Coder: the text of the turn holds the call, not our card", runs(P.itemText(turn)) && !/3\.0s/.test(P.itemText(turn)));
  // The sweep left out what we hide ourselves, so a turn with a hidden command read
  // as plain text: its card was taken away, painted again and taken away, forever.
  ok("Qwen Coder: the sweep still sees a command that we hid", runs(P.classifyText(turn, ".zs-chip")));
  const bare = E("div", "assistant-message", [said(), sent()]);
  Object.defineProperty(bare, "innerText", { get: () => "I run the tests now." }); // a browser leaves out what is not shown
  ok("Qwen Coder: ... also when the site took our card away", runs(P.itemText(bare)) && runs(P.classifyText(bare, ".zs-chip")));
  const result = E("div", "user-message zs-hidden", [E("div", "", ["Output of 'read_file':\nline one"])]);
  Object.defineProperty(result, "innerText", { get: () => "" });
  ok("Qwen Coder: ... and a result that is hidden as a whole", /^Output of 'read_file':\nline one$/.test(P.classifyText(result, ".zs-chip")));
  const plain = E("div", "assistant-message", [E("p", "", ["Hello"])]);
  ok("Qwen Coder: a turn without a card is read as before", P.itemText(plain) === "Hello");
}
{
  const turn = E("model-response", "", [E("div", "", [E("message-content", "", [said(), sent()]), card()])]);
  const P = load("gemini.js", [turn]);
  ok("Gemini: the text of the turn holds the call, not our card", runs(P.itemText(turn)) && !/3\.0s/.test(P.itemText(turn)));
}
{
  const turn = E("div", "", [E("div", "markdown", [said(), sent()]), card()], { "data-message-author-role": "assistant" });
  const P = load("chatgpt.js", [turn]);
  ok("ChatGPT: the text of the turn holds the call, not our card", runs(P.itemText(turn)) && !/3\.0s/.test(P.itemText(turn)));
}
for (const [name, file, cls, attrs, kids] of [
  ["Claude", "claude.js", "", { "data-testid": "assistant-message" }, below],
  ["Grok", "grok.js", "", { "data-message-author-role": "assistant" }, below],
  ["Mistral", "mistral.js", "", { "data-message-author-role": "assistant" }, below],
  ["Ptero", "ptero.js", "chat-msg assistant", {}, () => [E("div", "chat-msg-text", [said(), sent()]), card()]],
  ["Ptero, card in the text", "ptero.js", "chat-msg assistant", {}, () => [E("div", "chat-msg-text", below())]],
  ["Google AI Mode", "aimode.js", "", { "data-scope-id": "turn" }, () => [E("div", "", [E("div", "pWvJNd", [said(), sent()]), card()])]],
  ["Google AI Mode, card in the text", "aimode.js", "", { "data-scope-id": "turn" }, () => [E("div", "", [E("div", "pWvJNd", below())])]],
]) {
  const turn = E("div", cls, kids(), attrs), P = load(file, [turn]);
  for (const [how, text] of [["text", P.itemText(turn)], ["sweep", P.classifyText(turn, ".zs-chip")]]) {
    ok(`${name}: the ${how} of the turn holds the call, not our card`, runs(text) && !/3\.0s/.test(text));
  }
}
