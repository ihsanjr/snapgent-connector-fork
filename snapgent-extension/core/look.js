// SPDX-License-Identifier: GPL-3.0-or-later
// core/look.js - reads the chat without searching the whole page for every turn.
//
// A pass over the chat asks the same questions for every turn: which answer is the
// last one, is the site still writing, what does this turn say. Each of them used to
// search the page again, so the cost grew with the SQUARE of the chat: with 60
// commands the page dropped to a few frames per second while an answer was written.
//
//   create(P)            the core's view of the chat:
//     pass(run)            a question about the page is answered once while run() lasts
//     once(key, make)      the same for something the core works out itself
//     fact(turn, key, make) something read from a turn, kept until that turn changes
//   same(ask)            for providers: ask() is called again only when the page changed
//
// Outside a pass the core's questions go to the page, as before: only a pass, which
// never waits for anything, may use an answer again.
const ZSLook = (() => {
  // Questions without arguments that no part of a pass can change the answer of.
  const ASKED = ["allItems", "lastAssistant", "lastAssistantId", "assistantCount", "userCount",
    "isGenerating", "isHardGenerating", "chatIsEmpty", "conversationKey"];

  // One observer for the page. A turn changed when anything inside it did. Attributes
  // count: a site that writes a class again takes our mark off a hidden command.
  const facts = new WeakMap();
  let eye = null, changes = 0;
  function changed(records) {
    if (!records.length) return;
    changes++;
    let last = null, inTurn = false;
    for (const r of records) {
      if (r.target !== last) {
        last = r.target;
        inTurn = false;
        for (let el = last; el; el = el.parentNode) if (facts.delete(el)) inTurn = true;
      }
      // A list that draws only what is in view takes a turn out, writes another one
      // into it and puts it back. Nothing tells of the writing, only of the return.
      if (!inTurn) for (const n of r.addedNodes || []) {
        facts.delete(n);
        if (n.querySelectorAll) for (const e of n.querySelectorAll("*")) facts.delete(e);
      }
    }
  }
  // Takes in what the browser has not told us yet. False: there is nothing to watch with.
  function upToDate() {
    if (!eye) {
      if (typeof MutationObserver !== "function" || !MutationObserver.prototype.takeRecords ||
        typeof document === "undefined" || !document.documentElement) return false;
      eye = new MutationObserver(changed);
      eye.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
      changes++;
    }
    changed(eye.takeRecords());
    return true;
  }

  // Whether something is drawn can also change without a change in the page (a wider
  // window, a style sheet that arrives), so an answer is never older than `ms`.
  function same(ask, ms = 250) {
    let at = -1, until = 0, answer;
    return () => {
      if (!upToDate()) return ask();
      const now = performance.now();
      if (at !== changes || now > until) {
        answer = ask();
        at = changes;
        until = now + ms;
      }
      return answer;
    };
  }

  function create(P) {
    let answers = null, watching = false;
    const once = (key, make) => {
      if (!answers) return make();
      if (!answers.has(key)) answers.set(key, make());
      return answers.get(key);
    };
    for (const name of ASKED) {
      const ask = P[name];
      // Keyed on the function: on some sites two of these questions are the same one.
      if (typeof ask === "function") P[name] = (...args) => (args.length ? ask(...args) : once(ask, ask));
    }
    function pass(run) {
      if (answers) return run();
      watching = upToDate();
      answers = new Map();
      try { return run(); } finally { answers = null; }
    }
    // The newest turns are always read again: some editors draw a long text without a
    // change in the page that can be seen from here.
    const isNew = (turn) => once("new turns", () => new Set(P.allItems().slice(-3))).has(turn);
    function fact(turn, key, make) {
      if (!answers || !watching || isNew(turn)) return make();
      let known = facts.get(turn);
      if (!known) facts.set(turn, known = new Map());
      if (!known.has(key)) known.set(key, make());
      return known.get(key);
    }
    // In case something changed unseen: a few turns are read again on every call, so
    // the whole chat is within a few calls.
    let at = 0;
    function refresh(count) {
      const turns = P.allItems();
      for (let i = 0; i < Math.min(count, turns.length); i++) facts.delete(turns[at++ % turns.length]);
    }
    return { pass, once, fact, refresh };
  }

  return { create, same };
})();
if (typeof module !== "undefined") module.exports = { ZSLook };
