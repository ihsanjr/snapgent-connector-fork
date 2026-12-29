# Changelog

All notable changes to snapgentV3 Free are documented here.

## [Unreleased]

### Changed
- **Popup redesign.** The popup is split into three tabs. **Home** holds pending approvals, the
  approval mode, chat actions, what shows in the page, subagents, browser cooldowns and bridge
  controls. **Workers** holds
  the worker model preset and Auto-handoff, whose Handoff order is now a list with up, down,
  remove and add controls instead of a comma-separated text field; the add list offers every AI
  the extension can hand off to, Ptero included. **Bridge** holds the MCP servers, the AI gateway
  endpoint and providers, gateway traffic and a status report, and says when it is still waiting
  for the bridge, when no AI providers are set up and when the extension does not answer. A badge
  on Home and a strip under the tabs show waiting approvals from any tab; the strip's Review
  button moves focus to the approvals heading, never onto Approve. The popup follows the system
  light or dark theme, or the theme picked with the header button. Field borders, switches and
  the chosen approval mode have at least 3:1 contrast in both themes, and the chosen mode stays
  readable while you cannot change it. Turbo asks for confirmation inside the popup instead of a
  browser dialog. After you answer, the box shows the outcome for a moment before it closes, so a
  double-click cannot land on the button below it, and Escape cancels without closing the popup.
  Lists update in place, so focus, hover and scroll stay put during the 2 s status refresh. The
  page has landmarks, one heading per card, ARIA tabs with arrow-key navigation, labelled icon
  buttons and reduced motion.
- **The in-page UI takes the look of each site.** The bar, the message queue, the tool cards, the
  menus, the settings and skills panels and the messages used one mint-on-ink theme on every AI
  site. They now read the colour of the site's message box and its typeface, and follow its light
  or dark theme. Colour is left for a state: mint for ready or active, amber for a problem, red
  for an error. All small text has at least 4.5:1 contrast on every accepted colour.
- **The bar** reads from left to right: state, MCP target, AI, Start or Stop, hide. The note about
  an unstable site is an amber icon in the bar instead of a line of its own. Before the bridge has
  answered once, the bar says "Connecting…" instead of "Run start.bat". In a narrow window or
  split view it shortens its labels.
- **The message queue** is one row, 44 px instead of 81, until it holds a message.
- **Tool cards** are one quiet card on every site. The time and token counts stay on the right and
  the summary gives way. A card says what was done ("6 lines", "+5 −1") and why it failed. Opened,
  it shows what was sent, what changes in a file line by line, and what came back, each with its
  own Copy button. Cards open with Enter or Space.
- **The bar says what happens**: "Working" with the command it is on, "Done" with the number of
  steps and the time, and "Needs your OK" when a command waits for your approval. Its Review
  button opens the side panel. The page itself can still not approve anything.
- **Menus and panels.** The target menu shows how many tools each server brings, or that it is
  offline. Skills and Settings are named buttons in the Switch AI menu. Escape, arrow keys, Home
  and End work in both menus, a panel keeps Tab inside, and a menu opens on the side where it
  fits. Deleting a skill from the browser's library asks once, since it is the only copy.
- **The button that brings the bar back** stands in the bottom right corner of the page. It takes a
  step up when the site has a button there, and stands above the message box when the window is
  narrow or a document is open beside the chat. It stays away from login windows and bot checks. A
  ring goes around it while the agent works, it turns amber when a command needs your OK, and its
  tip says what the bar would say.
- **Messages** at the top of the page stand below each other. The countdown before a move to the
  next AI sits on the button it will press. The capture preview can be enlarged, and the first-run
  card opens the project page.

### Added
- **Auto-reload while developing.** When the bridge runs from source (`bridge.py`), it watches the
  Python files, `config.json` and `snapgent-extension/`. A change to an MCP server module restarts
  the MCP servers, a change to `config.json` reloads the config and servers, and a change to a
  bridge module restarts the whole bridge through `start.bat` so the new code takes effect without
  another launch. A change under `snapgent-extension/` tells the extension to reload itself; an
  idle AI tab refreshes once the extension is back, while a busy tab keeps its stale-page banner.
  Turn it off with `ZS_AUTO_RELOAD=0` or `--no-auto-reload`; the packaged `bridge.exe` stays off.
- **Shell commands in My files.** The target gains `run_command`: the AI names a command, a folder
  and an optional time limit (30 seconds by default, up to 120), and the command runs with your
  shell (`cmd.exe` on Windows, `/bin/sh` elsewhere). Every call waits for your approval outside
  the page; output is cut after 40,000 characters and a command that runs too long is stopped.
  Protected and system folders cannot be the working folder. The Sub-In Connect folder is allowed
  as the working folder, but a command there still asks first; the file tools never change that
  folder. Turbo mode is the only mode that skips the approval prompt.
- **My files: the whole computer, with no editor open.** A new target lets the AI list, search,
  read, create, change, move, copy and delete files on every drive. It needs no VS Code, no open
  folder and no workspace; the launcher registers it at every start. Reading, creating, editing and
  moving run at once. Deleting, replacing a whole file, files with secrets, program data and files
  that run by themselves wait for your approval. System folders can only be read, and the keys and
  the folder of Sub-In Connect are closed. It has no terminal. See `docs/FILES.md`.
- **Undo for every file change.** What a change replaces is kept for 30 days. The popup's Home tab
  shows the card **File changes** with an Undo button on each row, and the agent can undo in the chat.
- **Protected places.** Paths in `~/.snapgent/protected-paths.txt` stay closed to **My files**, also
  after an approval.
- **List of steps.** A button in the bar opens every command the agent ran in this chat, with its
  state and time. Choose a step to jump to its card, show only the failed ones, or copy the log.
  The list is kept in memory only.
- **Saved messages.** The bookmark button in the message queue keeps up to 30 messages you send
  often. Choosing one puts it in the field and never sends it. Stored in this browser.
- **Show and hide in one place.** "In the page" stands at the top of the Settings panel and on the
  popup's Home tab, with a switch for the bar, the message queue, the results of commands and
  compact cards. A change holds for every open AI tab at once. Without the results the card of a
  command still holds what came back; failures, pictures and results that carry a message of yours
  always show. "Open chat menu" in the popup brings a hidden bar back first.
- **Sound when done** (Settings, off at first): two soft notes when the agent finishes or needs you.
- **Alt+.** shows or hides the bar. **Alt+,** opens the message queue with the cursor in its field,
  and closes it again. Change the keys at `chrome://extensions/shortcuts`.
- **Copy status report** (Bridge tab) copies versions, connection state, servers, providers and
  counts as plain text for a bug report. It holds no tokens and no tool arguments.
- **Copy button for the gateway URL** (Bridge tab), next to the endpoint it copies.
- **Side panel.** The panel button in the popup header docks the same page as Chrome's side
  panel (Chrome 116 or later, new `sidePanel` permission) or Firefox's sidebar, so approvals
  stay in view while you work in the chat. Docked, it fills the panel and polls the status every
  10 s instead of 2 s; the background still pushes changes at once. Polling pauses while the page
  is hidden. Below 340 px wide, two-column rows stack and the approval mode labels wrap, so the
  page fits a panel down to 280 px.

### Fixed
- **A file change in the editor targets keeps the rest of the file.** On Windows `edit_file` and
  `apply_patch` turned Unix line endings into Windows ones and destroyed the letters beyond ASCII of
  a file in an old Windows encoding, `write_file` could not write a Unix line ending, and "é" in a
  command arrived as "Ã©". Line endings, encoding and byte order mark now stay as they are.
- **A long path stays inside the approval card** of the popup.
- **Long chats are smooth again.** Every pass over the chat searched the whole page once for each
  turn, so the cost grew with the square of the chat. With 60 commands in it a page fell to 4 to 10
  frames per second while an answer was written, and ChatGPT took 8 seconds of script to open. The
  page is now asked once per pass and a turn is read again only when it changed: 60 frames per
  second at 60 and at 120 commands on test pages of Claude, ChatGPT and Gemini.
- **The in-page UI no longer covers the site.** On Grok the bar was painted over the message box;
  on Kimi and Qwen it floated loose above it; on Ptero it covered the consent dialog; on several
  sites the queue panel covered the heading. The Switch AI menu was painted under the queue panel,
  and a second message at the top of the page hid the first.
- **`run_command` on DeepSeek ended as an unknown command.** The reader of the reply took our own
  card for a part of it. The same is closed on Gemini, ChatGPT and Qwen Coder.
- **Cards on Qwen Coder blinked without end.** Once the raw command was hidden, the turn read as
  plain text, so its card was taken away and painted again on every pass.
- **A card stands below the sentence that introduces it** on Claude, ChatGPT, Gemini, Grok, Mistral,
  Ptero, Qwen Coder and Google AI Mode, and above the site's own row of buttons. It was pinned to
  the top of the turn, and beside a picture of the AI it became a column of its own.
- **A chat moved by the browser** no longer counts as the user scrolling up, which hid the Stop
  button and the cover for four seconds.
- **Roblox's tool count** in the settings was the total of all servers.
- **Lost clicks on a running subagent.** Its buttons were rebuilt on every progress event.
- **Import a skill** no longer closes, and loses the text, when a text selection ends outside it.
- **Pairing card on a fresh install.** With no token stored, the popup said "Auto-reconnect
  paused after a 401" although no request had been made. It now shows that line only when the
  bridge refused a token.
- **A docked panel follows changes made elsewhere.** A side panel left open for hours now picks
  up a Handoff order, worker preset or pool setting saved from the popup, instead of saving its
  older copy over it later. Saving a worker preset sends only the AI being edited, so it can no
  longer put back an older preset of another AI. A pairing card closed by hand comes back when
  pairing is needed again.
