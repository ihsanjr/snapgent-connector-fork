# Spec-Driven Development (`/sdd`) & Auto MCP Target Architecture

- **Date:** 2026-12-29
- **Status:** Draft v1 — Awaiting Second Opinion & Review Pass (No Runtime Code Modified)
- **Scope:**
  - `snapgent-extension` (`core/target-resolver.js` [new], `core/sdd.js` [new], `core/main.js`, `core/config.js`, `core/queue.js`, `background.js`, `manifest.json`, `overlay.css`)
  - `bridge.py`
  - `ide_mcp.py`
  - `snapgent-vscode/extension.js`
  - `snapgent-android` (`ConsoleProtocol.kt`, `MainActivity.kt`)
- **Related Docs:**
  - [AGENT-SKILLS-WORKFLOW.md](../../AGENT-SKILLS-WORKFLOW.md)
  - [FILES.md](../../FILES.md)
  - [2026-12-02-queue-panel-design.md](2026-12-02-queue-panel-design.md)
  - [2026-12-29-relay-home-images-qr-design.md](2026-12-29-relay-home-images-qr-design.md)

> [!IMPORTANT]
> This document is **Draft v1**. It changes **zero** runtime files. Live `bridge.py` + `auto_reload.py` are untouched, and implementation is gated behind explicit human review (and any second-opinion revision pass) per [AGENT-SKILLS-WORKFLOW.md](../../AGENT-SKILLS-WORKFLOW.md).

---

## 1. Problem Statement & Codebase Research Audit

Sub-In Connect already has a strong multi-server MCP bridge, an out-of-DOM approval engine, Context Relay across Chrome profiles, and a phone console — yet **MCP target selection and workflow gating remain largely manual, brittle, and single-target**. Auditing the live codebase surfaced **8 concrete root causes** (`F1`–`F8`):

