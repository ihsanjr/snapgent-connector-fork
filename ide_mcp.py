#!/usr/bin/env python3
"""Canonical parameterized MCP server for VS Code and Antigravity IDE workspaces."""

import argparse
import base64
import ctypes
import errno
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple
from urllib.parse import unquote, urlparse

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import text_files  # noqa: E402
from snapgent_security import (  # noqa: E402
    _normalize_path_candidate,
    check_sensitive_read_path,
    check_sensitive_write_path,
)

try:
    # MCP messages are UTF-8. A pipe on Windows is read in the ANSI code page otherwise.
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

IGNORED_DIRECTORIES = {
    ".git", ".hg", ".svn", ".venv", "venv", "node_modules",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".next", "dist", "build",
}
MAX_RESULTS = 500
MAX_FILE_CHARS = 200_000
SAFE_PROJECT_SCRIPTS = {"build", "check", "format", "lint", "test", "typecheck"}
STR = {"type": "string"}


@dataclass(frozen=True)
class IDEProfile:
    ide_id: str
    display_name: str
    server_name: str
    win_executables: Tuple[str, ...]
    win_storage_products: Tuple[str, ...]
    posix_storage_products: Tuple[str, ...]
    require_active_on_list: bool = False
    # Linux-only extra config roots: a bare name is joined to $XDG_CONFIG_HOME,
    # a "~/..." value is an absolute Flatpak/Snap location.
    linux_extra_storage: Tuple[str, ...] = ()


VSCODE_PROFILE = IDEProfile(
    ide_id="vscode",
    display_name="VS Code",
    server_name="vscode-mcp",
    win_executables=("Code.exe", "Code - Insiders.exe", "VSCodium.exe"),
    win_storage_products=("Code", "Code - Insiders", "VSCodium"),
    posix_storage_products=("Code", "Code - Insiders", "VSCodium"),
    linux_extra_storage=(
        "codium",
        "Code - OSS",
        "~/.var/app/com.vscodium.codium/config/VSCodium",
        "~/snap/codium/current/.config/VSCodium",
    ),
    require_active_on_list=False,
)

ANTIGRAVITY_PROFILE = IDEProfile(
    ide_id="antigravity",
    display_name="Antigravity IDE",
    server_name="antigravity-mcp",
    win_executables=("Antigravity IDE.exe", "Antigravity.exe"),
    win_storage_products=("Antigravity IDE", "Antigravity", "antigravity"),
    posix_storage_products=("Antigravity IDE", "Antigravity", "antigravity"),
    require_active_on_list=False,
)

PROFILES: Dict[str, IDEProfile] = {
    "vscode": VSCODE_PROFILE,
    "antigravity": ANTIGRAVITY_PROFILE,
}


def storage_paths_for(profile: IDEProfile) -> List[Path]:
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if not appdata:
            return []
        base = Path(appdata)
        return [
            base / product / "User" / "globalStorage" / "storage.json"
            for product in profile.win_storage_products
        ]
    if sys.platform == "linux":
        config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
        paths = [
            config / product / "User" / "globalStorage" / "storage.json"
            for product in profile.posix_storage_products
        ]
        for extra in profile.linux_extra_storage:
            root = Path(extra).expanduser() if extra.startswith("~") else config / extra
            paths.append(root / "User" / "globalStorage" / "storage.json")
        return paths
    support = Path.home() / "Library" / "Application Support"
    return [
        support / product / "User" / "globalStorage" / "storage.json"
        for product in profile.posix_storage_products
    ]


