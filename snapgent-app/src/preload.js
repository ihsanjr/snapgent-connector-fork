// SPDX-License-Identifier: GPL-3.0-or-later
// Sandboxed, context-isolated preload for the AI site BrowserView.
// Loads canonical extension scripts from the main process via zs:get-extension-bundle
// (snapgent-extension/ or staged extension/) so untrusted remote page scripts never
// see window.chrome or Node APIs.
const { ipcRenderer, webFrame } = require("electron");

const VERSION = "3.10.1";
const isTop = window.top === window;

if (isTop && location.protocol === "https:") {
  try {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.hasFocus = () => true;
  } catch {}

  const listeners = new Set();
  let lastError = undefined;
  const runtime = {
    get lastError() { return lastError; },
    getManifest: () => ({ version: VERSION }),
    sendMessage(msg, cb) {
      const p = ipcRenderer.invoke("zs:runtime", msg).then(
        (resp) => { lastError = undefined; if (cb) cb(resp); return resp; },
        (err) => { lastError = { message: String(err && err.message || err) }; if (cb) cb(undefined); lastError = undefined; }
      );
      return cb ? undefined : p;
    },
    onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
  };
  const local = {
    get(keys, cb) {
      const p = ipcRenderer.invoke("zs:storage-get", keys);
      if (cb) { p.then(cb); return undefined; }
      return p;
    },
    set(items, cb) {
      const p = ipcRenderer.invoke("zs:storage-set", items).then(() => { if (cb) cb(); });
      return cb ? undefined : p;
    },
  };
  const chromeShim = Object.freeze({ runtime: Object.freeze(runtime), storage: Object.freeze({ local: Object.freeze(local) }) });
  // Attached strictly to the preload isolated world; page MAIN world cannot read window.chrome.
  Object.defineProperty(window, "chrome", { value: chromeShim, writable: false, configurable: false });

  ipcRenderer.on("zs:push", (_e, msg) => {
    for (const fn of [...listeners]) { try { fn(msg, {}, () => {}); } catch {} }
  });

  async function inject() {
    let bundle;
    try {
      bundle = await ipcRenderer.invoke("zs:get-extension-bundle");
    } catch (e) {
      console.error("[snapgent] failed to load extension bundle", e);
      return;
    }
    if (!bundle) return;

    if (bundle.css) {
      try { webFrame.insertCSS(bundle.css); } catch {}
    }
    for (const s of bundle.mainWorldScripts || []) {
      try {
        await webFrame.executeJavaScript(s.code + `\n//# sourceURL=snapgent-main/${s.rel}`);
      } catch (e) {
        console.error("[snapgent] main-world inject failed", s.rel, e);
      }
    }
    // Same content-script injection order as snapgent-extension/manifest.json:
    // core/config.js, core/antislop-data.js, core/parser.js, core/guard.js, providers/<id>.js, core/main.js
    for (const s of bundle.isolatedScripts || []) {
      try {
        (0, eval)(s.code + `\n//# sourceURL=snapgent-ext/${s.rel}`);
      } catch (e) {
        console.error("[snapgent] isolated inject failed", s.rel, e);
        return;
      }
    }
  }

  const run = () => setTimeout(inject, 300);
  if (document.readyState === "complete" || document.readyState === "interactive") run();
  else window.addEventListener("DOMContentLoaded", run, { once: true });
}
