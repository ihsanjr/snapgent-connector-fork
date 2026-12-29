# Handoff notes

For the next maintainer or coding agent. Updated 1 Dec 2026, version 3.12.0, branch `sync/upstream-v3.9.15`. The fork is now called **Sub-In Connect** (see `NOTICE`).

`.snapgent/HANDOFF.md` is a private, git-ignored scratch file. This file is the tracked one.

## Update - 29 Dec 2026 (Mode Developer, Auto-Reload, Connector run_command, Shortcuts)

Semua perubahan di bawah masih **uncommitted**, dicampur dengan pekerjaan 29 Dec sebelumnya (multi-profile, handoff broker, Android console, Relay Home, QR pairing) yang juga belum di-commit.

- **`files_policy.py` - akses `run_command` di folder Sub-In Connect.** `_closed()` sekarang membolehkan aksi `run` di `places.connector` **hanya saat `ZS_DEV_MODE=1`**. Mode normal: `run_command` dengan `cwd` di folder connector ditolak `never`; `write_file`/`edit_file`/delete tetap `never` di semua mode; `config.json` tetap tidak bisa dibaca lewat `read_file`. Saat Mode Developer, `run_command` tetap `ask` (`destructive_tool`) dan menunggu approval; `turbo`/`autoApproveDestructive` tetap bisa melewatinya, jadi jangan pakai Turbo saat Mode Developer.
- **Mode Developer + auto-reload (`bridge.py`, `auto_reload.py`, `start.bat`, `snapgent-extension/`).**
  - `auto_reload.py` (baru) memantau `*.py` runtime di root (tanpa `test_*.py` dan `setup-config.py`), `config.json`, dan file runtime `snapgent-extension/` (tanpa `test-*.js`/`README.md`).
  - Default source run: auto-reload aktif. Perubahan modul MCP / `config.json` me-restart MCP server; perubahan modul inti bridge (`bridge.py`, `ai_gateway.py`, `handoff_broker.py`, `native_host.py`, `snapgent_security.py`, `auto_reload.py`) keluar dengan kode **75** dan `start.bat` loop me-relaunch bridge (`ZS_BRIDGE_WRAPPER=1`).
  - Perubahan extension mengirim frame `extension_reload`; `background.js` memanggil `chrome.runtime.reload()`, dan `core/main.js` me-reload tab AI yang idle setelah konteks lama mati. Tab yang sedang bekerja tetap menampilkan banner "Reload this page".
  - **`ZS_DEV_MODE=1` mematikan auto-reload** (return `False` di `_auto_reload_enabled`), jadi editan baru aktif setelah restart manual. Mati juga untuk `bridge.exe` frozen, atau via `ZS_AUTO_RELOAD=0` / `--no-auto-reload`.
  - Perintah start: normal `.\start.bat`; developer `$env:ZS_DEV_MODE="1"; .\start.bat` (di jendela PowerShell baru untuk kembali normal).
