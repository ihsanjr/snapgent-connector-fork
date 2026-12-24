#!/usr/bin/env python3
"""Looking through folders: never through a link, never longer than allowed."""

import os
import stat
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Iterator, Optional

# Symbolic links and junctions. Cloud files are reparse points too, and are real files.
LINK_TAGS = {0xA000000C, 0xA0000003}
# FILE_ATTRIBUTE_OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS: reading starts a download.
CLOUD_ONLY = 0x1000 | 0x40000 | 0x400000


def _is_link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) in LINK_TAGS


def is_link(path: Any) -> bool:
    try:
        return _is_link(os.lstat(path))
    except (OSError, ValueError):
        return False


@dataclass(frozen=True)
class Entry:
    path: str
    name: str
    folder: bool
    link: bool
    size: int
    mtime_ns: int
    cloud_only: bool


def entry_of(path: str, name: str, info: os.stat_result) -> Entry:
    link = _is_link(info)
    return Entry(path, name, stat.S_ISDIR(info.st_mode) and not link, link, info.st_size, info.st_mtime_ns,
                 bool(getattr(info, "st_file_attributes", 0) & CLOUD_ONLY))


class Walk:
    """Everything below a folder, nearest first. `stopped` tells why it ended early, if it did."""

    def __init__(self, folder: Any, seconds: Optional[float] = None, limit: Optional[int] = None,
                 enter: Callable[[Entry], bool] = lambda _entry: True) -> None:
        self.folder = str(folder)
        self.deadline = None if seconds is None else time.monotonic() + seconds
        self.limit = limit
        self.enter = enter
        self.seen = 0
        self.unreadable = 0
        self.stopped: Optional[str] = None

    def __iter__(self) -> Iterator[Entry]:
        waiting = deque([self.folder])
        while waiting:
            folder = waiting.popleft()
            try:
                with os.scandir(folder) as entries:
                    listed = sorted(entries, key=lambda item: item.name.lower())
            except OSError:
                self.unreadable += 1
                continue
            for item in listed:
                if self.deadline is not None and time.monotonic() >= self.deadline:
                    self.stopped = "time"
                    return
                if self.limit is not None and self.seen >= self.limit:
                    self.stopped = "limit"
                    return
                try:
                    entry = entry_of(item.path, item.name, item.stat(follow_symlinks=False))
                except OSError:
                    self.unreadable += 1
                    continue
                self.seen += 1
                if entry.folder and self.enter(entry):
                    waiting.append(entry.path)
                yield entry