- **File names in the pairing card** no longer break across two lines at a hyphen.
- **A double-click can no longer answer an approval nobody read.** When the approvals card opens
  or closes, or a request in it comes or goes, everything below it on Home moves. For 0.7 s after
  that, mouse clicks on the Home tab are ignored, so the second click of a double-click cannot
  approve the next request or run Resume command once the card closes. Emergency stop still
  works at once, keyboard presses still count, and the other tabs are not affected. Someone
  working quickly through several requests may need to click again.
- **A failed approval mode change** no longer hides the mode's own hint until the next attempt.
  The error clears when the mode changes from somewhere else, so Turbo turned on from another
  window shows its warning.

## [3.12.0] - 2026-11-30

First release under the name **Sub-In Connect** (fork of herdodp/snapgent-connector). Merges upstream V3.9.12 to V3.9.15 and adds Context Relay, Android control and Sub-In Remote.

### Changed
- **New name and look: Sub-In Connect.** The fork now has its own name, logo (substitution-board
  arrows) and mint-on-ink palette in the extension popup, the chat bar, the desktop app toolbar
  and the Android app (now **Sub-In Remote**); the VS Code companion and launchers use the new
  name. Internal identifiers are kept so
  existing installs keep working: the pinned extension ID, ports, `~/.snapgent`, the `snapgent.v1`
  subprotocol, the `snapgent-remote/v1` handshake label, the in-chat `snapgentV3` command protocol,
  the Android `applicationId` and the VS Code command IDs. See `NOTICE` for attribution.

### Added
- **Message queue panel with Send now.** The queue now sits right above the Sub-In bar on every
  site (it was a grey box at the bottom of the screen) and shows from the start, before Start.
  Queued messages can be edited in place, moved up, removed or cleared, and the panel can be
  hidden to a one-line pill (remembered across reloads). **Send now** (button or Ctrl+Enter)
  injects the message, marked as coming from the user, into the next tool result the agent
  receives, so it adjusts course without losing progress; when the agent is idle it goes out at
  once, and it is sent even while the queue is paused after a Stop. Messages queued before Start
  go out once Start finishes. State lives in `core/queue.js`; tests in `test-queue.js`.
- **Sub-In Remote: phone control over the internet (RustDesk style).** New Android app
  (`snapgent-android/`, Kotlin, Android 11+) shows a 9-digit ID and a password, reads the screen
  and acts through an accessibility service (no root, no adb), and stays visible with a
  notification. `snapgent_relay.py` pairs phone and controller by ID and forwards frames;
  `remote_protocol.py` defines the end-to-end handshake (P-256 ECDH, PBKDF2 password or 256-bit
  pairing key, HKDF, mutual HMAC confirmation) and AES-256-GCM frames. `snapgent_remote.py`
  pairs (`pair`), lists (`devices`), checks (`info`) and opens a local RustDesk-like live view
  (`view`). `android_mcp.py` gains `remote_connect`, `remote_disconnect` and
  `get_remote_status`; screen, UI, touch, typing (any language), keys, apps and URLs then work on
  the remote phone. Python and Kotlin share known-answer test vectors. Guide: `docs/REMOTE.md`.
- **Context Relay (automatic handoff to another AI).** When the agent loop ends on a rate limit,
  a usage-cap notice, a full context, a timeout, a dead placeholder turn, empty replies or a
  captcha, a 6-second banner offers to move the task. The original request, the newest turns
  and tool results are packed into a budgeted prompt, the failing provider is put on cooldown,
  and the next AI in the user's order opens beside the current tab and continues with the same
  MCP target. Popup settings: on/off, provider order, max handoffs in a row, and a
  "Move task to next AI" button. Logic in `core/handoff.js`, tested by `test-handoff.js`.
- **Android phone control (`android_mcp.py`).** New `android` MCP target over adb (USB or
  Wi-Fi): screenshots, uiautomator UI tree with tap centres, element search, tap / swipe /
  type / keys, launch and stop apps, open URLs, install and uninstall APKs, push and pull
  files through `~/snapgent-android`, logcat, notifications, `shell` with optional root (`su`),
  Android 11+ pairing, `connect_wifi` and `enable_tcpip`. `setup-config.ps1` and
  `setup-config.py` register it when adb is found. `python android_mcp.py --check` lists
  devices. 14 tests run against a fake adb.
- **Docs.** New `docs/HANDOFF.md`, `docs/ROADMAP.md`, `docs/CONTEXT-RELAY.md`,
  `docs/ANDROID.md` and `docs/UPSTREAM-SYNC.md`; README rewritten.

### Merged from upstream (V3.9.12 to V3.9.15)
- Qwen Coder provider; Firefox MV3 support with IPv4/IPv6 loopback; VSCodium, Insiders,
  Code - OSS, Flatpak and Snap workspace detection (ported into `ide_mcp.py`).
- Bridge live view (`/`, `/events`, `/status`), per-turn and turnless replay guard,
  cancelled-call cleanup.
- ChatGPT: 2026-11-18 layout, translated interfaces, remote commands, Resume button,
  ProseMirror typing, verified sends.
- Gemini: periodic system-prompt reminder and native tool-call guard.
- Meta AI and Arena composer fixes; manual FigCraft / EffectCraft launchers.
- Fresh installs start with MCP target **None**.

### Changed
- The live view listens on `PORT + 2` (`17615`) because the fork's AI gateway uses `17614`.
  It rejects non-loopback `Host` headers and only returns CORS headers for extension origins.
- Upstream's handshake helper `_serve_bridge()` now attaches the fork's full gate
  (`Bridge.process_request`: Host, pinned extension ID, tokens); `_origin_allowed()` delegates
  to `snapgent_security.is_allowed_origin`.
- `android` joins `IRREVERSIBLE_SERVERS`: phone-changing tools need approval in Ask mode.
- The remote-command DOM observer is created only while the feature is turned on.
- ChatGPT masking uses strict assistant-turn detection; the whole-turn fallback is only used
  for reading replies.
- CI installs `aiohttp` and syntax-checks `core/handoff.js`, and builds and tests the Sub-In Remote APK.
- Extension, bridge and app version **3.12.0**.

### Removed
- A duplicate **Settings** button in the popup left by the merge.

### Fixed
- **A streamed gateway chat that fails now says so.** With `stream: true` the gateway answered
  HTTP 200 before it asked the web AI, and sent a usage limit, a captcha or a missing extension
  as an error inside the stream. Many clients show nothing then. The gateway now holds its answer
  for up to 50 s and sends 413, 429 or 502 when the chat fails in that time. A chat that takes
  longer starts its stream as before, with keep-alives. Limits and captchas are 429 without
  `stream` too (they were 502). A client that disconnects while it waits stops the web AI at once.
- **The browser connects again when `websockets` 13 is installed.** `websockets.serve` is still the
  old server in that version. It never picked a subprotocol, so the browser dropped the connection
  right after it opened and tried again every few seconds. Another program can hold `websockets` at
  13 (frida-tools does). The bridge now uses the new server, which version 13 already has.
- **`extension_connected` in `/health` means the browser extension.** An editor companion on the
  same port counted as well. A browser chat could even be sent to it, and waited there for its
  whole time limit. It now fails at once when no browser is connected.
- **Function calling keeps a system message that comes in parts.** A system message can be a list of
  parts (`[{"type": "text", "text": "..."}]`), and some clients send it that way. With `tools` the
  web AI then got that list as Python text, with brackets, quotes and a written-out `\n` for every
  line break. It now gets the text itself.
- **Function calling: every prompt with tools now ends with the call format.** The protocol stands in
  the system message, which a coding agent can make tens of thousands of characters long. ChatGPT
  then looked for the file in its own sandbox and asked for an upload. A short last message says
  who runs the tools and shows the format, in a code block so that the page does not change the
  call. The block's label and fences are taken out of the answer's text.
- **Function calling works with Gemini again.** The prompt showed a call in four different ways, and
  Gemini took the one with `<arg>` tags and no code block. Its page treats `<arg>` as HTML and takes
  it out, so only the bare values were left, and the retry asked for the same form once more. Every
  web AI is now shown one form only, in the protocol, the earlier calls, the last message and the
  retry: JSON in a code block inside `<tool_call>`, which no page changes, and for ChatGPT the
  `<arg>` form in a code block. The bridge log shows how an answer began that could not be read.
- **Extension: Gemini sends when its worker window is covered or minimized.** Chrome all but stops
  `requestIdleCallback` in a hidden page, and Gemini puts its send handler in place from there. The
  text stayed in the composer and the chat failed with "Subagent message could not be sent." The
  new `providers/gemini-idle.js` runs these callbacks itself while the page is hidden.
- **Extension: the next chat in a hidden worker tab starts at once.** A page that has been hidden for
  a minute gets its timers once a minute, so the reset between two chats took more than a minute.
  A hidden worker tab now loads its page again instead.

## [Fork 3.10.0 - 3.11.0]

### Added
- **Extension: Multi-Tab Subagent Orchestration (`spawn_subagent`).** Any active AI chat session can spawn an isolated subagent in a new browser tab across all **12 supported providers** (`claude`, `chatgpt`, `qwen`, `deepseek`, `gemini`, `grok`, `mistral`, `meta`, `kimi`, `glm`, `arena`, `ptero`), execute multi-step MCP commands independently, and return a final summary to the parent chat (`background.js`, `core/main.js`, `core/config.js`).
- **Extension: Provider Alias Mapping & Validation (`SUBAGENT_PROVIDER_ALIASES`).** Added alias normalization (`gpt`/`openai` -> `chatgpt`, `anthropic` -> `claude`, `google` -> `gemini`, `zai`/`z.ai`/`chatglm` -> `glm`, `qwen-net` -> `qwen`, `meta-ai` -> `meta`, `lechat` -> `mistral`) and explicit error reporting listing supported providers when an unknown provider is requested.
- **Extension: Parallel Subagent Batches (`spawn_subagents`).** Runs up to 6 subagent tasks concurrently across browser tabs (`Promise.all`). A serialized focus queue hydrates child tabs one at a time and returns focus to the parent tab once the queue drains (`background.js`, `core/main.js`, `core/config.js`).
- **Extension: New `tabs` permission.** `manifest.json` now requests `tabs` so the extension can open, focus, and close subagent tabs. Browsers may show a permission prompt when the extension updates; `host_permissions` are unchanged.

