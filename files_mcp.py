#!/usr/bin/env python3
"""MCP server "My files": the user's files, with no editor and no workspace open.

files_policy says what may be touched, files_history keeps what a change took away, and
text_files keeps bytes. This file is the tools and their words. It judges every call itself:
the bridge asks first with "snapgent/judge", gets the user's OK where one is needed, and
passes the approved places in `_meta`, where the arguments of a call can never reach.
"""

import difflib
import fnmatch
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

import files_policy as policy
import text_files
from files_history import COPY_SECONDS, Journal
from files_policy import KEPT_DAYS, Places, Refused, Target, Verdict, locate, shown
from files_walk import Entry, Walk, ahead, entry_of
from text_files import NotText, TextFile

# Below the smallest limit of the web AIs: ChatGPT takes 600 lines or 120,000 characters.
PAGE_LINES = 500
PAGE_CHARS = 100_000
PAGE_ITEMS = 300
MAX_FOUND = 200
MAX_PATHS = 20
MAX_SEARCHED_BYTES = 5 * 1024 * 1024
SEARCH_SECONDS = 30.0
PLACES_SECONDS = 10.0
COMMAND_SECONDS = 30
MAX_COMMAND_SECONDS = 120
COMMAND_OUTPUT_CHARS = 40_000
IGNORED = {"node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache",
           ".gradle", ".next", ".nuxt", ".cache", "site-packages"}
_HIDDEN_FROM_AI = re.compile(r"\[REDACTED_[A-Z_]+\]")


class NeedsApproval(Refused):
    """The user has to agree first."""


# -- the tools in words ------------------------------------------------------

_PATH = {"type": "string", "description": "Full path with forward slashes, like C:/Users/name/Documents/a.txt or ~/Documents/a.txt"}
_TEXT = {"type": "string"}
_LINE = {"type": "integer", "minimum": 1}
_FLAG = {"type": "boolean"}
_EDITS = {"type": "array", "minItems": 1, "items": {
    "type": "object", "properties": {"old_text": _TEXT, "new_text": _TEXT, "replace_all": _FLAG}, "required": ["old_text", "new_text"]}}


def _tool(name: str, description: str, required: Dict[str, Any], optional: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {"name": name, "description": description, "inputSchema": {
        "type": "object", "properties": {**required, **(optional or {})}, "required": list(required)}}


TOOLS: List[Dict[str, Any]] = [
    _tool("list_places", "Show the user's own folders (Desktop, Documents, Downloads ...) and the drives. Start here to learn the paths.", {}),
    _tool("list_dir", f"List one folder: names, sizes, dates. At most {PAGE_ITEMS} items at once; go on with start.",
          {"path": _PATH}, {"start": _LINE}),
    _tool("list_tree", "Show a folder with its subfolders as a tree, nearest first.",
          {"path": _PATH}, {"depth": {"type": "integer", "minimum": 1, "maximum": 8, "description": "Levels, 2 when left out"}}),
    _tool("find_files", "Find files and folders by name below a folder. A pattern without * or ? matches a part of the name.",
          {"path": _PATH, "pattern": {"type": "string", "description": "Like report, *.pdf or invoices/*.xlsx"}}),
    _tool("search_files", "Find text inside files below a folder, or in one file. Plain text on one line, not a regular expression.",
          {"path": _PATH, "query": _TEXT},
          {"pattern": {"type": "string", "description": "Only files with such names, like *.md"}, "case_sensitive": _FLAG}),
    _tool("read_file", f"Read a text file, at most {PAGE_LINES} lines at once. The version that write_file needs comes only when "
                       "the whole file was shown.", {"path": _PATH}, {"start_line": _LINE, "end_line": _LINE}),
    _tool("read_files", f"Read up to {MAX_PATHS} short text files in one answer.",
          {"paths": {"type": "array", "minItems": 1, "maxItems": MAX_PATHS, "items": _PATH}}),
    _tool("get_file_info", "Show the size and dates of a file, or how much a folder holds.", {"path": _PATH}),
    _tool("create_file", "Create a new text file, with its folders. Never overwrites.", {"path": _PATH, "content": _TEXT}),
    _tool("edit_file", "Change one place in a text file. old_text must be in the file exactly once, or set replace_all. Everything "
                       "else stays byte for byte. Prefer this to write_file.",
          {"path": _PATH, "old_text": _TEXT, "new_text": _TEXT}, {"replace_all": _FLAG}),
    _tool("apply_patch", "Change several places in one text file. If one edit does not fit, nothing is changed.",
          {"path": _PATH, "edits": _EDITS}),
    _tool("write_file", "Replace everything in a text file. The user is asked first. Needs the version from read_file. "
                        "Creates the file when there is none.",
          {"path": _PATH, "content": _TEXT}, {"version": {"type": "string", "description": "The version read_file showed"}}),
    _tool("create_directory", "Create a folder, with the folders above it.", {"path": _PATH}),
    _tool("move_file", "Move or rename a file or a folder. Never overwrites. destination is the full new path with the name.",
          {"source": _PATH, "destination": _PATH}),
    _tool("copy_file", "Copy a file or a folder. Never overwrites. destination is the full new path with the name.",
          {"source": _PATH, "destination": _PATH}),
    _tool("delete_file", f"Delete a file or a folder. The user is asked first. It can be brought back for {KEPT_DAYS} days.", {"path": _PATH}),
    _tool("run_command", "Run a shell command on the user's computer and return its exit code and output. The user is "
                        "always asked first. Windows runs it with cmd.exe; other systems with /bin/sh. Output is cut "
                        f"after {COMMAND_OUTPUT_CHARS:,} characters.",
          {"command": {"type": "string", "description": "The command line to run"}},
          {"cwd": {**_PATH, "description": "Folder to run in, like C:/Users/name/project. The home folder when left out."},
           "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_COMMAND_SECONDS,
                               "description": "Seconds before the command is stopped, 30 when left out"}}),
    _tool("list_changes", "List what was changed through these tools, newest first, with the ids for undo_change.", {}),
    _tool("undo_change", "Take one change back. Refused when the file was changed after that.",
          {"id": {"type": "string", "description": "An id from list_changes"}}),
]
_SCHEMAS = {tool["name"]: tool["inputSchema"] for tool in TOOLS}
# For the popup of the extension. The bridge marks its calls; an AI never learns of them.
_USER_ONLY = {"file_changes", "empty_history"}


