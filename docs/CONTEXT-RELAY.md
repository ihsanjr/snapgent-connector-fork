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

## Limits

- The next AI sees a summary, not the full chat. Very long tool outputs are cut.
- Each provider needs you to be signed in. Handoff cannot log in for you.
- Detection of usage-cap text depends on wording; a new site message may need a new pattern in `USAGE_LIMIT_RES`.
- Google AI Mode is last in the default order because its bootstrap is slower.

## Tests

`node snapgent-extension/test-handoff.js` covers the trigger table, packet shape and budget, provider selection, prefs normalisation and the wiring in `manifest.json`, `background.js` and `core/main.js`.
