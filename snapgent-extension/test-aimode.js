// Node smoke test for providers/aimode.js (run: node test-aimode.js). Not shipped.
const fs = require("fs");

let passed = 0;
let failed = 0;
const ok = (name, cond) => {
  if (cond) passed++;
  else failed++;
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) process.exitCode = 1;
};

function makeNode(tag, opts = {}, children = []) {
  const attrs = { ...(opts.attrs || {}) };
  const classes = (opts.class || "").split(/\s+/).filter(Boolean);
  const listeners = new Map();
  let visibleFlag = opts.visible !== false;
  let valueStr = opts.value || "";
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: opts.id || "",
    disabled: Boolean(opts.disabled),
    isConnected: opts.isConnected !== false,
    dataset: { ...(opts.dataset || {}) },
    childNodes: [],
    classList: {
      add: (...xs) => xs.forEach((x) => { if (!classes.includes(x)) classes.push(x); }),
      remove: (...xs) => xs.forEach((x) => {
        const i = classes.indexOf(x);
        if (i >= 0) classes.splice(i, 1);
      }),
      contains: (c) => classes.includes(c),
    },
    getAttribute: (k) => (k in attrs ? String(attrs[k]) : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    removeAttribute: (k) => { delete attrs[k]; },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev && ev.type) || []) fn(ev);
      return true;
    },
    getClientRects: () => (visibleFlag ? [{ width: 20, height: 20 }] : []),
    click: () => {
      if (typeof opts.onClick === "function") opts.onClick(node, attrs);
    },
    setVisible: (v) => { visibleFlag = Boolean(v); },
  };
  Object.defineProperty(node, "offsetParent", {
    get: () => (opts.offsetParent !== undefined ? opts.offsetParent : (visibleFlag ? {} : null)),
  });
  if (tag.toUpperCase() !== "TEXTAREA") {
    Object.defineProperty(node, "value", {
      get: () => valueStr,
      set: (v) => {
        const str = String(v);
        const maxLen = "maxlength" in attrs ? Number(attrs.maxlength) : Infinity;
        valueStr = Number.isFinite(maxLen) ? str.slice(0, maxLen) : str;
      },
    });
  } else {
    Object.setPrototypeOf(node, StubTextArea.prototype);
    if (opts.value) node._val = String(opts.value);
  }
  Object.defineProperty(node, "parentElement", { get: () => node.parent || null });
  Object.defineProperty(node, "textContent", {
    get() {
      const walk = (n) => (n.nodeType === 3 ? (n.nodeValue || "") : (n.childNodes || []).map(walk).join(""));
      return walk(node);
    },
  });
  Object.defineProperty(node, "innerText", { get() { return node.textContent; } });
  Object.defineProperty(node, "children", {
    get: () => node.childNodes.filter((c) => c && c.nodeType === 1),
  });
  const splitDescendant = (selStr) => {
    const tokens = [];
    let cur = "";
    let depth = 0;
    let quote = "";
    for (let i = 0; i < selStr.length; i++) {
      const ch = selStr[i];
      if (quote) {
        cur += ch;
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
      } else if (ch === "[") {
        depth++;
        cur += ch;
      } else if (ch === "]") {
        depth = Math.max(0, depth - 1);
        cur += ch;
      } else if (/\s/.test(ch) && depth === 0) {
        if (cur) { tokens.push(cur); cur = ""; }
      } else {
        cur += ch;
      }
    }
    if (cur) tokens.push(cur);
    return tokens;
  };
  node.matches = (sel) => String(sel).split(",").some((part) => {
    const s = part.trim();
    if (!s) return false;
    const segs = splitDescendant(s);
    if (segs.length > 1) {
      const tail = segs.pop();
      if (!node.matches(tail)) return false;
      let cur = node.parent;
      const ancestorSel = segs.join(" ");
      while (cur && cur.nodeType === 1) {
        if (cur.matches(ancestorSel)) return true;
        cur = cur.parent;
      }
      return false;
    }
    if (s === "#zs-root") return node.id === "zs-root";
    if (/^[a-z0-9-]+$/i.test(s)) return node.tagName === s.toUpperCase();
    if (/^\.[\w-]+$/.test(s)) return classes.includes(s.slice(1));
    const multiAttr = /^([a-z0-9]+)?((?:\[[-\w]+(?:=['"][^'"]*['"])?\])+)$/i.exec(s);
    if (multiAttr) {
      if (multiAttr[1] && node.tagName !== multiAttr[1].toUpperCase()) return false;
      const parts = multiAttr[2].match(/\[[-\w]+(?:=['"][^'"]*['"])?\]/g) || [];
      return parts.every((p) => {
        const eq = /^\[([-\w]+)=['"]([^'"]*)['"]\]$/.exec(p);
        if (eq) return String(attrs[eq[1]] || "") === eq[2];
        const has = /^\[([-\w]+)\]$/.exec(p);
        return has ? has[1] in attrs : false;
      });
    }
    const tagClsMatch = /^([a-z0-9]+)\.([\w-]+)$/i.exec(s);
    if (tagClsMatch) return node.tagName === tagClsMatch[1].toUpperCase() && classes.includes(tagClsMatch[2]);
    const tagAttrHas = /^([a-z0-9]+)\[([-\w]+)\]$/i.exec(s);
    if (tagAttrHas) return node.tagName === tagAttrHas[1].toUpperCase() && tagAttrHas[2] in attrs;
    const tagClsAttr = /^([a-z0-9]+)\[([-\w]+)=['"]([^'"]+)['"]\]\.([\w-]+)$/i.exec(s);
    if (tagClsAttr) {
      return node.tagName === tagClsAttr[1].toUpperCase() && String(attrs[tagClsAttr[2]] || "") === tagClsAttr[3] && classes.includes(tagClsAttr[4]);
    }
    const clsAttrEq = /^(?:[a-z0-9]+)?\[([-\w]+)=['"]([^'"]+)['"]\]$/i.exec(s);
    if (clsAttrEq) {
      const tagOk = /^[a-z0-9]+\[/i.test(s) ? node.tagName === s.split("[")[0].toUpperCase() : true;
      return tagOk && String(attrs[clsAttrEq[1]] || "") === clsAttrEq[2];
    }
    const spanClsEq = /^([a-z0-9]+)\[([-\w]+)=['"]([^'"]+)['"]\]\.([\w-]+)$/i.exec(s);
    if (spanClsEq) {
      return node.tagName === spanClsEq[1].toUpperCase() && String(attrs[spanClsEq[2]] || "") === spanClsEq[3] && classes.includes(spanClsEq[4]);
    }
    const containsMatch = /^(?:[a-z0-9]+)?\[([-\w]+)\*=['"]([^'"]+)['"](?:\s*i)?\]$/i.exec(s);
    if (containsMatch) {
      return String(attrs[containsMatch[1]] || "").toLowerCase().includes(containsMatch[2].toLowerCase());
    }
    const hasMatch = /^\[([-\w]+)\]$/.exec(s);
    if (hasMatch) return hasMatch[1] in attrs;
    return false;
  });
  node.closest = (sel) => {
    let cur = node;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(sel)) return cur;
      cur = cur.parent;
    }
    return null;
  };
  node.querySelectorAll = (sel) => {
    const out = [];
    const walk = (n) => {
      for (const ch of n.childNodes || []) {
        if (ch && ch.nodeType === 1) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      }
    };
    walk(node);
    return out;
  };
  node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
  node.childNodes = (children || []).map((c) => {
    if (typeof c === "string") return { nodeType: 3, nodeValue: c, childNodes: [] };
    c.parent = node;
    return c;
  });
  node.appendChild = (ch) => {
    if (typeof ch === "string") ch = { nodeType: 3, nodeValue: ch, childNodes: [] };
    ch.parent = node;
    node.childNodes.push(ch);
    return ch;
  };
  node.contains = (other) => {
    let cur = other;
    while (cur) {
      if (cur === node) return true;
      cur = cur.parent || null;
    }
    return false;
  };
  return node;
}

