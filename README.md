<div align="center">

<a href="https://github.com/ihsanjr/snapgent-connector-fork"><img src="docs/assets/banner.svg" alt="Sub-In Connect: when one AI taps out, the next one subs in" width="100%"></a>

**Turn the AI chat you already use into an agent for your editor, your apps and your phone.**
**When that AI hits its limit, the next one takes over the task.**

[![License](https://img.shields.io/badge/license-GPL--3.0-34D399?style=flat-square&labelColor=0B1020)](LICENSE)
[![Version](https://img.shields.io/badge/version-3.12.0-34D399?style=flat-square&labelColor=0B1020)](CHANGELOG.md)
[![Manifest V3](https://img.shields.io/badge/Chrome%20%C2%B7%20Edge%20%C2%B7%20Firefox-MV3-34D399?style=flat-square&labelColor=0B1020)](snapgent-extension)
[![MCP](https://img.shields.io/badge/protocol-MCP-34D399?style=flat-square&labelColor=0B1020)](https://modelcontextprotocol.io/)
[![Android](https://img.shields.io/badge/Android-11%2B-FB7185?style=flat-square&labelColor=0B1020)](docs/REMOTE.md)
[![Fork of snapgent-connector](https://img.shields.io/badge/fork%20of-herdodp%2Fsnapgent--connector-8A97B0?style=flat-square&labelColor=0B1020)](https://github.com/herdodp/snapgent-connector)

[Watch the intro](#watch-the-intro) · [Quick start](#quick-start) · [Features](#features) · [Screenshots](#screenshots) · [Docs](#documents)

</div>

---

> **Sub-In Connect is a fork of [herdodp/snapgent-connector](https://github.com/herdodp/snapgent-connector)** (snapgentV3), the browser extension and local bridge that let a web AI chat run MCP tools. The original work is herdodp's. This fork keeps tracking upstream (V3.9.15 is merged) and adds the features below. See [NOTICE](NOTICE).

## What it is

Sub-In Connect is a browser extension plus a small bridge that runs on your computer. You chat with ChatGPT, Claude, Gemini, DeepSeek, Qwen or nine other AI sites as usual. When the AI writes a command, the extension runs it on your machine through [MCP](https://modelcontextprotocol.io/) and puts the result back into the chat.

- **No API key, no subscription.** It uses the AI site you are already signed in to.
- **Real tools.** Work on [any file of your computer](docs/FILES.md) with no editor open, edit code in VS Code or Antigravity IDE, write Word documents, drive Roblox Studio, FigCraft or EffectCraft, and **control an Android phone**, by USB or over the internet.
- **Sub-in, not sit out.** When the AI hits a usage cap, a rate limit or a full context, **Context Relay** moves the task to the next AI in a new tab, with the transcript and the same target.
- **You stay in charge.** Risky actions wait for your approval outside the chat page. The bridge only listens on your own machine.

## Watch the intro

<div align="center">

<a href="docs/assets/intro.mp4"><img src="docs/assets/intro.gif" alt="Sub-In Connect intro: chat, tools, Context Relay and phone control" width="88%"></a>

<sub>44-second motion-graphic intro, built from real captures. Click for the full-quality MP4 (source: <a href="docs/video">docs/video</a>).</sub>

</div>

## Screenshots

Captured from a real session: logged-out ChatGPT, a small demo project, the bridge on `127.0.0.1`.

<table>
<tr>
<td width="62%"><img src="docs/assets/screens/chat-session.png" alt="ChatGPT reads two files through the bridge and answers"><br><sub><b>A real run.</b> ChatGPT called <code>vscode/read_files</code> through the bridge, got the files back and answered from them.</sub></td>
<td width="38%" rowspan="2"><img src="docs/assets/screens/popup.png" alt="Extension popup: connected servers, Context Relay, approval mode"><br><sub><b>Popup.</b> Connected MCP servers, Context Relay order, approval mode, emergency stop.</sub></td>
</tr>
<tr>
<td><img src="docs/assets/screens/agent-working.png" alt="Agent working: Stop button and message queue"><br><sub><b>While it works.</b> Stop at any time, or queue your next message.</sub></td>
</tr>
<tr>
<td><img src="docs/assets/screens/ready-bar.png" alt="Bar ready with the VS Code target"><br><sub><b>The bar.</b> Pick an MCP target and an AI, then press <b>Start</b>.</sub></td>
<td><img src="docs/assets/screens/first-run.png" alt="First-run setup card"><br><sub><b>First run.</b> Three steps, nothing to copy by hand.</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/assets/screens/live-view.png" alt="Bridge live view listing tool calls"><br><sub><b>Live view</b> at <code>http://127.0.0.1:17615/</code>: every tool call with timing and size.</sub></td>
</tr>
</table>

---

## How it works

```
┌────────────┐  commands  ┌──────────────────┐  WebSocket  ┌──────────────┐  MCP (stdio)  ┌──────────────────────┐
│  AI chat   │ ─────────▶ │ Sub-In Connect   │ ──────────▶ │ bridge.py    │ ────────────▶ │ My files / VS Code   │
│ (browser)  │ ◀───────── │ extension        │ ◀────────── │ 127.0.0.1    │ ◀──────────── │ Antigravity / Word ..│
└────────────┘  results   └──────────────────┘   :17613    └──────────────┘               │ Android (adb/remote) │
       ▲                          │  Context Relay                │ :17614 AI gateway     └──────────────────────┘
       └──── next AI tab ◀────────┘                               │ :17615 live view
```

1. You describe a task in a supported AI chat and press **Start** in the Sub-In Connect bar.
2. The AI answers with a command such as `{"command":"read_file","params":{"path":"src/app.js"}}`.
3. The extension parses it and sends it to the bridge on your computer.
4. The bridge checks the caller, asks you first if the tool is risky, and runs it on the selected MCP server.
5. The result goes back into the chat and the AI continues.
6. If the AI hits a limit or stops answering, Context Relay hands the task to the next AI.

---

## Quick start

**You need**

- Chrome, Edge, Brave or another Chromium browser, or Firefox 128+.
- Python 3.9+ with `websockets` (required), `aiohttp` (live view, relay) and `cryptography` (Sub-In Remote):
  `python -m pip install --user websockets aiohttp cryptography`
- Optional: VS Code, VSCodium, Code - OSS or Antigravity IDE for the code targets. **My files** needs none of them.
- Optional: `uv` for the Word target; Android platform-tools (`adb`) for the phone target.

**1. Load the extension**

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and pick the `snapgent-extension` folder.
3. Firefox: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and pick `snapgent-extension/manifest.json`.

**2. Start the bridge**

| OS | Run |
|---|---|
| Windows | double-click `start.bat` |
| macOS | double-click `MacOS_Start.command` |
| Linux | `bash Linux_Start.sh` |

The launcher writes the machine-specific `config.json` (not tracked by git), registers every MCP target it finds (My files, VS Code, Antigravity, Word, Roblox, FigCraft, EffectCraft, Android), pairs the extension through Native Messaging so nothing is copied by hand, and starts the bridge. Keep its window open.

**3. Start a session**

1. Open a new chat on a supported AI site.
2. In the Sub-In Connect bar, choose an **MCP target**. Fresh installs start on **None**, so nothing runs until you pick one.
   **My files** works on any file of this computer, with no editor and no open folder.
3. For VS Code or Antigravity, open the project folder in the editor first.
4. Press **Start**, then describe what you want.

> **Ringkas (Bahasa Indonesia):** pasang extension dari folder `snapgent-extension`, jalankan `start.bat`, buka chat baru di ChatGPT, Claude atau Gemini, pilih target MCP di bar Sub-In Connect, tekan **Start**, lalu tulis tugasnya. Target **My files** membaca dan mengubah file di seluruh komputer tanpa membuka VS Code; hapus dan timpa menunggu izinmu, dan semua perubahan bisa dibatalkan (detail: [docs/FILES.md](docs/FILES.md)). Kalau AI kena limit, Context Relay memindahkan tugas ke AI berikutnya secara otomatis. HP Android bisa dikendalikan lewat USB (target **android**) atau lewat internet dengan aplikasi **Sub-In Remote** dan relay milikmu sendiri, mirip RustDesk. Detail: [docs/ANDROID.md](docs/ANDROID.md), [docs/REMOTE.md](docs/REMOTE.md), [docs/CONTEXT-RELAY.md](docs/CONTEXT-RELAY.md).

---

## Features

### Context Relay: the next AI subs in

Free accounts run out, long chats fill their context, sites go quiet. Upstream stops the session there. Sub-In Connect keeps going:

1. The agent loop ends on a **rate limit**, a **usage cap** notice, a **full context**, a **timeout**, a **dead placeholder turn**, **empty replies** or a **captcha**.
2. A banner says why and counts down 6 seconds: **Move now** or **Stay here**.
3. The extension packs the original request, the newest turns and the tool results into a budgeted handoff prompt.
4. The failing provider cools down, and the next AI in your order opens in a tab beside the current one.
5. The new tab starts a session with the same MCP target and picks up where the last AI stopped.

Set it up on the popup's **Workers** tab: **Auto-handoff**, **Handoff order** (default `claude, chatgpt, gemini, deepseek, qwen, kimi, glm, grok, mistral, meta, arena, aimode`) and **Max handoffs in a row** (default 3). **Move task to next AI** on the **Home** tab hands off at any time. Details: [docs/CONTEXT-RELAY.md](docs/CONTEXT-RELAY.md).

### Android phone control (USB / Wi-Fi)

`android_mcp.py` lets the AI see and operate your own phone over adb. Nothing leaves your computer.

1. Install [Android platform-tools](https://developer.android.com/tools/releases/platform-tools) so `adb` works.
2. On the phone: **Settings → About phone → tap Build number 7 times**, then turn on **Developer options → USB debugging**.
3. Plug the phone in and accept **Allow USB debugging**. Check with `python android_mcp.py --check`.
4. Run the launcher again. It prints `Android MCP configured`. Choose **android** as the MCP target.

| See (no approval) | Act (approval in Ask mode) | Connect |
|---|---|---|
| `screen_capture`, `get_ui_tree`, `find_element`, `get_device_info`, `get_current_app`, `list_packages`, `read_logcat`, `get_notifications`, `list_devices` | `tap`, `tap_element`, `long_press`, `swipe`, `scroll`, `type_text`, `press_key`, `launch_app`, `stop_app`, `open_url`, `install_apk`, `uninstall_app`, `push_file`, `pull_file`, `shell` | `pair_device` (Android 11+ wireless debugging), `connect_wifi`, `enable_tcpip` |

`shell` with `as_root: true` runs through `su` and only works on a phone you rooted yourself. Files move only through `~/snapgent-android` (change it with `ZS_ANDROID_DIR`). Full guide: [docs/ANDROID.md](docs/ANDROID.md).

### Sub-In Remote: your phone over the internet

When the phone is not on your desk, install the **Sub-In Remote** app (`snapgent-android/`, Android 11+). It works like RustDesk:

1. Run a relay you control: `python snapgent_relay.py --port 21118 --key <relay-key>` on a VPS, or on your PC behind `cloudflared` or Tailscale.
2. On the phone: enter the relay URL, turn on **Sub-In Remote control** in Accessibility, allow it to run in the background, tap **Start**. The app shows a 9-digit **ID** and a **password**.
3. On the computer, pair once: `python snapgent_remote.py pair --relay wss://.../ws --id 123456789`.
4. Ask the AI to `remote_connect` to that ID, or open a live view yourself: `python snapgent_remote.py view 123456789`.

Sessions use P-256 ECDH and AES-256-GCM end to end; the relay only forwards ciphertext. The app needs no root and no adb: it reads the screen and taps through an accessibility service, and shows a notification the whole time. `type_text` handles any language and emoji. Tested on a TECNO CM5 (Android 16). Setup, hosting and the security model: [docs/REMOTE.md](docs/REMOTE.md).

### Subagents, gateway and companion

- **Subagents.** The AI can delegate with `spawn_subagent` (one task) or `spawn_subagents` (up to 6 in parallel) to any provider in a new tab and get a summary back. Aliases such as `gpt`, `anthropic`, `google` and `zai` work. Failing providers cool down and the task fails over.
- **AI gateway.** `http://127.0.0.1:17614/v1` speaks the OpenAI chat API. It routes to API providers you configure and can fall back to a browser provider. Callers need the bearer token in `~/.snapgent/auth-token` (**Copy gateway API key** on the popup's **Bridge** tab copies it). A chat that fails within 50 s is answered with 413, 429 or 502, also with `stream: true`.
- **`snapgent_mcp.py`.** A stdio MCP server that exposes the gateway and subagents to other MCP clients.
- **VS Code companion (`snapgent-vscode/`).** Approvals inside the editor, commands in the integrated terminal, git diff preview and revert, active-editor and diagnostics sync, and an emergency stop for subagents.

### What this fork adds

| Area | Upstream V3.9.15 | Sub-In Connect 3.12.0 |
|---|---|---|
| AI hits a limit | Session stops | **Context Relay** moves the task and a compact transcript to the next AI |
| Phone | — | **Android** over USB/LAN (`android_mcp.py`) and over the internet (**Sub-In Remote** app + your own relay) |
| Bridge auth | Origin check | Loopback `Host` check, pinned extension ID, separate caller and approver tokens, Native Messaging pairing |
| Risky tools | Run when the AI asks | Approval queue outside the chat page, sensitive-path guard, secret redaction, approval modes (Ask / Auto-edit / Turbo), emergency stop |
| Targets | VS Code, Word, Roblox, FigCraft, EffectCraft | + **My files** (the whole computer, no editor, with undo), + **Antigravity IDE**, + **Android** |
| AI sites | 13 | 14: + **Google AI Mode** |
| Delegation | — | `spawn_subagent` / `spawn_subagents` across tabs and providers |
| API access | — | OpenAI-compatible gateway on `:17614`, `snapgent_mcp.py` |
| Editor | — | VS Code companion: approvals, terminal, diff preview and revert, diagnostics |
| Chat UX | — | Message queue while the agent works, keep-awake, gateway metrics, subagent tray |
| Look | Yellow on black | Own name, logo and mint-on-ink theme |

Everything upstream shipped in V3.9.12 to V3.9.15 is included: Qwen Coder, Firefox MV3, VSCodium/Insiders detection, the bridge live view, the replay guard, ChatGPT layout fixes, the Gemini reminder and native-call guard, Meta AI and Arena fixes, remote commands and the Resume button.

---

## Supported AI sites

| Provider | URL | Notes |
|---|---|---|
| ChatGPT | `chatgpt.com` | Works logged out too; translated interfaces supported |
| Claude | `claude.ai` | |
| Google Gemini | `gemini.google.com` | Periodic instruction reminder; native tool-call guard |
| Google AI Mode | `google.com/ai` | Fork only; two-phase thread bootstrap |
| DeepSeek | `chat.deepseek.com` | DSML replies are caught and re-asked as JSON |
| Qwen | `chat.qwen.ai` | |
| Qwen Coder | `coder.qwen.ai` | |
| Kimi | `kimi.ai` | |
| GLM (Z.ai) | `chat.z.ai` | |
| Grok | `grok.com` | |
| Mistral (Le Chat) | `chat.mistral.ai` | Experimental |
| Meta AI | `meta.ai` | |
| Arena | `arena.ai` | Use **Direct** mode |
| Ptero | `ptero.pro` | |

The same scripts run inside the **Sub-In Connect desktop app** (`snapgent-app/`), an Electron shell with the AI site, the toolbar and the bridge built in.

## MCP targets

| Target | Server | Set up by | Notes |
|---|---|---|---|
| My files | `files_mcp.py` | always | Any file on any drive, no editor and no workspace; shell commands ask first. [Rules and undo](docs/FILES.md) |
| VS Code / VSCodium / Insiders | `vscode_mcp.py` | always | Uses the folder open in the editor |
| Antigravity IDE | `antigravity_mcp.py` | when Antigravity is installed | Same tool set as VS Code (`ide_mcp.py`) |
| Android phone | `android_mcp.py` | when `adb` is found | USB/LAN via adb, or the internet via Sub-In Remote |
| Word (`.docx`) | `office-word-mcp-server` via `uvx` | when `uv` is installed | Does not need Microsoft Word |
| Roblox Studio | Studio's own MCP | when Studio MCP is found | `ZS_STUDIO_MCP_PATH` overrides the path |
| FigCraft / EffectCraft | their CLIs | when installed | Start the app with `Open-FigCraft-for-Snapgent.*` / `Open-EffectCraft-for-Snapgent.*` first |
| Gateway | `snapgent_mcp.py` | manual | Gateway and subagents for other MCP clients |

Only servers ticked in **⋯ → MCP servers** appear in the target list and cost tokens.

---

## Security model

The bridge can read and write files and run commands, so it trusts very little:

- **Loopback only.** WebSocket, gateway and live view accept only loopback `Host` headers (DNS-rebinding guard).
- **Pinned extension.** The extension has a fixed ID (`hachhoppoapibmblfedbhgnmjoehcjih`). Other extensions and web pages are rejected at the handshake with HTTP 403.
- **Tokens.** A caller token (`~/.snapgent/auth-token`) and a separate approver token (`~/.snapgent/approver-token`) travel in `Sec-WebSocket-Protocol`, never in a URL. Native Messaging delivers them to the extension. Rotate both with `python bridge.py --rotate-tokens`.
- **Approvals outside the chat page.** Destructive tools, every phone-changing Android tool, writes to execution-capable paths (`.git/hooks`, `.vscode`, `package.json`, workflows, `~/.snapgent`) and reads of secrets (`.env*`, SSH keys, tokens) wait in a queue on the bridge. Only the popup, the VS Code companion or the desktop app can approve. Modes: **Ask** (default), **Auto-accept edits**, **Turbo**. The mode resets to Ask on restart and on emergency stop.
- **My files.** The whole computer is open to read, system folders only to read. Deleting, replacing a whole file, files with secrets, program data and files that run by themselves wait for your approval; the keys and the folder of Sub-In Connect are closed. Every change can be undone for 30 days. Places in `~/.snapgent/protected-paths.txt` stay closed to everyone. See [docs/FILES.md](docs/FILES.md).
- **Redaction.** Common secrets are masked before results leave the bridge.
- **Remote commands** (adopting commands written on another device) are **off** by default.

Report security problems privately to the maintainer instead of opening a public issue.

## Ports and live view

| Port | Service | Override |
|---|---|---|
| `17613` | Extension WebSocket (bridge) | `ZS_BRIDGE_PORT` |
| `17614` | OpenAI-compatible AI gateway | `ZS_GATEWAY_PORT` |
| `17615` | Read-only live view: `/`, `/events` (SSE), `/status` | `ZS_BRIDGE_STREAM_PORT` |
| `21118` | Sub-In Remote relay (when you run one) | `--port` |

Open `http://127.0.0.1:17615/` to watch tool calls as they run. The live view needs `aiohttp`. Upstream serves it on `17614`; this fork moved it because the gateway uses that port.

---

## Updating

1. `git pull` (or download the new release).
2. Close the bridge window and start the launcher again.
3. Reload the extension in `chrome://extensions` and refresh open chat tabs.
4. Open the popup: the footer shows `ext vX · bridge vY`. Both should read `3.12.0`.

To pull new upstream releases into this fork, see [docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md).

## Development and tests

```bash
# Python: bridge, gateway, security, IDE, Android and Sub-In Remote (no phone needed)
python -m pip install pytest websockets aiohttp cryptography
python -m pytest -q

# Extension, desktop app and VS Code companion
for f in snapgent-extension/test-*.js; do node "$f" || exit 1; done
node snapgent-app/test-app.js
node snapgent-vscode/test-extension.js

# Sub-In Remote app: protocol unit tests + debug APK
cd snapgent-android && gradlew.bat testDebugUnitTest assembleDebug
```

While the bridge runs from source (`python bridge.py` via `start.bat`), it reloads automatically:
a change to `*.py` or `config.json` restarts the MCP servers, a change to a bridge module restarts
the whole bridge, and a change under `snapgent-extension/` reloads the extension (idle AI tabs
refresh themselves; busy tabs show the existing reload banner). Packaged `bridge.exe` builds keep
auto-reload off. Disable it for a source run with `set ZS_AUTO_RELOAD=0` or
`python bridge.py --no-auto-reload`.

```
snapgent-connector-fork/
├── snapgent-extension/      # unpacked MV3 extension (Chrome, Edge, Firefox)
│   ├── core/                # config, parser, guard, handoff, agent loop + UI
│   ├── providers/           # one file per AI site
│   └── background.js        # bridge socket, subagents, handoff orchestration
├── snapgent-app/            # Electron desktop app
├── snapgent-vscode/         # VS Code companion
├── snapgent-android/        # Sub-In Remote Android app (Kotlin)
├── bridge.py                # WebSocket bridge, approvals, live view
├── auto_reload.py           # source/config/extension watcher for auto-reload
├── ai_gateway.py            # OpenAI-compatible gateway
├── snapgent_security.py     # tokens, origin/host checks, tool classification
├── ide_mcp.py               # shared VS Code / Antigravity MCP server
├── files_mcp.py             # My files: files of this computer without an editor
├── files_policy.py          # what My files may touch, ask about, or never touch
├── files_history.py         # its undo journal (files_walk.py, text_files.py beside it)
├── android_mcp.py           # Android MCP server (adb + Sub-In Remote)
├── remote_protocol.py       # Sub-In Remote end-to-end protocol (reference)
├── snapgent_relay.py        # Sub-In Remote relay
├── snapgent_remote.py       # pair / view / info CLI
├── native_host.py           # Native Messaging pairing
├── setup-config.ps1/.py     # detect targets and write config.json
└── docs/                    # guides, roadmap, handoff, artwork
```

File and module names still say `snapgent`, on purpose: renaming them would break existing installs, paired phones and open chats. [NOTICE](NOTICE) lists every identifier that keeps the old name.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No Sub-In Connect bar | Extension disabled or site not allowed | Enable it, allow site access, reload the tab |
| Bar says **Run start.bat** | Bridge not running | Start the launcher and keep it open |
| Popup shows a pairing / 401 error | Extension reloaded with another ID, or tokens rotated | Run the launcher once (it re-registers Native Messaging), reload the extension |
| **Start** is disabled, "No MCP target selected" | Fresh installs start on None | Pick a target in the bar |
| **My files** is not in the target menu | The bridge was set up before the target existed | Run the launcher again, reload the extension |
| "Nothing can approve this command" | The extension is not paired as approver | Open the popup and press **Auto pair** |
| VS Code target unavailable | No folder open in the editor | Open the project folder, wait for **Ready.** |
| AI answers without using tools | The model drifted | Say "use the snapgentV3 commands", or start a new chat |
| Handoff says "No other AI is available" | Every provider was tried or is cooling down | Wait a minute, or add providers to the handoff order |
| Handoff tab says "Log in to …" | You are not signed in on that site | Sign in, then reload that tab: the task is still waiting |
| Android target missing | `adb` not found when the launcher ran | Install platform-tools, run the launcher again |
| `No authorised Android device` | USB debugging prompt not accepted | Unlock the phone, accept the prompt, run `python android_mcp.py --check` |
| `remote_connect`: "device offline" | App not started, phone asleep, or another relay | Tap **Start**, allow background running, check the relay URL on both sides |
| Remote tools say the accessibility service is off | Some ROMs switch it off after updates | Settings → Accessibility → **Sub-In Remote control** on |

## Documents

| File | What it is |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | Every release, upstream and fork |
| [docs/HANDOFF.md](docs/HANDOFF.md) | State of the project for the next maintainer or agent |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Done, next, out of scope |
| [docs/FILES.md](docs/FILES.md) | My files: what it may touch, approvals, undo, limits |
| [docs/CONTEXT-RELAY.md](docs/CONTEXT-RELAY.md) | How the automatic AI handoff works |
| [docs/ANDROID.md](docs/ANDROID.md) | Phone setup, tools, wireless debugging, root |
| [docs/REMOTE.md](docs/REMOTE.md) | Sub-In Remote: app, relay, pairing, security |
| [docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md) | How to merge new upstream releases |
| [NOTICE](NOTICE) | Attribution and names kept for compatibility |

---

<div align="center">

<img src="docs/assets/logo.svg" width="44" alt="">

**Sub-In Connect** · a fork of [snapgent-connector](https://github.com/herdodp/snapgent-connector) by [herdodp](https://github.com/herdodp) · maintained at [ihsanjr/snapgent-connector-fork](https://github.com/ihsanjr/snapgent-connector-fork) · [GPL-3.0](LICENSE)

</div>
