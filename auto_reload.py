"""Developer loop: watch the bridge, config and extension for changed files.

The bridge polls this snapshot once a second while it runs from source. Python
changes restart the MCP servers (or the bridge itself when its own modules
change), config changes restart the MCP servers, and extension changes ask the
browser extension to reload. Tests and helper scripts are ignored.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterable, Tuple

POLL_SECONDS = 1.0
SETTLE_SECONDS = 0.35

# Modules imported by bridge.py itself. Editing one needs a fresh bridge process,
# not just a fresh MCP child.
BRIDGE_CORE_FILES = frozenset(
    {
        "auto_reload.py",
        "bridge.py",
        "ai_gateway.py",
        "handoff_broker.py",
        "native_host.py",
        "snapgent_security.py",
    }
)

PYTHON_EXCLUDE = frozenset({"setup-config.py"})
EXTENSION_SUFFIXES = frozenset({".js", ".json", ".html", ".css"})
EXTENSION_EXCLUDE = frozenset({"README.md"})


@dataclass
class Changes:
    python: list[str] = field(default_factory=list)
    extension: list[str] = field(default_factory=list)
    config: bool = False

    def __bool__(self) -> bool:
        return bool(self.python or self.extension or self.config)

    def add(self, other: "Changes") -> None:
        self.python = sorted(set(self.python) | set(other.python))
        self.extension = sorted(set(self.extension) | set(other.extension))
        self.config = self.config or other.config

    @property
    def needs_bridge_restart(self) -> bool:
        return any(Path(name).name in BRIDGE_CORE_FILES for name in self.python)


def _stamp(path: Path) -> Tuple[int, int] | None:
    try:
        info = os.stat(path)
    except OSError:
        return None
    return info.st_mtime_ns, info.st_size


def snapshot(root: Path, extension_dir: Path, config_path: Path) -> Dict[str, Tuple[int, int]]:
    files: Dict[str, Tuple[int, int]] = {}

    try:
        python_files = sorted(root.glob("*.py"))
    except OSError:
        python_files = []
    for path in python_files:
        name = path.name
        if name.startswith("test_") or name in PYTHON_EXCLUDE:
            continue
        stamp = _stamp(path)
        if stamp is not None:
            files[f"python:{name}"] = stamp

    config_stamp = _stamp(config_path)
    if config_stamp is not None:
        files["config:"] = config_stamp

    try:
        extension_files = sorted(extension_dir.rglob("*"))
    except OSError:
        extension_files = []
    for path in extension_files:
        try:
            if not path.is_file():
                continue
            name = path.name
            if name.startswith("test-") or name in EXTENSION_EXCLUDE:
                continue
            if path.suffix.lower() not in EXTENSION_SUFFIXES:
                continue
            rel = path.relative_to(extension_dir).as_posix()
        except (OSError, ValueError):
            continue
        stamp = _stamp(path)
        if stamp is not None:
            files[f"extension:{rel}"] = stamp

    return files


def diff(
    previous: Dict[str, Tuple[int, int]], current: Dict[str, Tuple[int, int]]
) -> Changes:
    changes = Changes()
    for key in sorted(set(previous) | set(current)):
        if previous.get(key) == current.get(key):
            continue
        kind, _, name = key.partition(":")
        if kind == "python":
            changes.python.append(name)
        elif kind == "extension":
            changes.extension.append(name)
        elif kind == "config":
            changes.config = True
    return changes


class Watcher:
    def __init__(self, root: Path, extension_dir: Path, config_path: Path) -> None:
        self.root = Path(root)
        self.extension_dir = Path(extension_dir)
        self.config_path = Path(config_path)
        self._files = snapshot(self.root, self.extension_dir, self.config_path)

    def prime(self, kind: str | None = None) -> None:
        """Forget a change the bridge itself just made (or the whole baseline)."""
        current = snapshot(self.root, self.extension_dir, self.config_path)
        if kind is None:
            self._files = current
            return
        prefix = f"{kind}:"
        self._files = {
            key: value for key, value in self._files.items() if not key.startswith(prefix)
        }
        self._files.update(
            {key: value for key, value in current.items() if key.startswith(prefix)}
        )

    def poll(self) -> Changes:
        current = snapshot(self.root, self.extension_dir, self.config_path)
        changes = diff(self._files, current)
        self._files = current
        return changes
