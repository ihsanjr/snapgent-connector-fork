# Context Relay: automatic handoff to another AI

Context Relay moves a running Sub-In Connect task to another AI chat when the current one cannot continue. The new chat gets the original request, a compact transcript and the same MCP target, and picks up where the last AI stopped.

## When it triggers

The agent loop in `core/main.js` records the last result it saw. When the loop ends, `ZSHandoff.reasonFor()` in `core/handoff.js` maps that result to a reason:

| Loop result | Reason | Typical cause |
|---|---|---|
| `fast_fail` + `http_429_rate_limit` | `rate_limit` | Site returned 429 / "too many requests" |
| `fast_fail` + `captcha_sorry` | `blocked` | Google "unusual traffic" page |
| `fast_fail` + `mtid_expired` | `session_expired` | Google AI Mode thread was not created |
| `fast_fail` (other code) | `provider_error` | Site error the loop cannot fix |
| `context_limit`, `too_long` | `context_limit` | Chat is too long |
| `timeout` | `timeout` | No reply for the full wait |
| `fallback_turn` | `stalled` | ChatGPT placeholder turn that never renders |
| `empty` | `empty_reply` | Site dropped the reply |
| short `text` matching a usage-cap notice | `usage_limit` | "You've reached your usage limit", "out of free messages", "Anda telah mencapai batas" |

A final answer is checked against the usage-cap patterns only when it is shorter than 1,500 characters, so a long answer that explains rate limits never triggers a handoff.

No handoff happens when the user pressed **Stop**, inside a subagent, or when the loop ended normally.

## What the user sees

A banner names the problem and counts down 6 seconds with **Move now** and **Stay here**. Doing nothing moves the task. After the move, the old tab shows "Continuing on `<provider>`" and the new tab opens next to it.

## What the next AI receives

`ZSHandoff.buildPacket()` builds one prompt, sent as the first task after the normal system prompt (the in-chat protocol keeps its `snapgentV3` name):

```
[SNAPGENT HANDOFF #1] ChatGPT reached its usage limit, so you are taking over the SAME task
in the SAME workspace (vscode). Do not start over and do not repeat work that the transcript
shows as done. ...

== Original request ==
Build a todo app in src/ with tests.

== Recent transcript (oldest first) ==
(12 older turns omitted)
AI: {"command":"write_file", ...}
TOOL RESULT: Output of 'write_file': ok
...

== Your next step ==
Continue the task above.
```

