# Handoff notes

For the next maintainer or coding agent. Updated 1 Dec 2026, version 3.12.0, branch `sync/upstream-v3.9.15`. The fork is now called **Sub-In Connect** (see `NOTICE`).

`.snapgent/HANDOFF.md` is a private, git-ignored scratch file. This file is the tracked one.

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
