# Multi-Profile Hub and Android Remote Console — Implementation Report

Date: 29 Dec 2026
Scope: Phase 1–5 (profile registry, cross-profile handoff broker, task ledger and packet v2, Android console protocol, tests and documentation).
Status: implemented and unit-tested; not yet committed; cross-profile handoff has not been exercised live against two Chrome profiles.

Related documents: [CONTEXT-RELAY.md](CONTEXT-RELAY.md), [REMOTE.md](REMOTE.md), [ROADMAP.md](ROADMAP.md).

## Summary

The work covers two related goals:

1. Every Chrome profile running the Sub-In Connect extension keeps its own identity automatically, so multiple profiles can run workers at the same time without signing in again.
2. The bridge acts as a Profile Hub: it routes handoffs between profiles (`same_provider_first`), tracks per-worker cooldowns (`profile_id:provider`), records tasks in a persistent ledger, and exposes the same state to the Android app as a remote console.

All new paths fail closed: when no other profile is available the bridge returns `{ ok: false, fallback: true }` and the extension keeps the original single-profile handoff.

## Phase 1 — Profile registry

Files: `bridge.py`, `snapgent-extension/background.js`, `popup.html`, `popup.js`, related tests.

- Profile identity stays automatic: `zs_profile_id` is generated per Chrome profile in `chrome.storage.local`. No extra sign-in is required.
- `zs_profile_label` (max 64 characters) is only a display name, edited in **Workers → Browser profiles**.
- Extensions send `profile_id` and `profile_label` in `client_hello`.
- The bridge keeps a registry (`profile_workers()`, `_profiles_message()`), broadcasts `profiles` frames on connect/disconnect, includes `profiles` in the `connected` frame, and answers `list_profiles`.
- Sockets sharing one `profile_id` are deduplicated with focused/recency ordering.
- `set_profile_label` is accepted only from privileged UI clients.

## Phase 2 — Cross-profile handoff broker

New file: `handoff_broker.py`.
Modified: `bridge.py`, `snapgent-extension/background.js`, `core/main.js`, `core/handoff.js`.

- `route_handoff(...)`: candidates are other profiles only (the source profile is excluded). `same_provider_first` tries the same provider in another profile first, then follows the configured provider order. Workers with an active cooldown are skipped. Returns `None` when no candidate remains.
- `WorkerCooldowns`: key `profile_id:provider`. Rate/usage/quota reasons cool the worker for 120 s; captcha/blocked for 180 s; other failures 60 s; manual moves and `cooldown_over` do not set a cooldown.
- `startHandoff` in the extension tries the bridge first (`handoff_request`, 12 s timeout). If the bridge replies `fallback: true`, is disconnected, or errors, the extension runs `startLocalHandoff`, preserving the previous single-profile behaviour.
- The bridge sends `handoff_dispatch` to the target profile's extension. `handleRemoteHandoffDispatch` opens the provider tab, adds the entry to `pendingHandoffs`, and replies with `handoff_dispatch_result`.
- The source profile receives `handoff_result` with `task_id`, `worker_id`, `profile_id`, `profile_label`, `hop`, and `to`.
- Additional bridge requests: `handoff_status`, `list_tasks`, `get_task`, `update_task`, `record_task`, `clear_worker_cooldown`, `set_handoff_routing`.
- `clear_worker_cooldown` and `set_handoff_routing` require the approver token.

## Phase 3 — Task ledger, packet v2, task chain UI

Files: `handoff_broker.py`, `bridge.py`, `core/handoff.js`, `core/main.js`, `popup.html`, `popup.js`.

- `TaskLedger` stores tasks in JSON at `~/.snapgent/task-ledger.json` (override with `ZS_TASK_LEDGER_PATH`). Default TTL is 24 hours, maximum 200 entries, atomic writes, pruning on read.
- Task fields: `task_id`, `worker_id`, `profile_id`, `provider`, `status` (`dispatching`, `running`, `handed_off`, `moved`, `done`, `stopped`), `hop`, `goal`, `chain`, `home`, `from_worker_id`, `from_provider`.
- Packet v2 adds a `[HANDOFF V2 task=… from_worker=… to_worker=…]` line to the handoff header when those values are present.
- `home` carries `profile_id` and `worker_id`; `homeReady(home, from, now, currentWorker)` returns true only when the current worker matches.
- `core/main.js` stores `A.taskId` from the handoff result, forwards it on later handoffs, and sends `update_task` (`done` or `stopped`) when the task ends.
- The popup adds a **Task chain** card in the Workers tab, showing tasks across profiles with status, hop count, worker, and source worker.

## Phase 4 — Android remote console

New files: `snapgent-android/app/src/main/java/dev/snapgent/remote/ConsoleProtocol.kt`, `ConsoleClient.kt`, `ConsoleProtocolTest.kt`.
Modified: `bridge.py`, `MainActivity.kt`, `Prefs.kt`, `app/build.gradle.kts`, docs.

