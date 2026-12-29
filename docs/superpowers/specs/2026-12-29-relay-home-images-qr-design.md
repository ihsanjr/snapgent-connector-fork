# Relay Comes Home, Screenshots Across Handoffs, and Sub-In Remote QR Pairing

Date: 2026-12-29  
Status: Implemented & live-verified (not yet committed)  
Scope: `snapgent-extension`, `snapgent-android`, `snapgent_remote.py`

## Overview

Three roadmap items implemented and verified end-to-end against live Chrome tabs and a physical Android 16 phone (TECNO CM5):

1. **Relay comes home** — when a rate-limited / usage-limited AI's cooldown expires, the stand-in AI hands the task back to the original ("home") provider after its next tool result, carrying a rolling summary of what happened while it was away.
2. **Screenshots survive handoffs** — the last tool-returned image batch travels across handoffs (in memory in the background worker, capped at 4 images). Non-vision providers skip attaching it to the composer while keeping it for the next vision-capable provider.
3. **QR pairing for Sub-In Remote** — the Android app encodes its relay settings, device ID, and current password into a QR dialog; the PC decodes it from a screenshot or webcam via OpenCV and delegates straight to the existing `_cmd_pair` flow.

Unrelated uncommitted edits already present in the workspace (`ai_gateway.py`, `snapgent-extension/core/config.js`, `snapgent-extension/popup.html`, `snapgent-extension/popup.js`, `snapgent-extension/test-config-session.js`, `snapgent-extension/test-popup.js`, `test_ai_gateway.py`) were left untouched.

---

## 1. Relay Comes Home

### Files
- [handoff.js](../../../snapgent-extension/core/handoff.js)
- [background.js](../../../snapgent-extension/background.js)
- [main.js](../../../snapgent-extension/core/main.js)
- [test-handoff.js](../../../snapgent-extension/test-handoff.js)

### Design & Contracts
- **Cooldown classification fix (`background.js` `markBrowserProviderFailure`)**
  - Expanded `isRateLimit` from `/429|rate[\s-]?limit|too many requests|quota|limit reached/i` to `/429|rate[\s_-]?limit|usage[\s_-]?limit|too many requests|quota|limit reached/i`.
  - Previously, `handoff:rate_limit` and `handoff:usage_limit` fell through to `BROWSER_COOLDOWN_MS` (60s) instead of `BROWSER_RATE_LIMIT_COOLDOWN_MS` (120s).
- **Pure helper & packet text (`core/handoff.js`)**
  - Added `REASON_TEXT.cooldown_over = "is handing the task back"`.
  - Added `homeReady(home, from, now)`: returns `true` only when `home.provider` is non-empty, differs from `from` (case-insensitive), `home.until > 0`, and `home.until <= (now || Date.now())`.
  - Updated `buildPacket` opening line when `o.back === true`:
    `[SNAPGENT HANDOFF #<hop>] Your cooldown ended, so this task is back with you. <from> covered it in the SAME workspace (<target>).`
- **Routing (`background.js` `startHandoff`)**
  - Normalizes `msg.home.provider` through `SUBAGENT_PROVIDER_ALIASES` and lowercase.
  - Skips re-penalizing `from` when `reason === "cooldown_over"`.
  - Computes `goingHome = !manual && api.homeReady(home, from) && !!SUBAGENT_PROVIDER_URLS[home.provider] && !getBrowserProviderCooldown(home.provider)`.
  - Rejects `reason === "cooldown_over"` with `"The original AI is not ready yet."` if `goingHome` is false.
  - On `goingHome`, routes directly to `home.provider`, resets `chain` to `[next]`, and clears `nextHome` to `null`.
  - Otherwise preserves an existing `home`, or initializes `{ provider: from, until: cd.until }` when `reason` is `rate_limit` or `usage_limit`.
  - Persists `relayLog` (last 60 entries) on the in-memory `pendingHandoffs` entry (no alarm required — `until` travels with the task, so it survives service worker restarts if `browserProviderCooldowns` is empty).