- **Desktop shortcuts (di luar repo, `C:\Users\ENKIU\Desktop`).**
  - `Sub-In Connect.lnk` -> normal (`cmd /c "set ZS_DEV_MODE=& call C:\Users\ENKIU\Documents\snapgent-connector-main\start.bat"`), `WindowStyle = 7` (minimised), icon `C:\Users\ENKIU\.snapgent\icons\subin-connect.ico` (disalin dari `assets/icon.ico`, 16–256).
  - `Sub-In Connect (Developer).lnk` -> `set ZS_DEV_MODE=1& call ...start.bat` (tanpa spasi sebelum `&` supaya nilainya persis `1`), `WindowStyle = 7` (minimised), icon `C:\Users\ENKIU\.snapgent\icons\subin-connect-dev.ico` (disalin dari `assets/icon-dev.ico`, 16–256, border amber `#FFB454` + badge `DEV`).
  - Gotcha Windows: folder repo `Documents\snapgent-connector-main\assets\` punya ACL `Mandatory Label\Low Mandatory Level:(I)(NW)` sehingga Explorer/SHGetFileInfo diam-diam mengosongkan `IconLocation` dan menampilkan ikon putih kosong. Simpan salinan `.ico` yang dipakai shortcut di `~/.snapgent/icons/`.
- **Pairing HP Expansion v2 (implemented & unit-tested, 29 Dec 2026; belum di-install ulang ke HP).**
  - `RemoteService.kt`: otomatis `prefs.rotatePassword()` setelah `Commands.pair()` berhasil (one-time pairing).
  - `MainActivity.kt` & `AndroidManifest.xml`: QR dialog sekarang punya `exp` 120 s, countdown live, tombol **Copy link** (`subin://remote?...`), **Regenerate**, auto-rotate saat expired; intent-filter `subin://bridge` & `subin://remote`; tombol **Copy ID** / **Copy password**; di **PC bridge console**: **Paste pairing code / link**, **Disconnect**, tampilan `routing`, daftar **Worker cooldowns** + tombol **Clear** / **Clear all cooldowns**, plus fix mojibake `U+FFFD` -> `·`.
  - `ConsoleProtocol.kt` & `ConsoleClient.kt`: `Cooldown`, `routing`, `clearCooldownAction`, pure-JVM `parsePairingInput` (JSON + `subin://` + cek `exp`), dan auto-refresh saat event `profiles`.
  - `bridge.py`: aksi console `clear_cooldown` (wajib approver token, broadcast `profiles`).
  - `snapgent_remote.py`: `scan` menolak QR dengan `exp` kedaluwarsa; subcommand baru `bridge-pair` (`--url`/`--host`/`--port`, `--readonly`, `--ttl`, `--out`, `--push-adb`, `--serial`).
  - Verifikasi: `python -m unittest test_remote.py test_bridge.py` -> **58 passed**; Android `.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug` (JDK 21) -> **`BUILD SUCCESSFUL in 53s`**.
- **Android Task Dispatch + Auto-JB Sync (implemented & unit-tested, 29 Dec 2026; belum di-install ulang ke HP / belum dites live).**
  - `bridge.py`: tambah `AUTO_JB_PATH` (`~/.snapgent/auto-jb.json`, env `ZS_AUTO_JB_PATH`), `_normalize_auto_jb`, `_auto_jb_summary` (ringkas tanpa teks prompt penuh), `_update_auto_jb` (full/partial), `_dispatch_new_task` (memakai ulang `handoff_dispatch` + `TaskLedger`), pesan WS `get_auto_jb`/`set_auto_jb` (broadcast `auto_jb_updated`, wajib approver), `console_action` `dispatch` & `set_auto_jb`, plus field `providers`, `targets`, dan `auto_jb` di `console_state`.
  - `snapgent-extension/background.js`: sinkronisasi dua arah `zsAutoJb` dengan anti-echo signature (`lastAutoJbSig`, `autoJbUpdatedAt`) — tarik saat `client_hello_ack`, dorong saat `chrome.storage.onChanged` (approver), terima `auto_jb_updated` lalu tulis ke `chrome.storage.local` (otomatis memperbarui popup & tab AI).
  - Android (`ConsoleProtocol.kt`, `ConsoleClient.kt`, `MainActivity.kt`): tambah section **Send task to AI** (spinner provider/profile/MCP target + prompt + tombol kirim) dan **Auto-JB auto-pick** (`resolveAutoJbPresetName` mirroring `core/config.js` `resolveAutoJbContent` — tanpa dropdown preset manual, cukup preview otomatis sesuai provider yang dipilih + 1 tombol ON/OFF), auto-refresh saat `auto_jb_updated`.
  - Sync fix (`bridge.py`, `background.js`, `popup.js`): union/merge preset via `merge_auto_jb`, tombstone hapus hanya dari pesan eksplisit `zs-auto-jb-delete-preset`/`delete_auto_jb_preset` (menghilangkan bug ping-pong `removedPresets` dari `storage.onChanged`), canonical `autoJbSignature` + flag `applyingRemoteAutoJb`. Preset terpulihkan live di `~/.snapgent/auto-jb.json`: `Sonnet 5.6`, `Opus 5`, `Deepseek WEB`.
  - Verifikasi: `node --check background.js popup.js`, `test-background.js`, `test-popup.js` (**152/152**), `python -m unittest test_bridge.py` (**40/40**); Android `.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug` (JDK 21) -> **`BUILD SUCCESSFUL in 52s`** + `adb install -r` -> `Success`.
