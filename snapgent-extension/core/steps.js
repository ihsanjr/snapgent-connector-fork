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

  return { target, reason, splitDetail, numbers };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSSteps;
