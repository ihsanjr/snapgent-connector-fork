# repo-facts.md: snapgent-connector fork

Recon date 2026-12-01. HEAD `a57a3d9` on `sync/upstream-v3.9.15`. Windows 11, Git Bash.

Line numbers cite HEAD `a57a3d9`, not the working tree. During recon another agent was renaming the
product ("Snapgent" to "Sub-In Connect") in the main checkout, with about 27 files modified and
uncommitted. Re-check a line number against your own base before you edit it.

"Scratch home" in this file means USERPROFILE and HOME both set to an empty temp directory. Every
verification below used both. Setting HOME alone was not tested.

---

## 1. Silent-corruption hazards (worst first)

**WORST HAZARD: The live Snapgent stack is machine-global, not per-worktree. The browser extension
only ever talks to port 17613. `start.bat` kills every bridge on the PC. `bridge.py
--install-native-host` re-points the user's browser at your worktree. Never run them, and never
treat browser QA as a test of your branch.**

### 1.1 The live stack (ports, browser pairing, bridge processes) is shared by everyone

- The extension's port is a literal with no override: `snapgent-extension/background.js:26`
  `const PORT = 17613;` and `:27-30` build `ws://127.0.0.1:17613` and `ws://localhost:17613`. The
  manifest CSP also pins it (`snapgent-extension/manifest.json:41`, `connect-src ... :17613`).
- The bridge port can be overridden: `bridge.py:60` `ZS_BRIDGE_PORT` (default 17613), `:61` gateway
  `ZS_GATEWAY_PORT` (default PORT+1), `:74` live view `ZS_BRIDGE_STREAM_PORT` (default PORT+2). Each
  bridge therefore takes 3 consecutive ports. Two bridges whose ports are fewer than 3 apart collide.
- Consequence: a bridge in your worktree on any other port is invisible to the browser. Port 17613
  belongs to whatever the human started, which is main-checkout code or a stale `dist/bridge.exe`
  (built 2026-11-21, `ls -la dist`). The tempting mistake: you exercise the feature in the browser,
  it works, and you report your branch verified. You tested someone else's code.
- `start.bat:58` runs `taskkill /F /T /IM bridge.exe`. `start.bat:61` force-stops every
  `python.exe`/`pythonw.exe` whose command line contains `bridge.py`. That kills every other PM's
  bridge and the human's bridge. `Linux_Start.sh:119` and `MacOS_Start.command:149-153` also kill a
  previous bridge PID.
- `--install-native-host` (`bridge.py:2770`) runs on every launch (`start.bat:39/41`,
  `Linux_Start.sh:103`, `MacOS_Start.command:134-136`). It writes
  `~/.snapgent/native-messaging/snapgent_native_host.cmd`, which runs the *current checkout's*
  `bridge.py` (`native_host.py:103-115`). It also writes a manifest and the HKCU registry keys
  `Software\{Google\Chrome,Microsoft\Edge,BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.snapgent.bridge`
  (`native_host.py:155-172`). After your worktree is removed, the human's extension pairing points
  at a deleted path. Nothing reports an error until the human next opens the browser.
- At recon, nothing was listening on 17613-17616 or 21118 (`netstat -ano`, no LISTENING match).
- If a task truly needs a running bridge, copy the isolation the Electron app uses
  (`snapgent-app/src/main.js:221-230`):
  - set free ports in `ZS_BRIDGE_PORT` and `ZS_GATEWAY_PORT`;
  - set ephemeral `SNAPGENT_AUTH_TOKEN` and `SNAPGENT_APPROVER_TOKEN` (the env var wins over the
    token file, `snapgent_security.py:238`, `:271`);
  - use a scratch home;
  - set `ZS_WORKSPACE` (`ide_mcp.py:184`).

  Without `ZS_WORKSPACE`, the IDE tools read the human's `~/.snapgent/active-workspace.json`
  (`ide_mcp.py:193`) and act on the human's open VS Code workspace. These knobs exist in the code.
  A full bridge run with them was not tested.