- **Android UI/UX Overhaul (29 Dec 2026; 4-tab nav + sidebar drawer + 3 themes).**
  - Tambah `UiTheme.kt` (`SubInThemes`: `FOREST`, `OLED`, `CREAM` selaras `popup.html`, murni hex `Int` supaya bisa di-unit-test di JVM, plus `UiKit` builder dengan `RippleDrawable`, 48dp modal pickers, pills, callout cards), 7 vector icon (`ic_menu`, `ic_nav_console`, `ic_nav_tasks`, `ic_nav_phone`, `ic_nav_settings`, `ic_theme`, `ic_qr`), `ic_launcher_background` -> `#07120E`, string EN+ID.
  - `Prefs.kt` (`themeMode`, `lastTab`), `ConsoleClient.kt` (`isConnected`, `connecting` anti double-dial), `MainActivity.kt` dirombak jadi sticky Top Bar (`PC`/`HP` live dots + menu + theme toggle), Urgent Banner global, Bottom Nav 4 tab (`Console`, `Activity`, `Phone`, `Settings`) dengan badge jumlah approval/task aktif, Slide-out Sidebar Drawer kiri (288dp + scrim + back handler API 33+ & fallback), auto-connect bridge saat `onResume()`, password ter-mask (`Show`/`Hide`), 2-tap armed **Emergency stop** (3 s auto-disarm), setup strip pintar (ringkas hijau kalau Accessibility + background sudah aktif).
  - Unit test baru: `UiThemeTest.kt`. Fix live Android 16: `applySystemBars()` dipindah setelah `setContentView()` (sebelumnya NPE `DecorView.getWindowInsetsController()`), plus `OnApplyWindowInsetsListener` untuk edge-to-edge `targetSdk 36` (padding Top Bar, Bottom Nav, dan Drawer).
  - Verifikasi: `.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug` (JDK 21) -> **`BUILD SUCCESSFUL`**, `adb install -r` -> `Success`, launch live di TECNO CM5 -> **0 `AndroidRuntime:E`**, auto-connect bridge hijau (`PC`), `Auto-JB -> Sonnet 5.6` langsung terisi.
- **Verifikasi yang sudah jalan.**
  - Sebelum edit Mode Developer: `python -m pytest -q` -> **490 passed, 22 subtests passed**; semua `snapgent-extension/test-*.js` lulus; `py_compile auto_reload.py bridge.py` bersih.
  - Live test Mode Developer: bridge dengan `ZS_DEV_MODE=1` menerima `files/run_command` di folder project sebagai `ask`, setelah approval hasilnya `Exit code: 0`.
  - Live test mode normal: bridge tanpa `ZS_DEV_MODE` menolak `run_command` di folder project.
- **Belum dikerjakan / sebelum commit.**
  - Tes Python **belum dijalankan ulang setelah gate `ZS_DEV_MODE`**. `test_files_policy.py::test_a_shell_command_in_the_connector_folder_asks_first` kemungkinan gagal karena sekarang defaultnya `never`; perlu update test (set `ZS_DEV_MODE=1` untuk kasus ask/turbo, tambah kasus normal `never`). Cek juga `test_auto_reload.py` untuk `_auto_reload_enabled` dengan `ZS_DEV_MODE=1`.
  - Semua perubahan repo masih uncommitted; commit ditunda. Jaga `popup.js`/`popup.html` tetap bersama perubahan multi-profile saat commit.

