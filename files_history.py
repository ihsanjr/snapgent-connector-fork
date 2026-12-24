#!/usr/bin/env python3
"""Every change of the "My files" target, written down before it happens and undone on request.

One folder per change in ~/.snapgent/file-history: record.json, and what the change took
away. Deleted things are renamed into it, never removed; on another drive they stay on that
drive, in a hidden folder at its top. An undo is a change like any other.
"""

import errno
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import sys
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Tuple

import text_files
from files_policy import DRIVE_HISTORY_FOLDER, KEPT_DAYS, Places, Refused, shown
from files_walk import Walk, is_link

COPY_SECONDS = 45.0
CHUNK = 1024 * 1024
BUSY_SECONDS = 300  # no change takes longer
_ID = re.compile(r"^\d{8}-\d{6}-\d{3}-[0-9a-f]{4}$")
Record = Dict[str, Any]


class NotUndone(Refused):
    """This change cannot go back, or not any more."""


def _now() -> float:
    return time.time()


def _alive(pid: Any) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes

        kernel, code = ctypes.windll.kernel32, ctypes.c_ulong()
        kernel.OpenProcess.restype = ctypes.c_void_p
        process = ctypes.c_void_p(kernel.OpenProcess(0x1000, False, pid))
        if not process:
            return False
        kernel.GetExitCodeProcess(process, ctypes.byref(code))
        kernel.CloseHandle(process)
        return code.value == 259  # still running
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass
    return True


# -- the disk ----------------------------------------------------------------

def _standing(path: str) -> str:
    """The nearest folder above a path that exists."""
    parent = os.path.dirname(path)
    while parent and not os.path.isdir(parent) and os.path.dirname(parent) != parent:
        parent = os.path.dirname(parent)
    return parent


def _drive_of(path: str) -> Any:
    return os.stat(_standing(path)).st_dev


def _drive_root(path: str) -> str:
    drive = os.path.splitdrive(path)[0]
    if drive:
        return drive + os.sep
    folder = _standing(path)
    while not os.path.ismount(folder):
        folder = os.path.dirname(folder)
    return folder


def _missing_parents(path: str) -> List[str]:
    missing, parent = [], os.path.dirname(path)
    while parent and not os.path.lexists(parent) and os.path.dirname(parent) != parent:
        missing.append(parent)
        parent = os.path.dirname(parent)
    return missing[::-1]


def _remove_empty(folders: Iterable[str]) -> None:
    for folder in reversed(list(folders)):
        try:
            os.rmdir(folder)
        except OSError:
            return


def _destroy(path: str) -> None:
    """Remove for good. Only for our own copies: see Journal._forget."""
    if not os.path.lexists(path):
        return
    if is_link(path) or not os.path.isdir(path):
        try:
            os.unlink(path)
        except PermissionError:
            if is_link(path):
                raise  # chmod would change what the link points at
            os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
            os.unlink(path)
        return
    with os.scandir(path) as entries:
        inside = [entry.path for entry in entries]
    for entry in inside:
        _destroy(entry)
    try:
        os.rmdir(path)
    except PermissionError:
        os.chmod(path, stat.S_IRWXU)
        os.rmdir(path)