### 1.2 Plain `python -m pytest` reads and creates the real `~/.snapgent` token files

- Token paths are computed at import time from `Path.home()` (`snapgent_security.py:16-17`).
  `bridge.Bridge()` with no token arguments uses them (`bridge.py:596-604`). `ensure_*` returns an
  existing file or writes a new one (`snapgent_security.py:242-246`, `:276-282`).
- Verified with a scratch home. The full suite created `<home>/.snapgent/approver-token`.
  `python -m pytest test_bridge.py` on its own created **both** `auth-token` and `approver-token`.
- The two runs differ because `test_ai_gateway.py:480` sets `os.environ["SNAPGENT_AUTH_TOKEN"] =
  "do-not-leak"` and never restores it. That value leaks into every later test in the process, so
  token isolation depends on file order. When you run one file, `test_bridge.py:77` `Bridge()`
  reaches the real auth-token.
- Nothing in the suite rotates the real tokens. `rotate_tokens` is only called on temp files
  (`test_security.py:75`), and `ensure_approver_token` only overwrites when approver equals caller
  (`:276`). Against the real home the suite reads the tokens, or creates them if they are missing.
  The human forbids touching `~/.snapgent` at all, so always use the scratch-home command in
  section 2. That form was verified: 130 passed.

### 1.3 One global Python and no virtualenv

- `which pytest` resolves to `Python311\Scripts\pytest`, and `pip --version` to
  `Python311\Lib\site-packages`.
- There is no `requirements*.txt`, `pyproject.toml`, `setup.cfg` or `Pipfile` (`ls`: not found).
- Every PM, and the human's live bridge, share one site-packages. If one PM runs `pip install -U`,
  test results change in every worktree without any error. The tempting mistake: you hit an import
  error and pip-install globally. Use a scratch venv instead. Verified: `python -m venv` plus
  `pip install` works in `$TMPDIR` in about a minute.
- Use only `python` (3.11.9, the same version CI uses, `ci.yml:16`). Two other commands look valid
  and are wrong:
  - `python3` is the Microsoft Store stub. It exits 49 with "Python was not found; run without
    arguments to install from the Microsoft Store...".
  - `py -3` is Python 3.14.7 without `aiohttp` or `cryptography` (import probe: MISSING).

### 1.4 The machine is near its memory and disk limits

- `Win32_OperatingSystem` at recon: CommitLimit 23008 MB, **free commit 998 MB**, 16 GB RAM, about
  2 GB physical free. `df`: C: 95% used (15 G free), F: 14 G free.
- Earlier runs already failed for this reason:
  - `rust/_port_security.log:3`: "LLVM ERROR: IO failure on output stream: no space on device";
  - `snapgent-android/app/replay_pid22132.log` is a JVM crash replay from 2026-11-30 21:54;
  - `docs/HANDOFF.md:40` lists the reduced-memory Gradle settings.
- Several concurrent PMs can exhaust the commit charge. An allocation failure looks like a flaky
  test or a crash in your code. The tempting mistake: you debug source. Run one heavy job at a time.
  The human forbids Gradle builds here.

### 1.5 `pytest` from the main checkout breaks once any PM worktree exists

- `pytest.ini:5` replaces `norecursedirs` and does not list `.claude`.
- Simulated with a HEAD export nested at `.claude/worktrees/pm-demo/`. Running `python -m pytest`
  from the outer root gave `import file mismatch: imported module 'test_ai_gateway' has this
  __file__ attribute ... which is not the same as the test file we want to collect`, then
  "Interrupted: 10 errors during collection", exit 2.
- pytest's HINT ("remove __pycache__ / .pyc files and/or use a unique basename for your test file
  modules") is wrong here. Renaming test files changes source to fix an environmental cause.
- Two fixes, both verified with 130 passed: run pytest from inside your own worktree root, or from
  the main root with `--ignore=.claude`.

### 1.6 `.claude/worktrees/` is not gitignored

- `git check-ignore -v` matched `.claude/settings.local.json` only, via `*.local.json` at
  `.gitignore:6`. `.claude/worktrees/pm-x/LEDGER.md` matched nothing.
