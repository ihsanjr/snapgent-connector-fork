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

  // ── The record of a run ──────────────────────────────────────────────────
  // One step per command the agent ran, in this page's memory only: arguments
  // and results can hold private text, so they are never written to storage.
  // A step is { id, key, turn, name, target, category, phase, detail, sent,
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
    function open({ key = "", turn = "", name = "", target: about = "", category = "", sent = "" } = {}) {
      closeOpen();
      // A new chat gets its address in the middle of its first run.
      if (key) for (const s of steps) if (!s.key) s.key = key;
      const step = { id: nextId++, key: key || "", turn, name, target: about, category, phase: "run",
        detail: "", sent: body(sent), returned: "", tokIn: 0, tokOut: 0, ms: 0, at: now() };
      steps.push(step);
      if (steps.length > max) steps = steps.slice(-max);
      changed();
      return step.id;
    }
    const of = (key) => steps.filter((s) => s.key === (key || ""));
    return {
      open, settle, closeOpen,
      list: (key) => of(key).map(copy),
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

  return { target, reason, splitDetail, numbers, create, duration, summary, summaryLine, log, finished, doneLine };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSSteps;
