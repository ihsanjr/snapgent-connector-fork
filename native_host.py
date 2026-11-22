#!/usr/bin/env python3
"""Chrome/Edge/Brave Native Messaging host for SnapgentV3.

Binds local token and UI approver-token retrieval strictly to the deterministic
pinned browser extension ID at the OS boundary, eliminating manual copy-paste
and working seamlessly in both Python dev mode and compiled `bridge.exe` releases.
"""

import argparse
import json
import os
import struct
import sys
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from snapgent_security import (
    DEFAULT_APPROVER_TOKEN_PATH,
    DEFAULT_TOKEN_PATH,
    PINNED_EXTENSION_ID,
    ensure_approver_token,
    ensure_auth_token,
)

HOST_NAME = "com.snapgent.bridge"


def _read_native_message() -> Optional[Dict[str, Any]]:
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    length = struct.unpack("<I", raw_len)[0]
    if length <= 0 or length > 1024 * 1024:
        return None
    payload = sys.stdin.buffer.read(length)
    if not payload:
        return None
    return json.loads(payload.decode("utf-8"))


def _write_native_message(message: Dict[str, Any]) -> None:
    encoded = json.dumps(message, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_native_request(
    req: Dict[str, Any],
    token_path: Optional[Path] = None,
    approver_token_path: Optional[Path] = None,
) -> Dict[str, Any]:
    kind = str(req.get("type") or "").strip().lower()
    if kind == "ping":
        return {"ok": True, "host": HOST_NAME, "extension_id": PINNED_EXTENSION_ID}
    if kind == "get_auth_token":
        token = ensure_auth_token(token_path=token_path)
        approver_token = ensure_approver_token(
            token_path=approver_token_path,
            caller_token=token,
        )
        bridge_port = int(os.environ.get("ZS_BRIDGE_PORT", "17613"))
        gateway_port = int(os.environ.get("ZS_GATEWAY_PORT", str(bridge_port + 1)))
        return {
            "ok": True,
            "token": token,
            "approver_token": approver_token,
            "extension_id": PINNED_EXTENSION_ID,
            "bridge_port": bridge_port,
            "gateway_port": gateway_port,
        }
    return {"ok": False, "error": f"Unknown native host request: {kind}"}


def _normalize_extension_ids(extension_ids: Optional[Iterable[str]]) -> List[str]:
    result: List[str] = []
    candidates = list(extension_ids) if extension_ids else [PINNED_EXTENSION_ID]
    if PINNED_EXTENSION_ID not in [c.strip().lower() for c in candidates if isinstance(c, str)]:
        candidates.insert(0, PINNED_EXTENSION_ID)
    for raw in candidates:
        ext_id = str(raw or "").strip().lower()
        if not ext_id or not all(ch.isalnum() or ch in "._-" for ch in ext_id):
            raise ValueError(f"Invalid browser extension ID: {raw!r}")
        if ext_id not in result:
            result.append(ext_id)
    return result


def resolve_host_launch_path(root: Optional[Path] = None, host_executable: Optional[Path] = None) -> str:
    """Return the native messaging host executable path.

    When running as a compiled PyInstaller `bridge.exe` (or when `bridge.exe` sits beside
    the scripts), point Chrome directly at `bridge.exe` — Chrome passes
    `chrome-extension://<id>/` as argv[1] and `bridge.py` auto-enters Native Messaging mode
    with zero Python or `.bat` dependency.
    """
    if host_executable is not None:
        return str(Path(host_executable).resolve())

    if getattr(sys, "frozen", False):
        return str(Path(sys.executable).resolve())

    base = (root or Path(__file__).resolve().parent).resolve()
    bridge_script = base / "bridge.py"
    target_script = bridge_script if bridge_script.is_file() else (base / "native_host.py")

    if os.name == "nt":
        launcher = Path.home() / ".snapgent" / "native-messaging" / "snapgent_native_host.cmd"
        launcher.parent.mkdir(parents=True, exist_ok=True)
        args_flag = "--native-host " if target_script.name == "bridge.py" else ""
        launcher.write_text(
            f'@echo off\r\n"{sys.executable}" "{target_script}" {args_flag}%*\r\n',
            encoding="utf-8",
        )
        return str(launcher)

    launcher = Path.home() / ".snapgent" / "native-messaging" / "snapgent_native_host.sh"
    launcher.parent.mkdir(parents=True, exist_ok=True)
    args_flag = "--native-host " if target_script.name == "bridge.py" else ""
    launcher.write_text(
        f'#!/bin/sh\nexec "{sys.executable}" "{target_script}" {args_flag}"$@"\n',
        encoding="utf-8",
    )
    os.chmod(launcher, 0o755)
    return str(launcher)


def install_native_host(
    extension_id: Optional[str] = None,
    browser: str = "all",
    extra_extension_ids: Optional[Iterable[str]] = None,
    host_executable: Optional[Path] = None,
    register_windows_registry: bool = True,
) -> Path:
    """Write Chrome/Edge/Brave Native Messaging manifest(s) bound strictly to pinned extension ID(s)."""
    id_list: List[str] = []
    if extension_id:
        id_list.append(extension_id)
    if extra_extension_ids:
        id_list.extend(extra_extension_ids)
    ext_ids = _normalize_extension_ids(id_list if id_list else None)

    host_path = resolve_host_launch_path(host_executable=host_executable)
    allowed_origins = [f"chrome-extension://{eid}/" for eid in ext_ids]
    manifest = {
        "name": HOST_NAME,
        "description": "SnapgentV3 authenticated local bridge token broker",
        "path": host_path,
        "type": "stdio",
        "allowed_origins": allowed_origins,
    }
    manifest_json = json.dumps(manifest, indent=2) + "\n"

    if os.name == "nt":
        manifest_dir = Path.home() / ".snapgent" / "native-messaging"
        manifest_dir.mkdir(parents=True, exist_ok=True)
        manifest_path = manifest_dir / f"{HOST_NAME}.json"
        manifest_path.write_text(manifest_json, encoding="utf-8")

        if register_windows_registry:
            import winreg  # type: ignore

            reg_paths = []
            if browser in ("all", "chrome"):
                reg_paths.append(rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}")
            if browser in ("all", "edge"):
                reg_paths.append(rf"Software\Microsoft\Edge\NativeMessagingHosts\{HOST_NAME}")
            if browser in ("all", "brave"):
                reg_paths.append(rf"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\{HOST_NAME}")
            for reg_path in reg_paths:
                with winreg.CreateKey(winreg.HKEY_CURRENT_USER, reg_path) as key:
                    winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest_path))
        return manifest_path

    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
        dirs = []
        if browser in ("all", "chrome"):
            dirs.append(base / "Google" / "Chrome" / "NativeMessagingHosts")
        if browser in ("all", "edge"):
            dirs.append(base / "Microsoft Edge" / "NativeMessagingHosts")
        if browser in ("all", "brave"):
            dirs.append(base / "BraveSoftware" / "Brave-Browser" / "NativeMessagingHosts")
    else:
        cfg = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
        dirs = []
        if browser in ("all", "chrome"):
            dirs.append(cfg / "google-chrome" / "NativeMessagingHosts")
            dirs.append(cfg / "chromium" / "NativeMessagingHosts")
        if browser in ("all", "edge"):
            dirs.append(cfg / "microsoft-edge" / "NativeMessagingHosts")
        if browser in ("all", "brave"):
            dirs.append(cfg / "BraveSoftware" / "Brave-Browser" / "NativeMessagingHosts")

    last_path = Path.home() / ".snapgent" / "native-messaging" / f"{HOST_NAME}.json"
    for d in dirs:
        try:
            d.mkdir(parents=True, exist_ok=True)
            mp = d / f"{HOST_NAME}.json"
            mp.write_text(manifest_json, encoding="utf-8")
            last_path = mp
        except OSError:
            continue
    return last_path