- In the main checkout, stage explicit paths. Never use `git add -A` or `git add .` there (the
  consequence is in UNVERIFIED).

### 1.7 Broad `.gitignore` patterns silently drop new files

- Patterns: `.gitignore:6` `*.local.json`, `:17` `*.key`, `:34` `logs/`, `:35` `*.log`,
  `:37` `probe.py`, `:48` `env/`, `:71` `build/`, `:72` `dist/`, `:82` `*.zip`, `:85` `*.spec`
  (except `bridge.spec` and `vscode_mcp.spec`), `:93` `*.tmp`, `:107` `rust/`.
- A new source file or directory matching any of these is never committed, and the PR looks
  complete. Before committing, run `git status --short --ignored` and look for files you created.

### 1.8 The Electron app silently prefers a stale copy of the extension

- `snapgent-app/src/main.js:319-325` loads `snapgent-app/extension/` whenever it contains
  `core/main.js`. Only otherwise does it load `../snapgent-extension/`.
- `npm run sync` and `npm run dist` (`snapgent-app/package.json:9`, `:12` predist) fill that folder.
  It is gitignored (`.gitignore:63`).
- After one sync, your edits to `snapgent-extension/` no longer reach the app. Today the folder
  holds 0 files (`find snapgent-app/extension -type f`). Do not run sync or dist.

### 1.9 Main checkout only: root `.py` files are hard-linked into gitignored `rust/_pystage/`

- `fsutil hardlink list` shows 11 root files that are the same file as `rust/_pystage/<name>`:
  `ai_gateway.py`, `antigravity_mcp.py`, `ide_mcp.py`, `native_host.py`, `snapgent_mcp.py`,
  `snapgent_security.py`, `test_ai_gateway.py`, `test_antigravity_mcp.py`,
  `test_approval_modes.py`, `test_security.py`, `test_snapgent_mcp.py`.
- An in-place edit in the main checkout also changes the Rust port's Python baseline. Other files
  have already been unlinked and diverged (root `bridge.py` is 127500 bytes, the `_pystage` copy
  103347).
- Worktrees have no `rust/` at all, so this only matters when editing the main checkout.

### 1.10 A real phone is attached through a single shared adb

- `android_mcp.py:316-330` picks `ANDROID_SERIAL` or the only connected device. `adb version`
  works (1.0.41).
- Commit `47b7731` records the human's real phone. Live `android_mcp.py` or `snapgent_remote.py`
  calls send real taps and typing.
- The tests use `FakeAdb` (`test_android_mcp.py:24`, `:57`) and are safe.

---

## 2. Tests and lint

**Python.** Run from your worktree root. Verified: 130 passed in 18.6-23 s, exit 0.

```bash
H="$TMPDIR/pm-<slug>-home"; mkdir -p "$H"
USERPROFILE="$(cygpath -w "$H")" HOME="$H" python -m pytest -q -p no:cacheprovider
```

- Exit codes are honest. A collection error gave exit 2.
- Check the progress line for `s`. Bridge websocket tests skip if `websockets` is missing
  (`test_bridge.py:133` and others), and `test_remote.py:115` skips the same way. The current global
  Python skips 0.
- The tests do not depend on `config.json`. A fresh `git archive HEAD` export without it passed 130.
- No live services are needed. Servers bind port 0 (`test_bridge.py:81-82`, `test_remote.py:124`),
  adb is faked, and `fetch` is mocked (`snapgent-extension/test-aimode.js:951`).

**Node.** 14 files: 12 `snapgent-extension/test-*.js`, `snapgent-app/test-app.js`,
`snapgent-vscode/test-extension.js`.

- All passed with rc=0 in about 52 s total. The slow ones are `test-background.js` (19 s),
  `test-chatgpt.js` (12 s) and `test-aimode.js` (8 s). Local Node is v26.13.1; CI uses 20
  (`ci.yml:28`).
