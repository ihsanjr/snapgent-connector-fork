#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Android MCP server: drive a local Android phone over adb (USB or Wi-Fi).

Everything runs on this machine through the user's own ``adb`` binary. Nothing is
sent to a cloud service. The phone must have USB debugging (or Wireless
debugging on Android 11+) enabled and must have authorised this computer.

Tool names follow the Sub-In Connect security convention: read-only tools start with
``get_`` / ``list_`` / ``find_`` / ``read_`` or are ``screen_capture``; every other
tool changes the phone and is gated by the bridge's out-of-DOM approval prompt
(``android`` is listed in ``IRREVERSIBLE_SERVERS``).

Over the internet, the same tools reach a phone running the Sub-In Remote app
(``snapgent-android/``) through a relay: call ``remote_connect`` once, and every tool the
app supports goes to that phone, end-to-end encrypted (see ``remote_protocol.py``).
Tools that need adb itself (shell, install, files, logcat) stay USB / LAN only.

Root access is optional. ``shell`` with ``as_root: true`` runs the command through
``su -c`` and only works on a rooted phone whose root manager grants adb shell.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

try:
    sys.stdin.reconfigure(encoding="utf-8")  # MCP messages are UTF-8, a Windows pipe is not
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "android-mcp"
SERVER_VERSION = "1.0.0"
MAX_TEXT_CHARS = 60_000
DEFAULT_TIMEOUT = 30
UI_DUMP_REMOTE = "/sdcard/snapgent_ui.xml"

KEYCODES: Dict[str, int] = {
    "home": 3,
    "back": 4,
    "call": 5,
    "endcall": 6,
    "dpad_up": 19,
    "dpad_down": 20,
    "dpad_left": 21,
    "dpad_right": 22,
    "dpad_center": 23,
    "volume_up": 24,
    "volume_down": 25,
    "power": 26,
    "camera": 27,
    "tab": 61,
    "space": 62,
    "enter": 66,
    "delete": 67,
    "backspace": 67,
    "menu": 82,
    "search": 84,
    "media_play_pause": 85,
    "media_next": 87,
    "media_previous": 88,
    "page_up": 92,
    "page_down": 93,
    "escape": 111,
    "forward_delete": 112,
    "move_home": 122,
    "move_end": 123,
    "mute": 164,
    "recents": 187,
    "app_switch": 187,
    "brightness_down": 220,
    "brightness_up": 221,
    "sleep": 223,
    "wakeup": 224,
    "screenshot": 120,
}

PACKAGE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$")
HOSTPORT_RE = re.compile(r"^[A-Za-z0-9.\-\[\]:]+:\d{1,5}$")
BOUNDS_RE = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")


class AdbError(RuntimeError):
    """An adb call failed in a way the model should read and react to."""


Runner = Callable[[Sequence[str], int], Tuple[int, bytes, bytes]]


