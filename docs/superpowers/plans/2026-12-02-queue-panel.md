# Queue Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the message queue into a themed panel stacked right above the Sub-In bar on every site, visible from the start, with edit / move up / remove / clear and a Send now action that injects the message into the agent's next step.

**Architecture:** Queue state moves out of `core/main.js` into a pure module `core/queue.js` (global `ZSQueue`, Node-testable like `core/handoff.js`). `core/main.js` keeps a thin `ui.queue` facade over it, injects urgent messages into the next feedback the loop sends, and renders a class-styled panel positioned every frame from the bar's rect.

**Tech Stack:** Manifest V3 content scripts, plain JS (no build), CSS in `overlay.css`, Node test scripts with no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-queue-panel-design.md`

## Global Constraints

- Max 10 queued items (unchanged).
- Injection copy, verbatim: `\n\n[Message from the user, sent while you were working. Read it and adjust your plan:]\n<text>`
- Keys in the queue input: Enter = Queue, Ctrl+Enter (or Cmd+Enter) = Send now, Shift+Enter = new line. keydown/keyup/keypress never reach the site.
- Before Start: Send now disabled with title `Press Start first`; queued items go out in order once Start finishes.
- An urgent item shows the label `sending with the next step…`.
- Hide/show (added by the user 2026-12-02): a toggle in the panel header collapses the panel to its header line only (`Queue · N`, plus the urgent/paused state) and expands it again. The choice persists in `chrome.storage.local` key `zsQueueCollapsed`. Queued items keep sending while collapsed.
- Urgent (Send now) items bypass the pause; other items are sent only after a clean finish (today's rule).
- Never in subagent or Context Relay helper tabs (`A.subagent`).
- Panel: same left and width as `#zs-bar`, bottom edge 6px above the bar (above `#zs-unstable` when it shows); hidden when the bar is hidden (HUD collapsed, captcha, modal); list scrolls after 4 items.
- Theme: mint-on-ink (`#0b1020` ink, `#34d399` mint, `#04120c` text on mint, `#e8eef9` text, `#94a3bf` muted); light variant under `html.zs-light` (`#ffffff` surface, `#0b1020` text, `#047857` accent, `#ffffff` text on accent). No inline `style.cssText` in the queue code.
- Every edited file keeps its line endings (`overlay.css`, `test-hud.js` are CRLF; `core/main.js` is LF).

## Review Focus

1. **Chat switch.** A message queued (or marked Send now) in chat A must never be sent or injected in chat B; it is dropped. → `test-queue.js` "urgent item from another chat is dropped, not injected".
2. **Send now while the agent writes its final answer, then the user presses Stop.** The urgent item must still go out first after the loop ends, even though the queue is paused. → `test-queue.js` "flush sends urgent items even when paused or not clean".
3. **Long pasted message (thousands of chars) injected into a big tool result.** Gemini truncates head+tail; the note must sit at the very end so it survives. → `test-queue.js` "note is appended after withSysResend".
4. **Typing Enter in the queue box.** Must queue, not submit the site's composer or fire a site hotkey. → `test-queue.js` "queue input stops key events at the panel".
5. **Start fails ("Start did not complete").** Items queued before Start must stay queued, not be typed into a chat with no session. → `test-queue.js` "flush is still gated on A.started".

---

### Task 1: `ZSQueue` state module

**Files:**
- Create: `snapgent-extension/core/queue.js`
- Create: `snapgent-extension/test-queue.js`
- Modify: `snapgent-extension/manifest.json` (all 14 `content_scripts[].js` lists: add `"core/queue.js"` right after `"core/handoff.js"`)
- Modify: `snapgent-extension/README.md` (Layout block: `core/queue.js`; Tests table: `test-queue.js`)

**Interfaces:**
- Produces:
  - `ZSQueue.create({ max = 10 } = {}) -> Queue`
  - `ZSQueue.injectNote(texts: string[]) -> string` (one block per text, each block exactly the Global Constraints copy, concatenated)
  - `Queue.add(text: string, key: string) -> Item | null` (trims; null when empty or full)
  - `Queue.edit(id: number, text: string) -> boolean` (empty after trim removes the item)
  - `Queue.moveUp(id) -> boolean`, `Queue.remove(id) -> boolean`, `Queue.clear() -> void`
  - `Queue.sendNow(id) -> Item | null` (sets `urgent: true`, moves it to index 0 ahead of non-urgent items, behind earlier urgent ones)
  - `Queue.takeUrgent(key: string) -> string[]` (removes all urgent items; returns texts whose `key` is `""` or `=== key`; others are dropped)
  - `Queue.shift(key: string, { urgentOnly = false } = {}) -> string` (drops leading items from another chat; with `urgentOnly`, returns `""` unless the next same-chat item is urgent)
  - `Queue.hasUrgent(key) -> boolean`, `Queue.list() -> Item[]` (copies), `Queue.size() -> number`
  - `Queue.pause()`, `Queue.resume()`, `Queue.isPaused() -> boolean`
  - `Queue.onChange(fn: () => void) -> void` (called after every mutation)
  - `Item = { id: number, text: string, key: string, urgent: boolean }`
  - Module footer like `core/handoff.js`: `if (typeof module !== "undefined" && module.exports) module.exports = ZSQueue;`