- No `npm install` is needed. No `node_modules` exists anywhere, and everything passed.
- **The documented loop hides failures.** `for f in snapgent-extension/test-*.js; do node "$f"; done`
  (README.md:277, docs/UPSTREAM-SYNC.md:15, docs/HANDOFF.md:61) returns only the **last** file's
  exit code. Demonstrated: a failing first file plus a passing second file gave loop exit=0. Each
  file sets `process.exitCode = 1` correctly (for example `test-guard.js:9`). Use:

  ```bash
  rc=0; for f in snapgent-extension/test-*.js snapgent-app/test-app.js snapgent-vscode/test-extension.js; do node "$f" || { echo "FAIL $f"; rc=1; }; done; echo "rc=$rc"
  ```

- `npm test` in snapgent-app is `node test-app.js` (`snapgent-app/package.json:10`).
  `snapgent-vscode/package.json` has no scripts.

**Lint.** There is none. `git ls-files` finds 0 eslint, prettier, ruff, flake8, pylint or mypy
config files.

- CI's only static check is `node --check` on 10 JS files (`ci.yml:31-34`, `:51`, `:63-67`). That is
  a syntax check only, and it does exit 1 on a syntax error (demonstrated).
- There is no Python lint or type check anywhere. "CI green" means the syntax is valid and the unit
  tests pass, nothing more.

**CI will fail when this branch reaches `main`.**

- `ci.yml:18` installs `pytest websockets aiohttp`. But `remote_protocol.py:52` imports
  `cryptography` at module level, and `test_remote.py:8` imports `remote_protocol`.
- In a clean venv with exactly CI's packages: `ModuleNotFoundError: No module named 'cryptography'`,
  then "Interrupted: 1 error during collection", exit 2. The **whole** Python job fails, not one
  test.
- `release.yml:22` installs `pyinstaller pytest websockets`, with neither `aiohttp` nor
  `cryptography`.
- README.md:273 lists `cryptography`, so the README is right and the workflows are wrong.
- The tempting mistake: you make the import optional in `remote_protocol.py`. The fix belongs in the
  workflow's pip line.

**Android.** Not run, because the human forbids it (commit limit). CI job `build-android-app`
(`ci.yml:70-86`) was added in `edf5d42` and has never executed. No CI run exists on this branch
(see section 3).

---

## 3. Ship boundary and CI

- There are 2 workflows: `.github/workflows/ci.yml` and `release.yml`.
- **`ci.yml:3-7` runs only on push or PR to `main`/`master`, with no path filters.** A PR into any
  other branch, including a staging branch, gets zero CI. You are the only test gate.
- **Production is a tag.**
  - `release.yml:3-8` triggers on `v*`/`V*` tag pushes and `workflow_dispatch`.
  - The `publish-release` job (`release.yml:62-76`, `if: startsWith(github.ref, 'refs/tags/')`)
    publishes a public GitHub Release with `bridge.exe`, `vscode_mcp.exe`, a bundle zip and a VSIX,
    using `permissions: contents: write` (`:10-11`).
  - Both repos are public (API: `private: False`).
  - There are 29 local tags, 27 of them `^[vV]`. Origin has only `v1.0.0`.
  - None of the 27 tagged commits contains `release.yml` (checked: 0 of 27), so pushing *those* tags
    triggers nothing.
  - A **new** `v*`/`V*` tag on any commit that has `release.yml` publishes. `release-notes/v3.12.0.md`
    exists, and `docs/HANDOFF.md:17` says "Not tagged", which tempts a "finish the release" move.
    Never create or push tags.
- **Nothing is gated.**
  - `grep -R` across workflows finds no `environment:`, no `concurrency:`, no `paths:`. The only
    condition is `release.yml:64`.
  - `main` is unprotected on origin and on upstream (API `branches/main`: `protected = False`).
