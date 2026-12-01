# Queue panel: restyle, Send now, always near the input

Short design (small change). Date: 2026-12-02.

## Intent

The message queue lets the user type the next instruction while the agent works.
Today it is a grey floating box pinned to the bottom centre of the screen, far
from the composer (on Gemini it covers "Gemini can make mistakes"), with inline
styles that ignore the extension theme. The user wants it:

1. restyled and more functional,
2. with a **Send now** action per message,
3. placed right next to the input box on every supported AI site,
4. visible from the start, before the session is started.

## Decided with the user

- **Send now = inject.** While the agent works, the message rides along with the
  next message the extension sends (tool result, parse-error or multi-tool
  feedback), clearly marked as a user message. The agent reads it on its next
  step and keeps its progress. If the agent is writing a final answer (no more
  tool calls), the message is sent as soon as that turn ends, ahead of the rest
  of the queue.
- The panel is shown from the start, not only while the agent runs.

## Approaches considered

- **A. Separate panel stacked directly above the Sub-In bar (picked).** One
  `position:fixed` panel in `#zs-root`, placed every frame from the bar's rect
  (or the composer's rect when the bar is hidden). Works the same in all three
  bar modes (inline mount, anchored, floating) on all 14 sites, and never
  touches the site's DOM.
- B. Queue as a second row inside `#zs-bar`. Most integrated look, but on
  inline-mount sites (Gemini, ChatGPT, DeepSeek…) our input would live inside the
  site's framework tree, and the transparent "inside the input box" bar mode
  would grow tall. Rejected.
- C. Keep the bottom-centre position, restyle only. Does not meet "near the
  input". Rejected.

## Design

```
 ┌ Queue · 2                                   Clear ┐
 │ 1  Also add tests for the parser     ↑  ✎  ➤  ✕  │
 │ 2  Then update the README            ↑  ✎  ➤  ✕  │
 │ [ Message for the agent…           ] [Queue] [➤ Send now] │
 │ Paused after Stop · Resume                           │
 └──────────────────────────────────────────────────────┘
 [ Sub-In bar: Active · 30 tools · Antigravity IDE ]
 [ site composer                                    ]
```

- **State module** `core/queue.js` (global `ZSQueue`, pure, Node-testable like
  `core/parser.js`): items `{id, text, key, urgent}`, max 10; `add`, `edit`,
  `moveUp`, `remove`, `clear`, `sendNow(id)` (marks urgent and moves it first),
  `takeUrgent(key)` (pops urgent items for injection), `shift(key)` (next item,
  dropping items from another chat), `pause`/`resume`. Loaded before
  `core/main.js` in every content-script entry of `manifest.json`.
- **Injection.** In the agent loop, right before each `submitAndGetBase` of a
  tool result / parse-error / multi-tool feedback, append urgent items:
  `\n\n[Message from the user, sent while you were working. Read it and adjust
  your plan:]\n<text>`. Never in subagent tabs.
- **Send now when idle** (session started, loop not running): send at once as a
  normal message, even if the queue is paused. **Before Start:** Send now is
  disabled ("Press Start first"); queued items go out in order once Start
  finishes. **After the loop ends:** urgent items go first and bypass the pause
  (the user explicitly asked for them); other items keep today's rule (sent only
  after a clean finish, paused after Stop or error).
- **Input:** auto-growing textarea. Enter = Queue, Ctrl+Enter = Send now,
  Shift+Enter = new line. Key events stop at the panel so site hotkeys never fire.
- **Items:** click the text or ✎ to edit in place, ↑ to move up, ➤ Send now,
  ✕ remove. Urgent items show "sending with the next step…".
- **Placement:** every frame, same left and width as the bar, bottom edge 6px
  above the bar (above the "unstable" pill when shown). If the bar is hidden by
  the user (HUD collapsed) or by a captcha/modal, the panel hides too. List
  scrolls after 4 items so the panel stays short.
- **Look:** classes in `overlay.css` with the bar's mint-on-ink tokens, a light
  variant under `html.zs-light`, 44px-ish hit targets kept compact (28px
  buttons), visible focus ring. No inline styles.

## Non-goals

- No queue in subagent or Context Relay helper tabs.
- No change to how the agent loop decides a "clean finish".

## Left to the builder

Exact spacing and icon glyphs; the wording of hints; test layout
(`test-queue.js` for `ZSQueue`, source-level checks in `test-hud.js` for the
injection hook and placement).
