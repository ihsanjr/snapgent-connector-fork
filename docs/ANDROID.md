# Android phone control

`android_mcp.py` is an MCP server that lets the AI in your browser see and operate an Android phone through `adb`. It runs on your computer and talks to the phone by USB or over your local Wi-Fi. No cloud service is involved.

Use it only with phones you own or are allowed to manage.

## 1. Prepare the computer

Install Android platform-tools: <https://developer.android.com/tools/releases/platform-tools>. Put the folder on `PATH`, or leave it at one of these places, which the launcher checks:

- `~/platform-tools/adb(.exe)`
- `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe` (Android Studio on Windows)
- `~/Library/Android/sdk/platform-tools/adb` (macOS), `~/Android/Sdk/platform-tools/adb` (Linux)
- `$ANDROID_HOME/platform-tools/adb`

`ANDROID_ADB` can point at any other `adb` binary.

## 2. Prepare the phone

1. **Settings → About phone**, tap **Build number** seven times to unlock Developer options.
2. **Settings → System → Developer options**, turn on **USB debugging**.
3. Connect the phone by USB, unlock it and accept **Allow USB debugging?** (tick **Always allow from this computer**).
4. On the computer run:

   ```
   python android_mcp.py --check
   ```

   It prints the adb path and each device with its state. `device` means ready; `unauthorized` means the prompt on the phone was not accepted.

## 3. Connect it to Sub-In Connect

Run `start.bat` / `MacOS_Start.command` / `Linux_Start.sh` again. The launcher prints `Android MCP configured (adb: ...)` and adds an `android` server to `config.json`. In the Sub-In Connect bar choose **android** as the MCP target, click **Start**, and ask, for example:

> "Take a screenshot of my phone and tell me which apps are open."
>
> "Open Settings, go to Wi-Fi and tell me which network I am on."
>
> "Install `app-release.apk` from the exchange folder and launch it."

## Wireless (no cable)

**Android 11 and later: Wireless debugging**

1. Phone and computer on the same Wi-Fi.
2. **Developer options → Wireless debugging** on → **Pair device with pairing code**.
3. Ask the AI: *"Pair my phone at 192.168.1.23:37123 with code 482913"* (`pair_device`).
4. Then: *"Connect to 192.168.1.23:41235"* (`connect_wifi`, using the port shown on the Wireless debugging screen, not the pairing port).

**Any Android version: switch USB to TCP**

With the cable plugged in, ask for `enable_tcpip` (port 5555). It reports the phone's Wi-Fi IP; unplug and call `connect_wifi` with `IP:5555`.

## Tools

Read-only tools never need approval. Every other tool changes the phone and is gated by the bridge's approval prompt in **Ask** mode (`android` is in `IRREVERSIBLE_SERVERS` in `snapgent_security.py`).

| Tool | What it does |
|---|---|
| `list_devices` | Devices adb can see, with state, model and transport |
| `get_device_info` | Maker, model, Android version, SDK, ABI, screen size, density, battery, Wi-Fi IP, root status |
| `screen_capture` | PNG screenshot returned as an image |
| `get_ui_tree` | On-screen elements from uiautomator: text, description, resource id, flags (`click`, `edit`, `scroll`, ...) and tap centre |
| `find_element` | Elements matching text, resource id or description |
| `get_current_app` | Foreground package and activity |
| `list_packages` | Installed packages (third-party by default), optional filter |
| `read_logcat` | Recent logcat lines, optional filter |
| `get_notifications` | Notification titles and texts |
| `tap`, `long_press`, `swipe`, `scroll` | Touch input by coordinates or direction |
| `tap_element` | Tap the centre of the element that matches text / id / description |
| `type_text` | Type ASCII text into the focused field |
| `press_key` | `home`, `back`, `recents`, `enter`, `delete`, `power`, `volume_up`, ... or a keycode number |
| `launch_app`, `stop_app` | Start or force-stop an app by package |
| `open_url` | Open `http(s)`, `tel`, `mailto`, `geo`, `market` or `intent` URLs |
| `install_apk`, `uninstall_app` | Install from the exchange folder, or remove a package |
| `push_file`, `pull_file` | Copy files between the exchange folder and the phone |
| `shell` | Run an adb shell command; `as_root: true` runs it through `su` |
| `pair_device`, `connect_wifi`, `enable_tcpip` | Wireless setup |

The AI works best when it calls `get_ui_tree` before tapping instead of guessing coordinates from a screenshot.

## Going deeper: root

Without root, `adb shell` already reaches a lot: settings (`settings put ...`), activity manager (`am`), package manager (`pm`), `dumpsys`, input, screen recording (`screenrecord`), file access under `/sdcard`.

With a rooted phone (Magisk, KernelSU or similar) whose root manager allows the shell user, `shell` with `as_root: true` runs commands as uid 0, for example reading app data under `/data/data` or changing system properties. `get_device_info` reports `root: granted`, `not available` or `unavailable`. Sub-In Connect does not root phones and does not bypass a root manager's prompt.

Root commands can break the phone. Keep **Approval mode** on **Ask** when you use them.

## Safety rules built in

- Phone-changing tools need approval in Ask mode; Turbo mode approves them automatically, so use Turbo only when you are watching.
- Package names, URLs, `host:port` values and the 6-digit pairing code are validated before they reach adb.
- `type_text` escapes shell characters and refuses line breaks and non-ASCII characters.
- `push_file`, `pull_file` and `install_apk` only touch the exchange folder `~/snapgent-android` (override with `ZS_ANDROID_DIR`). Paths outside it are refused.
- Output is cut at 60,000 characters.

## Limits

- `input text` cannot type emoji or non-Latin scripts. Type them on the phone or paste from the phone's clipboard.
- Secure screens (banking apps, lock screen, DRM video) return black screenshots or an empty UI tree.
- Some phones (MIUI/HyperOS, ColorOS) also need **USB debugging (Security settings)** enabled before taps and key events work.
- One phone at a time is selected automatically; with several connected, pass `serial` (from `list_devices`) or set `ANDROID_SERIAL`.

## Tests

`python -m pytest test_android_mcp.py` runs 14 tests against a fake adb, so no phone is needed.
