#!/usr/bin/env python3
"""Looking through folders: never through a link, never longer than allowed."""

import os
import stat
import time
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Callable, Deque, Iterable, Iterator, List, Optional, Tuple, TypeVar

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


Item, Result = TypeVar("Item"), TypeVar("Result")


def ahead(pool: ThreadPoolExecutor, work: Callable[[Item], Result], items: Iterable[Item], most: int) -> Iterator[Result]:
    """Results in the order of the items, with a few computed in advance. The disk is what takes the time."""
    running: Deque[Future] = deque()
    source, open_end = iter(items), True
    try:
        while True:
            while open_end and len(running) < most:
                try:
                    running.append(pool.submit(work, next(source)))
                except StopIteration:
                    open_end = False
            if not running:
                return
            yield running.popleft().result()
    finally:
        for future in running:
            future.cancel()


def _listed(folder: str) -> Tuple[List[Entry], int]:
    """What stands in a folder, by name, and how much of it could not be looked at."""
    found, unreadable = [], 0
    try:
        with os.scandir(folder) as items:
            for item in items:
                try:
                    found.append(entry_of(item.path, item.name, item.stat(follow_symlinks=False)))
                except OSError:
                    unreadable += 1
    except OSError:
        return [], 1
    found.sort(key=lambda entry: entry.name.lower())
    return found, unreadable


class Walk:
    """Everything below a folder, nearest first. `stopped` tells why it ended early, if it did."""

    def __init__(self, folder: Any, seconds: Optional[float] = None, limit: Optional[int] = None,
                 enter: Callable[[Entry], bool] = lambda _entry: True, pool: Optional[ThreadPoolExecutor] = None) -> None:
        self.folder = str(folder)
        self.deadline = None if seconds is None else time.monotonic() + seconds
        self.limit = limit
        self.enter = enter
        self.pool = pool
        self.seen = 0
        self.unreadable = 0
        self.links: List[str] = []
        self.stopped: Optional[str] = None

    @property
    def late(self) -> bool:
        return self.deadline is not None and time.monotonic() >= self.deadline

    def __iter__(self) -> Iterator[Entry]:
        waiting = deque([self.folder])

        def folders() -> Iterator[str]:
            while waiting:
                yield waiting.popleft()

        def listings() -> Iterator[Tuple[List[Entry], int]]:
            while waiting:  # the last listing may bring new folders
                yield from map(_listed, folders()) if self.pool is None else ahead(self.pool, _listed, folders(), 32)

        for entries, unreadable in listings():
            self.unreadable += unreadable
            for entry in entries:
                if self.late:
                    self.stopped = "time"
                    return
                if self.limit is not None and self.seen >= self.limit:
                    self.stopped = "limit"
                    return
                self.seen += 1
                if entry.link:
                    self.links.append(entry.path)
                if entry.folder and self.enter(entry):
                    waiting.append(entry.path)
                yield entry