- **Branch practice versus the docs.**
  - The fork has had exactly **one** PR ever: #1, `ccr-a105697c-kajcrn` into `main`, still open.
    `main` grows by direct pushes.
  - `main` has been **rewritten and force-pushed**. CI ran on `127213b`, `df0a18b`, `0f12320` and
    `97da87e`. Those commits exist locally but are not ancestors of `main`, which carries the same
    subjects as `0ecb327`, `8a2cdf3`, `77289c3` and `ce6fc38`. Two more CI SHAs (`637baf1`,
    `b84ff2b`) do not exist locally at all. Do not assume a SHA you recorded stays reachable.
  - `sync/upstream-v3.9.15` is 173 commits ahead of `main` and 0 behind (`git rev-list --count`). It
    holds the upstream merge `90bc38c` and all of the v3.12.0 work. 2 commits are unpushed:
    `a57a3d9` and `84c7ad4`. `docs/UPSTREAM-SYNC.md:19` says to open a PR from the sync branch; none
    exists.
  - **No branch named staging or develop exists.** The origin heads are only `ccr-a105697c-kajcrn`,
    `main` and `sync/upstream-v3.9.15`. CLAUDE.md names `main` as the release branch but does not
    name the staging branch. Ask the human; do not guess.
- **`gh` cannot be used.**
  - `gh auth status` prints "You are not logged into any GitHub hosts. To log in, run: gh auth login".
  - `%APPDATA%\GitHub CLI` does not exist, and no `GH_*` or `GITHUB_*` env var is set.
  - This is not a sandbox artifact: `git ls-remote` to GitHub works in the same shell.
  - A PM cannot open a PR. Park it with the human command `gh auth login`. Do not hunt for tokens.
- The `upstream` remote, including its push URL, is `https://github.com/herdodp/snapgent-connector`,
  someone else's project (`git remote -v`). Never push there.

---

## 4. Worktree provisioning

- A fresh worktree has 165 tracked files and about 4.8 MB (`git archive HEAD` export). Running the
  tests needs no install (global Python 3.11 plus Node, see section 2).
- **A fresh worktree does NOT get these:**
  - `CLAUDE.md`: untracked (`git ls-files CLAUDE.md` returns 0). The nightshift rules live in the
    main checkout only.
  - `.nightshift/repo-facts.md` (this file): untracked and not ignored. Read it at the main checkout
    path.
  - `config.json` (`.gitignore:4`). The tests do not need it. A running bridge does.
    `setup-config.py` can create one from nothing (`setup-config.py:390-392`), but it only writes
    `mcpServers`. The main checkout's `config.json` also has `aiProviders` (ollama, lmstudio,
    openrouter) and `routing` sections that no script writes (`git grep aiProviders` over the
    setup scripts and launchers: no hits). A bridge in your worktree routes the AI gateway
    differently from the human's. The file may hold API keys; never `git add -f` it.
  - `snapgent-android/local.properties` (`snapgent-android/.gitignore:4`), which holds `sdk.dir`.
    `ANDROID_HOME` and `ANDROID_SDK_ROOT` are not set in the environment.
  - `rust/`: the entire Rust port and `_pystage` (`.gitignore:107`).
  - `.snapgent/skills/{llm-council,security-audit,trufflehog}` and `.snapgent/HANDOFF.md`
    (ignored). Only `.snapgent/skills/{Unslop,commit-message}/SKILL.md` are tracked.
  - `.vscode/settings.json` (VS Code pytest discovery only).
- Existing worktrees: only the main checkout (`git worktree list`). `.claude/worktrees/` does not
  exist yet.
- `core.autocrlf=true` comes from the system gitconfig. `.gitattributes` pins `*.sh`, `*.command`
  and `gradlew` to LF and `*.bat` to CRLF.

---

## 5. Denied commands, and the right verb instead

**No deny list exists.** All applicable settings files were checked:

- `~/.claude/settings.json`: deny `[]`;
- `~/.claude/settings.local.json`: deny `[]`, 14 allow;
- project `.claude/settings.local.json`: 1 allow (a pytest command);
- project `.claude/settings.json`: absent;
- `C:\ProgramData\ClaudeCode\managed-settings.json` and `C:\Program Files\ClaudeCode\managed-settings.json`: absent.

