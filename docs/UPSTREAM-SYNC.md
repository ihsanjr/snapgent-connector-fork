# Syncing with upstream

Upstream is [`herdodp/snapgent-connector`](https://github.com/herdodp/snapgent-connector). This fork started from upstream commit `62ae4ca` (17 Nov 2026) as a snapshot without shared git history. The 3.12.0 merge (`90bc38c`) joined the histories: upstream `ce4132a` (V3.9.15) is now an ancestor of `main`, so later syncs are ordinary merges.

## Routine sync

```bash
git remote add upstream https://github.com/herdodp/snapgent-connector   # once
git fetch upstream
git log --oneline HEAD..upstream/main          # what is new upstream
git checkout -b sync/upstream-<version>
git merge upstream/main
# resolve conflicts (rules below), then run every test suite
python -m pytest -q
for f in snapgent-extension/test-*.js; do node "$f"; done
node snapgent-app/test-app.js
```

Open a pull request from the sync branch and merge it after the tests pass.

## Conflict rules

These are the decisions made in the 3.12.0 merge. Apply them again when the same areas conflict.

| Area | Keep | Why |
|---|---|---|
| `bridge.py` handshake | Fork `Bridge.process_request` (Host check, pinned extension ID, tokens) | Upstream checks the Origin only. `_origin_allowed()` delegates to `snapgent_security.is_allowed_origin` |
| `bridge.py` live view | Upstream EventHub / SSE, served on `PORT + 2` (17615) | Fork's AI gateway already uses `PORT + 1`. The stream app is loopback-Host only and never sends `Access-Control-Allow-Origin: *` |
| `bridge.py` replay guard | Upstream | Runs before approvals; only caches successful results |
| `vscode_mcp.py` | Fork thin wrapper over `ide_mcp.py` | Port upstream detection changes into `ide_mcp.IDEProfile` / `active_folder_for` |
| `snapgent-app/extension/*` | Delete | The fork loads `snapgent-extension/` at runtime; this folder is generated and ignored |
| `bridge.exe`, `vscode_mcp.exe` | Delete | Binaries are built by the release workflow, not committed |
| `manifest.json` | Fork `key`, `tabs`, `nativeMessaging`, `www.google.com` AI Mode entries, plus upstream additions | The key pins the extension ID used by the bridge |
| Version numbers | Fork line (3.12.x) | Upstream uses 3.9.x |
| `core/main.js` session detection | Fork `verifySessionSignal` / `requiresPositiveAck` paths, upstream `isZsSignalText` in the default path | AI Mode needs the provider hooks |
| `core/main.js` chip renderer | Upstream incremental renderer plus fork `chipOwners` | Upstream fixes open-state loss |
| Remote-command observer | Created only while the feature is on | Fork tests count stray observers |
| Tests that read source text | Adjust the test, not the shipped code shape, unless the shape is the point | Several upstream tests slice `core/main.js` by anchors |

## Things to check after a sync

- `node --check` on `background.js`, `popup.js`, `core/main.js`, `core/handoff.js`.
- `manifest.json` parses and every provider entry still loads `core/guard.js` and `core/handoff.js` before `core/main.js`.
- New providers: add them to `PROVIDER_URLS` / `SUBAGENT_PROVIDER_URLS` in `background.js`, `SUPPORTED_HOSTS` in `popup.js`, `PROVIDER_HOSTS` / `HOST_TO_PROVIDER` in `snapgent-app/src/main.js`, and consider the handoff order in `core/handoff.js`.
- Bump the fork version in `manifest.json`, `bridge.py` (`BRIDGE_VERSION`) and `snapgent-app/src/preload.js`; `test_bridge.py` checks that the bridge and manifest match.
