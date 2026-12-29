// snapgent-extension/core/target-resolver.js
// SPDX-License-Identifier: GPL-3.0-or-later
// Pure JS (zero DOM) | target-resolver.js | Chrome Extension + Node tests
// Deterministic multi-signal MCP target resolver & zero-reload switch delta builder.
// Security invariant: ONLY trusted user-authored input (prompt, slash flags) and
// bridge health metadata may be passed to resolve(). Never pass tool outputs,
// repository file contents, or web page text.
const ZSTarget = (() => {
  "use strict";

  const DEFAULT_MODE = "auto";
  const MAX_SERVERS = 2;
  const IDE_IDS = ["antigravity", "vscode"];
  const FALLBACK_IDE_ORDER = ["antigravity", "vscode"];
  const KNOWN_DOMAINS = ["roblox", "android", "rea", "word", "effectcraft"];

  const DOMAIN_RULES = [
    {
      id: "roblox",
      exts: [".rbxl", ".rbxlx", ".luau"],
      terms: [
        /\broblox(?:\s+studio)?\b/i,
        /\bdatamodel\b/i,
        /\bstarterplayer\b/i,
        /\breplicatedstorage\b/i,
        /\bserverscriptservice\b/i,
        /\bserverstorage\b/i,
        /\bexecute_luau\b/i,
        /\bmulti_edit\b/i,
        /\bworkspace\b.*\broblox\b/i,
      ],
      weight: 4,
    },
    {
      id: "android",
      exts: [".apk", ".aab"],
      terms: [
        /\badb\b/i,
        /\blogcat\b/i,
        /\bgradlew\b/i,
        /\btecno\b/i,
        /\bphone screen\b/i,
        /\bsub-in remote\b/i,
        /\btap on phone\b/i,
        /\binstall apk\b/i,
        /\bmainactivity\.kt\b/i,
        /\bandroid studio\b/i,
        /\bsnapgent-android\b/i,
      ],
      weight: 4,
    },
    {
      id: "rea",
      exts: [".exe", ".dll", ".bin", ".so", ".elf", ".sys", ".dmp"],
      terms: [
        /\bdecompil\w*\b/i,
        /\bghidra\b/i,
        /\bida\b/i,
        /\bradare2?\b/i,
        /\brizin\b/i,
        /\breverse[\s-]engineer\w*\b/i,
        /\bdisassembl\w*\b/i,
        /\bunpack\w*\b/i,
      ],
      weight: 4,
    },
    {
      id: "word",
      exts: [".docx", ".doc"],
      terms: [
        /\bword doc(?:ument)?\b/i,
        /\bmicrosoft word\b/i,
        /\bdocument formatting\b/i,
      ],
      weight: 4,
    },
    {
      id: "effectcraft",
      exts: [".aep", ".aepx"],
      terms: [
        /\beffectcraft\b/i,
        /\bafter effects\b/i,
        /\bkeyframe\w*\b/i,
        /\bcomposition\b/i,
        /\btimeline\b/i,
      ],
      weight: 3,
    },
  ];

  const IDE_TERM_RE = /\b(refactor|git|test|tests|spec|pr|pull request|commit|pytest|unittest|npm|node|src\/|package\.json|branch|diff|patch|lint|build|compile)\b/i;
  const CODE_EXT_RE = /\.(js|ts|tsx|jsx|py|kt|java|go|rs|json|md|css|html|ps1|sh|yaml|yml|toml)\b/i;
  const FILES_PHRASE_RE = /\b(on my desktop|in downloads|in my downloads|in documents|organize folders|my files|clean up folder)\b/i;
  const ABS_WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'<>|?*]+/g;
  const ABS_TILDE_PATH_RE = /~[\\/][^\s"'<>|?*]+/g;
  const ABS_POSIX_PATH_RE = /(?:^|[\s"'=(])(\/(?:Users|home|tmp|var|opt|mnt|etc)\/[^\s"'<>|?*]+)/g;

  const KNOWN_FILE_EXT_RE = /\.(txt|md|pdf|doc|docx|xls|xlsx|ppt|pptx|csv|json|yaml|yml|toml|xml|html|htm|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|cmd|sql|log|ini|cfg|conf|env|zip|tar|gz|7z|rar|png|jpg|jpeg|gif|webp|svg|ico|bmp|mp3|wav|mp4|mov|mkv|avi|exe|dll|bin|so|elf|sys|dmp|apk|aab|rbxl|rbxlx|luau|lua|aep|aepx|psd|ai|fig|blend|obj|fbx)$/i;

  function normSlash(p) {
    const s = String(p || "").replace(/\\/g, "/");
    if (/^\/+$/.test(s)) return "/";
    if (/^[A-Za-z]:\/+$/.test(s)) return s.slice(0, 3);
    return s.replace(/\/+$/, "");
  }

  function lowerPath(p) {
    return normSlash(p).toLowerCase();
  }

  function isEnabled(mcpEnabled, id) {
    if (!id || id === "none" || id === "auto") return true;
    return !mcpEnabled || mcpEnabled[id] !== false;
  }

  function isServerReady(server) {
    if (!server || !server.alive) return false;
    if (typeof server.tools === "number" && server.tools <= 0) return false;
    if (typeof server.ready === "boolean") return server.ready;
    return true;
  }

  function findServer(servers, id) {
    return (Array.isArray(servers) ? servers : []).find((s) => s && s.id === id) || null;
  }

  function extractPaths(prompt) {
    const text = String(prompt || "");
    const out = [];
    const pushUnique = (raw) => {
      const cleaned = normSlash(String(raw || "").replace(/[.,;:!?)]+$/, ""));
      if (cleaned && !out.includes(cleaned)) out.push(cleaned);
    };
    let m;
    ABS_WIN_PATH_RE.lastIndex = 0;
    while ((m = ABS_WIN_PATH_RE.exec(text)) !== null) pushUnique(m[0]);
    ABS_TILDE_PATH_RE.lastIndex = 0;
    while ((m = ABS_TILDE_PATH_RE.exec(text)) !== null) pushUnique(m[0]);
    ABS_POSIX_PATH_RE.lastIndex = 0;
    while ((m = ABS_POSIX_PATH_RE.exec(text)) !== null) pushUnique(m[1]);
    return out;
  }

  function parentIfFile(p) {
    const s = normSlash(p);
    const idx = s.lastIndexOf("/");
    if (idx < 0) return s;
    const base = s.slice(idx + 1);
    if (!KNOWN_FILE_EXT_RE.test(base)) return s;
    if (idx === 0) return "/";
    if (idx === 2 && /^[A-Za-z]:/.test(s)) return s.slice(0, 3);
    return s.slice(0, idx);
  }

  function pathInside(child, parent) {
    const c = lowerPath(child);
    const p = lowerPath(parent);
    if (!c || !p) return false;
    if (c === p) return true;
    const prefix = p.endsWith("/") ? p : p + "/";
    return c.startsWith(prefix);
  }

  function parseTargetSpec(raw) {
    const clean = String(raw || "").trim().toLowerCase();
    if (!clean) return null;
    if (clean === "auto") return { mode: "auto", primary: null, companion: null };
    if (clean === "none") return { mode: "none", primary: "none", companion: null };
    const parts = clean.split("+").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    const valid = parts.filter((p) => p !== "auto" && p !== "none" && /^[a-z0-9_-]{1,40}$/.test(p));
    if (!valid.length) return null;
    return {
      mode: "pinned",
      primary: valid[0],
      companion: valid[1] && valid[1] !== valid[0] ? valid[1] : null,
    };
  }

  // Parses standalone "/target <spec>" or inline "--target <spec>" / "@target:<spec>".
  function parseCommand(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    const cmd = raw.match(/^\/target(?:\s+([a-z0-9_+-]+))?\s*$/i);
    if (cmd) {
      return { kind: "target", spec: cmd[1] ? parseTargetSpec(cmd[1]) : null, raw };
    }
    const flag = raw.match(/(?:^|\s)(?:--target\s+([a-z0-9_+-]+)|@target:([a-z0-9_+-]+))/i);
    if (flag) {
      return { kind: "flag", spec: parseTargetSpec(flag[1] || flag[2]), raw };
    }
    return null;
  }

  function scoreDomains(prompt, servers, mcpEnabled) {
    const text = String(prompt || "");
    const lower = text.toLowerCase();
    const scores = {};
    const addScore = (id, pts) => {
      if (!id || pts <= 0) return;
      scores[id] = (scores[id] || 0) + pts;
    };

    for (const rule of DOMAIN_RULES) {
      if (!isEnabled(mcpEnabled, rule.id)) continue;
      for (const ext of rule.exts) {
        const esc = ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const extRe = new RegExp(`(?:^|[^/\\\\])${esc}(?![a-z0-9_])`, "i");
        if (extRe.test(text)) addScore(rule.id, rule.weight);
      }
      for (const re of rule.terms) {
        if (re.test(text)) addScore(rule.id, rule.weight);
      }
    }

    // Dynamic addon server IDs (e.g. blender, figcraft) matched on word boundary.
    for (const sv of Array.isArray(servers) ? servers : []) {
      const id = sv && sv.id;
      if (!id || IDE_IDS.includes(id) || id === "files" || KNOWN_DOMAINS.includes(id)) continue;
      if (!isEnabled(mcpEnabled, id)) continue;
      const re = new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      if (re.test(text)) addScore(id, 4);
    }

    const ranked = Object.entries(scores)
      .filter(([, pts]) => pts > 0)
      .sort((a, b) => b[1] - a[1]);
    return ranked;
  }

  function pickReadyIde(servers, mcpEnabled, paths) {
    const ides = IDE_IDS
      .filter((id) => isEnabled(mcpEnabled, id))
      .map((id) => findServer(servers, id))
      .filter((sv) => sv && isServerReady(sv));
    if (!ides.length) return { ide: null, reason: "" };

    // 1. Exact workspace match against any path mentioned in the prompt.
    if (paths && paths.length) {
      for (const sv of ides) {
        if (sv.workspace && paths.some((p) => pathInside(p, sv.workspace))) {
          return { ide: sv, reason: `workspace:${sv.id} (path match)` };
        }
      }
    }
    // 2. Focused + ready IDE.
    const focused = ides.find((sv) => sv.focused);
    if (focused) return { ide: focused, reason: `workspace:${focused.id} (focused)` };
    // 3. Most recently checked/updated ready IDE.
    const sorted = ides.slice().sort((a, b) => {
      const ta = Number(a.checked_at || 0);
      const tb = Number(b.checked_at || 0);
      if (tb !== ta) return tb - ta;
      return FALLBACK_IDE_ORDER.indexOf(a.id) - FALLBACK_IDE_ORDER.indexOf(b.id);
    });
    return { ide: sorted[0], reason: `workspace:${sorted[0].id}` };
  }

  function normalizeSessionState(raw) {
    if (!raw || typeof raw !== "object") return null;
    const mode = raw.mode === "pinned" || raw.mode === "none" ? raw.mode : "auto";
    const primary = typeof raw.primary === "string" && raw.primary.trim() ? raw.primary.trim().toLowerCase() : "none";
    const companionRaw = typeof raw.companion === "string" && raw.companion.trim() ? raw.companion.trim().toLowerCase() : null;
    const companion = companionRaw && companionRaw !== primary && companionRaw !== "none" ? companionRaw : null;
    const pendingRaw = typeof raw.pendingCompanion === "string" && raw.pendingCompanion.trim() ? raw.pendingCompanion.trim().toLowerCase() : null;
    return {
      mode,
      primary,
      companion,
      pendingCompanion: pendingRaw && pendingRaw !== primary && pendingRaw !== companion ? pendingRaw : null,
      projectRoot: typeof raw.projectRoot === "string" && raw.projectRoot.trim() ? normSlash(raw.projectRoot) : null,
      reason: typeof raw.reason === "string" ? raw.reason : "",
      fallbackFrom: typeof raw.fallbackFrom === "string" && raw.fallbackFrom ? raw.fallbackFrom : null,
      lockedByUser: !!raw.lockedByUser,
      updatedAt: Number(raw.updatedAt) || 0,
    };
  }

  function allowedListFromState(state) {
    if (!state || !state.primary || state.primary === "none") return [];
    const out = [state.primary];
    if (state.companion && state.companion !== state.primary && state.companion !== "none") {
      out.push(state.companion);
    }
    return out.slice(0, MAX_SERVERS);
  }

  function resolve(opts = {}) {
    const prompt = String(opts.prompt || "");
    const servers = Array.isArray(opts.servers) ? opts.servers : [];
    const mcpEnabled = opts.mcpEnabled && typeof opts.mcpEnabled === "object" ? opts.mcpEnabled : {};
    const session = normalizeSessionState(opts.sessionTarget);
    const isSdd = !!opts.isSdd;
    const now = Number(opts.now) || Date.now();

    // 1. Explicit user override (slashTarget > inline flag > user-pinned session).
    let explicitSpec = null;
    if (opts.slashTarget) {
      explicitSpec = typeof opts.slashTarget === "string" ? parseTargetSpec(opts.slashTarget) : opts.slashTarget;
    } else {
      const inline = parseCommand(prompt);
      if (inline && inline.kind === "flag" && inline.spec) explicitSpec = inline.spec;
    }

    if (explicitSpec) {
      if (explicitSpec.mode === "none") {
        return {
          mode: "none",
          primary: "none",
          companion: null,
          pendingCompanion: null,
          projectRoot: null,
          confidence: "explicit",
          reason: "chat only (no tools)",
          fallbackFrom: null,
          lockedByUser: true,
          warning: "",
          updatedAt: now,
        };
      }
      if (explicitSpec.mode === "pinned") {
        const pSv = findServer(servers, explicitSpec.primary);
        const cSv = explicitSpec.companion ? findServer(servers, explicitSpec.companion) : null;
        const disabled = !isEnabled(mcpEnabled, explicitSpec.primary);
        const offline = !disabled && (!pSv || !isServerReady(pSv));
        const warning = disabled
          ? `${explicitSpec.primary} is disabled in MCP settings.`
          : (offline ? `${explicitSpec.primary} is currently offline or not ready.` : "");
        const companion = explicitSpec.companion && isEnabled(mcpEnabled, explicitSpec.companion) && cSv && isServerReady(cSv)
          ? explicitSpec.companion : null;
        const pendingCompanion = explicitSpec.companion && !companion ? explicitSpec.companion : null;
        return {
          mode: "pinned",
          primary: explicitSpec.primary,
          companion,
          pendingCompanion,
          projectRoot: (pSv && pSv.workspace) ? normSlash(pSv.workspace) : (session && session.projectRoot) || null,
          confidence: "explicit",
          reason: companion ? `pinned:${explicitSpec.primary}+${companion}` : `pinned:${explicitSpec.primary}`,
          fallbackFrom: null,
          lockedByUser: true,
          warning,
          updatedAt: now,
        };
      }
      // explicitSpec.mode === "auto" -> fall through to auto resolution (unlocked).
    }

    const forceAuto = !!(explicitSpec && explicitSpec.mode === "auto");
    if (!forceAuto && session && (session.lockedByUser || session.mode === "pinned" || session.mode === "none")) {
      if (session.mode === "none" || session.primary === "none") {
        return { ...session, confidence: "explicit", warning: "", updatedAt: now };
      }
      const pSv = findServer(servers, session.primary);
      const disabled = !isEnabled(mcpEnabled, session.primary);
      const offline = !disabled && (!pSv || !isServerReady(pSv));
      let companion = session.companion;
      let pendingCompanion = session.pendingCompanion;
      if (companion) {
        const compSv = findServer(servers, companion);
        if (!isEnabled(mcpEnabled, companion) || !isServerReady(compSv)) {
          pendingCompanion = companion;
          companion = null;
        }
      } else if (pendingCompanion) {
        const pendSv = findServer(servers, pendingCompanion);
        if (isEnabled(mcpEnabled, pendingCompanion) && isServerReady(pendSv)) {
          companion = pendingCompanion;
          pendingCompanion = null;
        }
      }
      return {
        ...session,
        companion,
        pendingCompanion,
        projectRoot: (pSv && pSv.workspace) ? normSlash(pSv.workspace) : session.projectRoot,
        confidence: "explicit",
        warning: disabled
          ? `${session.primary} is disabled in MCP settings.`
          : (offline ? `${session.primary} is currently offline or not ready.` : ""),
        updatedAt: now,
      };
    }

    const paths = extractPaths(prompt);
    const domainRanked = scoreDomains(prompt, servers, mcpEnabled);
    const topDomain = domainRanked.length ? domainRanked[0] : null;
    const idePick = pickReadyIde(servers, mcpEnabled, paths);
    const filesSv = isEnabled(mcpEnabled, "files") ? findServer(servers, "files") : null;
    const filesReady = !!(filesSv && isServerReady(filesSv));
    const hasIdeTerms = IDE_TERM_RE.test(prompt) || CODE_EXT_RE.test(prompt);
    const hasFilesPhrase = FILES_PHRASE_RE.test(prompt);

    // Check if any absolute path falls outside every ready IDE workspace.
    const readyIdeWorkspaces = IDE_IDS
      .map((id) => findServer(servers, id))
      .filter((sv) => sv && isServerReady(sv) && sv.workspace)
      .map((sv) => normSlash(sv.workspace));
    const outsidePath = paths.find((p) => !readyIdeWorkspaces.some((ws) => pathInside(p, ws))) || null;

    // 2. Session continuity (when auto mode already resolved a healthy primary
    //    and this follow-up prompt introduces no strong contradicting signal).
    if (!forceAuto && session && session.mode === "auto" && session.primary && session.primary !== "none") {
      const curSv = findServer(servers, session.primary);
      const curReady = isEnabled(mcpEnabled, session.primary) && isServerReady(curSv);
      const noContradictingDomain = !topDomain || topDomain[0] === session.primary || topDomain[0] === session.companion;
      const noOutsideFilesShift = !outsidePath || session.primary === "files" ||
        !!(topDomain && (topDomain[0] === session.primary || topDomain[0] === session.companion));
      if (curReady && noContradictingDomain && noOutsideFilesShift) {
        let companion = session.companion;
        let pendingCompanion = session.pendingCompanion;
        if (companion) {
          const compSv = findServer(servers, companion);
          if (!isEnabled(mcpEnabled, companion) || !isServerReady(compSv)) {
            pendingCompanion = companion;
            companion = null;
          }
        } else if (pendingCompanion) {
          const pendSv = findServer(servers, pendingCompanion);
          if (isEnabled(mcpEnabled, pendingCompanion) && isServerReady(pendSv)) {
            companion = pendingCompanion;
            pendingCompanion = null;
          }
        }
        return {
          ...session,
          companion,
          pendingCompanion,
          projectRoot: (curSv && curSv.workspace) ? normSlash(curSv.workspace) : session.projectRoot,
          confidence: "high",
          warning: "",
          updatedAt: now,
        };
      }
    }

    // 3. No server alive at all -> bridge offline / all disabled.
    const anyEnabled = servers.some((sv) => sv && isEnabled(mcpEnabled, sv.id));
    if (!servers.length || !anyEnabled) {
      return {
        mode: "auto",
        primary: "none",
        companion: null,
        pendingCompanion: null,
        projectRoot: null,
        confidence: "none",
        reason: servers.length ? "all_disabled" : "bridge_offline",
        fallbackFrom: null,
        lockedByUser: false,
        warning: servers.length ? "All MCP servers are disabled." : "Bridge is offline.",
        updatedAt: now,
      };
    }

    // 4. Dual-domain or single-domain match (evaluated before generic outsidePath -> files
    //    so domain-specific files like .exe/.docx/.apk route to their domain MCP).
    if (topDomain) {
      const domId = topDomain[0];
      const domSv = findServer(servers, domId);
      const domReady = isServerReady(domSv);
      // Dual-domain pairing: ready IDE + domain entity (especially for /sdd).
      if (idePick.ide && (isSdd || hasIdeTerms || (idePick.ide.workspace && paths.some((p) => pathInside(p, idePick.ide.workspace))))) {
        return {
          mode: "auto",
          primary: idePick.ide.id,
          companion: domReady ? domId : null,
          pendingCompanion: domReady ? null : domId,
          projectRoot: idePick.ide.workspace ? normSlash(idePick.ide.workspace) : null,
          confidence: "high",
          reason: domReady ? `${idePick.reason} + domain:${domId}` : `${idePick.reason} (pending:${domId})`,
          fallbackFrom: null,
          lockedByUser: false,
          warning: domReady ? "" : `${domId} is currently offline — spec/code can continue on ${idePick.ide.id}.`,
          updatedAt: now,
        };
      }
      if (domReady) {
        return {
          mode: "auto",
          primary: domId,
          companion: null,
          pendingCompanion: null,
          projectRoot: null,
          confidence: "high",
          reason: `domain:${domId}`,
          fallbackFrom: null,
          lockedByUser: false,
          warning: "",
          updatedAt: now,
        };
      }
      if (isSdd && filesReady) {
        return {
          mode: "auto",
          primary: "files",
          companion: null,
          pendingCompanion: domId,
          projectRoot: null,
          confidence: "fallback",
          reason: `fallback:files (pending:${domId})`,
          fallbackFrom: domId,
          lockedByUser: false,
          warning: `${domId} is currently offline — using My files.`,
          updatedAt: now,
        };
      }
      return {
        mode: "auto",
        primary: domId,
        companion: null,
        pendingCompanion: null,
        projectRoot: null,
        confidence: "medium",
        reason: `domain:${domId} (offline)`,
        fallbackFrom: null,
        lockedByUser: false,
        warning: `${domId} is currently offline or not ready.`,
        updatedAt: now,
      };
    }

    // 5. Explicit path outside every ready IDE workspace (or explicit "Downloads/Desktop" phrase).
    if ((outsidePath || (hasFilesPhrase && !idePick.ide)) && filesReady) {
      const rootGuess = outsidePath ? parentIfFile(outsidePath) : null;
      return {
        mode: "auto",
        primary: "files",
        companion: null,
        pendingCompanion: null,
        projectRoot: rootGuess,
        confidence: outsidePath ? "high" : "medium",
        reason: outsidePath ? "path:outside_workspace" : "phrase:files",
        fallbackFrom: null,
        lockedByUser: false,
        warning: "",
        updatedAt: now,
      };
    }

    // 6. Active file match in a ready IDE.
    if (prompt) {
      const lower = prompt.toLowerCase();
      for (const id of IDE_IDS) {
        if (!isEnabled(mcpEnabled, id)) continue;
        const sv = findServer(servers, id);
        if (!sv || !isServerReady(sv) || !sv.active_file) continue;
        const af = normSlash(sv.active_file).toLowerCase();
        const base = af.slice(af.lastIndexOf("/") + 1);
        if (base && base.length >= 4 && lower.includes(base)) {
          return {
            mode: "auto",
            primary: id,
            companion: null,
            pendingCompanion: null,
            projectRoot: sv.workspace ? normSlash(sv.workspace) : null,
            confidence: "high",
            reason: `active_file:${base}`,
            fallbackFrom: null,
            lockedByUser: false,
            warning: "",
            updatedAt: now,
          };
        }
      }
    }

    // 7. Ready IDE affinity (focused -> most recent -> antigravity -> vscode).
    if (idePick.ide) {
      return {
        mode: "auto",
        primary: idePick.ide.id,
        companion: null,
        pendingCompanion: null,
        projectRoot: idePick.ide.workspace ? normSlash(idePick.ide.workspace) : null,
        confidence: hasIdeTerms ? "high" : "medium",
        reason: idePick.reason,
        fallbackFrom: null,
        lockedByUser: false,
        warning: "",
        updatedAt: now,
      };
    }

    // 8. Readiness fallback ladder -> files ("My files").
    if (filesReady) {
      const closedIde = IDE_IDS
        .filter((id) => isEnabled(mcpEnabled, id))
        .find((id) => {
          const sv = findServer(servers, id);
          return sv && sv.alive && !sv.ready;
        }) || null;
      return {
        mode: "auto",
        primary: "files",
        companion: null,
        pendingCompanion: null,
        projectRoot: outsidePath ? parentIfFile(outsidePath) : null,
        confidence: "fallback",
        reason: closedIde ? `fallback:${closedIde}->files` : "fallback:files",
        fallbackFrom: closedIde,
        lockedByUser: false,
        warning: "",
        updatedAt: now,
      };
    }

    // 9. Last resort: any other ready enabled server.
    const anyReady = servers.find((sv) => sv && isEnabled(mcpEnabled, sv.id) && isServerReady(sv));
    if (anyReady) {
      return {
        mode: "auto",
        primary: anyReady.id,
        companion: null,
        pendingCompanion: null,
        projectRoot: anyReady.workspace ? normSlash(anyReady.workspace) : null,
        confidence: "fallback",
        reason: `fallback:${anyReady.id}`,
        fallbackFrom: null,
        lockedByUser: false,
        warning: "",
        updatedAt: now,
      };
    }

    return {
      mode: "auto",
      primary: "none",
      companion: null,
      pendingCompanion: null,
      projectRoot: null,
      confidence: "none",
      reason: "no_ready_server",
      fallbackFrom: null,
      lockedByUser: false,
      warning: "No MCP server is ready.",
      updatedAt: now,
    };
  }

  function formatPillLabel(state, nameOf) {
    const label = (id) => (typeof nameOf === "function" ? nameOf(id) : id);
    if (!state || state.mode === "none" || state.primary === "none") {
      return state && state.mode === "auto" ? "Auto · None" : "None";
    }
    const base = state.companion
      ? `${label(state.primary)} + ${label(state.companion)}`
      : label(state.primary);
    return state.mode === "auto" ? `Auto · ${base}` : base;
  }

  function buildSwitchDelta(opts = {}) {
    const prev = opts.prev || {};
    const next = opts.next || {};
    const tools = Array.isArray(opts.tools) ? opts.tools : [];
    const extraRules = String(opts.extraRules || "").trim();
    const fullReminder = !!opts.fullReminder;
    const prevList = allowedListFromState(prev);
    const nextList = allowedListFromState(next);
    const added = nextList.filter((id) => !prevList.includes(id));
    const removed = prevList.filter((id) => !nextList.includes(id));
    const toolLines = tools.slice(0, 60).map((t) => {
      const name = t.name || "?";
      const props = (t.inputSchema && t.inputSchema.properties) || {};
      const args = Object.keys(props).join(", ");
      const desc = String(t.description || "").split("\n")[0].trim().slice(0, 90);
      return `  ${name}(${args})${desc ? " - " + desc : ""}`;
    });
    const head = fullReminder
      ? "[SNAPGENT TARGET SWITCH — FULL REMINDER]"
      : "[SNAPGENT TARGET SWITCH]";
    const lines = [
      head,
      `Active target(s): ${nextList.length ? nextList.join(" + ") : "none (chat only)"}`,
    ];
    if (removed.length) lines.push(`Removed target(s): ${removed.join(", ")} (do NOT call their tools)`);
    if (added.length) lines.push(`Added target(s): ${added.join(", ")}`);
    lines.push("Previous chat turns remain valid history, but ONLY the active target(s) above accept commands from now on.");
    if (toolLines.length) {
      lines.push("Available commands:");
      lines.push(...toolLines);
    } else if (nextList.length) {
      lines.push(`Call list_commands to inspect schemas for ${nextList[0]}.`);
    }
    if (extraRules) lines.push("", extraRules);
    return lines.join("\n");
  }

  return {
    DEFAULT_MODE,
    MAX_SERVERS,
    IDE_IDS,
    parseTargetSpec,
    parseCommand,
    extractPaths,
    pathInside,
    isServerReady,
    normalizeSessionState,
    allowedListFromState,
    resolve,
    formatPillLabel,
    buildSwitchDelta,
  };
})();

if (typeof module !== "undefined" && module.exports) module.exports = ZSTarget;