## Where things stand

| Item | State |
|---|---|
| Upstream merge | Done. `upstream/main` (`ce4132a`, V3.9.15) is an ancestor of the branch; merge commit `90bc38c`. |
| Android MCP | Done, `ad50dfb`. Unit-tested with a fake adb. Not yet tried end to end with a real phone in a chat session (no phone was connected when it was written; `python android_mcp.py --check` found adb but no device). |
| Context Relay | Done, `18eda7a`. Pure logic is unit-tested; the in-browser flow (banner, new tab, claim, session start) has not been run against live sites yet. |
| Sub-In Remote | Done. App builds (`app-debug.apk`, 3.8 MB), 8 Kotlin protocol tests pass with the same known-answer vectors as `test_remote.py`; relay + controller + Python fake phone tested end to end. **Run on a real phone** (TECNO CM5, Android 16, HiOS) through a local relay + `adb reverse`: install, relay registration, auto-reconnect, password pairing, pairing-key reconnect, remote info, screenshot (~250 ms), UI tree, global keys, `open_url` all work. `type_text` into Chrome's omnibox failed right after the tap; fixed in `4d529a3` (refresh + retry + clipboard-paste fallback) but the fix is not yet re-verified on the phone. The live view (`snapgent_remote.py view`) is not yet tried on the phone. |
| Name and look | Done, `06ee22f`. Sub-In Connect / Sub-In Remote, logo, mint-on-ink palette. Internal identifiers keep `snapgent` on purpose (list in `NOTICE`). |
| Docs | README rewritten with real screenshots (`docs/assets/screens/`) and a 44 s intro video (`docs/assets/intro.mp4`, GIF, source in `docs/video/`); project page `docs/index.html` and `snapgent-extension/README.md` rewritten (`035fb16`). |
| nightshift | Plugin installed; `CLAUDE.md` section and generated `.nightshift/repo-facts.md` committed (`c8d2146`). **repo-facts is not reviewed by a human yet**, and no staging branch is named. |
| Tests | Python 130 pass (`python -m pytest -q`); 12 extension suites pass; app and VS Code companion suites pass; `snapgent-android` 8 unit tests pass. |
| Release | Not tagged. `release-notes/v3.12.0.md` is ready. |

## Update — 29 Dec 2026 (Relay Home, Screenshot Carry-Over, QR Pairing)

All three items are implemented, unit-tested, built, and **live-verified** (still uncommitted; unrelated edits in `ai_gateway.py`, `snapgent-extension/core/config.js`, `snapgent-extension/popup.html`, `snapgent-extension/popup.js`, `snapgent-extension/test-config-session.js`, `snapgent-extension/test-popup.js`, and `test_ai_gateway.py` are untouched). Full spec & evidence: [docs/superpowers/specs/2026-12-29-relay-home-images-qr-design.md](superpowers/specs/2026-12-29-relay-home-images-qr-design.md).

