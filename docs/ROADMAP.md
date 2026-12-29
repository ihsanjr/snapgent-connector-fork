# Roadmap

Status of the fork as of 3.12.0 (updated 29 Dec 2026). Items move from **Next** to **Done** only when they ship with tests.

## Done

### 3.12.0
- [x] Merge upstream V3.9.12–V3.9.15 (46 commits) and join the git histories.
- [x] **Context Relay**: automatic handoff to the next AI on rate limits, usage caps, full context, timeouts, dead turns and empty replies; manual "Move task" button; order and hop limit in the popup.
- [x] **Android control** (`android_mcp.py`): screenshots, UI tree, tap/type/swipe, apps, files, shell and root shell, wireless pairing; approval-gated.
- [x] Live view moved to `:17615`, loopback-Host only, no wildcard CORS.
- [x] Remote-command DOM observer only exists while the feature is on.
- [x] **Sub-In Remote**: Android app + self-hosted relay + end-to-end encrypted protocol; AI tools and a live view over the internet.
- [x] **Multi-profile Profile Hub**: extension registry (`profile_id`/`profile_label`), profile card in the popup, cross-profile handoff broker (`handoff_broker.py`) with `same_provider_first` routing and per-worker cooldowns, persistent task ledger, packet v2 with `worker_id`/`task` headers, home-per-worker return, task chain card.
- [x] **Android remote console**: `snapgent-console/v1` bridge protocol (`console_state` / `console_action`) and the phone's PC bridge console card (profiles, tasks, Move/Stop/Approve, emergency stop) with caller/approver token isolation.

### 3.10–3.11 (fork)
- [x] Loopback Host checks, pinned extension ID, split caller/approver tokens, Native Messaging pairing.
- [x] Out-of-DOM approvals, sensitive-path guard, secret redaction, approval modes, emergency stop.
- [x] Antigravity IDE target; shared `ide_mcp.py`.
- [x] Google AI Mode provider with two-phase bootstrap and worker pool.
- [x] Multi-tab subagents (`spawn_subagent`, `spawn_subagents`), provider aliases, cooldowns, failover.
- [x] OpenAI-compatible gateway (`:17614`), `snapgent_mcp.py`, gateway metrics.
- [x] VS Code companion 0.5: approvals, terminal, diff preview/revert, context bundle, diagnostics.
- [x] Message queue while the agent works.

## Next

### Context Relay 2
- [x] Carry the last screenshot across a handoff (implemented for MCP tool-returned `r.images`, up to 4 images, gated by `P.supportsVision`; live-verified on Gemini & ChatGPT 2026-12-29; site-generated reply images still out of scope).
- [ ] Hand off to an **API provider through the gateway** when every browser provider is cooling down.
- [x] Return to the original provider when its cooldown ends ("home" provider), with a summary of what the others did (implemented & live-verified 2026-12-29; uses the extension's 120 s cooldown timer rather than site-reported reset time).
- [ ] Per-provider usage-cap patterns kept next to each provider file instead of one shared list.
- [ ] Show the handoff chain in the Sub-In Connect bar, not only in the popup.

### Sub-In Remote 2
- [ ] Run-on-device test pass (real phones from 3 vendors) and an instrumented test for the accessibility actions.
- [ ] Binary screen stream (MediaProjection + H.264 or JPEG deltas) for a smoother live view.
- [ ] Direct connection with UDP hole punching before falling back to the relay (as RustDesk does).
- [x] QR code pairing: the app shows a QR dialog and the PC scans it from a screenshot or webcam (`snapgent_remote.py scan`, live-verified on TECNO CM5 Android 16 on 2026-12-29). Follow-up: switch from current password + relay key to a one-time pairing token.
- [ ] Control the **Windows PC from the phone** (a `RemoteDevice` runner on Windows reusing the same protocol).
- [ ] Signed release APK and an F-Droid-style reproducible build.

### Android 2
- [ ] Downscale screenshots before sending (large PNGs cost tokens and can exceed composer limits).
- [ ] Unicode text input through a clipboard helper (ADBKeyboard-style IME), opt-in.
- [ ] `screen_record` (short clips pulled to the exchange folder).
- [ ] Device picker in the bar when more than one phone is connected.
- [ ] Optional scrcpy launch for a live mirror while the AI works.

### Bridge and security
- [ ] Rust port of `snapgent_security.py` (`rust/snapgent-security-rs`, local only): finish the gate (see `docs/HANDOFF.md`).
- [ ] Signed release builds of `bridge.exe` and the Sub-In Connect desktop app installer.
- [ ] Per-tool approval memory ("always allow `android/tap` this session").
- [ ] Audit log export (who approved what, when) from the live view.

### Providers
- [ ] Qwen Coder as a subagent / handoff target (it has a content script but no subagent URL yet).
- [ ] Re-test Mistral and Meta AI selectors against the live sites.
- [ ] Upstream sync automation: a scheduled workflow that opens a sync PR when upstream tags a release.

## Out of scope

- Logging in to AI sites on the user's behalf or bypassing captchas.
- Rooting phones, unlocking bootloaders, or bypassing a root manager or lock screen.
- Controlling devices the user does not own or manage.
- Hosting the bridge on a public interface.