### Fixed
- **Extension: Subagent Anti-Throttling & Single-Turn Bootstrap.** Child tabs open active briefly so Chromium/Edge hydrates heavy SPAs without background timer throttling, restore focus to the parent tab immediately after handshake, and combine system instructions with the initial task in a single turn to halve startup latency.
## [V3.9.15] - 2026-11-30

### Added
- **Gemini periodic reminder.** Long Gemini sessions now get the snapgentV3 operating
  instructions re-stated every 6 turns, the same cadence ChatGPT uses, so the model does not
  drift back to plain text. The reminder is recognised by its own opening sentence, so it is
  not re-attached to every tool result when Gemini strips the invisible markers on render.
- **Native Gemini tool-call guard.** When Gemini writes a call in its own `tool_code` /
  `default_api` syntax instead of a snapgentV3 command, the chip is labelled "wrong format"
  and Gemini is asked to retry with the `{"command": "name", "params": {...}}` envelope.
  Prose that merely mentions those names is ignored.
- **Gemini reminder tests.** `test-gemini-reminder.js` covers the reminder cadence, the
  native-call guard and a 14-turn simulation with stripped markers.

### Fixed
- **ChatGPT with a translated interface.** The Snapgent bar and the send and stop controls
  are now found without relying on English labels, so they appear on accounts set to other
  languages (reported on an Indonesian account).

### Changed
- Extension, Python bridge and Snapgent App status version bumped to **3.9.15**.
- The project page now describes the Snapgent bar features.

## [V3.9.14] - 2026-11-22

### Added
- **Firefox and VSCodium support.** Firefox MV3 startup and connection handling are fixed,
  and the bridge supports both IPv4 and IPv6 loopback. Linux workspace detection now covers
  VSCodium, Code - OSS, Flatpak and Snap installations.
- **ChatGPT live status and remote commands.** Tool progress can be watched from the local
  bridge's live view. Remote commands are opt-in, and pending commands can be resumed after
  a reload.

### Fixed
- **ChatGPT sends and reply reading.** Composer sends are verified against the requested
  content, including spaces and tabs at the beginning and end. The reader handles current
  ChatGPT turn layouts, and replayed tool calls are guarded against duplicate execution.
- **Tool status cleanup.** A cancelled tool call now clears the bridge's busy state and
  emits its terminal status event.

### Changed
- Extension, Python bridge and Snapgent App status version bumped to **3.9.14**.
- The Windows `bridge.exe` is rebuilt with the bridge updates, including the live status
  server and its `aiohttp` dependency.

## [V3.9.13] - 2026-11-21

### Added
- **Qwen Coder support.** `coder.qwen.ai` uses its own provider and composer selectors,
  separate from Qwen Chat (`chat.qwen.ai`), in both the extension and desktop app.
- **Safe initial MCP target.** Fresh installations start with **None** selected. The agent
  does not load a tool catalogue or run MCP commands until the user chooses a target.
  Existing saved target preferences are preserved.

### Changed
- Extension and Snapgent App versions bumped to **3.9.13**. The bridge is unchanged
  (still 3.9.7), so `bridge.exe` does not need to be rebuilt.

## [V3.9.12] - 2026-11-20

### Changed
- **FigCraft and EffectCraft launch are now manual.** Starting the Snapgent bridge no longer
  opens either app. Dedicated helper scripts start each app with its MCP control channel;
  FigCraft reuses a detected control port or selects an available loopback port.
- **Existing app sessions are left untouched.** If an app is already open without its control
  channel, Snapgent does not close or restart it. Start the app with its helper, then restart
  the bridge to connect.
- Extension and Snapgent App versions bumped to **3.9.12**. The bridge source is unchanged in
  version terms (still 3.9.7), so `bridge.exe` does not need to be rebuilt.
- **The progress channel is read-only.** `POST /push` is removed. It was new in the
  previous change, nothing in the extension used it (progress travels over the
  WebSocket `stream` message), and any local page could POST a frame into the live view.
- **Launchers install `aiohttp`.** `Linux_Start.sh` and `MacOS_Start.command` install
  `websockets` and `aiohttp` together with the same pip/venv fallback. Without
  `aiohttp` the bridge now prints a visible warning and disables the live view instead
  of only writing a log line.
- **`BRIDGE_VERSION` bumped to 3.9.12**, matching the extension manifest so the popup
  version display is meaningful again.
- README documents the live view, the stream port, and the **Remote commands** opt-in
  together with its risk.

### Security
- **Foreign WebSocket origins are rejected during the handshake.** The server now passes
  a `process_request` gate to `websockets.serve` that answers **403** for any `Origin`
  that is not `chrome-extension://`, `moz-extension://` or
  `safari-web-extension://`, so a page on any website can no longer open
  `ws://127.0.0.1:17613` and run tools such as `run_command` or `write_file`.
  `handle_client` repeats the check and closes the socket with code 1008 as a second
  layer. Clients without an `Origin` header (CLI tools, tests, native apps) still work;
  custom front ends can be listed in `ZS_BRIDGE_EXTRA_ORIGINS`.

### Bridge vs. `bridge.exe`
The bridge-side changes above (read-only progress channel, `aiohttp` live view, the
`/status` route and `BRIDGE_VERSION` 3.9.12) live in `bridge.py`. The bundled
`bridge.exe` was **not rebuilt** in this release, so Windows users who start it through
`start.bat` keep the previous bridge code, including `POST /push`. Rebuilding it needs
PyInstaller with `--hidden-import aiohttp`; until then those changes apply only when the
bridge runs from source.

## [V3.9.11] - 2026-11-17

### Added
- **Extension: Skills section in the Switch AI menu.** It sits below the AI grid. The first
  row is a bundled **Antislop** toggle (off by default). Skills in `.snapgent/skills/`, including
  imported ones, appear in the same list with the same toggle.
- **Antislop for Word.** A condensed writing rule set is added to the system prompt, so the AI
  avoids empty AI vocabulary, forced rhythm, filler, em dashes and invented facts.
- **Antislop for VS Code.** `antislop`, `antislop-ui` and `antislop-code` are installed into
  `.snapgent/skills/` when the toggle is turned on. Existing files are never overwritten.
- For MCP targets other than Word and VS Code, the Antislop row is dimmed and disabled.
- Antislop is by Miqdad Badjuber (MIT), https://github.com/miqdadbadjuber/anti-slop, bundled
  from commit 35b54dc. New file: `core/antislop-data.js`.

### Changed
- Extension and Snapgent App versions bumped to **3.9.11**. The bridge is unchanged
  (still 3.9.7), so `bridge.exe` does not need to be rebuilt.

## [V3.9.10] - 2026-11-17

### Added
- **Setup: Word MCP server.** `setup-config.ps1` (Windows) and `setup-config.py` (macOS/Linux)
  now detect `uvx` and register a `word` server (`office-word-mcp-server`) in `config.json`,
  so Microsoft Word `.docx` files can be created, read and edited from the chat bar target
  selector. If `uv` is not installed, the scripts print an install hint and the other
  servers stay available. The server works on `.docx` files on disk and does not need
  Microsoft Word to be installed.

### Changed
- Extension and Snapgent App versions bumped to **3.9.10**. The bridge is unchanged
  (still 3.9.7), so `bridge.exe` does not need to be rebuilt.

## [V3.9.9] - 2026-11-17

### Fixed
- **Extension: Background sessions now keep working in a hidden tab.** With the setting on,
  the reply-wait loop in `waitForResponse` still parked a hidden tab: `waitVisible()` returned
  at once, so the loop re-entered the park step every 400 ms and never read the reply. The
  session looked stalled until the tab was shown again. The park step now respects the
  setting. With the setting off, behavior is unchanged.

### Changed
- **Extension: the "bridge offline" verdict is now traceable.** Before the extension reports
  the bridge as offline, it records a `bridge.offlineVerdict` diagnostic with the command
  name, the error and sent state of the first attempt, and the kind, error and sent state
  of the retry. Every failure path used to end in the same message, so an "unreachable while
  the bridge is open" report could not be traced. This change only adds logging.
- Extension and Snapgent App versions bumped to **3.9.9**. The bridge is unchanged
  (still 3.9.7), so `bridge.exe` does not need to be rebuilt.

## [V3.9.8] - 2026-11-16

### Fixed
- **Bridge: a retry can no longer apply a tool twice.** A dropped socket used to look the
  same whether the request had never been sent or had reached the bridge and maybe run,
  so `write_file`, `run_command` or `git_commit` could be applied twice. The extension now
  records when a request left, retries only if it never did, and otherwise tells the model
  the tool may or may not have run. A reply from an older bridge without that field is
  treated as unsafe to retry.
- **The heartbeat no longer kills healthy sockets.** A suspended service worker used to
  close a working connection on elapsed time alone. It now asks for a pong first and
  closes the socket only when none comes back.
- **Scrolling up holds a command instead of dropping it.** A command that became ready
  just as you scrolled up was skipped and reported as not run. It now waits out the
  scroll window (bounded to two extra windows), and Stop stays visible and still cancels
  it. Scroll positions are tracked per element, so the sidebar, code blocks and textareas
  no longer trigger a false hold, and the scroll container counts as the transcript.
- **ChatGPT: language labels were over-stripped.** "Should we proceed?" no longer becomes
  "ould we proceed?", and "shell" or "Text of the file follows" keep their first letters.
- Restored the `ping` dispatcher entry and `turnSettled` / `sampleStream` that an earlier
  merge had folded away.

### Changed
- Retry, heartbeat and scroll rules now live in `core/guard.js`, shared by the extension
  and the tests. `core/guard.js` is loaded before `core/main.js` in every content script.
