# Sub-In Connect: browser extension

This folder is the unpacked Manifest V3 extension of **Sub-In Connect**, a fork of [herdodp/snapgent-connector](https://github.com/herdodp/snapgent-connector). It puts the Sub-In Connect bar into 14 AI chat sites, reads the AI's commands, sends them to the local bridge (`bridge.py`, port `17613`) and writes the results back into the chat.

Setup, features and the security model are in the [main README](../README.md). This file is for people working on the extension itself.

## Load it

- **Chrome, Edge, Brave:** `chrome://extensions` → **Developer mode** → **Load unpacked** → pick this folder.
- **Firefox 128+:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `manifest.json`. Firefox warns about the `key` field; that is harmless.

The `key` in `manifest.json` pins the extension ID to `hachhoppoapibmblfedbhgnmjoehcjih`. The bridge rejects any other ID, so keep the key when you fork or repackage.

## Layout

The core never touches a site's DOM directly; each AI site has one provider file that implements the same `ZSProvider` interface.

```
manifest.json          content scripts per site, host permissions, pinned key
background.js          service worker: bridge WebSocket (tokens over Sec-WebSocket-Protocol),
                       subagent tabs, Context Relay orchestration, Native Messaging pairing
popup.html / popup.js  three tabs: Home (approvals, approval mode, file changes with undo, chat actions,
                       what shows in the page, subagents, bridge controls), Workers (worker preset, Context Relay order),
                       Bridge (servers, AI gateway, traffic, status report); light and dark;
                       the same page docks as Chrome's side panel or Firefox's sidebar
overlay.css            the bar, queue, tool cards, menus and messages (one set of tokens that takes the site's colours)

core/config.js         system prompt, feedback strings, tool categories       (global ZS)
core/parser.js         command parsing, pure string logic                     (global ZSParse)
core/guard.js          retry, heartbeat and scroll policy shared with background.js
core/handoff.js        Context Relay: reason detection, handoff packet, next provider (ZSHandoff)
core/queue.js          message queue state: edit, reorder, Send now injection; saved messages (ZSQueue)
core/steps.js          what the agent did: step list, summaries, card contents, file diff (ZSSteps)
core/look.js           reads the chat once per pass, and a turn again only when it changed (ZSLook)
core/antislop-data.js  bundled writing-style skills offered to the VS Code workspace
core/main.js           agent loop, bar UI, session state, chips, message queue

providers/<site>.js    aimode, arena, chatgpt (+ chatgpt-cm MAIN-world CodeMirror tap), claude,
                       deepseek, gemini (+ gemini-idle MAIN-world idle callbacks), glm, grok,
                       kimi, meta, mistral, ptero, qwen (+ qwen-net MAIN-world SSE tap), qwen-coder
```

**Adding a site:** write `providers/<site>.js` with the same interface, add its URL pattern to `manifest.json` (`content_scripts` and `host_permissions`) and to `PROVIDER_URLS` in `background.js`, and add it to `SUBAGENT_PROVIDER_URLS` and the handoff order if it should take part in subagents and Context Relay. `core/` needs no change.

## Names kept on purpose

The in-chat command protocol is still called `snapgentV3` (system prompt, reminders, error feedback, the Roblox memory module `game.ServerStorage.snapgentV3.Memory`). Existing chats and places detect sessions by that name, so renaming it would orphan them. Storage keys (`zs*`), DOM ids (`#zs-*`) and the `snapgent.v1` WebSocket subprotocol stay as well. Only user-facing labels say Sub-In Connect.

## Tests

Plain Node, no dependencies. From the repo root:

```bash
for f in snapgent-extension/test-*.js; do node "$f" || exit 1; done
```

| Suite | Covers |
|---|---|
| `test-parser.js` | command parser (`core/parser.js`) |
| `test-guard.js` | retry, heartbeat and scroll policy (`core/guard.js`) |
| `test-background.js` | service worker socket, heartbeat and request policy |
| `test-handoff.js` | Context Relay reasons, packet budget, provider order |
| `test-queue.js` | message queue state (`core/queue.js`), its loop wiring and panel |
| `test-steps.js` | step list, summaries, card contents and file diff (`core/steps.js`) |
| `test-look.js` | a long chat: one search of the page per pass, nothing old used after a change (`core/look.js`) |
| `test-inpage.js` | in-page UI: site colours and contrast, bar states, menus, queue panel, saved messages, show and hide |
| `test-ownchip.js` | our own card is never read back as the model's reply |
| `test-cardspot.js` | the card stands below its sentence, above the site's buttons, and stays there |
| `test-files.js` | the target My files: its name and place, the rules it gives the AI, the card File changes |
| `test-config-session.js` | system prompt and session detection |
| `test-chatgpt.js`, `test-gemini.js`, `test-gemini-reminder.js`, `test-meta.js`, `test-aimode.js` | provider reply reading against stub DOMs |
| `test-gemini-idle.js` | idle callbacks of a hidden Gemini page |
| `test-chip.js`, `test-hud.js` | chip and bar styling contracts in `overlay.css` / `core/main.js` |
| `test-popup.js` | popup: approval-mode control (stale-background hint, refused changes), status wording, handoff order list, status report, theme and tab keys, keyed lists, page structure and accessibility, colour contrast |

Each suite prints one line per case and exits non-zero on failure.
