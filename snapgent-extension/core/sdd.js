// snapgent-extension/core/sdd.js
// SPDX-License-Identifier: GPL-3.0-or-later
// Pure JS (zero DOM) | sdd.js | Chrome Extension + Node tests
// /spec-driven-development (/sdd) state machine, slash parser, autocomplete
// catalog, and hard code-enforced path-jail guard for gated stages.
const ZSSdd = (() => {
  "use strict";

  const SCHEMA = "snapgent-sdd/v1";

  const STAGES = Object.freeze({
    DRAFT: "STAGE_1_SPEC_DRAFT",
    GATE_1: "GATE_1_SPEC_REVIEW",
    REVISION: "STAGE_1B_SPEC_REVISION",
    PLAN: "STAGE_2_PLAN",
    GATE_2: "GATE_2_PLAN_REVIEW",
    BUILD: "STAGE_3_BUILD",
    VERIFY: "STAGE_4_VERIFY",
    COMPLETED: "COMPLETED",
    ABORTED: "ABORTED",
  });

  const GATED_STAGES = new Set([
    STAGES.DRAFT,
    STAGES.GATE_1,
    STAGES.REVISION,
    STAGES.PLAN,
    STAGES.GATE_2,
  ]);

  const SPEC_ONLY_STAGES = new Set([
    STAGES.DRAFT,
    STAGES.GATE_1,
    STAGES.REVISION,
  ]);

  const WRITE_TOOLS = new Set([
    "create_file",
    "edit_file",
    "apply_patch",
    "write_file",
    "create_directory",
  ]);

  const READONLY_PREFIXES = [
    "read_", "get_", "list_", "find_", "search_", "inspect_", "check_",
    "describe_", "show_", "view_", "stat_", "count_", "diff_", "fetch_",
  ];

  const READONLY_EXACT = new Set([
    "git_status", "git_diff", "git_log", "git_branches",
    "get_diagnostics", "get_workspace_info", "get_project_info",
    "screen_capture", "inspect_instance", "script_read", "script_search",
    "script_grep", "search_game_tree", "get_studio_state", "get_console_output",
    "list_roblox_studios", "list_commands", "list_tools", "list_mcp_servers",
    "list_places", "list_changes", "list_devices", "get_remote_status",
    "get_ui_tree", "find_element", "get_current_app", "list_packages",
    "read_logcat", "get_notifications", "get_device_info", "request_target_switch",
  ]);

  const SLASH_COMMANDS = Object.freeze([
    { cmd: "/sdd ", label: "/sdd <goal>", desc: "Start Spec-Driven Development (Draft v1 + Auto target)" },
    { cmd: "/spec-driven-development ", label: "/spec-driven-development <goal>", desc: "Full alias for /sdd" },
    { cmd: "/sdd approve", label: "/sdd approve", desc: "Approve current gate (Spec → Plan or Plan → Build)" },
    { cmd: "/sdd revise ", label: "/sdd revise <notes>", desc: "Revise spec or plan with review notes" },
    { cmd: "/sdd council", label: "/sdd council [provider]", desc: "Run read-only second-opinion critique on Draft" },
    { cmd: "/sdd status", label: "/sdd status", desc: "Show current SDD stage, targets, and spec path" },
    { cmd: "/sdd verify", label: "/sdd verify", desc: "Re-run Stage 4 verification audit" },
    { cmd: "/sdd abort", label: "/sdd abort", desc: "Release SDD write-lock (keeps written markdown)" },
    { cmd: "/target ", label: "/target <auto|none|id|a+b>", desc: "Switch MCP target(s) without reloading" },
  ]);

  function bareTool(name) {
    const s = String(name || "").trim();
    const idx = s.lastIndexOf("/");
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function slugify(text) {
    const slug = String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/g, "");
    return slug || "feature";
  }

  function dateStamp(ms) {
    const d = new Date(Number(ms) || Date.now());
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function normPath(p) {
    return String(p || "").replace(/\\/g, "/");
  }

  function extractFlags(raw) {
    let text = String(raw || "");
    let target = null;
    let fastPlan = false;
    let council = null;
    let notes = "";

    const tMatch = text.match(/(?:^|\s)(?:--target\s+([a-z0-9_+-]+)|@target:([a-z0-9_+-]+))/i);
    if (tMatch) {
      target = (tMatch[1] || tMatch[2]).toLowerCase();
      text = text.replace(tMatch[0], " ");
    }
    if (/(?:^|\s)--fast-plan(?:\s|$)/i.test(text)) {
      fastPlan = true;
      text = text.replace(/(?:^|\s)--fast-plan(?=\s|$)/i, " ");
    }
    const cMatch = text.match(/(?:^|\s)--council\s+([a-z0-9_-]+)/i);
    if (cMatch) {
      council = cMatch[1].toLowerCase();
      text = text.replace(cMatch[0], " ");
    }
    const nMatch = text.match(/(?:^|\s)--notes\s+([\s\S]+)$/i);
    if (nMatch) {
      notes = nMatch[1].trim();
      text = text.replace(nMatch[0], " ");
    }
    return { text: text.replace(/\s+/g, " ").trim(), target, fastPlan, council, notes };
  }

  function parseCommand(input) {
    const raw = String(input || "").trim();
    if (!raw) return null;
    const m = raw.match(/^\/(?:sdd|spec-driven-development)(?:\s+([\s\S]*))?$/i);
    if (!m) return null;
    const rest = String(m[1] || "").trim();
    if (!rest) return { kind: "sdd", action: "status", args: "", flags: {} };

    const sub = rest.match(/^(approve|revise|second-pass|council|status|verify|abort)(?:\s+([\s\S]*))?$/i);
    if (sub) {
      const word = sub[1].toLowerCase();
      const tail = String(sub[2] || "").trim();
      const flags = extractFlags(tail);
      const action = word === "second-pass" ? "revise" : word;
      return {
        kind: "sdd",
        action,
        args: flags.text,
        notes: action === "revise" ? (flags.text || flags.notes) : flags.notes,
        provider: action === "council" ? (flags.text.split(/\s+/)[0] || "") : "",
        flags,
      };
    }

    const flags = extractFlags(rest);
    if (!flags.text) {
      return {
        kind: "sdd",
        action: "error",
        error: "Provide a goal after /sdd.",
        flags,
      };
    }
    return {
      kind: "sdd",
      action: "start",
      goal: flags.text,
      flags,
    };
  }

  function suggestCommands(input) {
    const raw = String(input || "");
    if (!raw.startsWith("/")) return [];
    const q = raw.toLowerCase();
    return SLASH_COMMANDS.filter((item) => item.label.toLowerCase().startsWith(q) || item.cmd.toLowerCase().startsWith(q));
  }

  function createState(opts = {}) {
    const now = Number(opts.now) || Date.now();
    const goal = String(opts.goal || "").trim();
    const slug = slugify(opts.slug || goal);
    const stamp = dateStamp(now);
    const projectRoot = opts.projectRoot ? normPath(opts.projectRoot).replace(/\/+$/, "") : null;
    const targets = opts.targets && typeof opts.targets === "object"
      ? {
          mode: opts.targets.mode || "auto",
          primary: opts.targets.primary || "none",
          companion: opts.targets.companion || null,
          pendingCompanion: opts.targets.pendingCompanion || null,
          reason: opts.targets.reason || "",
        }
      : { mode: "auto", primary: "none", companion: null, pendingCompanion: null, reason: "" };
    return {
      schema: SCHEMA,
      slug,
      goal,
      stage: STAGES.DRAFT,
      active: true,
      draftVersion: 1,
      fastPlan: !!opts.fastPlan,
      projectRoot,
      specPath: `docs/superpowers/specs/${stamp}-${slug}-design.md`,
      planPath: null,
      targets,
      revisions: [{ version: 1, at: now, source: "initial", notes: "" }],
      councilReviews: [],
      deltas: [],
      updatedAt: now,
    };
  }

  function stateFilePath(state) {
    const slug = (state && state.slug) ? state.slug : "feature";
    return `.superpowers/sdd/${slug}.json`;
  }

  function transition(state, event, opts = {}) {
    if (!state || typeof state !== "object") return state;
    const now = Number(opts.now) || Date.now();
    const next = {
      ...state,
      revisions: Array.isArray(state.revisions) ? state.revisions.slice() : [],
      councilReviews: Array.isArray(state.councilReviews) ? state.councilReviews.slice() : [],
      deltas: Array.isArray(state.deltas) ? state.deltas.slice() : [],
    };
    const stamp = dateStamp(now);
    let changed = false;

    switch (event) {
      case "draft_written":
        if (next.stage === STAGES.DRAFT || next.stage === STAGES.REVISION) {
          next.stage = STAGES.GATE_1;
          next.active = true;
          changed = true;
        }
        break;
      case "revise":
        if (next.stage === STAGES.GATE_1 || next.stage === STAGES.DRAFT || next.stage === STAGES.REVISION) {
          next.draftVersion = (Number(next.draftVersion) || 1) + 1;
          next.stage = STAGES.REVISION;
          next.revisions.push({
            version: next.draftVersion,
            at: now,
            source: opts.source || "user",
            notes: String(opts.notes || "").slice(0, 2000),
          });
          changed = true;
        } else if (next.stage === STAGES.GATE_2 || next.stage === STAGES.PLAN) {
          next.stage = STAGES.PLAN;
          next.deltas.push({ at: now, kind: "plan_revise", notes: String(opts.notes || "").slice(0, 1000) });
          changed = true;
        }
        break;
      case "council_done":
        next.councilReviews.push({
          at: now,
          provider: String(opts.provider || "council"),
          summary: String(opts.summary || "").slice(0, 4000),
          ok: opts.ok !== false,
        });
        changed = true;
        break;
      case "approve":
        // --fast-plan NEVER skips GATE_1!
        if (next.stage === STAGES.GATE_1 || next.stage === STAGES.DRAFT || next.stage === STAGES.REVISION) {
          next.stage = STAGES.PLAN;
          if (!next.planPath) next.planPath = `docs/superpowers/plans/${stamp}-${next.slug}.md`;
          if (opts.notes) next.deltas.push({ at: now, kind: "gate1_approve", notes: String(opts.notes).slice(0, 1000) });
          changed = true;
        } else if (next.stage === STAGES.GATE_2 || next.stage === STAGES.PLAN) {
          next.stage = STAGES.BUILD;
          if (opts.notes) next.deltas.push({ at: now, kind: "gate2_approve", notes: String(opts.notes).slice(0, 1000) });
          changed = true;
        }
        break;
      case "plan_written":
        if (next.stage === STAGES.PLAN) {
          if (!next.planPath) next.planPath = `docs/superpowers/plans/${stamp}-${next.slug}.md`;
          next.stage = next.fastPlan ? STAGES.BUILD : STAGES.GATE_2;
          changed = true;
        }
        break;
      case "build_done":
        if (next.stage === STAGES.BUILD) {
          next.stage = STAGES.VERIFY;
          changed = true;
        }
        break;
      case "verify_fail":
        if (next.stage === STAGES.VERIFY) {
          next.stage = STAGES.BUILD;
          changed = true;
        }
        break;
      case "verify_start":
        if (next.active && next.stage === STAGES.BUILD) {
          next.stage = STAGES.VERIFY;
          changed = true;
        }
        break;
      case "verify_pass":
        if (next.stage === STAGES.VERIFY) {
          next.stage = STAGES.COMPLETED;
          next.active = false;
          changed = true;
        }
        break;
      case "abort":
        if (next.stage !== STAGES.ABORTED || next.active !== false) {
          next.stage = STAGES.ABORTED;
          next.active = false;
          changed = true;
        }
        break;
      default:
        break;
    }
    if (!changed) return state;
    next.updatedAt = now;
    return next;
  }

  function isReadonlyTool(bare) {
    if (!bare) return false;
    if (READONLY_EXACT.has(bare)) return true;
    return READONLY_PREFIXES.some((p) => bare.startsWith(p));
  }

  function extractPatchPaths(patchText) {
    const text = String(patchText || "");
    const out = [];
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+)$/) ||
        line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/i) ||
        line.match(/^\*\*\*\s+Move\s+to:\s*(.+)$/i) ||
        line.match(/^rename\s+(?:from|to)\s+(.+)$/i);
      if (m) {
        const p = m[1].trim();
        if (p && p !== "/dev/null") out.push(p);
      }
    }
    return out;
  }

  function collectWritePaths(bare, args) {
    const a = args && typeof args === "object" ? args : {};
    const out = [];
    const add = (p) => {
      const s = String(p || "").trim();
      if (s && !out.includes(s)) out.push(s);
    };
    for (const key of ["path", "file_path", "target_file", "file"]) {
      if (typeof a[key] === "string" && a[key].trim()) add(a[key]);
    }
    const patchText = bare === "apply_patch"
      ? (a.patch || a.diff || a.content || a.input || "")
      : (a.patch || a.diff || "");
    if (typeof patchText === "string" && patchText) {
      for (const p of extractPatchPaths(patchText)) add(p);
    }
    return out;
  }

  function hasUnsafePathSyntax(raw) {
    const s = String(raw || "");
    if (!s || s.includes("\0")) return "empty or null-byte path";
    // Reject UNC, Windows extended-length/device prefixes (\\?\, \\.\, //?/, \\server\share, //server/share).
    if (/^[\\/]{2}/.test(s)) return "UNC or extended path prefix is rejected";
    // Reject any percent-encoded or '%' path (prevents malformed-% bypasses of %2e%2e checks).
    if (s.includes("%")) return "percent-encoded path is rejected";
    const check = normPath(s);
    const segs = check.split("/");
    for (const seg of segs) {
      if (seg === "..") return "path traversal ('..') is rejected";
      if (seg && seg !== "." && /[.\s]$/.test(seg) && !/^[A-Za-z]:$/.test(seg)) {
        return "trailing dot or space in path segment is rejected";
      }
    }
    return "";
  }

  function resolveAgainstRoot(rawPath, projectRoot, isWin) {
    const normalized = normPath(rawPath).replace(/\/+/g, "/");
    const isAbs = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/");
    let combined;
    if (isAbs) {
      combined = normalized;
    } else if (projectRoot) {
      combined = `${normPath(projectRoot).replace(/\/+$/, "")}/${normalized.replace(/^\.\//, "")}`;
    } else {
      combined = normalized.replace(/^\.\//, "");
    }
    const clean = [];
    let prefix = "";
    if (/^[A-Za-z]:\//.test(combined)) {
      prefix = combined.slice(0, 2) + "/";
      combined = combined.slice(3);
    } else if (combined.startsWith("/")) {
      prefix = "/";
      combined = combined.slice(1);
    }
    for (const seg of combined.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") return null; // belt-and-braces
      clean.push(seg);
    }
    const out = prefix + clean.join("/");
    return isWin ? out.toLowerCase() : out;
  }

  function allowedDirsForStage(stage) {
    if (SPEC_ONLY_STAGES.has(stage)) {
      return ["docs/superpowers/specs"];
    }
    return ["docs/superpowers/plans", "docs/superpowers/specs"];
  }

  function checkToolAllowed(state, toolName, args, opts = {}) {
    if (!state || !state.active || !GATED_STAGES.has(state.stage)) {
      return { allowed: true };
    }
    const bare = bareTool(toolName);
    const allowedDirs = allowedDirsForStage(state.stage);
    const buildLockMsg = (reason) =>
      `[SDD GATE LOCK] Blocked '${toolName}' in stage ${state.stage} (${reason}). ` +
      `Allowed writes are restricted to ${allowedDirs.join(" and ")}. ` +
      `Finish the draft and wait for user approval (/sdd approve) before modifying production code or running commands.`;

    if (isReadonlyTool(bare)) return { allowed: true };

    if (!WRITE_TOOLS.has(bare)) {
      return {
        allowed: false,
        reason: "exec_or_destructive_tool_locked",
        feedback: buildLockMsg("exec/non-readonly tools are locked during spec & plan stages"),
      };
    }

    // Disallow delete and move/rename operations inside apply_patch during gated stages.
    if (bare === "apply_patch") {
      const patchText = String((args && (args.patch || args.diff || args.content || args.input)) || "");
      if (/^\*\*\*\s+Delete\s+File:/im.test(patchText)) {
        return {
          allowed: false,
          reason: "delete_patch_locked",
          feedback: buildLockMsg("file deletion is blocked during gated stages"),
        };
      }
      if (/^\*\*\*\s+Move\s+to:/im.test(patchText) || /^rename\s+to\s+/im.test(patchText)) {
        return {
          allowed: false,
          reason: "move_patch_locked",
          feedback: buildLockMsg("file move/rename is blocked during gated stages"),
        };
      }
    }

    const paths = collectWritePaths(bare, args);
    if (!paths.length) {
      return {
        allowed: false,
        reason: "missing_write_path",
        feedback: buildLockMsg("could not determine target file path"),
      };
    }

    const isWin = opts.isWin !== undefined
      ? !!opts.isWin
      : (typeof state.projectRoot === "string" && /^[A-Za-z]:[\\/]/.test(state.projectRoot));
    const rootNorm = state.projectRoot ? resolveAgainstRoot(state.projectRoot, null, isWin) : null;

    for (const rawPath of paths) {
      const unsafe = hasUnsafePathSyntax(rawPath);
      if (unsafe) {
        return { allowed: false, reason: unsafe, feedback: buildLockMsg(unsafe) };
      }
      const isAbs = /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\");
      if (isAbs && !rootNorm) {
        return {
          allowed: false,
          reason: "absolute_path_without_project_root",
          feedback: buildLockMsg("absolute paths require a bound projectRoot"),
        };
      }
      const target = resolveAgainstRoot(rawPath, state.projectRoot, isWin);
      if (!target) {
        return { allowed: false, reason: "path_traversal", feedback: buildLockMsg("path traversal is rejected") };
      }
      const allowed = allowedDirs.some((relDir) => {
        const dirFull = resolveAgainstRoot(relDir, rootNorm, isWin);
        if (!dirFull) return false;
        return target === dirFull || target.startsWith(dirFull + "/");
      });
      if (!allowed) {
        return {
          allowed: false,
          reason: `outside_jail:${rawPath}`,
          feedback: buildLockMsg(`path '${rawPath}' is outside allowed spec/plan directories`),
        };
      }
    }
    return { allowed: true };
  }

  function reconcileState(browserState, diskState, opts = {}) {
    const b = browserState && typeof browserState === "object" ? browserState : null;
    const d = diskState && typeof diskState === "object" && diskState.schema === SCHEMA ? diskState : null;
    if (!b) return d;
    if (!d) return b;
    // Security invariant: disk state can NEVER unlock a browser-active gated stage
    // (cannot advance stage out of GATED_STAGES or flip active: true -> false).
    if (b.active && GATED_STAGES.has(b.stage)) {
      if (!GATED_STAGES.has(d.stage) || d.active === false) {
        return b;
      }
    }
    if (opts.preferDisk) return d;
    return (Number(d.updatedAt) || 0) >= (Number(b.updatedAt) || 0) ? d : b;
  }

  function stageLabel(state) {
    if (!state) return "";
    const v = Number(state.draftVersion) || 1;
    switch (state.stage) {
      case STAGES.DRAFT: return `SDD · Drafting v${v}`;
      case STAGES.GATE_1: return `SDD · Draft v${v} ready`;
      case STAGES.REVISION: return `SDD · Revising v${v}`;
      case STAGES.PLAN: return "SDD · Planning";
      case STAGES.GATE_2: return "SDD · Plan ready";
      case STAGES.BUILD: return "SDD · Build";
      case STAGES.VERIFY: return "SDD · Verify";
      case STAGES.COMPLETED: return "SDD · Done";
      case STAGES.ABORTED: return "SDD · Stopped";
      default: return "SDD";
    }
  }

  function buildStagePrompt(state, opts = {}) {
    if (!state) return "";
    const sf = stateFilePath(state);
    const notes = opts.notes ? `\n\nReview / revision notes:\n${opts.notes}` : "";
    const rootLine = state.projectRoot ? `Project root: ${state.projectRoot}\n` : "";
    if (state.stage === STAGES.DRAFT || state.stage === STAGES.REVISION) {
      const action = state.stage === STAGES.REVISION
        ? `Revise the draft spec to **Draft v${state.draftVersion}** addressing the review notes below. Preserve revision history.`
        : `Perform deep read-only reconnaissance of the codebase and write **Draft v1**.`;
      return `[SPEC-DRIVEN DEVELOPMENT — ${state.stage}]\n` +
        `Goal: ${state.goal}\n${rootLine}` +
        `Spec path: ${state.specPath}\nState file: ${sf} (managed by extension)\n` +
        `Write lock is ACTIVE: only ${state.specPath} (under docs/superpowers/specs/) may be written. Code edits and run_command are blocked until /sdd approve.\n\n` +
        `${action}\n\n` +
        `Required spec sections:\n` +
        `1. Header & Metadata (Status: Draft v${state.draftVersion}, Targets, Scope)\n` +
        `2. Problem Statement & Research Evidence (file:line citations)\n` +
        `3. Capability Map (Confirmed / Assumed / Missing)\n` +
        `4. Architecture, Data Flow & Wire Contracts\n` +
        `5. Edge Cases, Failure Modes & Security Boundaries\n` +
        `6. Acceptance Criteria & Verification Plan\n` +
        `7. Flagged Judgment Calls & Assumptions\n` +
        `8. What Still Feels Rough\n` +
        `9. What Couldn't Be Checked\n` +
        `10. Revision Log & Spec Deltas` +
        notes;
    }
    if (state.stage === STAGES.PLAN) {
      return `[SPEC-DRIVEN DEVELOPMENT — ${state.stage}]\n` +
        `Goal: ${state.goal}\n${rootLine}` +
        `Approved spec: ${state.specPath}\nPlan path: ${state.planPath}\nState file: ${sf} (managed by extension)\n` +
        `Write lock is ACTIVE: write only to docs/superpowers/plans/ and docs/superpowers/specs/.\n` +
        `Break the approved spec into vertical slices with exact files, target MCP server, acceptance criteria, and concrete verification commands.` +
        notes;
    }
    if (state.stage === STAGES.BUILD) {
      return `[SPEC-DRIVEN DEVELOPMENT — ${state.stage}]\n` +
        `Goal: ${state.goal}\n${rootLine}` +
        `Spec: ${state.specPath}\nPlan: ${state.planPath || "(fast build)"}\nState file: ${sf}\n` +
        `Write lock is released (normal approval policies still apply). Implement each slice cleanly and run verification checks.` +
        notes;
    }
    if (state.stage === STAGES.VERIFY) {
      return `[SPEC-DRIVEN DEVELOPMENT — ${state.stage}]\n` +
        `Verify every acceptance criterion in ${state.specPath} and ${state.planPath || "the implementation"}. ` +
        `Run real tests/checks, report exact pass/fail output, and list anything still rough or unchecked.` +
        notes;
    }
    return `[SPEC-DRIVEN DEVELOPMENT — ${state.stage}]\nGoal: ${state.goal}\nSpec: ${state.specPath}`;
  }

  return {
    SCHEMA,
    STAGES,
    GATED_STAGES,
    WRITE_TOOLS,
    SLASH_COMMANDS,
    slugify,
    parseCommand,
    suggestCommands,
    createState,
    stateFilePath,
    transition,
    collectWritePaths,
    checkToolAllowed,
    reconcileState,
    stageLabel,
    buildStagePrompt,
  };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSSdd;