def run_native_host_loop(
    token_path: Optional[Path] = None,
    approver_token_path: Optional[Path] = None,
) -> int:
    """Serve Native Messaging stdio protocol messages until stdin closes."""
    while True:
        try:
            req = _read_native_message()
        except Exception as err:
            _write_native_message({"ok": False, "error": f"Invalid native message: {err}"})
            return 1
        if req is None:
            return 0
        try:
            resp = handle_native_request(
                req,
                token_path=token_path or DEFAULT_TOKEN_PATH,
                approver_token_path=approver_token_path or DEFAULT_APPROVER_TOKEN_PATH,
            )
        except Exception as err:
            resp = {"ok": False, "error": str(err)}
        _write_native_message(resp)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="SnapgentV3 Chrome/Edge Native Messaging Host")
    parser.add_argument(
        "--install",
        nargs="?",
        const=PINNED_EXTENSION_ID,
        metavar="EXTENSION_ID",
        help=f"Register native host manifest (defaults to pinned ID {PINNED_EXTENSION_ID})",
    )
    parser.add_argument("--extra-id", action="append", default=[], help="Additional allowed extension ID")
    parser.add_argument("--browser", choices=("all", "chrome", "edge", "brave"), default="all")
    args, _unknown = parser.parse_known_args(argv)

    if args.install:
        manifest_path = install_native_host(
            args.install,
            browser=args.browser,
            extra_extension_ids=args.extra_id,
        )
        tok = ensure_auth_token(DEFAULT_TOKEN_PATH)
        ensure_approver_token(DEFAULT_APPROVER_TOKEN_PATH, caller_token=tok)
        print(f"Installed Native Messaging host manifest: {manifest_path}")
        print(f"Allowed extension origin: chrome-extension://{PINNED_EXTENSION_ID}/")
        return 0

    return run_native_host_loop()


if __name__ == "__main__":
    raise SystemExit(main())