- **Content script lifecycle (`core/main.js`)**
  - Added state fields on `A`: `handoffHome: null`, `relayLog: []`, `wentHome: false`.
  - In `handoff.send(reason, extraTurns = [])`: builds rolling `relayLog` (last 60 entries, skipping `[SNAPGENT HANDOFF` boilerplate, each text capped at 2,000 chars), sets `back = reason === "cooldown_over"` (so another failure while home is still cooling never lies and says "your cooldown ended"), and sends `home` and `relayLog` to `zs-handoff-request`.
  - In `handoff.claim()`: restores `A.handoffHome` and `A.relayLog`.
  - Added `handoff.homeReady()`: checks `api && prefs && prefs.enabled && (A.handoffHop || 0) < prefs.maxHops && api.homeReady(A.handoffHome, P.id)`.
  - In `agentLoop` right after a tool finishes and `images.consumed` logs (before submitting tool feedback to the stand-in): if `!A.subagent && !A.userStopped && handoff.homeReady()`, calls `handoff.offer("cooldown_over", { extraTurns: [{ role: "tool", text: feedback }] })`. If accepted, sets `A.wentHome = true` and breaks out of the loop; otherwise clears `A.handoffHome`.
  - In `agentLoop` `finally`:
    - Excludes `A.wentHome` from `A.queueClean` so queued messages don't flush to the stand-in.
    - Suppresses `ZSSteps.finished(...)` and trailing `handoff.offer(handoffReason)` when `A.wentHome` is true.
    - Clears `A.handoffHome = null` and `A.relayLog = []` when the task genuinely finishes (`!A.wentHome && A.queueClean`).

### Known Limits
- Cooldown uses the extension's internal timer (120s for rate/usage limits), not the reset timestamp displayed by the chat site, so it may return before the account resets.
- Return trips count toward `prefs.maxHops`.

---

## 2. Screenshots Survive Handoffs

### Files
- [main.js](../../../snapgent-extension/core/main.js)
- [background.js](../../../snapgent-extension/background.js)
- [test-handoff.js](../../../snapgent-extension/test-handoff.js)

### Design & Contracts
- Added `A.lastImages = null`.
- In `runTool`: saves `A.lastImages = r.images` alongside `A.pendingImages = r.images`.
- In `handoff.send`: passes `images: A.lastImages || null` in `zs-handoff-request`.
- In `background.js` `startHandoff`: stores `images: Array.isArray(msg.images) ? msg.images.slice(-4) : null` in the in-memory `pendingHandoffs` entry (avoids `chrome.storage` quota limits).
- In `handoff.claim`: passes `initialImages: images` to `startSession(...)`, and appends `\n\n(The previous AI's last screenshot is attached to this message.)` only when `P.supportsVision` is true.
- In `startSession`: sets `A.lastImages = (opts && opts.initialImages) || null` (clearing stale screenshots from previous tasks, while retaining `initialImages` on non-vision providers so a later vision hop still receives them) and calls `submitAndGetBase(opts.initialUserTask.trim(), P.supportsVision ? A.lastImages : null)`.

### Provider `supportsVision` Snapshot (as of 2026-12-29)
- `true`: `gemini`, `glm`, `kimi`, `meta`, `arena`
- `false`: `chatgpt`, `claude`, `grok`, `mistral`, `aimode`, `ptero`, `qwen-coder`

### Known Limits
- Carries images returned by MCP tools (`r.images`), not images generated directly inside the chat site's reply DOM.

---

## 3. QR Pairing for Sub-In Remote

### Files
- [build.gradle.kts](../../../snapgent-android/app/build.gradle.kts)
- [MainActivity.kt](../../../snapgent-android/app/src/main/java/dev/snapgent/remote/MainActivity.kt)
- [snapgent_remote.py](../../../snapgent_remote.py)
- [test_remote.py](../../../test_remote.py)

### Design & Contracts
- **Android (`snapgent-android`)**
  - Added dependency `com.google.zxing:core:3.5.3`.
  - Added `Show pairing QR` button below `New password` in `MainActivity.buildUi()`.
  - `showPairQr()` saves relay inputs, validates non-blank relay URL, encodes JSON payload `{"v":1,"relay":"...","rk":"...","id":"...","pw":"..."}` as a 640×640 QR bitmap, and shows it in an `AlertDialog`.