def _value(name: str, value: Any, schema: Mapping[str, Any]) -> Any:
    kind = schema["type"]
    if kind == "string" and isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise Refused(f"'{name}' holds half of a character. Nothing was changed. Send the text again.") from None
        return value
    if kind == "integer":
        if isinstance(value, str) and re.fullmatch(r"\s*\d{1,9}\s*", value):
            value = int(value)
        if isinstance(value, float) and value.is_integer():
            value = int(value)
        if isinstance(value, int) and not isinstance(value, bool) and schema.get("minimum", value) <= value <= schema.get("maximum", value):
            return value
        limits = f" from {schema['minimum']}" + (f" to {schema['maximum']}" if "maximum" in schema else "")
        raise Refused(f"'{name}' must be a whole number{limits}.")
    if kind == "boolean":
        if isinstance(value, str) and value.strip().lower() in ("true", "false"):
            return value.strip().lower() == "true"
        if isinstance(value, bool):
            return value
    if kind == "array" and isinstance(value, list) and schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", len(value)):
        return [_value(name, item, schema["items"]) for item in value]
    if kind == "object" and isinstance(value, dict):
        return _checked(value, schema, f" in '{name}'")
    words = {"string": "text", "boolean": "true or false", "object": "an object"}
    size = f" of 1 to {schema['maxItems']}" if "maxItems" in schema else ""
    raise Refused(f"'{name}' must be {words.get(kind, f'a list{size}')}.")


def _checked(arguments: Any, schema: Mapping[str, Any], where: str = "") -> Dict[str, Any]:
    if not isinstance(arguments, dict):
        raise Refused("The arguments must be an object.")
    known = schema["properties"]
    given = {name: value for name, value in arguments.items() if value is not None or name not in known or name in schema["required"]}
    unknown = [name for name in given if name not in known]
    if unknown:
        raise Refused(f"Unknown argument '{unknown[0]}'{where}. Known: {', '.join(known) or 'none'}.")
    values = {name: _value(name, value, known[name]) for name, value in given.items()}
    missing = [name for name in schema["required"] if name not in given]
    if missing:
        raise Refused(f"'{missing[0]}' is missing{where}.")
    return values


def told(error: BaseException) -> str:
    if isinstance(error, OSError) and not isinstance(error, TimeoutError):
        return text_files.explain(error)
    return str(error) or type(error).__name__


def _when(seconds: float) -> str:
    try:
        return f"{datetime.fromtimestamp(seconds):%Y-%m-%d %H:%M}"
    except (OSError, OverflowError, ValueError):
        return "unknown date"


def _count(number: int, one: str, many: str = "") -> str:
    return f"{number:,} {one if number == 1 else many or one + 's'}"


# -- the server --------------------------------------------------------------

