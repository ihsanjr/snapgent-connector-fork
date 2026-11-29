# SnapgentV3 - Project Handoff (`.snapgent/HANDOFF.md`)

Terakhir diperbarui: 2026-11-28, branch `ccr-a105697c-kajcrn`, HEAD `127213b` (v3.11.0).

## 1. Status Saat Ini

| Komponen | Versi | Sumber |
|---|---|---|
| Ekstensi browser | 3.11.0 | `snapgent-extension/manifest.json` |
| Bridge (`BRIDGE_VERSION`) | 3.10.0 | `bridge.py` (**tidak sinkron, lihat bagian 4**) |
| Companion VS Code / Antigravity | 0.5.0 | `snapgent-vscode/package.json` |
| Snapgent App (Electron) | 0.2.0 (belum ada rilis; installer terbaru 0.1.1) | `snapgent-app/package.json` |

**Hasil verifikasi terakhir (2026-11-28):**
- `node snapgent-extension/test-background.js`: 84 PASS, 0 FAIL.
- `python3 -m pytest -q test_ai_gateway.py test_bridge.py`: 25 passed, 5 skipped. Skip terjadi karena `websockets` tidak terpasang di lingkungan ini. CI memasangnya, jadi jalur WebSocket tetap diuji di sana.

**Sudah ter-commit (tidak lagi "belum di-commit"):**
- Gateway: cooldown rate-limit HTTP 429, reorder kandidat, cache tool read-only dengan TTL, endpoint `/health` dan `/metrics` (`ai_gateway.py`, `test_ai_gateway.py`).
- Tombol **Cancel Subagents** di popup, dan `cancelAllSubagents` di `background.js` (commit `0f12320`).
- `.github/workflows/ci.yml`, `build_bridge.bat`, `bridge.spec`, `vscode_mcp.spec`, dan `.gitignore` yang sudah memperbolehkan file `*.spec` (commit `df0a18b`, `0f12320`).

## 2. Kapabilitas yang Sudah Ada

1. **Provider dan alias subagent (`snapgent-extension/background.js`)**
   - 13 provider kanonis: `chatgpt`, `claude`, `gemini`, `aimode`, `deepseek`, `kimi`, `glm`, `qwen`, `arena`, `meta`, `ptero`, `grok`, `mistral`.
   - Alias di `SUBAGENT_PROVIDER_ALIASES`. Provider yang tidak dikenal mengembalikan error dengan daftar provider yang didukung.
2. **Subagent multi-tab**
   - `spawn_subagent` (satu tab) dan `spawn_subagents` (paralel, maksimal 6 tab via `Promise.all`).
   - Fokus tab diatur lewat `enqueueSubagentFocus`. Provider `chatgpt`, `gemini`, `aimode`, `qwen`, dan `deepseek` memakai `holdUntilDone` agar streaming tidak tertahan karena throttling background.
   - Stage sesi (`creating_tab`, `loading_tab`, `handshaking_content_script`, `running_task`) dan pembersihan lewat `settleSubagent` dan `chrome.tabs.onRemoved`.
3. **Gateway dan approval (`ai_gateway.py`, `snapgent_security.py`, `bridge.py`)**
   - Auth token terpisah untuk caller dan approver. Tool berisiko ditahan di antrean `approval_id`.
   - Tool-calling OpenAI untuk `browser/*`, batch paralel server-side (`POST /v1/subagents/batch`), dan emergency stop.
4. **Companion VS Code (`snapgent-vscode` v0.5.0)**
   - Diagnostics ke `~/.snapgent/diagnostics.json`, terminal terintegrasi untuk `run_command`, diff preview dengan Accept/Revert, copy context bundle, dan Emergency Stop Subagents.
5. **Setup:** target Word (`.docx` lewat `uvx`), EffectCraft, dan Roblox Studio MCP (macOS).

## 3. Roadmap & Item Terbuka

- [ ] **AI Mode (`aimode`)**: provider baru di v3.11.0. Verifikasi live belum dicatat. Jalankan `spawn_subagent` dengan `provider: "aimode"` sekali di browser sungguhan.
- [ ] **Verifikasi live filter `UI_NOISE` Gemini** (`providers/gemini.js`) setelah reload ekstensi. Belum tercatat.
- [ ] **Provider `claude` untuk subagent**: tertunda karena akun organisasi diblokir. Belum diverifikasi ulang.
- [ ] **Snapgent App: subagent belum berfungsi.** App memuat script kanonis `snapgent-extension/`, tetapi handler pesan di `handleRuntimeMessage` (`snapgent-app/src/main.js`) hanya menangani `status`, `ping`, `list_tools`, `call_tool`, `restart_mcp`, dan `reconnect`. Pesan `spawn_subagent`, `spawn_subagents`, dan `zs-subagent-*` belum ditangani, sehingga subagent di app akan mengembalikan "unknown message". Port orkestrasi subagent ke handler itu. Target lama `snapgent-app/extension` sudah tidak ada. Folder itu hanya di-stage dari `snapgent-extension/` saat build (`scripts/sync-assets.js`).
- [ ] **Companion `.vsix`, sisa roadmap**: belum diverifikasi di kode, yaitu indikator status bar bridge (port 17613) dengan tombol start/restart, pelacakan multi-window, log aktivitas MCP real-time di sidebar, dan manajer `.snapgent/skills/`. Diff preview, terminal, dan diagnostics sudah selesai di v0.3.0 sampai v0.4.0.

## 4. Ketidaksesuaian yang Perlu Diputuskan

1. **Versi bridge belum sinkron.** `bridge.py` masih `BRIDGE_VERSION = "3.10.0"`, padahal ekstensi sudah 3.11.0. README meminta angka `ext` dan `bridge` di popup sama. Jika ini tidak disengaja, naikkan `BRIDGE_VERSION` lalu build ulang `bridge.exe`. Jika memang sengaja (CHANGELOG menyebut bridge bisa tetap di versi lama), dokumentasikan aturannya.
2. **Snapgent App belum punya rilis baru.** Source di 0.2.0, tetapi README masih menautkan installer 0.1.1.
3. **Konfigurasi lokal tidak ikut di repo.** `config.json` dan `~/.snapgent/*` di-gitignore. Jangan simpan path mesin pribadi di dokumen yang di-commit.

## 5. Langkah Berikutnya
1. Putuskan item 4.1, lalu sinkronkan versi jika perlu.
2. Verifikasi live `aimode` dan `UI_NOISE` Gemini, lalu catat hasilnya di bagian ini.
   Setelah itu, port subagent ke app (lihat item roadmap "Snapgent App").
3. Untuk Companion `.vsix`, cek kode item yang belum diverifikasi, lalu kerjakan yang masih kurang.

## 6. Cara Verifikasi
```bash
node --check snapgent-extension/background.js
node snapgent-extension/test-background.js
node snapgent-extension/test-aimode.js
pip install pytest websockets
pytest -q test_ai_gateway.py test_bridge.py
```