class StubTextArea { }
Object.defineProperty(StubTextArea.prototype, "value", {
  get() { return this._val || ""; },
  set(v) {
    const str = String(v);
    const rawMax = this.getAttribute ? this.getAttribute("maxlength") : null;
    const maxLen = rawMax !== null ? Number(rawMax) : Infinity;
    this._val = Number.isFinite(maxLen) ? str.slice(0, maxLen) : str;
  },
});

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
  };
}
global.sessionStorage = createMemoryStorage();
global.localStorage = createMemoryStorage();

let perfEntries = [];
const perfObserverInstances = [];
const mutObserverInstances = [];
const perfTimeOrigin = Date.now() - 10000;
global.performance = {
  timeOrigin: perfTimeOrigin,
  now: () => Date.now() - perfTimeOrigin,
  getEntriesByType: (t) => (t === "resource" ? [...perfEntries] : []),
};
global.PerformanceObserver = class {
  constructor(cb) { this.cb = cb; this.active = false; perfObserverInstances.push(this); }
  observe() {
    this.active = true;
    if (perfEntries.length && this.cb) {
      this.cb({ getEntries: () => [...perfEntries] });
    }
  }
  disconnect() { this.active = false; }
  emit(entries) {
    if (this.active && this.cb) this.cb({ getEntries: () => entries });
  }
};
global.MutationObserver = class {
  constructor(cb) { this.cb = cb; this.active = false; mutObserverInstances.push(this); }
  observe() { this.active = true; }
  disconnect() { this.active = false; }
  trigger() { if (this.active && this.cb) this.cb([]); }
};

const xhrInstances = [];
class StubXMLHttpRequest {
  constructor() {
    this.status = 0;
    this.responseText = "";
    this.responseType = "";
    this._listeners = new Map();
    xhrInstances.push(this);
  }
  open(method, url) { this._method = method; this._url = url; }
  addEventListener(ev, fn, opts) {
    if (!this._listeners.has(ev)) this._listeners.set(ev, []);
    this._listeners.get(ev).push({ fn, once: Boolean(opts && opts.once) });
  }
  send() { }
  dispatchLoadend(status, responseText = "", responseType = "") {
    this.status = status;
    this.responseText = responseText;
    this.responseType = responseType;
    const arr = this._listeners.get("loadend") || [];
    this._listeners.set("loadend", arr.filter((e) => !e.once));
    for (const e of arr) e.fn.call(this);
  }
}
global.XMLHttpRequest = StubXMLHttpRequest;

const docListeners = new Map();
const winListeners = new Map();
const docRoot = makeNode("body", {});
const htmlRoot = makeNode("html", {}, [docRoot]);
global.window = {
  location: { hostname: "www.google.com", pathname: "/search", search: "?udm=50&aep=11" },
  addEventListener: (ev, fn) => {
    if (!winListeners.has(ev)) winListeners.set(ev, []);
    winListeners.get(ev).push(fn);
  },
  removeEventListener: (ev, fn) => {
    const arr = winListeners.get(ev) || [];
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  },
  dispatchEvent: (ev) => {
    for (const fn of [...(winListeners.get(ev && ev.type) || [])]) fn(ev);
  },
  HTMLTextAreaElement: StubTextArea,
};
global.location = global.window.location;
global.HTMLTextAreaElement = StubTextArea;
global.InputEvent = class { constructor(type, opts) { this.type = type; Object.assign(this, opts || {}); } };
global.Event = class { constructor(type, opts) { this.type = type; Object.assign(this, opts || {}); } };
global.getComputedStyle = (el) => {
  if (el && el.classList && el.classList.contains("y4VEUd")) return { display: "grid", backgroundColor: "rgba(0, 0, 0, 0)" };
  if (el && el.classList && el.classList.contains("AgWCw")) return { display: "flex", flexDirection: "row", backgroundColor: "rgba(0, 0, 0, 0)" };
  if (el && el.classList && el.classList.contains("esoFne")) return { display: "grid", backgroundColor: "rgba(0, 0, 0, 0)" };
  if (el && el.classList && el.classList.contains("G8GJkb")) return { display: "block", backgroundColor: "rgb(54, 56, 64)" };
  return { display: "block", backgroundColor: "rgba(0, 0, 0, 0)" };
};
global.document = {
  documentElement: htmlRoot,
  querySelector: (sel) => docRoot.querySelector(sel),
  querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
  addEventListener: (ev, fn) => {
    if (!docListeners.has(ev)) docListeners.set(ev, []);
    docListeners.get(ev).push(fn);
  },
  body: docRoot,
};

const aimodeSrc = fs.readFileSync(__dirname + "/providers/aimode.js", "utf8");
const P = new Function(aimodeSrc + "; return ZSProvider;")();