class FilesServer:
    def __init__(self, places: Optional[Places] = None) -> None:
        self._given = places is not None
        self._places = places or Places.detect()
        self._looked = time.monotonic()
        self._until: Optional[float] = None
        self._pool = ThreadPoolExecutor(8)
        self.journal = Journal(self._places)
        self.journal.tidy()

    @property
    def places(self) -> Places:
        if not self._given and time.monotonic() - self._looked > PLACES_SECONDS:
            self._places, self._looked = Places.detect(), time.monotonic()
        return self._places

    # deciding

    def judge(self, name: str, arguments: Any) -> Verdict:
        """Would this call run? Raises what is wrong with it, so nobody is asked about a call that cannot work."""
        if name not in _SCHEMAS:
            raise Refused(f"Unknown tool: {name}")
        args = _checked(arguments, _SCHEMAS[name])
        verdict = policy.judge(name, args, self.places, undo=self.journal.acts_of_undo)
        if verdict.level == "never":
            raise Refused(verdict.reason)
        self._check_names(name, args)
        # Only what may be read freely: an error about a secret file would tell what stands in it.
        if verdict.level == "ask" and verdict.category == "destructive_tool" and name == "write_file":
            self._new_content(name, args)
        if verdict.level == "ok" and name in ("edit_file", "apply_patch"):
            target, file, data, _ = self._new_content(name, args)
            if file is not None and text_files.leave_little(file, _edits(name, args)):
                return policy.replacing(target, len(data))
        return verdict

    def call(self, name: str, arguments: Any, meta: Optional[Mapping[str, Any]] = None) -> str:
        meta = meta or {}
        user = meta.get("snapgent/user") is True
        until = meta.get("snapgent/until")
        self._until = float(until) if isinstance(until, (int, float)) else None
        if self._until is not None and time.time() >= self._until:
            raise TimeoutError("This call came too late: another one took all the time. Nothing was changed. Try again.")
        if user and name in _USER_ONLY:
            return getattr(self, f"_{name}")()
        verdict = self.judge(name, arguments)
        if verdict.level == "ask" and not user:
            approved = meta.get("snapgent/approved")
            approved = set(approved) if isinstance(approved, list) else set()
            if not verdict.paths or not approved.issuperset(verdict.paths):
                raise NeedsApproval(f"This needs the user's approval, which this call does not have. {verdict.reason}")
        return getattr(self, f"_{name}")(**_checked(arguments, _SCHEMAS[name]))

    def _seconds(self, most: float, spare: float) -> float:
        return most if self._until is None else max(0.0, min(most, self._until - time.time() - spare))

    def _at(self, path: str, follow: bool = True) -> Target:
        return locate(path, self.places, follow=follow)

    def _check_names(self, name: str, args: Mapping[str, Any]) -> None:
        if name in ("move_file", "copy_file", "delete_file"):
            self._there(self._at(args.get("source", args.get("path")), follow=name == "copy_file"))
        elif name in ("read_file", "edit_file", "apply_patch", "list_dir", "list_tree", "find_files", "search_files", "get_file_info"):
            self._there(self._at(args["path"]))
        if name == "create_file" and os.path.lexists(self._at(args["path"]).real):
            raise Refused(f"{self._at(args['path']).shown} already exists. Change it with edit_file, or replace it with write_file.")
        if name == "run_command":
            if not str(args.get("command") or "").strip():
                raise Refused("'command' is empty.")
            folder = self._at(args.get("cwd") or self.places.home)
            if not os.path.isdir(folder.real):
                self._there(folder)
                raise Refused(f"{folder.shown} is not a folder.")
        if name in ("move_file", "copy_file"):
            source, target = self._at(args["source"], follow=name == "copy_file"), self._at(args["destination"])
            if os.path.isdir(target.real) and not os.path.samefile(source.real, target.real):
                raise Refused(f"{target.shown} is a folder. Give the full new path with the name, like "
                              f"{target.shown.rstrip('/')}/{os.path.basename(source.path)}")
            if os.path.lexists(target.real) and not os.path.samefile(source.real, target.real):
                raise Refused(f"There is already something at {target.shown}. Nothing was changed.")

    def _there(self, target: Target) -> None:
        if os.path.lexists(target.real):
            return
        folder, name = os.path.split(target.path)
        while not os.path.isdir(folder) and os.path.dirname(folder) != folder:
            folder, name = os.path.split(folder)
        try:
            names = {item.lower(): item for item in os.listdir(folder)}
        except OSError:
            names = {}
        close = [names[item] for item in difflib.get_close_matches(name.lower(), names, n=3, cutoff=0.6)]
        hint = f" In {shown(folder)} there is: {', '.join(close)}." if close else f" The nearest folder that exists is {shown(folder)}."
        raise FileNotFoundErrorInWords(f"Not found: {target.shown}.{hint}")

    # looking

    def _list_places(self) -> str:
        lines = [f"Home: {shown(self.places.home)}"]
        lines += [f"{name}: {shown(path)}" for name, path in self.places.known.items()]
        return "\n".join(lines + _drives())

    def _folder(self, path: str) -> Target:
        target = self._at(path)
        if not os.path.isdir(target.real):
            raise Refused(f"{target.shown} is a file, not a folder.")
        return target

    def _list_dir(self, path: str, start: int = 1) -> str:
        target = self._folder(path)
        entries = []
        with os.scandir(target.real) as found:
            for item in found:
                if item.name.lower() == policy.DRIVE_HISTORY_FOLDER:
                    continue
                try:
                    entries.append(entry_of(item.path, item.name, item.stat(follow_symlinks=False)))
                except OSError:
                    entries.append(Entry(item.path, item.name, False, False, 0, 0, False))
        if not entries:
            return f"{target.shown}: empty."
        entries.sort(key=lambda entry: (not entry.folder, entry.name.lower(), entry.name))
        page = entries[start - 1:start - 1 + PAGE_ITEMS]
        if not page:
            raise Refused(f"{target.shown} has only {_count(len(entries), 'item')}.")
        last = start - 1 + len(page)
        head = f"{target.shown}: {_count(len(entries), 'item')}." if len(page) == len(entries) else (
            f"{target.shown}: items {start}-{last} of {len(entries)}." + (f" Go on with start {last + 1}." if last < len(entries) else ""))
        return "\n".join([head, *map(_line, page)])

    def _list_tree(self, path: str, depth: int = 2) -> str:
        target = self._folder(path)
        left_out: Counter = Counter()
        may_enter = self._may_enter(target, left_out)

        def enter(entry: Entry) -> bool:
            return os.path.relpath(entry.path, target.real).count(os.sep) + 1 < depth and may_enter(entry)

        walk = Walk(target.real, seconds=self._seconds(SEARCH_SECONDS, 2), limit=PAGE_ITEMS, enter=enter)
        below: Dict[str, List[Entry]] = {}
        for entry in walk:
            if entry.name.lower() != policy.DRIVE_HISTORY_FOLDER:
                below.setdefault(os.path.dirname(entry.path), []).append(entry)
        lines, waiting = [], [(entry, 1) for entry in reversed(below.get(target.real, []))]
        while waiting:
            entry, at = waiting.pop()
            lines.append("  " * (at - 1) + _line(entry, dates=False))
            waiting += [(inner, at + 1) for inner in reversed(below.get(entry.path, []))]
        if walk.stopped:
            lines.append(f"More is there and not shown (this shows {PAGE_ITEMS} entries at most). List a smaller folder.")
        return "\n".join([f"{target.shown}: {_count(depth, 'level')}" if lines else f"{target.shown}: empty.", *lines, *_left_out(left_out)])

    def _may_enter(self, base: Target, left_out: Counter) -> Callable[[Entry], bool]:
        """Folders a search does not go into on its own. Named as the start, they are searched."""
        places, start = self.places, policy._key(base.real)

        def roots(group: Tuple[str, ...]) -> set:
            return set() if any(policy._inside(start, root) for root in group) else set(group)

        closed, system, programs = {*places.protected, *places.state}, roots(places.system), roots(places.app_data)

        def enter(entry: Entry) -> bool:
            key, name = policy._key(entry.path), entry.name.lower()
            if name == policy.DRIVE_HISTORY_FOLDER or name.startswith("$"):
                return False
            why = ("protected places" if key in closed else "Windows and program folders" if key in system
                   else "data folders of programs like AppData and .config"
                   if key in programs or (name == "appdata" and programs) or (name[0] == "." and os.path.dirname(key) in places.homes)
                   else "folders like node_modules and .git" if name in IGNORED else "")
            if why:
                left_out[why] += 1
            return not why

        return enter

    def _find_files(self, path: str, pattern: str) -> str:
        target = self._folder(path)
        matches = _matcher(pattern, target.real)
        left_out: Counter = Counter()
        walk = Walk(target.real, self._seconds(SEARCH_SECONDS, 5), enter=self._may_enter(target, left_out), pool=self._pool)
        lines: List[str] = []
        more = False
        for entry in walk:
            if matches(entry) and not policy._closed("list", entry.path, self.places):
                if len(lines) == MAX_FOUND:
                    more = True
                    break
                lines.append(_line(entry, name=_below(entry.path, target)))
        head = f"{_count(len(lines), 'match', 'matches')} for {pattern} below {target.shown}, nearest first." \
            if lines else f"Nothing named like {pattern} below {target.shown}."
        return "\n".join([head, *lines, *_ended(walk, more), *_left_out(left_out), *self._links_out(walk, target)])

    def _links_out(self, walk: Walk, base: Target) -> List[str]:
        """Links to folders outside of what was searched. For the user a moved Videos folder is still in its old place."""
        start, found, seen = policy._key(base.real), [], set()
        for path in walk.links[:2000]:
            real = os.path.realpath(path)
            key = policy._key(real)
            if real.startswith("\\\\") or key in seen or policy._inside(key, start) or not os.path.isdir(real) \
                    or policy._of_programs(path, self.places) or any(policy._closed("list", place, self.places) for place in (path, real)):
                continue
            seen.add(key)
            found.append(f"{_below(path, base)} (leads to {shown(real)})")
        more = f" and {len(found) - 20} more" if len(found) > 20 else ""
        return [f"Not searched, because these are links to other places: {', '.join(found[:20])}{more}. Search them on their own."] if found else []

    def _search_files(self, path: str, query: str, pattern: str = "*", case_sensitive: bool = False) -> str:
        if not query.strip() or "\n" in query:
            raise Refused("'query' must be text on one line.")
        target = self._at(path)
        left_out: Counter = Counter()
        if os.path.isdir(target.real):
            matches = _matcher(pattern, target.real)
            walk = Walk(target.real, self._seconds(SEARCH_SECONDS, 5), enter=self._may_enter(target, left_out), pool=self._pool)
            files = (entry for entry in walk if not entry.folder and not entry.link and matches(entry) and self._searched(entry, left_out))
        else:
            self._load(target)  # says it when this is no text file
            walk = Walk(target.real)
            files = iter([entry_of(target.real, os.path.basename(target.real), os.stat(target.real))])

        lines: List[str] = []
        more = False
        for path, found in ahead(self._pool, lambda entry: (entry.path, _lines_with(query, case_sensitive, entry.path)), files, 32):
            lines += [f"{_below(path, target)}:{number}: {line}" for number, line in found]
            more = len(lines) > MAX_FOUND
            if more or walk.late:
                walk.stopped = None if more else "time"
                break
        lines = lines[:MAX_FOUND]
        head = f"{_count(len(lines), 'line')} with {query}." if lines else f"Nothing in {target.shown} has {query}."
        return "\n".join([head, *lines, *_ended(walk, more), *_left_out(left_out), *self._links_out(walk, target)])

    def _searched(self, entry: Entry, left_out: Counter) -> bool:
        why = ""
        if policy._match(policy.SECRET_NAMES, entry.path):
            why = "secret"
        elif entry.cloud_only:
            why = "cloud"
        elif entry.size > MAX_SEARCHED_BYTES:
            why = "large"
        if why:
            left_out[why] += 1
        return not why and not policy._closed("read", entry.path, self.places)

    def _get_file_info(self, path: str) -> str:
        target = self._at(path)
        info = os.stat(target.real)
        entry = entry_of(target.real, os.path.basename(target.real), info)
        lines = [f"{target.shown}: {policy._amount(target.real) if entry.folder else policy._size(info.st_size)}"]
        if target.path != target.real:
            lines.append(f"It really is at {shown(target.real)}")
        lines.append(f"Changed: {_when(info.st_mtime)}")
        lines.append(f"Created: {_when(getattr(info, 'st_birthtime', info.st_ctime))}")
        if not os.access(target.real, os.W_OK):
            lines.append("Marked read-only.")
        if entry.cloud_only:
            lines.append("Only in the cloud: reading it downloads it.")
        return "\n".join(lines)

    # reading

    def _load(self, target: Target) -> TextFile:
        if os.path.isdir(target.real):
            raise Refused(f"{target.shown} is a folder. Use list_dir.")
        try:
            return text_files.load(target.real)
        except NotText:
            raise NotText(f"{target.shown} is not a text file. These tools can move, copy and delete it, not read or edit it.") from None
        except ValueError as error:
            raise Refused(f"{target.shown}: {error}") from None

    def _read_file(self, path: str, start_line: int = 1, end_line: Optional[int] = None) -> str:
        return self._page(self._at(path), start_line, end_line, PAGE_LINES, PAGE_CHARS)[0]

    def _page(self, target: Target, start: int, end: Optional[int], most_lines: int, most_chars: int) -> Tuple[str, int, int]:
        file = self._load(target)
        text = file.shown
        lines = text.split("\n")
        ended = lines[-1] == ""
        if ended:
            lines.pop()
        total, about = len(lines), _about(file)
        if not total:
            return f"{target.shown}: an empty file. {about}. Version {file.version}.\n---\n", 0, 0
        if start > total:
            raise Refused(f"{target.shown} has only {_count(total, 'line')}, so there is no line {start}.")
        if end is not None and end < start:
            raise Refused("end_line must not be smaller than start_line.")
        page: List[str] = []
        size, cut = 0, ""
        for line in lines[start - 1:min(total, end or total, start - 1 + most_lines)]:
            if size + len(line) + 1 > most_chars:
                if not page:
                    cut = f" Line {start} is too long ({len(line):,} characters), only its beginning is shown."
                    page.append(line[:most_chars])
                break
            page.append(line)
            size += len(line) + 1
        last = start - 1 + len(page)
        whole = start == 1 and last == total and not cut
        head = f"{target.shown}: lines {start}-{last} of {total}{', the whole file' if whole else ''}. {about}."
        if whole and "\r" in text:
            head += " It has line endings that do not survive a rewrite, so change it with edit_file only."
        elif whole:
            head += f" Version {file.version}."
        else:
            head += f"{cut} Not the whole file, so change it with edit_file."
            if last < total:
                head += f" Go on with start_line {last + 1}."
        if last == total and not ended and not cut:
            head += " There is no newline at the end."
        return head + "\n---\n" + "\n".join(page) + ("\n" if (last < total or ended) and not cut else ""), len(page), size

    def _read_files(self, paths: List[str]) -> str:
        blocks, lines, chars = [], PAGE_LINES, PAGE_CHARS
        for path in paths:
            target = self._at(path)
            if blocks and (lines < 50 or chars < 5000):
                blocks.append(f"{target.shown}: not read, this answer is full. Use read_file for it.")
                continue
            try:
                self._there(target)
                text, used, size = self._page(target, 1, None, lines, chars)
                lines, chars = lines - used - 3, chars - size
                blocks.append(text)
            except (OSError, ValueError) as error:
                blocks.append(told(error))
        return "\n\n======\n".join(blocks)

    # changing

    def _new_content(self, name: str, args: Mapping[str, Any]) -> Tuple[Target, Optional[TextFile], bytes, int]:
        """What a text command would write, checked before anybody is asked and before anything is touched."""
        target = self._at(args["path"])
        if name == "create_file" or (name == "write_file" and not os.path.lexists(target.real)):
            data = text_files.new_bytes(target.real, args["content"])
            _no_blacked_out(args["content"], "")
            return target, None, _small_enough(data), 1
        file = self._load(target)
        if name == "write_file":
            if args.get("version") != file.version:
                if args.get("version"):
                    raise Refused(f"{target.shown} changed since it was read. Nothing was written. Read it again with read_file.")
                if file.shown.count("\n") > PAGE_LINES or len(file.shown) > PAGE_CHARS:
                    raise Refused(f"{target.shown} is too long to be read whole, so it cannot be replaced blindly. Change it with edit_file.")
                raise Refused(f"{target.shown} already exists. Read it whole with read_file and give the version it shows, or use edit_file.")
            data, count = text_files.rewritten(file, args["content"]), 1
        else:
            edits = _edits(name, args)
            for old, *_ in edits:
                _no_blacked_out(old, file.text)
            data, count = text_files.edit_counted(file, edits)
        _no_blacked_out(text_files.decode(data).text if data else "", file.text)
        return target, file, _small_enough(data), count

    def _write(self, name: str, **args: Any) -> str:
        target, file, data, count = self._new_content(name, args)
        if file is None:
            change = self.journal.create(target.real, data)
            return f"Created {target.shown} ({policy._size(len(data))}). Version {text_files.version_of(data)}. {_undo(change)}"
        if data == file.data:
            return f"{target.shown} already has exactly this content. Nothing was changed."
        change = self.journal.replace(target.real, file.data, data)
        if name == "write_file":
            return f"Replaced {target.shown} ({policy._size(len(data))}). Version {text_files.version_of(data)}. {_undo(change)}"
        return f"Changed {target.shown} in {_count(count, 'place')}. {_undo(change)}"

    def _create_file(self, **args: Any) -> str:
        return self._write("create_file", **args)

    def _write_file(self, **args: Any) -> str:
        return self._write("write_file", **args)

    def _edit_file(self, **args: Any) -> str:
        return self._write("edit_file", **args)

    def _apply_patch(self, **args: Any) -> str:
        return self._write("apply_patch", **args)

    def _create_directory(self, path: str) -> str:
        target = self._at(path)
        change = self.journal.make_folder(target.real)
        return f"Created the folder {target.shown}. {_undo(change)}" if change else f"The folder {target.shown} is already there."

    def _move_file(self, source: str, destination: str) -> str:
        one, two = self._at(source, follow=False), self._at(destination)
        # A new spelling of the same name: realpath would give the old one back.
        place = os.path.join(os.path.dirname(two.real), os.path.basename(two.path)) if two.real.lower() == one.real.lower() else two.real
        change = self.journal.move(one.real, place, seconds=self._seconds(COPY_SECONDS, 8))
        return f"Moved {one.shown} to {two.shown}. {_undo(change)}"

    def _copy_file(self, source: str, destination: str) -> str:
        one, two = self._at(source), self._at(destination)
        change = self.journal.copy(one.real, two.real, seconds=self._seconds(COPY_SECONDS, 8))
        missing = self.journal.record(change).get("left_out", [])
        note = f" Links were not copied: {', '.join(missing[:20])}{' ...' if len(missing) > 20 else ''}." if missing else ""
        return f"Copied {one.shown} to {two.shown}.{note} {_undo(change)}"

    def _delete_file(self, path: str) -> str:
        target = self._at(path, follow=False)
        return f"Deleted {target.shown}. {_undo(self.journal.delete(target.real))}"

    def _run_command(self, command: str, cwd: str = "", timeout_seconds: int = COMMAND_SECONDS) -> str:
        line = command.strip()
        if not line:
            raise Refused("'command' is empty.")
        target = self._folder(cwd or self.places.home)
        limit = float(timeout_seconds or COMMAND_SECONDS)
        if self._until is not None:
            limit = min(limit, max(1.0, self._until - time.time() - 1.0))
        if os.name == "nt":
            extra: Dict[str, Any] = {"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)}
        else:
            extra = {"start_new_session": True}
        try:
            proc = subprocess.Popen(
                line, cwd=target.real, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, shell=True, **extra
            )
        except OSError as error:
            raise Refused(f"Could not start the command in {target.shown}: {told(error)}") from None
        kept = bytearray()
        cut = False

        def drain() -> None:
            nonlocal cut
            while proc.stdout is not None:
                chunk = proc.stdout.read(4096)
                if not chunk:
                    break
                room = COMMAND_OUTPUT_CHARS - len(kept)
                if room > 0:
                    kept.extend(chunk[:room])
                    if len(chunk) > room:
                        cut = True
                else:
                    cut = True

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        timed_out = False
        try:
            proc.wait(timeout=limit)
        except subprocess.TimeoutExpired:
            timed_out = True
            _stop_process(proc)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        reader.join(timeout=2)
        if proc.stdout is not None:
            proc.stdout.close()
        output = bytes(kept).decode("utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n")
        head = f"Timed out after {limit:g} seconds and was stopped in {target.shown}." if timed_out else (
            f"Exit code: {proc.returncode}. Folder: {target.shown}.")
        if cut:
            head += f" Output was cut after {COMMAND_OUTPUT_CHARS:,} characters."
        body = output.rstrip("\n") if output.strip() else "(no output)"
        return f"{head}\n---\n{body}"

    def _list_changes(self) -> str:
        found = self.journal.listed(limit=50)
        return "\n".join(f"{item['id']}  {item['when']}  {item['what']}{'' if item['undo'] else ' (undone)'}" for item in found) \
            or "Nothing was changed yet."

    def _undo_change(self, id: str) -> str:
        change = self.journal.undo(id)
        return f"Undone: {self.journal.said(id)}. {_undo(change)}"

    # for the user

    def _file_changes(self) -> str:
        return json.dumps({"changes": self.journal.listed(limit=100), "bytes": self.journal.size(), "days": KEPT_DAYS}, ensure_ascii=False)

    def _empty_history(self) -> str:
        self.journal.empty()
        return self._file_changes()


def _stop_process(proc: subprocess.Popen) -> None:
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=5, check=False
            )
            return
        except (OSError, subprocess.TimeoutExpired):
            pass
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            return
        except (OSError, ProcessLookupError):
            pass
    try:
        proc.kill()
    except OSError:
        pass


