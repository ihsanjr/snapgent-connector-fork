// SPDX-License-Identifier: GPL-3.0-or-later
// core/steps.js - what the agent did, in words a person can read.
// PURE, zero DOM: loaded by the content scripts (core/main.js draws it) and by
// node tests alike.
const ZSSteps = (() => {
  "use strict";

  // ── The words on a card ──────────────────────────────────────────────────
  const oneLine = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  const cut = (text, max) => (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text);
  // A path is recognised by its END, so that is the part that stays.
  function cutPath(text, max) {
    if (text.length <= max || !/[\\/]/.test(text)) return cut(text, max);
    const parts = text.split(/(?=[\\/])/);
    let tail = parts.pop();
    while (parts.length && tail.length + parts[parts.length - 1].length < max - 1) tail = parts.pop() + tail;
    return cut("…" + tail, max);
  }

  // The argument a call is ABOUT, best first. Anything else keeps its own name.
  const COMMANDS = ["command", "cmd", "script"];
  const SEARCHES = ["query", "pattern", "search", "regex"];
  const PLACES = ["path", "file_path", "filePath", "file", "filename", "directory", "dir", "includePattern", "file_pattern"];
  const NAMES = ["url", "instance_path", "instancePath", "message", "name", "title", "prompt", "id"];
  const isWord = (v) => (typeof v === "string" && !!v.trim()) || typeof v === "number";
  const firstOf = (args, keys) => { const k = keys.find((x) => isWord(args[x])); return k ? oneLine(args[k]) : ""; };

  function target(call) {
    if (!call) return "";
    const a = call.arguments || {};
    if (typeof a.code === "string") {
      const lines = a.code.split("\n").map((l) => l.trim()).filter(Boolean);
      return cut(lines.find((l) => !/^(--|\/\/|#)/.test(l)) || lines[0] || "", 80);
    }
    const command = firstOf(a, COMMANDS);
    if (command) return cut(oneLine([command, ...(Array.isArray(a.args) ? a.args : [])].join(" ")), 90);
    const search = firstOf(a, SEARCHES);
    const place = firstOf(a, PLACES);
    if (search) return cut(search, 60) + (place && !/^\.?[\\/]?$/.test(place) ? ` in ${cutPath(place, 30)}` : "");
    if (isWord(a.source) && isWord(a.destination)) return `${cutPath(oneLine(a.source), 44)} to ${cutPath(oneLine(a.destination), 44)}`;
    if (place) {
      const from = a.start_line || a.startLine;
      const to = a.end_line || a.endLine;
      return cutPath(place, 72) + (from ? `:${from}${to ? `-${to}` : ""}` : "");
    }
    const list = ["paths", "files"].map((k) => a[k]).find((v) => Array.isArray(v) && v.length);
    if (list) return cutPath(oneLine(typeof list[0] === "object" && list[0] ? list[0].path : list[0]), 60) + (list.length > 1 ? ` and ${list.length - 1} more` : "");
    const named = firstOf(a, NAMES);
    if (named) return cut(named, 80);
    const k = Object.keys(a)[0];
    if (!k) return "";
    return cut(`${k}: ${a[k] && typeof a[k] === "object" ? oneLine(JSON.stringify(a[k])) : oneLine(a[k])}`, 60);
  }

  // Why a call failed: the first line with words in it, without our wrapper.
  function reason(feedback) {
    const text = String(feedback || "")
      .replace(/^\s*Output of '[^']*':\s*/, "")
      .replace(/^\s*ERROR(?: calling '[^']*')?:\s*/, "");
    return cut(oneLine(text.split("\n").find((l) => l.trim()) || ""), 200);
  }

  // A detail line is "<what it did> · in ~N tok · out ~N tok · 1.4s". The words
  // and the time are for every reader, the token counts for the opened card.
  function splitDetail(text) {
    const parts = String(text || "").split(" · ");
    let time = "";
    if (/^\d+(?:\.\d+)?m?s$/.test(parts[parts.length - 1])) time = parts.pop();
    let from = parts.length;
    while (from > 0 && /^(?:in |out )?~[\d.,]+\s?[kM]? tok(?:ens?)?$/.test(parts[from - 1])) from--;
    let main = parts.slice(0, from).join(" · ");
    let tokens = parts.slice(from).join(" · ");
    // While the command is still being written the count is all there is to say.
    if (!main && tokens && !/^(in|out) /.test(tokens)) { main = tokens; tokens = ""; }
    return { main, tokens, time };
  }

  // The same numbers as a sentence, for the foot of the opened card.
  function numbers(tokens, time) {
    const words = String(tokens || "").split(" · ").filter(Boolean).map((p) =>
      p.replace(/^in /, "Sent ").replace(/^out /, "Returned ").replace(/ tok$/, " tokens") + ".");
    if (words.length && time) words.push(`Took ${time}.`);
    return words.join(" ");
  }

  // ── The inside of a card ─────────────────────────────────────────────────
  // What a call sent, ready to draw: short arguments as rows, text of several
  // lines as blocks, a file change as lines that go (-), come (+) or stay ( ).
  // `text` is the call exactly as it was, for Copy.
  const lines = (v) => (v === "" ? [] : v.replace(/\n$/, "").split("\n"));
  const NEAR = 3;          // unchanged lines kept around a change
  const MAX_LINES = 300;   // drawn lines; Copy has them all
  const MAX_TABLE = 250000; // beyond this a line-by-line comparison costs too much

  function compare(a, b) {
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
    const out = a.slice(0, head).map((t) => ({ k: " ", t }));
    let i = 0, j = 0;
    if (x.length * y.length <= MAX_TABLE) {
      // Length of the longest common part of x[i..] and y[j..].
      const len = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
      for (let p = x.length - 1; p >= 0; p--) for (let q = y.length - 1; q >= 0; q--)
        len[p][q] = x[p] === y[q] ? len[p + 1][q + 1] + 1 : Math.max(len[p + 1][q], len[p][q + 1]);
      while (i < x.length && j < y.length) {
        if (x[i] === y[j]) { out.push({ k: " ", t: x[i++] }); j++; }
        else if (len[i + 1][j] >= len[i][j + 1]) out.push({ k: "-", t: x[i++] });
        else out.push({ k: "+", t: y[j++] });
      }
    }
    while (i < x.length) out.push({ k: "-", t: x[i++] });
    while (j < y.length) out.push({ k: "+", t: y[j++] });
    return out.concat(a.slice(a.length - tail).map((t) => ({ k: " ", t })));
  }
  // Leaves out what is far from any change.
  function near(diff) {
    const keep = diff.map(() => false);
    diff.forEach((l, i) => { if (l.k !== " ") for (let n = Math.max(0, i - NEAR); n <= i + NEAR && n < keep.length; n++) keep[n] = true; });
    const out = [];
    for (let i = 0; i < diff.length;) {
      if (keep[i]) { out.push(diff[i++]); continue; }
      const from = i;
      while (i < diff.length && !keep[i]) i++;
      if (i - from === 1) out.push(diff[from]);
      else out.push({ k: "…", t: `${i - from} unchanged lines` });
    }
    return out;
  }

  const either = (o, ...keys) => { const k = keys.find((x) => typeof (o || {})[x] === "string"); return k ? o[k] : null; };
  const before = (o) => either(o, "old_text", "old_string", "oldText", "oldString");
  const after = (o) => either(o, "new_text", "new_string", "newText", "newString");
  const PLACE_KEYS = ["path", "file_path", "filePath"];

  function change(tool, a) {
    const path = either(a, ...PLACE_KEYS);
    if (path === null) return null;
    let all, note = "";
    const kind = /(?:^|_)(create|write)_file$/.exec(tool || "");
    if (kind && typeof a.content === "string") {
      const made = kind[1] === "create";
      all = lines(a.content).map((t) => ({ k: made ? "+" : " ", t }));
      note = made ? "New file" : "New content of the file";
    } else {
      const edits = Array.isArray(a.edits) && a.edits.length ? a.edits : [a];
      if (edits.some((e) => before(e) === null || after(e) === null)) return null;
      all = edits.flatMap((e, i) => [...(i ? [{ k: "…", t: "" }] : []), ...near(compare(lines(before(e)), lines(after(e))))]);
      if (a.replace_all === true) note = "Every match";
    }
    const count = (k) => all.reduce((n, l) => n + (l.k === k ? 1 : 0), 0);
    const rest = all.length - MAX_LINES;
    return { path, note, adds: count("+"), dels: count("-"), total: all.length,
      lines: rest > 0 ? [...all.slice(0, MAX_LINES), { k: "…", t: `${rest} more lines` }] : all };
  }

  // A change in a few signs, for the head of a card.
  function changeLine(c) {
    if (!c) return "";
    const said = [c.adds ? `+${c.adds}` : "", c.dels ? `\u2212${c.dels}` : ""].filter(Boolean).join(" ");
    return said || (c.total ? `${c.total} line${c.total === 1 ? "" : "s"}` : "");
  }

  function card(call) {
    const tool = (call && call.tool) || "";
    const a = (call && call.arguments) || {};
    const keys = Object.keys(a);
    let text = "";
    if (tool === "execute_luau") text = String(a.code || "").trim();
    else if (keys.length) { try { text = JSON.stringify(a, null, 2); } catch { text = String(a); } }
    const changed = change(tool, a);
    const shown = changed ? [...PLACE_KEYS, "content", "edits", "replace_all", "old_text", "old_string", "oldText", "oldString", "new_text", "new_string", "newText", "newString"] : [];
    const rows = [], blocks = [];
    for (const k of keys) {
      if (shown.includes(k)) continue;
      const v = a[k];
      if (typeof v === "string" && (v.includes("\n") || v.length > 200)) blocks.push([k, v.length > 20000 ? `${v.slice(0, 20000)}\n… and ${v.length - 20000} more characters` : v]);
      else if (typeof v === "string" && v) rows.push([k, v]);
      else if (v && typeof v === "object" && JSON.stringify(v).length > 200) blocks.push([k, JSON.stringify(v, null, 2)]);
      else rows.push([k, JSON.stringify(v)]);
    }
    return { text, rows, blocks, change: changed };
  }

  // ── The record of a run ──────────────────────────────────────────────────
  // One step per command the agent ran, in this page's memory only: arguments
  // and results can hold private text, so they are never written to storage.
  // A step is { id, key, turn, name, target, category, phase, detail, sent, card,
  // returned, tokIn, tokOut, ms }. `key` is the chat, `turn` the reply that held
  // the command, phase is run, done, err or stopped.
  function create({ max = 300, bodyMax = 20000, now = Date.now } = {}) {
    let steps = [];
    let nextId = 1;
    const listeners = [];
    const changed = () => { for (const fn of listeners) { try { fn(); } catch { } } };
    const body = (v) => {
      const text = String(v == null ? "" : v);
      const rest = text.length - bodyMax;
      return rest > 0 ? `${text.slice(0, bodyMax)}\n… and ${rest} more characters` : text;
    };
    const copy = ({ at, ...step }) => ({ ...step, ms: step.phase === "run" ? Math.max(0, now() - at) : step.ms });

    function settle(id, { phase = "done", detail = "", returned = "", tokIn = 0, tokOut = 0, ms = null } = {}) {
      const step = steps.find((s) => s.id === id);
      if (!step || step.phase !== "run") return false;
      Object.assign(step, { phase, detail, returned: body(returned), tokIn, tokOut, ms: ms == null ? Math.max(0, now() - step.at) : ms });
      changed();
      return true;
    }
    // The loop runs one command at a time, so whatever still runs was left behind.
    function closeOpen(phase = "stopped", detail = "") {
      for (const s of steps.filter((x) => x.phase === "run")) settle(s.id, { phase, detail });
    }
    function open({ key = "", turn = "", name = "", target: about = "", category = "", card: held = null } = {}) {
      closeOpen();
      // A new chat gets its address in the middle of its first run.
      if (key) for (const s of steps) if (!s.key) s.key = key;
      const step = { id: nextId++, key: key || "", turn, name, target: about, category, phase: "run",
        detail: "", sent: body(held && held.text), card: held, returned: "", tokIn: 0, tokOut: 0, ms: 0, at: now() };
      steps.push(step);
      if (steps.length > max) steps = steps.slice(-max);
      changed();
      return step.id;
    }
    const of = (key) => steps.filter((s) => s.key === (key || ""));
    return {
      open, settle, closeOpen,
      list: (key) => of(key).map(copy),
      get(id) { const hit = steps.find((s) => s.id === id); return hit ? copy(hit) : null; },
      byTurn(key, turn) {
        const hit = of(key).filter((s) => s.turn === turn).pop();
        return hit ? copy(hit) : null;
      },
      onChange(fn) { if (typeof fn === "function") listeners.push(fn); },
    };
  }

  function duration(ms) {
    const s = Math.max(0, Number(ms) || 0) / 1000;
    if (s < 1) return `${Math.round(s * 1000)}ms`;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${Math.floor(s % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  const count = (n) => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`);

  function summary(list) {
    const sum = (k) => list.reduce((n, s) => n + (Number(s[k]) || 0), 0);
    return {
      total: list.length, failed: list.filter((s) => s.phase === "err").length,
      running: list.some((s) => s.phase === "run"), ms: sum("ms"), tokIn: sum("tokIn"), tokOut: sum("tokOut"),
    };
  }
  function summaryLine(sum) {
    if (!sum.total) return "No steps yet";
    return [
      `${sum.total} step${sum.total === 1 ? "" : "s"}${sum.failed ? `, ${sum.failed} failed` : ""}`,
      sum.ms ? `${duration(sum.ms)} of tool time` : "",
      sum.tokOut ? `~${count(sum.tokOut)} tokens returned` : "",
    ].filter(Boolean).join(" · ");
  }
  // The steps as text, to paste somewhere else.
  function log(list, site) {
    const lines = list.map((s, i) => {
      const time = s.ms ? ` (${duration(s.ms)})` : "";
      const head = `${i + 1}. ${s.name}`;
      if (s.phase === "done" || s.phase === "run") {
        const said = (s.phase === "done" && s.detail) || s.target;
        return `${head}${said ? `: ${said}` : ""}${s.phase === "run" ? " (running)" : time}`;
      }
      const why = s.phase === "err" ? `failed: ${s.detail || "no reason given"}` : "stopped";
      return `${head}${s.target ? `: ${s.target}` : ""}\n   ${why}${time}`;
    });
    return [`Sub-In Connect${site ? `, ${site}` : ""}`, summaryLine(summary(list)), "", ...lines].join("\n") + "\n";
  }

  // The end of a run, or null when the agent is not simply done: it was stopped,
  // it failed, the site hit a limit, or another message waits its turn.
  function finished({ clean, kind, handoff, queued, steps, failed = 0, at, parked = 0, now }) {
    if (!clean || kind !== "text" || handoff || queued || !steps) return null;
    return { steps, failed, ms: Math.max(0, now - at - parked) };
  }
  const doneLine = (d) =>
    `${d.steps} step${d.steps === 1 ? "" : "s"} in ${duration(d.ms)}${d.failed ? `, ${d.failed} failed` : ""}`;

  return { target, reason, splitDetail, numbers, card, changeLine, create, duration, summary, summaryLine, log, finished, doneLine };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSSteps;