- **PC CLI (`snapgent_remote.py`)**
  - Added `_read_qr(image: str) -> str` using `cv2.QRCodeDetector()` (reads `--image` file, or polls webcam index 0 for ~30 seconds).
  - Added `_cmd_scan(args)` handling missing `opencv-python` (`ImportError`), validating `isinstance(data, dict)`, `data["v"] == 1`, and `ws://` / `wss://` relay scheme, then delegating to `_cmd_pair`.
  - Registered subcommand: `python snapgent_remote.py scan [--image <path>] [--name <label>]`.

### Security Note
- The QR currently embeds the device's active password and relay key (not a one-time token). Delete any QR screenshot immediately after pairing and tap **New password** in the app once paired.

---

## 4. Verification Report (2026-12-28 / 2026-12-29)

### Automated Checks
| Check | Result |
|---|---|
| `node --check snapgent-extension/core/handoff.js` | PASS |
| `node --check snapgent-extension/background.js` | PASS |
| `node --check snapgent-extension/core/main.js` | PASS |
| `node snapgent-extension/test-handoff.js` | PASS (all assertions, incl. new relay-home & screenshot checks) |
| `node snapgent-extension/test-background.js` | PASS (exit 0) |
| `python -m unittest test_remote.py` | PASS (`Ran 17 tests`, incl. `QrScanTests`) |
| `.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug` (JDK 21) | PASS (`BUILD SUCCESSFUL in 1m 12s`, 16 executed / 23 up-to-date; APK ~8.0 MB) |

### Environment Findings
- Default `JAVA_HOME=E:\app\jdk-25.0.5.1+2` fails under Gradle 8.11.1 with bare `25.0.5.1`.
- Cached JDK 17 (`C:\Users\ENKIU\.gradle\jdks\eclipse_adoptium-17-amd64-windows.2`) fails with `Could not initialize class sun.util.calendar.ZoneInfoFile`.
- JDK 21 (`C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot`) builds and passes unit tests cleanly (only pre-existing `statusBarColor` deprecation warning at `MainActivity.kt:63`).
- `cv2` (OpenCV `4.14.0`) is installed in the local Python environment.
- In PowerShell 5.1, `adb exec-out screencap -p > file.png` corrupts PNG bytes (UTF-16LE redirection); use `adb shell screencap -p /sdcard/...` + `adb pull` + `adb shell rm`.
- Non-daemon shell commands tear down the `adb` server job object on exit, dropping `adb reverse tcp:21118 tcp:21118`; keeping `adb reverse` alive in a persistent process lets the phone stay connected to a local relay.

### Live Verification
| Feature | Result | Evidence |
|---|---|---|
| **QR pairing** | PASS | Installed `app-debug.apk` on TECNO CM5 (Android 16) via `adb install -r`; opened `Show pairing QR`; decoded `(2436×1080)` screenshot (`v: 1`, `id`/`pw`/`relay`/`rk` present); ran `snapgent_remote.py scan --image ...` against local `snapgent_relay.py` + `adb reverse tcp:21118 tcp:21118` -> `Paired with TECNO TECNO CM5 (Android 16).` (`device_id 129247675`). Temp PNG deleted on both phone and PC. |
| **Relay forward (`claude -> chatgpt`)** | PASS | Service worker `startHandoff` with `reason: "usage_limit"`, `target: "files"` returned `{ok: true, to: 'chatgpt', hop: 1}`. ChatGPT claimed packet, loaded 18 `My files` commands, executed `files/list_dir` (239 lines, 77ms). |
| **Relay return home (`chatgpt -> claude`)** | PASS | Pending handoff with expired `home: { provider: "claude", until: now - 1000 }` triggered **Move now** on ChatGPT after `list_dir`. New Claude tab claimed handoff, loaded 18 `My files` commands, received transcript showing `list_dir` already completed (238 items), and did not repeat it. |
| **Screenshot across handoff (non-vision)** | PASS | Sent 64×64 solid green PNG to ChatGPT (`supportsVision: false`): ChatGPT replied no image was attached (expected gating). |
| **Screenshot across handoff (vision)** | PASS | Sent same 64×64 solid green PNG to Gemini (`supportsVision: true`): green square attached cleanly with `(The previous AI's last screenshot is attached to this message.)` note; Gemini answered **"hijau (hijau cerah / lime green polos)"**. |