- **Relay comes home** (`core/handoff.js`, `background.js`, `core/main.js`, `test-handoff.js`): fixed `markBrowserProviderFailure` to treat `rate[\s_-]?limit` and `usage[\s_-]?limit` as 120 s rate limits; added `homeReady`, `cooldown_over`, rolling `relayLog` (60 entries), `back = reason === "cooldown_over"`, `maxHops` guard in `homeReady()`, and `!A.wentHome` guards in `finally`. Live-verified `claude -> chatgpt` (`files/list_dir`, 77 ms) and return `chatgpt -> claude` (**Move now** banner, transcript delivered without repeating `list_dir`).
- **Screenshots survive handoffs** (`core/main.js`, `background.js`): carries `A.lastImages` (capped at 4) in memory on `pendingHandoffs`, clears stale images in `startSession`, preserves them across non-vision hops, and attaches only when `P.supportsVision` is true. Live-verified with a 64×64 green PNG: skipped on ChatGPT (`supportsVision: false`), attached and read as **"hijau (hijau cerah / lime green polos)"** on Gemini (`supportsVision: true`).
- **QR pairing for Sub-In Remote** (`snapgent-android/app/build.gradle.kts`, `MainActivity.kt`, `snapgent_remote.py`, `test_remote.py`): added `com.google.zxing:core:3.5.3`, `Show pairing QR` button/dialog, and `python snapgent_remote.py scan [--image <path>] [--name <label>]` with `cv2.QRCodeDetector()` (handles missing `opencv-python` and malformed QR payloads). Live-verified on TECNO CM5 (Android 16) via `adb install -r`, local `snapgent_relay.py`, and persistent `adb reverse tcp:21118 tcp:21118` -> paired `device_id 129247675`. Temp screenshots deleted on phone and PC.
- **Checks passed**: `node --check` (`handoff.js`, `background.js`, `main.js`), `node snapgent-extension/test-handoff.js`, `node snapgent-extension/test-background.js`, `python -m unittest test_remote.py` (17 tests), `.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug` with JDK 21 (`BUILD SUCCESSFUL in 1m 12s`).
- **Gotchas noted**:
  - `JAVA_HOME=E:\app\jdk-25.0.5.1+2` fails Gradle 8.11.1 (`25.0.5.1`); cached JDK 17 fails with `ZoneInfoFile`; use JDK 21 (`C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot`).
  - PowerShell 5.1 `adb exec-out screencap -p > file.png` corrupts PNGs (UTF-16LE); use `adb shell screencap -p /sdcard/...` + `adb pull` + `adb shell rm`.
  - Non-daemon shell commands tear down the `adb` server job object on exit, dropping `adb reverse`; keep it alive in a persistent process.
  - QR holds the current password and relay key (not one-time): tap **New password** in the app after pairing.

## Update — 29 Dec 2026 (Multi-Profile Hub, Handoff Broker, Android Remote Console)

Phase 1–5 implemented and unit-tested; full report in [docs/MULTI-PROFILE-ANDROID-CONSOLE-REPORT.md](MULTI-PROFILE-ANDROID-CONSOLE-REPORT.md). Debug APK built and installed on the TECNO CM5 via `adb install -r` (bridge is still loopback-only, so device testing uses `adb reverse tcp:17613 tcp:17613`).