def _late(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise TimeoutError("This is too much to copy in one command. Nothing was changed. Take smaller parts, "
                           "or ask the user to copy it in the file manager.")


def _copy_bytes(source: str, target: str, deadline: float) -> None:
    with open(source, "rb") as reader, open(target, "xb") as writer:
        while True:
            _late(deadline)
            chunk = reader.read(CHUNK)
            if not chunk:
                break
            writer.write(chunk)
        writer.flush()
        os.fsync(writer.fileno())


def _copy_file(source: str, target: str, deadline: float) -> None:
    _copy_bytes(source, target, deadline)
    with open(source, "rb") as one, open(target, "rb") as two:
        while True:
            _late(deadline)
            left, right = one.read(CHUNK), two.read(CHUNK)
            if left != right:
                raise OSError(errno.EIO, "The copy is not the same as the original. Nothing was changed", source)
            if not left:
                break
    shutil.copystat(source, target)


def _copy_tree(source: str, target: str, deadline: float) -> List[str]:
    """Copy a file or a folder. Links and special files stay out; their names come back."""
    if not os.path.isdir(source):
        _copy_file(source, target, deadline)
        return []
    left_out, folders = [], [(source, target)]
    os.mkdir(target)
    walk = Walk(source)
    for entry in walk:
        _late(deadline)
        place = os.path.join(target, os.path.relpath(entry.path, source))
        if entry.folder:
            os.mkdir(place)
            folders.append((entry.path, place))
        elif entry.link or not stat.S_ISREG(os.stat(entry.path).st_mode):
            left_out.append(shown(os.path.relpath(entry.path, source)))
        else:
            _copy_file(entry.path, place, deadline)
    if walk.unreadable:
        raise PermissionError(errno.EACCES, "Some folders inside cannot be read. Nothing was changed", source)
    for one, two in reversed(folders):
        shutil.copystat(one, two)
    return left_out


def _mark(path: str) -> str:
    """Changes when somebody works on a file or in a folder."""
    if not os.path.isdir(path) or is_link(path):
        info = os.lstat(path)
        return f"{info.st_size}-{info.st_mtime_ns}"
    digest = hashlib.sha256()
    for entry in Walk(path):
        digest.update(repr((os.path.relpath(entry.path, path), entry.folder or (entry.size, entry.mtime_ns))).encode("utf-8", "replace"))
    return digest.hexdigest()


def _read(path: str) -> Optional[bytes]:
    try:
        with open(path, "rb") as file:
            return file.read()
    except FileNotFoundError:
        return None


# -- the journal -------------------------------------------------------------

class Journal:
    def __init__(self, places: Places) -> None:
        self.store = places.store
        self._last = 0
        self._cleaned = 0.0

    # records

    def _folder(self, change: str) -> str:
        return os.path.join(self.store, change)

    def _save(self, record: Record) -> None:
        path = os.path.join(self._folder(record["id"]), "record.json")
        with open(path + ".tmp", "w", encoding="utf-8") as file:
            json.dump(record, file, ensure_ascii=False, indent=1)
            file.flush()
            os.fsync(file.fileno())
        os.replace(path + ".tmp", path)

    def _load(self, change: str) -> Optional[Record]:
        try:
            with open(os.path.join(self._folder(change), "record.json"), encoding="utf-8") as file:
                record = json.load(file)
        except (OSError, ValueError):
            return None
        return record if isinstance(record, dict) and record.get("id") == change else None

    def record(self, change: Any) -> Record:
        record = self._load(change) if isinstance(change, str) and _ID.match(change) else None
        if record is None:
            raise NotUndone(f"There is no change '{change}'. Take an id from list_changes.")
        return record

    def _all(self) -> Iterator[Record]:
        """Newest first, read one by one."""
        try:
            names = sorted((name for name in os.listdir(self.store) if _ID.match(name)), reverse=True)
        except OSError:
            return
        for name in names:
            record = self._load(name)
            if record:
                yield record

    def _new(self, kind: str, path: Any, **more: Any) -> Record:
        self._last = max(int(_now() * 1000), self._last + 1)
        at = datetime.fromtimestamp(self._last / 1000, timezone.utc)
        change = f"{at:%Y%m%d-%H%M%S}-{self._last % 1000:03d}-{secrets.token_hex(2)}"
        record = {"id": change, "at": self._last / 1000, "kind": kind, "path": str(path), "state": "started",
                  "pid": os.getpid(), **more}
        os.makedirs(self._folder(change))
        self._save(record)
        return record

    def _change(self, record: Record, act: Callable[[], None]) -> str:
        """The record stands on the disk before the change, so a crash cannot hide one."""
        try:
            self._do(record, act)
        except Exception:
            self._put_back(record)
            _remove_empty(record.get("made", ()))
            self._forget(record)
            raise
        self._finish(record)
        if time.monotonic() - self._cleaned > 3600:
            self.tidy()
        return record["id"]

    def _do(self, _record: Record, act: Callable[[], None]) -> None:
        act()

    def _finish(self, record: Record) -> None:
        self._complete(record)

    def _complete(self, record: Record) -> None:
        if record["kind"] == "copy":
            record["mark"] = _mark(record["to"])
        record["state"] = "done"
        record.pop("temp", None)
        self._save(record)

    def _put_back(self, record: Record) -> None:
        if record.get("temp"):
            _destroy(record["temp"])
        if record["kind"] == "replace":
            before = _read(os.path.join(self._folder(record["id"]), "before"))
            if before is not None and _read(record["path"]) != before:
                with open(record["path"], "wb") as file:
                    file.write(before)

    # changes. Every path is a real one, already judged by files_policy.

    def create(self, path: Any, data: bytes) -> str:
        path = str(path)
        if os.path.lexists(path):
            raise FileExistsError(errno.EEXIST, "File already exists", path)
        record = self._new("create", path, made=_missing_parents(path), after=text_files.version_of(data))

        def act() -> None:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            text_files.write_new(path, data)
            self._check_written(path, data)

        return self._change(record, act)

    def replace(self, path: Any, before: bytes, after: bytes, **more: Any) -> str:
        path = str(path)
        if _read(path) != before:
            raise ValueError(f"{shown(path)} changed since it was read. Nothing was written. Read it again.")
        record = self._new("replace", path, before=text_files.version_of(before), after=text_files.version_of(after), **more)

        def act() -> None:
            with open(os.path.join(self._folder(record["id"]), "before"), "xb") as file:
                file.write(before)
                file.flush()
                os.fsync(file.fileno())
            text_files.write_atomic(path, after)
            self._check_written(path, after)

        return self._change(record, act)

    @staticmethod
    def _check_written(path: str, data: bytes) -> None:
        if _read(path) != data:
            raise OSError(errno.EIO, "What stands on the disk is not what was written, so it was put back", path)

    def make_folder(self, path: Any) -> Optional[str]:
        """The id of the change, or None when the folder is already there."""
        path = str(path)
        if os.path.isdir(path):
            return None
        if os.path.lexists(path):
            raise FileExistsError(errno.EEXIST, "There is already something", path)
        record = self._new("folder", path, made=[*_missing_parents(path), path])
        return self._change(record, lambda: os.makedirs(path))

    def delete(self, path: Any, **more: Any) -> str:
        path = str(path)
        if not os.path.lexists(path):
            raise FileNotFoundError(errno.ENOENT, "Not found", path)
        record = self._new("delete", path, **more)

        def act() -> None:
            os.makedirs(os.path.dirname(record["item"]))
            os.rename(path, record["item"])
            _remove_empty(more.get("unmake", ()))

        try:
            record["item"] = os.path.join(self._keeping(path, record["id"]), "item", os.path.basename(path))
            self._save(record)
        except OSError:
            self._forget(record)
            raise
        return self._change(record, act)

    def _keeping(self, path: str, change: str) -> str:
        """Where a deleted thing waits: on its own drive, so nothing has to be copied."""
        if _drive_of(path) == _drive_of(os.path.join(self.store, "x")):
            return self._folder(change)
        top = os.path.join(_drive_root(path), DRIVE_HISTORY_FOLDER)
        try:
            os.makedirs(os.path.join(top, change))
        except OSError as error:
            raise PermissionError(errno.EACCES, "This drive has no place to keep deleted things, so nothing was deleted", path) from error
        if sys.platform == "win32":
            import ctypes

            ctypes.windll.kernel32.SetFileAttributesW(top, stat.FILE_ATTRIBUTE_HIDDEN)
        return os.path.join(top, change)

    def move(self, source: Any, target: Any, seconds: float = COPY_SECONDS, **more: Any) -> str:
        source, target = str(source), str(target)
        self._check_way(source, target, same_name_ok=True)
        record = self._new("move", source, to=target, made=_missing_parents(target), **more)

        def act() -> None:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if _drive_of(source) == _drive_of(target):
                os.rename(source, target)
            else:
                self._move_across(record, source, target, time.monotonic() + seconds)
            _remove_empty(more.get("unmake", ()))

        return self._change(record, act)

    def _move_across(self, record: Record, source: str, target: str, deadline: float) -> None:
        if is_link(source) or (os.path.isdir(source) and any(entry.link for entry in Walk(source))):
            raise ValueError(f"{shown(source)} holds links, which cannot go to another drive. Nothing was changed.")
        left_out = self._copy_into_place(record, source, target, deadline)
        try:
            if left_out:
                raise ValueError(f"{shown(source)} holds what cannot be copied ({left_out[0]}). Nothing was changed.")
            away = os.path.join(self._keeping(source, record["id"]), "moved")
            os.rename(source, away)  # all of it or nothing: fails while a program has a file open
        except Exception:
            _destroy(target)
            raise
        try:
            _destroy(away)
        except OSError:
            pass  # the copy is complete; what is left goes with the record

    def _copy_into_place(self, record: Record, source: str, target: str, deadline: float) -> List[str]:
        """Under a name of its own first, so the target name never holds half a copy."""
        folder = os.path.dirname(target)
        os.makedirs(folder, exist_ok=True)
        _late(deadline)
        size = os.stat(source).st_size if not os.path.isdir(source) else sum(e.size for e in Walk(source) if not e.folder)
        if size > shutil.disk_usage(folder).free:
            raise OSError(errno.ENOSPC, "No space left on device", target)
        record["temp"] = os.path.join(folder, f"{text_files.TEMP_PREFIX}{secrets.token_hex(6)}{text_files.TEMP_SUFFIX}")
        self._save(record)
        left_out = _copy_tree(source, record["temp"], deadline)
        if os.path.lexists(target):
            raise FileExistsError(errno.EEXIST, "There is already something", target)
        os.rename(record["temp"], target)
        return left_out

    def copy(self, source: Any, target: Any, seconds: float = COPY_SECONDS) -> str:
        source, target = str(source), str(target)
        self._check_way(source, target)
        record = self._new("copy", source, to=target, made=_missing_parents(target))

        def act() -> None:
            record["left_out"] = self._copy_into_place(record, source, target, time.monotonic() + seconds)

        return self._change(record, act)

    @staticmethod
    def _check_way(source: str, target: str, same_name_ok: bool = False) -> None:
        if not os.path.lexists(source):
            raise FileNotFoundError(errno.ENOENT, "Not found", source)
        one, two = (os.path.normcase(os.path.normpath(path)) for path in (source, target))
        if two.startswith(one + os.sep):
            raise ValueError(f"{shown(source)} cannot go into itself.")
        # "Notes" to "notes" is a new name for the same thing where case does not count.
        only_case = same_name_ok and one == two and source != target
        if os.path.lexists(target) and not only_case:
            raise FileExistsError(errno.EEXIST, "There is already something", target)

    # back

    def undo(self, change: Any) -> str:
        record = self.record(change)
        kind, path = record["kind"], record["path"]
        if record.get("undone_by"):
            raise NotUndone(f"This was already undone (by {record['undone_by']}).")
        if record["state"] != "done":
            raise NotUndone("This change was never finished, so there is nothing to undo.")
        name = shown(record.get("to", path))
        later = NotUndone(f"{name} was changed after that, so it stays as it is. Undo the later change first, or look at the file.")
        more = {"undo_of": record["id"]}
        if kind == "create":
            data = _read(path) if os.path.isfile(path) else None
            if data is None or text_files.version_of(data) != record["after"]:
                raise later
            back = self.delete(path, unmake=record.get("made", []), **more)
        elif kind == "replace":
            now, before = _read(path), _read(os.path.join(self._folder(record["id"]), "before"))
            if now is None or before is None or text_files.version_of(now) != record["after"]:
                raise later
            back = self.replace(path, now, before, **more)
        elif kind == "folder":
            back = self._unmake(record)
        elif kind == "copy":
            if not os.path.lexists(record["to"]) or _mark(record["to"]) != record.get("mark"):
                raise later
            back = self.delete(record["to"], unmake=record.get("made", []), **more)
        elif kind == "restore":
            if not os.path.lexists(path):
                raise later
            back = self.delete(path, unmake=record.get("made", []), **more)
        elif kind == "move":
            if not os.path.lexists(record["to"]):
                raise later
            if os.path.lexists(path) and not os.path.samefile(path, record["to"]):
                raise NotUndone(f"There is something new at {shown(path)}, so {name} stays where it is.")
            back = self.move(record["to"], path, unmake=record.get("made", []), **more)
        elif kind == "delete":
            back = self._restore(record)
        elif kind == "unmake":
            made = self.make_folder(path)
            if made is None:
                raise NotUndone(f"{name} is already there.")
            back = made
        else:
            raise NotUndone("This change cannot be undone.")
        record["undone_by"] = back
        self._save(record)
        return back

    def _restore(self, deleted: Record) -> str:
        path, item = deleted["path"], deleted.get("item", "")
        if not os.path.lexists(item):
            raise NotUndone(f"The kept copy of {shown(path)} is gone.")
        if os.path.lexists(path):
            raise NotUndone(f"There is something new at {shown(path)}, so the deleted one stays in the history.")
        record = self._new("restore", path, item=item, made=_missing_parents(path), undo_of=deleted["id"])

        def act() -> None:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            os.rename(item, path)

        return self._change(record, act)

    def _unmake(self, made: Record) -> str:
        path = made["path"]
        if not os.path.isdir(path) or os.listdir(path):
            raise NotUndone(f"{shown(path)} is not empty any more, so it stays.")
        record = self._new("unmake", path, undo_of=made["id"])

        def act() -> None:
            os.rmdir(path)
            _remove_empty(made.get("made", [])[:-1])

        return self._change(record, act)

    def acts_of_undo(self, change: Any) -> List[Tuple[str, str]]:
        """What an undo does, in the words of files_policy: taking back a new file is deleting it."""
        record = self.record(change)
        kind, path = record["kind"], record["path"]
        if kind in ("create", "restore"):
            return [("delete", path)]
        if kind == "copy":
            return [("delete", record["to"])]
        if kind == "move":
            return [("take", record["to"]), ("write", path)]
        return [("write", path)]

    # telling and forgetting

    @staticmethod
    def _said(record: Record) -> str:
        path, to = shown(record["path"]), shown(record.get("to", ""))
        return {
            "create": f"Created {path}", "replace": f"Changed {path}", "folder": f"Made the folder {path}",
            "copy": f"Copied {path} to {to}", "delete": f"Deleted {path}", "restore": f"Brought back {path}",
            "unmake": f"Removed the empty folder {path}",
            "move": f"{'Renamed' if os.path.dirname(path) == os.path.dirname(to) else 'Moved'} {path} to {to}",
        }.get(record["kind"], record["kind"])

    def said(self, change: Any) -> str:
        return self._said(self.record(change))

    def listed(self, limit: Optional[int] = None) -> List[Dict[str, Any]]:
        found = []
        for record in self._all():
            if limit is not None and len(found) >= limit:
                break
            if record.get("state") != "done":
                continue
            path, to = shown(record["path"]), shown(record.get("to", ""))
            found.append({
                "id": record["id"], "at": record["at"], "when": f"{datetime.fromtimestamp(record['at']):%Y-%m-%d %H:%M}",
                "kind": record["kind"], "path": path, **({"to": to} if to else {}),
                "what": ("Undo: " if record.get("undo_of") else "") + self._said(record), "undo": not record.get("undone_by"),
                "back": bool(record.get("undo_of")),
            })
        return found

    def size(self) -> int:
        folders = [self.store, *(top for top in map(self._outside, self._all()) if top)]
        return sum(entry.size for folder in folders for entry in Walk(folder)
                   if not entry.folder and not entry.link and entry.name != "record.json")

    def _outside(self, record: Record) -> str:
        """The folder of this change on another drive, if it has one. Nothing else is ever removed."""
        change = record["id"]
        for path in (record.get("item", ""), record["path"]):
            if not path or record["kind"] == "restore":
                continue
            top = os.path.join(_drive_root(path), DRIVE_HISTORY_FOLDER, change)
            if os.path.isdir(top) and not is_link(top):
                return top
        return ""

    def _forget(self, record: Record) -> None:
        for folder in (self._outside(record), self._folder(record["id"])):
            if folder and _ID.match(os.path.basename(folder)):
                try:
                    _destroy(folder)
                    if os.path.basename(os.path.dirname(folder)) == DRIVE_HISTORY_FOLDER:
                        os.rmdir(os.path.dirname(folder))
                except OSError:
                    continue

    def tidy(self) -> None:
        """At the start and once an hour: sort out what a crash left, let go of what is too old."""
        self._cleaned = time.monotonic()
        self._reconcile()
        self.forget_old()

    def forget_old(self) -> None:
        oldest = _now() - KEPT_DAYS * 86400
        for record in self._all():
            if record.get("at", 0) < oldest:
                self._forget(record)

    def empty(self) -> None:
        for record in self._all():
            self._forget(record)

    # after a crash

    def _reconcile(self) -> None:
        """Changes that were begun and not finished: did they happen?"""
        for record in self._all():
            pid = record.get("pid")
            busy = pid != os.getpid() and record.get("at", 0) > _now() - BUSY_SECONDS and _alive(pid)
            if record.get("state") == "started" and not busy:
                if record.get("temp"):
                    _destroy(record["temp"])
                if self._happened(record):
                    self._complete(record)
                else:
                    _remove_empty(record.get("made", ()))
                    self._forget(record)

    def _happened(self, record: Record) -> bool:
        kind, path, there = record["kind"], record["path"], os.path.lexists
        if kind == "create":
            data = _read(path) if os.path.isfile(path) else None
            return data is not None and text_files.version_of(data) == record["after"]
        if kind == "replace":
            now = _read(path)
            if now is None or not there(os.path.join(self._folder(record["id"]), "before")):
                return False
            # Neither old nor new: cut off in the middle. The undo brings the old content back.
            version = text_files.version_of(now)
            if version != record["before"]:
                record["after"] = version
            return version != record["before"]
        if kind == "folder":
            return os.path.isdir(path)
        if kind == "copy":
            return there(record["to"])
        if kind == "move":
            if there(record["to"]) and there(path):
                record["kind"] = "copy"  # to another drive, stopped before the original went
            return there(record["to"])
        if kind == "delete":
            return there(record.get("item", ""))
        if kind == "restore":
            return there(path) and not there(record.get("item", ""))
        return not there(path)
