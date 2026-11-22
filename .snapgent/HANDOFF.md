# SnapgentV3 - Project Handoff & Planning (`.snapgent/HANDOFF.md`)

## 1. Current Status
- **Active Feature:** Multi-Tab Subagent Orchestration (`spawn_subagent` & `spawn_subagents`)
- **Syntax & Integrity:** All modified extension files (`snapgent-extension/background.js`, `snapgent-extension/core/config.js`, `snapgent-extension/core/main.js`, `snapgent-extension/test-background.js`) pass `node --check`, and `node snapgent-extension/test-background.js` passes all 19 assertions.
- **Documentation:** Updated in `README.md`, `snapgent-extension/README.md`, `CHANGELOG.md`, and this handoff document.

## 2. Implemented Capabilities
1. **12-Provider Routing & Alias Normalization (`snapgent-extension/background.js`)**
   - Supported canonical providers: `claude`, `chatgpt`, `qwen`, `deepseek`, `gemini`, `grok`, `mistral`, `meta`, `kimi`, `glm`, `arena`, `ptero`.
   - Supported aliases (`SUBAGENT_PROVIDER_ALIASES`): `gpt`, `openai`, `chatgpt-cm`, `anthropic`, `google`, `zai`, `z.ai`, `chatglm`, `qwen-net`, `meta-ai`, `lechat`.
   - Unknown providers return an explicit error listing all supported provider names rather than silently falling back.
2. **Anti-Throttling Hydration, Focus Queue & Stage Diagnostics (`snapgent-extension/background.js`, `snapgent-extension/core/main.js`)**
   - Child tabs open active so Chromium/Edge hydrates heavy SPA frameworks without background throttling, serialized via `enqueueSubagentFocus` (`subagentFocusChain` / `subagentFocusPending`) to prevent focus races and restore focus to `parentTabId` once pending focus work drains.
   - Split focus-release strategy: `core/main.js` emits `zs-subagent-submitted` right after `submitAndGetBase`. General providers release focus on `zs-subagent-submitted` (with a 35s safety guard), while `chatgpt`, `gemini`, `qwen`, and `deepseek` use `holdUntilDone` to keep focus until `zs-subagent-done` (or session settlement/tab close) so background throttling does not stall streaming/DOM updates.
   - Filtered Gemini UI follow-up/suggestion chips (`UI_NOISE` selector list in `textWithout()`) in `snapgent-extension/providers/gemini.js` so chip text is not appended to scraped responses.
   - Tracks session lifecycle stages (`creating_tab`, `loading_tab`, `handshaking_content_script`, `running_task`) and cleans up child tabs, timers, and focus guards via `settleSubagent` and `chrome.tabs.onRemoved`.
3. **Single-Turn Immediate Bootstrap & Parallel Batch Runner (`snapgent-extension/core/main.js`)**
   - Combines system prompt and delegated task in one initial turn to halve startup latency, and supports `spawn_subagents` (`spawnSubagentBatch` via `Promise.all` up to `MAX_PARALLEL_SUBAGENTS = 6`).
4. **Agent Prompt Exposure (`snapgent-extension/core/config.js`)**
   - `toolsReminder` advertises both `spawn_subagent(task, provider?, auto_close?)` and `spawn_subagents(tasks, provider?, auto_close?)` along with all 12 supported AI providers.
5. **Unit Test Suite (`snapgent-extension/test-background.js`)**
   - Covers connection/send retry safety, `ping` routing, all 12 canonical providers, alias normalization, unknown-provider errors, blank-task rejection, the 6-tab batch limit, and `settleSubagent` session/tab cleanup.

## 3. Roadmap & Next Tasks
- [x] **Parallel Subagent Execution (`spawn_subagents`)**
  - Added batch virtual command `spawn_subagents` in `core/main.js` and `spawnSubagentBatch` in `background.js` executing subtasks concurrently via `Promise.all` (capped at 6 parallel tabs).
  - Added serialized `enqueueSubagentFocus` in `background.js` so multiple child tabs hydrate sequentially without focus race conditions before restoring focus to `parentTabId`.
- [x] **Unit & Integration Tests (`snapgent-extension/test-background.js`)**
  - Added Node tests covering `SUBAGENT_PROVIDER_URLS`, `SUBAGENT_PROVIDER_ALIASES`, unknown-provider error responses, batch limits, and `settleSubagent` session/tab cleanup.