- **Phase 1 — Profile registry** (`bridge.py`, `background.js`, `popup.html`, `popup.js`): per-profile `zs_profile_id` stays automatic; `zs_profile_label` is a display name in **Workers → Browser profiles**. Extensions send `profile_id`/`profile_label` in `client_hello`; bridge publishes `profiles`, dedupes by `profile_id`, handles `list_profiles` and `set_profile_label` (privileged UI only).
- **Phase 2 — Cross-profile handoff broker** (new `handoff_broker.py`, `bridge.py`, `background.js`): `route_handoff` with `same_provider_first`, `WorkerCooldowns` keyed `profile_id:provider` (rate/usage 120 s, blocked 180 s, other 60 s, manual/cooldown_over none), `TaskLedger`; bridge handles `handoff_request` → `handoff_dispatch` to target profile → `handoff_dispatch_result` → `handoff_result`; no target returns `{ok:false, fallback:true}` and the extension runs `startLocalHandoff`. Extra bridge requests: `handoff_status`, `list_tasks`, `get_task`, `update_task`, `record_task`, `clear_worker_cooldown`, `set_handoff_routing`.
- **Phase 3 — Ledger, packet v2, UI** (`core/handoff.js`, `core/main.js`, `popup.*`): packet header adds `[HANDOFF V2 task=… from_worker=… to_worker=…]`; `home` carries `profile_id`/`worker_id` and `homeReady` checks the current worker; extension reports `record_task`/`update_task` (`done`/`stopped`); popup **Task chain** card lists tasks across profiles. Ledger path `~/.snapgent/task-ledger.json` (env `ZS_TASK_LEDGER_PATH`), TTL 24 h, max 200 entries.
- **Phase 4 — Android remote console** (new `ConsoleProtocol.kt`, `ConsoleClient.kt`, `ConsoleProtocolTest.kt`; `bridge.py`, `MainActivity.kt`, `Prefs.kt`): `snapgent-console/v1` — `console_state` snapshot (profiles, tasks, cooldowns, routing, approval mode, emergency stop, approver-only `pending_approvals`) and `console_action` (`approve`, `move`, `stop`, `emergency_stop`, `clear_emergency_stop`); actions require the approver token, caller token is read-only. App adds a **PC bridge console** card. `build.gradle.kts` adds `testImplementation("org.json:json:20240303")` for JVM unit tests.
- **Phase 5 — Tests**: full `pytest` 468 passed + 22 subtests; all extension JS suites and `snapgent-app/test-app.js` pass (`test-queue.js` regex widened `{0,400}` → `{0,1200}` to account for the pre-existing home-handoff block); Android `gradlew testDebugUnitTest` and `assembleDebug` pass with JDK 21.
- **Open**: bridge still binds `127.0.0.1`; LAN opt-in mode + bridge QR pairing not built; popup per-worker cooldown list/`clear_worker_cooldown` UI not wired; UI bar chain display pending; changes still uncommitted.

## First things to verify by hand

1. **Context Relay on a live site.** Start a session on a free ChatGPT or Claude account until it hits its cap, or use **Move task to next AI** in the popup. Check: the banner appears, the next tab opens beside the old one, the session starts there with the `[SNAPGENT HANDOFF #1]` task, and the MCP target carries over.
2. **Android with a real phone.** Enable USB debugging, run `python android_mcp.py --check`, run the launcher, choose the `android` target, ask for a screenshot and a `tap_element`.
3. **Firefox.** Load the extension as a temporary add-on; the `key` field, the `sidePanel` permission and the `side_panel` key are Chrome-only and produce harmless warnings there. Check that the popup's panel button opens the sidebar (`sidebar_action`).
4. **Live view** at `http://127.0.0.1:17615/` while a tool runs.
5. **Sub-In Remote on a real phone.** Install `app-debug.apk`, run `snapgent_relay.py` locally plus `cloudflared tunnel --url http://127.0.0.1:21118`, start the app, pair with `snapgent_remote.py pair`, then try `view` and an AI `remote_connect`. Watch: accessibility screenshot permission on the vendor ROM, gesture dispatch, `ACTION_SET_TEXT` in apps with custom editors, and the foreground service surviving battery savers.

## Design decisions worth knowing