def active_folder_for(profile: IDEProfile, storage_paths: Optional[List[Path]] = None) -> Optional[Path]:
    env_dir = os.environ.get("ZS_WORKSPACE") or os.environ.get("VSCODE_WORKSPACE")
    if env_dir:
        try:
            cand = Path(env_dir).resolve()
            if cand.is_dir():
                return cand
        except (OSError, ValueError):
            pass

    if sys.platform == "win32":
        # One unfiltered tasklist call covers every executable of the profile
        # (Code, Insiders, VSCodium). A failing tasklist means "not detectable",
        # not a hard error, so callers fall back to the bridge workspace.
        try:
            result = subprocess.run(
                ["tasklist", "/NH"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
                check=False,
            )
        except (subprocess.SubprocessError, OSError):
            return None
        if result.returncode != 0:
            return None
        listing = (result.stdout or "").lower()
        if not any(exe.lower() in listing for exe in profile.win_executables):
            return None

    paths = storage_paths if storage_paths is not None else storage_paths_for(profile)
    for storage_path in paths:
        if not storage_path.is_file():
            continue
        try:
            data = json.loads(storage_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, json.JSONDecodeError):
            continue

        windows_state = data.get("windowsState") or {}
        uris: List[str] = []
        last_folder = (windows_state.get("lastActiveWindow") or {}).get("folder")
        if last_folder:
            uris.append(last_folder)
        uris.extend(
            folder
            for window in (windows_state.get("openedWindows") or [])
            if (folder := (window or {}).get("folder"))
        )

        for uri in uris:
            try:
                parsed = urlparse(uri)
                path = unquote(parsed.path)
                if sys.platform == "win32" and re.match(r"^/[A-Za-z]:/", path):
                    path = path[1:]
                candidate = Path(path).resolve()
            except (OSError, ValueError):
                continue
            if candidate.is_dir():
                return candidate
    return None


_EXE_CHECK_CACHE: Dict[str, Tuple[float, Optional[bool]]] = {}


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        try:
            kernel32 = ctypes.windll.kernel32
            kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            kernel32.OpenProcess.restype = ctypes.c_void_p
            kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
            kernel32.GetExitCodeProcess.restype = ctypes.c_int
            kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
            kernel32.CloseHandle.restype = ctypes.c_int
            kernel32.GetLastError.argtypes = []
            kernel32.GetLastError.restype = ctypes.c_uint32

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_ACCESS_DENIED = 5
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                return int(kernel32.GetLastError()) == ERROR_ACCESS_DENIED
            try:
                exit_code = ctypes.c_uint32(0)
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return False
                return int(exit_code.value) == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except OSError as exc:
        return getattr(exc, "errno", None) == errno.EPERM


def _ide_exe_running(profile: Optional[IDEProfile], ttl_s: float = 5.0) -> Optional[bool]:
    if profile is None:
        return None
    if sys.platform != "win32":
        return None
    now = time.monotonic()
    cached = _EXE_CHECK_CACHE.get(profile.ide_id)
    if cached and (now - cached[0]) < ttl_s:
        return cached[1]
    try:
        result = subprocess.run(
            ["tasklist", "/NH"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            check=False,
        )
        if result.returncode != 0:
            return None
        listing = (result.stdout or "").lower()
        running = any(exe.lower() in listing for exe in profile.win_executables)
    except (subprocess.SubprocessError, OSError):
        running = None
    _EXE_CHECK_CACHE[profile.ide_id] = (now, running)
    return running


def _load_valid_workspace_file(
    state_file: Path,
    expected_ide: str,
    profile: Optional[IDEProfile],
    max_legacy_age_ms: int = 60_000,
) -> Optional[Path]:
    if not state_file.is_file():
        return None
    try:
        data = json.loads(state_file.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    ide = str(data.get("ide") or "").strip().lower()
    if ide and ide != expected_ide:
        return None
    workspace = data.get("workspace")
    if not isinstance(workspace, str) or not workspace.strip():
        return None
    try:
        candidate = Path(workspace).resolve()
    except (OSError, ValueError):
        return None
    if not candidate.is_dir():
        return None
    raw_pid = data.get("pid")
    if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) and raw_pid > 0:
        return candidate if _pid_alive(raw_pid) else None
    exe_alive = _ide_exe_running(profile)
    if exe_alive is False:
        return None
    if exe_alive is True:
        return candidate
    updated_at = data.get("updated_at")
    if isinstance(updated_at, (int, float)) and (time.time() * 1000.0 - float(updated_at)) <= max_legacy_age_ms:
        return candidate
    return None


def snapgent_active_workspace(expected_ide: str = "vscode", state_dir: Optional[Path] = None) -> Optional[Path]:
    env_ws = os.environ.get("ZS_WORKSPACE", "").strip()
    if env_ws:
        try:
            candidate = Path(env_ws).resolve()
            if candidate.is_dir():
                return candidate
        except (OSError, ValueError):
            pass

    base_dir = state_dir if state_dir is not None else (Path.home() / ".snapgent")
    ide_key = str(expected_ide or "vscode").strip().lower()
    profile = PROFILES.get(ide_key)
    per_ide = _load_valid_workspace_file(base_dir / "workspaces" / f"{ide_key}.json", ide_key, profile)
    if per_ide is not None:
        return per_ide
    return _load_valid_workspace_file(base_dir / "active-workspace.json", ide_key, profile)


def resolve_workspace_root(profile: IDEProfile) -> Path:
    synced = snapgent_active_workspace(profile.ide_id)
    if synced is not None:
        return synced
    active = active_folder_for(profile)
    if active is None:
        raise RuntimeError(f"Open a project folder in {profile.display_name} before using the {profile.display_name} MCP server.")
    return active.resolve()


def normalize_target(rel_or_abs: str, root: Path) -> Path:
    raw = str(rel_or_abs or ".")
    path = Path(raw)
    for part in path.parts:
        if part in ("", ".", "..", path.anchor, "/"):
            continue
        if part != part.rstrip(". "):
            raise PermissionError(f"Invalid path component with trailing dot or space: {rel_or_abs}")
    if not path.is_absolute():
        path = root / path
    target = path.resolve()
    try:
        target.relative_to(root)
    except ValueError as error:
        raise ValueError(f"Path escapes workspace root: {rel_or_abs}") from error
    return target


def _relative(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix() or "."


def _check_symlink_escalation(raw_path: str, resolved_target: Path, root: Path, mode: str) -> None:
    """Reject symlink aliases that resolve to sensitive read/write paths without direct approval."""
    raw_obj = Path(raw_path or ".")
    lexical = raw_obj if raw_obj.is_absolute() else (root / raw_obj)
    lexical_abs = Path(os.path.abspath(str(lexical)))
    try:
        lex_rel = _normalize_path_candidate(lexical_abs.relative_to(root).as_posix())
    except ValueError:
        lex_rel = ""
    res_rel = _normalize_path_candidate(_relative(resolved_target, root))
    via_symlink = lexical.is_symlink() or (lex_rel != res_rel)
    if not via_symlink:
        return
    if mode in ("read", "both"):
        hit_r = check_sensitive_read_path({"path": res_rel})
        if hit_r:
            raise PermissionError(f"Symlink target resolves to protected read path ({hit_r[1]}): {res_rel}")
    if mode in ("write", "both"):
        hit_w = check_sensitive_write_path({"path": res_rel})
        if hit_w:
            raise PermissionError(f"Symlink target resolves to protected write path ({hit_w[1]}): {res_rel}")


def _iter_files(base: Path, root: Optional[Path] = None) -> Iterable[Path]:
    if base.is_symlink():
        return
    if base.is_file():
        if root is not None and check_sensitive_read_path({"path": _relative(base, root)}):
            return
        yield base
        return
    for current, dirs, names in os.walk(base, followlinks=False):
        current_path = Path(current)
        dirs[:] = sorted(
            name for name in dirs
            if name not in IGNORED_DIRECTORIES and not (current_path / name).is_symlink()
        )
        for name in sorted(names):
            candidate = current_path / name
            if candidate.is_symlink():
                continue
            if root is not None and check_sensitive_read_path({"path": _relative(candidate, root)}):
                continue
            yield candidate


def _read_text(path: Path) -> str:
    """The text of a file in its own encoding, with plain line endings."""
    try:
        return text_files.decode(path.read_bytes()).shown
    except text_files.NotText:
        return path.read_text(encoding="utf-8", errors="replace")


def _run_process(command: List[str], root: Path, timeout: int = 30) -> str:
    result = subprocess.run(
        command,
        cwd=str(root),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=timeout,
        check=False,
    )
    output = result.stdout.strip() or result.stderr.strip() or "(no output)"
    if result.returncode:
        raise RuntimeError(
            f"Command exited with status {result.returncode}:\n{output[:MAX_FILE_CHARS]}"
        )
    return output[:MAX_FILE_CHARS]


def _read_snapgent_state(filename: str) -> Optional[Dict[str, Any]]:
    state_file = Path.home() / ".snapgent" / filename
    if not state_file.is_file():
        return None
    try:
        data = json.loads(state_file.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _tool(name: str, description: str, properties: Dict[str, Any], required: Optional[List[str]] = None) -> Dict[str, Any]:
    return {
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required or [],
        },
    }


def build_tools(profile: IDEProfile) -> List[Dict[str, Any]]:
    return [
        _tool("get_workspace_info", f"Get the active {profile.display_name} workspace name, path, active editor context, and Git status.", {}),
        _tool("get_diagnostics", "Read synced Problems panel diagnostics (errors/warnings) from the SnapgentV3 Companion extension.", {"severity": STR, "file": STR}),
        _tool("get_project_info", "Inspect common project manifests and package scripts.", {}),
        _tool("list_dir", "List files and folders in the workspace.", {"path": STR}),
        _tool("list_tree", "List a bounded tree of workspace files and folders.", {"path": STR, "max_depth": {"type": "integer", "minimum": 0, "maximum": 8}}),
        _tool("find_files", "Find workspace files by glob pattern.", {"path": STR, "pattern": STR}),
        _tool("search_files", "Search text in workspace files.", {"path": STR, "query": STR, "file_pattern": STR, "case_sensitive": {"type": "boolean"}}, ["path", "query"]),
        _tool("read_file", "Read a UTF-8 text file in the workspace.", {"path": STR}, ["path"]),
        _tool("read_files", "Read up to 50 workspace files.", {"paths": {"type": "array", "items": STR}}, ["paths"]),
        _tool("read_file_lines", "Read a bounded line range from a workspace file.", {"path": STR, "start_line": {"type": "integer", "minimum": 1}, "end_line": {"type": "integer", "minimum": 1}}, ["path"]),
        _tool("get_file_info", "Get size, type, extension, and modification time for a workspace path.", {"path": STR}, ["path"]),
        _tool("get_file_outline", "List class and function declarations from a source file.", {"path": STR}, ["path"]),
        _tool("create_file", "Create a new file without overwriting an existing file.", {"path": STR, "content": STR}, ["path"]),
        _tool("write_file", "Write or replace a UTF-8 text file inside the workspace.", {"path": STR, "content": STR}, ["path", "content"]),
        _tool("write_binary_file", "Write a binary file inside the workspace from base64 content.", {"path": STR, "content_base64": STR}, ["path", "content_base64"]),
        _tool("edit_file", "Replace an exact text snippet; by default the snippet must be unique.", {"path": STR, "old_text": STR, "new_text": STR, "replace_all": {"type": "boolean"}}, ["path", "old_text", "new_text"]),
        _tool("create_directory", "Create a directory inside the workspace.", {"path": STR}, ["path"]),
        _tool("move_file", "Move a file inside the workspace without overwriting a destination.", {"source": STR, "destination": STR}, ["source", "destination"]),
        _tool("copy_file", "Copy a file inside the workspace without overwriting a destination.", {"source": STR, "destination": STR}, ["source", "destination"]),
        _tool("git_status", "Show the current Git branch and working-tree status.", {}),
        _tool("git_diff", "Show unstaged Git changes, optionally for one workspace path.", {"path": STR}),
        _tool("git_log", "Show recent Git commits.", {"limit": {"type": "integer", "minimum": 1, "maximum": 50}}),
        _tool("git_branches", "List local Git branches.", {}),
        _tool("run_command", "Run a command with the workspace as its working directory.", {"command": STR, "args": {"type": "array", "items": STR}}, ["command"]),
        _tool("run_project_script", "Run a named safe script (build, check, format, lint, test, typecheck) from package.json.", {"script": STR}, ["script"]),
        _tool("run_tests", "Run the workspace test script, pytest, or .NET tests when configured.", {}),
        _tool("delete_file", "Delete one file inside the workspace; directories, the workspace root, and .git are refused.", {"path": STR}, ["path"]),
        _tool("apply_patch", "Apply several exact text replacements to one file; each old_text must match exactly once and nothing is written if any edit fails.", {"path": STR, "edits": {"type": "array", "items": {"type": "object", "properties": {"old_text": STR, "new_text": STR}, "required": ["old_text", "new_text"]}}}, ["path", "edits"]),
        _tool("git_add", "Stage specific workspace paths; staging the whole workspace is refused.", {"paths": {"type": "array", "items": STR}}, ["paths"]),
        _tool("git_commit", "Commit the currently staged changes with a message; no auto-staging and no amend.", {"message": STR}, ["message"]),
    ]


class IDEMCPServer:
    """Parameterized IDE workspace MCP server sharing one canonical implementation."""

    def __init__(
        self,
        profile: IDEProfile,
        root_resolver: Optional[Callable[[], Path]] = None,
    ) -> None:
        self.profile = profile
        self._root_resolver = root_resolver
        self.tools = build_tools(profile)

    def get_root(self) -> Path:
        if self._root_resolver is not None:
            return self._root_resolver()
        return resolve_workspace_root(self.profile)

    def get_workspace_info(self) -> Dict[str, Any]:
        root = self.get_root()
        info: Dict[str, Any] = {
            "name": root.name,
            "path": str(root),
            "is_git_repository": (root / ".git").exists(),
        }
        for state_name in (f"workspaces/{self.profile.ide_id}.json", "active-workspace.json"):
            state = _read_snapgent_state(state_name)
            if state and isinstance(state.get("active_editor"), dict):
                ws = state.get("workspace")
                if isinstance(ws, str) and ws.strip():
                    try:
                        if Path(ws).resolve() == root:
                            info["active_editor"] = state["active_editor"]
                            break
                    except (OSError, ValueError):
                        pass
        return info

    def get_diagnostics(self, severity: str = "", file: str = "") -> Dict[str, Any]:
        root = self.get_root()
        data = _read_snapgent_state("diagnostics.json")
        if not data:
            return {
                "available": False,
                "workspace": str(root),
                "summary": {"errors": 0, "warnings": 0, "total": 0},
                "diagnostics": [],
                "note": "No diagnostics synced yet. Install/enable SnapgentV3 Companion extension in VS Code or Antigravity IDE.",
            }
        items = data.get("diagnostics") if isinstance(data.get("diagnostics"), list) else []
        sev_filter = severity.strip().lower()
        file_filter = file.strip().replace("\\", "/").lower()
        filtered = []
        for entry in items:
            if not isinstance(entry, dict):
                continue
            if sev_filter and str(entry.get("severity", "")).lower() != sev_filter:
                continue
            if file_filter:
                entry_file = str(entry.get("file", "")).replace("\\", "/").lower()
                if file_filter not in entry_file:
                    continue
            filtered.append(entry)
        errors = sum(1 for item in filtered if str(item.get("severity", "")).lower() == "error")
        warnings = sum(1 for item in filtered if str(item.get("severity", "")).lower() == "warning")
        return {
            "available": True,
            "ide": data.get("ide"),
            "workspace": data.get("workspace") or str(root),
            "updated_at": data.get("updated_at"),
            "summary": {"errors": errors, "warnings": warnings, "total": len(filtered)},
            "diagnostics": filtered,
        }

    def get_project_info(self) -> Dict[str, Any]:
        root = self.get_root()
        info: Dict[str, Any] = {"workspace": root.name, "manifests": []}
        for filename in ("package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml", "*.sln"):
            candidates = sorted(root.glob(filename))[:10]
            for candidate in candidates:
                entry: Dict[str, Any] = {"path": _relative(candidate, root)}
                if candidate.name == "package.json":
                    try:
                        package = json.loads(candidate.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError) as error:
                        entry["error"] = str(error)
                    else:
                        entry["name"] = package.get("name")
                        entry["scripts"] = package.get("scripts", {})
                info["manifests"].append(entry)
        return info

    def list_dir(self, path: str = ".") -> List[Dict[str, str]]:
        root = self.get_root()
        target = normalize_target(path, root)
        if not target.exists():
            raise FileNotFoundError(f"Directory not found: {path}")
        if not target.is_dir():
            raise NotADirectoryError(f"Not a directory: {path}")
        return [
            {
                "name": child.name,
                "path": _relative(child, root),
                "type": "directory" if child.is_dir() else "file",
            }
            for child in sorted(target.iterdir(), key=lambda item: (item.is_file(), item.name.lower()))
        ]

    def list_tree(self, path: str = ".", max_depth: int = 3) -> List[Dict[str, Any]]:
        root = self.get_root()
        target = normalize_target(path, root)
        if not target.is_dir():
            raise NotADirectoryError(f"Not a directory: {path}")
        depth_limit = max(0, min(int(max_depth), 8))
        result: List[Dict[str, Any]] = []
        for current, dirs, files in os.walk(target):
            current_path = Path(current)
            depth = len(current_path.relative_to(target).parts)
            dirs[:] = sorted(name for name in dirs if name not in IGNORED_DIRECTORIES)
            for name in sorted(dirs) + sorted(files):
                entry_path = current_path / name
                result.append({
                    "path": _relative(entry_path, root),
                    "type": "directory" if entry_path.is_dir() else "file",
                })
                if len(result) >= MAX_RESULTS:
                    return result
            if depth >= depth_limit:
                dirs[:] = []
        return result

    def find_files(self, path: str = ".", pattern: str = "*") -> List[str]:
        root = self.get_root()
        base = normalize_target(path, root)
        if not base.exists():
            raise FileNotFoundError(f"Path not found: {path}")
        if not base.is_dir():
            raise NotADirectoryError(f"Not a directory: {path}")
        matches = [
            _relative(file_path, root)
            for file_path in _iter_files(base, root)
            if fnmatch.fnmatch(file_path.name, pattern)
            or fnmatch.fnmatch(_relative(file_path, base), pattern)
        ]
        return matches[:MAX_RESULTS]

    def search_files(
        self, path: str, query: str, file_pattern: str = "*", case_sensitive: bool = False
    ) -> List[Dict[str, Any]]:
        root = self.get_root()
        target = normalize_target(path, root)
        if not target.exists():
            raise FileNotFoundError(f"Path not found: {path}")
        if not query.strip():
            raise ValueError("Search query cannot be empty.")
        if target.is_file():
            _check_symlink_escalation(path, target, root, "read")
        needle = query if case_sensitive else query.lower()
        matches: List[Dict[str, Any]] = []
        files = [target] if target.is_file() else _iter_files(target, root)
        for file_path in files:
            if not fnmatch.fnmatch(file_path.name, file_pattern):
                continue
            try:
                text = _read_text(file_path)
            except OSError:
                continue
            for line_number, line in enumerate(text.splitlines(), start=1):
                haystack = line if case_sensitive else line.lower()
                if needle in haystack:
                    matches.append({
                        "path": _relative(file_path, root),
                        "line": line_number,
                        "text": line[:500],
                    })
                    if len(matches) >= MAX_RESULTS:
                        return matches
        return matches

    def read_file(self, path: str) -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "read")
        if not target.is_file():
            raise FileNotFoundError(f"File not found: {path}")
        content = _read_text(target)
        if len(content) > MAX_FILE_CHARS:
            return content[:MAX_FILE_CHARS] + "\n[truncated]"
        return content

    def read_files(self, paths: List[str]) -> List[Dict[str, str]]:
        if len(paths) > 50:
            raise ValueError("Read at most 50 files per request.")
        return [{"path": path, "content": self.read_file(path)} for path in paths]

    def read_file_lines(self, path: str, start_line: int = 1, end_line: int = 200) -> str:
        if start_line < 1 or end_line < start_line:
            raise ValueError("Line numbers must be positive, and end_line must be >= start_line.")
        if end_line - start_line > 999:
            raise ValueError("Read at most 1000 lines per request.")
        lines = self.read_file(path).splitlines()
        return "\n".join(
            f"{number}: {lines[number - 1]}"
            for number in range(start_line, min(end_line, len(lines)) + 1)
        )

    def get_file_info(self, path: str) -> Dict[str, Any]:
        root = self.get_root()
        target = normalize_target(path, root)
        if not target.exists():
            raise FileNotFoundError(f"Path not found: {path}")
        stat = target.stat()
        return {
            "path": _relative(target, root),
            "type": "directory" if target.is_dir() else "file",
            "size_bytes": stat.st_size,
            "modified": stat.st_mtime,
            "suffix": target.suffix,
        }

    def get_file_outline(self, path: str) -> List[Dict[str, Any]]:
        content = self.read_file(path)
        patterns = (
            r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)",
            r"^\s*class\s+([A-Za-z_]\w*)",
            r"^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)",
            r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)",
        )
        result = []
        for line_number, line in enumerate(content.splitlines(), start=1):
            for pattern in patterns:
                match = re.search(pattern, line)
                if match:
                    result.append({"name": match.group(1), "line": line_number})
                    break
        return result[:MAX_RESULTS]

    def create_file(self, path: str, content: str = "") -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "write")
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            with target.open("x", encoding="utf-8", newline="") as file:
                file.write(content)
        except FileExistsError as error:
            raise FileExistsError(f"File already exists: {path}") from error
        return f"Created {_relative(target, root)}"

    def write_binary_file(self, path: str, content_base64: str) -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "write")
        try:
            data = base64.b64decode(content_base64, validate=True)
        except (ValueError, TypeError) as error:
            raise ValueError("content_base64 is not valid base64.") from error
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return f"Saved {_relative(target, root)} ({len(data)} bytes)"

    def write_file(self, path: str, content: str) -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "write")
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            try:
                data = text_files.rewritten(text_files.load(target), content)
            except text_files.NotText:
                data = text_files.new_bytes(target.name, content)
            text_files.write_atomic(target, data)
        else:
            text_files.write_new(target, text_files.new_bytes(target.name, content))
        return f"Saved {_relative(target, root)}"

    def edit_file(self, path: str, old_text: str, new_text: str, replace_all: bool = False) -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "both")
        if not target.is_file():
            raise FileNotFoundError(f"File not found: {path}")
        data, count = text_files.edit_counted(text_files.load(target), [(old_text, new_text, replace_all)])
        text_files.write_atomic(target, data)
        return f"Updated {_relative(target, root)} ({count} replacement(s))"

    def create_directory(self, path: str) -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "write")
        target.mkdir(parents=True, exist_ok=True)
        return f"Directory ready: {_relative(target, root)}"

    def move_file(self, source: str, destination: str) -> str:
        root = self.get_root()
        source_path = normalize_target(source, root)
        destination_path = normalize_target(destination, root)
        _check_symlink_escalation(source, source_path, root, "both")
        _check_symlink_escalation(destination, destination_path, root, "write")
        if not source_path.is_file():
            raise FileNotFoundError(f"File not found: {source}")
        if destination_path.exists():
            raise FileExistsError(f"Destination already exists: {destination}")
        destination_path.parent.mkdir(parents=True, exist_ok=True)
        source_path.rename(destination_path)
        return f"Moved {_relative(source_path, root)} to {_relative(destination_path, root)}"

    def copy_file(self, source: str, destination: str) -> str:
        root = self.get_root()
        source_path = normalize_target(source, root)
        destination_path = normalize_target(destination, root)
        _check_symlink_escalation(source, source_path, root, "read")
        _check_symlink_escalation(destination, destination_path, root, "write")
        if not source_path.is_file():
            raise FileNotFoundError(f"File not found: {source}")
        if destination_path.exists():
            raise FileExistsError(f"Destination already exists: {destination}")
        destination_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source_path, destination_path)
        return f"Copied {_relative(source_path, root)} to {_relative(destination_path, root)}"

    def git_status(self) -> str:
        return _run_process(["git", "status", "--short", "--branch"], self.get_root())

    def git_diff(self, path: str = "") -> str:
        root = self.get_root()
        command = ["git", "diff", "--"]
        if path:
            command.append(_relative(normalize_target(path, root), root))
        return _run_process(command, root)

    def git_log(self, limit: int = 10) -> str:
        if limit < 1 or limit > 50:
            raise ValueError("limit must be between 1 and 50.")
        return _run_process(["git", "log", f"-{limit}", "--oneline", "--decorate"], self.get_root())

    def git_branches(self) -> str:
        return _run_process(["git", "branch", "--format=%(refname:short)"], self.get_root())

    def delete_file(self, path: str) -> str:
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "write")
        if target == root or ".git" in target.relative_to(root).parts:
            raise ValueError(f"Refusing to delete protected path: {path}")
        if target.is_dir():
            raise IsADirectoryError(f"Not a file (directories are not deleted): {path}")
        if not target.is_file():
            raise FileNotFoundError(f"File not found: {path}")
        target.unlink()
        return f"Deleted {_relative(target, root)}"

    def apply_patch(self, path: str, edits: List[Dict[str, Any]]) -> str:
        if not isinstance(edits, list) or not edits:
            raise ValueError("edits must be a non-empty list.")
        root = self.get_root()
        target = normalize_target(path, root)
        _check_symlink_escalation(path, target, root, "both")
        if not target.is_file():
            raise FileNotFoundError(f"File not found: {path}")
        for index, edit in enumerate(edits, start=1):
            if not isinstance(edit, dict):
                raise ValueError(f"Edit {index} must be an object with old_text and new_text.")
        changes = [(edit.get("old_text"), edit.get("new_text")) for edit in edits]
        text_files.write_atomic(target, text_files.edit(text_files.load(target), changes))
        return f"Patched {_relative(target, root)} ({len(edits)} edit(s))"

    def git_add(self, paths: List[str]) -> str:
        if not isinstance(paths, list) or not paths:
            raise ValueError("paths must be a non-empty list.")
        root = self.get_root()
        relatives = [_relative(normalize_target(item, root), root) for item in paths]
        if "." in relatives:
            raise ValueError("Stage specific paths, not the whole workspace.")
        _run_process(["git", "add", "--", *relatives], root)
        return f"Staged {len(relatives)} path(s): " + ", ".join(relatives)

    def git_commit(self, message: str) -> str:
        if not isinstance(message, str) or not message.strip():
            raise ValueError("Commit message cannot be empty.")
        return _run_process(["git", "commit", "-m", message.strip()], self.get_root(), timeout=120)

    def run_command(self, command: str, args: Optional[List[str]] = None) -> str:
        if not command.strip():
            raise ValueError("Command cannot be empty.")
        root = self.get_root()
        extra_args = args or []
        if os.name == "nt":
            return _run_process(["cmd.exe", "/c", command, *extra_args], root, timeout=30)
        return _run_process([command, *extra_args], root, timeout=30)

    def _package_script_command(self, script: str, root: Path) -> List[str]:
        if script not in SAFE_PROJECT_SCRIPTS:
            raise ValueError(f"Script must be one of: {', '.join(sorted(SAFE_PROJECT_SCRIPTS))}.")
        package_path = root / "package.json"
        if not package_path.is_file():
            raise FileNotFoundError("No package.json found in the workspace root.")
        try:
            package = json.loads(package_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError(f"Could not read package.json: {error}") from error
        if script not in (package.get("scripts") or {}):
            raise ValueError(f"package.json does not define the '{script}' script.")
        manager = "npm"
        if (root / "pnpm-lock.yaml").exists():
            manager = "pnpm"
        elif (root / "yarn.lock").exists():
            manager = "yarn"
        elif (root / "bun.lock").exists() or (root / "bun.lockb").exists():
            manager = "bun"
        if os.name == "nt":
            return ["cmd.exe", "/c", manager, "run", script]
        return [manager, "run", script]

    def run_project_script(self, script: str) -> str:
        root = self.get_root()
        return _run_process(self._package_script_command(script, root), root, timeout=300)

    def run_tests(self) -> str:
        root = self.get_root()
        if (root / "package.json").is_file():
            return self.run_project_script("test")
        if (root / "pyproject.toml").is_file() or (root / "pytest.ini").is_file():
            return _run_process([sys.executable, "-m", "pytest"], root, timeout=300)
        if any(root.glob("*.sln")) or any(root.glob("*.csproj")):
            return _run_process(["dotnet", "test"], root, timeout=300)
        raise FileNotFoundError("No supported test setup found (package.json, pytest, or .NET project).")

    def tool_dispatch(self, name: str, args: Dict[str, Any]) -> Any:
        handlers = {
            "get_workspace_info": lambda: self.get_workspace_info(),
            "get_diagnostics": lambda: self.get_diagnostics(args.get("severity", ""), args.get("file", "")),
            "get_project_info": lambda: self.get_project_info(),
            "list_dir": lambda: self.list_dir(args.get("path", ".")),
            "list_tree": lambda: self.list_tree(args.get("path", "."), args.get("max_depth", 3)),
            "find_files": lambda: self.find_files(args.get("path", "."), args.get("pattern", "*")),
            "search_files": lambda: self.search_files(args["path"], args["query"], args.get("file_pattern", "*"), args.get("case_sensitive", False)),
            "read_file": lambda: self.read_file(args["path"]),
            "read_files": lambda: self.read_files(args["paths"]),
            "read_file_lines": lambda: self.read_file_lines(args["path"], args.get("start_line", 1), args.get("end_line", 200)),
            "get_file_info": lambda: self.get_file_info(args["path"]),
            "get_file_outline": lambda: self.get_file_outline(args["path"]),
            "create_file": lambda: self.create_file(args["path"], args.get("content", "")),
            "write_file": lambda: self.write_file(args["path"], args["content"]),
            "write_binary_file": lambda: self.write_binary_file(args["path"], args["content_base64"]),
            "edit_file": lambda: self.edit_file(args["path"], args["old_text"], args["new_text"], args.get("replace_all", False)),
            "create_directory": lambda: self.create_directory(args["path"]),
            "move_file": lambda: self.move_file(args["source"], args["destination"]),
            "copy_file": lambda: self.copy_file(args["source"], args["destination"]),
            "git_status": lambda: self.git_status(),
            "git_diff": lambda: self.git_diff(args.get("path", "")),
            "git_log": lambda: self.git_log(args.get("limit", 10)),
            "git_branches": lambda: self.git_branches(),
            "run_command": lambda: self.run_command(args["command"], args.get("args", [])),
            "run_project_script": lambda: self.run_project_script(args["script"]),
            "run_tests": lambda: self.run_tests(),
            "delete_file": lambda: self.delete_file(args["path"]),
            "apply_patch": lambda: self.apply_patch(args["path"], args["edits"]),
            "git_add": lambda: self.git_add(args["paths"]),
            "git_commit": lambda: self.git_commit(args["message"]),
        }
        handler = handlers.get(name)
        if handler is None:
            raise ValueError(f"Unknown tool: {name}")
        return handler()

    def handle_request(self, request: Dict[str, Any]) -> None:
        method = request.get("method")
        request_id = request.get("id")
        params = request.get("params") or {}

        if method in ("initialize", "ping"):
            result = (
                {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": self.profile.server_name, "version": "2.0.0"},
                }
                if method == "initialize"
                else {}
            )
            send_message({"jsonrpc": "2.0", "id": request_id, "result": result})
            return

        if method == "tools/list":
            if self.profile.require_active_on_list:
                has_ws = snapgent_active_workspace(self.profile.ide_id) is not None or active_folder_for(self.profile) is not None
                tools = self.tools if has_ws else []
            else:
                tools = self.tools
            send_message({"jsonrpc": "2.0", "id": request_id, "result": {"tools": tools}})
            return

        if method == "tools/call":
            try:
                output = self.tool_dispatch(params.get("name", ""), params.get("arguments") or {})
                text = output if isinstance(output, str) else json.dumps(output, ensure_ascii=False)
                send_message({
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "content": [{"type": "text", "text": text}],
                        "structuredContent": {"result": output},
                    },
                })
            except Exception as error:
                send_message({
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": -32603, "message": str(error)},
                })
            return

        if method == "notifications/initialized":
            return
        send_message({
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        })

    def serve_stdio(self) -> None:
        for line in sys.stdin:
            stripped = line.strip()
            if not stripped:
                continue
            try:
                request = json.loads(stripped)
            except json.JSONDecodeError:
                continue
            if isinstance(request, dict):
                self.handle_request(request)


def send_message(message: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()


def run_cli(default_ide: str = "vscode") -> None:
    parser = argparse.ArgumentParser(description="SnapgentV3 unified IDE workspace MCP server")
    parser.add_argument("--ide", choices=tuple(PROFILES.keys()), default=default_ide)
    args, _ = parser.parse_known_args()
    server = IDEMCPServer(PROFILES[args.ide])
    server.serve_stdio()


if __name__ == "__main__":
    run_cli()
