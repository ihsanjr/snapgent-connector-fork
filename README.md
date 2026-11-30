<div align="center">

<a href="https://github.com/ihsanjr/snapgent-connector-fork">
<img src="https://readme-typing-svg.demolab.com?font=JetBrains+Mono&weight=800&size=52&duration=3000&pause=1000&color=FACC15&center=true&vCenter=true&width=700&height=90&lines=snapgentV3;+Connector+agent+MCP" alt="snapgentV3: Connector agent MCP" />
</a>

<p><b>Turn the AI chat you already use into a local agent for your editor, your apps and your phone.</b></p>

[![License](https://img.shields.io/badge/LICENSE-GPL--3.0-FACC15?style=flat-square&labelColor=111111&logo=opensourceinitiative&logoColor=FACC15)](LICENSE)
[![Manifest](https://img.shields.io/badge/MANIFEST-V3-FACC15?style=flat-square&labelColor=111111&logo=googlechrome&logoColor=FACC15)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3/)
[![Version](https://img.shields.io/badge/VERSION-3.12.0-FACC15?style=flat-square&labelColor=111111&logo=semanticrelease&logoColor=FACC15)](CHANGELOG.md)
[![Upstream](https://img.shields.io/badge/UPSTREAM-V3.9.15%20merged-FACC15?style=flat-square&labelColor=111111&logo=git&logoColor=FACC15)](docs/UPSTREAM-SYNC.md)
[![MCP](https://img.shields.io/badge/PROTOCOL-MCP-FACC15?style=flat-square&labelColor=111111&logo=modelcontextprotocol&logoColor=FACC15)](https://modelcontextprotocol.io/)

</div>

```console
  ███████╗███╗   ██╗ █████╗ ██████╗  ██████╗ ███████╗███╗   ██╗████████╗
  ██╔════╝████╗  ██║██╔══██╗██╔══██╗██╔════╝ ██╔════╝████╗  ██║╚══██╔══╝
  ███████╗██╔██╗ ██║███████║██████╔╝██║  ███╗█████╗  ██╔██╗ ██║   ██║
  ╚════██║██║╚██╗██║██╔══██║██╔═══╝ ██║   ██║██╔══╝  ██║╚██╗██║   ██║
  ███████║██║ ╚████║██║  ██║██║     ╚██████╔╝███████╗██║ ╚████║   ██║
  ╚══════╝╚═╝  ╚═══╝╚═╝  ╚═╝╚═╝      ╚═════╝ ╚══════╝╚═╝  ╚═══╝   ╚═╝

  > browser extension + local bridge + MCP
  > no API key · no copy-paste · runs on your machine
```

snapgentV3 is a browser extension plus a local bridge. It lets a normal AI chat (ChatGPT, Claude, Gemini, DeepSeek, Qwen and nine others) run tools on your computer through [MCP](https://modelcontextprotocol.io/): edit code in VS Code or Antigravity IDE, write Word documents, drive Roblox Studio, FigCraft or EffectCraft, and now **control an Android phone**. You describe the task in the chat; the AI writes commands; the extension runs them through the bridge and puts the results back into the chat.

It is free and open source. It needs no API key, no subscription and no extra sign-in beyond the AI site you already use.

> **Fork of [`herdodp/snapgent-connector`](https://github.com/herdodp/snapgent-connector).** This fork tracks upstream (V3.9.15 is fully merged) and adds a hardened local trust boundary, Antigravity IDE, Google AI Mode, multi-tab subagents, an OpenAI-compatible gateway, a VS Code companion, approval modes, **Context Relay** (automatic handoff to another AI) and **Android control**. See [What this fork adds](#what-this-fork-adds).

- **Installation video (upstream):** [youtu.be/eo3sdtPSBso](https://youtu.be/eo3sdtPSBso)
- **Demo (upstream):** [youtu.be/HY0YWsHLp34](https://youtu.be/HY0YWsHLp34)

---

## Contents

1. [What this fork adds](#what-this-fork-adds)
2. [How it works](#how-it-works)
3. [Quick start](#quick-start)
4. [Supported AI sites](#supported-ai-sites)
5. [MCP targets](#mcp-targets)
6. [Context Relay: automatic handoff to another AI](#context-relay-automatic-handoff-to-another-ai)
7. [Android phone control](#android-phone-control)
   - [Over the internet: Snapgent Remote](#over-the-internet-snapgent-remote)
8. [Subagents, gateway and companion](#subagents-gateway-and-companion)
9. [Security model](#security-model)
10. [Ports and live view](#ports-and-live-view)
11. [Updating](#updating)
12. [Development and tests](#development-and-tests)
13. [Troubleshooting](#troubleshooting)
14. [Documents](#documents)

---

## What this fork adds

| Area | Upstream V3.9.15 | This fork (3.12.0) |
|---|---|---|
| Bridge auth | Origin check only | Loopback `Host` check, pinned extension ID, split caller/approver tokens, Native Messaging auto-pairing |
| Risky tools | Run when the AI asks | Out-of-DOM approval queue, sensitive-path guard, secret redaction, approval modes (Ask / Auto-edit / Turbo), emergency stop |
| AI keeps failing | Session stops | **Context Relay** moves the task and a compact transcript to the next AI |
| Targets | VS Code, Word, Roblox, FigCraft, EffectCraft | + **Antigravity IDE**, + **Android phone** over USB/LAN (`android_mcp.py`) or the internet (**Snapgent Remote** app) |
| AI sites | 13 | 14: + **Google AI Mode** with a two-phase thread bootstrap |
| Delegation | — | `spawn_subagent` / `spawn_subagents` across tabs and providers, worker pool, cooldowns |
| API access | — | OpenAI-compatible gateway on `:17614` with fallback chains, `snapgent_mcp.py` stdio plugin |
| Editor | — | `snapgent-vscode` companion: approvals, terminal, diff preview/revert, diagnostics sync |
| Chat UX | — | Message queue while the agent works, keep-awake, gateway metrics, subagent tray |

Everything upstream shipped in V3.9.12 to V3.9.15 is included: Qwen Coder, Firefox MV3, VSCodium/Insiders detection, the bridge live view, the replay guard, ChatGPT translated-UI and 2026-11 layout fixes, the Gemini reminder and native-call guard, Meta AI and Arena fixes, remote commands and the Resume button.

---

## How it works

```
┌────────────┐  commands  ┌──────────────────┐  WebSocket  ┌──────────────┐  MCP (stdio)  ┌──────────────────────┐
│  AI chat   │ ─────────▶ │ snapgentV3       │ ──────────▶ │ bridge.py    │ ────────────▶ │ VS Code / Antigravity│
│ (browser)  │ ◀───────── │ extension        │ ◀────────── │ 127.0.0.1    │ ◀──────────── │ Word / Roblox / ...  │
└────────────┘  results   └──────────────────┘   :17613    └──────────────┘               │ Android (adb)        │
       ▲                          │  Context Relay                │ :17614 AI gateway     └──────────────────────┘
       └──── next AI tab ◀────────┘                               │ :17615 live view
```

1. You describe a task in a supported AI chat and click **Start** in the snapgentV3 bar.
2. The AI answers with a command such as `{"command":"read_file","params":{"path":"src/app.js"}}`.
3. The extension parses it and sends it to the local bridge.
4. The bridge checks the caller, asks for approval when the tool is risky, and runs it on the selected MCP server.
5. The result goes back into the chat and the AI continues.
6. If the AI hits a limit or stops working, Context Relay hands the task to the next AI.

---

## Quick start

**Requirements**

- Chrome, Edge, Brave or another Chromium browser, or Firefox 128+.
- Python 3.9+ with `websockets` (required), `aiohttp` (live view, relay) and `cryptography` (Snapgent Remote):
  `python -m pip install --user websockets aiohttp cryptography`
- VS Code, VSCodium, Code - OSS or Antigravity IDE for the code targets.
- Optional: `uv` for the Word target, Android platform-tools (`adb`) for the phone target.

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

The launcher writes the machine-specific `config.json` (not tracked by git), registers every MCP target it detects (VS Code, Antigravity, Word, Roblox, FigCraft, EffectCraft, Android), installs the Native Messaging host so the extension pairs without copy-paste, and starts the bridge. Keep its window open.

**3. Start a session**

1. Open a new chat on a supported AI site.
2. In the snapgentV3 bar, choose an **MCP target** (fresh installs start on **None**, so nothing runs until you pick one).
3. For VS Code or Antigravity, open the project folder in the editor first.
4. Click **Start**, then describe what you want.

> **Ringkas (Bahasa Indonesia):** pasang extension dari folder `snapgent-extension`, jalankan `start.bat`, buka chat baru di ChatGPT/Claude/Gemini, pilih target MCP di bar snapgentV3, klik **Start**, lalu tulis tugasnya. Kalau AI kena limit, Context Relay memindahkan tugas ke AI berikutnya secara otomatis. Untuk HP Android, aktifkan USB debugging lalu pilih target **android**. HP yang jauh (beda jaringan) bisa dikendalikan lewat internet dengan aplikasi **Snapgent Remote** + relay milikmu sendiri, mirip RustDesk. Detail: [docs/ANDROID.md](docs/ANDROID.md), [docs/REMOTE.md](docs/REMOTE.md) dan [docs/CONTEXT-RELAY.md](docs/CONTEXT-RELAY.md).

---

## Supported AI sites

| Provider | URL | Notes |
|---|---|---|
| ChatGPT | `chatgpt.com` | Works with translated interfaces; remote commands optional |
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

The same scripts also run inside **Snapgent App** (`snapgent-app/`), an Electron shell with the AI site, the toolbar and the bridge built in.

---

## MCP targets

| Target | Server | Set up by | Notes |
|---|---|---|---|
| VS Code / VSCodium / Insiders | `vscode_mcp.py` | always | Uses the folder open in the editor |
| Antigravity IDE | `antigravity_mcp.py` | when Antigravity is installed | Same tool set as VS Code (`ide_mcp.py`) |
| Android phone | `android_mcp.py` | when `adb` is found | USB/LAN via adb, or the internet via the Snapgent Remote app ([docs/REMOTE.md](docs/REMOTE.md)) |
| Word (`.docx`) | `office-word-mcp-server` via `uvx` | when `uv` is installed | Does not need Microsoft Word |
| Roblox Studio | Studio's own MCP | when Studio MCP is found | `ZS_STUDIO_MCP_PATH` overrides the path |
| FigCraft / EffectCraft | their CLIs | when installed | Start the app with `Open-FigCraft-for-Snapgent.*` / `Open-EffectCraft-for-Snapgent.*` first |
| Snapgent gateway | `snapgent_mcp.py` | manual | Exposes the gateway and subagents to other MCP clients |

Only servers ticked in **⋯ → MCP servers** appear in the target list and cost tokens.

---

## Context Relay: automatic handoff to another AI

Free AI accounts run out. Long chats fill their context. Sites go silent. Before this fork, the session simply stopped. **Context Relay** keeps the work going:

1. The agent loop ends on a **rate limit**, a **usage cap** notice, a **full context**, a **timeout**, a **dead placeholder turn**, **empty replies** or a **captcha**.
2. A banner says why and counts down 6 seconds: **Move now** or **Stay here**.
3. The extension packs the original request, the newest turns and the tool results into a budgeted handoff prompt.
4. The failing provider is put on cooldown, and the next AI in your order opens in a tab beside the current one.
5. The new tab starts a session with the same MCP target and continues from where the last AI stopped.

Configure it in the extension popup: **Auto-handoff** switch, **Handoff order** (default `claude, chatgpt, gemini, deepseek, qwen, kimi, glm, grok, mistral, meta, arena, aimode`) and **Max handoffs in a row** (default 3). **⇄ Move task to next AI** forces a handoff at any time. Details: [docs/CONTEXT-RELAY.md](docs/CONTEXT-RELAY.md).

---

## Android phone control

`android_mcp.py` lets the AI see and operate your own phone over adb, by USB or Wi-Fi. Nothing leaves your computer.

**Set up once**

1. Install [Android platform-tools](https://developer.android.com/tools/releases/platform-tools) so `adb` works.
2. On the phone: **Settings → About phone → tap Build number 7 times**, then **Developer options → USB debugging** on.
3. Plug the phone in and accept **Allow USB debugging**. Check with `python android_mcp.py --check`.
4. Run the launcher again. It prints `Android MCP configured`. Choose **android** as the MCP target.

**What the AI can do**

| See (no approval) | Act (approval in Ask mode) | Connect |
|---|---|---|
| `screen_capture`, `get_ui_tree`, `find_element`, `get_device_info`, `get_current_app`, `list_packages`, `read_logcat`, `get_notifications`, `list_devices` | `tap`, `tap_element`, `long_press`, `swipe`, `scroll`, `type_text`, `press_key`, `launch_app`, `stop_app`, `open_url`, `install_apk`, `uninstall_app`, `push_file`, `pull_file`, `shell` | `pair_device` (Android 11+ Wireless debugging), `connect_wifi`, `enable_tcpip` |

`shell` with `as_root: true` runs through `su` and only works on a phone you have rooted yourself. Files move only through `~/snapgent-android` (change it with `ZS_ANDROID_DIR`). Full guide, wireless setup and limits: [docs/ANDROID.md](docs/ANDROID.md).

### Over the internet: Snapgent Remote

When the phone is not on your desk, install the **Snapgent Remote** app (`snapgent-android/`, Android 11+). It works like RustDesk:

1. Run a relay you control: `python snapgent_relay.py --port 21118 --key <relay-key>` on a VPS, or on your PC behind `cloudflared` / Tailscale.
2. On the phone: enter the relay URL, turn on **Snapgent Remote control** in Accessibility, tap **Start**. It shows a 9-digit **ID** and a **password**.
3. On the computer, pair once: `python snapgent_remote.py pair --relay wss://.../ws --id 123456789`.
4. Ask the AI to `remote_connect` to that ID, or open a live view yourself: `python snapgent_remote.py view 123456789`.

Sessions use P-256 ECDH + AES-256-GCM end to end; the relay only forwards ciphertext. The app needs no root and no adb: it reads the screen and taps through an accessibility service, and keeps a notification up the whole time. `type_text` handles any language and emoji. Setup, hosting options and the security model: [docs/REMOTE.md](docs/REMOTE.md).

---

## Subagents, gateway and companion

- **Subagents.** The AI can delegate with `spawn_subagent` (one task) or `spawn_subagents` (up to 6 in parallel) to any provider in a new tab, and gets a summary back. Aliases such as `gpt`, `anthropic`, `google`, `zai` are accepted. Failing providers cool down and the task fails over.
- **AI gateway.** `http://127.0.0.1:17614/v1` speaks the OpenAI chat API. It routes to configured API providers and can fall back to a browser provider. Callers need the bearer token in `~/.snapgent/auth-token` (the popup's **Copy Gateway API Key** button copies it).
- **`snapgent_mcp.py`.** A stdio MCP server that exposes the gateway and subagents to other MCP clients.
- **VS Code companion (`snapgent-vscode/`).** Shows approvals inside the editor, runs commands in the integrated terminal, previews and reverts git diffs, syncs the active editor and diagnostics, and can stop all subagents.

---

## Security model

The bridge can read and write files and run commands, so it trusts very little:

- **Loopback only.** WebSocket, gateway and live view accept only loopback `Host` headers (DNS-rebinding guard).
- **Pinned extension.** The extension has a fixed ID (`hachhoppoapibmblfedbhgnmjoehcjih`). Other extensions and web pages are rejected at the handshake with HTTP 403.
- **Tokens.** A caller token (`~/.snapgent/auth-token`) and a separate approver token (`~/.snapgent/approver-token`) travel in `Sec-WebSocket-Protocol`, never in a URL. Native Messaging delivers them to the extension. Rotate both with `python bridge.py --rotate-tokens`.
- **Approvals outside the chat page.** Destructive tools, every phone-changing Android tool, writes to execution-capable paths (`.git/hooks`, `.vscode`, `package.json`, workflows, `~/.snapgent`) and reads of secrets (`.env*`, SSH keys, tokens) wait in a server-side queue. Only the popup, the VS Code companion or Snapgent App can approve. Approval modes: **Ask** (default), **Auto-accept edits**, **Turbo**. Mode resets to Ask on restart and on emergency stop.
- **Redaction.** Common secrets are masked before results leave the bridge.
- **Remote commands** (adopting commands written on another device) are **off** by default. Turn them on only while you move between devices.

Report security problems privately to the maintainer instead of opening a public issue.

---

## Ports and live view

| Port | Service | Override |
|---|---|---|
| `17613` | Extension WebSocket (bridge) | `ZS_BRIDGE_PORT` |
| `17614` | OpenAI-compatible AI gateway | `ZS_GATEWAY_PORT` |
| `17615` | Read-only live view: `/`, `/events` (SSE), `/status` | `ZS_BRIDGE_STREAM_PORT` |

Open `http://127.0.0.1:17615/` to watch tool calls as they run. The live view needs `aiohttp`; without it the bridge logs `progress channel disabled` and everything else keeps working. Upstream serves the live view on `17614`; this fork moved it because the gateway uses that port.

---

## Updating

The extension and the bridge update separately.

1. `git pull` (or download the new release).
2. Close the bridge window and start the launcher again.
3. Reload the extension in `chrome://extensions` and refresh open chat tabs.
4. Open the popup: the header shows `ext vX · bridge vY`. Both should read `3.12.0`.

To pull new upstream releases into this fork, see [docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md).

---

## Development and tests

```bash
# Python: bridge, gateway, security, IDE, Android and Snapgent Remote (no phone needed)
python -m pip install pytest websockets aiohttp cryptography
python -m pytest -q

# Extension, desktop app and VS Code companion
for f in snapgent-extension/test-*.js; do node "$f"; done
node snapgent-app/test-app.js
node snapgent-vscode/test-extension.js

# Snapgent Remote app: protocol unit tests + debug APK
cd snapgent-android && gradlew.bat testDebugUnitTest assembleDebug
```

CI (`.github/workflows/ci.yml`) runs the same suites on every push.

```
snapgent-connector/
├── snapgent-extension/      # unpacked MV3 extension (Chrome, Edge, Firefox)
│   ├── core/                # config, parser, guard, handoff, agent loop + UI
│   ├── providers/           # one file per AI site
│   ├── background.js        # bridge socket, subagents, handoff orchestration
│   └── test-*.js            # node test suites
├── snapgent-app/            # Electron shell (loads snapgent-extension at runtime)
├── snapgent-vscode/         # VS Code companion extension
├── bridge.py                # WebSocket bridge, approvals, live view
├── ai_gateway.py            # OpenAI-compatible gateway
├── snapgent_security.py     # tokens, origin/host checks, tool classification
├── ide_mcp.py               # shared VS Code / Antigravity MCP server
├── vscode_mcp.py, antigravity_mcp.py
├── android_mcp.py           # Android phone MCP server (adb + Snapgent Remote)
├── remote_protocol.py       # Snapgent Remote E2E protocol (reference)
├── snapgent_relay.py        # Snapgent Remote relay server
├── snapgent_remote.py       # pair / view / info CLI, controller client
├── snapgent-android/        # Snapgent Remote Android app (Kotlin)
├── snapgent_mcp.py          # gateway + subagents as an MCP server
├── native_host.py           # Native Messaging pairing
├── setup-config.ps1/.py     # detect targets and write config.json
├── start.bat, MacOS_Start.command, Linux_Start.sh
└── docs/                    # handoff, roadmap, guides, project page
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No snapgentV3 bar | Extension disabled or site not allowed | Enable it, allow site access, reload the tab |
| Bar says **Run start.bat** | Bridge not running | Start the launcher and keep it open |
| Popup shows a pairing / 401 error | Extension reloaded with a different ID, or tokens rotated | Run the launcher once (it re-registers Native Messaging), reload the extension |
| **Start** is disabled, "No MCP target selected" | Fresh install starts on None | Pick a target in the bar |
| VS Code target unavailable | No folder open in the editor | Open the project folder, wait for **Ready.** |
| AI answers without using tools | The model drifted | Say "use the snapgentV3 commands", or start a new chat |
| Handoff says "No other AI is available" | Every provider in the order was tried or is cooling down | Wait a minute, or add more providers to the handoff order |
| Handoff tab says "Log in to …" | You are not signed in on that site | Sign in, then reload that tab: the task is still waiting |
| Android target missing | `adb` not found when the launcher ran | Install platform-tools, run the launcher again |
| `No authorised Android device` | USB debugging prompt not accepted | Unlock the phone, accept the prompt, run `python android_mcp.py --check` |
| Live view does not load | `aiohttp` missing, or wrong port | `pip install aiohttp`, open `:17615` |
| `remote_connect`: "device offline" | The app is not started, or uses another relay | Tap **Start** in the app; check the relay URL on both sides |
| `remote_connect`: "not paired" | No pairing key on this computer | `python snapgent_remote.py pair --id ... --relay ...` |
| Remote tools say the accessibility service is off | Control switch is off on the phone | Settings → Accessibility → **Snapgent Remote control** on |

---

## Documents

| File | What it is |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | Every release, upstream and fork |
| [docs/HANDOFF.md](docs/HANDOFF.md) | State of the project for the next maintainer or agent |
| [docs/ROADMAP.md](docs/ROADMAP.md) | What is done, what is next, what is out of scope |
| [docs/CONTEXT-RELAY.md](docs/CONTEXT-RELAY.md) | How the automatic AI handoff works |
| [docs/ANDROID.md](docs/ANDROID.md) | Phone setup, tools, wireless debugging, root |
| [docs/REMOTE.md](docs/REMOTE.md) | Snapgent Remote: phone control over the internet (app, relay, pairing, security) |
| [docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md) | How to merge new upstream releases |
| [release-notes/](release-notes) | Per-release notes |

---

<div align="center">

Original project by [herdodp](https://github.com/herdodp/snapgent-connector) · Fork maintained at [ihsanjr/snapgent-connector-fork](https://github.com/ihsanjr/snapgent-connector-fork) · [GPL-3.0](LICENSE)

</div>