- [x] **Live Multi-Provider Smoke Verification**
  - Verified `chatgpt` live via `spawn_subagent` with `auto_close: true` (`SUBAGENT_OK`, resolving the previous 240s `running_task` timeout).
  - Verified parallel `spawn_subagents` (`gemini` + `chatgpt`) with `auto_close: true` hands-free without manual tab switching (`GEMINI_OK` + `CHATGPT_OK`).
  - Verified parallel `spawn_subagents` (`qwen` + `deepseek` + `chatgpt`) with `auto_close: true` hands-free after adding `qwen` and `deepseek` to `holdUntilDone` (`QWEN_OK`, `DEEPSEEK_OK`, `CHATGPT_OK`).
  - Note: `claude` skipped for now due to organization account block; Gemini `UI_NOISE` filter added in `providers/gemini.js` (syntax checked, ready for live re-verify after reload).
- [ ] **Standalone App Sync (`snapgent-app/extension`)**
  - Port Multi-Tab Subagent changes into `snapgent-app/extension` when preparing the next desktop build.
- [ ] **VS Code / Antigravity IDE Extension (`.vsix`)**
  - Build a unified VS Code / Antigravity companion extension (single `.vsix` codebase) to integrate SnapgentV3 directly inside the IDE.
  - **Core & Bridge Integration:** Accurate native workspace detection (`workspaceFolders`, active editor/cursor), status bar indicator for bridge connection (`port 17613`) with one-click start/restart, and auto-switch active window tracking across multiple IDE windows.
  - **Editor & Context Tools:** Right-click/shortcut *"Send to Snapgent"* (selected code + file path + line range), native `get_diagnostics` (Problems panel errors/warnings), and live native diff preview with one-click Accept/Revert for AI edits.
  - **Sidebar Monitor & Skills:** Real-time MCP command activity log, active subagent monitor (`gemini`, `chatgpt`, `qwen`, `deepseek`) with Emergency Stop, and a visual `.snapgent/skills/` toggle/manager.
  - **Terminal Execution:** Visible Integrated Terminal execution for `run_command` so output is live and interruptible (`Ctrl+C`).

---

# [LATEST] CP-006 - Current State & Roadmap (`.vsix`)

## A. Status repo saat ini

**CP-005 (sudah di-stage, BELUM di-commit):**
- `ai_gateway.py`: cooldown rate-limit HTTP 429 + reorder kandidat, cache in-memory tool read-only (TTL), metrik, endpoint `/health` & `/metrics`.
- `test_ai_gateway.py`: test cooldown, fallback, `/metrics`, `/health`, cache tool.
- `snapgent-extension/background.js`: flag `stalled`/`timed_out` dari percobaan browser terakhir diteruskan ke hasil; `cancelAllSubagents`.
- `snapgent-extension/popup.html` + `popup.js`: tombol **Cancel Subagents**.
- `snapgent-extension/test-background.js`: penyesuaian `stall_timeout_ms` + stub `chrome.tabs.sendMessage`.
- `.github/workflows/ci.yml` (baru).
- `build_bridge.bat` (baru, PyInstaller via `bridge.spec`).

**Perbaikan tambahan (juga ter-stage):**
- `.gitignore`: ditambah `!bridge.spec` dan `!vscode_mcp.spec`. Bug ditemukan: `*.spec` membuat kedua spec build tak ter-track (`git ls-files` kosong), sehingga build gagal di clone bersih / CI.
- `.github/workflows/ci.yml`: ditambah step `pip install pytest websockets`. Tanpa `websockets`, test WS di `test_bridge.py` di-skip (`@unittest.skipIf`), jadi CI tidak menguji jalur WebSocket.

**Verifikasi lokal (ulang):**
- `node snapgent-extension/test-background.js` -> 29/29 PASS
- `pytest -q test_ai_gateway.py test_bridge.py` -> 16/16 PASS
- `build_bridge.bat` -> selesai (dari CP-005, `dist/bridge.exe` ~10 MB)
- `ci.yml` -> belum dijalankan di GitHub

**Belum dilakukan:** commit, push, menjalankan CI di GitHub.

## B. Roadmap item 2 - VS Code / Antigravity IDE Extension (`.vsix`)

Tujuan: satu basis kode `.vsix` yang mengintegrasikan SnapgentV3 di dalam IDE (VS Code & Antigravity). BELUM dieksekusi.