(async () => {
  // 1. Page isolation gate: only /ai, /aimode, or /search?udm=50 are supported.
  ok("isSupportedPage accepts /ai", P.isSupportedPage({ pathname: "/ai", search: "" }) === true);
  ok("isSupportedPage accepts /aimode", P.isSupportedPage({ pathname: "/aimode/", search: "" }) === true);
  ok("isSupportedPage accepts /search?udm=50&aep=11", P.isSupportedPage({ pathname: "/search", search: "?udm=50&aep=11" }) === true);
  ok("isSupportedPage rejects normal Google search", P.isSupportedPage({ pathname: "/search", search: "?q=rust+game" }) === false);

  // 2. Multi-turn div.tonYlb DOM inside one aim-mars-turn-root, stripping prompt-echo <h3> and Copy/Copied chrome.
  const turn0Group = makeNode("div", { class: "tonYlb" }, [
    makeNode("div", { class: "ilZyRc" }, [
      makeNode("div", { class: "LGKDTe" }, ["CopiedCopyEdit"]),
      makeNode("span", { class: "VndcI", attrs: { role: "heading" } }, [
        makeNode("span", { attrs: { jsname: "y5v2y" } }, ["Output of 'list_commands': done"]),
      ]),
    ]),
    makeNode("div", { attrs: { "data-scope-id": "turn", "data-complete": "true", jsuid: "t0" } }, [
      makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        makeNode("h3", { class: "iMqumd", attrs: { "data-ignore-copy": "" } }, [
          'AI Mode reply for {"command":"exact_tool_name","params":{"key":"value"}}',
        ]),
      ]),
    ]),
  ]);
  const turn1CodeBlock = makeNode("div", { class: "BpxUDf aiModeUiCodeBlock__Container" }, [
    makeNode("div", { class: "rq1a2" }, [
      makeNode("pre", {}, ['<tool_call name="build_files_list"><arg name="path">app</arg></tool_call>']),
    ]),
    makeNode("div", { class: "iMHp6c" }, [
      "Use code with caution.",
      makeNode("button", { attrs: { "aria-label": "Copy code" } }, ["Copy code"]),
    ]),
  ]);
  const turn1MainCol = makeNode("div", { attrs: { "data-container-id": "main-col" } }, [
    makeNode("div", { class: "Y3BBE" }, ["Sure, here you go:"]),
    turn1CodeBlock,
    makeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
      "AI responses may include mistakes.",
      makeNode("button", { attrs: { "aria-label": "Good response" } }, []),
    ]),
  ]);
  const turn1Group = makeNode("div", { class: "tonYlb" }, [
    makeNode("div", { class: "ilZyRc" }, [
      makeNode("div", { class: "LGKDTe" }, ["CopiedCopyEdit"]),
      makeNode("span", { class: "VndcI", attrs: { role: "heading" } }, [
        makeNode("span", { attrs: { jsname: "y5v2y" } }, ["ERROR: unknown command \"test\"."]),
      ]),
    ]),
    makeNode("div", { attrs: { "data-scope-id": "turn", "data-complete": "true", jsuid: "t1" } }, [
      makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        makeNode("h3", { class: "iMqumd", attrs: { "data-ignore-copy": "" } }, [
          'AI Mode reply for ERROR: unknown command "test" {"command":"exact_tool_name"}',
        ]),
        makeNode("div", { class: "pWvJNd" }, [turn1MainCol]),
      ]),
    ]),
  ]);
  const turnRoot = makeNode("div", { attrs: { "data-xid": "aim-mars-turn-root" } }, [turn0Group, turn1Group]);
  docRoot.appendChild(turnRoot);

  ok("allItems enumerates every tonYlb exchange (2 user + 2 assistant)", P.userCount() === 2 && P.assistantCount() === 2);
  ok("turn 0 without main-col returns empty reply (never leaks exact_tool_name from h3 echo)", P.itemText(P.allItems()[1]) === "");
  ok("user text strips CopiedCopyEdit chrome cleanly", P.itemText(P.allItems()[2]) === 'ERROR: unknown command "test".');

  const asst = P.readAssistant();
  ok(
    "readAssistant reads turn 1 code block and strips Use code with caution / Copy / Gd7Hsc footer",
    asst.present
    && asst.reply.includes('<tool_call name="build_files_list">')
    && !asst.reply.includes("Use code with caution")
    && !asst.reply.includes("Copy code")
    && !asst.reply.includes("exact_tool_name")
    && !asst.reply.includes("mistakes")
  );
  const spot = P.findToolBlockSpot(asst.item);
  ok(
    "findToolBlockSpot hides code block and marks main-col with zs-cmd-mask",
    Boolean(spot) && turn1CodeBlock.classList.contains("zs-tool-hide") && turn1MainCol.classList.contains("zs-cmd-mask")
  );

  // Prime sampleStream baseline, wait past the 450ms settled-UI settle window, then check isComplete.
  P.isGenerating();
  await new Promise((r) => setTimeout(r, 500));
  ok("isGenerating false after feedback button settles and Stop is absent", P.isGenerating() === false && P.isComplete() === true);

  // 3. typeAndSend removes maxlength='8192', sends long prompt, clicks Send, and checks barMount/coverTarget inside .AgWCw/.UAbVe.
  let sendClicked = false;
  const textarea = makeNode("textarea", {
    class: "ITIRGe",
    attrs: { maxlength: "8192", readonly: "", "aria-label": "Ask anything" },
  });
  const sendBtn = makeNode("button", {
    attrs: { "aria-label": "Send" },
    onClick: () => {
      sendClicked = true;
      textarea.value = "";
    },
  });
  const stopBtn = makeNode("button", {
    attrs: { "aria-label": "Stop" },
    visible: false,
  });
  stopBtn.setVisible(false);
  const cardMenuBtn = makeNode("button", {
    attrs: { "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": "Add files, tools, and select a model" },
  });
  const esoInnerGrid = makeNode("div", { class: "esoFne", attrs: { role: "presentation" } }, [
    makeNode("div", { class: "yaj8zd", attrs: { role: "presentation" } }, [
      makeNode("div", { class: "Txyg0d" }, [textarea]),
    ]),
    makeNode("div", { class: "o8Wipc" }, [cardMenuBtn]),
  ]);
  const bgLayer = makeNode("div", { class: "G8GJkb" });
  const bgWrap = makeNode("div", { class: "wYOqBc" }, [bgLayer]);
  const trailWrap = makeNode("div", { class: "xm5Wye" }, [sendBtn, stopBtn]);
  const composerCard = makeNode("div", { class: "AgWCw" }, [esoInnerGrid, bgWrap, trailWrap]);
  const uabWrapper = makeNode("div", { class: "UAbVe" }, [composerCard]);
  const gridWrapper = makeNode("div", { class: "y4VEUd" }, [uabWrapper]);
  const mainCol = makeNode("div", { attrs: { role: "main" } }, [gridWrapper]);
  docRoot.appendChild(mainCol);

  const mount = P.barMount();
  ok(
    "barMount stops at .AgWCw inside .UAbVe (never enters .y4VEUd grid)",
    Boolean(mount) && mount.parent === uabWrapper && mount.before === composerCard
  );
  ok(
    "coverTarget covers .AgWCw card and coverBg reads .G8GJkb fill",
    P.coverTarget() === composerCard && P.coverBg() === "rgb(54, 56, 64)"
  );

  const longPrompt = "A".repeat(12000);
  await P.typeAndSend(longPrompt);
  ok(
    "typeAndSend strips maxlength and sends 12000-char prompt via Send button",
    sendClicked === true && textarea.getAttribute("maxlength") === null
  );

  stopBtn.setVisible(true);
  ok("isGenerating detects Stop button even if feedback icons exist", P.isGenerating() === true);
  stopBtn.setVisible(false);

  // 4. Temporary thread toggle (English + Indonesian labels).
  let tempClicked = false;
  const tempLink = makeNode("a", {
    attrs: { "aria-label": "Start temporary thread" },
    onClick: (_n, attrs) => {
      tempClicked = true;
      attrs["aria-label"] = "Exit temporary thread";
    },
  });
  docRoot.appendChild(tempLink);
  const temp1 = await P.enableTemporaryChat();
  const temp2 = await P.enableTemporaryChat();
  ok("enableTemporaryChat clicks Start temporary thread once and detects active state", temp1 === true && temp2 === true && tempClicked === true);

  // 5. Model picker (`4 Carbon`) works even when Google menu radio reports offsetParent === null.
  let menuOpened = false;
  let carbonChecked = false;
  cardMenuBtn.click = () => {
    menuOpened = true;
    const cur = cardMenuBtn.getAttribute("aria-expanded") === "true";
    cardMenuBtn.setAttribute("aria-expanded", cur ? "false" : "true");
  };
  const radioHydro = makeNode("div", {
    attrs: { role: "menuitemradio", "aria-checked": "true" },
    offsetParent: null,
  }, ["4 Hydrogen • Everyday help"]);
  const radioCarbon = makeNode("div", {
    attrs: { role: "menuitemradio", "aria-checked": "false" },
    offsetParent: null,
    onClick: (_n, attrs) => {
      carbonChecked = true;
      radioHydro.setAttribute("aria-checked", "false");
      attrs["aria-checked"] = "true";
    },
  }, ["4 Carbon • Most complex work"]);
  const menuContainer = makeNode("div", { attrs: { role: "menu" } }, [radioHydro, radioCarbon]);
  mainCol.appendChild(menuContainer);

  const selOk = await P.selectMode({ model: "4 Carbon" });
  const selMiss = await P.selectMode({ model: "Nonexistent Model" });
  ok(
    "selectMode selects '4 Carbon' with aria-checked='true' even when offsetParent is null",
    menuOpened && carbonChecked && selOk.ok === true && selOk.verified === true
  );
  ok(
    "selectMode reports unavailable model cleanly with available list",
    selMiss.ok === false && Array.isArray(selMiss.available) && selMiss.available.some((x) => x.includes("4 Carbon"))
  );

  // 6. resetSession clicks New thread button and resets conversation.
  let newThreadClicked = false;
  const newThreadBtn = makeNode("button", {
    attrs: { "aria-label": "New thread" },
    onClick: () => {
      newThreadClicked = true;
      docRoot.childNodes = [mainCol, tempLink];
    },
  });
  docRoot.appendChild(newThreadBtn);
  const resetRes = await P.resetSession({ temporary: true });
  ok("resetSession clicks New thread and yields clean composer", newThreadClicked && resetRes.ok === true && P.assistantCount() === 0);

  // 7. F9-metadata: verified GET /async/folif ceiling and capabilities.
  ok(
    "F9-metadata: sendCharBudget is 36000 and capabilities encode verified folif limits",
    P.sendCharBudget === 36000
    && P.capabilities
    && P.capabilities.transport === "get_folif"
    && P.capabilities.maxUrlBytes === 56000
    && P.capabilities.maxEncodedQueryBytes === 53000
    && P.capabilities.maxPromptChars === 36000
  );

  // 8. F8: Variant 2 (div.tonYlb.Uphzyf) separates visible user bubble from aria-hidden hover wrapper and hides both on camouflage.
  docRoot.childNodes = [];
  global.window.location.search = "?udm=50&mtid=mtid-var2";
  global.sessionStorage.clear();
  global.localStorage.clear();
  const hoverWrap = makeNode("div", {
    class: "ilZyRc hzIy R7mRQb",
    attrs: { "aria-hidden": "true" },
  }, [makeNode("span", {}, ["Hover duplicate"])]);
  const visibleUserBubble = makeNode("div", { class: "ilZyRc R7mRQb" }, [
    makeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS] hello world"]),
  ]);
  const var2ReplyCol = makeNode("div", { attrs: { "data-container-id": "main-col" } }, [
    makeNode("div", { class: "Y3BBE" }, ["[ZS-ACK] Ready."]),
    makeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
      makeNode("button", { attrs: { "aria-label": "Good response" } }, []),
    ]),
  ]);
  const var2AsstTurn = makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "v2t1" } }, [
    visibleUserBubble,
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("h3", { class: "iMqumd", attrs: { "data-ignore-copy": "" } }, ["AI Mode reply for [ZS-SYS] hello world"]),
      makeNode("div", { class: "pWvJNd" }, [var2ReplyCol]),
    ]),
  ]);
  const var2Group = makeNode("div", { class: "tonYlb Uphzyf" }, [hoverWrap, var2AsstTurn]);
  const var2Root = makeNode("div", { attrs: { "data-xid": "aim-mars-turn-root" } }, [var2Group]);
  docRoot.appendChild(var2Root);

  const var2Items = P.allItems();
  ok(
    "F8 Variant 2: userNodeForGroup picks visible user bubble inside turn instead of aria-hidden hover wrapper",
    var2Items.length === 2 && var2Items[0] === visibleUserBubble && var2Items[1] === var2AsstTurn
  );
  ok(
    "F8 Variant 2: itemText strips 'You said:' on user h2 and excludes h2/h3/div.ilZyRc from assistant reply",
    P.itemText(visibleUserBubble) === "[ZS-SYS] hello world"
    && P.isSystemTurn(visibleUserBubble) === true
    && P.isSystemTurn(var2AsstTurn) === false
    && P.readAssistant().reply === "[ZS-ACK] Ready."
  );
  ok(
    "F8 Variant 2: syncCamouflage hides aria-hidden hover wrapper and onResetDecoration restores it",
    hoverWrap.classList.contains("zs-tool-hide")
    && (() => { P.onResetDecoration(visibleUserBubble); return !hoverWrap.classList.contains("zs-tool-hide"); })()
  );

  // 9. F8 Turn 0 hiding & exclusion (while never matching tool feedback or system turns as Turn 0).
  global.sessionStorage.setItem("zs_aimode_turn0_meta", JSON.stringify({
    mtid: "mtid-var2",
    primerText: "Hello",
    createdAt: Date.now(),
  }));
  const t0Hover = makeNode("div", { class: "ilZyRc hzIy R7mRQb", attrs: { "aria-hidden": "true" } }, []);
  const t0User = makeNode("div", { class: "ilZyRc R7mRQb" }, [
    makeNode("span", { attrs: { role: "heading", "aria-level": "2" } }, [
      makeNode("span", { attrs: { jsname: "y5v2y" } }, ["Hello"]),
    ]),
  ]);
  const t0Asst = makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "t0-primer" } }, [
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("div", { class: "pWvJNd" }, [
        makeNode("div", { attrs: { "data-container-id": "main-col" } }, ["Hello! How can I help you today?"]),
      ]),
    ]),
  ]);
  const t0Group = makeNode("div", { class: "tonYlb Uphzyf" }, [t0Hover, t0User, t0Asst]);
  var2Root.childNodes = [t0Group];
  t0Group.parent = var2Root;
  ok(
    "F8 Turn 0: primer group is hidden with data-zs-turn0 and excluded from allItems/chatIsEmpty/readAssistant",
    P.allItems().length === 0
    && P.chatIsEmpty() === true
    && P.readAssistant().present === false
    && t0Group.getAttribute("data-zs-turn0") === "1"
    && t0Group.classList.contains("zs-tool-hide")
  );
  // Tool feedback at index 0 must NEVER be misclassified as Turn 0 even when primer meta exists.
  const fbGroup = makeNode("div", { class: "tonYlb" }, [
    makeNode("div", { class: "ilZyRc" }, [
      makeNode("span", { attrs: { jsname: "y5v2y" } }, ["Output of 'list_commands': ok"]),
    ]),
    makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "fb-0" } }, []),
  ]);
  var2Root.childNodes = [fbGroup];
  fbGroup.parent = var2Root;
  ok(
    "F8 Turn 0: tool feedback at index 0 is never hidden as Turn 0",
    P.allItems().length === 2 && fbGroup.getAttribute("data-zs-turn0") === null
  );

  // 10. F7: formatSystemPrompt, requiresPositiveAck, and verifySessionSignal.
  const rawSys = "\u27e6ZS-SYS\u27e7\nCONTEXT: snapgentV3...\n\u27e6ZS-RE\u27e7";
  const formattedSys = P.formatSystemPrompt(rawSys);
  ok(
    "F7: formatSystemPrompt normalizes markers to [ZS-SYS]/[ZS-RE] with anti-search + [ZS-ACK] framing",
    P.requiresPositiveAck === true
    && !formattedSys.includes("\u27e6ZS-SYS\u27e7")
    && !formattedSys.includes("\u27e6ZS-RE\u27e7")
    && formattedSys.includes("[ZS-SYS]")
    && formattedSys.includes("[ZS-RE]")
    && /do not perform a web search/i.test(formattedSys)
    && formattedSys.includes("[ZS-ACK]")
  );
  const sysTurnUser = makeNode("div", { class: "ilZyRc" }, [
    makeNode("h2", { class: "iMqumd" }, ["You said: [ZS-SYS]\nCONTEXT: snapgentV3..."]),
  ]);
  const echoOnlyAsst = makeNode("div", { attrs: { "data-scope-id": "turn" } }, [
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("h3", { class: "iMqumd", attrs: { "data-ignore-copy": "" } }, ["AI Mode reply for [ZS-SYS]"]),
    ]),
  ]);
  const refusalAsst = makeNode("div", { attrs: { "data-scope-id": "turn" } }, [
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("div", { class: "pWvJNd" }, [
        makeNode("div", { attrs: { "data-container-id": "main-col" } }, [
          "It looks like there's no response available for this search. Try asking something else.",
        ]),
      ]),
    ]),
  ]);
  const webSearchAsst = makeNode("div", { attrs: { "data-scope-id": "turn" } }, [
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("div", { class: "pWvJNd" }, [
        makeNode("div", { attrs: { "data-container-id": "main-col" } }, ["10 sites\nHere are top web results"]),
      ]),
    ]),
  ]);
  const ackAsst = makeNode("div", { attrs: { "data-scope-id": "turn" } }, [
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("div", { class: "pWvJNd" }, [
        makeNode("div", { attrs: { "data-container-id": "main-col" } }, ["[ZS-ACK] Ready to assist."]),
      ]),
    ]),
  ]);
  const toolAsst = makeNode("div", { attrs: { "data-scope-id": "turn" } }, [
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("div", { class: "pWvJNd" }, [
        makeNode("div", { attrs: { "data-container-id": "main-col" } }, ['{"command":"list_commands","params":{"server":"vscode"}}']),
      ]),
    ]),
  ]);
  const helpers = {
    isUserItem: P.isUserItem,
    isAssistantItem: P.isAssistantItem,
    classifyText: P.classifyText,
    itemText: P.itemText,
    hasValidToolCall: (t) => /"command"\s*:\s*"list_commands"/.test(t || ""),
  };
  ok(
    "F7: verifySessionSignal rejects echo/refusal/web-search and accepts [ZS-ACK] or valid tool call",
    P.verifySessionSignal([sysTurnUser, echoOnlyAsst], helpers) === false
    && P.verifySessionSignal([sysTurnUser, refusalAsst], helpers) === false
    && P.verifySessionSignal([sysTurnUser, webSearchAsst], helpers) === false
    && P.verifySessionSignal([sysTurnUser, ackAsst], helpers) === true
    && P.verifySessionSignal([sysTurnUser, toolAsst], helpers) === true
  );

  // 11. F6: Two-phase mtid minting (SPA + pagehide reload + consumePendingTurn + resetSession + circuit breakers).
  global.sessionStorage.clear();
  global.localStorage.clear();
  docRoot.childNodes = [mainCol];
  textarea.value = "";
  carbonChecked = false;
  radioHydro.setAttribute("aria-checked", "true");
  radioCarbon.setAttribute("aria-checked", "false");
  global.window.location.pathname = "/ai";
  global.window.location.search = "";
  ok("F6: needsMtidMint is true without mtid=", P.needsMtidMint() === true);

  let turn0TextSent = "";
  sendBtn.click = () => {
    turn0TextSent = textarea.value;
    textarea.value = "";
    setTimeout(() => {
      global.window.location.pathname = "/search";
      global.window.location.search = "?udm=50&mtid=spa-mint-1";
    }, 20);
  };
  const spaMint = await P.startTwoPhaseTurn({
    kind: "interactive",
    prompt: "Turn 1 sys prompt",
    modelPreset: "4 Carbon",
  });
  ok(
    "F6 SPA mint: selects 4 Carbon before Turn 0, sends Hello, resolves mtid without reload",
    spaMint.ok === true
    && spaMint.navigated === false
    && spaMint.mtid === "spa-mint-1"
    && turn0TextSent === "Hello"
    && carbonChecked === true
    && P.needsMtidMint() === false
  );

  // Reload path: pagehide fires before mtid settles, then consumePendingTurn runs on /search?udm=50&mtid=rel-mint-2.
  global.window.location.pathname = "/ai";
  global.window.location.search = "";
  sendBtn.click = () => {
    textarea.value = "";
    setTimeout(() => {
      global.window.dispatchEvent({ type: "pagehide" });
    }, 10);
  };
  const navMint = await P.startTwoPhaseTurn({
    kind: "subagent",
    subagentMsg: { subagentId: "sa-mint-2", task: "Do work" },
    combinedPrompt: "Combined turn 1 prompt",
  });
  ok(
    "F6 reload mint: returns navigated=true and leaves pending turn in sessionStorage",
    navMint.ok === true && navMint.navigated === true && Boolean(global.sessionStorage.getItem("zs_aimode_pending_turn"))
  );
  global.window.location.pathname = "/search";
  global.window.location.search = "?udm=50&mtid=rel-mint-2";
  const consumed = P.consumePendingTurn();
  const consumedAgain = P.consumePendingTurn();
  ok(
    "F6 consumePendingTurn: resumes pending subagent turn once and clears sessionStorage",
    consumed && !consumed.expired && consumed.mtid === "rel-mint-2"
    && consumed.combinedPrompt === "Combined turn 1 prompt"
    && consumedAgain === null
  );

  // Expired pending turn detection.
  global.sessionStorage.setItem("zs_aimode_pending_turn", JSON.stringify({
    kind: "subagent",
    subagentMsg: { subagentId: "sa-exp-1" },
    createdAt: Date.now() - 120000,
    expiresAt: Date.now() - 1000,
  }));
  const expPending = P.consumePendingTurn();
  ok(
    "F6 consumePendingTurn: expired TTL yields expired=true with errorCode=mtid_expired",
    Boolean(expPending) && expPending.expired === true && expPending.errorCode === "mtid_expired"
  );

  // resetSession clears mtid check & storage.
  global.localStorage.clear();
  global.window.location.search = "?udm=50&mtid=stay-1";
  const stayResetBtn = makeNode("button", {
    attrs: { "aria-label": "New thread" },
    onClick: () => { docRoot.childNodes = [mainCol, stayResetBtn]; },
  });
  docRoot.appendChild(stayResetBtn);
  const resetFail = await P.resetSession({ temporary: false });
  stayResetBtn.click = () => {
    docRoot.childNodes = [mainCol, stayResetBtn];
    global.window.location.search = "";
  };
  const resetClear = await P.resetSession({ temporary: false });
  ok(
    "F6 resetSession: fails cleanly if mtid remains and succeeds once mtid clears",
    resetFail.ok === false && resetFail.error === "mtid did not clear" && resetClear.ok === true
  );

  // Circuit breaker: /sorry 180s cooldown & 429 120s cooldown.
  global.localStorage.clear();
  global.window.location.pathname = "/sorry/index";
  const sorryRes = await P.startTwoPhaseTurn({ kind: "interactive", prompt: "x" });
  global.window.location.pathname = "/ai";
  const afterSorry = await P.startTwoPhaseTurn({ kind: "interactive", prompt: "x" });
  ok(
    "F6 circuit breaker: /sorry trips 180s captcha_sorry cooldown",
    sorryRes.ok === false && sorryRes.errorCode === "captcha_sorry"
    && afterSorry.ok === false && afterSorry.errorCode === "captcha_sorry"
  );

  // 12. F5: CSP-safe observers (zero inline <script> injection, buffered prior-turn ignore, 413/429/refusal/mtid_expired/empty_reply/200).
  ok(
    "F5 CSP safety: aimode.js never creates <script> elements",
    !/createElement\s*\(\s*['"]script['"]/i.test(aimodeSrc)
  );
  global.localStorage.clear();
  global.window.location.pathname = "/search";
  global.window.location.search = "?udm=50&mtid=obs-1";
  docRoot.childNodes = [mainCol];
  // Pre-existing buffered 413 entry from a prior turn must be ignored.
  perfEntries = [{ name: "https://www.google.com/async/folif?q=old", startTime: global.performance.now() - 2000, responseStatus: 413 }];
  let wakeCount = 0;
  let disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  ok("F5: prior-turn buffered 413 entry does not poison new turn", P.getTurnSignal().fastFailed === false);

  const activePerf = perfObserverInstances[perfObserverInstances.length - 1];
  activePerf.emit([{ name: "https://www.google.com/async/folif?q=big", startTime: global.performance.now() + 10, responseStatus: 413 }]);
  const sig413 = P.getTurnSignal();
  ok(
    "F5: /async/folif HTTP 413 fast-fails with http_413_too_long and wakes observer",
    sig413.fastFailed === true && sig413.errorCode === "http_413_too_long" && wakeCount > 0
  );
  disconnectObs();

  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  const activePerf429 = perfObserverInstances[perfObserverInstances.length - 1];
  activePerf429.emit([{ name: "https://www.google.com/async/folif?q=rate", startTime: global.performance.now() + 20, responseStatus: 429 }]);
  const sig429 = P.getTurnSignal();
  const breakerAfter429 = await P.startTwoPhaseTurn({ kind: "interactive", prompt: "blocked" });
  ok(
    "F5+F6: /async/folif HTTP 429 fast-fails http_429_rate_limit and trips 120s breaker",
    sig429.errorCode === "http_429_rate_limit" && breakerAfter429.ok === false && breakerAfter429.errorCode === "http_429_rate_limit"
  );
  disconnectObs();
  global.localStorage.clear();

  // Mid-turn mtid loss fast-fails mtid_expired.
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  global.window.location.search = "";
  mutObserverInstances[mutObserverInstances.length - 1].trigger();
  ok("F5: mid-turn mtid loss fast-fails with mtid_expired", P.getTurnSignal().errorCode === "mtid_expired");
  disconnectObs();

  // Google refusal DOM fast-fails google_refusal.
  global.window.location.search = "?udm=50&mtid=obs-refusal";
  const obsRoot = makeNode("div", { attrs: { "data-xid": "aim-mars-turn-root" } }, []);
  docRoot.childNodes = [mainCol, obsRoot];
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  obsRoot.appendChild(makeNode("div", { class: "tonYlb" }, [
    makeNode("div", { class: "ilZyRc" }, ["Prompt"]),
    makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "ref-1" } }, [
      makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        makeNode("div", { class: "pWvJNd" }, [
          makeNode("div", { attrs: { "data-container-id": "main-col" } }, [
            "It looks like there's no response available for this search. Try asking something else.",
          ]),
        ]),
      ]),
    ]),
  ]));
  mutObserverInstances[mutObserverInstances.length - 1].trigger();
  ok("F5: Google refusal text fast-fails with google_refusal", P.getTurnSignal().errorCode === "google_refusal");
  disconnectObs();

  // 200 + settled UI + empty reply -> empty_reply.
  obsRoot.childNodes = [];
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  obsRoot.appendChild(makeNode("div", { class: "tonYlb" }, [
    makeNode("div", { class: "ilZyRc" }, ["Prompt"]),
    makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "emp-1" } }, [
      makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        makeNode("div", { class: "pWvJNd" }, [
          makeNode("div", { attrs: { "data-container-id": "main-col" } }, [
            makeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
              makeNode("button", { attrs: { "aria-label": "Good response" } }, []),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]));
  perfObserverInstances[perfObserverInstances.length - 1].emit([
    { name: "https://www.google.com/async/folif?q=emp", startTime: global.performance.now() + 30, responseStatus: 200 },
  ]);
  ok("F5: HTTP 200 + settled UI with empty reply fast-fails with empty_reply", P.getTurnSignal().errorCode === "empty_reply");
  disconnectObs();

  // 200 + settled UI + reply text -> complete.
  obsRoot.childNodes = [];
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  obsRoot.appendChild(makeNode("div", { class: "tonYlb" }, [
    makeNode("div", { class: "ilZyRc" }, ["Prompt"]),
    makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "ok-1" } }, [
      makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
        makeNode("div", { class: "pWvJNd" }, [
          makeNode("div", { attrs: { "data-container-id": "main-col" } }, [
            makeNode("div", { class: "Y3BBE" }, ["Final answer"]),
            makeNode("div", { attrs: { "data-xid": "Gd7Hsc" } }, [
              makeNode("button", { attrs: { "aria-label": "Good response" } }, []),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]));
  perfObserverInstances[perfObserverInstances.length - 1].emit([
    { name: "https://www.google.com/async/folif?q=ok", startTime: global.performance.now() + 40, responseStatus: 200 },
  ]);
  ok(
    "F5: HTTP 200 + settled UI with text marks turn complete",
    P.getTurnSignal().status === "complete" && P.getTurnSignal().done === true
  );
  disconnectObs();

  // F6 exponential backoff progression (2000ms -> 4000ms) after consecutive failures.
  global.localStorage.clear();
  global.sessionStorage.clear();
  global.sessionStorage.setItem("zs_aimode_pending_turn", JSON.stringify({
    kind: "subagent",
    subagentMsg: { subagentId: "sa-bo-1" },
    expiresAt: Date.now() - 10,
  }));
  P.consumePendingTurn();
  const bo1 = JSON.parse(global.localStorage.getItem("zs_aimode_circuit_breaker") || "{}");
  global.sessionStorage.setItem("zs_aimode_pending_turn", JSON.stringify({
    kind: "subagent",
    subagentMsg: { subagentId: "sa-bo-2" },
    expiresAt: Date.now() - 10,
  }));
  P.consumePendingTurn();
  const bo2 = JSON.parse(global.localStorage.getItem("zs_aimode_circuit_breaker") || "{}");
  const blockedBackoff = await P.startTwoPhaseTurn({ kind: "interactive", prompt: "x" });
  ok(
    "F6 exponential backoff: consecutive failures double backoff (2s -> 4s) and block immediate Turn 0",
    bo1.consecutiveFailures === 1 && bo2.consecutiveFailures === 2
    && (bo2.nextAllowedAt - bo1.nextAllowedAt) >= 1500
    && blockedBackoff.ok === false && blockedBackoff.fastFailed === true
  );

  // F5 same-world fetch wrapper catches /async/folif 413 when PerformanceObserver is absent.
  global.localStorage.clear();
  global.window.location.search = "?udm=50&mtid=fetch-1";
  global.fetch = async () => ({ status: 413, clone: () => ({ text: async () => "too long" }) });
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  await global.fetch("https://www.google.com/async/folif?q=huge");
  ok(
    "F5 same-world fetch hook: detects /async/folif 413 without <script> injection",
    P.getTurnSignal().errorCode === "http_413_too_long" && P.getTurnSignal().fastFailed === true
  );
  disconnectObs();
  ok(
    "F5 observer disconnect resets _turnSignal so subsequent turns are never poisoned",
    P.getTurnSignal().fastFailed === false && P.getTurnSignal().errorCode === "" && P.getTurnSignal().status === "idle"
  );

  // F5 HTTP 200 without [data-xid="Gd7Hsc"] marks done=true with httpStatus=200 so waitForResponse fast-fails after 500ms.
  obsRoot.childNodes = [];
  global.window.location.search = "?udm=50&mtid=obs-200-nogdh";
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  perfObserverInstances[perfObserverInstances.length - 1].emit([
    { name: "https://www.google.com/async/folif?q=nogdh", startTime: global.performance.now() + 50, responseStatus: 200 },
  ]);
  const sig200NoGdh = P.getTurnSignal();
  ok(
    "F5: HTTP 200 /async/folif without Gd7Hsc marks done=true and httpStatus=200",
    sig200NoGdh.done === true && sig200NoGdh.httpStatus === 200 && sig200NoGdh.completedAt > 0 && sig200NoGdh.status !== "complete"
  );
  disconnectObs();

  // F6 startTwoPhaseTurn fast-fails immediately on non-429 /async/folif errors (e.g., captcha_sorry).
  global.localStorage.clear();
  global.sessionStorage.clear();
  global.window.location.pathname = "/ai";
  global.window.location.search = "";
  docRoot.childNodes = [mainCol];
  global.fetch = async () => ({ status: 403, clone: () => ({ text: async () => "captcha verification required" }) });
  sendBtn.click = () => {
    textarea.value = "";
    global.fetch("https://www.google.com/async/folif?q=Hello");
  };
  const turn0T0 = Date.now();
  const turn0Captcha = await P.startTwoPhaseTurn({ kind: "subagent", subagentMsg: { subagentId: "sa-t0-cap" }, combinedPrompt: "x" });
  const turn0Elapsed = Date.now() - turn0T0;
  ok(
    "F6 startTwoPhaseTurn: fast-fails captcha_sorry immediately instead of waiting 15s for mtid_expired",
    turn0Captcha.ok === false && turn0Captcha.errorCode === "captcha_sorry" && turn0Captcha.fastFailed === true && turn0Elapsed < 3000
  );

  // Minor Finding 4: scanError ignores temporary-thread 'Your history wasn't deleted' snackbar while catching real errors.
  global.localStorage.clear();
  global.window.location.pathname = "/search";
  global.window.location.search = "?udm=50&mtid=scan-err-1";
  const tempSnackbar = makeNode("g-snackbar", {}, [
    makeNode("div", { attrs: { "aria-live": "polite" } }, ["Something went wrong. Your history wasn't deleted."]),
  ]);
  const realSnackbar = makeNode("g-snackbar", {}, [
    makeNode("div", { attrs: { "aria-live": "polite" } }, ["Something went wrong. Please try again later."]),
  ]);
  docRoot.childNodes = [mainCol, tempSnackbar];
  ok("Minor: scanError ignores temporary-thread 'Your history wasn't deleted' snackbar", P.scanError() === null);
  docRoot.childNodes = [mainCol, realSnackbar];
  ok("Minor: scanError still detects genuine error snackbars", typeof P.scanError() === "string" && P.scanError().includes("Something went wrong"));

  // M2-R2-2: Uphzyf nested userEl hover camouflage is never stripped by onResetDecoration(asstEl) or onCamouflage(asstEl).
  global.localStorage.clear();
  global.sessionStorage.clear();
  global.window.location.pathname = "/search";
  global.window.location.search = "?udm=50&mtid=r2-2-uphz";
  const r2HoverWrap = makeNode("div", {
    class: "ilZyRc hzIy R7mRQb",
    attrs: { "aria-hidden": "true" },
  }, [makeNode("span", {}, ["Hover duplicate"])]);
  const r2UserBubble = makeNode("div", { class: "ilZyRc R7mRQb" }, [
    makeNode("h2", { class: "iMqumd" }, ["You said: Output of 'list_commands': ok"]),
  ]);
  const r2AsstTurn = makeNode("div", { attrs: { "data-scope-id": "turn", jsuid: "r2-t1" } }, [
    r2UserBubble,
    makeNode("div", { attrs: { "data-subtree": "aimc" } }, [
      makeNode("div", { class: "pWvJNd" }, [
        makeNode("div", { attrs: { "data-container-id": "main-col" } }, ["Done."]),
      ]),
    ]),
  ]);
  const r2Group = makeNode("div", { class: "tonYlb Uphzyf" }, [r2HoverWrap, r2AsstTurn]);
  const r2Root = makeNode("div", { attrs: { "data-xid": "aim-mars-turn-root" } }, [r2Group]);
  docRoot.childNodes = [mainCol, r2Root];
  P.syncCamouflage();
  const camoBefore = r2HoverWrap.getAttribute("data-zs-camouflage") === "1" && r2HoverWrap.classList.contains("zs-tool-hide");
  P.onResetDecoration(r2AsstTurn);
  P.onCamouflage(r2AsstTurn);
  const camoAfterAsstReset = r2HoverWrap.getAttribute("data-zs-camouflage") === "1"
    && r2HoverWrap.classList.contains("zs-tool-hide")
    && r2HoverWrap.classList.contains("zs-hidden");
  P.onResetDecoration(r2UserBubble);
  const camoClearedByUserReset = !r2HoverWrap.classList.contains("zs-tool-hide")
    && !r2HoverWrap.classList.contains("zs-hidden")
    && r2HoverWrap.getAttribute("data-zs-camouflage") === null;
  ok(
    "M2-R2-2: onResetDecoration(asstEl) preserves Uphzyf hover camouflage while onResetDecoration(userEl) clears it",
    camoBefore && camoAfterAsstReset && camoClearedByUserReset
  );

  // M2-R2-1: EMPTY_GRACE_MS >= 2500 and streaming fetch HTTP 200 defers done/completedAt until stream drains.
  ok("M2-R2-1: timings.EMPTY_GRACE_MS >= 2500", Number(P.timings && P.timings.EMPTY_GRACE_MS) >= 2500);
  docRoot.childNodes = [mainCol];
  global.window.location.search = "?udm=50&mtid=r2-1-stream";
  global.fetch = async () => ({
    status: 200,
    clone: () => ({
      text: () => new Promise((resolve) => setTimeout(() => resolve("ok"), 120)),
    }),
  });
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  await global.fetch("https://www.google.com/async/folif?q=stream");
  const sigAtHeaders = P.getTurnSignal();
  await new Promise((resolve) => setTimeout(resolve, 160));
  const sigAfterStream = P.getTurnSignal();
  ok(
    "M2-R2-1: streaming fetch HTTP 200 defers done/completedAt until stream body completes",
    sigAtHeaders.done === false && sigAtHeaders.completedAt === 0
    && sigAfterStream.done === true && sigAfterStream.httpStatus === 200 && sigAfterStream.fastFailed === false
  );
  disconnectObs();

  // M2-R2-3: XHR HTTP 200 refusal during Turn 0 fast-fails google_refusal immediately, and duplicate Perf 200 cannot overwrite it.
  global.localStorage.clear();
  global.sessionStorage.clear();
  global.window.location.pathname = "/ai";
  global.window.location.search = "";
  docRoot.childNodes = [mainCol];
  sendBtn.click = () => {
    textarea.value = "";
    const xhr = new global.XMLHttpRequest();
    xhr.open("GET", "https://www.google.com/async/folif?q=Hello");
    xhr.send();
    xhr.dispatchLoadend(200, "It looks like there's no response available for this search. Try again.");
  };
  const xhrT0 = Date.now();
  const turn0Refusal = await P.startTwoPhaseTurn({ kind: "subagent", subagentMsg: { subagentId: "sa-t0-ref" }, combinedPrompt: "x" });
  const xhrElapsed = Date.now() - xhrT0;
  ok(
    "M2-R2-3: Turn 0 XHR HTTP 200 refusal fast-fails google_refusal immediately (<3s)",
    turn0Refusal.ok === false && turn0Refusal.errorCode === "google_refusal" && turn0Refusal.fastFailed === true && xhrElapsed < 3000
  );

  // M2-R2-3: duplicate PerformanceObserver 200 does not overwrite fastFailed google_refusal, and fetch 200 refusal works while 200 prose never false-trips breakers.
  global.window.location.pathname = "/search";
  global.window.location.search = "?udm=50&mtid=r2-3-http200";
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  const xhrRef = new global.XMLHttpRequest();
  xhrRef.open("GET", "https://www.google.com/async/folif?q=xhr-ref");
  xhrRef.send();
  xhrRef.dispatchLoadend(200, "It looks like there's no response available for this search.");
  perfObserverInstances[perfObserverInstances.length - 1].emit([
    { name: "https://www.google.com/async/folif?q=xhr-ref", startTime: global.performance.now() + 60, responseStatus: 200 },
  ]);
  const sigAfterDupPerf = P.getTurnSignal();
  ok(
    "M2-R2-3: duplicate PerformanceObserver 200 does not clear XHR 200 google_refusal",
    sigAfterDupPerf.errorCode === "google_refusal" && sigAfterDupPerf.fastFailed === true && sigAfterDupPerf.status === "error"
  );
  disconnectObs();

  global.fetch = async () => ({
    status: 200,
    clone: () => ({ text: async () => "It looks like there's no response available for this search." }),
  });
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  await global.fetch("https://www.google.com/async/folif?q=fetch-ref");
  await new Promise((resolve) => setTimeout(resolve, 20));
  ok(
    "M2-R2-3: fetch HTTP 200 refusal fast-fails google_refusal after stream drains",
    P.getTurnSignal().errorCode === "google_refusal" && P.getTurnSignal().fastFailed === true
  );
  disconnectObs();

  global.fetch = async () => ({
    status: 200,
    clone: () => ({ text: async () => "HTTP 429 rate limit, 413 character limit, captcha explanation in prose." }),
  });
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  await global.fetch("https://www.google.com/async/folif?q=prose-200");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const sigProse200 = P.getTurnSignal();
  const breakerAfterProse = await P.startTwoPhaseTurn({ kind: "interactive", prompt: "ok" });
  ok(
    "M2-R2-3: HTTP 200 prose mentioning 413/429/rate limit/captcha never false-fails or trips breakers",
    sigProse200.fastFailed === false && sigProse200.errorCode === "" && sigProse200.done === true
    && breakerAfterProse.errorCode !== "http_429_rate_limit" && breakerAfterProse.errorCode !== "captcha_sorry"
  );
  disconnectObs();

  // M2-R2-3d: isTooLongMsg rejects normal DOM prose containing 413/character limit/context limit while keeping inline errors & non-200 TOO_LONG_RE.
  ok(
    "M2-R2-3d: isTooLongMsg rejects short HTTP prose mentioning 413/character limit/context limit",
    P.isTooLongMsg("Explanation: HTTP 429 rate limit, 413 character limit, too long, captcha are common status topics.") === false
    && P.isTooLongMsg("413 Request Entity Too Large exceeds the context limit.") === false
    && P.isTooLongMsg("That message is too long. Try shortening it.") === true
    && P.isTooLongMsg("This conversation is too long.") === true
    && P.isTooLongMsg("Error 413 (Request Entity Too Large)") === true
  );
  global.localStorage.clear();
  global.window.location.pathname = "/search";
  global.window.location.search = "?udm=50&mtid=r2-3d-non200";
  disconnectObs = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  const xhrNon200 = new global.XMLHttpRequest();
  xhrNon200.open("GET", "https://www.google.com/async/folif?q=len400");
  xhrNon200.send();
  xhrNon200.dispatchLoadend(400, "character limit exceeded");
  ok(
    "M2-R2-3d: non-200 HTTP response with character limit still fast-fails http_413_too_long",
    P.getTurnSignal().fastFailed === true && P.getTurnSignal().errorCode === "http_413_too_long"
  );
  disconnectObs();

  // XHR-CROSS-TURN: stale Turn 1 XHR loadend completing after Turn 2 observer installs must not poison Turn 2.
  global.window.location.search = "?udm=50&mtid=xhr-cross-turn";
  let disconnectT1 = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  const xhrT1 = new global.XMLHttpRequest();
  xhrT1.open("GET", "https://www.google.com/async/folif?q=turn1");
  xhrT1.send();
  disconnectT1();

  let disconnectT2 = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  xhrT1.dispatchLoadend(200, "It looks like there's no response available for this search.");
  const sigAfterStaleXhr = P.getTurnSignal();
  const xhrT2 = new global.XMLHttpRequest();
  xhrT2.open("GET", "https://www.google.com/async/folif?q=turn2");
  xhrT2.send();
  xhrT2.dispatchLoadend(200, "Turn 2 ok");
  const sigAfterT2Xhr = P.getTurnSignal();
  ok(
    "XHR-CROSS-TURN: stale Turn 1 XHR loadend does not poison Turn 2 while Turn 2 XHR completes normally",
    sigAfterStaleXhr.fastFailed === false && sigAfterStaleXhr.errorCode === "" && sigAfterStaleXhr.status === "idle"
    && sigAfterT2Xhr.fastFailed === false && sigAfterT2Xhr.done === true && sigAfterT2Xhr.httpStatus === 200
  );
  disconnectT2();

  // FETCH-CROSS-TURN: stale Turn 1 fetch completing after Turn 2 observer installs must not poison Turn 2.
  global.window.location.search = "?udm=50&mtid=fetch-cross-turn";
  let resolveFetchT1 = null;
  global.fetch = (url) => {
    if (String(url).includes("q=fetch-turn1")) {
      return new Promise((resolve) => { resolveFetchT1 = resolve; });
    }
    return Promise.resolve({
      status: 200,
      clone: () => ({ text: async () => "Turn 2 fetch ok" }),
    });
  };
  let disconnectFetchT1 = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  const pendingFetchT1 = global.fetch("https://www.google.com/async/folif?q=fetch-turn1");
  disconnectFetchT1();

  let disconnectFetchT2 = P.installCompletionObserver({ expectMtid: true, onSignal: () => { wakeCount++; } });
  resolveFetchT1({
    status: 200,
    clone: () => ({ text: async () => "It looks like there's no response available for this search." }),
  });
  await pendingFetchT1;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const sigAfterStaleFetch = P.getTurnSignal();
  await global.fetch("https://www.google.com/async/folif?q=fetch-turn2");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const sigAfterT2Fetch = P.getTurnSignal();
  ok(
    "FETCH-CROSS-TURN: stale Turn 1 fetch does not poison Turn 2 while Turn 2 fetch completes normally",
    sigAfterStaleFetch.fastFailed === false && sigAfterStaleFetch.errorCode === "" && sigAfterStaleFetch.status === "idle"
    && sigAfterT2Fetch.fastFailed === false && sigAfterT2Fetch.done === true && sigAfterT2Fetch.httpStatus === 200
  );
  disconnectFetchT2();

  // isTooLongError preserves TOO_LONG_RE for error surfaces while isTooLongMsg keeps INLINE_TOO_LONG_RE.
  ok(
    "isTooLongError matches TOO_LONG_RE for error surfaces while isTooLongMsg rejects short prose",
    P.isTooLongError("Character limit exceeded") === true
    && P.isTooLongMsg("Character limit exceeded") === false
    && P.isTooLongError("That message is too long. Try shortening it.") === true
  );

  if (failed > 0) process.exit(1);
})();