def _default_runner(argv: Sequence[str], timeout: int) -> Tuple[int, bytes, bytes]:
    try:
        proc = subprocess.run(
            list(argv),
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as error:
        raise AdbError(
            "adb was not found. Install Android platform-tools and put adb on PATH, "
            "or set ANDROID_ADB to its full path."
        ) from error
    except subprocess.TimeoutExpired as error:
        raise AdbError(f"adb timed out after {timeout}s: {' '.join(argv[1:4])}") from error
    return proc.returncode, proc.stdout or b"", proc.stderr or b""


def find_adb() -> str:
    explicit = os.environ.get("ANDROID_ADB", "").strip()
    if explicit:
        return explicit
    found = shutil.which("adb")
    if found:
        return found
    candidates: List[Path] = []
    for env in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        root = os.environ.get(env, "").strip()
        if root:
            candidates.append(Path(root) / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb"))
    home = Path.home()
    candidates += [
        home / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb"),
        home / "AppData" / "Local" / "Android" / "Sdk" / "platform-tools" / "adb.exe",
        home / "Library" / "Android" / "sdk" / "platform-tools" / "adb",
        home / "Android" / "Sdk" / "platform-tools" / "adb",
    ]
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    return "adb"


def exchange_dir() -> Path:
    """Local folder that push/pull/install may touch (keeps the PC side scoped)."""
    raw = os.environ.get("ZS_ANDROID_DIR", "").strip()
    base = Path(raw).expanduser() if raw else Path.home() / "snapgent-android"
    return base.resolve()


def _clip(text: str, limit: int = MAX_TEXT_CHARS) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n... [truncated {len(text) - limit} chars]"


def escape_input_text(text: str) -> str:
    """Escape text for ``adb shell input text`` (one shell word, %s for spaces)."""
    if any(ord(ch) > 126 for ch in text):
        raise AdbError(
            "input text only supports ASCII. For other characters, type them in pieces "
            "or paste through the phone's clipboard app."
        )
    out = []
    for ch in text:
        if ch == " ":
            out.append("%s")
        elif ch in "\\'\"`$&|;<>()*~!?#[]{}^":
            out.append("\\" + ch)
        elif ch in "\r\n\t":
            raise AdbError("input text cannot type line breaks or tabs; use press_key enter/tab.")
        else:
            out.append(ch)
    return "".join(out)


def parse_devices(text: str) -> List[Dict[str, str]]:
    devices: List[Dict[str, str]] = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("List of devices") or line.startswith("*"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        entry: Dict[str, str] = {"serial": parts[0], "state": parts[1]}
        for extra in parts[2:]:
            if ":" in extra:
                key, _, value = extra.partition(":")
                entry[key] = value
        entry["transport"] = "wifi" if ":" in parts[0] and not parts[0].startswith("emulator") else (
            "emulator" if parts[0].startswith("emulator") else "usb"
        )
        devices.append(entry)
    return devices


def parse_ui_tree(xml_text: str, only_interactive: bool = True, max_nodes: int = 300) -> List[Dict[str, Any]]:
    start = xml_text.find("<?xml")
    if start < 0:
        start = xml_text.find("<hierarchy")
    if start < 0:
        raise AdbError("UI dump returned no XML (screen may be secure or locked).")
    end = xml_text.rfind("</hierarchy>")
    body = xml_text[start:end + len("</hierarchy>")] if end >= 0 else xml_text[start:]
    try:
        root = ET.fromstring(body)
    except ET.ParseError as error:
        raise AdbError(f"Could not parse UI dump: {error}") from error
    nodes: List[Dict[str, Any]] = []
    for node in root.iter("node"):
        attrs = node.attrib
        text = attrs.get("text", "")
        desc = attrs.get("content-desc", "")
        rid = attrs.get("resource-id", "")
        clickable = attrs.get("clickable") == "true"
        scrollable = attrs.get("scrollable") == "true"
        editable = attrs.get("class", "").endswith("EditText")
        checkable = attrs.get("checkable") == "true"
        if only_interactive and not (clickable or scrollable or editable or checkable or text or desc):
            continue
        match = BOUNDS_RE.match(attrs.get("bounds", ""))
        if not match:
            continue
        x1, y1, x2, y2 = (int(v) for v in match.groups())
        if x2 <= x1 or y2 <= y1:
            continue
        entry: Dict[str, Any] = {
            "i": len(nodes),
            "class": attrs.get("class", "").rsplit(".", 1)[-1],
            "bounds": [x1, y1, x2, y2],
            "center": [(x1 + x2) // 2, (y1 + y2) // 2],
        }
        if text:
            entry["text"] = text[:200]
        if desc:
            entry["desc"] = desc[:200]
        if rid:
            entry["id"] = rid
        flags = [name for name, on in (
            ("click", clickable), ("scroll", scrollable), ("edit", editable),
            ("check", checkable), ("checked", attrs.get("checked") == "true"),
            ("focused", attrs.get("focused") == "true"),
            ("disabled", attrs.get("enabled") == "false"),
        ) if on]
        if flags:
            entry["flags"] = flags
        nodes.append(entry)
        if len(nodes) >= max_nodes:
            break
    return nodes


def match_nodes(
    nodes: List[Dict[str, Any]],
    text: str = "",
    resource_id: str = "",
    desc: str = "",
    exact: bool = False,
) -> List[Dict[str, Any]]:
    def hit(value: str, needle: str) -> bool:
        if not needle:
            return True
        if exact:
            return value == needle
        return needle.lower() in value.lower()

    if not (text or resource_id or desc):
        raise AdbError("Give at least one of text, resource_id or desc.")
    out = []
    for node in nodes:
        if text and not hit(node.get("text", ""), text):
            continue
        if desc and not hit(node.get("desc", ""), desc):
            continue
        if resource_id:
            rid = node.get("id", "")
            if not (rid == resource_id or rid.endswith(":id/" + resource_id) or (not exact and resource_id in rid)):
                continue
        out.append(node)
    # Clickable matches first: that is almost always what a tap wants.
    out.sort(key=lambda n: 0 if "click" in n.get("flags", []) else 1)
    return out


@dataclass
class Device:
    serial: str


class AndroidController:
    def __init__(self, runner: Optional[Runner] = None, adb_path: Optional[str] = None) -> None:
        self.runner = runner or _default_runner
        self.adb = adb_path or find_adb()

    # ── low level ──────────────────────────────────────────────────────────
    def _adb(self, args: Sequence[str], serial: Optional[str] = None, timeout: int = DEFAULT_TIMEOUT) -> bytes:
        argv = [self.adb]
        if serial:
            argv += ["-s", serial]
        argv += list(args)
        code, out, err = self.runner(argv, timeout)
        if code != 0:
            message = (err or out).decode("utf-8", "replace").strip() or f"adb exited with {code}"
            raise AdbError(message)
        return out

    def _text(self, args: Sequence[str], serial: Optional[str] = None, timeout: int = DEFAULT_TIMEOUT) -> str:
        return self._adb(args, serial, timeout).decode("utf-8", "replace")

    def _shell(self, command: str, serial: Optional[str], timeout: int = DEFAULT_TIMEOUT) -> str:
        return self._text(["shell", command], serial, timeout)

    def resolve_serial(self, serial: Optional[str] = None) -> str:
        if serial:
            return serial
        env_serial = os.environ.get("ANDROID_SERIAL", "").strip()
        if env_serial:
            return env_serial
        ready = [d for d in self.list_devices() if d["state"] == "device"]
        if not ready:
            raise AdbError(
                "No authorised Android device. Connect the phone by USB with USB debugging on "
                "(accept the 'Allow USB debugging' prompt), or use pair_device / connect_wifi."
            )
        if len(ready) > 1:
            names = ", ".join(d["serial"] for d in ready)
            raise AdbError(f"Several devices are connected ({names}); pass serial.")
        return ready[0]["serial"]

    # ── read-only ──────────────────────────────────────────────────────────
    def list_devices(self) -> List[Dict[str, str]]:
        return parse_devices(self._text(["devices", "-l"], timeout=15))

    def get_device_info(self, serial: Optional[str] = None) -> Dict[str, Any]:
        s = self.resolve_serial(serial)
        props_raw = self._shell(
            "getprop ro.product.manufacturer; getprop ro.product.model; "
            "getprop ro.build.version.release; getprop ro.build.version.sdk; "
            "getprop ro.product.cpu.abi; wm size; wm density; "
            "dumpsys battery | grep -E 'level|status|powered'",
            s,
        )
        lines = [ln.strip() for ln in props_raw.splitlines()]
        info: Dict[str, Any] = {"serial": s}
        keys = ["manufacturer", "model", "android", "sdk", "abi"]
        for key, value in zip(keys, lines[:5]):
            info[key] = value
        for ln in lines[5:]:
            if ln.startswith("Physical size:") or ln.startswith("Override size:"):
                info["screen"] = ln.split(":", 1)[1].strip()
            elif ln.startswith("Physical density:") or ln.startswith("Override density:"):
                info["density"] = ln.split(":", 1)[1].strip()
            elif ln.startswith("level:"):
                info["battery_level"] = ln.split(":", 1)[1].strip()
            elif "powered:" in ln and ln.split(":", 1)[1].strip() == "true":
                info.setdefault("charging_via", []).append(ln.split(" powered", 1)[0])
        info["root"] = self._root_status(s)
        try:
            ip = self._shell("ip -f inet addr show wlan0 | grep inet", s, timeout=10).strip()
            m = re.search(r"inet (\d+\.\d+\.\d+\.\d+)", ip)
            if m:
                info["wifi_ip"] = m.group(1)
        except AdbError:
            pass
        return info

    def _root_status(self, serial: str) -> str:
        try:
            out = self._shell("su -c id 2>/dev/null || echo NOROOT", serial, timeout=8)
        except AdbError:
            return "unavailable"
        return "granted" if "uid=0" in out else "not available"

    def screen_capture(self, serial: Optional[str] = None) -> Tuple[bytes, str]:
        s = self.resolve_serial(serial)
        png = self._adb(["exec-out", "screencap", "-p"], s, timeout=30)
        if not png.startswith(b"\x89PNG"):
            # Old adb/Windows builds may translate line endings on `shell`; exec-out
            # avoids that, so anything else is a real failure (locked secure screen).
            raise AdbError("screencap did not return a PNG (secure window or screen off?).")
        return png, s

    def get_ui_tree(self, serial: Optional[str] = None, only_interactive: bool = True, max_nodes: int = 300) -> Dict[str, Any]:
        s = self.resolve_serial(serial)
        raw = self._shell(f"uiautomator dump {UI_DUMP_REMOTE} >/dev/null 2>&1; cat {UI_DUMP_REMOTE}", s, timeout=30)
        nodes = parse_ui_tree(raw, only_interactive=only_interactive, max_nodes=max(1, min(int(max_nodes), 1000)))
        focus = ""
        try:
            focus = self._shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2", s, timeout=10).strip()
        except AdbError:
            pass
        return {"serial": s, "focus": focus, "count": len(nodes), "nodes": nodes}

    def find_element(self, text: str = "", resource_id: str = "", desc: str = "", exact: bool = False,
                     serial: Optional[str] = None) -> Dict[str, Any]:
        tree = self.get_ui_tree(serial, only_interactive=False, max_nodes=1000)
        matches = match_nodes(tree["nodes"], text=text, resource_id=resource_id, desc=desc, exact=exact)
        return {"serial": tree["serial"], "count": len(matches), "matches": matches[:20]}

    def list_packages(self, filter: str = "", third_party_only: bool = True, serial: Optional[str] = None) -> List[str]:
        s = self.resolve_serial(serial)
        flag = " -3" if third_party_only else ""
        out = self._shell(f"pm list packages{flag}", s)
        pkgs = sorted(ln.split(":", 1)[1].strip() for ln in out.splitlines() if ln.startswith("package:"))
        if filter:
            pkgs = [p for p in pkgs if filter.lower() in p.lower()]
        return pkgs

    def get_current_app(self, serial: Optional[str] = None) -> Dict[str, str]:
        s = self.resolve_serial(serial)
        out = self._shell("dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity' | head -n 1", s)
        m = re.search(r"([A-Za-z0-9_.]+)/([A-Za-z0-9_.$]+)", out)
        return {"serial": s, "package": m.group(1) if m else "", "activity": m.group(2) if m else "", "raw": out.strip()}

    def read_logcat(self, lines: int = 200, filter: str = "", serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        count = max(1, min(int(lines), 2000))
        out = self._text(["logcat", "-d", "-t", str(count)], s, timeout=30)
        if filter:
            out = "\n".join(ln for ln in out.splitlines() if filter.lower() in ln.lower())
        return _clip(out)

    def get_notifications(self, serial: Optional[str] = None) -> List[Dict[str, str]]:
        s = self.resolve_serial(serial)
        out = self._shell("dumpsys notification --noredact", s, timeout=30)
        items: List[Dict[str, str]] = []
        current: Dict[str, str] = {}
        for raw in out.splitlines():
            line = raw.strip()
            m = re.match(r"NotificationRecord\(.*?pkg=([A-Za-z0-9_.]+)", line)
            if m:
                if current.get("title") or current.get("text"):
                    items.append(current)
                current = {"package": m.group(1)}
                continue
            for key, label in (("android.title=", "title"), ("android.text=", "text")):
                if line.startswith(key) and current:
                    value = line[len(key):]
                    value = re.sub(r"^String \((.*)\)$", r"\1", value)
                    current[label] = value[:300]
        if current.get("title") or current.get("text"):
            items.append(current)
        return items[:50]

    # ── input (gated) ──────────────────────────────────────────────────────
    def tap(self, x: int, y: int, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        self._shell(f"input tap {int(x)} {int(y)}", s)
        return f"tapped ({int(x)}, {int(y)}) on {s}"

    def tap_element(self, text: str = "", resource_id: str = "", desc: str = "", index: int = 0,
                    exact: bool = False, serial: Optional[str] = None) -> str:
        found = self.find_element(text=text, resource_id=resource_id, desc=desc, exact=exact, serial=serial)
        matches = found["matches"]
        if not matches:
            raise AdbError("No element matched. Call get_ui_tree to see what is on screen.")
        idx = max(0, min(int(index), len(matches) - 1))
        node = matches[idx]
        x, y = node["center"]
        self._shell(f"input tap {x} {y}", found["serial"])
        label = node.get("text") or node.get("desc") or node.get("id") or node.get("class")
        return f"tapped '{label}' at ({x}, {y}) [{len(matches)} match(es)]"

    def long_press(self, x: int, y: int, duration_ms: int = 800, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        ms = max(100, min(int(duration_ms), 10_000))
        self._shell(f"input swipe {int(x)} {int(y)} {int(x)} {int(y)} {ms}", s)
        return f"long-pressed ({int(x)}, {int(y)}) for {ms}ms"

    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 300, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        ms = max(50, min(int(duration_ms), 10_000))
        self._shell(f"input swipe {int(x1)} {int(y1)} {int(x2)} {int(y2)} {ms}", s)
        return f"swiped ({int(x1)},{int(y1)}) -> ({int(x2)},{int(y2)}) in {ms}ms"

    def scroll(self, direction: str = "down", serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        size = self._shell("wm size", s)
        m = re.findall(r"(\d+)x(\d+)", size)
        w, h = (int(m[-1][0]), int(m[-1][1])) if m else (1080, 2340)
        cx, cy = w // 2, h // 2
        dy, dx = int(h * 0.3), int(w * 0.3)
        moves = {
            "down": (cx, cy + dy, cx, cy - dy),
            "up": (cx, cy - dy, cx, cy + dy),
            "left": (cx - dx, cy, cx + dx, cy),
            "right": (cx + dx, cy, cx - dx, cy),
        }
        if direction not in moves:
            raise AdbError("direction must be up, down, left or right.")
        x1, y1, x2, y2 = moves[direction]
        self._shell(f"input swipe {x1} {y1} {x2} {y2} 350", s)
        return f"scrolled {direction}"

    def type_text(self, text: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        if not text:
            raise AdbError("text is empty.")
        self._shell(f"input text {escape_input_text(text)}", s)
        return f"typed {len(text)} chars"

    def press_key(self, key: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        raw = str(key).strip().lower()
        if raw.isdigit():
            code = int(raw)
        elif raw in KEYCODES:
            code = KEYCODES[raw]
        elif raw.startswith("keycode_"):
            self._shell(f"input keyevent {raw.upper()}", s)
            return f"pressed {raw.upper()}"
        else:
            raise AdbError(f"Unknown key '{key}'. Known: {', '.join(sorted(KEYCODES))}, or a keycode number.")
        self._shell(f"input keyevent {code}", s)
        return f"pressed {raw} ({code})"

    # ── apps (gated) ───────────────────────────────────────────────────────
    def launch_app(self, package: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        if not PACKAGE_RE.match(package):
            raise AdbError(f"Invalid package name: {package}")
        out = self._shell(f"monkey -p {package} -c android.intent.category.LAUNCHER 1", s)
        if "No activities found" in out:
            raise AdbError(f"{package} has no launcher activity (is it installed?).")
        return f"launched {package}"

    def stop_app(self, package: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        if not PACKAGE_RE.match(package):
            raise AdbError(f"Invalid package name: {package}")
        self._shell(f"am force-stop {package}", s)
        return f"stopped {package}"

    def open_url(self, url: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        if not re.match(r"^(https?|tel|mailto|geo|market|intent):", url, re.IGNORECASE):
            raise AdbError("Only http(s), tel, mailto, geo, market and intent URLs are allowed.")
        self._shell(f"am start -a android.intent.action.VIEW -d {shlex.quote(url)}", s)
        return f"opened {url}"

    def install_apk(self, path: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        local = self._local_path(path, must_exist=True)
        out = self._text(["install", "-r", str(local)], s, timeout=300)
        return out.strip() or f"installed {local.name}"

    def uninstall_app(self, package: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        if not PACKAGE_RE.match(package):
            raise AdbError(f"Invalid package name: {package}")
        return self._text(["uninstall", package], s, timeout=120).strip()

    # ── files (gated; PC side scoped to exchange_dir) ─────────────────────
    def _local_path(self, path: str, must_exist: bool = False) -> Path:
        base = exchange_dir()
        base.mkdir(parents=True, exist_ok=True)
        candidate = Path(path).expanduser()
        if not candidate.is_absolute():
            candidate = base / candidate
        candidate = candidate.resolve()
        try:
            candidate.relative_to(base)
        except ValueError as error:
            raise AdbError(
                f"Local path must be inside {base} (set ZS_ANDROID_DIR to change it)."
            ) from error
        if must_exist and not candidate.is_file():
            raise AdbError(f"Local file not found: {candidate}")
        return candidate

    def pull_file(self, remote: str, local: str = "", serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        target = self._local_path(local or Path(remote).name)
        target.parent.mkdir(parents=True, exist_ok=True)
        self._text(["pull", remote, str(target)], s, timeout=300)
        return f"pulled {remote} -> {target}"

    def push_file(self, local: str, remote: str, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        source = self._local_path(local, must_exist=True)
        self._text(["push", str(source), remote], s, timeout=300)
        return f"pushed {source} -> {remote}"

    # ── system (gated) ─────────────────────────────────────────────────────
    def shell(self, command: str, as_root: bool = False, timeout: int = DEFAULT_TIMEOUT,
              serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        if not command.strip():
            raise AdbError("command is empty.")
        secs = max(1, min(int(timeout), 300))
        full = f"su -c {shlex.quote(command)}" if as_root else command
        argv = [self.adb, "-s", s, "shell", full]
        code, out, err = self.runner(argv, secs)
        text = (out + err).decode("utf-8", "replace")
        if as_root and code != 0 and ("not found" in text or "Permission denied" in text or "denied" in text.lower()):
            raise AdbError("Root is not available (phone not rooted, or the root manager denied adb shell).")
        return _clip(f"exit={code}\n{text}")

    def connect_wifi(self, host_port: str) -> str:
        if not HOSTPORT_RE.match(host_port):
            raise AdbError("Use host:port, e.g. 192.168.1.23:5555 or the port shown under Wireless debugging.")
        return self._text(["connect", host_port], timeout=20).strip()

    def pair_device(self, host_port: str, code: str) -> str:
        if not HOSTPORT_RE.match(host_port):
            raise AdbError("Use the host:port shown under 'Pair device with pairing code'.")
        if not re.fullmatch(r"\d{6}", str(code).strip()):
            raise AdbError("The pairing code is the 6-digit number shown on the phone.")
        return self._text(["pair", host_port, str(code).strip()], timeout=30).strip()

    def enable_tcpip(self, port: int = 5555, serial: Optional[str] = None) -> str:
        s = self.resolve_serial(serial)
        port = int(port)
        if not 1024 <= port <= 65535:
            raise AdbError("port must be 1024-65535.")
        out = self._text(["tcpip", str(port)], s, timeout=20).strip()
        info = self.get_device_info(s)
        ip = info.get("wifi_ip")
        hint = f" Now unplug and call connect_wifi with {ip}:{port}." if ip else ""
        return (out or f"tcpip {port}") + hint


# ── MCP plumbing ───────────────────────────────────────────────────────────
STR = {"type": "string"}
INT = {"type": "integer"}
BOOL = {"type": "boolean"}
SERIAL = {"type": "string", "description": "Device serial from list_devices (optional when one phone is connected)."}


def _tool(name: str, description: str, properties: Optional[Dict[str, Any]] = None,
          required: Optional[List[str]] = None) -> Dict[str, Any]:
    props = dict(properties or {})
    props.setdefault("serial", SERIAL)
    schema: Dict[str, Any] = {"type": "object", "properties": props}
    if required:
        schema["required"] = required
    return {"name": name, "description": description, "inputSchema": schema}


TOOLS: List[Dict[str, Any]] = [
    {"name": "list_devices", "description": "List Android phones/emulators visible to adb (USB and Wi-Fi) with their state.",
     "inputSchema": {"type": "object", "properties": {}}},
    _tool("get_device_info", "Model, Android version, screen size, battery, Wi-Fi IP and root status of the phone."),
    _tool("screen_capture", "Take a screenshot of the phone screen (PNG). Use it to see what is on screen before tapping."),
    _tool("get_ui_tree", "List on-screen UI elements with text, id, flags and tap centre (from uiautomator). Prefer this over guessing coordinates.",
          {"only_interactive": BOOL, "max_nodes": INT}),
    _tool("find_element", "Find UI elements by visible text, resource id or content description.",
          {"text": STR, "resource_id": STR, "desc": STR, "exact": BOOL}),
    _tool("get_current_app", "Package and activity of the app in the foreground."),
    _tool("list_packages", "List installed app packages (third-party only by default).",
          {"filter": STR, "third_party_only": BOOL}),
    _tool("read_logcat", "Recent logcat lines, optionally filtered by a substring.", {"lines": INT, "filter": STR}),
    _tool("get_notifications", "Titles and texts of current notifications."),
    _tool("tap", "Tap the screen at x,y (pixels).", {"x": INT, "y": INT}, ["x", "y"]),
    _tool("tap_element", "Tap the element matching text / resource_id / desc (uses get_ui_tree centres).",
          {"text": STR, "resource_id": STR, "desc": STR, "index": INT, "exact": BOOL}),
    _tool("long_press", "Long-press at x,y.", {"x": INT, "y": INT, "duration_ms": INT}, ["x", "y"]),
    _tool("swipe", "Swipe from x1,y1 to x2,y2.", {"x1": INT, "y1": INT, "x2": INT, "y2": INT, "duration_ms": INT},
          ["x1", "y1", "x2", "y2"]),
    _tool("scroll", "Scroll the screen up, down, left or right.", {"direction": STR}, ["direction"]),
    _tool("type_text", "Type ASCII text into the focused field.", {"text": STR}, ["text"]),
    _tool("press_key", "Press a key: home, back, recents, enter, delete, power, volume_up, ... or a keycode number.",
          {"key": STR}, ["key"]),
    _tool("launch_app", "Open an installed app by package name.", {"package": STR}, ["package"]),
    _tool("stop_app", "Force-stop an app by package name.", {"package": STR}, ["package"]),
    _tool("open_url", "Open a URL (http, https, tel, mailto, geo, market, intent) on the phone.", {"url": STR}, ["url"]),
    _tool("install_apk", "Install an APK from the local exchange folder (~/snapgent-android).", {"path": STR}, ["path"]),
    _tool("uninstall_app", "Uninstall an app by package name.", {"package": STR}, ["package"]),
    _tool("pull_file", "Copy a file from the phone into the local exchange folder.", {"remote": STR, "local": STR}, ["remote"]),
    _tool("push_file", "Copy a file from the local exchange folder to the phone.", {"local": STR, "remote": STR},
          ["local", "remote"]),
    _tool("shell", "Run an adb shell command on the phone. as_root runs it through su (rooted phones only).",
          {"command": STR, "as_root": BOOL, "timeout": INT}, ["command"]),
    {"name": "connect_wifi", "description": "Connect to a phone over Wi-Fi (adb connect host:port).",
     "inputSchema": {"type": "object", "properties": {"host_port": STR}, "required": ["host_port"]}},
    {"name": "pair_device", "description": "Pair with a phone using Android 11+ Wireless debugging (host:port + 6-digit code).",
     "inputSchema": {"type": "object", "properties": {"host_port": STR, "code": STR}, "required": ["host_port", "code"]}},
    _tool("enable_tcpip", "Switch a USB-connected phone to adb over Wi-Fi on a port (default 5555).", {"port": INT}),
    {"name": "remote_connect",
     "description": ("Connect over the internet to a phone running the Sub-In Remote app. Use device_id alone for a "
                     "phone paired with `python snapgent_remote.py pair` (preferred: the password never enters the "
                     "chat). While connected, screen/UI/input/app tools act on that phone."),
     "inputSchema": {"type": "object", "properties": {
         "device_id": STR, "relay": STR, "relay_key": STR,
         "password": {"type": "string", "description": "Only for an unpaired phone; prefer CLI pairing."}},
         "required": ["device_id"]}},
    {"name": "remote_disconnect", "description": "End the internet session with the remote phone.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "get_remote_status", "description": "Is a remote phone connected, which one, and which phones are paired.",
     "inputSchema": {"type": "object", "properties": {}}},
]

# Tool -> (app method, argument builder) for phones reached through Sub-In Remote.
REMOTE_ROUTES: Dict[str, Tuple[str, Callable[[Dict[str, Any]], Dict[str, Any]]]] = {
    "get_device_info": ("info", lambda a: {}),
    "get_ui_tree": ("ui_tree", lambda a: {"only_interactive": bool(a.get("only_interactive", True)),
                                          "max_nodes": int(a.get("max_nodes", 300))}),
    "find_element": ("find", lambda a: {k: a.get(k, "") for k in ("text", "resource_id", "desc")} | {"exact": bool(a.get("exact", False))}),
    "get_current_app": ("current_app", lambda a: {}),
    "list_packages": ("list_packages", lambda a: {"filter": a.get("filter", ""),
                                                  "third_party_only": bool(a.get("third_party_only", True))}),
    "get_notifications": ("notifications", lambda a: {}),
    "tap": ("tap", lambda a: {"x": int(a["x"]), "y": int(a["y"])}),
    "tap_element": ("tap_element", lambda a: {k: a.get(k, "") for k in ("text", "resource_id", "desc")}
                    | {"index": int(a.get("index", 0)), "exact": bool(a.get("exact", False))}),
    "long_press": ("long_press", lambda a: {"x": int(a["x"]), "y": int(a["y"]), "duration_ms": int(a.get("duration_ms", 800))}),
    "swipe": ("swipe", lambda a: {k: int(a[k]) for k in ("x1", "y1", "x2", "y2")} | {"duration_ms": int(a.get("duration_ms", 300))}),
    "scroll": ("scroll", lambda a: {"direction": str(a.get("direction", "down"))}),
    "type_text": ("type_text", lambda a: {"text": str(a.get("text", "")), "append": bool(a.get("append", False))}),
    "press_key": ("key", lambda a: {"key": str(a.get("key", ""))}),
    "launch_app": ("launch_app", lambda a: {"package": str(a.get("package", ""))}),
    "open_url": ("open_url", lambda a: {"url": str(a.get("url", ""))}),
}
ADB_ONLY = {"read_logcat", "install_apk", "uninstall_app", "pull_file", "push_file", "shell",
            "stop_app", "pair_device", "connect_wifi", "enable_tcpip"}


class AndroidMCPServer:
    def __init__(self, controller: Optional[AndroidController] = None, link_factory: Optional[Callable[[], Any]] = None) -> None:
        self.ctl = controller or AndroidController()
        self.link_factory = link_factory
        self.remote: Any = None

    # ── Sub-In Remote (internet) ─────────────────────────────────────────
    def _new_link(self) -> Any:
        if self.link_factory is not None:
            return self.link_factory()
        try:
            import snapgent_remote
        except ImportError as error:
            raise AdbError(f"Sub-In Remote needs the 'cryptography' and 'websockets' packages: {error}") from error
        return snapgent_remote.RemoteLink()

    def _remote_active(self) -> bool:
        return self.remote is not None and bool(getattr(self.remote, "connected", False))

    def _remote_connect(self, a: Dict[str, Any]) -> Dict[str, Any]:
        if self.remote is not None:
            self.remote.close()
            self.remote = None
        link = self._new_link()
        device_id = str(a.get("device_id", ""))
        try:
            if a.get("password"):
                relay = str(a.get("relay") or "")
                if not relay:
                    raise AdbError("relay is required with a password (e.g. wss://relay.example.com/ws).")
                info = link.connect(relay, device_id, password=str(a["password"]), relay_key=str(a.get("relay_key") or ""))
            else:
                info = link.connect_trusted(device_id, str(a.get("relay") or ""), str(a.get("relay_key") or ""))
        except AdbError:
            link.close()
            raise
        except Exception as error:
            link.close()
            raise AdbError(str(error)) from error
        self.remote = link
        return {"connected": True, "device": info}

    def _remote_status(self) -> Dict[str, Any]:
        status: Dict[str, Any] = self.remote.status() if self.remote is not None else {"connected": False}
        try:
            import remote_protocol
            status["paired"] = {did: e.get("name", "") for did, e in remote_protocol.load_trusted().items()}
        except ImportError:
            status["paired"] = {}
        return status

    def _remote_call(self, name: str, a: Dict[str, Any]) -> Dict[str, Any]:
        if name == "screen_capture":
            try:
                shot = self.remote.call("screenshot", {"max_width": int(a.get("max_width", 1080)), "quality": 75}, 30)
            except Exception as error:  # RemoteError from the phone must reach the AI as a tool error
                raise AdbError(str(error)) from error
            return {"content": [
                {"type": "image", "data": shot["data"], "mimeType": shot.get("mime", "image/jpeg")},
                {"type": "text", "text": (
                    f"screenshot of remote phone: screen {shot.get('w')}x{shot.get('h')} px, image "
                    f"{shot.get('img_w', shot.get('w'))}x{shot.get('img_h', shot.get('h'))}. "
                    "tap/swipe coordinates are SCREEN pixels; prefer get_ui_tree centres.")},
            ]}
        if name in ADB_ONLY:
            raise AdbError(f"{name} needs adb (USB or LAN). It is not available over Sub-In Remote; "
                           "call remote_disconnect to use a USB/Wi-Fi adb phone instead.")
        route = REMOTE_ROUTES.get(name)
        if route is None:
            raise AdbError(f"{name} is not supported over Sub-In Remote.")
        method, build = route
        try:
            params = build(a)
        except KeyError as error:
            raise AdbError(f"Missing argument: {error.args[0]}") from error
        try:
            output = self.remote.call(method, params, 30)
        except Exception as error:
            raise AdbError(str(error)) from error
        text = output if isinstance(output, str) else json.dumps(output, ensure_ascii=False, indent=1)
        return {"content": [{"type": "text", "text": _clip(text)}]}

    def call(self, name: str, args: Dict[str, Any]) -> Dict[str, Any]:
        """Return an MCP tools/call result (content list), raising AdbError on failure."""
        a = dict(args or {})
        if name == "remote_connect":
            return {"content": [{"type": "text", "text": json.dumps(self._remote_connect(a), ensure_ascii=False, indent=1)}]}
        if name == "remote_disconnect":
            if self.remote is not None:
                self.remote.close()
                self.remote = None
            return {"content": [{"type": "text", "text": "remote session closed"}]}
        if name == "get_remote_status":
            return {"content": [{"type": "text", "text": json.dumps(self._remote_status(), ensure_ascii=False, indent=1)}]}
        serial = a.pop("serial", None) or None
        # An explicit adb serial always means the USB/LAN phone; otherwise a live remote
        # session takes the call.
        if serial is None and self._remote_active() and name != "list_devices":
            return self._remote_call(name, a)
        ctl = self.ctl
        if name == "screen_capture":
            png, s = ctl.screen_capture(serial)
            return {
                "content": [
                    {"type": "image", "data": base64.b64encode(png).decode("ascii"), "mimeType": "image/png"},
                    {"type": "text", "text": f"screenshot of {s} ({len(png)} bytes)"},
                ]
            }
        dispatch: Dict[str, Callable[[], Any]] = {
            "list_devices": lambda: ctl.list_devices(),
            "get_device_info": lambda: ctl.get_device_info(serial),
            "get_ui_tree": lambda: ctl.get_ui_tree(serial, bool(a.get("only_interactive", True)), int(a.get("max_nodes", 300))),
            "find_element": lambda: ctl.find_element(a.get("text", ""), a.get("resource_id", ""), a.get("desc", ""),
                                                     bool(a.get("exact", False)), serial),
            "get_current_app": lambda: ctl.get_current_app(serial),
            "list_packages": lambda: ctl.list_packages(a.get("filter", ""), bool(a.get("third_party_only", True)), serial),
            "read_logcat": lambda: ctl.read_logcat(int(a.get("lines", 200)), a.get("filter", ""), serial),
            "get_notifications": lambda: ctl.get_notifications(serial),
            "tap": lambda: ctl.tap(a["x"], a["y"], serial),
            "tap_element": lambda: ctl.tap_element(a.get("text", ""), a.get("resource_id", ""), a.get("desc", ""),
                                                   int(a.get("index", 0)), bool(a.get("exact", False)), serial),
            "long_press": lambda: ctl.long_press(a["x"], a["y"], int(a.get("duration_ms", 800)), serial),
            "swipe": lambda: ctl.swipe(a["x1"], a["y1"], a["x2"], a["y2"], int(a.get("duration_ms", 300)), serial),
            "scroll": lambda: ctl.scroll(str(a.get("direction", "down")), serial),
            "type_text": lambda: ctl.type_text(str(a.get("text", "")), serial),
            "press_key": lambda: ctl.press_key(str(a.get("key", "")), serial),
            "launch_app": lambda: ctl.launch_app(str(a.get("package", "")), serial),
            "stop_app": lambda: ctl.stop_app(str(a.get("package", "")), serial),
            "open_url": lambda: ctl.open_url(str(a.get("url", "")), serial),
            "install_apk": lambda: ctl.install_apk(str(a.get("path", "")), serial),
            "uninstall_app": lambda: ctl.uninstall_app(str(a.get("package", "")), serial),
            "pull_file": lambda: ctl.pull_file(str(a.get("remote", "")), str(a.get("local", "")), serial),
            "push_file": lambda: ctl.push_file(str(a.get("local", "")), str(a.get("remote", "")), serial),
            "shell": lambda: ctl.shell(str(a.get("command", "")), bool(a.get("as_root", False)),
                                       int(a.get("timeout", DEFAULT_TIMEOUT)), serial),
            "connect_wifi": lambda: ctl.connect_wifi(str(a.get("host_port", ""))),
            "pair_device": lambda: ctl.pair_device(str(a.get("host_port", "")), str(a.get("code", ""))),
            "enable_tcpip": lambda: ctl.enable_tcpip(int(a.get("port", 5555)), serial),
        }
        if name not in dispatch:
            raise AdbError(f"Unknown tool: {name}")
        try:
            output = dispatch[name]()
        except KeyError as error:
            raise AdbError(f"Missing argument: {error.args[0]}") from error
        text = output if isinstance(output, str) else json.dumps(output, ensure_ascii=False, indent=1)
        return {"content": [{"type": "text", "text": _clip(text)}]}

    @staticmethod
    def _adb_server_listening(host: str = "127.0.0.1", port: int = 5037, timeout: float = 0.15) -> bool:
        try:
            with socket.create_connection((host, port), timeout=timeout):
                return True
        except OSError:
            return False

    @staticmethod
    def _recv_exact(sock: socket.socket, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = sock.recv(n - len(buf))
            if not chunk:
                break
            buf.extend(chunk)
        return bytes(buf)

    @classmethod
    def _query_adb_devices(cls, host: str = "127.0.0.1", port: int = 5037, timeout: float = 0.25) -> Tuple[bool, Optional[int]]:
        """Query an already-running ADB daemon directly over TCP without spawning adb.exe.

        Returns (listening, device_count_or_None). If the daemon is unreachable, returns (False, None).
        If the daemon is reachable but the wire query fails/times out, returns (True, None).
        """
        try:
            sock = socket.create_connection((host, port), timeout=timeout)
        except OSError:
            return False, None
        try:
            sock.settimeout(timeout)
            with sock:
                sock.sendall(b"000chost:devices")
                status = cls._recv_exact(sock, 4)
                if status != b"OKAY":
                    return True, None
                len_hex = cls._recv_exact(sock, 4)
                if len(len_hex) != 4:
                    return True, None
                payload_len = int(len_hex.decode("ascii"), 16)
                if payload_len < 0 or payload_len > 1024 * 1024:
                    return True, None
                payload = cls._recv_exact(sock, payload_len) if payload_len else b""
                text = payload.decode("utf-8", errors="replace")
                count = sum(1 for line in text.splitlines() if line.rstrip("\r\n").endswith("\tdevice"))
                return True, count
        except (OSError, ValueError):
            return True, None

    def _health(self) -> Dict[str, Any]:
        """Lightweight readiness check that never spawns an adb daemon."""
        if self._remote_active():
            return {"ready": True, "reason": "remote_connected", "remote_connected": True, "adb_devices": 0}
        listening, count = self._query_adb_devices()
        if not listening:
            return {"ready": False, "reason": "no_device", "remote_connected": False, "adb_devices": 0}
        if count is None:
            return {"ready": False, "reason": "adb_listening", "remote_connected": False, "adb_devices": 0}
        return {
            "ready": count > 0,
            "reason": "adb_device" if count > 0 else "no_device",
            "remote_connected": False,
            "adb_devices": count,
        }

    def handle(self, request: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        method = request.get("method")
        request_id = request.get("id")
        if "id" not in request:
            return None
        if method == "initialize":
            result: Dict[str, Any] = {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            }
        elif method == "ping":
            result = {}
        elif method == "snapgent/health":
            try:
                result = self._health()
            except Exception as error:
                result = {
                    "ready": False,
                    "reason": "health_error",
                    "error": str(error),
                    "remote_connected": False,
                    "adb_devices": 0,
                }
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            params = request.get("params") or {}
            try:
                result = self.call(str(params.get("name", "")), params.get("arguments") or {})
            except Exception as error:  # one failing tool must never take the server down
                result = {"content": [{"type": "text", "text": f"Error: {error}"}], "isError": True}
        else:
            return {"jsonrpc": "2.0", "id": request_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"}}
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    def serve_stdio(self) -> None:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(request, dict):
                continue
            response = self.handle(request)
            if response is not None:
                sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
                sys.stdout.flush()


def main(argv: Optional[List[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] in ("--check", "doctor"):
        ctl = AndroidController()
        print(f"adb: {ctl.adb}")
        try:
            devices = ctl.list_devices()
        except AdbError as error:
            print(f"ERROR: {error}")
            return 1
        if not devices:
            print("No device. Enable USB debugging and accept the prompt on the phone.")
            return 1
        for dev in devices:
            print(f"{dev['serial']}  {dev['state']}  {dev.get('model', '')}  ({dev['transport']})")
        return 0
    AndroidMCPServer().serve_stdio()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