- **Live view port.** Upstream uses `PORT + 1` for its live view; the fork's AI gateway already owns that port, so the live view is `PORT + 2` (17615). The stream app rejects non-loopback `Host` headers and only reflects extension origins in CORS.
- **Origin policy.** Upstream's `_origin_allowed()` exists for compatibility but delegates to `snapgent_security.is_allowed_origin`, which also enforces the pinned extension ID. `_serve_bridge()` attaches the full `Bridge.process_request` gate (Host, Origin, tokens).
- **Fresh installs start on target `none`** (upstream V3.9.13). Tests that model a VS Code user set `zsSelectedMcpTarget: "vscode"` in their storage stub.
- **Handoff triggers only after the loop ends**, never mid-turn, and never for subagents or after a user Stop. Text answers are treated as limit notices only when they are short (< 1,500 chars) and match `USAGE_LIMIT_RES`.
- **Handoff packets** are plain text. The goal is pinned in `A.handoffGoal` and passed along every hop.
- **Android approvals.** `android` is in `IRREVERSIBLE_SERVERS`, so anything not prefixed `get_` / `list_` / `find_` / `read_` (or `screen_capture`) asks for approval in Ask mode.
- **Two manifest errors in Chrome are expected.** With Developer mode on, `chrome://extensions` lists `'background.scripts' requires manifest version of 2 or lower.` (Firefox MV3 needs `background.scripts`, `5efa26f`) and `Unrecognized manifest key 'sidebar_action'.` (Firefox's sidebar). Chrome ignores both keys and the extension runs. Keep them: removing either breaks Firefox.

## Known gaps

- Sub-In Remote real-device notes (TECNO CM5): `adb reverse` is lost whenever adbd restarts (for example after `adb install`), so the app shows "Relay unreachable" until it is re-added; the app's backoff reconnects by itself within ~15 s. Typing settings into the app over adb is fragile because the keyboard covers "Simpan"; a QR / deep-link setup is on the roadmap. `get_notifications` only lists notifications that arrive after the accessibility service started. Overnight the phone went to Doze with the screen locked: the relay link dropped and HiOS had switched the accessibility service off; the app now has an "Allow running in background" button (ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS), not yet verified on the device.
- Sub-In Remote frames carry base64 JPEGs inside JSON; fine for control, too heavy for smooth video. A binary screen stream is a roadmap item.
- Building the APK on this PC needed `kotlin.compiler.execution.strategy=in-process`, `-Xmx1024m` and a 256 MB test heap because the Windows commit limit was almost full.

- No current screenshot of the Sub-In Remote app: the phone was locked and unplugged during this run. The intro video and README state the phone facts in text instead of a mockup.
- Qwen Coder has a content script but is not in `SUBAGENT_PROVIDER_URLS`, so it cannot be a subagent or handoff target yet.
- Screenshots from `android_mcp.py` are full-resolution PNGs; on some providers they may be large.
- The ChatGPT `turnAssistantBlocks` whole-turn fallback is now read-only (`strict` mode for masking). Watch for narration-only turns being masked on new ChatGPT layouts.

## Unfinished work from earlier sessions

**Rust port of `snapgent_security.py`** (`rust/snapgent-security-rs`, git-ignored): **gate passes** (1 Dec 2026), 3164/3164 recorded cases, 1747 lines of Rust for 641 of Python (2.7x). The five token-file functions (`load_auth_token`, `ensure_auth_token`, `load_approver_token`, `ensure_approver_token`, `rotate_tokens`) stay in Python: they are listed under `js_only` in `rust-anything.json` and removed from `port.rs`, because their results depend on random tokens and on files present at record time. `IRREVERSIBLE_SERVERS` in the port now includes `android`. The rules are in `rust/_pystage/rust/RULES.md`.

Run every `record`, `diff` and `gate` with `HOME` and `USERPROFILE` pointed at a scratch folder and `RUSTUP_HOME` / `CARGO_HOME` set to the real ones, so the real `~/.snapgent` tokens are never touched. Do not use the MCP `gate` tool for this crate: it cannot set those variables.

**Found by the nightshift recon, not fixed yet:**

- CI does not install `cryptography`, which `remote_protocol.py` imports, so the Python job fails at collection on GitHub. Add it to the `pip install` line in `.github/workflows/ci.yml` (left alone: CI changes were not approved for this run).
- Plain `python -m pytest` reads and creates the real `~/.snapgent/approver-token`; `test_ai_gateway.py:480` sets `SNAPGENT_AUTH_TOKEN` and never clears it.
- The documented `for f in ...; do node "$f"; done` loop hides failures; the README now uses `|| exit 1`.

## Useful commands

```bash
python -m pytest -q                                   # all Python suites
for f in snapgent-extension/test-*.js; do node "$f"; done
node snapgent-app/test-app.js
node snapgent-vscode/test-extension.js
python android_mcp.py --check                         # adb + devices
python bridge.py --rotate-tokens                      # new caller/approver tokens
git fetch upstream && git log --oneline HEAD..upstream/main   # upstream news
```
