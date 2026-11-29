<div align="center">

<a href="https://github.com/ihsanjr/snapgent-connector-fork">
<img src="https://readme-typing-svg.demolab.com?font=JetBrains+Mono&weight=800&size=52&duration=3000&pause=1000&color=FACC15&center=true&vCenter=true&width=700&height=90&lines=snapgentV3;+Connector+agent+MCP" alt="snapgentV3: Connector agent for VS Code" />
</a>

<p><b>Turn any AI chatbot browser to many app via MCP</b></p>

<p><a href="https://discord.gg/rvaZ8KkvAX"><b>💬 Join Discord</b></a> to report problem</p>

[![License](https://img.shields.io/badge/LICENSE-GPL--3.0-FACC15?style=flat-square&labelColor=111111&logo=opensourceinitiative&logoColor=FACC15)](LICENSE)
[![Manifest](https://img.shields.io/badge/MANIFEST-V3-FACC15?style=flat-square&labelColor=111111&logo=googlechrome&logoColor=FACC15)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3/)
[![Release](https://img.shields.io/badge/RELEASE-V3.11.0-FACC15?style=flat-square&labelColor=111111&logo=semanticrelease&logoColor=FACC15)](https://github.com/ihsanjr/snapgent-connector-fork/releases/latest)
[![MCP](https://img.shields.io/badge/PROTOCOL-MCP-FACC15?style=flat-square&labelColor=111111&logo=modelcontextprotocol&logoColor=FACC15)](https://modelcontextprotocol.io/)

</div>

```console

  ███████╗███╗   ██╗ █████╗ ██████╗  ██████╗ ███████╗███╗   ██╗████████╗
  ██╔════╝████╗  ██║██╔══██╗██╔══██╗██╔════╝ ██╔════╝████╗  ██║╚══██╔══╝
  ███████╗██╔██╗ ██║███████║██████╔╝██║  ███╗█████╗  ██╔██╗ ██║   ██║
  ╚════██║██║╚██╗██║██╔══██║██╔═══╝ ██║   ██║██╔══╝  ██║╚██╗██║   ██║
  ███████║██║ ╚████║██║  ██║██║     ╚██████╔╝███████╗██║ ╚████║   ██║
  ╚══════╝╚═╝  ╚═══╝╚═╝  ╚═╝╚═╝      ╚═════╝ ╚══════╝╚═╝  ╚═══╝   ╚═╝

  > browser extension + local bridge for VS Code and MCP
  > no API key · no terminal · no copy-paste
```

snapgentV3 is a browser extension plus a local bridge that connects a normal AI chat to **VS Code**. It automatically uses the currently open workspace. Describe what you want in plain language — the extension forwards commands to the selected server through the local bridge, and returns the results to chat.

**Free and open source — no API key, subscription, or sign-in required.** snapgentV3 automatically uses the currently open VS Code workspace.

> **Fork Attribution:** This repository is a maintained fork of the original [`herdodp/snapgent-connector`](https://github.com/herdodp/snapgent-connector) project, extended with first-class **Antigravity IDE** MCP support and local bridge stability fixes.

---

- **Installation:** [Watch Installation Video](https://youtu.be/eo3sdtPSBso)
- **Demo:** [Watch Demo Video](https://youtu.be/HY0YWsHLp34)

- **MCP support**
<img src="assets/mcpsupport.jpeg" width="300" alt="Logo Project">

- **Test snapgent connector + effect craft motion from artcraft** [Watch Video](https://youtu.be/wH_gpAWpA8E)
<table>
<tr>
<td width="100%" valign="top">

### 💻 VS Code
The default target. Automatically connects to the workspace currently open in VS Code.

</td>
</tr>
</table>

### Antigravity IDE Integration (Fork Notes)

This fork adds **Antigravity IDE** (`antigravity`) alongside VS Code with full workspace probing, skill loading, and bridge stability improvements:

1. **Start the Bridge**: Run `start.bat` (`ws://127.0.0.1:17613`). `setup-config.ps1` / `setup-config.py` detects `antigravity_mcp.py` and registers the `antigravity` server in `config.json`.
2. **Open a Workspace**: Open your project folder in **Antigravity IDE** so the `list_dir` workspace readiness probe succeeds.
3. **Select Target in Extension**: Choose **Antigravity IDE** in the Snapgent chat bar target selector, wait for `Ready.`, and click **Start**.

**Key Fork Changes:**
- **First-Class `antigravity` Target (`snapgent-extension/core/main.js`)**: Added `Antigravity IDE` to target selector, workspace readiness probing (`list_dir`), `.snapgent/skills` loading, and Antislop support.
- **Bridge Startup Stability (`bridge.py` / `bridge.exe`)**: Enabled `reuse_address=True` on port `17613`, increased MCP `initialize` and `tools/list` timeouts to `30s`, and bundled `websockets` into `bridge.exe`.
- **Clean Startup (`start.bat`)**: Disabled automatic `EffectCraft` launch on startup and ensured lingering `bridge.exe` processes terminate cleanly before starting.

---

## `01` &nbsp; How it works

```
┌─────────────┐     plain-text      ┌──────────────────┐    WebSocket    ┌────────────┐    MCP    ┌────────────────┐
│  AI chat    │ ───  commands  ───▶ │ snapgentV3       │ ──────────────▶ │  Bridge    │ ────────▶ │ Selected MCP   │
│  (browser)  │ ◀──  results   ───  │ browser extension│ ◀────────────── │ (local)    │ ◀──────── │ target         │
└─────────────┘                     └──────────────────┘                 └────────────┘           └────────────────┘
```

1. **You** describe a task in a supported AI chat.
2. The **AI** replies with a snapgentV3 command.
3. The **extension** detects the command and forwards it to the local bridge.
4. The **bridge** routes it to the VS Code MCP server.
5. The **result** is sent back into chat, and the AI continues working.

VS Code's MCP server is configured locally by `start.bat`; it detects the open VS Code workspace automatically.

---

## Snapgent App (standalone, Windows)

Prefer not to load an extension or run the bridge yourself? **Snapgent App** is a standalone desktop app (Electron) with a built-in AI browser, a toolbar, and the bridge built in. It needs no Chrome/Edge, no `start.bat`, no Python and no Node.js.

**Download** (`app-v0.1.1`): [Releases > app-v0.1.1](https://github.com/ihsanjr/snapgent-connector-fork/releases/tag/app-v0.1.1)

> The source in `snapgent-app/` is at version 0.2.0 and has no release yet. The installer linked here is still 0.1.1.

| File | Use |
|---|---|
| `Snapgent.Setup.0.1.1.exe` | Installer (recommended) |
| `Snapgent.Setup.0.1.1.exe.blockmap` | Update metadata, not needed for a normal install |

**How to use**

1. Install and open Snapgent. It opens `claude.ai` inside the app and keeps your login in its own profile.
2. Click the workspace button in the toolbar and choose your project folder.
3. Chat as usual. The agent bar appears on the page and runs the commands in the selected folder.

**Known limitations (0.1.1)**

- The exe is **not code-signed**, so Windows SmartScreen may warn. Click **More info**, then **Run anyway**.
- **Google sign-in has not been fully tested.** If it fails, log in with email and password on the Claude page.
- Windows only. The default Electron icon is still used.

**Build from source**

The source is in [`snapgent-app/`](snapgent-app). It loads canonical extension scripts directly from `snapgent-extension/` in development and launches the canonical `bridge.py` / `bridge.exe` spine with an ephemeral per-launch auth token (`npm run predist` stages `snapgent-extension/` automatically for `electron-builder`).

```
cd snapgent-app
npm install
npm start        # run in development
npm run dist     # sync canonical extension assets & build the Windows installer into dist/
```

Prebuilt Windows binaries (`bridge.exe`, `vscode_mcp.exe`) are built automatically via GitHub Actions Releases (`.github/workflows/release.yml`) rather than committed in Git. Place `bridge.exe` and `vscode_mcp.exe` in `snapgent-app/bin/` before running `npm run dist`.

---

## Localhost Security, Zero-Copy-Paste Pairing & Out-of-DOM Approvals

Both the WebSocket bridge (`127.0.0.1:17613`) and the OpenAI-compatible HTTP gateway (`127.0.0.1:17614`) enforce loopback `Host` checks (blocking DNS rebinding), strict pinned-extension `Origin` checks (no wildcard CORS), and split bearer credentials:

1. **Split Caller vs. Approver Tokens:**
   - **Caller / Gateway Token (`~/.snapgent/auth-token`, `SNAPGENT_AUTH_TOKEN`):** Used by external OpenAI `:17614` clients and `snapgent_mcp.py`. Cannot resolve tool approvals.
   - **Approver UI Token (`~/.snapgent/approver-token`, `SNAPGENT_APPROVER_TOKEN`):** Used exclusively by trusted first-party UIs (`snapgent-vscode` / Antigravity Companion, `snapgent-app`, and the pinned Chrome/Edge extension via Native Messaging).
   - WebSocket connections pass tokens over `Sec-WebSocket-Protocol` (`snapgent.v1`), never `?token=` URL query strings. Rotate both credentials anytime with `python bridge.py --rotate-tokens`.
2. **Zero-Copy-Paste Multi-Profile Extension Auto-Pairing:**
   - `snapgent-extension/manifest.json` pins a deterministic RSA `"key"` (`hachhoppoapibmblfedbhgnmjoehcjih`) and requires `"nativeMessaging"`.
   - `start.bat`, `Linux_Start.sh`, and `MacOS_Start.command` automatically run `--install-native-host` (supported directly inside compiled `bridge.exe` with no Python needed), so every Chrome/Edge/Brave profile pairs silently. If upgrading an unpacked extension from `< 3.10.0`, reload it once in `chrome://extensions`.
3. **Server-Authoritative Out-of-DOM Approvals & Sensitive Path Guardrails:**
   - High-impact tools (`run_command`, `delete_file`, `git_commit`, `write_binary_file`, non-read-only irreversible app tools), writes to execution-capable config paths (`.git/hooks/*`, `.vscode/*`, `package.json`, `.github/workflows/*`, `~/.snapgent/*`), and reads of secret files (`.env*`, SSH keys, `~/.snapgent/auth-token`) pause in a server-side `approval_id` queue bound to tool arguments.
   - Approvals are prompted strictly outside the web chat DOM—inside Antigravity/VS Code Companion, Snapgent App, or the privileged extension popup—and dismissed across all other UIs the instant one resolves. Common secrets are redacted before leaving the bridge.

---

## `02` &nbsp; Supported AI providers

| Provider | URL | Status | Notes |
|---|---|---|---|
| **ChatGPT** | `chatgpt.com` | ✅ Supported | Image input and screenshots are disabled |
| **Claude** | `claude.ai` | ✅ Supported | Image input and screenshots are disabled |
| **Google Gemini** | `gemini.google.com` | ✅ Supported | May stop using tools in long sessions |
| **Kimi** | `kimi.ai` | ✅ Supported | May use its native tools in some sessions |
| **Grok** | `grok.com` | ✅ Supported | Requires signing in to xAI |
| **Mistral (Vibe Code)** | `chat.mistral.ai` | 🧪 Experimental | Requires signing in to Mistral; selectors need testing on the live site |
| **GLM (Z.ai)** | `chat.z.ai` | ✅ Supported | |
| **Qwen** | `chat.qwen.ai` | ✅ Supported | |
| **Arena** | `arena.ai` | ✅ Supported | Use **Direct** mode |
| **Meta AI** | `meta.ai` | ✅ Supported | |
| **Ptero** | `ptero.pro` | ✅ Supported | |
| **DeepSeek** | `chat.deepseek.com` | ✅ Supported | Outgoing messages are truncated to the input limit |
| **Google AI Mode** | `google.com/ai` | 🧪 Experimental | Subagent provider `aimode` (aliases `ai-mode`, `carbon`), added in v3.11.0 |

> Provider activation is configured in `manifest.json` (`content_scripts` and `host_permissions`) and `SUBAGENT_PROVIDER_URLS` in `background.js`.

---

## `03` &nbsp; Requirements

- **Microsoft Edge** or **Google Chrome** (Manifest V3).
- **VS Code** for the default target. Keep the workspace you want to use open in VS Code.
- **Windows**, **macOS**, or **Linux** for the bridge.
- **Python 3.9+** on macOS and Linux. Windows includes the bridge executable.
- The bridge running while you use the agent.

---

## `04` &nbsp; Installation

**① Load the extension**

1. Download and extract the [latest SnapgentV3 release](https://github.com/ihsanjr/snapgent-connector-fork/releases/latest).
2. Open `edge://extensions` (Edge) or `chrome://extensions` (Chrome).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `snapgent-extension` folder.
5. The snapgentV3 icon appears in your browser toolbar.

**② Set up the MCP target**

For VS Code, open the project folder you want to work on before clicking **Start** in the chat bar. The bridge can be started before VS Code; the agent waits until a workspace is available and does not fall back to the Snapgent release folder.

**③ Start the bridge**

- **Windows** — double-click `start.bat`. It configures VS Code MCP automatically.
  You can start the bridge before VS Code.
  Machine-specific settings are written to the ignored local `config.json`.
- **macOS** — double-click `MacOS_Start.command`. It detects the bundled
  VS Code MCP server, Roblox Studio's MCP executable, and an installed
  EffectCraft CLI, then writes their machine-specific paths to the ignored
  local `config.json`. This launcher uses `bridge.py`; it does not run the
  Windows-only `bridge.exe`.
- **Linux** — open a terminal in the extracted release folder and run
  `bash Linux_Start.sh`. It detects the bundled VS Code MCP server and
  installed EffectCraft CLI, then writes
  machine-specific paths to the ignored local `config.json`. It uses
  `bridge.py`; the first launch installs `websockets` for your user, or creates
  a local Python environment if your distribution blocks user installs.

Keep the terminal window open while the bridge runs. On macOS, the first
launch may show a Gatekeeper warning; select **Done**, then allow the script
under **System Settings → Privacy & Security**.

**Optional: connect EffectCraft**

On Windows, `start.bat` detects EffectCraft in common install locations and
starts its control channel automatically. On macOS, install the separate
EffectCraft CLI release and put `effectcraft-cli` on your `PATH`; the launcher
detects it and starts the app's control channel when EffectCraft is installed
in `/Applications` or `~/Applications`. On Linux, install the EffectCraft CLI
and put `effectcraft-cli` on your `PATH`; the launcher detects it and starts
EffectCraft when its executable is available on `PATH` or in a common
installation location. On any system, save your work and close EffectCraft
before restarting the launcher if EffectCraft is already open without the
control channel. When the bridge connects, choose
**EffectCraft** in the MCP target selector on the chat bar.

On macOS, Roblox Studio MCP is detected at
`/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`; set
`ZS_STUDIO_MCP_PATH` before launching if it is installed elsewhere.
Linux does not auto-detect Roblox Studio MCP. If you have a compatible Linux
MCP executable, set `ZS_STUDIO_MCP_PATH` to its path before running the
launcher; Roblox Studio itself may not be available on your Linux distribution.

**Optional: use the Word target (`.docx`)**

The **Word** target works differently from VS Code. It does not follow the open VS Code workspace, and it does **not** need Microsoft Word to be installed. It runs the `office-word-mcp-server` package, which creates, reads and edits `.docx` files directly on disk.

*Requirements*

- **`uv`** installed, so that `uvx` is available. Get it from [docs.astral.sh/uv](https://docs.astral.sh/uv/).
- Internet access on the first run, because `uvx` downloads `office-word-mcp-server` when it is first used. This first download can take a while, so wait for it to finish and watch its progress in the bridge console window.
- The bridge started with the normal launcher (`start.bat`, `MacOS_Start.command` or `Linux_Start.sh`) **after** `uv` is installed.

*How it is set up*

`setup-config.ps1` (Windows) and `setup-config.py` (macOS/Linux) look for `uvx` and, when found, register a `word` server in the local `config.json`. When `uv` is missing, the launcher prints `uv not found; Word MCP not configured` and the other targets keep working. If you install `uv` later, close the launcher and start it again.

*How to use*

1. Install `uv`, then start the launcher. Look for `Word MCP detected (uvx)` in its output.
2. Open a supported AI chat site, start a new chat and click **Start**.
3. In the **MCP target** selector on the chat bar, choose **Word**. If it is not listed, open **MCP servers** from the three-dots (...) menu on the snapgent bar and tick `word`, then reload the extension and refresh the chat tab.
4. Describe the document you want, for example: *"Create a report in `D:\Documents\report.docx` with a title, three headings and a table."* If you give only a file name (for example `report.docx`), the file is created inside the main Snapgent folder, the same folder that contains `start.bat`, `bridge.exe` and `config.json`, because this target does not use the VS Code workspace folder. To save it somewhere else, give the full path of the `.docx` file.
5. To work on code again, switch the target back to **VS Code**.

**First run:** the first time you use the Word target, `uvx` downloads `office-word-mcp-server` and its dependencies. Wait until the download finishes before sending more requests, and follow the progress in the bridge console (the terminal window running `start.bat`, `MacOS_Start.command` or `Linux_Start.sh`). If the Word target seems stuck or does not respond right after you select it, check that console first. Later runs are usually faster because `uvx` caches the package.

Tip: close the `.docx` file in Word (or any other viewer) before asking the AI to edit it, so the file is not locked.

**④ Start a session**

1. Open a supported AI chat site and start a new chat.
2. Open a project folder in VS Code before clicking **Start**.
3. Click **Start** and describe what you want to make.

**⑤ Updating to a new release**

The extension and the bridge are two separate parts, and each one has to be updated. Reloading only the extension does not update the bridge, and the **Restart** button in the extension popup only restarts the MCP servers, it does not load new bridge code.

1. Get the new version: run `git pull` in the project folder, or download and extract the [latest release](https://github.com/ihsanjr/snapgent-connector-fork/releases/latest).
2. Stop the old bridge: close the terminal window that is running `start.bat`, `MacOS_Start.command` or `Linux_Start.sh`.
3. Start the bridge again with the same launcher. The launcher replaces an old bridge still holding port 17613. On Linux it first checks that the process on the port is a Snapgent bridge, and stops with an error if it belongs to another program.
4. Reload the extension at `chrome://extensions` (or `edge://extensions`), then refresh open chat tabs (F5).
5. Check the versions: click the snapgentV3 icon. The popup header shows `ext vX · bridge vY`, and both numbers should match the release you installed. The bridge also writes `snapgent bridge vY` to its startup log.

If the popup shows `bridge old`, the bridge is still running old code: repeat steps 2 and 3. On macOS and Linux, also make sure there is no old executable file named `bridge` in the folder, because the launcher runs it instead of `bridge.py`.

> **Windows note:** `start.bat` runs the bundled `bridge.exe`, which the release workflow builds from `bridge.spec`. If the popup still shows `bridge old`, close `start.bat` and start it again so the new `bridge.exe` is used. To run the bridge from source instead, install Python 3.9+ and `py -3 -m pip install websockets`, then run `py -3 bridge.py` in the project folder.

---

## `05` &nbsp; Usage

Once a session is running, just talk to the AI normally:

> "Inspect the files in my project and explain how the login flow works."

> "Add a search bar to the books page and wire it to the existing API."

The AI sends commands, snapgentV3 runs them in the selected target (VS Code by default), and the results appear in chat. You can give the AI another instruction at any time.

**Tips**

- Keep the bridge window open — closing it disconnects the agent.
- Keep your intended project open in VS Code; it is the default MCP target.
- On **Arena**, use **Direct** mode.
- If **Gemini** or **Kimi** stops using tools in a long session, remind it to use the snapgentV3 commands or start a new chat.

---

## `06` &nbsp; Architecture & Multi-Tab Subagent

### Multi-Tab Subagent (`spawn_subagent`)
The active AI session can delegate isolated subtasks to separate browser tabs across all **13 supported AI providers** and receive a consolidated summary back in the parent chat:

```json
{"command":"spawn_subagent","params":{"provider":"claude","task":"Inspect snapgent-extension/core and summarize the architecture.","auto_close":true}}
```

- **Supported `provider` values & aliases:** `claude` (`anthropic`), `chatgpt` (`gpt`, `openai`, `chatgpt-cm`), `qwen` (`qwen-net`), `deepseek`, `gemini` (`google`), `aimode` (`ai-mode`, `google-ai-mode`, `google-ai`, `carbon`), `grok`, `mistral` (`lechat`), `meta` (`meta-ai`), `kimi`, `glm` (`zai`, `z.ai`, `chatglm`), `arena`, and `ptero`.
- **Parallel batches:** `spawn_subagents` runs up to 6 subagents at once.
- **Anti-Throttling Hydration:** Opens the child tab active briefly to trigger SPA hydration without Chromium/Edge background throttling, then restores focus to the parent tab immediately after handshake.
- **Single-Turn Immediate Bootstrap:** Combines the system prompt and delegated task in one initial turn to halve startup latency.

### Roadmap & Next Steps
- [x] **Multi-Tab Subagent Core (`spawn_subagent`)**: Tab lifecycle orchestration in `background.js`, subagent runner in `core/main.js`, and 12-provider routing + alias validation.
- [x] **Anti-Throttling & Single-Turn Bootstrap**: Brief foreground activation with parent focus restoration and stage-aware timeout diagnostics.
- [x] **Parallel Subagent Batching (`spawn_subagents`)**: Subagents run concurrently via `Promise.all` (max 6) with a serialized tab-focus queue (`enqueueSubagentFocus`) in `background.js`.
- [x] **Subagent Unit Tests**: `snapgent-extension/test-background.js` covers provider resolution, alias mapping, unknown-provider errors, batch limits, and session cleanup.
- [ ] **Snapgent App Sync**: Multi-Tab Subagents do not work in the desktop app yet. The app loads the canonical `snapgent-extension/` scripts, but its runtime message handler (`handleRuntimeMessage` in `snapgent-app/src/main.js`) only handles `status`, `ping`, `list_tools`, `call_tool`, `restart_mcp`, and `reconnect`. It does not handle `spawn_subagent`, `spawn_subagents`, or the `zs-subagent-*` messages. Port that orchestration into the app's handler. The old target `snapgent-app/extension` no longer exists; it is staged from `snapgent-extension/` at build time.

### Extension Layout

The extension is split into a **provider-agnostic core** and **per-site providers**. The core talks to each AI site through the `ZSProvider` interface.

```
core/config.js              system prompt, feedback, tool categories
core/parser.js              snapgentV3 command parsing
core/main.js                agent loop, UI, session state
providers/<site>.js         site-specific selectors and chat integration
background.js               WebSocket connection to the local bridge
manifest.json               browser permissions and content scripts
```

The bridge routes commands to the configured MCP servers. Windows uses the
bundled `bridge.exe`; macOS and Linux run the cross-platform `bridge.py` with
Python.

---

## `07` &nbsp; Project structure

```
snapgent-full/
├── snapgent-extension/        # Load this folder as an unpacked extension
│   ├── core/                  # config, parser, main (agent loop & UI), guard, antislop data
│   ├── providers/             # Per-AI-site integrations (one file per site)
│   ├── skills-src/            # Bundled Antislop skill sources
│   ├── background.js          # Bridge connection and subagent orchestration
│   ├── popup.html / popup.js  # Popup: pairing, MCP servers, cancel subagents
│   ├── manifest.json          # Manifest V3 configuration (pinned key and ID)
│   └── test-*.js              # Node tests
├── snapgent-vscode/           # VS Code / Antigravity Companion extension
├── snapgent-app/              # Electron desktop app (Windows)
├── .github/workflows/         # ci.yml (tests), release.yml (Windows binaries and VSIX)
├── docs/                      # Project website
├── assets/                    # Project images
├── bridge.py                  # Cross-platform WebSocket MCP bridge (also the native host)
├── bridge.spec                # PyInstaller recipe for bridge.exe (built by CI, not committed)
├── build_bridge.bat           # Local bridge.exe build helper
├── ai_gateway.py              # OpenAI-compatible HTTP gateway on 127.0.0.1:17614
├── snapgent_mcp.py            # MCP server that exposes the gateway
├── snapgent_security.py       # Shared auth, Host/Origin checks, approval gates
├── native_host.py             # Chrome/Edge Native Messaging host
├── ide_mcp.py                 # Canonical VS Code / Antigravity MCP server (28 workspace tools)
├── vscode_mcp.py              # Thin shim around ide_mcp.py
├── antigravity_mcp.py         # Thin shim around ide_mcp.py
├── vscode_mcp.spec            # PyInstaller recipe for vscode_mcp.exe
├── setup-config.ps1           # Configures Windows MCP servers
├── setup-config.py            # Detects MCP servers on macOS and Linux
├── config.json                # Generated locally by launchers (gitignored)
├── start.bat                  # Windows bridge launcher
├── MacOS_Start.command        # macOS bridge launcher
├── Linux_Start.sh             # Linux bridge launcher
├── test_bridge.py             # MCP bridge protocol tests
├── test_ai_gateway.py         # Gateway tests
└── test_setup_config.py       # MCP setup helper tests
```

---

## `08` &nbsp; Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| snapgentV3 bar is missing | Extension is disabled or site access is blocked | Check the extension is enabled and allowed on the current AI chat site, then reload the tab |
| Bridge is offline | Bridge is not running | Start `start.bat` (Windows), `MacOS_Start.command` (macOS), or run `bash Linux_Start.sh` (Linux) |
| AI replies without using tools | Provider/model stopped following commands | Remind it to use snapgentV3 commands or start a new chat |
| VS Code target is unavailable | The bridge is offline or the release is incomplete | Run `start.bat` from the extracted release folder and keep the project open in VS Code |
| A configured MCP server is missing from the target dropdown | The server was switched off in the **MCP servers** panel, or the extension is outdated | Open **MCP servers** from the ⋯ menu on the snapgent bar and tick the server, then reload the extension in `chrome://extensions` and refresh the chat tab |
| Target dropdown closes or the click does nothing | Older extension versions redrew the menu during status updates | Update to the latest release and reload the extension |

---

<div align="center">

**Built for creators who want to spend more time making.**

[Latest release](https://github.com/ihsanjr/snapgent-connector-fork/releases/latest) · [Issues](https://github.com/ihsanjr/snapgent-connector-fork/issues) · [License](LICENSE)

</div>