**a. Core & Bridge Integration**
- Deteksi workspace native (`workspaceFolders`, editor aktif, posisi kursor).
- Status bar: indikator koneksi bridge (port `17613`) + tombol start/restart sekali klik.
- Auto-switch pelacakan window aktif untuk multi-window IDE.

**b. Editor & Context Tools**
- Perintah "Send to Snapgent" via right-click/shortcut (seleksi kode + path file + rentang baris).
- `get_diagnostics` native (error/warning panel Problems).
- Diff preview native dengan Accept/Revert sekali klik untuk edit AI.

**c. Sidebar Monitor & Skills**
- Log aktivitas perintah MCP real-time.
- Monitor subagent aktif (`gemini`, `chatgpt`, `qwen`, `deepseek`) + Emergency Stop.
- Manager/toggle visual untuk `.snapgent/skills/`.

**d. Terminal Execution**
- Eksekusi `run_command` di Integrated Terminal yang terlihat, output live & bisa diinterupsi (`Ctrl+C`).

## C. Roadmap lain (belum dieksekusi)
- Standalone App Sync: port perubahan Multi-Tab Subagent ke `snapgent-app/extension`.
- Verifikasi live ulang filter `UI_NOISE` Gemini setelah reload.
- `claude` subagent: tertunda (akun organisasi diblokir).

## D. Langkah berikutnya
1. Konfirmasi pesan commit CP-005 (sudah disusun) -> `git_commit` -> push -> cek `ci.yml` di GitHub.
2. Untuk `.vsix`: mulai dari inspeksi read-only (cek apakah sudah ada kerangka/tooling `vsce`/`package.json`), lalu bangun tahap (a) kerangka minimal sebelum fitur lain.

---

# [LATEST] SnapgentV3 Companion Extension v0.3.0 - Release Notes & Progress

## A. Ringkasan Rilis (Commit `d69091f`)
- **Companion Extension (`snapgent-vscode` v0.3.0):**
  - `package.json`: Versi dinaikkan ke `0.3.0` dan menambahkan command `snapgent.copyDiagnostics` (*Snapgent: Copy Problems Diagnostics*).
  - `extension.js`: Menambahkan pelacakan `active_editor` (path file, relative path, bahasa, baris/kolom kursor, dan rentang seleksi) ke `~/.snapgent/active-workspace.json` dengan debounce otomatis pada `onDidChangeActiveTextEditor` dan `onDidChangeTextEditorSelection`.
  - `extension.js`: Menambahkan sinkronisasi panel **Problems** otomatis ke `~/.snapgent/diagnostics.json` (maksimal 200 item) via `onDidChangeDiagnostics`, serta pintasan *Copy problems diagnostics* di menu QuickPick.
- **MCP Server (`vscode_mcp.py` & `antigravity_mcp.py`):**
  - `get_workspace_info()` kini menyertakan field `active_editor` jika workspace yang aktif cocok.
  - Menambahkan tool baru `get_diagnostics(severity?, file?)` untuk membaca error/warning hasil sinkronisasi ekstensi dari `~/.snapgent/diagnostics.json`.

## B. Verifikasi & Artefak
- `node --check snapgent-vscode/extension.js` -> PASS
- `python -m py_compile vscode_mcp.py antigravity_mcp.py` -> PASS
- Artefak VSIX: `snapgent-vscode/snapgent-companion-0.3.0.vsix` (6 files, 15 KB)

## C. Sisa Roadmap `.vsix`
- ~~Live native diff preview dengan Accept/Revert sekali klik untuk edit AI.~~ (Selesai di v0.4.0)
- ~~Eksekusi `run_command` di Integrated Terminal yang terlihat dan bisa diinterupsi (`Ctrl+C`).~~ (Selesai di v0.4.0)

---

# [LATEST] SnapgentV3 Companion Extension v0.4.0 - Release Notes & Progress

## A. Ringkasan Rilis (Commits `7816ca3` & `151e6b7`)
- **Companion Extension (`snapgent-vscode` v0.4.0):**
  - `package.json`: Versi dinaikkan ke `0.4.0` dengan 4 command baru: `snapgent.runInTerminal`, `snapgent.previewChanges`, `snapgent.copyContextBundle`, dan `snapgent.cancelSubagents`.
  - `extension.js`: Menambahkan eksekusi Integrated Terminal, Git Diff Preview dengan opsi Revert, Workspace Context Bundle copier, dan tombol **Emergency Stop Subagents** di Sidebar Webview.