class FileNotFoundErrorInWords(Refused):
    """Not found, with what is there instead."""


# -- small words -------------------------------------------------------------

def _drives() -> List[str]:
    if not policy.WINDOWS:
        return [f"/: {policy._size(_free('/'))} free"]
    import ctypes

    kernel, lines = ctypes.windll.kernel32, []
    for number in range(26):
        if kernel.GetLogicalDrives() >> number & 1:
            drive = f"{chr(65 + number)}:/"
            kind = kernel.GetDriveTypeW(drive.replace("/", "\\"))
            if kind in (2, 3):
                free = _free(drive)
                lines.append(f"Drive {drive} {policy._size(free)} free" if free is not None else f"Drive {drive} nothing in it")
            elif kind == 4:
                lines.append(f"Drive {drive} on the network")
    return lines


def _free(path: str) -> Any:
    import shutil

    try:
        return shutil.disk_usage(path).free
    except OSError:
        return None


def _line(entry: Entry, name: str = "", dates: bool = True) -> str:
    name = name or entry.name
    if entry.link:
        return f"{name}  link to {shown(os.path.realpath(entry.path))}"
    if entry.folder:
        return f"{name}/"
    return f"{name}  {policy._size(entry.size)}{'  ' + _when(entry.mtime_ns / 1e9) if dates else ''}{'  only in the cloud' if entry.cloud_only else ''}"