No file has a `sandbox` key. `PreToolUse` and `PermissionRequest` hooks run `coucou-hook.exe` and
an insomnia stay-awake `agent-hook.js`. Nothing below is blocked, so the discipline is yours.

| Command | Why it is dangerous | Do this instead |
|---|---|---|
| `python bridge.py --rotate-tokens` (`bridge.py:2791`) | Breaks the human's extension pairing, the VS Code companion, and every external :17614 API key. Listed as routine in `docs/HANDOFF.md:65` and README.md:235 | Never. Park it for the human |
| `python bridge.py --print-token` / `--print-approver-token` (`:2781`, `:2784`) | Writes a live secret into your transcript | Use ephemeral env tokens (1.1) |
| `--install-native-host`, `start.bat`, `Linux_Start.sh`, `MacOS_Start.command` | Rewrite the global registry and launcher, and kill bridges (1.1) | Run `bridge.py` directly with the env knobs and a scratch home |
| Plain `python -m pytest` | Touches the real `~/.snapgent` (1.2) | The scratch-home command in section 2 |
| `python -m pytest` from the main root | Collection errors after worktrees exist (1.5) | Run inside your worktree, or add `--ignore=.claude` |
| `pip install ...` into the global Python | Shared site-packages (1.3) | Scratch venv |
| `python3`, `py -3` | Store stub, and 3.14 without dependencies | `python` |
| `snapgent-android/gradlew ...` | Commit limit; the human forbids it | Park it |
| cargo / rust-anything in `rust/snapgent-security-rs` | Records real tokens; C: is nearly full; shared target dir `C:\Users\ENKIU\AppData\Local\rust-anything\target` (`rust/_port_security.log:3`) | Only with USERPROFILE and HOME on scratch, per the human. `rust/` is not in worktrees |
| `npm run sync` / `npm run dist` (snapgent-app) | Creates the stale shadow copy (1.8) | Do not run them |
| `git tag v*`, `git push --tags` | Public release (section 3) | Never |
| `git push upstream ...` | Pushes to someone else's repo | Never |
| Push or PR into `main` | Ship boundary (CLAUDE.md) | PR into the staging branch only; ask the human which branch |
| Live `android_mcp.py` / `snapgent_remote.py` | Acts on the human's real phone (1.10) | Use the fake-adb tests |
| `taskkill /IM python.exe` and similar | Kills the human's processes. `python.exe` PID 7248 and `pythonw.exe` PID 9036 were running at recon, purpose unknown | Kill only PIDs you started |
| Worktree cleanup | | `git worktree remove <path>`, then `git worktree prune` |

### Environment denials and misleading errors

Probed by running commands in the recon shell, a subagent shell. PM shells may differ; see
UNVERIFIED.

