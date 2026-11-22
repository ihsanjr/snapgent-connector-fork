#!/usr/bin/env node
// Stages canonical runtime assets from ../snapgent-extension/ into snapgent-app/extension/
// strictly for electron-builder packaging (never committed to Git).
const fs = require("fs");
const path = require("path");

const appDir = path.resolve(__dirname, "..");
const extSrc = path.resolve(appDir, "..", "snapgent-extension");
const extDst = path.join(appDir, "extension");

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function syncAssets() {
  if (!fs.existsSync(path.join(extSrc, "core", "main.js"))) {
    throw new Error(`Canonical extension source not found at ${extSrc}`);
  }
  fs.rmSync(extDst, { recursive: true, force: true });
  fs.mkdirSync(extDst, { recursive: true });
  fs.copyFileSync(path.join(extSrc, "overlay.css"), path.join(extDst, "overlay.css"));
  copyDir(path.join(extSrc, "core"), path.join(extDst, "core"));
  copyDir(path.join(extSrc, "providers"), path.join(extDst, "providers"));
  return { extSrc, extDst };
}

if (require.main === module) {
  const { extSrc: s, extDst: d } = syncAssets();
  console.log(`Synced canonical extension assets from ${s} -> ${d}`);
}

module.exports = { syncAssets };
