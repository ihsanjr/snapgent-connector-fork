# CLAUDE.md

## nightshift

The nightshift plugin (`nightshift@nightshift`, from `camkeith/nightshift`) runs autonomous feature PMs, with one `claude` process per git worktree.

- **Identity.** A PM's identity is its `LEDGER.md` (`.claude/worktrees/pm-<slug>/LEDGER.md`), not its session. Assume the context is compacted away at any time, and resume from the ledger.
- **Ship boundary.** A PM never pushes, merges, or opens a PR into the release branch (`main` in this repo). Its authority ends at a PR into the staging branch.
- **Blockers.** On a blocker, a PM parks it in the ledger with the exact command a human must run, then continues with the next unblocked task. It does not halt, and it does not work around the blocker.
- **Sandbox.** `pm-provision.sh` and `pm-launch.sh` need the sandbox disabled. An agent can request that itself (`dangerouslyDisableSandbox: true`); the scripts do not need a human's terminal. The `!` prefix is sandboxed and will not work for them.
- **Repo facts.** `.nightshift/repo-facts.md` must exist, and a human must have reviewed it, before the first PM runs. Generate it with the plugin's `agents/repo-recon.md`.