- **Bridge (`bridge.py`):**
  - Menambahkan handler broadcast WebSocket untuk sinyal `cancel_subagents` dan `run_terminal` (lengkap dengan ack) agar VS Code Companion dan browser extension dapat berkomunikasi dua arah.
- **Browser Extension (`snapgent-extension/background.js`):**
  - Menambahkan listener `cancel_subagents` di `handleBridgeMessage` yang langsung memanggil `cancelAllSubagents("Cancelled from VS Code Companion.")` dan `broadcastStatus()`.

## B. Verifikasi & Artefak
- `node --check snapgent-vscode/extension.js` -> PASS
- `node --check snapgent-extension/background.js` -> PASS
- `python -m py_compile bridge.py` -> PASS
- Artefak VSIX: `snapgent-vscode/snapgent-companion-0.4.0.vsix` (6 files, 17.34 KB)

---

# [LATEST] LLM Council Hardening & Consolidation Pass

## A. Security & Localhost Trust Boundary (`snapgent_security.py`, `bridge.py`, `ai_gateway.py`, `native_host.py`)
- Added shared `snapgent_security.py` enforcing per-install bearer token auth (`~/.snapgent/auth-token` / `SNAPGENT_AUTH_TOKEN`), strict `Origin` rejection (non-wildcard CORS; rejects arbitrary web origins with `403`, unauthenticated requests with `401`), destructive/irreversible tool approval gates, and outbound secret redaction.
- Added `native_host.py` Chrome/Edge Native Messaging host (`--install <EXT_ID>`) + extension popup pairing UI (`popup.html`, `popup.js`, `background.js`), VS Code Companion auto-token auth + `snapgent.copyAuthToken` command (`snapgent-vscode/extension.js`), and automatic Bearer auth in `snapgent_mcp.py`.
- Added gateway-wide Emergency Stop (`POST /v1/emergency-stop`, `emergency_stop` / `clear_emergency_stop` WS frames, `trigger_emergency_stop` MCP tool, popup & Companion controls) and fixed `/health` `extension_connected` detection + `bridge.py` insomnia logger bug.

## B. Daemon Spine & Single-Source Consolidation
- Added daemon-side parallel batch orchestration (`AIGateway.run_subagent_batch`, `POST /v1/subagents/batch`, WS `gateway_subagents`, MCP `run_parallel_subagents`) and routed gateway-eligible batches in `background.js` through the Python spine.
- Merged duplicated `vscode_mcp.py` (784 lines) and `antigravity_mcp.py` (762 lines) into canonical parameterized `ide_mcp.py` with thin backward-compatible shims (`vscode_mcp.py`, `antigravity_mcp.py`).
- Removed duplicated tracked copies (`snapgent-app/extension/`, `snapgent-app/mcp/`, `snapgent-app/src/bridge-core.js`) and checked-in binaries (`bridge.exe`, `vscode_mcp.exe`); updated `snapgent-app` to launch canonical `bridge.py`/`bridge.exe` with an ephemeral auth token and load canonical `snapgent-extension/` (plus `snapgent-app/scripts/sync-assets.js` for `predist` packaging).
- Updated `setup-config.ps1` to fall back cleanly to `vscode_mcp.py` when `vscode_mcp.exe` is absent; added `.github/workflows/release.yml` for CI-built Windows binaries & VSIX releases and expanded `.github/workflows/ci.yml` to test `snapgent-vscode/` and `snapgent-app/`.

---

# [LATEST] LLM Council Pass 2 — Auth, Single-ID Native Messaging & Out-of-DOM Approvals

- **Host / Pinned-Origin / Split Tokens (`snapgent_security.py`, `bridge.py`, `ai_gateway.py`):**
  - Enforced loopback-only HTTP `Host` validation (blocking DNS rebinding), pinned deterministic RSA `"key"` in `snapgent-extension/manifest.json` (`hachhoppoapibmblfedbhgnmjoehcjih`) as default `allowedExtensionIds`, disabled `?token=` WS/HTTP query strings in favor of `Sec-WebSocket-Protocol` (`snapgent.v1` + `snapgent-auth.*`), and split caller (`~/.snapgent/auth-token`) from UI approver (`~/.snapgent/approver-token`) authority (`bridge.py --rotate-tokens`).
  - Added sensitive write path gating (`.git/hooks/*`, `.vscode/*`, `package.json`, `.github/workflows/*`, `~/.snapgent/*`) and sensitive read path gating (`.env*`, SSH keys, `~/.snapgent/auth-token`) alongside `DESTRUCTIVE_TOOLS`.
