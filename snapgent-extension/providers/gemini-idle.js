// SPDX-License-Identifier: GPL-3.0-or-later
// providers/gemini-idle.js - idle callbacks for a hidden Gemini tab (runs in the MAIN world).
//
// WHY THIS EXISTS: Gemini puts its mode picker and its send handler in place from
// requestIdleCallback. Chrome all but stops idle callbacks while a page is hidden,
// and the worker window is hidden whenever it is minimized or another window covers
// it. The composer then takes the text and the send button shows, but clicking it
// does nothing: "Subagent message could not be sent." (validated live on a guest
// page in a minimized window: 6 of 6 sends failed, 11 of 11 went out with this script).
//
// A hidden page draws no frames, so there is nothing an idle callback could disturb:
// run it right away, through a MessageChannel because hidden timers are throttled
// too. A visible page keeps the browser's own idle callbacks. Registered with
// "world": "MAIN", run_at "document_start" so it is in place before Gemini's app.
(() => {
  "use strict";
  if (window.__zsGeminiIdle || typeof window.requestIdleCallback !== "function") return;
  window.__zsGeminiIdle = true;

  // A callback may ask for itself again and again. The browser spaces such a chain;
  // past this many links in a hidden page it is left to the browser again.
  const MAX_CHAIN = 50;
  const IDLE_MS = 50; // the longest idle period a browser grants

  const request = window.requestIdleCallback.bind(window);
  const cancel = window.cancelIdleCallback.bind(window);
  const waiting = new Map(); // id -> { callback, chain }
  let chain = 0; // links before the callback that runs now

  function run(id, deadline) {
    const job = waiting.get(id);
    if (!job) return;
    waiting.delete(id);
    chain = job.chain;
    try { job.callback(deadline); } finally { chain = 0; }
  }

  const channel = new MessageChannel();
  channel.port1.onmessage = (event) => {
    cancel(event.data);
    const end = performance.now() + IDLE_MS;
    run(event.data, { didTimeout: false, timeRemaining: () => Math.max(0, end - performance.now()) });
  };

  window.requestIdleCallback = (callback, options) => {
    const id = request((deadline) => run(id, deadline), options);
    waiting.set(id, { callback, chain: chain + 1 });
    if (document.hidden && chain < MAX_CHAIN) channel.port2.postMessage(id);
    return id;
  };
  window.cancelIdleCallback = (id) => {
    waiting.delete(id);
    cancel(id);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) for (const id of waiting.keys()) channel.port2.postMessage(id);
  });
})();
