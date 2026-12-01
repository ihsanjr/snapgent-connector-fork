# Snapgent Remote: control an Android phone over the internet

Snapgent Remote connects a phone and a Windows (or macOS/Linux) computer that are on different networks, in the style of RustDesk: the phone shows an **ID** and a **password**, the computer connects through a **relay**, and everything after the handshake is end-to-end encrypted. The AI in your browser (through `android_mcp.py`) or you yourself (through the live view) can then see the screen, tap, swipe, type and open apps.

Use it only with phones you own or are allowed to manage. The phone always shows a notification while Snapgent Remote runs, and you can stop it from there.

```
 Android phone                       relay (yours)                      Windows PC
┌──────────────────┐   wss  ┌────────────────────────────┐  wss   ┌──────────────────────────┐
│ Snapgent Remote  │ ─────▶ │ snapgent_relay.py           │ ◀───── │ android_mcp.py  (AI)     │
│ app (APK)        │        │ pairs ID ↔ controller,      │        │ snapgent_remote.py view  │
│ accessibility +  │ ◀───── │ forwards encrypted frames   │ ─────▶ │ (you, in a browser tab)  │
│ foreground svc   │        │ never holds keys            │        │                          │
└──────────────────┘        └────────────────────────────┘        └──────────────────────────┘
        └──────────────── P-256 ECDH + AES-256-GCM, end to end ────────────────┘
```

## What you need

| Part | Where | What |
|---|---|---|
| App | phone, Android 11+ | `snapgent-android` APK |
| Relay | any host both sides can reach | `python snapgent_relay.py` (needs `aiohttp`) |
| Controller | your computer | `snapgent_remote.py` / `android_mcp.py` (needs `websockets`, `cryptography`) |

```
python -m pip install --user websockets aiohttp cryptography
```

## 1. Run a relay

The relay must be reachable from the phone's network and from the computer. Pick one:

**A. A small VPS (most reliable).** Open TCP port 21118 (or put it behind a reverse proxy with TLS):

```
python snapgent_relay.py --host 0.0.0.0 --port 21118 --key <long-random-relay-key>
```

Use `wss://` through a reverse proxy (Caddy, nginx) with a certificate; plain `ws://` works but exposes metadata (not content) to the network.

**B. Your own PC + a tunnel (no VPS).** Run the relay on the PC and publish it:

```
python snapgent_relay.py --host 127.0.0.1 --port 21118 --key <relay-key>
cloudflared tunnel --url http://127.0.0.1:21118          # prints https://<random>.trycloudflare.com
```

The relay URL is then `wss://<random>.trycloudflare.com/ws`. Tailscale Funnel (`tailscale funnel 21118`) works the same way.

**C. Same Tailscale network.** If both devices run Tailscale, use the PC's Tailscale IP: `ws://100.x.y.z:21118/ws`.

`--key` keeps strangers from routing traffic through your relay. It does not protect the phone; the phone's password and pairing keys do. `GET /health` reports how many phones and sessions are live.

## 2. Install the app

Build it (or take the `snapgent-remote-debug-apk` artifact from CI):

```
cd snapgent-android
gradlew.bat assembleDebug            # Windows; ./gradlew on macOS/Linux
# APK: snapgent-android/app/build/outputs/apk/debug/app-debug.apk
```

Install with `adb install app/build/outputs/apk/debug/app-debug.apk`, or copy the APK to the phone and open it (allow "Install unknown apps" for your file manager).

On the phone:

1. Open **Snapgent Remote**. It shows **Your ID** (9 digits) and a **Password** (8 characters).
2. Enter the relay URL (and relay key), tap **Save**.
3. Tap **Open Accessibility settings** and turn on **Snapgent Remote control**. Android warns that the app can see the screen and act for you; that is exactly what it does.
4. Tap **Allow running in background** and accept. Without it, Doze cuts the relay connection once the screen is off.
5. Tap **Start**. The notification says `Online · ID 123 456 789`.

## 3. Pair the computer (once)

Type the password on the computer, not in an AI chat:

```
python snapgent_remote.py pair --relay wss://relay.example.com/ws --id 123456789 --relay-key <relay-key>
Password shown on the phone: ********
Paired with samsung SM-A525F (Android 14).
```