- **Single-Binary Native Messaging & Zero-Storm Auth (`native_host.py`, `bridge.py`, `start.bat`, `Linux_Start.sh`, `MacOS_Start.command`, `.github/workflows/release.yml`):**
  - Moved `"nativeMessaging"` to required `"permissions"` in `snapgent-extension/manifest.json`; compiled `--native-host` (and automatic `chrome-extension://` argv detection) directly into `bridge.py` / `bridge.exe` (`bridge.spec` hiddenimports); automated `--install-native-host` on startup; replaced blind 401/403 retry loops with terminal auth halt + one-shot Native Messaging refresh in `background.js` and `snapgent-vscode/extension.js`.
- **Server-Authoritative Out-of-DOM Approval Broker (`bridge.py`, `ai_gateway.py`, `snapgent-vscode` v0.5.0, `snapgent-extension/popup`, `snapgent-app`):**
  - Deleted caller-asserted `"approved": true` (`bridge.py`) and web-DOM `window.confirm()` (`core/main.js`). High-impact calls across `:17613`, `:17614`, and `snapgent_mcp.py` pause on a server-held `asyncio.Future` keyed by single-use `(approval_id, args_hash)`, routed to IDE Companion (`showWarningMessage` + sidebar panel), Snapgent App native dialog, or privileged extension popup (with badge & cross-UI dismissal, caller disconnect cancellation, and `:17614` SSE keepalives).

---

# [LATEST] Craft Anything ↔ Snapgent AI Gateway (`browser:*`) Integration

## A. Root Causes Resolved
1. **OpenAI `tools` / `tool_calls` Bridge for `browser:*` Providers (`ai_gateway.py`, `bridge.py`):**
   - Added `_normalize_openai_tool_specs`, `_inject_browser_tools_prompt`, and `_parse_browser_tool_calls` in `ai_gateway.py` so OpenAI clients like Craft Anything (`POST /v1/chat/completions` with `model="browser/gemini"` and `tools=[...]`) have their tool definitions injected into the browser prompt and `<tool_call>...</tool_call>` (or fenced JSON tool-call blocks) parsed back into standard OpenAI `choices[0].message.tool_calls` with `finish_reason: "tool_calls"`.
   - Updated SSE streaming (`stream: true`) on `/v1/chat/completions` in `ai_gateway.py` to emit `delta.tool_calls` chunks and `finish_reason: "tool_calls"` when tool calls are present.
   - Updated `execute_browser_chat` in `bridge.py` to serialize multi-turn `assistant.tool_calls` and `role: "tool"` (`[TOOL_RESULT name=... tool_call_id=...]`) messages cleanly.
2. **Pure Inference Mode for `allow_tools: false` Subagents (`snapgent-extension/core/main.js`, `bridge.py`):**
   - When `runSubagentTask` runs with `allowTools === false` (used by `browser_chat` from `:17614`), `core/main.js` now skips loading or injecting Snapgent's own VS Code/Antigravity MCP `systemPrompt()` and bypasses local Snapgent tool-call interception in `waitForResponse`, preventing target conflict (`"the selected snapgent target is VS Code, and those Craft Anything tools are not currently available"`).
3. **Debug Logging & MCP `"enabled": false` Toggle (`bridge.py`, `config.json`):**
   - Added full lifecycle logging (`[browser_chat] -> start`, `<- ok`, `<- error`, `<- timeout`) in `Bridge.execute_browser_chat` to `logs/bridge_debug.log`.
   - Updated `Bridge.load_config()` to skip `mcpServers` entries where `"enabled": false`.
4. **Native Loopback Compatibility & MCP Tool Cache Refresh (`snapgent_security.py`, `ai_gateway.py`, `config.json`):**
   - Added `"allowNativeLoopbackWithoutToken"` support in `snapgent_security.py` / `ai_gateway.py` (enabled in local `config.json`) so native desktop OpenAI-compatible clients on `127.0.0.1` that carry no `Origin` and no `Sec-Fetch-*` browser headers work seamlessly even when they don't configure an `api_key`, while browser requests remain strictly token- and origin-gated.
   - Refreshed `C:\Users\ENKIU\AppData\Roaming\craft-anything\plugins\snapgent.tools.json` with all 5 `snapgent_mcp.py` tools.