def _below(path: str, base: Target) -> str:
    """The path as the caller wrote its beginning."""
    return shown(os.path.join(base.path, os.path.relpath(path, base.real))) if path != base.real else base.shown


def _matcher(pattern: str, base: str) -> Callable[[Entry], bool]:
    text = pattern.strip().replace("\\", "/").lower()
    if not text:
        raise Refused("'pattern' is empty. Give a part of the name, or something like *.pdf.")
    if not re.search(r"[*?]", text):
        text = f"*{text}*"
    whole = "/" in text
    # Only * and ? are special: file names have brackets.
    fits = re.compile(fnmatch.translate(("*/" if whole else "") + text.replace("[", "[[]"))).match

    def matches(entry: Entry) -> bool:
        return bool(fits("/" + shown(os.path.relpath(entry.path, base)).lower() if whole else entry.name.lower()))

    return matches


def _lines_with(query: str, case_sensitive: bool, path: str) -> List[Tuple[int, str]]:
    """The first lines of a file that hold the text, one more than are shown."""
    try:
        text = text_files.load(path).shown
    except (OSError, ValueError):
        return []
    needle, found = query if case_sensitive else query.lower(), []
    if needle not in (text if case_sensitive else text.lower()):
        return []
    for number, line in enumerate(text.split("\n"), 1):
        column = (line if case_sensitive else line.lower()).find(needle)
        if column >= 0:
            found.append((number, _around(line, column)))
            if len(found) > MAX_FOUND:
                break
    return found