The computer now holds a random 256-bit pairing key in `~/.snapgent/remote-devices.json`, and the phone lists it under **Paired computers** (remove it there to revoke). After pairing, the password is no longer needed; tap **New password** on the phone if you shared it anywhere.

## 4. Use it

**From the AI.** Choose the **android** MCP target in the snapgentV3 bar and ask, for example:

> "Connect to my phone 123456789 and tell me what is on the screen."

The AI calls `remote_connect {"device_id": "123456789"}` (approval prompt in Ask mode), then the normal Android tools act on that phone:

| Works over the internet | Needs adb (USB/LAN only) |
|---|---|
| `screen_capture`, `get_ui_tree`, `find_element`, `get_device_info`, `get_current_app`, `list_packages`, `get_notifications`, `tap`, `tap_element`, `long_press`, `swipe`, `scroll`, `type_text` (any language, emoji included), `press_key` (back, home, recents, notifications, quick_settings, power, lock, screenshot, enter), `launch_app`, `open_url` | `shell`, `install_apk`, `uninstall_app`, `push_file`, `pull_file`, `read_logcat`, `stop_app`, `pair_device`, `connect_wifi`, `enable_tcpip` |

`get_remote_status` shows the session and paired phones; `remote_disconnect` ends it. Passing an adb `serial` sends a call to the USB phone even while a remote session is open.

**Yourself, RustDesk style.**

```
python snapgent_remote.py view 123456789
```

opens `http://127.0.0.1:17616/<secret>/`: the phone screen refreshes about once a second; click to tap, drag to swipe, hold to long-press, buttons for Back / Home / Recents / Notifications, and a text box that types into the focused field.

Other commands: `snapgent_remote.py devices`, `info <id>`, `forget <id>`.

## Security model

- **End-to-end.** Each session runs an ephemeral P-256 ECDH, authenticated by the password (PBKDF2-SHA256, 100,000 rounds) or by the pairing key, through HKDF-SHA256. Frames are AES-256-GCM with per-direction keys and counters; replays and reordering are rejected. The relay only forwards ciphertext.
- **Mutual confirmation.** Both sides prove the key with HMACs over the full transcript before any command runs.
- **Brute force.** Five wrong passwords make the phone generate a new one and refuse handshakes for a minute.
- **ID ownership.** The relay binds each ID to a secret token the phone generated, so another phone cannot take over a live ID.
- **Visible and revocable.** Control needs the accessibility switch and a started session; the notification stays up the whole time with **Stop** and **End session**; paired computers can be removed in the app.
- **On the computer.** `remote_connect` and every phone-changing tool go through the bridge's approval prompt in Ask mode. The live view binds to `127.0.0.1`, needs a per-run secret in the URL, checks the `Host` header and only accepts JSON posts.

Limits of the design:

- A relay you do not control could try to guess the 8-character password offline from one handshake (about 2^40 guesses × 100,000 PBKDF2 rounds each). Pair once and rotate the password, and run your own relay.
- Anyone holding a paired computer's `~/.snapgent/remote-devices.json` can connect while the phone is online. Treat it like an SSH key.

## Protocol reference

`remote_protocol.py` documents the handshake and frame format and is the reference implementation; `snapgent-android/app/src/main/java/dev/snapgent/remote/Protocol.kt` mirrors it. `test_remote.py` and `ProtocolTest.kt` assert the same known-answer vectors, so a change on one side that breaks the other fails a test.

## Limits

- Android 11+ only (system screenshot and IME-enter APIs).
- Screens that block screenshots (banking apps, DRM video, the lock screen) return an error.
- About 3 screenshots per second at most; the live view is for operating the phone, not for watching video.
- The phone must stay online with the app started. Allow it to run in the background (battery optimisation off); vendor battery savers (HiOS, MIUI, ColorOS) may also need Snapgent Remote set to "no restrictions" or "auto-start".
- Some vendor ROMs (seen on TECNO HiOS) switch the accessibility service off after an app update or overnight. The app shows "Off" under screen control and the AI gets a clear error; turn it on again in Accessibility settings.
- Screenshots and taps need the phone unlocked: the lock screen is a secure window.
- Controlling the Windows PC from the phone is not part of this release (see `docs/ROADMAP.md`).