- New `snapgent-console/v1` protocol over the existing bridge WebSocket, authenticated with the same subprotocol scheme as the extension (`snapgent.v1` plus `snapgent-auth.<token>` or `snapgent-auth-b64.<base64url>`).
- `client_hello` accepts `client_type: "snapgent-console"`.
- `console_state` returns a snapshot: `profiles`, `tasks`, `cooldowns`, `routing`, `approval_mode`, `emergency_stopped`, `can_approve`, and `pending_approvals` (approver token only; empty for caller tokens).
- `console_action` supports:
  - `approve` — resolves a pending tool approval (`approved` true/false, `args_hash` checked); replies `console_action_result`.
  - `move` — runs a manual broker handoff for a task and marks the original task `moved`.
  - `stop` — broadcasts `cancel_subagents` and marks active tasks `stopped`, returning `stopped_tasks`.
  - `emergency_stop` and `clear_emergency_stop`.
- Every console action requires the approver token; caller tokens receive `Approver token required for console actions.`.
- Android app:
  - `Prefs.kt`: `bridgeUrl`, `bridgeToken`.
  - `ConsoleClient.kt`: OkHttp WebSocket client with `connect`, `refresh`, `approve`, `moveTask`, `stopAll`, `emergencyStop`, `clearEmergencyStop`; requests a fresh snapshot after state-change events.
  - `MainActivity.kt`: **PC bridge console** card with URL/token inputs, profile list, task chain with **Move** buttons, approvals with **Approve/Deny**, **Stop running tasks**, **Emergency stop**, and **Clear emergency stop**.
- Debug APK built and installed on the TECNO CM5 (`1459125593002032`) with `adb install -r`.

## Phase 5 — Verification

Automated checks run on 29 Dec 2026:

| Check | Result |
|---|---|
| `python -m pytest -q` | 468 passed, 22 subtests passed |
| `python -m pytest test_bridge.py -q` | 39 passed |
| `node snapgent-extension/test-*.js` | all pass, including `test-queue.js` |
| `node snapgent-app/test-app.js` | pass |
| `node --check` on `background.js`, `core/main.js`, `core/handoff.js`, `popup.js` | clean |
| `python -m py_compile bridge.py handoff_broker.py` | clean |
| `git diff --check` | clean |
| Android `gradlew testDebugUnitTest` (JDK 21) | BUILD SUCCESSFUL; 14 Kotlin unit tests including `ConsoleProtocolTest` |
| Android `gradlew assembleDebug` (JDK 21) | BUILD SUCCESSFUL |
| `adb -s 1459125593002032 install -r app-debug.apk` | Success |

Relevant new tests:

- `test_bridge.py`: `test_profile_registry_lists_connected_extensions`, `test_cross_profile_handoff_same_provider_first_and_worker_cooldown`, `test_handoff_without_other_profile_falls_back_to_local`, `test_task_ledger_persists_and_expires`, `ConsoleProtocolTests.test_caller_token_reads_state_but_cannot_act`, `ConsoleProtocolTests.test_approver_stop_marks_running_tasks_and_snapshot_lists_profiles`.
- `test-background.js`: `profiles` frames, `connected.profiles`, profile fields in status.
- `test-popup.js`: profile card and helper assertions.
- `ConsoleProtocolTest.kt`: subprotocol framing, request/action shapes, snapshot parsing, bridge URL normalization.

Small supporting changes:

- `test-queue.js`: the assertion gap between `withUserNotes` and `submitAndGetBase` was widened from `{0,400}` to `{0,1200}` because the existing home-handoff block in `core/main.js` exceeds 400 characters. This was a pre-existing failure unrelated to Phase 1–5.
- `snapgent-android/app/build.gradle.kts`: added `testImplementation("org.json:json:20240303")`; the `android.jar` `org.json` classes are stubs in JVM unit tests.

## Device testing procedure

The bridge still binds `127.0.0.1` on port `17613`, so current device testing uses `adb reverse` over USB:

```powershell
# Terminal 1
python bridge.py

# Terminal 2
adb -s 1459125593002032 reverse tcp:17613 tcp:17613
Get-Content "$env:USERPROFILE\.snapgent\approver-token"
```

In the Android app:

1. Open the **PC bridge console** card.
2. Bridge URL: `ws://127.0.0.1:17613`.
3. Token: contents of the `approver-token` file.
4. Tap **Connect to bridge**.
5. Confirm **Chrome profiles** lists the connected profiles and **Task chain** lists tasks.
6. Exercise **Stop running tasks**, **Emergency stop**, **Clear emergency stop**, and **Move** on an active task.
7. Token isolation: reconnect with the `auth-token` caller value; state should remain readable, `pending_approvals` should be empty, and every action should fail with `Approver token required`.

Cross-profile handoff: open two Chrome profiles with the extension, set distinct labels under **Workers → Browser profiles**, trigger a rate limit or press **Move task to next AI**, then check the task chain in the popup and the app and confirm the provider tab opens in the target profile.

## Open items

- The bridge binds loopback only. LAN access for the phone requires either `adb reverse`, a tunnel, or a future opt-in LAN mode (bind `0.0.0.0` gated on a configured approver token and strict origin checks) with bridge QR pairing.
- `handoff_status` already returns per-worker cooldowns, but the popup does not yet render a cooldown list or provide a `clear_worker_cooldown` button.
- The Sub-In Connect bar does not yet display the cross-profile handoff chain.
- All Phase 1–5 changes remain uncommitted alongside the earlier 29 Dec changes.
- Build note: use `JAVA_HOME=C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot`; JDK 25 (`E:\app\jdk-25.0.5.1+2`) breaks the Kotlin parser in Gradle 8.11.1 with `IllegalArgumentException: 25.0.5.1`.
