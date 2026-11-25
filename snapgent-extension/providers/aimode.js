// SPDX-License-Identifier: GPL-3.0-or-later
// providers/aimode.js - Google AI Mode (google.com/ai and google.com/search?udm=50).
// Exports the ZSProvider interface consumed by core/main.js.
// eslint-disable-next-line no-unused-vars
const ZSProvider = (() => {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let diag = () => { };
  let lockedEditor = null;

  const S = {
    turnRoot: 'div[data-xid="aim-mars-turn-root"]',
    turnGroup: 'div.tonYlb',
    userWrapper: 'div.ilZyRc',
    userHeading: 'h2.iMqumd, span[role="heading"][aria-level="2"]',
    asstSubtree: '[data-subtree="aimc"]',
    assistantTurn: '[data-scope-id="turn"]',
    reply: '[data-subtree="aimc"] [data-container-id="main-col"]',
    codeWrap: ".aiModeUiCodeBlock__Container",
    editor: 'div[role="main"] textarea.ITIRGe, textarea.ITIRGe, textarea[aria-label*="Ask anything" i], textarea[aria-label*="Tanyakan apa saja" i]',
    sendBtn: 'button[aria-label="Send"], button[aria-label="Kirim"]',
    stopBtn: 'button[aria-label="Stop"], button[aria-label="Berhenti"]',
    modelBtn: 'button[aria-haspopup="menu"]',
    newThreadBtn: 'button[aria-label="New thread"], button[aria-label="Rangkaian pesan baru"], a[aria-label*="Start new AI Mode" i], a[aria-label*="Mulai penelusuran Mode AI baru" i]',
    errorSurfaces: '[role="alert"], g-snackbar [aria-live="polite"]',
  };

  const ZS_PENDING_KEY = "zs_aimode_pending_turn";
  const ZS_TURN0_KEY = "zs_aimode_turn0_meta";
  const ZS_CB_KEY = "zs_aimode_circuit_breaker";
  const PENDING_TTL_MS = 90000;
  const TURN0_PRIMER = "Hello";

  const REFUSAL_RE = /it looks like there'?s no response available for this search/i;
  const TOO_LONG_RE = /that message is too long|try shortening it|\b413\b|request entity too large|character limit|context limit/i;
  const INLINE_TOO_LONG_RE = /that message is too long\.\s*try shortening it|this conversation is too long|error 413 \(request entity too large\)/i;
  const RATE_LIMIT_RE = /\b429\b|too many requests|rate[\s-]?limit|temporarily unavailable|try again later/i;

  const getSessionStore = () => {
    try { return typeof sessionStorage !== "undefined" ? sessionStorage : null; } catch { return null; }
  };
  const getLocalStore = () => {
    try {
      if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch { }
    return getSessionStore();
  };
  const readStorage = (store, key) => {
    if (!store || typeof store.getItem !== "function") return null;
    try {
      const raw = store.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const writeStorage = (store, key, val) => {
    if (!store || typeof store.setItem !== "function") return false;
    try {
      store.setItem(key, JSON.stringify(val));
      return true;
    } catch {
      return false;
    }
  };
  const removeStorage = (store, key) => {
    if (!store || typeof store.removeItem !== "function") return;
    try { store.removeItem(key); } catch { }
  };

  function getMtid(loc = typeof location !== "undefined" ? location : null) {
    if (!loc) return "";
    try {
      return String(new URLSearchParams(String(loc.search || "")).get("mtid") || "").trim();
    } catch {
      return "";
    }
  }

  function isSorryPage(loc = typeof location !== "undefined" ? location : null) {
    if (loc) {
      const host = String(loc.hostname || "").toLowerCase();
      const path = String(loc.pathname || "");
      if (host === "sorry.google.com" || /^\/sorry(?:\/|$)/i.test(path)) return true;
    }
    try {
      if (typeof document !== "undefined" && document.querySelector) {
        const cap = document.querySelector('form#captcha-form, iframe[src*="recaptcha"], #recaptcha, .g-recaptcha');
        if (cap && visible(cap)) return true;
      }
    } catch { }
    return false;
  }

  function readBreaker() {
    const data = readStorage(getLocalStore(), ZS_CB_KEY);
    if (!data || typeof data !== "object") {
      return { consecutiveFailures: 0, nextAllowedAt: 0, blockedUntil: 0, reason: "" };
    }
    return {
      consecutiveFailures: Number(data.consecutiveFailures || 0),
      nextAllowedAt: Number(data.nextAllowedAt || 0),
      blockedUntil: Number(data.blockedUntil || 0),
      reason: String(data.reason || ""),
    };
  }

  function clearBreaker() {
    removeStorage(getLocalStore(), ZS_CB_KEY);
  }

  function recordBreakerFailure(reason, now = Date.now()) {
    const prev = readBreaker();
    const consecutiveFailures = prev.consecutiveFailures + 1;
    const backoffMs = Math.min(2000 * Math.pow(2, consecutiveFailures - 1), 60000);
    let blockedUntil = prev.blockedUntil || 0;
    if (reason === "captcha_sorry") {
      blockedUntil = Math.max(blockedUntil, now + 180000);
    } else if (reason === "http_429_rate_limit") {
      blockedUntil = Math.max(blockedUntil, now + 120000);
    }
    const next = {
      consecutiveFailures,
      nextAllowedAt: now + backoffMs,
      blockedUntil,
      reason: String(reason || prev.reason || "mtid_expired"),
    };
    writeStorage(getLocalStore(), ZS_CB_KEY, next);
    return next;
  }

  function checkCircuitBreaker(now = Date.now()) {
    if (isSorryPage()) {
      recordBreakerFailure("captcha_sorry", now);
      return {
        ok: false,
        errorCode: "captcha_sorry",
        fastFailed: true,
        error: "Google /sorry CAPTCHA detected.",
      };
    }
    const cb = readBreaker();
    if (cb.blockedUntil > now) {
      return {
        ok: false,
        errorCode: cb.reason || "http_429_rate_limit",
        fastFailed: true,
        retryAfterMs: cb.blockedUntil - now,
        error: `Google AI Mode cooldown active (${cb.reason || "rate_limit"}, ${Math.ceil((cb.blockedUntil - now) / 1000)}s remaining).`,
      };
    }
    if (cb.nextAllowedAt > now) {
      return {
        ok: false,
        errorCode: cb.reason || "mtid_expired",
        fastFailed: true,
        retryAfterMs: cb.nextAllowedAt - now,
        error: `Google AI Mode backoff active (${Math.ceil((cb.nextAllowedAt - now) / 1000)}s remaining).`,
      };
    }
    return { ok: true };
  }

  const timings = {
    GEN_IDLE_MS: 2500,
    REASON_IDLE_MS: 12000,
    WARMUP_MS: 60000,
    REASON_NOREPLY_MS: 120000,
    STABLE_MS: 10000,
    RESPONSE_TIMEOUT_MS: 300000,
    EMPTY_GRACE_MS: 2500,
  };

  function isSupportedPage(loc = typeof location !== "undefined" ? location : null) {
    if (!loc) return false;
    const p = String(loc.pathname || "");
    if (/^\/ai(?:mode)?\/?$/i.test(p)) return true;
    if (p === "/search") {
      try {
        return new URLSearchParams(String(loc.search || "")).get("udm") === "50";
      } catch {
        return false;
      }
    }
    return false;
  }

  const visible = (el) => {
    if (!el) return false;
    if (el.isConnected === false) return false;
    if (typeof el.getClientRects === "function") return el.getClientRects().length > 0;
    return el.offsetParent !== null;
  };

  const isAriaHidden = (el, stopAt) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return true;
      if (cur.classList && cur.classList.contains("hzIy")) return true;
      if (stopAt && cur === stopAt) break;
      cur = cur.parentElement;
    }
    return false;
  };

  const insideAssistantBody = (el, stopAt) => {
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== stopAt) {
      if (cur.matches && cur.matches('[data-subtree="aimc"], .pWvJNd, [data-container-id="main-col"]')) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const userNodeForGroup = (grp) => {
    if (!grp) return null;
    const wrappers = grp.querySelectorAll ? [...grp.querySelectorAll("div.ilZyRc")] : [];
    const candidates = wrappers.filter((el) => !insideAssistantBody(el, grp) && !isAriaHidden(el, grp));
    if (candidates.length) {
      const hasHeading = (el) => !!(el.querySelector && (
        el.querySelector("h2.iMqumd") ||
        el.querySelector('span[role="heading"][aria-level="2"]') ||
        el.querySelector('[jsname="y5v2y"]') ||
        el.querySelector(".VndcI")
      ));
      return (
        candidates.find((el) => visible(el) && hasHeading(el)) ||
        candidates.find((el) => hasHeading(el)) ||
        candidates.find((el) => visible(el)) ||
        candidates[0]
      );
    }
    if (grp.querySelectorAll) {
      for (const h of grp.querySelectorAll('h2.iMqumd, span[role="heading"][aria-level="2"], [jsname="y5v2y"], .VndcI')) {
        if (!insideAssistantBody(h, grp) && !isAriaHidden(h, grp)) {
          const wrap = (h.closest && h.closest("div.ilZyRc")) || h.parentElement;
          if (wrap && wrap !== grp && !insideAssistantBody(wrap, grp) && !isAriaHidden(wrap, grp)) return wrap;
          return h;
        }
      }
    }
    const turn = grp.querySelector && grp.querySelector(S.assistantTurn);
    for (const ch of grp.children || []) {
      if (ch === turn) break;
      if (!isAriaHidden(ch, grp) && (!ch.querySelector || !ch.querySelector(S.assistantTurn))) return ch;
    }
    return null;
  };

  const hoverNodesForGroup = (grp, primaryUserEl) => {
    if (!grp || !grp.querySelectorAll) return [];
    const out = [];
    for (const el of grp.querySelectorAll("div.ilZyRc")) {
      if (el !== primaryUserEl && !(primaryUserEl && el.contains && el.contains(primaryUserEl)) && !insideAssistantBody(el, grp)) {
        out.push(el);
      }
    }
    return out;
  };

  const groupForItem = (item) => {
    if (!item) return null;
    if (item.closest) {
      const grp = item.closest("div.tonYlb");
      if (grp) return grp;
    }
    let cur = item.parentElement;
    while (cur && cur.nodeType === 1) {
      if (cur.classList && cur.classList.contains("tonYlb")) return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  const hasTurn0MetaForCurrentMtid = () => {
    const meta = readStorage(getSessionStore(), ZS_TURN0_KEY);
    if (!meta || typeof meta !== "object") return null;
    const curMtid = getMtid();
    if (!curMtid) return null;
    if (meta.mtid && meta.mtid !== curMtid) return null;
    if (!meta.mtid) {
      if (meta.createdAt && Date.now() - Number(meta.createdAt) > 180000) return null;
      writeStorage(getSessionStore(), ZS_TURN0_KEY, { ...meta, mtid: curMtid });
    }
    return meta;
  };

  const isInjectedFeedbackText = (txt) => {
    const t = String(txt || "");
    return /(^|\n)\s*Output of '[^']+':/.test(t) || t.includes("(System note:");
  };

  const isTurn0Group = (grp, indexInRoot) => {
    if (!grp) return false;
    if (grp.getAttribute && grp.getAttribute("data-zs-turn0") === "1") return true;
    if (indexInRoot !== 0) return false;
    const meta = hasTurn0MetaForCurrentMtid();
    if (!meta) return false;
    const userEl = userNodeForGroup(grp);
    if (!userEl) return false;
    const uTxt = readUserText(userEl).trim();
    if (!uTxt) return false;
    if (isInjectedFeedbackText(uTxt) || isSystemTurnText(uTxt)) return false;
    const primer = String(meta.primerText || TURN0_PRIMER).trim();
    return uTxt === primer;
  };

  const hideTurn0Group = (grp) => {
    if (!grp) return;
    try {
      if (grp.setAttribute) grp.setAttribute("data-zs-turn0", "1");
      if (grp.classList) grp.classList.add("zs-tool-hide");
      if (grp.querySelectorAll) {
        grp.querySelectorAll(`div.ilZyRc, ${S.assistantTurn}`).forEach((el) => {
          if (el.classList) el.classList.add("zs-tool-hide");
        });
      }
    } catch { }
  };

  function camouflageHoverNodes(grp, primaryUserEl) {
    for (const hoverEl of hoverNodesForGroup(grp, primaryUserEl)) {
      if (hoverEl.classList) hoverEl.classList.add("zs-tool-hide", "zs-hidden");
      if (hoverEl.setAttribute) hoverEl.setAttribute("data-zs-camouflage", "1");
    }
  }

  function onCamouflage(item) {
    if (!item || !isUserItem(item)) return;
    const grp = groupForItem(item);
    if (!grp) return;
    camouflageHoverNodes(grp, item);
  }

  function onResetDecoration(item) {
    if (!item || !isUserItem(item)) return;
    const grp = groupForItem(item);
    if (!grp) return;
    for (const hoverEl of hoverNodesForGroup(grp, item)) {
      if (hoverEl.getAttribute && hoverEl.getAttribute("data-zs-camouflage") === "1") {
        if (hoverEl.classList) hoverEl.classList.remove("zs-tool-hide", "zs-hidden");
        if (hoverEl.removeAttribute) hoverEl.removeAttribute("data-zs-camouflage");
      }
    }
  }

  function syncCamouflage() {
    if (typeof document === "undefined" || !document.querySelectorAll) return;
    for (const root of document.querySelectorAll(S.turnRoot)) {
      const groups = [...(root.children || [])].filter(
        (ch) => ch && ch.querySelector && (ch.querySelector("div.ilZyRc") || ch.querySelector(S.assistantTurn))
      );
      groups.forEach((grp, idx) => {
        if (isTurn0Group(grp, idx)) {
          hideTurn0Group(grp);
          return;
        }
        const userEl = userNodeForGroup(grp);
        if (!userEl) return;
        const uTxt = readUserText(userEl);
        const shouldHide =
          (userEl.classList && userEl.classList.contains("zs-hidden")) ||
          isSystemTurnText(uTxt) ||
          isInjectedFeedbackText(uTxt);
        if (shouldHide) {
          camouflageHoverNodes(grp, userEl);
        }
      });
    }
  }

  function allItems() {
    syncCamouflage();
    const out = [];
    const seen = new Set();
    const push = (el) => {
      if (el && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };
    for (const root of document.querySelectorAll(S.turnRoot)) {
      const groups = [...(root.children || [])].filter(
        (ch) => ch && ch.querySelector && (ch.querySelector("div.ilZyRc") || ch.querySelector(S.assistantTurn))
      );
      if (groups.length) {
        for (let idx = 0; idx < groups.length; idx++) {
          const grp = groups[idx];
          if (isTurn0Group(grp, idx)) {
            hideTurn0Group(grp);
            continue;
          }
          const userEl = userNodeForGroup(grp);
          if (userEl) push(userEl);
          const asstEl = grp.querySelector(S.assistantTurn);
          if (asstEl) push(asstEl);
        }
      } else {
        const users = (root.querySelectorAll ? [...root.querySelectorAll("div.ilZyRc")] : [])
          .filter((el) => !insideAssistantBody(el, root) && !isAriaHidden(el, root) && !(el.closest && el.closest('[data-zs-turn0="1"]')));
        const assts = (root.querySelectorAll ? [...root.querySelectorAll(S.assistantTurn)] : [])
          .filter((el) => !(el.closest && el.closest('[data-zs-turn0="1"]')));
        const maxLen = Math.max(users.length, assts.length);
        if (maxLen > 0) {
          for (let i = 0; i < maxLen; i++) {
            if (users[i]) push(users[i]);
            if (assts[i]) push(assts[i]);
          }
        } else {
          const fallbackUser = userNodeForGroup(root);
          if (fallbackUser) push(fallbackUser);
        }
      }
    }
    return out;
  }

  const isAssistantItem = (item) =>
    !!item && ((typeof item.matches === "function" && item.matches(S.assistantTurn)) ||
      (item.getAttribute && item.getAttribute("data-scope-id") === "turn"));
  const isUserItem = (item) => !!item && !isAssistantItem(item);

  const assistantItems = () => allItems().filter(isAssistantItem);
  const userItems = () => allItems().filter(isUserItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => userItems().length;
  const lastAssistant = () => {
    const items = assistantItems();
    return items.length ? items[items.length - 1] : null;
  };

  // Never fall back to [data-subtree="aimc"] itself: before main-col/.pWvJNd
  // mounts, [data-subtree="aimc"] contains only the screen-reader <h3> heading
  // ("AI Mode reply for <prompt>"), which echoes example commands from the system prompt.
  const replyBodyOf = (item) => {
    if (!item || !item.querySelector) return null;
    if (item.getAttribute && item.getAttribute("data-zs-turn0") === "1") return null;
    if (item.closest && item.closest('[data-zs-turn0="1"]')) return null;
    return item.querySelector(S.reply) || item.querySelector(".pWvJNd") || null;
  };

  const userTextNode = (item) => {
    if (!item || !item.querySelector) return item;
    return (
      item.querySelector("h2.iMqumd") ||
      item.querySelector('span[role="heading"][aria-level="2"]') ||
      item.querySelector('[jsname="y5v2y"]') ||
      item.querySelector('span[role="heading"].VndcI') ||
      item.querySelector(".VndcI") ||
      item
    );
  };

  const SKIP_SEL = [
    ".zs-chip",
    "h3[data-ignore-copy]",
    "h3.iMqumd",
    "[data-xid='Gd7Hsc']",
    ".iMHp6c",
    ".DBd2Wb",
    ".tHaXU",
    ".LGKDTe",
    ".l1LGWd",
    "[role='tooltip']",
    "button",
    "[role='button']",
    "[aria-hidden='true']",
    ".cdk-visually-hidden",
    "[aria-label*='Copy' i]",
    "[aria-label*='Salin' i]",
    "[aria-label*='Related' i]",
    "[aria-label*='Skip to' i]",
  ].join(", ");

  const ASST_SKIP_SEL = [
    SKIP_SEL,
    "div.ilZyRc",
    "h2.iMqumd",
    "h2[data-ignore-copy]",
    "h3.iMqumd",
    "h3[data-ignore-copy]",
    '[data-zs-turn0="1"]',
  ].join(", ");

  const BLOCK_TAGS = /^(?:P|DIV|PRE|LI|UL|OL|BLOCKQUOTE|H[1-6]|TABLE|TR|SECTION|ARTICLE|HR)$/;
  function textWithout(root, excludeSel, baseSkip = SKIP_SEL) {
    if (!root) return "";
    const skip = excludeSel ? `${baseSkip}, ${excludeSel}` : baseSkip;
    let out = "";
    const breakLine = () => { if (out && !out.endsWith("\n")) out += "\n"; };
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue || ""; return; }
      if (n.nodeType !== 1) return;
      if (n.matches && n.matches(skip)) return;
      if (n.classList && n.classList.contains("aiModeUiCodeBlock__Container")) {
        const pre = n.querySelector && n.querySelector("pre");
        if (pre) {
          breakLine();
          out += pre.textContent || "";
          breakLine();
          return;
        }
      }
      if (n.tagName === "BR") { out += "\n"; return; }
      const isBlock = BLOCK_TAGS.test(n.tagName);
      if (isBlock) breakLine();
      for (const c of n.childNodes || []) walk(c);
      if (isBlock) breakLine();
    };
    walk(root);
    return out;
  }

  function readUserText(item, excludeSel) {
    if (!item) return "";
    const node = userTextNode(item);
    let txt = textWithout(node, excludeSel, SKIP_SEL);
    if (node && node.tagName === "H2") {
      txt = txt.replace(/^\s*(?:You said|Anda berkata)\s*:\s*/i, "");
    }
    return txt.trim();
  }

  const itemText = (item) => {
    if (!item) return "";
    if (isAssistantItem(item)) return textWithout(replyBodyOf(item), null, ASST_SKIP_SEL);
    return readUserText(item);
  };
  const classifyText = (item, excludeSel) => {
    if (!item) return "";
    if (isAssistantItem(item)) return textWithout(replyBodyOf(item), excludeSel, ASST_SKIP_SEL);
    return readUserText(item, excludeSel);
  };

  function getEditor() {
    if (lockedEditor && lockedEditor.isConnected && !lockedEditor.closest("#zs-root") && visible(lockedEditor)) {
      return lockedEditor;
    }
    for (const sel of [
      'div[role="main"] textarea.ITIRGe',
      "textarea.ITIRGe",
      'textarea[aria-label*="Ask anything" i]',
      'textarea[aria-label*="Tanyakan apa saja" i]',
    ]) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.closest("#zs-root") && visible(el)) return el;
      }
    }
    return null;
  }

  const editorText = () => {
    const ed = getEditor();
    return ed ? (ed.value || "") : "";
  };
  const chatIsEmpty = () => assistantCount() === 0 && userCount() === 0;
  const isFreshChat = () => chatIsEmpty() && !!getEditor();

  function findComposerCard() {
    const ed = getEditor();
    if (!ed) return null;
    if (ed.closest) {
      const ag = ed.closest(".AgWCw");
      if (ag) return ag;
    }
    for (let el = ed.parentElement, i = 0; el && el !== document.body && i < 8; el = el.parentElement, i++) {
      if (el.classList && el.classList.contains("AgWCw")) return el;
      const hasBgOrTrail = el.querySelector && (
        el.querySelector(".G8GJkb, .wYOqBc, .xm5Wye")
        || el.querySelector(S.sendBtn)
        || el.querySelector(S.stopBtn)
      );
      if (hasBgOrTrail && el.querySelector(S.modelBtn)) {
        const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
        if (!rect || rect.height < 260) return el;
      }
    }
    return (ed.closest && (ed.closest('[role="presentation"]') && ed.closest('[role="presentation"]').parentElement)) || ed.parentElement;
  }

  const composerFrame = () => findComposerCard();
  const coverTarget = () => findComposerCard() || getEditor();
  const coverBg = () => {
    try {
      const card = findComposerCard();
      const layer = (card && card.querySelector(".G8GJkb")) || document.querySelector(".AgWCw .G8GJkb, .G8GJkb");
      if (layer && typeof getComputedStyle === "function") {
        const bg = getComputedStyle(layer).backgroundColor;
        if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") return bg;
      }
    } catch { }
    return "";
  };
  function barMount() {
    let card = findComposerCard();
    if (!card || !card.parentElement) return null;
    if (typeof getComputedStyle === "function") {
      for (let step = 0; step < 2 && card && card.parentElement && card.parentElement !== document.body; step++) {
        const pStyle = getComputedStyle(card.parentElement);
        const pDisp = pStyle.display || "";
        const pDir = pStyle.flexDirection || "";
        if (pDisp.includes("flex") && pDir !== "column" && pDir !== "column-reverse") {
          card = card.parentElement;
        } else {
          break;
        }
      }
      if (!card || !card.parentElement) return null;
      const finalStyle = getComputedStyle(card.parentElement);
      const finalDisp = finalStyle.display || "";
      const finalDir = finalStyle.flexDirection || "";
      if (finalDisp.includes("grid") || (finalDisp.includes("flex") && finalDir !== "column" && finalDir !== "column-reverse")) {
        return null;
      }
    }
    return { parent: card.parentElement, before: card };
  }

  const weakIds = new WeakMap();
  let nextTurnId = 0;
  function lastAssistantId() {
    const item = lastAssistant();
    if (!item) return null;
    if (item.dataset && item.dataset.ved) return item.dataset.ved;
    const jsuid = item.getAttribute && item.getAttribute("jsuid");
    if (jsuid) return jsuid;
    if (!weakIds.has(item)) weakIds.set(item, ++nextTurnId);
    return `aim-${weakIds.get(item)}`;
  }

  const streamLen = (item) => {
    const target = item === undefined ? lastAssistant() : item;
    return target ? textWithout(replyBodyOf(target), ".zs-chip", ASST_SKIP_SEL).length : 0;
  };

  let _sampledItem = null;
  let _sampledLen = 0;
  let _grewAt = 0;
  function sampleStream() {
    const item = lastAssistant();
    const len = streamLen(item);
    const now = Date.now();
    if (item !== _sampledItem || len < _sampledLen - 400) {
      _sampledItem = item;
      _sampledLen = len;
      _grewAt = now;
    } else if (len > _sampledLen) {
      _sampledLen = len;
      _grewAt = now;
    }
  }

  const stopButton = () => [...document.querySelectorAll(S.stopBtn)].find(visible) || null;
  const sendButton = () => {
    const candidates = [...document.querySelectorAll(S.sendBtn)].filter(
      (b) => visible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true"
    );
    return candidates[0] || null;
  };

  const isHardGenerating = () => !!stopButton();
  function isGenerating() {
    sampleStream();
    if (stopButton()) return true;
    const item = lastAssistant();
    const settledUi = !!(item && item.querySelector && item.querySelector('[data-xid="Gd7Hsc"] button[aria-label]'));
    const settleWindow = settledUi ? 450 : timings.GEN_IDLE_MS;
    return _sampledLen > 0 && Date.now() - _grewAt < settleWindow;
  }
  const isBusyNow = isGenerating;
  const isComplete = () => !isGenerating();

  function snapshot() {
    const item = lastAssistant();
    return { th: 0, rp: streamLen(item) };
  }

  function readAssistant() {
    const item = lastAssistant();
    if (!item) return { present: false, reply: "", thinking: "", item: null };
    return {
      present: true,
      reply: textWithout(replyBodyOf(item), ".zs-chip", ASST_SKIP_SEL).trim(),
      thinking: "",
      item,
    };
  }

  // System prompt framing and positive ACK verification for Google AI Mode.
  const AIMODE_FRAMING_DIRECTIVE =
    "IMPORTANT FOR GOOGLE AI MODE: Do NOT perform a web search or return web-search summaries/citations. " +
    "Act strictly as the snapgentV3 assistant. For tool use, output exactly one fenced JSON command block " +
    '({"command":"list_commands","params":{"server":"..."}}). If confirming readiness without a tool call, reply with [ZS-ACK].';

  function formatSystemPrompt(rawPrompt) {
    let text = String(rawPrompt || "");
    if (!text) return text;
    text = text.replace(/\u27e6ZS-SYS\u27e7/g, "[ZS-SYS]").replace(/\u27e6ZS-RE\u27e7/g, "[ZS-RE]");
    if (text.includes("[ZS-SYS]") && !text.includes(AIMODE_FRAMING_DIRECTIVE)) {
      text = text.replace(/(\[ZS-SYS\][^\n]*\n?)/, `$1${AIMODE_FRAMING_DIRECTIVE}\n`);
    }
    return text;
  }

  function isSystemTurnText(text) {
    const t = String(text || "");
    if (!t) return false;
    if (t.includes("[ZS-SYS]") || t.includes("[ZS-RE]")) return true;
    if (typeof ZS !== "undefined") {
      if (ZS.SYS_MARKER && t.includes(ZS.SYS_MARKER)) return true;
      if (ZS.RESEND_MARKER && t.includes(ZS.RESEND_MARKER)) return true;
      if (typeof ZS.isSystemPrompt === "function" && ZS.isSystemPrompt(t)) return true;
    }
    return false;
  }

  function isSystemTurn(item, text) {
    if (!item || !isUserItem(item)) return false;
    const t = typeof text === "string" ? text : itemText(item);
    return isSystemTurnText(t);
  }

  function isResendTurn(item, text) {
    if (!item || !isUserItem(item)) return false;
    const t = typeof text === "string" ? text : itemText(item);
    if (t.includes("[ZS-RE]")) return true;
    return typeof ZS !== "undefined" && Boolean(ZS.RESEND_MARKER && t.includes(ZS.RESEND_MARKER));
  }

  function hasPositiveAck(text) {
    const t = String(text || "");
    if (!t || REFUSAL_RE.test(t)) return false;
    return /\[ZS-ACK\]|\u27e6ZS-ACK\u27e7/i.test(t);
  }

  function verifySessionSignal(items, helpers = {}) {
    const list = Array.isArray(items) ? items : allItems();
    const _isUser = helpers.isUserItem || isUserItem;
    const _isAsst = helpers.isAssistantItem || isAssistantItem;
    const _classify = helpers.classifyText || classifyText;
    const _itemText = helpers.itemText || itemText;
    const _hasTool = helpers.hasValidToolCall || (() => false);
    let sawSys = false;
    for (const it of list) {
      if (!it) continue;
      if (it.getAttribute && it.getAttribute("data-zs-turn0") === "1") continue;
      if (it.closest && it.closest('[data-zs-turn0="1"]')) continue;
      if (_isUser(it)) {
        const uTxt = _classify(it, ".zs-chip");
        if (isInjectedFeedbackText(uTxt)) return true;
        if (isSystemTurn(it, uTxt)) sawSys = true;
        continue;
      }
      if (_isAsst(it) && sawSys) {
        const aTxt = _itemText(it);
        if (!aTxt || REFUSAL_RE.test(aTxt)) continue;
        if (hasPositiveAck(aTxt) || _hasTool(aTxt)) return true;
      }
    }
    return false;
  }

  // Off-tab completion and HTTP/DOM error observers (CSP-safe).
  let _turnSignal = {
    status: "idle",
    done: false,
    errorCode: "",
    fastFailed: false,
    error: "",
    httpStatus: null,
    folifUrl: "",
    completedAt: 0,
  };
  let _activeObserverCtx = null;
  let _activeOnSignal = null;

  function resetTurnSignal() {
    _turnSignal = {
      status: "idle",
      done: false,
      errorCode: "",
      fastFailed: false,
      error: "",
      httpStatus: null,
      folifUrl: "",
      completedAt: 0,
    };
  }

  function setTurnSignal(patch) {
    _turnSignal = { ..._turnSignal, ...(patch || {}) };
    if (typeof _activeOnSignal === "function") {
      try { _activeOnSignal({ ..._turnSignal }); } catch { }
    }
  }

  function getTurnSignal() {
    return { ..._turnSignal };
  }

  function handleFolifHttp(url, status, bodyText = "") {
    const st = Number(status || 0);
    const folifUrl = String(url || "");
    if (_turnSignal.status === "error" && _turnSignal.fastFailed) return;
    if (st === 413 || (st !== 200 && TOO_LONG_RE.test(bodyText))) {
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "http_413_too_long",
        fastFailed: true,
        httpStatus: st || 413,
        folifUrl,
        error: "Google AI Mode returned HTTP 413 (message too long).",
        completedAt: Date.now(),
      });
      return;
    }
    if (st === 429 || (st !== 200 && RATE_LIMIT_RE.test(bodyText))) {
      recordBreakerFailure("http_429_rate_limit");
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "http_429_rate_limit",
        fastFailed: true,
        httpStatus: st || 429,
        folifUrl,
        error: "Google AI Mode returned HTTP 429 (rate limited).",
        completedAt: Date.now(),
      });
      return;
    }
    if (isSorryPage() || /\/sorry\b/i.test(folifUrl) || (st !== 200 && /captcha/i.test(bodyText))) {
      recordBreakerFailure("captcha_sorry");
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "captcha_sorry",
        fastFailed: true,
        httpStatus: st || 403,
        folifUrl,
        error: "Google /sorry CAPTCHA detected.",
        completedAt: Date.now(),
      });
      return;
    }
    if (bodyText && REFUSAL_RE.test(bodyText)) {
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "google_refusal",
        fastFailed: true,
        httpStatus: st || 200,
        folifUrl,
        error: "Google AI Mode refused the prompt (no response available).",
        completedAt: Date.now(),
      });
      return;
    }
    if (st === 200) {
      setTurnSignal({
        done: true,
        httpStatus: 200,
        folifUrl,
        completedAt: Date.now(),
      });
      evaluateDomTurnState();
    } else if (st >= 500 || st === 403) {
      setTurnSignal({ httpStatus: st, folifUrl });
      evaluateDomTurnState();
    }
  }

  function evaluateDomTurnState() {
    syncCamouflage();
    if (!_activeObserverCtx) return;
    if (_turnSignal.status === "error" && _turnSignal.fastFailed) return;

    if (isSorryPage()) {
      recordBreakerFailure("captcha_sorry");
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "captcha_sorry",
        fastFailed: true,
        error: "Google /sorry CAPTCHA detected.",
        completedAt: Date.now(),
      });
      return;
    }

    if (_activeObserverCtx.expectMtid && !getMtid()) {
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "mtid_expired",
        fastFailed: true,
        error: "Google AI Mode mtid disappeared mid-turn.",
        completedAt: Date.now(),
      });
      return;
    }

    const errText = scanError();
    if (errText && errText !== "Google AI Mode input box is unavailable.") {
      if (TOO_LONG_RE.test(errText)) {
        setTurnSignal({
          status: "error",
          done: true,
          errorCode: "http_413_too_long",
          fastFailed: true,
          error: errText,
          completedAt: Date.now(),
        });
        return;
      }
      if (RATE_LIMIT_RE.test(errText)) {
        recordBreakerFailure("http_429_rate_limit");
        setTurnSignal({
          status: "error",
          done: true,
          errorCode: "http_429_rate_limit",
          fastFailed: true,
          error: errText,
          completedAt: Date.now(),
        });
        return;
      }
    }

    const item = lastAssistant();
    if (!item) return;
    const curId = lastAssistantId();
    const isNewTurn =
      item !== _activeObserverCtx.baselineItem ||
      assistantCount() > _activeObserverCtx.baseCount ||
      (_activeObserverCtx.baselineAssistantId != null && curId !== null && curId !== _activeObserverCtx.baselineAssistantId);
    if (!isNewTurn) return;

    const reply = textWithout(replyBodyOf(item), ".zs-chip", ASST_SKIP_SEL).trim();
    if (reply && REFUSAL_RE.test(reply)) {
      setTurnSignal({
        status: "error",
        done: true,
        errorCode: "google_refusal",
        fastFailed: true,
        error: reply.slice(0, 200),
        completedAt: Date.now(),
      });
      return;
    }

    const settledUi = !!(item.querySelector && item.querySelector('[data-xid="Gd7Hsc"] button[aria-label]'));
    const generating = !!stopButton();
    if (settledUi && !generating) {
      if (!reply && _turnSignal.httpStatus === 200) {
        setTurnSignal({
          status: "error",
          done: true,
          errorCode: "empty_reply",
          fastFailed: true,
          error: "Google AI Mode returned HTTP 200 with an empty reply.",
          completedAt: Date.now(),
        });
        return;
      }
      if (reply) {
        setTurnSignal({
          status: "complete",
          done: true,
          completedAt: Date.now(),
        });
      }
    }
  }

  function ensureSameWorldNetHooks() {
    try {
      const g = typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : null);
      if (g && typeof g.fetch === "function" && !g.fetch.__zsAimodeWrapped) {
        const origFetch = g.fetch;
        const wrappedFetch = async function (...args) {
          const req = args[0];
          const url = typeof req === "string" ? req : (req && (req.url || req.href)) || "";
          const isFolif = String(url).includes("/async/folif");
          const myCtx = isFolif ? _activeObserverCtx : null;
          const res = await origFetch.apply(this, args);
          if (isFolif && myCtx && _activeObserverCtx === myCtx) {
            const status = Number((res && res.status) || 0);
            if (status === 200) {
              if (res && typeof res.clone === "function") {
                try {
                  const cloned = res.clone();
                  Promise.resolve()
                    .then(() => cloned.text())
                    .then(
                      (txt) => {
                        if (_activeObserverCtx !== myCtx) return;
                        handleFolifHttp(url, 200, typeof txt === "string" ? txt.slice(0, 16000) : "");
                      },
                      () => {
                        if (_activeObserverCtx !== myCtx) return;
                        handleFolifHttp(url, 200, "");
                      }
                    );
                } catch {
                  if (_activeObserverCtx === myCtx) handleFolifHttp(url, 200, "");
                }
              } else {
                if (_activeObserverCtx === myCtx) handleFolifHttp(url, 200, "");
              }
            } else {
              let bodyText = "";
              try {
                if (res && typeof res.clone === "function") {
                  bodyText = (await res.clone().text()).slice(0, 4000);
                }
              } catch { }
              if (_activeObserverCtx === myCtx) {
                handleFolifHttp(url, status, bodyText);
              }
            }
          }
          return res;
        };
        wrappedFetch.__zsAimodeWrapped = true;
        g.fetch = wrappedFetch;
      }
    } catch { }
    try {
      const XHR = typeof XMLHttpRequest !== "undefined" ? XMLHttpRequest : null;
      if (XHR && XHR.prototype && typeof XHR.prototype.open === "function" &&
        typeof XHR.prototype.send === "function" && !XHR.prototype.send.__zsAimodeWrapped) {
        const origOpen = XHR.prototype.open;
        const origSend = XHR.prototype.send;
        XHR.prototype.open = function (method, url, ...rest) {
          this.__zsUrl = String(url || "");
          return origOpen.call(this, method, url, ...rest);
        };
        XHR.prototype.send = function (...args) {
          if (String(this.__zsUrl || "").includes("/async/folif") && typeof this.addEventListener === "function") {
            const myCtx = _activeObserverCtx;
            this.addEventListener("loadend", () => {
              if (!myCtx || _activeObserverCtx !== myCtx || !String(this.__zsUrl || "").includes("/async/folif")) return;
              let txt = "";
              try {
                const rt = this.responseType;
                if ((!rt || rt === "text") && typeof this.responseText === "string") {
                  txt = this.responseText.slice(0, 16000);
                }
              } catch { }
              handleFolifHttp(this.__zsUrl, this.status, txt);
            }, { once: true });
          }
          return origSend.apply(this, args);
        };
        XHR.prototype.send.__zsAimodeWrapped = true;
      }
    } catch { }
  }

  function installCompletionObserver(ctx = {}) {
    resetTurnSignal();
    const turnStartedAt = Date.now();
    const myCtx = {
      baseCount: typeof ctx.base === "number" ? ctx.base : assistantCount(),
      baselineAssistantId: lastAssistantId(),
      baselineItem: lastAssistant(),
      expectMtid: ctx.expectMtid !== undefined ? Boolean(ctx.expectMtid) : Boolean(getMtid()),
      isSubagent: Boolean(ctx.isSubagent),
      startedAt: turnStartedAt,
    };
    _activeObserverCtx = myCtx;
    _activeOnSignal = typeof ctx.onSignal === "function" ? ctx.onSignal : null;

    ensureSameWorldNetHooks();

    const seenEntries = new Set();
    try {
      if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
        for (const e of performance.getEntriesByType("resource") || []) {
          if (e && String(e.name || "").includes("/async/folif")) {
            seenEntries.add(`${e.name}|${e.startTime}|${e.responseStatus}`);
          }
        }
      }
    } catch { }

    let perfObs = null;
    try {
      if (typeof PerformanceObserver === "function") {
        perfObs = new PerformanceObserver((list) => {
          if (_activeObserverCtx !== myCtx) return;
          const entries = (list && typeof list.getEntries === "function") ? list.getEntries() : [];
          for (const entry of entries) {
            if (!entry || !String(entry.name || "").includes("/async/folif")) continue;
            const entryKey = `${entry.name}|${entry.startTime}|${entry.responseStatus}`;
            if (seenEntries.has(entryKey)) continue;
            if (typeof performance !== "undefined" && typeof performance.timeOrigin === "number" &&
              typeof entry.startTime === "number" && Number.isFinite(entry.startTime)) {
              if (performance.timeOrigin + entry.startTime < turnStartedAt - 250) continue;
            }
            seenEntries.add(entryKey);
            handleFolifHttp(entry.name, entry.responseStatus, "");
          }
        });
        perfObs.observe({ type: "resource", buffered: true });
      }
    } catch { }

    let mutObs = null;
    try {
      if (typeof MutationObserver === "function" && typeof document !== "undefined") {
        const target = document.documentElement || document.body;
        if (target) {
          mutObs = new MutationObserver(() => {
            if (_activeObserverCtx !== myCtx) return;
            evaluateDomTurnState();
          });
          mutObs.observe(target, { childList: true, subtree: true, characterData: true });
        }
      }
    } catch { }

    evaluateDomTurnState();

    return () => {
      try { if (perfObs && typeof perfObs.disconnect === "function") perfObs.disconnect(); } catch { }
      try { if (mutObs && typeof mutObs.disconnect === "function") mutObs.disconnect(); } catch { }
      if (_activeObserverCtx === myCtx) {
        _activeObserverCtx = null;
        _activeOnSignal = null;
        resetTurnSignal();
      }
    };
  }

  // Two-phase mtid minting and conservative on-demand priming.
  function needsMtidMint() {
    return !getMtid();
  }

  async function waitForTurn1Ready(opts = {}) {
    await waitFor(() => !!getEditor() && !isGenerating(), 15000);
    if (opts && opts.modelPreset) {
      try {
        const menuBtn = findModelMenuButton();
        if (menuBtn) {
          const curLabel = ((menuBtn.getAttribute && menuBtn.getAttribute("aria-label")) || menuBtn.textContent || "").trim();
          const pat = normalizeModelPattern(opts.modelPreset);
          if (pat && curLabel && !pat.test(curLabel)) {
            await selectMode({ model: opts.modelPreset });
          }
        }
      } catch { }
    }
    syncCamouflage();
    return { ok: !!getEditor() && !isGenerating(), mtid: getMtid() };
  }

  async function startTwoPhaseTurn(record = {}) {
    const cb = checkCircuitBreaker();
    if (!cb.ok) {
      return { ok: false, errorCode: cb.errorCode, fastFailed: true, error: cb.error };
    }
    const existingMtid = getMtid();
    if (existingMtid) {
      return { ok: true, navigated: false, mtid: existingMtid };
    }

    const requestedModel = String(
      (record && (record.modelPreset || (record.subagentMsg && record.subagentMsg.modelPreset))) || ""
    ).trim();
    if (requestedModel) {
      const modeSel = await selectMode({ model: requestedModel });
      diag("aimode.turn0.selectMode", modeSel);
      if (record.subagentMsg && record.subagentMsg.strictModel === true && modeSel && modeSel.ok === false) {
        return {
          ok: false,
          errorCode: "",
          fastFailed: false,
          error: modeSel.error || `Could not select requested model ${requestedModel}.`,
        };
      }
    }

    const now = Date.now();
    const primerText = TURN0_PRIMER;
    const pendingRecord = {
      version: 1,
      correlationId: `aim_${now}_${Math.random().toString(36).slice(2, 8)}`,
      kind: (record && record.kind) || "interactive",
      prompt: (record && record.prompt) || "",
      combinedPrompt: (record && record.combinedPrompt) || "",
      targetServer: (record && record.targetServer) || "vscode",
      opts: (record && record.opts) || null,
      subagentMsg: (record && record.subagentMsg) || null,
      modelPreset: requestedModel,
      primerText,
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
    };
    writeStorage(getSessionStore(), ZS_PENDING_KEY, pendingRecord);
    writeStorage(getSessionStore(), ZS_TURN0_KEY, {
      mtid: "",
      primerText,
      createdAt: now,
    });

    let navigated = false;
    const onUnload = () => { navigated = true; };
    try {
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("pagehide", onUnload);
        window.addEventListener("beforeunload", onUnload);
      }
    } catch { }

    const cleanupObs = installCompletionObserver({ expectMtid: false, isSubagent: record.kind === "subagent" });
    try {
      diag("aimode.turn0.send", { kind: pendingRecord.kind });
      try {
        await typeAndSend(primerText);
      } catch (sendErr) {
        if (navigated) return { ok: true, navigated: true };
        removeStorage(getSessionStore(), ZS_PENDING_KEY);
        removeStorage(getSessionStore(), ZS_TURN0_KEY);
        recordBreakerFailure("mtid_expired");
        return {
          ok: false,
          errorCode: "mtid_expired",
          fastFailed: true,
          error: String((sendErr && sendErr.message) || sendErr),
        };
      }

      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (navigated) return { ok: true, navigated: true };
        if (isSorryPage()) {
          removeStorage(getSessionStore(), ZS_PENDING_KEY);
          removeStorage(getSessionStore(), ZS_TURN0_KEY);
          recordBreakerFailure("captcha_sorry");
          return {
            ok: false,
            errorCode: "captcha_sorry",
            fastFailed: true,
            error: "Google /sorry CAPTCHA detected during Turn 0.",
          };
        }
        const sig = getTurnSignal();
        if (sig && sig.fastFailed && sig.errorCode) {
          removeStorage(getSessionStore(), ZS_PENDING_KEY);
          removeStorage(getSessionStore(), ZS_TURN0_KEY);
          return {
            ok: false,
            errorCode: sig.errorCode,
            fastFailed: true,
            error: sig.error || `Google AI Mode failed during Turn 0 (${sig.errorCode}).`,
          };
        }
        const newMtid = getMtid();
        if (newMtid) {
          writeStorage(getSessionStore(), ZS_TURN0_KEY, {
            mtid: newMtid,
            primerText,
            createdAt: now,
          });
          await waitForTurn1Ready({ modelPreset: requestedModel });
          removeStorage(getSessionStore(), ZS_PENDING_KEY);
          clearBreaker();
          diag("aimode.mtid.ready", { mtid: newMtid, spa: true });
          return { ok: true, navigated: false, mtid: newMtid };
        }
        await sleep(120);
      }

      if (navigated) return { ok: true, navigated: true };
      removeStorage(getSessionStore(), ZS_PENDING_KEY);
      removeStorage(getSessionStore(), ZS_TURN0_KEY);
      recordBreakerFailure("mtid_expired");
      return {
        ok: false,
        errorCode: "mtid_expired",
        fastFailed: true,
        error: "Google AI Mode did not mint an mtid within 15s.",
      };
    } finally {
      try { cleanupObs(); } catch { }
      try {
        if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
          window.removeEventListener("pagehide", onUnload);
          window.removeEventListener("beforeunload", onUnload);
        }
      } catch { }
    }
  }

  function consumePendingTurn() {
    const pending = readStorage(getSessionStore(), ZS_PENDING_KEY);
    if (!pending || typeof pending !== "object") return null;
    removeStorage(getSessionStore(), ZS_PENDING_KEY);

    if (isSorryPage()) {
      recordBreakerFailure("captcha_sorry");
      return {
        ...pending,
        expired: true,
        errorCode: "captcha_sorry",
        error: "Google /sorry CAPTCHA detected after Turn 0.",
      };
    }

    if (pending.expiresAt && Date.now() > Number(pending.expiresAt)) {
      recordBreakerFailure("mtid_expired");
      return {
        ...pending,
        expired: true,
        errorCode: "mtid_expired",
        error: "Pending Turn 1 request expired before mtid settled.",
      };
    }

    const mtid = getMtid();
    if (!mtid) {
      recordBreakerFailure("mtid_expired");
      return {
        ...pending,
        expired: true,
        errorCode: "mtid_expired",
        error: "Google AI Mode mtid was not present after Turn 0 reload.",
      };
    }

    const meta = readStorage(getSessionStore(), ZS_TURN0_KEY) || {};
    writeStorage(getSessionStore(), ZS_TURN0_KEY, {
      mtid,
      primerText: meta.primerText || pending.primerText || TURN0_PRIMER,
      createdAt: meta.createdAt || pending.createdAt || Date.now(),
    });
    clearBreaker();
    syncCamouflage();
    diag("aimode.mtid.consumed", { mtid, kind: pending.kind || "unknown" });
    return { ...pending, expired: false, mtid };
  }

  async function waitFor(predicate, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (predicate()) return true;
      await sleep(120);
    }
    return false;
  }

  function setInputLock(on) {
    const ed = on ? getEditor() : (lockedEditor || getEditor());
    lockedEditor = on ? ed : null;
    if (ed) {
      if (on) ed.setAttribute("readonly", "");
      else ed.removeAttribute("readonly");
    }
  }

  function setTextareaValue(ed, text) {
    if (ed.removeAttribute) {
      ed.removeAttribute("readonly");
      ed.removeAttribute("maxlength");
    }
    const proto = typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    if (setter) setter.call(ed, text);
    else ed.value = text;
    if (typeof InputEvent === "function") {
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } else if (typeof Event === "function") {
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (typeof Event === "function") {
      ed.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (lockedEditor === ed && ed.setAttribute) ed.setAttribute("readonly", "");
  }

  async function typeAndSend(text) {
    const ed = getEditor();
    if (!ed) throw new Error("Google AI Mode input box not found");
    const beforeUsers = userCount();
    const beforeAsst = assistantCount();
    setTextareaValue(ed, text);
    if ((ed.value || "").length < text.length) {
      throw new Error(`Google AI Mode truncated input at ${(ed.value || "").length} of ${text.length} chars`);
    }
    const sendReady = await waitFor(() => !!sendButton(), 8000);
    const btn = sendButton();
    if (!sendReady || !btn) {
      throw new Error("Google AI Mode send button did not become enabled");
    }
    btn.click();
    await waitFor(
      () => editorText().trim() === "" || userCount() > beforeUsers || assistantCount() > beforeAsst || isHardGenerating(),
      8000
    );
  }

  function stopGeneration() {
    const btn = stopButton();
    if (btn) try { btn.click(); } catch { }
  }

  const enforceComposer = () => ({ ready: !!getEditor() });
  async function ensureComposerReady(reason) {
    const ready = !!getEditor();
    diag("mode_ready", { reason, provider: "aimode", ready });
    return { ready };
  }

  async function enableTemporaryChat() {
    const already = [...document.querySelectorAll("a, button, [role='button']")].find(
      (e) => visible(e) && /exit\s+temporary|keluar\s+dari\s+rangkaian\s+sementara/i.test(e.getAttribute("aria-label") || e.textContent || "")
    );
    if (already) {
      diag("temp_chat.alreadyActive", { provider: "aimode" });
      return true;
    }
    let btn = [...document.querySelectorAll("a, button, [role='button']")].find(
      (e) => visible(e) && /start\s+temporary|temporary\s+thread|rangkaian\s+sementara|sementara/i.test(e.getAttribute("aria-label") || e.textContent || "")
    );
    if (!btn) {
      await waitFor(() => {
        btn = [...document.querySelectorAll("a, button, [role='button']")].find(
          (e) => visible(e) && /start\s+temporary|temporary\s+thread|rangkaian\s+sementara|sementara/i.test(e.getAttribute("aria-label") || e.textContent || "")
        );
        return !!btn;
      }, 2500);
    }
    if (!btn) {
      diag("temp_chat.notFound", { provider: "aimode" });
      return false;
    }
    btn.click();
    diag("temp_chat.clicked", { provider: "aimode" });
    await sleep(350);
    await waitFor(() => !!getEditor(), 3000);
    return true;
  }

  function findModelMenuButton() {
    const candidates = [...document.querySelectorAll(S.modelBtn)].filter((b) => visible(b) && !b.closest("#zs-root"));
    return (
      candidates.find((b) => /select a model|pilih model|model/i.test(b.getAttribute("aria-label") || "")) ||
      candidates[0] ||
      null
    );
  }

  function normalizeModelPattern(requested) {
    const clean = String(requested || "").trim();
    if (!clean) return null;
    if (/carbon/i.test(clean)) return /\b4\s*carbon\b|\bcarbon\b/i;
    if (/hydrogen/i.test(clean)) return /\b4\s*hydrogen\b|\bhydrogen\b/i;
    if (/argon/i.test(clean)) return /\b4\s*argon\b|\bargon\b/i;
    if (/neon/i.test(clean)) return /\b4\s*neon\b|\bneon\b/i;
    const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(esc, "i");
  }

  async function selectMode(opts = {}) {
    const requested = String((opts && opts.model) || "4 Carbon").trim();
    const pattern = normalizeModelPattern(requested);
    if (!pattern) return { ok: true, model: "", available: [] };
    const menuBtn = findModelMenuButton();
    if (!menuBtn) {
      diag("selectMode.noButton", { provider: "aimode", requested });
      return { ok: false, requested, error: "Model menu button not found", available: [] };
    }
    if (menuBtn.getAttribute("aria-expanded") !== "true") {
      menuBtn.click();
    }
    let radios = [];
    await waitFor(() => {
      radios = [...document.querySelectorAll('[role="menuitemradio"]')];
      return radios.length > 0;
    }, 2000);
    radios = [...document.querySelectorAll('[role="menuitemradio"]')];
    const describe = (r) => ((r.getAttribute && r.getAttribute("aria-label")) || r.textContent || "").trim().replace(/\s+/g, " ");
    const available = radios.map(describe);
    const activeBefore = radios.find((r) => r.getAttribute && r.getAttribute("aria-checked") === "true");
    const target = radios.find((r) => pattern.test(describe(r)));
    if (!target) {
      try {
        if (menuBtn.getAttribute("aria-expanded") === "true") menuBtn.click();
      } catch { }
      diag("selectMode.notFound", { provider: "aimode", requested, available });
      return {
        ok: false,
        requested,
        active: activeBefore ? describe(activeBefore) : "",
        available,
        error: `Model "${requested}" not available in Google AI Mode menu`,
      };
    }
    const targetLabel = describe(target);
    if (target.getAttribute && target.getAttribute("aria-checked") === "true") {
      try {
        if (menuBtn.getAttribute("aria-expanded") === "true") menuBtn.click();
      } catch { }
      diag("selectMode.alreadyActive", { provider: "aimode", model: targetLabel });
      return { ok: true, model: targetLabel, verified: true, available };
    }
    target.click();
    await sleep(450);
    const updatedRadios = [...document.querySelectorAll('[role="menuitemradio"]')];
    const verifiedNode = updatedRadios.find((r) => pattern.test(describe(r))) || target;
    const verified = !!(verifiedNode.getAttribute && verifiedNode.getAttribute("aria-checked") === "true");
    try {
      if (menuBtn.getAttribute("aria-expanded") === "true") menuBtn.click();
    } catch { }
    diag("selectMode.done", { provider: "aimode", model: targetLabel, verified });
    return { ok: verified, model: targetLabel, verified, available };
  }

  async function resetSession(opts = {}) {
    const temp = opts && typeof opts.temporary === "boolean" ? opts.temporary : true;
    const hadMtid = Boolean(getMtid());
    removeStorage(getSessionStore(), ZS_PENDING_KEY);
    removeStorage(getSessionStore(), ZS_TURN0_KEY);
    try {
      document.querySelectorAll('[data-zs-turn0="1"]').forEach((el) => {
        if (el.removeAttribute) el.removeAttribute("data-zs-turn0");
        if (el.classList) el.classList.remove("zs-tool-hide");
      });
    } catch { }
    const btn = [...document.querySelectorAll(S.newThreadBtn)].find(visible) || null;
    if (btn) {
      btn.click();
      await waitFor(() => (!hadMtid || !getMtid()) && chatIsEmpty() && !!getEditor(), 5000);
    }
    if (temp) {
      await enableTemporaryChat();
    }
    const ok = (!hadMtid || !getMtid()) && chatIsEmpty() && !!getEditor();
    return ok
      ? { ok: true }
      : { ok: false, error: hadMtid && getMtid() ? "mtid did not clear" : "chat did not reset" };
  }

  function scanError() {
    for (const el of document.querySelectorAll(S.errorSurfaces)) {
      if (!visible(el) || el.closest("#zs-root") || el.closest(S.turnRoot)) continue;
      const t = (el.innerText || el.textContent || "").trim();
      if (/your history wasn['\u2019]?t deleted/i.test(t)) continue;
      if (t.length > 8 && t.length < 400 && /error|limit|quota|unavailable|something went wrong|too long|try shortening|too many requests|429|413|captcha/i.test(t)) {
        return t.slice(0, 200);
      }
    }
    return getEditor() ? null : "Google AI Mode input box is unavailable.";
  }

  const isTooLongMsg = (text) => INLINE_TOO_LONG_RE.test(text || "");
  const isTooLongError = (text) => TOO_LONG_RE.test(text || "");
  const isBusyMsg = (text) => RATE_LIMIT_RE.test(text || "");
  const turnHalted = () => false;
  const findContinueBtn = () => null;
  const clickContinueBtn = () => false;
  const conversationKey = () => {
    if (chatIsEmpty()) return "";
    const mtid = getMtid();
    if (mtid) return `aimode:${mtid}`;
    const first = lastAssistantId();
    return first ? `aimode:${first}` : "";
  };

  function installSendHooks(handlers) {
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      const ed = getEditor();
      if (!ed || e.target !== ed || !editorText().trim()) return;
      if (handlers.isBlocked()) return;
      if (!handlers.isStarted()) {
        if (chatIsEmpty()) handlers.onBlockedAttempt();
        return;
      }
      handlers.onUserMessage(assistantCount());
    }, true);
    document.addEventListener("click", (e) => {
      if (!getEditor()) return;
      const stopHit = e.target && e.target.closest && e.target.closest(S.stopBtn);
      if (stopHit) {
        if (e.isTrusted) handlers.onNativeStop();
        return;
      }
      const sendHit = e.target && e.target.closest && e.target.closest(S.sendBtn);
      if (!sendHit || sendHit.disabled) return;
      if (handlers.isBlocked()) return;
      if (!handlers.isStarted()) {
        if (chatIsEmpty()) handlers.onBlockedAttempt();
        return;
      }
      handlers.onUserMessage(assistantCount());
    }, true);
  }

  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*(?:lua|mcp_tool)|<tool_call\b/i;
  function findToolBlockSpot(item) {
    const body = replyBodyOf(item);
    if (!body) return null;
    let found = null;
    body.querySelectorAll(`${S.codeWrap}, pre, p, li, .Y3BBE`).forEach((el) => {
      if (el.closest(".zs-chip, .zs-tool-hide")) return;
      const t = (el.textContent || "").trim();
      if (t && CMD_SHAPE.test(t)) {
        el.classList.add("zs-tool-hide");
        if (el.classList && el.classList.contains("aiModeUiCodeBlock__Container") && body.classList) {
          body.classList.add("zs-cmd-mask");
        }
        found = found || { parent: el.parentElement, ref: el };
      }
    });
    return found;
  }

  return {
    id: "aimode",
    displayName: "Google AI Mode",
    supportsVision: false,
    timings,
    chipAtItemLevel: true,
    reliableCounts: true,
    requiresPositiveAck: true,
    sendCharBudget: 36000,
    capabilities: {
      transport: "get_folif",
      maxUrlBytes: 56000,
      maxEncodedQueryBytes: 53000,
      maxPromptChars: 36000,
    },
    isSupportedPage,
    init({ diag: d } = {}) { if (d) diag = d; },
    allItems, isUserItem, isAssistantItem, itemText, classifyText,
    assistantCount, userCount, lastAssistant, lastAssistantId, readAssistant,
    streamLen, snapshot,
    getEditor, editorText, chatIsEmpty, isFreshChat, composerFrame, barMount,
    coverTarget, coverBg,
    setInputLock, typeAndSend, stopGeneration,
    isGenerating, isBusyNow, isHardGenerating, isComplete,
    enforceComposer, ensureComposerReady, enableTemporaryChat, selectMode, resetSession,
    turnHalted, findContinueBtn, clickContinueBtn,
    scanError, isTooLongMsg, isTooLongError, isBusyMsg,
    attachImages: () => false,
    clearAttachments: () => { },
    conversationKey, installSendHooks, findToolBlockSpot,
    formatSystemPrompt, isSystemTurn, isResendTurn, hasPositiveAck, verifySessionSignal,
    onCamouflage, onResetDecoration, syncCamouflage,
    needsMtidMint, startTwoPhaseTurn, consumePendingTurn, waitForTurn1Ready,
    installCompletionObserver, getTurnSignal,
  };
})();