def _around(line: str, column: int, most: int = 300) -> str:
    if len(line) <= most:
        return line.strip()
    start = max(0, min(column - most // 3, len(line) - most))
    return f"{'...' if start else ''}{line[start:start + most].strip()}{'...' if start + most < len(line) else ''}"


def _ended(walk: Walk, more: bool) -> List[str]:
    lines = []
    if more:
        lines.append(f"There are more than {MAX_FOUND}. Make the search narrower or take a smaller folder.")
    if walk.stopped:
        lines.append(f"Stopped after {_count(walk.seen, 'entry', 'entries')}: the time was up, "
                     "so there may be more. Take a smaller folder.")
    if walk.unreadable:
        lines.append(f"{_count(walk.unreadable, 'folder')} could not be read.")
    return lines


def _left_out(counts: Counter) -> List[str]:
    words = {"secret": "that may hold secrets (read_file asks the user for them)", "cloud": "that only are in the cloud",
             "large": f"larger than {policy._size(MAX_SEARCHED_BYTES)}"}
    parts = [f"{_count(number, 'file')} {words[why]}" if why in words else why for why, number in counts.items()]
    return [f"Left out: {', '.join(parts)}."] if parts else []


def _about(file: TextFile) -> str:
    windows = file.text.count("\r\n")
    plain = file.text.count("\n") - windows
    endings = "mixed line endings" if windows and plain else "CRLF" if windows else "LF"
    names = {"utf-8": "UTF-8 with a mark" if file.bom else "UTF-8", "latin-1": "Latin-1"}
    return f"{names.get(file.encoding, file.encoding.upper().replace('CP', 'Windows-'))}, {endings}"


def _no_blacked_out(text: str, old: str) -> None:
    """The bridge hides keys from the AI. What it shows instead must not take the place of the key."""
    more = Counter(_HIDDEN_FROM_AI.findall(text)) - Counter(_HIDDEN_FROM_AI.findall(old))
    if more:
        raise Refused(f"{next(iter(more))} stands for a secret that was hidden from you, it is not in the file. Nothing was changed. "
                      "Use edit_file on the lines around it and leave this one alone.")


def _small_enough(data: bytes) -> bytes:
    if len(data) > text_files.MAX_BYTES:
        raise Refused(f"This is too much for one file ({policy._size(len(data))}). Nothing was changed.")
    return data


def _edits(name: str, args: Mapping[str, Any]) -> List[Tuple[str, str, bool]]:
    return [(edit["old_text"], edit["new_text"], edit.get("replace_all", False))
            for edit in ([args] if name == "edit_file" else args["edits"])]


def _undo(change: str) -> str:
    return f'To take it back: undo_change with id "{change}".'


# -- talking to the bridge ---------------------------------------------------

def answer(server: FilesServer, request: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
    method, params = request.get("method"), request.get("params") or {}
    if "id" not in request:
        return None
    try:
        if method == "initialize":
            result: Any = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {"listChanged": False}},
                           "serverInfo": {"name": "files-mcp", "version": "1.0.0"}}
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            text = server.call(params.get("name", ""), params.get("arguments") or {}, params.get("_meta"))
            result = {"content": [{"type": "text", "text": text}]}
        elif method == "snapgent/judge":
            verdict = server.judge(params.get("name", ""), params.get("arguments") or {})
            result = {"level": verdict.level, "category": verdict.category, "reason": verdict.reason, "paths": list(verdict.paths)}
        else:
            return {"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32601, "message": f"Method not found: {method}"}}
    except Exception as error:
        return {"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32603, "message": told(error)}}
    return {"jsonrpc": "2.0", "id": request["id"], "result": result}


def main() -> None:
    server = FilesServer()
    # Bytes, not text: a Windows pipe is not UTF-8 by itself.
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line.decode("utf-8"))
        except ValueError:
            continue
        reply = answer(server, request) if isinstance(request, dict) else None
        if reply is not None:
            text = json.dumps(reply, separators=(",", ":"), ensure_ascii=False)
            sys.stdout.buffer.write(text.encode("utf-8", "replace") + b"\n")
            sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