- [ ] **Step 1: Write the failing tests** in `test-queue.js` (same `ok(name, cond)` harness as `test-handoff.js`, `const Q = require("./core/queue.js")`):
  - "add trims and ignores blank": `q.add("  hi  ","k").text === "hi"`, `q.add("   ","k") === null`
  - "max 10": 10 adds succeed, 11th returns `null`
  - "edit replaces text, empty edit removes": after `edit(id,"x")` text is `"x"`; `edit(id," ")` → `size()` drops by 1
  - "moveUp swaps with previous; first item stays": order checks on ids
  - "sendNow marks urgent and moves ahead of non-urgent, behind earlier urgent"
  - "shift drops items from another chat": items keys `["a","b"]`, `shift("b") === <b text>`, `size() === 0`
  - "shift urgentOnly returns empty for a non-urgent head"
  - "urgent item from another chat is dropped, not injected": urgent with key `"a"`, `takeUrgent("b")` → `[]` and `size() === 0`
  - "takeUrgent keeps non-urgent items in order"
  - "injectNote copy": `Q.injectNote(["fix it"]) === "\n\n[Message from the user, sent while you were working. Read it and adjust your plan:]\nfix it"`; two texts → two blocks
  - "onChange fires on add, edit, remove, clear, sendNow, takeUrgent, shift"
  - "manifest loads core/queue.js before core/main.js in every content script": parse `manifest.json`, every `content_scripts[].js` containing `core/main.js` has `core/queue.js` at a lower index

- [ ] **Step 2: Run** `node snapgent-extension/test-queue.js` — expected: throws `Cannot find module './core/queue.js'`.

- [ ] **Step 3: Implement `core/queue.js`** (IIFE returning `{ create, injectNote }`, SPDX header like `core/handoff.js`, ids from a module counter), then wire `manifest.json` and the README.

- [ ] **Step 4: Run** `node snapgent-extension/test-queue.js` — expected: all PASS, exit 0. Run all suites: `for f in snapgent-extension/test-*.js; do node "$f" >/dev/null || echo "FAIL $f"; done` — expected: no output.

- [ ] **Step 5: Commit** `feat(queue): ZSQueue state module with edit, move, Send now and injection note`

### Task 2: Loop wiring (injection and flush rules)

**Files:**
- Modify: `snapgent-extension/core/main.js` — `A` init (~line 280), `queueMaybeFlush` (~1810), `agentLoop` sends (~2015 parse error, ~2042 multi-tool, ~2194 tool result), `startSession` finally (~3049), `queueApi` (~5783)
- Test: `snapgent-extension/test-queue.js` (source-level section on `core/main.js`)

