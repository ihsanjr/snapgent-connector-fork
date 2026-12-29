// SPDX-License-Identifier: GPL-3.0-or-later
// core/handoff.js - Context Relay: when the AI driving a session hits a usage
// limit or breaks in a way the loop cannot recover from, the session moves to
// another AI chat with a compact transcript, so the work continues instead of
// stopping. PURE logic, zero DOM: loaded by the content scripts, the background
// worker (importScripts) and node tests alike.
//
// The content script decides WHY a loop ended (reasonFor) and packs the
// conversation (buildPacket). The background worker decides WHERE it goes next
// (pickNext) and opens that provider's tab with the packet as the first task.
const ZSHandoff = (() => {
  "use strict";

  // Providers in the order a handoff tries them. Users can reorder or trim this
  // list (storage key zsHandoffPrefs.order). aimode is last: it needs the
  // two-phase bootstrap and is the slowest to come up.
  const DEFAULT_ORDER = [
    "claude", "chatgpt", "gemini", "deepseek", "qwen", "kimi",
    "glm", "grok", "mistral", "meta", "arena", "aimode",
  ];
  const DEFAULT_PREFS = Object.freeze({ enabled: true, maxHops: 3, order: DEFAULT_ORDER });

  // Site messages that mean "this account cannot answer right now". Matched only
  // on SHORT final replies (see isUsageLimitText) so a model that merely talks
  // about rate limits in a long answer never triggers a handoff.
  const USAGE_LIMIT_RES = [
    /you(?:'|’)?ve (?:hit|reached) (?:your|the) (?:current )?(?:usage|message|daily|free|plan)?\s*(?:limit|cap)/i,
    /(?:usage|message|rate|daily|hourly) (?:limit|cap) (?:reached|exceeded|hit)/i,
    /\b(?:reached|hit|exceeded) (?:the|your) (?:usage|message|rate|daily) limit/i,
    /out of (?:free )?messages/i,
    /too many (?:requests|messages)/i,
    /\b429\b.*(?:rate|limit|requests)/i,
    /(?:limit|quota) (?:will )?resets? (?:at|in|on)/i,
    /try again (?:after|at|in) \d/i,
    /upgrade (?:to|your plan).{0,40}(?:continue|more messages|keep chatting)/i,
    /server (?:is )?(?:busy|overloaded|at capacity)/i,
    /(?:something went wrong|an error occurred).{0,60}(?:try again|regenerate)/i,
    // Indonesian UI strings (localised ChatGPT / Gemini / Claude).
    /(?:batas|limit) (?:penggunaan|pesan|harian) (?:tercapai|telah tercapai|habis)/i,
    /anda telah mencapai batas/i,
    /terlalu banyak permintaan/i,
    /coba lagi (?:nanti|dalam|setelah)/i,
  ];
  const LIMIT_TEXT_MAX = 1500;

  function isUsageLimitText(text) {
    const t = String(text || "").trim();
    if (!t || t.length > LIMIT_TEXT_MAX) return false;
    return USAGE_LIMIT_RES.some((re) => re.test(t));
  }

  // Error codes the loop already produces (core/main.js agentLoop) mapped to a
  // handoff reason. Anything not listed is not worth leaving the chat for.
  const CODE_REASONS = {
    http_429_rate_limit: "rate_limit",
    captcha_sorry: "blocked",
    http_413_too_long: "context_limit",
    mtid_expired: "session_expired",
    empty_reply: "empty_reply",
  };

  // res: the last waitForResponse() result the loop broke on (kind, errorCode, text).
  // Returns a short reason string, or null when the loop ended normally.
  function reasonFor(res, extra) {
    if (!res || typeof res !== "object") return null;
    const code = (extra && extra.errorCode) || res.errorCode || "";
    switch (res.kind) {
      case "fast_fail":
        return CODE_REASONS[code] || "provider_error";
      case "context_limit":
      case "too_long":
        return code === "http_429_rate_limit" ? "rate_limit" : "context_limit";
      case "timeout":
        return "timeout";
      case "fallback_turn":
        return "stalled";
      case "empty":
        return "empty_reply";
      case "text":
        return isUsageLimitText(res.text) ? "usage_limit" : null;
      default:
        return null;
    }
  }

  const REASON_TEXT = {
    rate_limit: "hit a rate limit",
    usage_limit: "reached its usage limit",
    blocked: "was blocked by a captcha",
    context_limit: "ran out of context (conversation too long)",
    session_expired: "lost its session",
    timeout: "stopped responding (timed out)",
    stalled: "stopped producing replies",
    empty_reply: "returned empty replies",
    provider_error: "failed with a provider error",
    manual: "was switched out by the user",
    cooldown_over: "is handing the task back",
  };

  function describeReason(reason) {
    return REASON_TEXT[reason] || "stopped unexpectedly";
  }

  function squeeze(text, max) {
    const t = String(text || "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
    if (t.length <= max) return t;
    const head = Math.max(0, Math.floor(max * 0.6));
    const tail = Math.max(0, max - head - 20);
    return t.slice(0, head) + "\n[... cut ...]\n" + t.slice(t.length - tail);
  }

  // turns: [{ role: "user" | "assistant" | "tool", text }], oldest first.
  // Returns the prompt the next AI receives as its first task (after the normal
  // snapgentV3 system prompt), capped at maxChars.
  function buildPacket(opts) {
    const o = opts || {};
    const maxChars = Math.max(2000, Math.min(Number(o.maxChars) || 14000, 60000));
    const turns = Array.isArray(o.turns) ? o.turns.filter((t) => t && t.text) : [];
    const from = o.fromName || o.fromProvider || "the previous AI";
    const hop = (Number(o.hop) || 0) + 1;
    const target = o.target && o.target !== "none" ? o.target : "the selected MCP target";
    const firstUser = turns.find((t) => t.role === "user");
    const rawGoal = o.goal || (firstUser && firstUser.text) || "(not captured)";

    const opening = o.back
      ? `[SNAPGENT HANDOFF #${hop}] Your cooldown ended, so this task is back with you. ` +
        `${from} covered it in the SAME workspace (${target}). `
      : `[SNAPGENT HANDOFF #${hop}] ${from} ${describeReason(o.reason)}, so you are taking over ` +
        `the SAME task in the SAME workspace (${target}). `;
    // Packet v2: carry the task and worker identity so every profile that
    // picks the chain up knows which profile:provider worker owns the task.
    const v2Bits = [];
    if (o.taskId) v2Bits.push(`task=${String(o.taskId).slice(0, 64)}`);
    if (o.fromWorker) v2Bits.push(`from_worker=${String(o.fromWorker).slice(0, 100)}`);
    if (o.toWorker) v2Bits.push(`to_worker=${String(o.toWorker).slice(0, 100)}`);
    const v2 = v2Bits.length ? `\n[HANDOFF V2 ${v2Bits.join(" ")}]\n` : "";
    const headerPrefix =
      opening + v2 + `Do not start over and do not repeat ` +
      `work that the transcript shows as done. Read the transcript, check the current state ` +
      `with a read-only command if needed, then continue from where it stopped. When the task ` +
      `is finished, give a short summary.\n\n` +
      `== Original request ==\n`;
    const headerSuffix = `\n\n== Recent transcript (oldest first) ==\n`;
    const footer =
      `\n== Your next step ==\nContinue the task above. ` +
      (o.lastAction ? `The last thing in progress was: ${squeeze(o.lastAction, 400)}\n` : "");

    const maxGoalChars = Math.max(0, Math.min(3000, maxChars - headerPrefix.length - headerSuffix.length - footer.length));
    const goal = squeeze(rawGoal, maxGoalChars);
    const header = headerPrefix + goal + headerSuffix;

    const label = { user: "USER", assistant: "AI", tool: "TOOL RESULT" };
    const caps = { user: 1500, assistant: 2000, tool: 700 };
    // Reserve space for potential "(N older turns omitted)\n" note so output never exceeds maxChars.
    const noteReserve = 36;
    let budget = Math.max(0, maxChars - header.length - footer.length - noteReserve);
    const picked = [];
    let skippedFirstUser = false;
    // Newest first until the budget runs out, then reverse into reading order.
    for (let i = turns.length - 1; i >= 0 && budget > 200; i--) {
      const t = turns[i];
      if (t === firstUser && picked.length > 0 && goal.length > 0) {
        // The goal is already quoted above; skip repeating it verbatim.
        skippedFirstUser = true;
        continue;
      }
      const line = `${label[t.role] || "NOTE"}: ${squeeze(t.text, caps[t.role] || 800)}\n`;
      if (line.length > budget) {
        if (picked.length === 0) picked.push(line.slice(0, budget));
        break;
      }
      picked.push(line);
      budget -= line.length;
    }
    picked.reverse();
    const omitted = Math.max(0, turns.length - picked.length - (skippedFirstUser ? 1 : 0));
    const note = omitted > 1 ? `(${omitted} older turns omitted)\n` : "";
    const out = header + note + picked.join("") + footer;
    return out.length <= maxChars ? out : out.slice(0, maxChars);
  }

  function normalizePrefs(raw) {
    const p = raw && typeof raw === "object" ? raw : {};
    const order = Array.isArray(p.order)
      ? p.order.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean)
      : DEFAULT_ORDER.slice();
    const maxHops = Number.isFinite(Number(p.maxHops)) ? Math.max(0, Math.min(Number(p.maxHops), 10)) : DEFAULT_PREFS.maxHops;
    return { enabled: p.enabled !== false, maxHops, order: order.length ? order : DEFAULT_ORDER.slice() };
  }

  // Next provider: first in `order` that has a URL, is not the one that failed,
  // was not already tried in this chain, and is not cooling down.
  function pickNext(opts) {
    const o = opts || {};
    const order = Array.isArray(o.order) && o.order.length ? o.order : DEFAULT_ORDER;
    const tried = new Set((o.chain || []).concat(o.from ? [o.from] : []).map((x) => String(x).toLowerCase()));
    const available = o.available
      ? new Set(Array.from(o.available, (x) => String(x || "").toLowerCase()))
      : null;
    const now = Number(o.now) || Date.now();
    const cooling = o.cooldowns || {};
    for (const prov of order) {
      const id = String(prov || "").toLowerCase();
      if (!id || tried.has(id)) continue;
      if (available && !available.has(id)) continue;
      const until = cooling[id];
      if (until && until > now) continue;
      return id;
    }
    return null;
  }

  function homeReady(home, from, now, currentWorker) {
    const until = Number(home && home.until) || 0;
    const hp = home && home.provider ? String(home.provider).toLowerCase() : "";
    const fp = from ? String(from).toLowerCase() : "";
    const hw = home && home.worker_id ? String(home.worker_id).toLowerCase() : "";
    const cw = currentWorker ? String(currentWorker).toLowerCase() : "";
    if (hw && cw && hw !== cw) return false;
    return !!(hp && hp !== fp && until > 0 && until <= (now || Date.now()));
  }

  return {
    DEFAULT_ORDER,
    DEFAULT_PREFS,
    USAGE_LIMIT_RES,
    isUsageLimitText,
    reasonFor,
    describeReason,
    buildPacket,
    normalizePrefs,
    pickNext,
    homeReady,
  };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSHandoff;