### F1. Cold `"none"` Deadlock on Fresh Tabs & Android Dispatch
- Fresh installs default `selectedTargetId = "none"` ([main.js:296](../../../snapgent-extension/core/main.js#L296)).
- `renderBar()` disables the Start button with `"Select an MCP target first"` ([main.js:5431](../../../snapgent-extension/core/main.js#L5431)).
- `bridge.py:_dispatch_new_task()` defaults `mcp_target = str(request.get("target") or "").strip()` ([bridge.py:2715](../../../bridge.py#L2715)), so a task dispatched from Android without picking a target lands on whatever profile-global target that Chrome profile happened to leave stored — or fails to start if it is `"none"`.

### F2. Global `zsSelectedMcpTarget` Cross-Tab Stomping + Forced `location.reload()`
- Changing targets in the in-page selector writes a single profile-wide `chrome.storage.local` key (`TARGET_STORAGE_KEY = "zsSelectedMcpTarget"`) and immediately executes `location.reload()` ([main.js:4577-4587](../../../snapgent-extension/core/main.js#L4577-L4587)), and disabling the active target in Settings does the same ([main.js:5055](../../../snapgent-extension/core/main.js#L5055)).
- Reloading wipes in-memory step payloads (leaving the `"This page was reloaded since, so what it sent and got back is only in the chat."` notice at [main.js:4959](../../../snapgent-extension/core/main.js#L4959)) and destroys mid-chat momentum.
- Because the key is shared across the entire Chrome profile, Tab A working on `roblox` and Tab B working on `antigravity` overwrite each other's target on every switch or reload.

### F3. Blind Bridge `alive`/`tools` Health vs. Actual Readiness (and Probe-Storm History)
- `bridge.py:_server_status()` ([bridge.py:1244-1252](../../../bridge.py#L1244-L1252)) only emits `{ id, alive, tools }`.
- Only `roblox` has a true readiness check (`_studio_status()` at [bridge.py:3509](../../../bridge.py#L3509)).
- `vscode` and `antigravity` advertise `alive: true, tools: 26` even with no folder open. That pushed the content script into polling `list_dir(".")` from the browser ([main.js:5694-5738](../../../snapgent-extension/core/main.js#L5694-L5738)), which historically reached ~29,280 calls/day before being throttled to 120s/300s backoff.
- `android_mcp.py` reports `alive: true` even when zero `adb` devices and zero Sub-In Remote phones are connected.

### F4. Single-Slot `~/.snapgent/active-workspace.json` Ghost State
- [snapgent-vscode/extension.js:9](../../../snapgent-vscode/extension.js#L9) writes a single global file `~/.snapgent/active-workspace.json` containing `{ ide, workspace, active_editor, ... }` (see also lines 210–305 for `getActiveEditorContext()` and `scheduleWorkspaceSync()`).
- `ide_mcp.py:snapgent_active_workspace()` ([ide_mcp.py:186-219](../../../ide_mcp.py#L186-L219)) returns that path whenever `ide` matches (or is blank) and the directory exists — **without checking whether the IDE process or companion WebSocket is still alive**.
- Two failure modes follow immediately:
  1. **Ghost workspace:** closing Antigravity/VS Code leaves the last project stuck in `active-workspace.json`, making the server appear pointed at a closed IDE.
  2. **Two-IDE collision:** opening VS Code on Repo A and Antigravity on Repo B causes whichever IDE synced last to overwrite the single file for the other IDE.

### F5. Hard Single-Target Lock Breaks Real Dual-Domain Workflows
- `runTool()` / `list_commands` / `list_mcp_servers` (hard target isolation in `core/main.js`) and `bridge.py:_call_tool()` ([bridge.py:3262-3279](../../../bridge.py#L3262-L3279)) strictly hide and reject every tool outside `selectedTargetId`.
- Yet the legacy prompt guidance in `core/config.js` still instructs models to discover other apps via `list_mcp_servers`, creating a direct contract mismatch when the AI actually tries to call it.
- **Live evidence observed during research:** `~/.snapgent/active-workspace.json` currently holds:
  ```json
  {
    "ide": "antigravity",
    "workspace": "c:\\Users\\ENKIU\\Documents\\HutanLarangan",
    "active_editor": {
      "file": "c:\\Users\\ENKIU\\Documents\\HutanLarangan\\STUDIO_SETUP_GUIDE.md",
      "relative_path": "STUDIO_SETUP_GUIDE.md",
      "language": "markdown"
    }
  }
  ```
  `HutanLarangan` is a Roblox project edited in Antigravity IDE. Today, writing a spec/script in `antigravity` and inspecting live Studio state in `roblox` requires destructive reload cycles back and forth.

### F6. Workspace Skills & Project Context Locked Out of `files` and Domain Targets
- `openSkillsSettings()` ([main.js:5208](../../../snapgent-extension/core/main.js#L5208)) and `skillsSectionHtml()` ([main.js:5221](../../../snapgent-extension/core/main.js#L5221)) — along with `loadWorkspaceSkills()` — restrict `.snapgent/skills/` strictly to `selectedTargetId === "vscode" || selectedTargetId === "antigravity"`.
- Working inside a real repository via `My files` (`files`) greys out every workspace skill even though `files` can read `.snapgent/skills/*/SKILL.md` directly.

### F7. Hardcoded `"vscode"` Fallback in Subagent Paths
- `bridge.py` lines [1810](../../../bridge.py#L1810) and [1841](../../../bridge.py#L1841) (`gateway_subagent` / `gateway_subagents`) default `target_server` to `"vscode"`.
- `snapgent-extension/background.js` lines [2979](../../../snapgent-extension/background.js#L2979) and [2999](../../../snapgent-extension/background.js#L2999) do the same for browser subagent batches.
- On machines actively running Antigravity IDE or `files` with VS Code closed, subagents silently target an unready server.

### F8. Zero Slash-Command / SDD Runtime Despite Existing Repo Scaffolding
- The repo already contains `.superpowers/sdd/.gitignore` (`*`), `docs/superpowers/specs/`, `docs/superpowers/plans/`, and the 6-phase workflow doc [AGENT-SKILLS-WORKFLOW.md](../../AGENT-SKILLS-WORKFLOW.md).
- However, [queue.js](../../../snapgent-extension/core/queue.js), `queueApi.submit()` ([main.js:7026](../../../snapgent-extension/core/main.js#L7026)), `P.installSendHooks()` ([main.js:7984](../../../snapgent-extension/core/main.js#L7984)), and `bridge.py:_dispatch_new_task()` ([bridge.py:2686](../../../bridge.py#L2686)) have no slash-command router, no spec/plan gate state machine, and no code-enforced write lock during research/spec stages.

---

## 2. Capability Map (Phase 0 Inventory)

| Capability | Status | Evidence / Location | Notes for Design |
|---|---|---|---|
| 8 configured MCP servers (`vscode`, `antigravity`, `files`, `roblox`, `android`, `rea`, `word`, `effectcraft`) | **Confirmed** | `config.json` `mcpServers` keys; [setup-config.ps1:251-394](../../../setup-config.ps1#L251-L394) | Dynamic addons (e.g., `figcraft`, `blender`) may also exist in `config.json` |
| Auto-prefixing duplicate tool names (`<server>/<tool>`) | **Confirmed** | [bridge.py:1229-1242](../../../bridge.py#L1229-L1242) (`_rebuild_catalog`) | Already disambiguates dual-target calls (e.g. `antigravity/list_dir` vs `files/list_dir`) |
| Single-server call isolation on bridge | **Confirmed** | [bridge.py:3262-3279](../../../bridge.py#L3262-L3279) (`allowed = request.get("server")`) | Needs extension to `allowed_servers: string[]` while keeping `server` backward-compatible |
| Out-of-DOM approval gate & secret redaction | **Confirmed** | [snapgent_security.py:57-200](../../../snapgent_security.py#L57-L200) | `IRREVERSIBLE_SERVERS = {"android", "word", "roblox", "effectcraft", "rea"}`; `DESTRUCTIVE_TOOLS` includes `run_command`, `delete_file`, `execute_luau`, etc. |
| Place-scoped approval for `files` (`snapgent/judge` + `_meta`) | **Confirmed** | [files_mcp.py:1-12](../../../files_mcp.py#L1-L12) | Must stay intact; never bypassed by Auto Target or `/sdd` |
| Context Relay + cross-profile broker + `TaskLedger` | **Confirmed** | [handoff.js](../../../snapgent-extension/core/handoff.js), [background.js:3040-3100](../../../snapgent-extension/background.js#L3040-L3100), [bridge.py:2295-2425](../../../bridge.py#L2295-L2425) | Already transports `target`, `home`, `relayLog`, `images`; extend with target mode, companion, and `sddState` |
| Companion IDE WebSocket `client_hello` | **Confirmed** | [bridge.py:1395-1435](../../../bridge.py#L1395-L1435) | Accepts `client_type` in `("extension", "vscode", "antigravity", ...)`, `focused`, `capabilities`; needs `workspace` & `active_file` |
| Pure JS message queue (`ZSQueue`) & `#zs-q-input` | **Confirmed** | [queue.js](../../../snapgent-extension/core/queue.js), [main.js:6825-7050](../../../snapgent-extension/core/main.js#L6825-L7050) | Natural host for `/` slash autocomplete and pre-`Start` command dispatch |
| Android remote console (`dispatch`, `targets`, `routing`, `providers`) | **Confirmed** | [bridge.py:2686-2800](../../../bridge.py#L2686-L2800), [bridge.py:2882-2920](../../../bridge.py#L2882-L2920) | Needs `target: "auto"`, `/sdd` quick toggle, and Gate Approve action |
| Pure gateway/browser subagent execution | **Confirmed** | [bridge.py:1790-1860](../../../bridge.py#L1790-L1860), [bridge.py:2935-3150](../../../bridge.py#L2935-L3150) | Reused by `/sdd council [provider]` for read-only second-opinion critique |
| `active-workspace.json` schema (`ide`, `workspace`, `active_editor`, `updated_at`) | **Assumed (partial)** | Observed first 12 lines live; `snapgent-vscode/extension.js` writes `getActiveEditorContext()` | Full `syncActiveWorkspace()` writer beyond line 310 was not re-read in this pass |
| `bridge.py` per-server readiness cache & `target_health` | **Missing** | To build in `bridge.py` + `ide_mcp.py` | Eliminates content-script `list_dir(".")` polling |
| `core/target-resolver.js` (`ZSTarget`) | **Missing** | To build (pure JS, Node-testable) | Deterministic multi-signal resolver & fallback ladder |
| `core/sdd.js` (`ZSSdd`) & stage path-jail guard | **Missing** | To build (pure JS, Node-testable) | State machine, slash parser, path-jail, `.superpowers/sdd/<slug>.json` |
| Zero-reload per-tab target binding | **Missing** | To refactor in `core/main.js` | Removes `location.reload()` and cross-tab stomping |
| Sub-In HUD SDD Gate strip & slash palette | **Missing** | To add in `core/main.js` + `overlay.css` | Docked between `#zs-queue` and `#zs-bar` only during active `/sdd` |
| `android_mcp.py` device-count readiness probe | **Assumed** | [android_mcp.py:1-120](../../../android_mcp.py#L1-L120) | Needs lightweight check (USB `adb devices` or active remote session) without stalling bridge startup |

---

## 3. Part A — Auto MCP Target Architecture (`ZSTarget` + Bridge Readiness)

### 3.1 Two-Tier Target Model & Zero-Reload Hot-Swap

Introduce **`"auto"`** as a first-class target mode alongside explicit server IDs and `"none"` (`"Chat only — no tools"`):

- **Tier 1 — Profile Default (`chrome.storage.local["zsSelectedMcpTarget"]`):**
  - Default for fresh installs and unspecified new chats: **`"auto"`**.
  - One-time migration: existing `"none"` migrates to `"auto"` once (`zsTargetMigratedV2 = true`), unless the user explicitly selects `"none"` afterward.
- **Tier 2 — Per-Conversation Session Binding (`chrome.storage.local["zsSessionTargets"]`):**
  - Map of `conversationKey -> SessionTargetState`, LRU-capped at `300` entries (matching `zsStartedSessions` at [main.js:7797](../../../snapgent-extension/core/main.js#L7797)):
    ```json
    {
      "mode": "auto",
      "primary": "antigravity",
      "companion": "roblox",
      "pendingCompanion": null,
      "projectRoot": "C:/Users/ENKIU/Documents/HutanLarangan",
      "reason": "workspace:antigravity + domain:roblox",
      "fallbackFrom": null,
      "lockedByUser": false,
      "updatedAt": 1798515600000
    }
    ```
  - Fresh empty chats (empty `conversationKey`) keep binding in memory (`A.targetState`) and commit to `zsSessionTargets` as soon as the host assigns a stable conversation key.
  - **Isolation guarantee:** Switching targets in Tab A never mutates Tab B's `SessionTargetState` and never touches Tab B's running loop.

- **Zero-Reload Hot-Swap (removing `location.reload()`):**
  - Delete `location.reload()` from `#zs-target` `change` ([main.js:4583](../../../snapgent-extension/core/main.js#L4583)) and `openMcpSettings()` ([main.js:5055](../../../snapgent-extension/core/main.js#L5055)).
  - **Before `A.started`:** swap `A.targetState` in memory, call `refreshActiveToolNames()`, refresh workspace skills if root changed, and call `renderBar()`. Zero latency, zero lost draft.
  - **After `A.started`:** swap `A.targetState`, call `ensureTools(true)` to pull the new allowed catalogue, queue a one-shot compact delta block (`[SNAPGENT TARGET SWITCH]`) onto the next outgoing user or tool-result message:
    - Lists removed vs. newly available tools (`compactTools` for the newly bound server(s)).
    - Appends server-specific rules (e.g., `FILES_RULES` when switching onto `files`, `TOOL_NOTES` when adding `roblox`).
    - Explicitly clarifies previous chat turns remain valid history while only the listed target(s) accept commands going forward.
  - If the user switches target mid-chat while idle and immediately clicks Send, the delta block rides on that user message automatically — no extra wasted quota turn.

### 3.2 Bridge-Side `target_health` & Per-IDE Workspace Registry

#### Per-IDE Workspace State (`snapgent-vscode/extension.js` + `ide_mcp.py`)
1. Keep writing `~/.snapgent/active-workspace.json` for backward compatibility.
2. Additionally write atomically to `~/.snapgent/workspaces/<ide>.json` (`vscode.json`, `antigravity.json`):
   ```json
   {
     "ide": "antigravity",
     "workspace": "C:/Users/ENKIU/Documents/HutanLarangan",
     "active_editor": {
       "file": "C:/Users/ENKIU/Documents/HutanLarangan/STUDIO_SETUP_GUIDE.md",
       "relative_path": "STUDIO_SETUP_GUIDE.md",
       "language": "markdown"
     },
     "pid": 14820,
     "updated_at": 1798515600000
   }
   ```
3. Extend `client_hello` from [snapgent-vscode/extension.js](../../../snapgent-vscode/extension.js) to include `workspace` (string or `null`) and `active_file` (string or `null`), stored in `bridge.py`'s `self._client_meta[websocket]` alongside existing `client_type` and `focused` ([bridge.py:1395-1421](../../../bridge.py#L1395-L1421)).
4. **Fix ghost workspace in `ide_mcp.py:snapgent_active_workspace(expected_ide)`:**
   - First check `~/.snapgent/workspaces/<expected_ide>.json` (falling back to legacy `~/.snapgent/active-workspace.json` if `ide == expected_ide`).
   - Accept the synced workspace **only if** one of these liveness checks passes:
     - `ZS_WORKSPACE` env var is set (explicit override), OR
     - `updated_at` is within 60 seconds AND the recorded `pid` / IDE executable (`tasklist` cached for 5s) is running, OR
     - `ide_mcp.py` receives a `_meta.bridge_workspace` hint from a live companion WebSocket (future fast path).
   - Otherwise return `None` and fall through to `active_folder_for(profile)` ([ide_mcp.py:119-184](../../../ide_mcp.py#L119-L184)).

#### Extended `servers[]` Payload in `bridge.py:_server_status()`
Cache readiness checks for **5s TTL** (invalidated immediately on companion `client_hello` / disconnect, `config.json` change, or workspace file mtime change) so status broadcasts stay cheap and eliminate the content-script `list_dir(".")` probe storm ([main.js:5694-5738](../../../snapgent-extension/core/main.js#L5694-L5738)):

```json
{
  "id": "antigravity",
  "alive": true,
  "tools": 26,
  "ready": true,
  "reason": "workspace_open",
  "workspace": "C:/Users/ENKIU/Documents/HutanLarangan",
  "active_file": "STUDIO_SETUP_GUIDE.md",
  "focused": true,
  "companion_connected": true,
  "checked_at": 1798515600000
}
```

| Server ID | `ready === true` Condition | `reason` Values when Not Ready |
|---|---|---|
| `files` | `alive && ready && tools > 0` | `bridge_offline`, `server_down` |
| `antigravity` / `vscode` | `alive && ready && tools > 0` AND live validated workspace exists (via live companion socket `workspace` or validated `workspaces/<ide>.json` + running executable) | `ide_closed`, `no_workspace_open`, `server_down` |
| `roblox` | `alive && ready` AND cached `_studio_status()` returns `studio === true` (place loaded) | `studio_closed`, `studio_not_connected`, `no_place_loaded` |
| `android` | `alive && ready` AND (`adb devices` has ≥1 `device` row OR remote phone session active) | `no_device`, `adb_missing`, `server_down` |
| `rea` / `word` / `effectcraft` / custom addons | `alive && ready && tools > 0` (plus optional future `snapgent/health` JSON-RPC probe if server implements it) | `server_down`, `no_tools` |

### 3.3 Deterministic Multi-Signal Resolution (`snapgent-extension/core/target-resolver.js`)

Create a **pure, zero-DOM, Node-testable** module `ZSTarget` (same pattern as [queue.js](../../../snapgent-extension/core/queue.js) and [handoff.js](../../../snapgent-extension/core/handoff.js)).

```js
ZSTarget.resolve({
  prompt,           // string — ONLY trusted user-authored input (never tool output!)
  slashTarget,      // string | null — from /target, --target, or @target:
  sessionTarget,    // SessionTargetState | null
  servers,          // bridge servers[] with readiness metadata
  mcpEnabled,       // { [serverId]: boolean }
  isSdd,            // boolean
}) => {
  primary,          // string | "none"
  companion,        // string | null
  pendingCompanion, // string | null (matched domain server that is currently offline)
  projectRoot,      // string | null
  confidence,       // "explicit" | "high" | "medium" | "fallback" | "none"
  reason,           // compact human-readable label for HUD tooltip/pill
  fallbackFrom,     // string | null (e.g. "vscode" when falling back to "files")
}
```

#### Signal Precedence (Strict, Deterministic)
1. **Explicit User Override (always wins):**
   - Inline flags `--target <id>`, `--target <a>+<b>`, `@target:<id>`, `/target <id>`, or a manual pin (`sessionTarget.lockedByUser === true` in the HUD).
   - If the explicitly requested server is disabled in `mcpEnabled` or offline, surface a clear warning (`"<name> is offline/disabled"`) instead of silently overriding an explicit user pin.
2. **Existing Session Continuity (when `mode === "auto"` and no new strong signal contradicts):**
   - Preserve the already-resolved `primary` (and `companion`) while healthy so ordinary follow-up messages like `"continue"` or `"fix that test"` never jitter between servers.
3. **Domain Entity / Path / Extension Scoring (user prompt only):**
   - Deterministic weighted table (zero LLM call, zero latency, zero quota cost):
     - **`roblox`:** `.rbxl`, `.rbxlx`, `.luau`, `Roblox Studio`, `DataModel`, `StarterPlayer`, `ReplicatedStorage`, `ServerScriptService`, `execute_luau`, `multi_edit`, `screen_capture` + Studio mention.
     - **`android`:** `.apk`, `adb`, `logcat`, `gradlew`, `TECNO`, `phone screen`, `Sub-In Remote`, `tap on phone`, `install apk`, `MainActivity.kt`.
     - **`rea`:** `.exe`, `.dll`, `.bin`, `.so`, `.elf`, `decompile`, `ghidra`, `ida`, `radare`, `rizin`, `reverse engineer`, `disassemble`, `unpack`.
     - **`word`:** `.docx`, `.doc`, `Word doc`, `Microsoft Word`, `document formatting`.
     - **`effectcraft`:** `EffectCraft`, `.aep`, `After Effects`, `keyframe`, `comp`, `timeline`.
     - **Dynamic addon match:** server ID or display name mentioned directly as a word boundary (e.g., `blender`, `figcraft`).
     - **`files`:** explicit absolute path outside every ready IDE workspace (e.g., `C:/Users/.../Downloads/...`, `~/Desktop/...`), or prompt phrasing like `"on my Desktop"`, `"in Downloads"`, `"organize folders"`.
     - **IDE (`antigravity` / `vscode`):** code/repo terms (`refactor`, `git`, `test`, `spec`, `PR`, `commit`, `src/`, `package.json`, `pytest`, `.py`, `.ts`, `.js`) or filename matching an IDE's `active_file` / `workspace`.
4. **Workspace Affinity & Focused IDE Tie-Breaker:**
   - When IDE signals tie (or no domain keyword dominates):
     - Prefer the IDE whose `workspace` matches any path mentioned in the prompt.
     - Else prefer the IDE with `focused === true && ready === true`.
     - Else prefer the most recently updated `ready === true` IDE.
     - Else tie-break `antigravity` -> `vscode` (or order configured in settings).
   - **Dual-domain auto-pairing (especially for `/sdd`):**
     - If an IDE workspace is `ready` **and** a domain server scores above threshold (e.g. `HutanLarangan` open in `antigravity` + prompt mentions Roblox Studio / `.rbxl` / `Luau`), bind:
       - `primary = "antigravity"` (reads/edits files, specs, plans, git)
       - `companion = "roblox"` (if `ready`) OR `pendingCompanion = "roblox"` (if offline, so `/sdd` can still research & write Draft v1 without stalling!).
5. **Readiness Fallback Ladder:**
   - Preferred IDE not `ready` -> other `ready` IDE (only if user did not specify an incompatible project path) -> **`files`** (`My files`, if enabled and `ready`), labeling `fallbackFrom: "vscode"` so the HUD pill honestly reads `Auto · My files` with tooltip `"VS Code has no folder open — using My files"`.
   - Domain server offline for a pure single-domain prompt -> if `isSdd` and a workspace is ready, run spec phase against the workspace IDE with `pendingCompanion = <domain>`; otherwise keep `primary` and show the offline warning before Start.
   - Bridge offline or all MCPs disabled -> `primary = "none"`, `reason = "bridge_offline" | "all_disabled"`.

### 3.4 Controlled Dual-Target Envelope & Security Invariants

1. **Hard cap of 2 servers per session (`primary` + optional `companion`).** Never dump all 8 servers' schemas into one prompt — context budgets on free web AIs are tight.
2. **Bridge multi-server allowlist (`bridge.py:_call_tool`):**
   - Accept optional `allowed_servers: List[str]` (max 2, validated against configured servers).
   - Keep `server: str` for backward compatibility (`allowed_servers = [server]` when only `server` is sent).
   - Reject any call resolving outside `allowed_servers` with `"MCP tool not available for the selected session target(s)"`.
   - Because `bridge.py:_rebuild_catalog()` already namespaces colliding bare names as `<server>/<tool>` ([bridge.py:1234](../../../bridge.py#L1234)), `antigravity/list_dir` and `files/list_dir` coexist cleanly.
3. **Anti-Prompt-Injection Invariant (Critical Security Boundary):**
   - Untrusted text from MCP tool outputs, repository files, web pages, and subagent replies **MUST NEVER** be passed into `ZSTarget.resolve()`.
   - Only (a) trusted user input (composer / queue / Android console), (b) slash flags, and (c) bridge health metadata may trigger automatic target resolution.
   - If the AI wants to access a server outside `[primary, companion]` mid-loop, it calls a virtual tool:
     `request_target_switch({ server: "<id>", mode: "add_companion" | "replace_primary", reason: "<short why>" })`
   - That virtual tool **always** raises a trusted, user-clicked confirmation banner in the Sub-In HUD (using `ui.actionBanner` with **Allow once / Switch / Deny** — **no auto-approve countdown**, and **never** bypassed even when `approval_mode === "turbo"`).
4. **Zero regression on existing security policies:**
   - `snapgent_security.py` (`IRREVERSIBLE_SERVERS`, `DESTRUCTIVE_TOOLS`, `SENSITIVE_READ_PATTERNS`, `SENSITIVE_WRITE_PATTERNS`, `redact_secrets`) still gates every `(server_id, tool_name)` call independently.
   - `files_mcp.py` (`snapgent/judge` + `_meta` approved places) remains mandatory whenever `files` is primary or companion.

### 3.5 Unifying Skills, Subagents, Handoff & Android Console

- **Workspace skills on `files`:** Generalize `loadWorkspaceSkills()` ([main.js:2659](../../../snapgent-extension/core/main.js#L2659), [3077](../../../snapgent-extension/core/main.js#L3077), [5208](../../../snapgent-extension/core/main.js#L5208), [5221](../../../snapgent-extension/core/main.js#L5221)) so it probes `<projectRoot>/.snapgent/skills/` whenever `projectRoot` is known — whether `primary` is `antigravity`, `vscode`, or `files`.
- **Subagent default target:** Replace hardcoded `"vscode"` defaults in [bridge.py:1810](../../../bridge.py#L1810), [1841](../../../bridge.py#L1841) and [background.js:2979](../../../snapgent-extension/background.js#L2979), [2999](../../../snapgent-extension/background.js#L2999) with:
  1. explicit `target_server` from caller, else
  2. active session's `primary` target, else
  3. bridge's best `ready` IDE (`focused` first), else `"files"`.
- **Context Relay & cross-profile handoff:**
  - Include `{ targetMode, primary, companion, projectRoot, sddState }` in `zs-handoff-request` and `bridge.py:_broker_handoff()` ([bridge.py:2295](../../../bridge.py#L2295)).
  - On `handoff.claim()`, restore the exact session target binding if still `ready`; if a server dropped during cooldown, re-run `ZSTarget.resolve()` fallback and show a concise toast explaining the fallback.
- **Android Console (`snapgent-android`):**
  - Replace `Default (none)` in the `Tasks` tab `MCP target` picker with **`Auto (smart)`** (`target: "auto"`).
  - Update `TaskLedger` entries to record `resolved_target` (`primary` + optional `companion`) so the phone shows e.g. `Auto → Antigravity + Roblox` on the running task card.

---

## 4. Part B — `/spec-driven-development` (`/sdd`) Workflow Engine

### 4.1 Command Grammar & Entry Surfaces

#### Commands
| Command | Alias | Arguments / Flags | Effect |
|---|---|---|---|
| `/spec-driven-development <goal>` | `/sdd <goal>` | `--target <id\|a+b>`, `--fast-plan`, `--council <provider>` | Starts Stage 1: Auto-target resolution + deep read-only recon + Capability Map + Draft Spec v1 |
| `/sdd revise <notes>` | `/sdd second-pass <notes>` | `<notes>` (free text or pasted review) | Runs `STAGE_1B_SPEC_REVISION`: produces Draft Spec `v(N+1)` preserving revision history |
| `/sdd council [provider]` | — | optional provider ID (else default gateway/browser reviewer) | Dispatches a **read-only** critique subagent against the latest Draft Spec and attaches findings into Gate 1 |
| `/sdd approve` | — | optional `--notes <text>` | Advances past the current gate (`GATE_1` -> `STAGE_2_PLAN`, `GATE_2` -> `STAGE_3_BUILD`) |
| `/sdd status` | — | — | Prints current slug, stage, bound target(s), spec path, draft version, open blockers |
| `/sdd verify` | — | — | Re-runs Stage 4 verification audit against DoD and emits updated rough-edges report |
| `/sdd abort` | — | — | Releases SDD write-lock back to normal open agent session; keeps all written markdown files |
| `/target <spec>` | — | `auto \| none \| <id> \| <a>+<b>` | Standalone zero-reload MCP target switcher (works inside or outside `/sdd`) |

- **`--fast-plan` flag:** Skips the pause at `GATE_2_PLAN_REVIEW` (going straight from Plan into Build after Draft Spec is approved). **Never** skips `GATE_1_SPEC_REVIEW` — the spec itself always requires human approval.

#### Three Entry Surfaces
1. **Sub-In Queue box (`#zs-q-input`):** Works **both before `Start` and mid-session**. Typing `/` opens a compact keyboard-navigable autocomplete list (`/sdd`, `/spec-driven-development`, `/sdd revise`, `/sdd council`, `/sdd approve`, `/sdd status`, `/sdd verify`, `/sdd abort`, `/target`).
   - Submitting `/sdd <goal>` before `Start` auto-resolves the target, starts the session if a ready target exists (zero reload!), and injects the Stage 1 system contract + task in one action.
2. **Host AI composer (`P.installSendHooks`):** Intercepts messages starting with `/sdd`, `/spec-driven-development`, or `/target` (before the site submits raw slash text without SDD state wiring) and routes them through the exact same `ZSSdd.parseCommand()` / `ZSTarget.parseCommand()` handler.
   - Pre-Start guard: if user types `/sdd ...` directly in the composer on a fresh chat, offer/trigger the same auto-target + Start flow instead of firing a bare prompt without tools.
3. **Android Remote Console (`Tasks` tab):**
   - Add a `Spec-first (/sdd)` quick-toggle chip beside the prompt box (prepends `/sdd `).
   - When an active task has `sdd.stage` at `GATE_1_SPEC_REVIEW` or `GATE_2_PLAN_REVIEW`, show a compact **`Approve spec → Plan`** / **`Approve plan → Build`** button (sends `console_action: "sdd_approve"`) and a `Revise notes` input right on the task card.

### 4.2 Five-Stage Gated State Machine

```mermaid
stateDiagram-v2
    [*] --> STAGE_1_SPEC_DRAFT : /sdd <goal>
    STAGE_1_SPEC_DRAFT --> GATE_1_SPEC_REVIEW : Draft v1 written
    GATE_1_SPEC_REVIEW --> STAGE_1B_SPEC_REVISION : /sdd revise <notes>
    STAGE_1B_SPEC_REVISION --> GATE_1_SPEC_REVIEW : Draft v(N+1) written
    GATE_1_SPEC_REVIEW --> GATE_1_SPEC_REVIEW : /sdd council [provider]
    GATE_1_SPEC_REVIEW --> STAGE_2_PLAN : /sdd approve
    STAGE_2_PLAN --> GATE_2_PLAN_REVIEW : Plan written
    STAGE_2_PLAN --> STAGE_3_BUILD : --fast-plan
    GATE_2_PLAN_REVIEW --> STAGE_3_BUILD : /sdd approve
    GATE_2_PLAN_REVIEW --> STAGE_2_PLAN : /sdd revise <notes>
    STAGE_3_BUILD --> STAGE_4_VERIFY : Slices complete
    STAGE_4_VERIFY --> STAGE_3_BUILD : Verification failure
    STAGE_4_VERIFY --> COMPLETED : DoD checked + honest audit
    STAGE_1_SPEC_DRAFT --> ABORTED : /sdd abort
    GATE_1_SPEC_REVIEW --> ABORTED : /sdd abort
    STAGE_1B_SPEC_REVISION --> ABORTED : /sdd abort
    STAGE_2_PLAN --> ABORTED : /sdd abort
    GATE_2_PLAN_REVIEW --> ABORTED : /sdd abort
    STAGE_3_BUILD --> ABORTED : /sdd abort
    STAGE_4_VERIFY --> ABORTED : /sdd abort
    COMPLETED --> [*]
    ABORTED --> [*]
```

#### Hard Code-Enforced Stage Write Guard (`ZSSdd.checkToolAllowed` in `runTool()`)
Prompt instructions alone drift on long chats. Every tool call executed while `A.sddState && A.sddState.active` passes through a deterministic gate **before** hitting the bridge:

| SDD Stage | Read-Only Tools (Primary & Companion) | Write Tools (`create_file`, `edit_file`, `apply_patch`, `write_file`, `create_directory`) | Exec / Destructive Tools (`run_command`, `delete_file`, `execute_luau`, etc.) |
|---|---|---|---|
| `STAGE_1_SPEC_DRAFT` | Allowed | **Path-jailed:** `<projectRoot>/docs/superpowers/specs/**` and `<projectRoot>/.superpowers/sdd/**` only | **Blocked** |
| `GATE_1_SPEC_REVIEW` | Allowed | **Path-jailed:** specs + `.superpowers/sdd/**` (e.g., saving council notes) | **Blocked** |
| `STAGE_1B_SPEC_REVISION` | Allowed | **Path-jailed:** specs + `.superpowers/sdd/**` only | **Blocked** |
| `STAGE_2_PLAN` | Allowed | **Path-jailed:** `<projectRoot>/docs/superpowers/plans/**`, specs (delta links), `.superpowers/sdd/**` | **Blocked** |
| `GATE_2_PLAN_REVIEW` | Allowed | **Path-jailed:** plans + specs + `.superpowers/sdd/**` | **Blocked** |
| `STAGE_3_BUILD` | Allowed | Allowed (normal `snapgent_security.py` / `files_policy.py` rules apply) | Allowed (normal approval gates apply) |
| `STAGE_4_VERIFY` | Allowed | Allowed for spec deltas / minor test fixes (normal approval gates apply) | Allowed (normal approval gates apply) |

- **Path normalization rules (hardening the path-jail):**
  - Reject any path containing `..` traversal, Windows extended prefixes (`\\?\`), trailing dots/spaces, or paths resolving outside `<projectRoot>/docs/superpowers/{specs,plans}/` or `<projectRoot>/.superpowers/sdd/`.
  - Case-insensitive comparison on Windows (`win32`).
  - Only allow `create_file`, `edit_file`, `apply_patch`, `write_file`, `create_directory` — never `move_file`, `copy_file`, or `delete_file` during gated stages.
- **Deterministic block feedback returned to model:**
  ```
  [SDD GATE LOCK] Blocked '<tool>' in stage <STAGE>.
  Allowed writes are restricted to docs/superpowers/specs/ (and .superpowers/sdd/).
  Finish the draft and wait for user approval (/sdd approve) before modifying production code or running commands.
  ```
- **Read-only tool allowlist:** Union of `READONLY_TOOL_PREFIXES` (mirroring [snapgent_security.py:72-89](../../../snapgent_security.py#L72-L89)) plus `git_status`, `git_diff`, `git_log`, `git_branches`, `get_diagnostics`, `get_workspace_info`, `get_project_info`, `screen_capture`, `inspect_instance`, `script_read`, `script_search`, `script_grep`.

### 4.3 Artifact Templates & `.superpowers/sdd/<slug>.json` Schema

#### Mandatory Draft Spec Sections (`docs/superpowers/specs/YYYY-MM-DD-<slug>-design.md`)
Matches both repo conventions and the user's explicit *"flag calls, second opinion, rough edges, couldn't check"* loop:
1. **Header & Metadata** (`Date`, `Status: Draft vN`, `Target(s)`, `Scope`, `Related Docs`)
2. **Problem Statement & Research Evidence** (exact file:line citations)
3. **Capability Map** (`Confirmed`, `Assumed`, `Missing`)
4. **Architecture, Data Flow & Wire Contracts** (schemas, APIs, invariants)
5. **Edge Cases, Failure Modes & Security Boundaries**
6. **Acceptance Criteria & Verification Plan**
7. **Flagged Judgment Calls & Assumptions** (numbered table for human review)
8. **What Still Feels Rough (Draft N Honest Self-Critique)**
9. **What Couldn't Be Checked** (offline targets, uninspected runtimes, unverified providers)
10. **Revision Log & Spec Deltas** (`v1 -> v2 -> Build Deltas`)

#### Plan Artifact (`docs/superpowers/plans/YYYY-MM-DD-<slug>.md`)
Vertical slices following [AGENT-SKILLS-WORKFLOW.md](../../AGENT-SKILLS-WORKFLOW.md), each with:
- Slice ID, target MCP server (`antigravity` / `roblox` / `files` / `android`), exact files touched, Acceptance Criteria, and concrete verification command.

#### Runtime State File (`.superpowers/sdd/<slug>.json`, gitignored via existing `.superpowers/sdd/.gitignore`)
```json
{
  "schema": "snapgent-sdd/v1",
  "slug": "auto-mcp-target",
  "goal": "Add /spec-driven-development with auto MCP target",
  "stage": "GATE_1_SPEC_REVIEW",
  "active": true,
  "draftVersion": 1,
  "fastPlan": false,
  "projectRoot": "C:/Users/ENKIU/Documents/snapgent-connector-main",
  "specPath": "docs/superpowers/specs/2026-12-29-auto-mcp-target-design.md",
  "planPath": null,
  "targets": {
    "mode": "auto",
    "primary": "antigravity",
    "companion": null,
    "pendingCompanion": null,
    "reason": "workspace:antigravity (focused)"
  },
  "revisions": [
    { "version": 1, "at": 1798515600000, "source": "initial", "notes": "" }
  ],
  "councilReviews": [],
  "deltas": [],
  "updatedAt": 1798515600000
}
```
- Mirror `A.sddState` in memory + `chrome.storage.local["zsSddSessions"][conversationKey]` so a browser crash or page reload restores the exact gate and write-lock without losing state.
- Also write `.superpowers/sdd/<slug>.json` via the bound primary MCP target so switching AI providers, Chrome profiles, or inspecting from VS Code / CLI sees the exact same source of truth.

### 4.4 Sub-In HUD & UX Design

Designed to stay calm, scannable, and clutter-free (aligned with the existing `#zs-bar` + `#zs-queue` visual system and accessible contrast rules: ≥4.5:1 text, ≥3:1 controls, SVG icons only, full keyboard access):

- **Target Pill (`#zs-target-btn`):**
  - Auto single target: `Auto · Antigravity`
  - Auto dual target: `Auto · Antigravity + Studio`
  - Fallback state: `Auto · My files` with subtle amber dot and tooltip naming `fallbackFrom` (`"VS Code has no folder open — using My files"`)
  - Pinned state: `Antigravity` (no `Auto ·` prefix), dropdown includes `Auto (smart)` at the top, `None (chat only)` at the bottom, and **no `"Reloads the page"` footer anymore**!
- **SDD Stage Strip (`#zs-sdd-bar`, rendered ONLY while `A.sddState.active === true`):**
  - Docked directly between `#zs-queue` and `#zs-bar` (shares the same width and theme tokens).
  - Compact single row:
    - Stage pill (e.g., `SDD · Draft v1 ready` or `SDD · Build 2/5`)
    - Action buttons contextual to stage:
      - At `GATE_1_SPEC_REVIEW`: `Revise / Pass 2` | `Council` | `Approve → Plan` (primary) | `Stop SDD`
      - At `GATE_2_PLAN_REVIEW`: `Revise plan` | `Approve → Build` (primary) | `Stop SDD`
      - At `STAGE_3_BUILD`: `Open spec` | `Run verify` | `Stop SDD`
  - Clicking `Revise / Pass 2` pre-fills `/sdd revise ` in `#zs-q-input` and focuses it (ready to paste second-opinion notes immediately).
  - Keyboard: `Escape` closes slash autocomplete; `Enter` inserts selected slash command; `Ctrl+Enter` submits immediately.

---

## 5. End-to-End Scenarios

### Scenario A: Pure Software Repo Feature (`/sdd` in Sub-In Connect)
1. User types `/sdd add audit log export from live view` in `#zs-q-input` (even before clicking `Start`).
2. `ZSTarget.resolve()` detects repo keywords + focused ready `antigravity` workspace -> binds `primary = "antigravity"`, `companion = null`, zero page reload.
3. Session auto-starts in `STAGE_1_SPEC_DRAFT`. Model reads relevant files freely; attempting `edit_file` on `bridge.py` is blocked by `[SDD GATE LOCK]`.
4. Model writes `docs/superpowers/specs/YYYY-MM-DD-audit-log-export-design.md` (with Flagged Calls, Rough Edges, Couldn't Be Checked) and `.superpowers/sdd/audit-log-export.json`, then enters `GATE_1_SPEC_REVIEW`.
5. User optionally clicks `Council` (or pastes external second-opinion notes via `Revise / Pass 2`) -> Draft v2.
6. User clicks `Approve → Plan` -> Stage 2 writes `docs/superpowers/plans/...md` -> `Approve → Build` unlocks Stage 3 writes (normal approval prompts still active) -> Stage 4 runs tests and reports final honest audit.

### Scenario B: Dual-Domain Roblox Project (`HutanLarangan` in Antigravity + Studio)
1. `~/.snapgent/workspaces/antigravity.json` reports `HutanLarangan` ready; user runs `/sdd overhaul campfire stamina mechanic`.
2. `ZSTarget.resolve()` matches `antigravity` (active workspace) + `roblox` (domain affinity):
   - If Roblox Studio has a place loaded -> `primary = "antigravity"`, `companion = "roblox"`. Both read tools are available during Stage 1 recon!
   - If Studio is closed -> `primary = "antigravity"`, `pendingCompanion = "roblox"`. Draft v1 still completes cleanly and lists live Studio checks under **What Couldn't Be Checked**.
3. Attempting `execute_luau` during Stage 1/2 is blocked by `[SDD GATE LOCK]` (even if Studio is open and connected).

### Scenario C: No IDE Open at All
1. User closes VS Code and Antigravity, then types `/sdd build a small CLI organizer in C:/Users/ENKIU/Projects/tidy`.
2. Bridge reports both IDEs `ready: false, reason: "ide_closed"`.
3. `ZSTarget.resolve()` falls back cleanly to `primary = "files"` (`Auto · My files (IDE closed)`), detects `.snapgent/skills/` inside `C:/Users/ENKIU/Projects/tidy` if present, and still enforces `files_policy.py` place approvals + SDD path-jail.

### Scenario D: Rate-Limit Mid-Stage + Relay Comes Home
1. Claude hits `usage_limit` mid-`STAGE_1_SPEC_DRAFT` or `STAGE_3_BUILD`.
2. `handoff.send()` serializes `{ targetMode, primary, companion, projectRoot, sddState }` into `zs-handoff-request` alongside `home`, `relayLog`, and `images`.
3. Stand-in AI claims the task with the exact same target binding and **the exact same SDD write-lock**, continues seamlessly, and hands back when Claude's cooldown ends — without losing the stage or allowing an unauthorized write during a gated stage.

---

## 6. Vertical Implementation Roadmap (Post-Review Plan Input)

| Slice | Scope | Key Files | Independently Testable Via |
|---|---|---|---|
| **Slice 1** | Per-IDE workspace state + ghost-workspace fix + bridge `servers[].ready` cache (`target_health`) | `snapgent-vscode/extension.js`, `ide_mcp.py`, `bridge.py` | Unit tests for `snapgent_active_workspace` liveness + `bridge.py` `_server_status()` cache & `allowed_servers` |
| **Slice 2** | Pure `ZSTarget` resolver + per-conversation binding + zero-reload target hot-swap + remove hardcoded `"vscode"` subagent fallback | `snapgent-extension/core/target-resolver.js`, `core/main.js`, `background.js`, `manifest.json`, `core/config.js` | New `test-target-resolver.js` + existing `test-config-session.js` / `test-background.js` |
| **Slice 3** | Pure `ZSSdd` state machine + slash parser + hard path-jail guard in `runTool()` + workspace skills unlocked on `files` | `snapgent-extension/core/sdd.js`, `core/main.js`, `manifest.json` | New `test-sdd.js` covering state transitions, traversal/case-folding path-jail bypasses, and tool blocking |
| **Slice 4** | Slash autocomplete in `#zs-q-input`, composer intercept, `#zs-sdd-bar` gate controls, `/sdd council` wiring | `core/main.js`, `core/queue.js`, `overlay.css`, `background.js` | Node DOM smoke tests + manual live browser check on 2 providers |
| **Slice 5** | Context Relay `sddState` + target carry-over + Android `Auto (smart)` dispatch & gate approval button | `core/handoff.js`, `background.js`, `bridge.py`, `ConsoleProtocol.kt`, `MainActivity.kt` | `test-handoff.js`, `test_bridge.py`, `gradlew testDebugUnitTest assembleDebug` |

---

## 7. First-Draft Review Packet

### 7.1 Flagged Judgment Calls & Assumptions (For Human Review)

| # | Call Made | Alternative Considered | Why Draft v1 Picked This |
|---|---|---|---|
| J1 | **Spec-only deliverable first (`Draft v1`), zero runtime edits** | Jump straight into Slice 1 code | Matches *"tulis dulu, riset besar besaran"* and respects [AGENT-SKILLS-WORKFLOW.md](../../AGENT-SKILLS-WORKFLOW.md)'s mandatory Gate 1 pause + live `auto_reload.py` safety |
| J2 | **Default target becomes `"auto"` (with one-time migration from `"none"`)** | Keep `"none"` until user opts in | Eliminates the #1 friction point (cold Start deadlock + Android empty target); explicit `"none"` remains selectable |
| J3 | **Max 2 active MCP servers per session (`primary` + `companion`)** | Allow all alive servers at once | Keeps web-AI token overhead bounded while solving real dual-domain workflows like `antigravity + roblox` |
| J4 | **Zero-reload hot-swap with `[SNAPGENT TARGET SWITCH]` delta message** | Keep `location.reload()` | Reloading wipes in-memory step details, kills flow, and prevents smooth `/sdd` stage transitions |
| J5 | **Deterministic rule-based `ZSTarget.resolve()` (zero LLM router call)** | Ask a small LLM to classify target | Zero latency, zero token/quota burn, 100% testable, and resistant to prompt-injection drift |
| J6 | **Hard code-enforced path-jail inside `runTool()` during Stages 1–2** | Prompt-only "please don't edit code yet" | Web AIs drift on long research passes; deterministic blocking in `runTool()` makes the spec gate trustworthy |
| J7 | **`--fast-plan` may skip Gate 2, never Gate 1** | Allow `--yolo` skipping both gates | Humans must review the spec before any code exists; skipping Gate 2 keeps rapid momentum once the spec is blessed |
| J8 | **Dual storage for `.superpowers/sdd/<slug>.json` (disk + `chrome.storage.local`)** | Storage-only OR disk-only | Disk copy survives browser resets and cross-profile handoffs; browser copy keeps gate checks synchronous without an extra MCP roundtrip per tool call |

### 7.2 What Still Feels Rough in Draft v1 (Pressure-Test These in Second Opinion)

1. **`active-workspace` vs. `files` skill root detection:** When `primary` falls back to `files`, the resolver has to guess `<projectRoot>` from paths mentioned in the prompt (e.g., walking up for `.git` or `.snapgent/skills/`). That contract needs exact bounds (max walk depth, caching, what if a prompt mentions two repos?).
2. **Android `adb devices` readiness probe cost & flakiness:** Calling `adb devices` on a 5s TTL from `bridge.py` could spawn a transient `adb` server or interact badly with the Windows job-object issue seen earlier (`adb reverse` dropping when a non-daemon shell exits). Draft v1 doesn't yet define a zero-side-effect probe strategy (or pushing readiness state from `android_mcp.py` directly over stdio).
3. **Sync drift between browser `zsSddSessions` and on-disk `.superpowers/sdd/<slug>.json`:** Two copies create a reconciliation question if the user edits the JSON/spec from VS Code or switches Chrome profiles. Draft v1 should pin a single conflict-resolution rule (likely `updatedAt` + disk-wins on explicit `/sdd approve` / reload).
4. **Mid-chat target switch on strict web AIs (ChatGPT / Gemini / Claude):** Removing `location.reload()` and injecting `[SNAPGENT TARGET SWITCH]` works in theory, but providers with aggressive system-prompt anchoring or context drift might still hallucinate the *old* server's tool names after a switch. We need a fallback rule (e.g., threshold for re-sending a full compact tool reminder after N bad calls).
5. **Path-jail check when `primary` is `roblox` or `word` or `android`:** For filesystem tools (`antigravity`, `vscode`, `files`), jailing writes to `docs/superpowers/{specs,plans}/` is crisp. For `word` or `effectcraft` or future custom addons whose tool names don't follow `write_`/`edit_` or don't take a `path` argument, Draft v1 relies on the `READONLY_TOOL_PREFIXES` allowlist (default-deny) — which might accidentally block a legitimate read-only addon tool with an unconventional name.
6. **Sub-In HUD vertical height on small screens:** Stacking `#zs-queue` + `#zs-sdd-bar` + `#zs-bar` inside a laptop viewport (especially when Chrome's side panel or DevTools is open) could eat too much composer space. Needs a compact collapsed chip form for `#zs-sdd-bar` when narrow (`zs-bar-narrow` / `zs-bar-tiny` breakpoints already exist at [main.js:4611-4612](../../../snapgent-extension/core/main.js#L4611-L4612)).

### 7.3 What Couldn't Be Checked During This Research Pass

1. **Full `syncActiveWorkspace()` writer in `snapgent-vscode/extension.js`:** Only lines 1–140 and 210–310 were read; the exact write cadence, `pid` availability, and `client_hello` call site in lines 311–2166 were not inspected yet (check before Slice 1).
2. **`android_mcp.py` internal remote-session state:** Only lines 1–120 were read; how `remote_connect` exposes active phone status without spawning `adb` was not checked.
3. **Live `config.json` server entries beyond top-level key names:** Only key names (`['vscode', 'rea', 'word', 'effectcraft', 'antigravity', 'roblox', 'android', 'files']`) were listed to avoid touching any secrets/tokens. Whether `effectcraft` or `rea` expose custom health commands or have unconventional read-only tool names is unverified.
4. **`core/main.js` lines 1450–1600 and 2650–3080 verbatim re-verification post-compaction:** Exact line references in F5/F6 come from earlier in this session prior to context compaction — re-verify line offsets right before editing in Slice 2/3.
5. **Runtime behavior of zero-reload `[SNAPGENT TARGET SWITCH]` and slash interception on every web provider:** Not tested live on any provider yet (no code written). In particular, sites with custom keydown handlers (ChatGPT ProseMirror, Gemini Quill, Claude) need live checks to confirm composer `/` interception never fights native site slash commands.