**Interfaces:**
- Consumes: `ZSQueue.create`, `ZSQueue.injectNote`, `Queue.*` from Task 1.
- Produces (`ui.queue` facade, all keyed by `P.conversationKey()` internally): `add(text) -> Item|null`, `shift({ urgentOnly }) -> string`, `takeUrgent() -> string[]`, `hasUrgent() -> boolean`, `sendNow(id) -> void`, `pause()`, `resume()`, `size()`, `isPaused()`, `state: Queue` (for Task 3's renderer).
- Produces: `function withUserNotes(text: string) -> string` in `core/main.js`, next to `withSysResend`.

- [ ] **Step 1: Write the failing source-level tests** (read `core/main.js` as text):
  - "queueClean starts true": `A` literal contains `queueClean: true`
  - "withUserNotes skips subagents and appends ZSQueue.injectNote": function body has `A.subagent` early return and `ZSQueue.injectNote(`
  - "note is appended after withSysResend": `toSend = withSysResend(toSend);` followed (within the same block, before `submitAndGetBase(toSend, images)`) by `toSend = withUserNotes(toSend);`
  - "parse-error and multi-tool feedback carry user notes": both `submitAndGetBase(withUserNotes(ZS.FEEDBACK.parseError(` and `submitAndGetBase(withUserNotes(ZS.FEEDBACK.multiTool(` present
  - "flush sends urgent items even when paused or not clean": `queueMaybeFlush` uses `shift({ urgentOnly:` driven by `isPaused()` / `!A.queueClean`, and no longer returns early on `isPaused()` alone
  - "flush is still gated on A.started": the guard line keeps `!A.started`
  - "Start finishing flushes items queued before Start": `startSession` finally block calls `queueMaybeFlush`
  - "sendNow flushes at once when idle": facade `sendNow` calls `queueMaybeFlush` when `A.started && !A.running && !A.starting`

- [ ] **Step 2: Run** `node snapgent-extension/test-queue.js` — expected: the new source-level cases FAIL.

- [ ] **Step 3: Implement.** `queueApi` keeps its current DOM for now but stores items in `ZSQueue.create({ max: 10 })`; old `items` array goes. `queueMaybeFlush`: `const gated = ui.queue.isPaused() || !A.queueClean;` → if gated and `!ui.queue.hasUrgent()` keep today's behaviour (pause + `diag("queue.paused")` when not clean); otherwise `shift({ urgentOnly: gated })`. Add `diag("queue.inject", { count })` in `withUserNotes`.

- [ ] **Step 4: Run** all suites — expected: all PASS.

- [ ] **Step 5: Commit** `feat(queue): Send now injects into the agent's next step`

### Task 3: Panel UI, placement and theme

**Files:**
- Modify: `snapgent-extension/core/main.js` — `queueApi` DOM/render (~5783-5866), `placeBar` (~5211, call `placeQueue()` once per frame right after `if (!bar) return;`)
- Modify: `snapgent-extension/overlay.css` — new `#zs-queue` block + `html.zs-light #zs-queue` variant (CRLF)
- Modify: `CHANGELOG.md` (3.12.0 → `### Added`: queue panel line)
- Test: `snapgent-extension/test-queue.js` (source/CSS section)

**Interfaces:**
- Consumes: `ui.queue` facade and `Queue.onChange` from Task 2; `bar`, `unstableEl`, `hudHidden`, `root` in the UI closure.
- Produces: DOM ids/classes used by tests and live checks: `#zs-queue`, `.zs-q-head`, `.zs-q-count`, `.zs-q-clear`, `.zs-q-list`, `.zs-q-item`, `.zs-q-text`, `.zs-q-up`, `.zs-q-edit`, `.zs-q-now`, `.zs-q-del`, `.zs-q-urgent`, `#zs-q-input` (textarea), `.zs-q-add`, `.zs-q-send`, `.zs-q-hint`, `.zs-q-resume`; `function placeQueue()`.

- [ ] **Step 1: Write the failing tests:**
  - "panel is class-styled, no inline cssText": the `queueApi` source has no `.style.cssText`
  - "overlay.css styles #zs-queue with a light variant": `#zs-queue {` and `html.zs-light #zs-queue` present; `.zs-q-list` has `max-height` and `overflow-y: auto`
  - "queue input stops key events at the panel": handlers for `keydown`, `keyup`, `keypress` on `#zs-q-input` call `stopPropagation`; keydown maps `Enter` + (`ctrlKey` || `metaKey`) to Send now and plain `Enter` (no `shiftKey`) to add
  - "Send now is disabled before Start": render sets `.disabled = !A.started` on `.zs-q-send` / `.zs-q-now` and title `Press Start first`
  - "placeQueue follows the bar and hides with it": `placeQueue` reads `bar.getBoundingClientRect()`, hides on `hudHidden`, `bar.style.display === "none"` and `A.subagent`, accounts for `unstableEl`, and `placeBar` calls it
  - "panel shows before Start": the old `A.running || A.starting || items.length` visibility interval is gone
  - "panel can be hidden and shown, and remembers it": a `.zs-q-toggle` button flips a `zs-q-collapsed` class on `#zs-queue` and persists `zsQueueCollapsed` via `chrome.storage.local.set`; the value is read back with `chrome.storage.local.get`; overlay.css hides `.zs-q-list` and the input row under `#zs-queue.zs-q-collapsed`

- [ ] **Step 2: Run** `node snapgent-extension/test-queue.js` — expected: the new cases FAIL.

- [ ] **Step 3: Implement** the DOM (appended to `root`), render from `Queue.list()` on `onChange` plus a 600ms state tick (for `A.started`/paused changes), inline edit (click `.zs-q-text` or ✎ → textarea in place, Enter saves, Escape cancels), auto-growing input (cap ~5 lines), buttons with `aria-label`s, `placeQueue()` geometry per Global Constraints, CSS per Global Constraints.

- [ ] **Step 4: Run** all suites — expected: all PASS.

- [ ] **Step 5: Commit** `feat(queue): themed panel above the bar, edit/move/clear, visible from the start`

### Task 4: Live verification

**Files:** none in the repo (CDP scripts in the session scratchpad).

- [ ] **Step 1:** Reload the unpacked extension in a throwaway Chrome profile (scratchpad `shots/cdp.js`), open gemini.google.com and chatgpt.com logged out. Screenshot each with the panel before Start: panel sits directly above the bar, same width, nothing covered on the composer.
- [ ] **Step 2:** On chatgpt.com (logged-out Start works there): queue one item before Start, press Start, confirm `queue.send` in the diag log after `session.ready`.
- [ ] **Step 3:** During a tool-running loop, add an item and press Send now; confirm `queue.inject {"count":1}` and that the next user turn ends with the injection copy.
- [ ] **Step 4:** Toggle the HUD hide button: panel hides with the bar and returns with it. Check the light variant on a light-theme site.
- [ ] **Step 5:** If anything fails, fix it in the owning task's files with a test, re-run all suites, commit `fix(queue): …`.
