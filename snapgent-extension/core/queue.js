// SPDX-License-Identifier: GPL-3.0-or-later
// core/queue.js - the message queue: what the user types while the agent works.
// PURE state, zero DOM: loaded by the content scripts (core/main.js renders it
// and wires it into the agent loop) and by node tests alike.
//
// An item is { id, text, key, urgent }. `key` is the conversation the item was
// queued in: an item is only ever sent into that chat, never into another one
// the user switched to. `urgent` means the user pressed Send now: the agent loop
// injects it into the very next message it sends (takeUrgent), or, when the
// agent is idle or writing its final answer, it goes out first (shift).
const ZSQueue = (() => {
  "use strict";

  const NOTE = "\n\n[Message from the user, sent while you were working. Read it and adjust your plan:]\n";
  const hasNote = (text) => String(text || "").includes(NOTE.trim());
  let nextId = 1;

  // The block appended to an outgoing message for each injected text.
  function injectNote(list) {
    return (list || []).map((text) => NOTE + text).join("");
  }

  function create({ max = 10 } = {}) {
    const items = [];
    const listeners = [];
    let paused = false;
    const changed = () => { for (const fn of listeners) { try { fn(); } catch { } } };
    const indexOf = (id) => items.findIndex((it) => it.id === id);
    const sameChat = (it, key) => !it.key || it.key === key;

    function add(text, key) {
      const clean = String(text == null ? "" : text).trim();
      if (!clean || items.length >= max) return null;
      const item = { id: nextId++, text: clean, key: key || "", urgent: false };
      items.push(item);
      changed();
      return { ...item };
    }

    function edit(id, text) {
      const i = indexOf(id);
      if (i < 0) return false;
      const clean = String(text == null ? "" : text).trim();
      if (clean) items[i].text = clean;
      else items.splice(i, 1);
      changed();
      return true;
    }

    function moveUp(id) {
      const i = indexOf(id);
      if (i <= 0) return false;
      if (!items[i].urgent && items[i - 1].urgent) return false;
      [items[i - 1], items[i]] = [items[i], items[i - 1]];
      changed();
      return true;
    }

    function remove(id) {
      const i = indexOf(id);
      if (i < 0) return false;
      items.splice(i, 1);
      changed();
      return true;
    }

    function clear() {
      items.length = 0;
      changed();
    }

    // Urgent items stay ahead of the rest, in the order Send now was pressed.
    function sendNow(id) {
      const i = indexOf(id);
      if (i < 0) return null;
      const [item] = items.splice(i, 1);
      item.urgent = true;
      let at = 0;
      while (at < items.length && items[at].urgent) at++;
      items.splice(at, 0, item);
      changed();
      return { ...item };
    }

    // Removes EVERY urgent item; returns the texts that belong to this chat.
    // Urgent items from another chat are dropped, never injected here.
    function takeUrgent(key) {
      const out = [];
      let touched = false;
      for (let i = items.length - 1; i >= 0; i--) {
        if (!items[i].urgent) continue;
        const [it] = items.splice(i, 1);
        touched = true;
        if (sameChat(it, key)) out.unshift(it.text);
      }
      if (touched) changed();
      return out;
    }

    // Next text for this chat. Leading items from another chat are dropped.
    // With urgentOnly, a non-urgent head stays queued and "" comes back.
    function shift(key, { urgentOnly = false } = {}) {
      let touched = false;
      let text = "";
      while (items.length) {
        if (!sameChat(items[0], key)) { items.shift(); touched = true; continue; }
        if (urgentOnly && !items[0].urgent) break;
        text = items.shift().text;
        touched = true;
        break;
      }
      if (touched) changed();
      return text;
    }

    return {
      add, edit, moveUp, remove, clear, sendNow, takeUrgent, shift,
      hasUrgent: (key) => items.some((it) => it.urgent && sameChat(it, key)),
      list: () => items.map((it) => ({ ...it })),
      size: () => items.length,
      max,
      pause() { paused = true; changed(); },
      resume() { paused = false; changed(); },
      isPaused: () => paused,
      onChange(fn) { if (typeof fn === "function") listeners.push(fn); },
    };
  }

  // Saved messages: texts the user sends often. A plain list, newest first and
  // without doubles, because that is all chrome.storage.local has to keep.
  const saved = {
    max: 30,
    // What comes from storage may be anything.
    clean(v) {
      const all = (Array.isArray(v) ? v : []).filter((t) => typeof t === "string").map((t) => t.trim());
      return all.filter((t, i) => t && all.indexOf(t) === i).slice(0, saved.max);
    },
    // null: the list is full.
    add(list, text, at = 0) {
      const clean = String(text == null ? "" : text).trim();
      if (!clean) return list;
      const rest = list.filter((t) => t !== clean);
      if (rest.length >= saved.max) return null;
      rest.splice(at, 0, clean);
      return rest;
    },
    remove: (list, text) => list.filter((t) => t !== text),
    // The field after choosing one: another saved message gives way, what the
    // user typed stays and the message goes below it.
    into(field, text, list) {
      const typed = field.trim();
      return !typed || list.includes(typed) ? text : field.trimEnd() + "\n" + text;
    },
  };

  return { create, injectNote, hasNote, saved };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSQueue;