- Extension and Snapgent App versions bumped to **3.9.8**. The bridge is unchanged
  (still 3.9.7), so `bridge.exe` does not need to be rebuilt.

Thanks to @insiderinside (#3).

## [V3.9.7] - 2026-11-16

### Changed
- **Bridge: large-payload capacity.** MCP stdout buffer raised from 64 MB to 128 MB,
  and an oversized MCP response line no longer kills the server: the waiting request
  fails with a clear error and the server stays alive. WebSocket `max_size` raised from
  50 MB to 128 MB, `max_queue=256`, `ping_timeout` from 20 s to 90 s.
- **Bridge: requests run concurrently** (up to 32), so one slow tool call no longer
  blocks pings. Large JSON (over 256 KB) is parsed and serialized in a worker thread,
  and the Roblox process check no longer blocks the event loop.
- **Bridge: restart with backoff.** A failed MCP server is retried with a growing delay
  (up to 300 s) and logs `restarting (attempt N)` instead of every 5 seconds.
- **Bridge: errors are logged.** Failures sending to the extension are now logged, and
  handler errors are returned to the extension as `Bridge error`.
- Extension: `STALE_SOCKET_MS` raised from 25 s to 60 s (still below the bridge
  `ping_timeout`) so a very large frame does not cause a false reconnect.
- Extension: the target dropdown uses the display name, the Roblox server shows a tool
  count fallback, and the MCP popup's Background sessions row is simplified.
- Bridge version bumped to **3.9.7** (it was stuck at 3.9.4). `bridge.exe` is rebuilt.

### Added
- Three regression tests in `test_bridge.py`: ping during a slow call, large tool
  result over WebSocket, and an oversized MCP line.

## [V3.9.6] - 2026-11-16

### Changed
- **Yellow / black theme for the UI.** Result chips (including the outer ChatGPT
  box), the Switch AI menu and the MCP servers popup now share one yellow on warm
  near-black palette, with matching light-mode variants. Success and error chip
  colours are unchanged.
- Extension and Snapgent App versions bumped to **3.9.6**. The bridge is unchanged
  (still 3.9.4).

## [V3.9.5] - 2026-11-14

### Fixed
- **ChatGPT: the extension could not read replies after the 2026-11 layout change.**
  ChatGPT removed `data-message-author-role` and `.markdown`, so Start failed with
  "reply was never read (0 chars) - message DOM not matched". Turns are now read from
  the `[data-turn-key]` container, including both reply shapes (fenced code block and
  plain text). Older layouts keep working. Thanks to @insiderinside (#2) and
  @Abelion512 for the review.
- **A saturated ChatGPT conversation no longer hangs.** When ChatGPT answers with an
  empty placeholder turn, Start and the running agent now stop with a clear message
  (open a new chat and Start again) instead of waiting out the 45 s timeout or showing
  a false "Ready".
- **Start no longer reports "Ready" when the first reply has no command.** It now says
  why it did not complete and keeps Start available.

### Added
- **Background sessions (off by default).** With several chats open, a hidden tab can
  now keep its session running. Turn it on in the MCP popup under Sessions. Off keeps
  the previous behaviour, where a hidden tab pauses.

### Changed
- Extension and Snapgent App versions bumped to **3.9.5**. The bridge is unchanged
  (still 3.9.4).
- The Snapgent App now bundles the same extension scripts as the browser extension.

## [V3.9.4] - 2026-10-31

### Changed
- **MCP servers now start in parallel.** The bridge used to start servers one by
  one, so a slow or failing server (for example Roblox Studio not ready yet)
  delayed all the others. Servers now start together with `asyncio.gather`, and a
  startup error in one server no longer affects the rest.
- **The WebSocket opens before the servers start.** The extension can connect
  immediately. The tool catalogue is rebuilt and broadcast as each server becomes
  ready, so tools appear one server at a time instead of all at once.
- Bridge and extension versions bumped to **3.9.4**.

### Fixed
- **`bridge.exe` could not find `config.json` or write logs.** In a PyInstaller
  build, `__file__` points to a temporary extraction folder. The bridge now uses
  the folder of the `.exe` as its root when running frozen.
- **`bridge.exe` rebuilt.** The bundled Windows binary now includes the V3.9.2 fix
  for large MCP responses and the bridge version display, so the popup no longer
  shows `bridge old` on Windows.

### Upgrade
Pull the latest `main`, close and restart `start.bat`, then reload the extension
at `chrome://extensions` (or `edge://extensions`) and refresh open chat tabs (F5).

macOS and Linux: the launchers run `bridge.py`, so the update applies after you
pull and restart. On macOS, if an old executable named `bridge` (no extension)
exists in the folder, `MacOS_Start.command` runs it instead of `bridge.py`.
Delete that file so the new bridge is used.

## [V3.9.3] - 2026-10-31

### Added
- **Bridge version is now visible.** The bridge defines `BRIDGE_VERSION`, writes it
  to the startup log (`snapgent bridge v...`), sends it to the extension in the
  `connected` message, and reports it as the MCP `clientInfo` version instead of
  the fixed `1.0.0`.
- **Versions in the popup header.** The popup shows `ext vX · bridge vY`. If the
  bridge is too old to report a version, it shows `bridge old`, which means the
  bridge was not updated and restarted after pulling.

### Upgrade
Pull the latest `main`, restart the bridge, then reload the extension at
`chrome://extensions` (or `edge://extensions`) and refresh open chat tabs (F5).

## [V3.9.2] - 2026-10-31

### Fixed
- **Bridge stops responding after a large MCP response.** asyncio limits each
  line read from an MCP server to 64 KB. A single large response (for example
  `read_files` or `list_dir` on a big folder such as a home directory) made the
  stdout reader fail while the server process stayed alive, so the bridge never
  restarted it and every later request timed out. The stream limit is now
  64 MB, a dead reader now counts as a dead server so it is restarted
  automatically, and the cause is written to the log.

### Tests
- Added a regression test that sends a 200 KB response line through the bridge.

### Upgrade
Pull the latest `main` and restart the bridge. No extension reload is needed
for the bridge fix itself.

## [V3.9.1] - 2026-10-31

### Fixed
- **Target dropdown not clickable.** The target menu is no longer rewritten when
  its contents have not changed. Periodic status updates used to redraw the
  buttons between mouse-down and mouse-up, so the click never fired.
- **Re-enabled MCP server missing from the dropdown.** Toggling a server in the
  **MCP servers** panel now refreshes the target dropdown immediately, without
  waiting for the panel to close.

### Documentation
- Added troubleshooting rows to `README.md` for a missing MCP server in the
  target dropdown and for dropdown clicks that do nothing.

### Upgrade
Pull the latest `main`, reload the extension at `chrome://extensions` (or
`edge://extensions`), then refresh open chat tabs (F5).

## [V3.9] - 2026-10-30

### Added
- **Mistral (Vibe Code) provider** for `chat.mistral.ai`. It is marked
  *Experimental*: the page selectors (editor, messages, send and stop buttons)
  are generic and have not yet been verified against the live site, so detection
  may need adjusting. Requires signing in to Mistral.

### Changed
- **MCP isolation.** The AI can now only see and use the MCP server selected in
  the target dropdown:
  - `list_mcp_servers` lists only the selected server, and only if its toggle is on.
  - `list_commands` refuses any `server` other than the selected one, without
    revealing whether that server exists or is enabled.
  - Commands are refused when the selected server is toggled off, when they use
    another server's `server/tool` prefix, or when the tool is not in the
    selected server's catalogue (this check is no longer skipped when the
    catalogue is empty).
  - Error messages and the periodic reminder no longer mention other servers.
  - The extension now sends the selected server with every `call_tool` request,
    and `bridge.py` rejects a tool that belongs to a different server. Requests
    without this field keep the old behaviour, so older extensions still work.

### Known limitations
- Isolation relies on the extension telling the bridge which server is
  selected. The bridge does not know the toggle state by itself.
- The Roblox system prompt still tells the AI to call `list_mcp_servers` when the
  user names another app. This does not affect the VS Code target.
- The Mistral selectors are untested on the live site.

## [V3.8] - 2026-10-30

### Added
- **Skills.** Reusable instructions stored in the workspace at
  `.snapgent/skills/<name>/SKILL.md`. The skill list is added to the system
  prompt at the start of a chat, and the AI reads a skill's `SKILL.md` with
  `read_file` when a task matches its description. Skills are guidance only and
  scripts are never run without user confirmation. Includes an example
  `commit-message` skill.
- **Skills popup.** A star (★) button in the snapgentV3 menu opens a popup with
  a toggle for each skill, so only the skills you want are listed to the AI.
- **Skill import.** Import a skill by pasting text or by choosing a `.md` or
  `.txt` file, then review it and confirm before it is saved.
- **Global skill library.** Save a skill to a library shared across workspaces,
  install it into the current workspace, or delete it from the library.

### Fixed
- **False "Studio offline" message** shown on every target, not only Roblox
  Studio.

### Known limitations
- The skill list is loaded at bootstrap, so changes apply from the next chat
  session.
- Skills only work for the VS Code target.
- Zip import is not available yet.
- The global library is stored in the browser and does not sync across devices.

## [V3.7.1] - 2026-10-30

### Fixed
- **ChatGPT: "Agent is working" and the Stop button could stay on forever** when
  the loop got stuck waiting for a reply. A watchdog now stops the loop after 3
  minutes with no progress (tab visible, no tool running), releases the cover
  and Stop button, and shows an "Agent stopped waiting" banner. Time spent with
  the tab hidden or a tool running is not counted.
- **ChatGPT: tool results could stay visible as a raw blue bubble.** A hidden
  screen-reader label ("You said:") at the start of a user turn is now ignored
  when detecting injected `Output of '...'` results, so they can be masked.
  This is a best-effort fix and is not yet confirmed on the live site.

## [V3.7] - 2026-10-30

### Added
- **MCP settings popup.** A gear button next to "Switch AI" opens a popup with a
  toggle for each MCP server. Disabled servers disappear from the target
  dropdown and are filtered out of `list_mcp_servers` and `list_commands`, so
  their tool schemas are never sent to the AI and cost no tokens. Servers that
  were never toggled stay enabled.

### Changed
- **Switch AI menu** now lists AI sites in a 3-column grid (2 columns on narrow
  screens) instead of one long vertical list.
- **MCP target dropdown** uses a custom dark menu that matches the Switch AI
  menu instead of the native browser select.
- **Stop button** is now yellow with black text and the same pill shape as the
  dropdown buttons.
- **Banners** (such as "Reload page") use the yellow and black theme and appear
  at the top center instead of the top-right corner.

## [V3.6] - 2026-10-29

### Added
- **Four new VS Code workspace tools, 28 in total.**
  - `delete_file` deletes one file inside the workspace. Directories, the
    workspace root, and anything under `.git` are refused.
  - `apply_patch` applies several exact text replacements to one file in a
    single call. Each `old_text` must match exactly once, and nothing is written
    if any edit fails.
  - `git_add` stages specific paths. Staging the whole workspace is refused.
  - `git_commit` commits the staged changes with a message. It never stages
    files on its own and has no amend option.
- Tests for the 28-tool catalog, `delete_file` safety checks, and the
  all-or-nothing behavior of `apply_patch`.

### Changed
- The VS Code MCP server now reports 28 workspace tools instead of 24.

## [V3.5] - 2026-10-29

### Changed
- **MCP target can be switched at any time.** The MCP selector in the chat bar
  is no longer locked while the agent is starting or running, and the "Choose a
  target first" guard is gone. After a switch the new target is saved and the
  page reloads automatically, so the extension restarts against the newly
  selected MCP server. A running session in that tab stops on reload and must be
  started again.

## [V3.4] - 2026-10-29

### Changed
- **Extension renamed to snapgentV3.** The extension name and description no
  longer refer to a Roblox Studio agent; they now describe a VS Code agent
  connected through the local bridge.
- **ChatGPT: supports the newer chatgpt.com layout.** Assistant replies rendered
  in a `DilResponseRoot` element (without `data-message-author-role`) are now
  counted and read as replies, and the composer is also detected as the
  accessible "Ask ChatGPT" textbox. The classic layout keeps working.

### Added
- Tests for the new ChatGPT layout: composer detection, reply counting, reply
  text, and command parsing from a `DilResponseRoot` reply.

## [V3.2] - 2026-10-29

### Added
- **Optional EffectCraft MCP support on Windows.** The chat bar includes
  EffectCraft as a selectable target. `start.bat` detects EffectCraft in common
  install locations, configures its local MCP entry, and starts the app's
  control channel automatically. Custom install locations can still be set in
  the local, Git-ignored `config.json`.

## [V3.3] - 2026-10-29

### Added
- **macOS MCP auto-setup.** The launcher detects the bundled VS Code MCP,
  Roblox Studio's `StudioMCP`, and an installed EffectCraft CLI, then writes
  their local configuration and starts EffectCraft's control channel.
- **macOS VS Code workspace detection.** The VS Code MCP server now reads
  workspace state from the macOS stable, Insiders, and VSCodium storage paths.
- **Cross-platform Python bridge for macOS.** The macOS launcher now runs
  `bridge.py`, which serves the same local WebSocket protocol and manages
  configured MCP stdio servers independently from the Windows `bridge.exe`.
- **Linux launcher and MCP setup.** `Linux_Start.sh` uses the Python bridge,
  detects VS Code and EffectCraft, and writes local MCP configuration.
- **Linux VS Code workspace detection.** The VS Code MCP server now reads
  stable, Insiders, and VSCodium workspace state from XDG config locations.

### Fixed
- **macOS launcher no longer attempts to run `bridge.exe`.** It prefers a
  native `bridge` binary when present, then falls back to the Python bridge.

## [3.0.0] - 2026-10-25

### Changed
- Align the extension version with the SnapgentV3 release line.

## [1.5.4] - 2026-09-06

### Fixed
- **ChatGPT: the snapgentV3 bar is back where it belongs, above the composer.**
  ChatGPT redesigned its input box and renamed the layout slots it is built
  from: the full-width row across the top used to be called `header` and is now
  called `eyebrow`. snapgentV3 still asked for `header`, a name that no longer
  exists, so the browser invented a place for the bar instead - it landed in a
  stray strip at the bottom right of the composer, and the text field itself was
  squeezed to zero width in the process. The bar now claims the correct row, and
  it also reads the layout live rather than trusting a fixed name, so the next
  time ChatGPT renames its slots the bar will follow instead of breaking.

### Changed
- **ChatGPT: replies are read straight from the page again.** The same redesign
  replaced the code-block editor that used to render each line separately and
  cut long lines off around 2000 characters - the cause of the truncated
  commands fixed in 1.5.1. Code blocks are now plain text with real line breaks,
  and a 400-line block reads back whole. The workaround stays in place for
  anyone still on the old interface.

## [1.5.3] - 2026-08-22

### Changed
- **Kimi moved to kimi.ai.** Kimi's old address, `kimi.com`, now asks for a
  Chinese phone number to sign in, which locked most people out. Kimi runs on
  `kimi.ai` from now on - the extension only activates there. The page itself is
  unchanged, so nothing about using Kimi with snapgentV3 is different: open
  https://www.kimi.ai, the bar appears above the input box as before. If you had
  Kimi tabs open on the old address, reopen them on the new one.
- **DeepSeek: the Instant model is now allowed to run the agent.** Starting a
  session forced the Expert tab and, worse, the readiness gate only ever accepted
  Expert or Vision - so picking Instant left "Start Roblox agent" spinning
  forever with no explanation. Instant is now respected like Vision: pick it
  before starting and the session runs on it. It is much faster than Expert, at
  the cost of the reasoning pass. Images stay disabled on Instant exactly as they
  are on Expert - the Vision tab is still the only one that can see screenshots,
  so `screen_capture` is not offered to the model on the other two.

### Fixed
- **DeepSeek: a reply written in DeepSeek's own tool-call markup no longer kills
  the turn.** DeepSeek sometimes answers with its internal DSML invoke tags
  instead of a snapgentV3 command. That format carries none of the markers
  snapgentV3 looks for, so nothing recognised it as a command attempt: the tool
  never ran, the raw tags were left on screen, and the agent silently stopped
  with the user waiting on a dead turn. It is now detected, the markup is hidden
  behind a tool chip like any other command, and DeepSeek is told the format is
  unreadable so it rewrites the call properly. The chip shows the usual spinner
  while the model is still writing, then settles red as "wrong format".
- **ChatGPT: the snapgentV3 bar no longer collides with the composer's rounded
  corners.** The composer card is rounded by 28px and the bar sits flush against
  its top edge, so the Discord button's corner fell outside the rounded shape and
  was sliced off by the card. Both ends of the bar are inset to clear the curve.

## [1.5.2] - 2026-08-14

### Added
- **ChatGPT: the operating instructions are now re-stated periodically.** ChatGPT
  summarises its own context mid-session, and the part it drops first is the
  *mechanism* - that an extension reads its replies and really runs them. It
  would then answer "I can't invoke those commands in this session" while the
  extension sat there, ready. The full instructions are now re-sent
  automatically, riding along on a tool result so they cost no extra message and
  stay hidden from you (they appear as a "Reminder" chip). A tool result is
  never shortened to make room: if the pair would not fit, the reminder simply
  waits for the next one. ChatGPT only - no other provider needs it.
- **ChatGPT: an image you send is now treated as reference material.** Unless you
  explicitly ask for a picture, ChatGPT used to answer a screenshot or a mockup
  by *generating a new image* instead of doing the work it was meant to
  illustrate - and its image tool cannot reach your place anyway.

### Fixed
- **ChatGPT: you can chat normally again without starting an agent.** On a blank
  ChatGPT tab the extension refused to let a message send until you clicked
  "Start Roblox agent". Every other provider only suggests it; ChatGPT was the
  odd one out.
- **A finished command is no longer stranded as "not run".** After a long reply
  (seen on Qwen writing for 400s and more) the loop could give up while the model
  was still going; eight seconds later the completed command was written off for
  good. That window is now three minutes, so the command actually runs.
- **A clear message when snapgentV3 is updated while a tab is open.** Chrome
  updates extensions underneath open tabs, which leaves the page running a
  version that no longer exists. snapgentV3 reported this as "the bridge stopped
  on your PC - run start.bat", sending you to fix something that was never
  broken. It now says plainly that the page needs reloading, and offers a Reload
  button - your bridge and Studio are untouched.
- **The AI no longer claims your bridge is offline without checking.** After one
  momentary outage it would keep repeating "Roblox is offline" from memory, even
  once everything was back. It must now actually run a command before saying so.

## [1.5.1] - 2026-08-13

### Added
- **ChatGPT support (chatgpt.com).** snapgentV3 now runs on ChatGPT as an
  eighth provider. Image input is deliberately disabled there: ChatGPT's free
  tier caps files/images on a separate quota from messages, so vision would
  work only part of the day. Reasoning mode ("Analyser") and the model picker
  are left entirely to you.

### Fixed
- **Meta AI: fixed large commands failing with "bad JSON".** Meta renders a
  ```json block as an interactive viewer whose default *Tree* view does not
  merely decorate the JSON - it **abridges** it: a large array or object is
  replaced by a summary placeholder. A 19103-character `multi_edit` was present
  in the page as 223 characters ending in `"edits":[1 item]`, so snapgentV3 sent
  the parser a truncated object and the command came back as a parse error every
  time. This is also why the tool chip's token counter climbed while the reply
  streamed and then **collapsed to about 44 tokens** the moment the block
  finished rendering - the counter was faithfully reporting what could be read.
  Command blocks are now switched to the viewer's *Raw* tab, which holds the
  verbatim source; the 19103-character payload is read whole.
- **Clearer diagnosis when Roblox refuses to parse Luau.** "Failed to parse
  command code" is Studio's generic parse rejection, but snapgentV3 always
  answered it with "your code block was empty or the marker was wrong". When a
  full code string *had* been sent, that advice pointed the model at a problem
  that did not exist, so it re-sent the same payload and failed again. The hint
  now only mentions the `###LUA###` markers when the code really was empty, and
  otherwise reports how many characters were sent and names the real causes -
  invalid syntax, or code too large/complex for the parser. (Measured live: a
  `return 1+1+1+…` chain ran at 1006 characters and was rejected at 2006.)
- **ChatGPT: fixed most tool calls failing outright.** ChatGPT renders code
  blocks with CodeMirror, which puts one element per line and **no newline
  characters at all** in the page. Reading a reply the usual way therefore
  returned the whole script glued onto a single line, so a perfectly valid
  command came back as "Failed to parse command code / your code block was
  empty", and the calls that did run reported every Luau error on line 1.
  Replies are now read with the line structure preserved.
- **ChatGPT: fixed long commands being executed truncated.** Beyond roughly
  2000-4000 characters, CodeMirror only renders *part* of a long line and the
  rendered text then stays frozen while the model keeps writing - the tool
  chip's token counter would climb, drop back to about 500 tokens, freeze
  there, and the command would run cut off. Measured live: a 21273-character
  command of which the page exposed 4049. snapgentV3 now reads the editor's
  real document instead of the rendered page, through a new MAIN-world tap
  (`providers/chatgpt-cm.js`), the same approach already used for Qwen's
  Monaco editor. A 5.3k-token `multi_edit` now applies whole.
- **ChatGPT: fixed the raw command staying visible.** When the model writes a
  command without wrapping it in a code fence, ChatGPT splits it into dozens of
  sibling paragraphs (68 of them for a 208-line script) and only the first one
  carried the marker, so the rest of the script stayed on screen. The whole
  marker-to-marker range is now hidden, including while it streams.
- **Fixed the agent dying silently when the model called a tool the
  function-calling way.** A reply like
  `{"toolName": "get_studio_state", "studio_id": "…"}` names a real tool but
  uses the wrong key, so nothing recognised it as a command: the turn was
  finalised as a plain-text answer and the loop simply ended, leaving the agent
  looking frozen (seen on ChatGPT in a long session). snapgentV3 now spots a
  known tool named under `toolName` / `tool` / `name` / `function` / `action`
  and asks the model to rewrite it with the proper envelope, exactly as it
  already did for a missing `###LUA###` opener or bare parameters. Prose that
  merely mentions a tool name is not affected - the check requires a tool that
  is really in the catalogue.
- **Fixed the "Agent is working…" cover hanging past the composer on the first
  send.** Injecting the system prompt grows the composer, the page gains a
  scrollbar and the content column narrows, so the composer slides sideways -
  and a site that animates that move updates its layout after the cover has
  already been placed, leaving it a frame behind (28px past the card's right
  edge on ChatGPT). The cover is now clamped to the composer card, so a stale
  measurement can never be seen. Only the first send was affected, because the
  composer stops moving once it is docked at the bottom.

## [1.5.0] - 2026-07-30

### Fixed
- **Backgrounding the AI tab no longer strands a pending command as a grey
  "not run".** `waitForResponse` now parks entirely while the tab is hidden and
  shifts every internal deadline (inactivity timeout, warm-up, text-stability,
  etc.) forward by the parked duration, instead of letting them keep ticking
  off-screen. `waitVisible` switched from polling to listening for
  `visibilitychange` - Chrome clamps chained background timers to one tick per
  minute after 5 minutes hidden, which used to delay the resume by up to a
  minute. The bar now shows a **Paused** state while parked, and a genuinely
  empty reply from the site now shows a banner instead of ending the loop
  silently.
- **Gemini: fixed the page freezing (nothing clickable) on a large tool
  result.** Gemini's composer inserts text line by line, synchronously, on the
  main thread - a 2599-line `http_get` result froze the page for about a
  minute. Outgoing text is now capped (120k chars / 1200 lines, head and tail
  kept) and the insert yields to the browser every 120 lines.
- **Gemini: fixed the system prompt occasionally never leaving the composer on
  Start.** The wedged-stop-button detector latches for 2 seconds from the
  first time it sees a stop button, so the single recovery attempt at boot -
  the very first sighting - was refused by its own guard. It now retries
  across that window and retypes as a last resort.
- **Kimi: fixed the model picker opening and closing in a loop.** Kimi's K3
  update removed the model (K2.6) the default-model routine used to select,
  so it kept hunting for a row that no longer exists. It now only acts when
  the current model is **K3 Swarm** (matched by name, any UI language) and
  gives up after a few tries instead of looping. The native-agent warning
  guard was equally broken by the same update and now reads the model label
  at its new location.
- **Degraded mode (Roblox Studio closed, running on an addon server only)
  starts much faster.** The tool catalogue request blocks until timeout when
  Roblox is down, and the boot sequence called it three times in a row. Added
  a 30s cache on the catalogue and cut the request timeout from 25s to 10s.

## [1.4.9] - 2026-07-24

### Added
- **Popup: new Settings button.** Opens the same Switch AI / support panel
  as the in-page bar, without needing an already-started conversation. The
  footer text no longer singles out chat.deepseek.com - it now points to
  "a supported AI" since seven providers are supported.
- **Bridge: auto-recovers its own port on relaunch.** Relaunching `start.bat`
  while a previous Bridge was still holding port 17613 (window closed with
  the X, a crash, a double launch) used to crash with a cryptic, sometimes
  localized `OSError [WinError 10048]`. The Bridge now detects and kills a
  leftover Bridge process it can positively identify (by command line, never
  by process name alone) before binding, and falls through to a clear,
  actionable message - with the exact `netstat`/`taskkill` commands and the
  `ZS_BRIDGE_PORT` override - if the port is held by something else.

### Fixed
- **The agent could parse/execute commands while its AI tab was backgrounded
  or the window minimized.** Background tabs throttle rendering and timers,
  which made DOM reads unreliable and could send duplicate feedback or run a
  tool blind (observed live: GLM kept running `execute_luau` while minimized).
  The agent loop, the tool-dispatch step, and the auto-resume watchdog now
  all gate on `document.visibilityState` and park - with no time limit -
  until the AI tab is the foreground tab again, then resume exactly where
  they left off. Working with Roblox Studio focused while the AI tab stays
  the active tab in its own window is unaffected; this only pauses execution
  while that tab is truly backgrounded or its window minimized.

## [1.4.8] - 2026-07-22

### Added
- **macOS and Linux support for the Bridge.** A new self-contained
  `MacOS_Start.command` launcher (double-click in Finder - no Terminal
  knowledge needed) finds Python 3.9+, installs `websockets` if missing,
  frees a previous Bridge still holding the port, and runs `bridge.py`,
  mirroring what `start.bat` already does on Windows. `launch_studio_mcp.py`
  now also locates Roblox Studio's MCP binary inside the macOS app bundle
  (`RobloxStudio.app/Contents/MacOS/StudioMCP`), with a `ZS_STUDIO_MCP_PATH`
  override for non-standard installs.
- **DeepSeek: outgoing messages are now truncated to fit its input limit.**
  DeepSeek's composer silently refuses to send past 163840 characters
  (validated live), which could wedge the agent in the input box after a
  large tool result (a big `http_get` / `get_page_text` / Luau dump). Long
  results are now truncated to a safe margin below that limit, keeping both
  the start and the end of the content, the same approach already used for
  Qwen and Arena.

## [1.4.7] - 2026-07-21

### Fixed
- **Qwen: a tool could show a green "done" check while it never ran and returned
  no result** (seen rarely with repeated `multi_edit` / `execute_luau` calls, with
  no Stop or regenerate involved). Qwen virtualizes its message list, so the
  off-DOM "already executed" record was keyed on the positional turn index, and
  two turns that shared the same 60-character command prefix could collide on the
  same index. That false positive made the auto-resume watchdog skip the fresh
  command (so it never ran, no result was injected) while the chip was still
  painted a green check. The dedupe now keys on Qwen's stable per-turn id
  (`chat-response-message-<uuid>`, exposed as `itemKey`) instead of the index, so
  the collision cannot happen.
- **Qwen: the snapgentV3 bar covered the "Expand more models" submenu.** That
  fly-out is a separate body-portalled `.ant-dropdown` at a low z-index, not the
  main model dropdown, so the bar drew on top of it. Raised just that dropdown
  above the bar (scoped so other Ant menus and tooltips are untouched).

### Added
- **Per-model image support on Qwen.** Qwen offers both multimodal and text-only
  models, switchable mid-conversation, and image input only works on the
  multimodal ones. `screen_capture` and image input are now enabled only on a
  vision-capable model (Qwen3.7-Plus, Qwen3.6-Plus, Qwen3.6-27B, Qwen3.8-Max-Preview)
  and correctly withheld on a text-only one (Qwen3.7-Max, Qwen3.6-Max-Preview),
  read from the selected model and updated when you switch models.
- **Image support on DeepSeek's Vision model.** DeepSeek forces its Expert model
  for the agent, but if you choose the Vision tab that choice is now respected and
  `screen_capture` plus image input are enabled for it. Selecting Vision is
  detected reliably, including after switching conversations. Image attachment was
  also fixed: it used to stage the same image multiple times and never send,
  because the upload went through a paste that only made a local preview and never
  uploaded the file. It now uses DeepSeek's real file upload and sends once the
  upload completes.

## [1.4.6] - 2026-07-19

### Fixed
- **Kimi's login and "priority queue" popups were covered by the snapgentV3
  bar**: both render as full-screen fixed masks (`.login-modal-mask` and
  `.modal-mask`) rather than a standard `[role="dialog"]`, so the generic
  overlay probe used by other providers never caught them. The anchored bar
  (a full-width fixed element hugging the composer) and the "unstable"
  warning pill sat on top of the mask and could intercept clicks meant for
  its buttons (e.g. "Continue with Google"). Added a Kimi-specific
  `overlayBlocking()` that detects both mask classes by real visibility; the
  core already hides the whole bar while it reports true, and restores it the
  instant the mask clears.

### Added
- **Kimi now defaults fresh chats to K2.6**: Kimi lands new chats on K3,
  which is flagged unstable here and easy to miss switching away from. A
  brand new or emptied chat now picks K2.6 automatically, once; a deliberate
  manual switch to K3 on that same chat is left alone.

## [1.4.5] - 2026-07-18

### Fixed
- **DeepSeek re-executed old tool commands when scrolling up in a long
  conversation**: DeepSeek virtualizes its message list, so scrolling up makes
  an OLD command turn the last *rendered* assistant turn - its injected result
  sits below the fold (unrendered), the in-memory "already executed" record is
  empty after a page reload, and the node change makes generation detection
  flicker true, refreshing the auto-resume watchdog's freshness clock. The
  watchdog then re-fired the historical tool. Three-layer fix (validated live):
  - The off-DOM executed/halted dedupe maps now key on a virtualization-stable
    per-turn id (`itemKey`, DeepSeek's `data-virtual-list-item-key`) instead of
    the positional assistant index, which collides across scroll windows.
  - The watchdog skips any command turn whose stable id is below the session's
    high-water mark (`A.maxTurnId`) - a scrolled-back old turn can never resume,
    even right after a reload (`resume.skipOld` in the diag ring).
  - The watchdog also skips a command turn whose injected result is rendered
    right below it (settled history), a provider-generic guard.
- **Gemini stranded a tool result in the composer ("Message could not be
  sent")**: after a generation ends, Gemini's action button can stay WEDGED on
  the stop icon instead of reverting to the send arrow. The loop's generation
  *detection* already tolerates this (WEDGE_MS), so the tool ran, but the *send*
  waited for an `arrow_upward` button that never appeared - four retries failed
  and the injected result sat unsent in the composer. `typeAndSend` now resets a
  frozen stop button (clicking it, guarded by the same not-actually-generating
  check) so the send button reappears, then sends (validated live). The native
  stop-click hook now ignores non-trusted (programmatic) clicks, so this
  un-wedge click is never mistaken for the user halting the agent - otherwise
  the next legitimate command was wrongly marked "stopped".

## [1.4.4] - 2026-07-16

### Fixed
- **Qwen fired tool commands mid-stream ("Bad JSON" while Qwen was still
  writing)**: Qwen's frontend update (fe 0.2.73) now emits `status:"finished"`
  in its SSE stream ~12s before the stream actually closes. The network tap
  treated that as the turn's end, so a still-incomplete command (e.g. an
  unclosed `###LUA###` block) was extracted and sent, and the loop's premature
  "unclosed" feedback was injected while the model kept writing. Fixed by no
  longer treating `status:"finished"` as done, and by having generation
  detection check the DOM stop button first (validated live: it now tracks the
  real stream end closely, unlike its old ~6s lag).

### Changed
- **Removed the "⚠ unstable" badge on Qwen's Auto/Think modes**: those modes
  used to make Qwen claim a tool "does not exist" without even trying it. The
  extension never force-switches Qwen's mode, so Auto (Qwen's own default) is
  left untouched.

## [1.4.3] - 2026-07-15

Adds a seventh AI provider (Meta AI) and fixes a Qwen tool-turn regression, plus
further Studio-port recovery hardening and a friendlier system prompt.

### Added
- **Meta AI (www.meta.ai) as a provider**: full snapgentV3 support on Meta AI -
  new `providers/meta.js`, manifest content script + host permissions, and the
  provider switcher entry. Handles Meta's React DOM: reasoning ("Réflexion")
  chain-of-thought is excluded from the read text, the interactive JSON viewer
  and collapsible code blocks are masked so a streamed command never flashes, and
  the composer card is fully covered while typing. Meta AI accepts very large
  prompts, so no Qwen-style send cap is needed.

### Fixed
- **Qwen tool result took ~30s to inject on every tool turn**: Qwen dropped the
  assistant turn's own `id`, so `lastAssistantId()` returned null and the core
  fell back to the virtualized flat count, waiting the full ~30s NO_TURN_GRACE
  each turn. It now reads the stable `chat-response-message-<uuid>` descendant
  (with the old id kept as a fallback).
- **Qwen refused oversized messages**: a large tool result past Qwen's 131072
  character composer cap silently wedged the loop in the input box. Outgoing text
  is now truncated to a safe margin, keeping the head and tail and marking the gap
  so the model does not re-run the command.

### Changed
- **Friendlier, less restrictive system prompt**: the "do not use native tools"
  wording is reframed as a technical note (the site's own sandbox cannot reach the
  user's Studio) rather than a hard prohibition, with an explicit "you can act
  directly in the user's project" section. Reduces provider refusals.
- **Studio-port recovery hardening**: PID-based reclaim of leftover `StudioMCP`
  zombies and clearer, de-duplicated action banners on top of the 1.4.2 port
  hijack recovery.

## [1.4.2] - 2026-07-13

Follow-up robustness fixes for the Studio-connection failures the 1.4.1 work
did not cover: a rare "0 tools that survives every restart" deadlock, and a
third-party app silently hijacking Studio's MCP port.

### Fixed
- **A third-party app (e.g. ropilot) hijacking Studio's MCP port**: whichever
  program binds Studio's MCP port (13469) FIRST wins it, and if that is not
  Studio, `StudioMCP.exe` connects to the wrong host - the handshake succeeds
  but no tools ever appear. A PC reboot never helps because the offending app
  restarts with Windows and can grab the port before Studio again. The existing
  one-shot port check at boot could miss it. The bridge now detects the hijack
  from an unmistakable, timing-independent signal - `StudioMCP.exe` reporting it
  cannot parse the host's messages on that port - then kills the offending
  process (by port owner, with a fallback that kills the known squatter by
  name), restarts the proxy, and tells the user which app to uninstall or remove
  from Windows startup so it stops coming back. It never stays silent: if it
  cannot identify or kill the squatter it prints how to find it by hand.
- **`_port_owner` was IPv4-only**: the internal port-owner probe ran
  `netstat -p TCP`, so a squatter listening on IPv6 loopback was invisible to
  it; it now scans TCP and TCPv6.
- **A missing custom-MCP command (e.g. `uvx` not installed) looked like an
  endless silent restart loop**: when a configured server's command could not
  be found on PATH, the process never started, so there was no exit code and no
  stderr, and the crash-loop banner printed "the server printed no error output
  before dying". The bridge now catches the launch failure and names the real
  cause ("command not found: 'uvx' ...") both on the first attempt and in the
  crash-loop banner, while auto-restart keeps retrying in case the dependency
  is installed later.

### Changed
- After killing a port squatter, the "toggle Studio's MCP server OFF/ON"
  instruction now prints IMMEDIATELY (right after the kill) instead of only
  after the ~48s server-launch grace loop - so the user acts within seconds
  instead of staring at a seemingly-idle terminal for a minute. Toggling early
  also lets the grace loop pick up the tools and go green right away.
- **0 tools that no restart could fix**: if a `StudioMCP.exe` from a crashed
  session kept listening on Studio's MCP port (13469), reopening Studio made
  its MCP plugin do its one-shot registration against that *zombie* process.
  Because a Studio window was now running, both existing cleanups skipped it
  (the orphan-killer only acts when no Studio runs; the port check treats any
  Roblox-path owner as legitimate), so our fresh proxy could never own the
  port - 0 tools forever, unfixable by restarting Studio or the bridge in any
  order. The bridge now identifies the port owner by process ID: a
  `StudioMCP.exe` holding the port that this bridge did not launch (outside our
  own process tree) is a leftover by definition, so it is killed and the proxy
  restarted - at boot and again in the live watcher if the catalogue stays
  empty with Studio open. It then tells the user the one action that finishes
  recovery: open Assistant Settings > MCP Servers so Studio re-registers. If
  the process tree can't be read, nothing is killed (a healthy connection is
  never put at risk).
- The extension now tells non-technical users to "Run start.bat" instead of
  "Run python bridge.py" / "Run the snapgentV3 bridge" in the offline panel,
  popup, and startup banner, matching the one-click launcher the README ships.

## [1.4.1] - 2026-07-11

Robustness release focused on the Roblox Studio connection lifecycle. Every
fix below was reproduced and validated live against a real Studio + Blender
setup, including the Roblox-side bugs reported on the devforum (StudioMCP
stale-pipe disconnects, MCP toggle turning off after a Studio update).

### Fixed
- **Phantom "Studio connected" state**: leftover `StudioMCP.exe` processes
  from a previous session or a Studio crash kept answering the bridge as if a
  Studio were attached, so the terminal and the extension showed green with
  Studio fully closed. The bridge now kills orphaned `StudioMCP.exe` at boot
  (only when no real Studio window exists, so a live connection can never be
  hit), and the boot banner re-confirms a positive probe before announcing a
  connection.
- **Status dot stuck green with Studio closed**: when StudioMCP advertised an
  empty tool catalogue (Studio closed at launch), the connectivity probe
  returned "unknown" instead of "disconnected", and the extension's
  don't-degrade-on-unknown rule kept the dot green forever. An alive Roblox
  proxy with an empty catalogue is now an authoritative "not connected".
- **Studio opened after the bridge was never detected** (yellow until a full
  bridge restart): two combined causes. (1) Nothing ever re-asked for the
  tool catalogue once the launch-time retry window expired - the watcher now
  re-polls `tools/list` while the catalogue is empty, so a late-attaching
  Studio is picked up within seconds. (2) Studio's MCP plugin registers with
  the MCP channel exactly ONCE (late in Studio's boot, or when the Assistant
  Settings > MCP Servers panel is opened/toggled) and never retries; the
  bridge's own recovery restarts could kill the MCP listener at that exact
  moment, permanently orphaning the plugin. The bridge no longer restarts the
  Roblox proxy while a Studio window is running, and both the terminal and
  the extension now say the one thing that actually fixes an orphaned
  plugin: open Assistant Settings > MCP Servers in Studio (validated three
  times live; a proxy-side restart provably cannot repair it).
- **Watcher crash silently disabling all Studio monitoring**: an unbound
  variable in the place-churn detector could kill the background watcher
  right after a reconnect, silently stopping every status update until the
  next bridge restart. Fixed, and both watchers are now supervised: a crash
  is logged in red and the watcher restarts itself in 5 seconds.
- Boot/connection messages no longer blame the merged multi-server tool count
  on Roblox ("49 tools loaded but NO Roblox Studio connected" when 22 of
  those were Blender's): every Roblox-specific message now uses the
  Roblox-only count.

### Added
- **Fast startup with addon servers**: MCP servers now launch in parallel and
  the extension-facing socket opens immediately, so a slow or absent Roblox
  Studio no longer delays Blender (or any addon) by up to a minute. The
  Roblox diagnostic continues in the background and the bridge pushes status
  updates to already-connected extensions as servers come up - previously an
  extension that connected early could keep a stale "addon offline" snapshot
  forever (greyed Start button instead of the orange degraded start).
- **Self-healing for Roblox's own disconnect bugs**: sustained loss of the
  Studio connection (stale named-pipe state, periodic silent disconnects)
  now auto-restarts the Roblox proxy - but only when no Studio window is
  running, where it is safe and effective.
- **Studio-update detection**: when a disconnect coincides with a new Studio
  version folder appearing, the terminal says Studio likely turned its MCP
  toggle off after updating (a known Roblox bug) and points at the exact
  setting, instead of retrying a recovery that cannot work.
- Extension messages distinguish "Roblox Studio is not running" from "Studio
  is running but not connected" (new `studio_proc` status field), each with
  its own corrective step.
- Terminal spinner during slow startup phases (server launch, Studio
  attach), so the console never looks frozen; only one spinner animates at a
  time.
- start.bat hardening: refuses to run from an unextracted ZIP, handles
  missing winget, rescans install folders after a winget install (PATH not
  refreshed), prints the Python version and the bridge's exit code on
  screen, and logs the Windows build - so a single screenshot of the
  terminal carries enough context for support.

## [1.4.0] - 2026-07-08

### Added
- Multi-MCP addon servers (experimental): a new "MCP servers" section in the
  panel menu lets you add or remove additional MCP servers (Blender,
  Sketchfab, or any local MCP command) alongside the always-primary Roblox
  Studio connection. The bridge rewrites `config.json` and restarts itself to
  load a change; Roblox stays protected from edits/removal and its status dot
  is scoped to Roblox alone so an addon going down never misrepresents the
  primary connection. New `list_mcp_servers` command and a `server` param on
  `list_commands` let the model discover and use addon tool sets on demand.
  When Roblox is down but an addon server is alive, the panel now offers a
  degraded start instead of refusing to start at all.
- Vision support (screen_capture / other tool-returned images) enabled for
  Arena, Gemini, GLM, Kimi and Qwen, each with a real "upload finished" signal
  before sending instead of trusting the first local preview, fixing several
  silent-attachment-drop and duplicate-attachment-on-retry bugs. A tool from
  any connected server that returns an image now gets the camera chip and is
  remembered for future calls, even for a custom MCP server whose name gives
  no hint it returns images.
- Parser: a JSON command cut off by the model's own output limit, missing
  only its trailing closing brackets, is now auto-completed and executed
  instead of failing with a parse error and forcing a full retry turn.
  Strictly refuses to salvage anything where real content (not just closers)
  was cut off.
- Per-reason parse-error feedback (cut off, bad JSON, missing ###LUA###
  opener, wrong envelope) instead of one generic "bad JSON" message, so the
  model fixes the actual problem instead of guessing.

### Fixed
- DeepSeek: a command's chip could show green "done" while DeepSeek was still
  streaming the reply, on back-to-back calls to the same tool. Caused by
  DeepSeek's list virtualization defeating the turn-count identity guard;
  fixed with a stable per-turn id.
- GLM: new "scroll to bottom" buttons were mistaken for the Stop button and
  permanently latched generation state to "busy." Raw command JSON could leak
  into the visible reply when nested inside a paragraph. An image filename
  could corrupt result-chip detection.
- Kimi: added detection of Kimi's own native "Agent" mode, which conflicts
  with snapgentV3's command protocol; Start is disabled with a warning until
  it's turned off. Fixed the hidden file-upload input not existing until the
  "+" menu is opened, raw command text leaking when nested/oversized, and
  normal model prose containing "try again" being misread as a site error.
- Qwen: same "try again" false-busy fix as Kimi. A/B "carousel" comparison
  turns (where the composer disappears mid-carousel) now auto-resolve to
  Response 1 once both candidates finish, instead of stalling or misreading a
  candidate as a truncated command.
- Arena: send is now confirmed until the composer actually clears instead of
  trusting a single click, preventing stranded messages/attachments; the chip
  now anchors below the reply text instead of floating above it.
- A command turn abandoned mid-stream (reload, or superseded by a
  regenerate) no longer shows a false green checkmark; it now shows a
  neutral "not run" state instead.
- A tool's own in-body error (e.g. "Output of '...': Error executing code...")
  now settles the chip red instead of green, even when the tool didn't use
  snapgentV3's own ERROR wrapper.
- Regenerating a stopped command no longer briefly re-shows the old call's
  chip before the new one streams in.

### Changed
- The version number next to the snapgentV3 name in the panel is now small,
  plain text instead of a bordered green badge.
- System prompt updated to cover multiple MCP servers: the model must call
  `list_mcp_servers` before assuming something outside Roblox is unsupported,
  and the tool list is no longer inlined in the prompt (fetched on demand via
  `list_commands`).

## [1.3.9] - 2026-07-04

### Fixed
- Bridge: kill the full process tree on restart instead of just the wrapper
  process, which used to leave orphaned StudioMCP.exe instances behind that
  fought the next launch and caused seemingly random "Studio looks connected
  but nothing responds" failures.
- Bridge: a dead MCP server is now auto-restarted by a background watchdog
  instead of waiting for the next tool call to notice.
- Bridge: a tool call that hits one of Studio's own brief connection blips now
  retries once instead of surfacing a spurious "Studio not connected" error.
- Extension: the status bar no longer shows a falsely healthy "N tools" label
  when the agent is active but Studio, the place, or the bridge itself isn't
  actually usable, it now names the real blocker (open a place / enable the
  MCP server / bridge offline).
- Cross-provider: DeepSeek, Gemini, Kimi, GLM and Qwen composer menus, model
  pickers and tooltips (including GLM's search hover card and Kimi's model
  popover) no longer render clipped or hidden behind snapgentV3's own
  bar/pill/cover.
- Cross-provider: a thinking model quoting command JSON in its own reasoning
  area no longer makes the tool chip flap between done/run/done (Gemini, Kimi,
  GLM and Qwen).
- The "Agent is working" composer cover now blocks clicks into the composer
  underneath it instead of letting them through, and can no longer balloon
  past the composer's visible band or drag itself off position when a site
  recreates its editor node mid-session (seen on Kimi).
- A command chip could briefly flash or restart its spinner when revisiting a
  past turn; it now settles to done correctly instead.
- DeepSeek: the raw system-prompt turn no longer flashes for a frame before
  being hidden.
- Gemini: "New chat" no longer gets stuck on "Agent active" from a reused
  previous conversation URL.
- Kimi: reasoning is read separately from the actual reply, so a command
  drafted while the model is still "thinking" is no longer detected or
  executed; input can no longer be typed mid-run after the editor node is
  recreated.
- Arena: unsupported-mode gate now also covers Web Search and Generate Image,
  and chip alignment is fixed when a command turn renders as an A/B
  model-comparison carousel.
- Bridge: a long-running tool call no longer starves the connection's ping
  handling and trips the half-open-socket watchdog.

### Changed
- Bridge and installer logs moved to `logs/bridge_debug.log` and
  `logs/start.log`; the console now only shows what a user actually needs to
  read, full detail still lands in the log files.
- `start.bat` now detects and explains a double launch instead of silently
  replacing the previous instance, and warns clearly if port 17613 stays held
  after trying to free it.
- Removed remaining em dashes from user-visible strings.
- Removed remaining em dashes from user-visible strings.

## [1.3.3] - 2026-06-24

### Fixed
- Bridge no longer depends on Roblox's `mcp.bat`, which hard-coded a single
  Studio version path and broke (0 tools / "Bridge or Studio offline") once
  Studio auto-updated and that version folder was removed. A new
  `launch_studio_mcp.py` finds the newest installed `StudioMCP.exe` and launches
  it directly.
- `bridge.py` now runs a `.py` MCP command with the same Python interpreter as
  the bridge, so it works on installs where only the `py` launcher exists.

## [1.0.0] - 2026-06-09

### Added
- Initial public release of snapgentV3 Free
- Browser extension for Chrome and Edge (DeepSeek chat integration)
- Local Python bridge (`bridge.py` + `start.bat`) for Roblox Studio communication
- Built-in MCP server support (no plugin required - activate directly in Roblox Studio)
- Read and edit Luau scripts directly from DeepSeek chat
- Run Luau code in real time inside Roblox Studio
- Inspect game tree and instances
- Generate meshes, materials, and models
- Browse and insert assets from the Creator Store
- Control play-testing from chat
- Panel status indicator (green / yellow / grey)
- Auto kill port 17613 on start to avoid conflicts
- Ko-fi support link with Robux tip passes in the extension panel
- Setup tutorial video on YouTube