- The budget is 14,000 characters (lower when the provider's composer is smaller).
- The newest turns are kept; older ones are dropped and counted.
- Each turn is capped (user 1,500, AI 2,000, tool result 700 characters) and long text keeps its head and tail.
- The system prompt and reminder turns are left out because the new chat gets its own.
- The original request travels with every hop, so the goal is never lost after several handoffs.

## Where it goes

The background worker (`startHandoff` in `background.js`):

1. Puts the failing provider on cooldown (`markBrowserProviderFailure`), the same cooldown subagents use.
2. Calls `ZSHandoff.pickNext()` with the user's order. It skips the failing provider, every provider already tried in this chain, and providers still cooling down.
3. Opens that provider's new-chat URL in a tab next to the current one.
4. Stores the packet for that tab for 5 minutes.

The new tab's content script asks for it (`zs-handoff-claim`) 1.5 s after loading, waits up to 60 s for the composer, an empty chat and a connected bridge, restores the MCP target and starts the session with the packet as the task. If the site needs a login, the packet is put back (`zs-handoff-requeue`) and the banner asks the user to sign in and reload.

## Settings

Extension popup → **Workers** tab → **Auto-handoff** card, stored as `zsHandoffPrefs` in `chrome.storage.local`:

| Setting | Default | Meaning |
|---|---|---|
| Auto-handoff | on | Off disables automatic moves; the manual button still works |
| Handoff order | `claude, chatgpt, gemini, deepseek, qwen, kimi, glm, grok, mistral, meta, arena, aimode` | A list, tried top to bottom. Move an AI with the arrows, remove it, or add it back; the last one cannot be removed |
| Max handoffs in a row | 3 | Stops ping-pong when every site is failing |

**Move task to next AI** on the popup's **Home** tab forces a handoff from the active chat tab (reason `manual`, no countdown, ignores the hop limit).

## Return home after cooldown

When a provider hits `rate_limit` or `usage_limit`, `startHandoff` records it as `home: { provider, until }` using `markBrowserProviderFailure` (120 s cooldown; `rate[\s_-]?limit` and `usage[\s_-]?limit` are both matched as rate limits).

- While `home` is still cooling down, subsequent failures keep `home` intact as the task hops across stand-ins.
- Once `home.until` passes (checked by `ZSHandoff.homeReady()` and `!getBrowserProviderCooldown(home.provider)`), the stand-in checks `handoff.homeReady()` right after its next tool result — never mid-command.
- If `home` is ready and `prefs.enabled` and `(A.handoffHop || 0) < prefs.maxHops`, it offers `cooldown_over` ("is handing the task back") with the rolling `relayLog` (last 60 entries, capped at 2,000 chars per turn) and opens a fresh tab on the original provider with:
  `[SNAPGENT HANDOFF #N] Your cooldown ended, so this task is back with you.`
- `A.wentHome` stops queued messages, `ZSSteps.finished`, and trailing failure handoffs from firing on the stand-in tab.
- When the task finishes cleanly on a stand-in (`!A.wentHome && A.queueClean`), `A.handoffHome` and `A.relayLog` are cleared so a finished task does not reopen the original AI.
- `back` in `buildPacket` is true only for `reason === "cooldown_over"`, so another failure while the original AI is still cooling never tells the wrong provider its cooldown ended.

## Carrying screenshots across handoffs

- `runTool` stores the last tool-returned image batch in `A.lastImages` alongside `A.pendingImages`.
- `handoff.send` includes `images: A.lastImages || null` in `zs-handoff-request`; `background.js` keeps up to the last 4 images in memory on the `pendingHandoffs` entry (no `chrome.storage` limit hit).
- `handoff.claim` passes `initialImages` into `startSession`, which clears older screenshots when none are provided and attaches them to the first task only when `P.supportsVision` is true (with the note `(The previous AI's last screenshot is attached to this message.)`).
- Non-vision providers (`chatgpt`, `claude`, `grok`, `mistral`, `aimode`, `ptero`, `qwen-coder`) do not attach the image, but still retain `A.lastImages` so a later vision hop (`gemini`, `glm`, `kimi`, `meta`, `arena`) receives it.

## Multiple Chrome profiles and the bridge broker

Each Chrome profile keeps its own extension and identity automatically: `zs_profile_id` lives in `chrome.storage.local`, `zs_profile_label` (max 64 characters) is only a display name set in **Workers → Browser profiles**. No extra sign-in is needed.

- Every extension sends `profile_id` and `profile_label` in `client_hello`; the bridge keeps a registry (`profiles` frames on every connect/disconnect and on `list_profiles`) and dedupes sockets that share a `profile_id`.
- On a limit, `startHandoff` asks the bridge first (`handoff_request`, 12 s timeout). The bridge marks the source worker (`<profile_id>:<provider>`) cooling down and routes with `same_provider_first`: try the same AI in another profile first, then the remaining provider order, skipping workers whose `profile_id:provider` cooldown is active.
- When another profile is picked, the bridge writes a task in the persistent ledger (`~/.snapgent/task-ledger.json`, override with `ZS_TASK_LEDGER_PATH`), sends `handoff_dispatch` to that profile's extension, and the extension opens the provider tab and claims the task like a local handoff. The reply comes back as `handoff_result` with `task_id`, `worker_id`, `profile_id` and `profile_label`.
- If no other profile is available, or the dispatch fails/times out, the bridge answers `{ ok: false, fallback: true }` and the extension runs the original single-profile handoff untouched.
- Per-worker cooldown durations: rate/usage/quota messages 120 s; captcha/blocked 180 s; other failures 60 s; manual moves do not cool down the source.
- Packet v2 adds `[HANDOFF V2 task=… from_worker=… to_worker=…]` to the packet header so the receiving tab knows which `profile_id:provider` worker owns the task. `home` now carries `profile_id` and `worker_id`; `homeReady` only returns true when the current worker matches.
- The task ledger is updated from both ends: the bridge sets `dispatching`/`running`/`handed_off`/`moved`, the extension reports `record_task` for local handoffs and `update_task` (`done`/`stopped`) when a task finishes. `list_tasks`/`get_task` and the `handoff_status`, `clear_worker_cooldown`, `set_handoff_routing` requests are available to approvers and the remote console. The popup's **Workers** tab shows the **Task chain** across profiles.
- A `record_task` can be submitted by an extension for local handoffs; `list_tasks`/`handoff_status` are readable by any connected client, while `clear_worker_cooldown` and `set_handoff_routing` require the approver token.

## Remote console (Android) to the bridge

The Android app can act as a read/control console for the PC bridge instead of running extensions on Android (standard Chrome Android has no extensions):

- New `snapgent-console/v1` protocol on the bridge: `client_hello` with `client_type: "snapgent-console"`, `console_state` request returns profiles, tasks, cooldowns, routing, approval mode, emergency-stop state and (only for the approver token) pending approvals; `console_action` supports `approve`, `move`, `stop`, `emergency_stop` and `clear_emergency_stop`.
- All console actions require the approver token; a caller token is read-only and receives an explicit error for actions. Approval payloads (`pending_approvals`) are omitted for caller tokens.
- On the phone, `ConsoleProtocol.kt` + `ConsoleClient.kt` speak the protocol over the bridge WebSocket (`snapgent-auth.<token>` subprotocol, same as the extension). `MainActivity` adds a **PC bridge console** card: bridge URL (for example `ws://192.168.1.20:8765`), approver token, live profile list, task chain with **Move** buttons, approvals with Approve/Deny, **Stop running tasks**, and emergency-stop toggles.
- `ConsoleProtocolTest.kt` pins the wire shapes and snapshot parsing; `test_bridge.py::ConsoleProtocolTests` covers token isolation, approval resolution, stop and move.

## Limits

- The next AI sees a summary, not the full chat. Very long tool outputs are cut.
- Cooldown return uses the extension's internal timer (120 s for rate/usage limits), not the reset time shown on the site, so it may return before the account resets. Return trips count toward `maxHops`.
- Screenshot carry-over covers images returned by MCP tools (`r.images`), not images generated directly inside the chat site's reply UI.
- Each provider needs you to be signed in. Handoff cannot log in for you.
- Detection of usage-cap text depends on wording; a new site message may need a new pattern in `USAGE_LIMIT_RES`.
- Google AI Mode is last in the default order because its bootstrap is slower.

## Tests

`node snapgent-extension/test-handoff.js` covers the trigger table, packet shape and budget, `homeReady` / `cooldown_over` return packets, provider selection, prefs normalisation, and the wiring in `manifest.json`, `background.js` and `core/main.js`.

Live-verified on 2026-12-29: forward handoff (`claude -> chatgpt`, `files/list_dir` executed), return home (`chatgpt -> claude`, **Move now** shown after `list_dir`, Claude received transcript without repeating `list_dir`), and screenshot carry-over (skipped on ChatGPT `supportsVision: false`, attached and read as green on Gemini `supportsVision: true`). See [docs/superpowers/specs/2026-12-29-relay-home-images-qr-design.md](superpowers/specs/2026-12-29-relay-home-images-qr-design.md).