- These writes succeeded: repo, `%TEMP%`, `~`, `~/.config`, `~/.gradle`,
  `%LOCALAPPDATA%\npm-cache`, the pip cache, `%APPDATA%`, `F:\`. `git ls-remote` to both remotes
  worked, unauthenticated GitHub REST worked, pip install from PyPI worked, and binding a local port
  worked (port-0 websocket tests pass). No sandbox denial was observed.
- Error texts seen in this repo whose obvious remedy is wrong:
  - "Python was not found; run without arguments to install from the Microsoft Store..." comes from
    `python3`. Do not install anything; use `python`.
  - "You are not logged into any GitHub hosts" is genuinely true here. Under a sandbox, the same text
    could come from a blocked config read. Run `test -d "$APPDATA/GitHub CLI"` and test the network
    before concluding anything.
  - pytest "import file mismatch" with its `__pycache__`/rename HINT is caused by nested worktrees
    (1.5).
  - `ModuleNotFoundError: No module named 'cryptography'` means the wrong interpreter (`py -3`) or
    CI's package list. Do not pip-install globally.
  - "LLVM ERROR: IO failure on output stream: no space on device" means disk; C: is 95% full.
- **Rule 1:** never diagnose infrastructure from error text alone.
- **Rule 2:** never run a remedy that an error message suggests when the failure might be
  environmental. That covers Store installs, deleting caches and renaming tests, chown or ownership
  fixes, global pip upgrades, and `gh auth` with a token you found somewhere.

---

## 6. Stale documentation and known-false facts

- `docs/UPSTREAM-SYNC.md:3` says "upstream `ce4132a` (V3.9.15) is now an ancestor of `main`".
  **False.** `git merge-base --is-ancestor ce4132a main` fails, and `90bc38c` is not in `main`. Both
  are only in `sync/upstream-v3.9.15`. `docs/HANDOFF.md:11` states it correctly ("of the branch").
- `docs/UPSTREAM-SYNC.md:31` says "The fork loads `snapgent-extension/` at runtime". This is only
  half true: the app prefers the staged folder when it exists (1.8).
- `docs/UPSTREAM-SYNC.md:19` says "merge it after the tests pass". CI will fail on `cryptography`
  (section 2).
- README.md:277, `docs/UPSTREAM-SYNC.md:15` and `docs/HANDOFF.md:61` give the Node loop that hides
  failures (section 2).
- `docs/HANDOFF.md:16` says "Python 129 pass". The current count is **130**.
- `docs/HANDOFF.md:65` and README.md:235 present `--rotate-tokens` as a routine command. It is not
  for agents.
- README.md:273 (with `cryptography`) disagrees with `ci.yml:18` and `release.yml:22`. The README is
  right.
- `.snapgent/HANDOFF.md` (ignored, mtime 2026-11-22) is stale private scratch. `docs/HANDOFF.md` is
  the current one (`docs/HANDOFF.md:5`).
- Task queues: none exist. There is no tasks, todo or issues directory. `docs/ROADMAP.md` is a
  document, last changed in `edf5d42` (2026-11-30). `release-notes/` has 16 files, one per version.

---

## UNVERIFIED

- Whether PM sessions run under a sandbox, and what it denies. Every probe ran in a recon subagent
  shell, and no `sandbox` config exists in any settings file. CLAUDE.md implies a sandbox exists for
  PMs.
- Whether `coucou-hook.exe` (the PreToolUse/PermissionRequest hook) can deny a tool call.
- Which directory the human's browser loads the unpacked extension from. Whether the human normally
  runs the bridge from the main checkout or from `dist/bridge.exe`.
- That GitHub Actions' default bash uses `-e`, so the CI loop (`ci.yml:37-40`) stops at the first
  failing file. If it does not, CI hides failures the same way the local loop does.
- That the ubuntu-latest setup-python 3.11 lacks `cryptography`. The CI collection failure was
  reproduced only in a clean local venv.
- What `git add -A` in the main checkout does with nested worktrees. The expected result is
  embedded-repo gitlinks; not tried.
- Whether `git push origin` succeeds non-interactively through Git Credential Manager
  (`credential.helper=manager`). Not tried.
- Whether Claude Code running in `.claude/worktrees/pm-<slug>/` finds the main checkout's untracked
  `CLAUDE.md` through parent-directory lookup.
- Android: whether the build and tests pass, the exact error when `local.properties` is missing, and
  the claim in `docs/HANDOFF.md:16` that 8 Kotlin tests pass. Gradle was not run, per the human.
- The cost of installing and running the Electron app (`snapgent-app` `npm install`). Not tried.
- The Rust crate. Not built.
- The exact Windows error text when the commit limit is exhausted. It was not observed during
  recon.
- The size of `~/.gradle` (`du` timed out at 60 s).
- Whether HOME alone, without USERPROFILE, redirects `Path.home()`. Only both together were tested.
- Not checked at all: `CHANGELOG.md`, `docs/index.html`, `docs/ANDROID.md`, `docs/REMOTE.md`,
  `docs/CONTEXT-RELAY.md`, the content of `docs/ROADMAP.md`, `snapgent-extension/README.md`, and
  the VS Code companion's writes to global settings (beyond `snapgent-vscode/extension.js:868`
  updating the global `snapgent.bridgePort`).
