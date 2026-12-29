#!/usr/bin/env python3
"""What the "My files" target may touch: one place that says yes, ask the user, or never.

A path is judged as it was written AND as it really is on the disk (links, junctions and
short names followed), and the stricter answer counts. The bridge asks this before a call
runs, the file server asks it again when it runs.
"""

import os
import re
import stat
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from files_walk import Walk, is_link
from snapgent_security import SENSITIVE_READ_PATTERNS, SENSITIVE_WRITE_PATTERNS

WINDOWS = sys.platform == "win32"
SERVER_ID = "files"
STATE_FOLDER = ".snapgent"
HISTORY_FOLDER = "file-history"
DRIVE_HISTORY_FOLDER = ".snapgent-history"
PROTECTED_LIST = "protected-paths.txt"
LOOK_ENTRIES = 20_000
LOOK_SECONDS = 1.0
KEPT_DAYS = 30


class Refused(ValueError):
    """The path cannot be used, whoever agrees."""


# -- this computer -----------------------------------------------------------

def _key(path: str) -> str:
    """Two spellings of one place give one key."""
    text = os.path.normcase(os.path.normpath(path))
    return text.casefold() if sys.platform == "darwin" else text


def _spellings(path: Any) -> Tuple[str, ...]:
    plain = os.path.abspath(str(path))
    return tuple(dict.fromkeys((_key(plain), _key(os.path.realpath(plain)))))


def _roots(paths: Iterable[Any]) -> Tuple[str, ...]:
    return tuple(dict.fromkeys(key for path in paths if path and str(path).strip() for key in _spellings(path)))


def _inside(key: str, root: str) -> bool:
    return key == root or key.startswith(root.rstrip(os.sep) + os.sep)


@dataclass(frozen=True)
class Places:
    home: str
    homes: Tuple[str, ...]
    store: str
    state: Tuple[str, ...]
    connector: Tuple[str, ...]
    system: Tuple[str, ...]
    app_data: Tuple[str, ...]
    protected: Tuple[str, ...]
    on_path: Tuple[str, ...]
    documents: Tuple[str, ...]
    known: Dict[str, str] = field(default_factory=dict)

    @classmethod
    def of(cls, home: Any, connector: Any = None, system: Iterable[Any] = (), app_data: Iterable[Any] = (),
           known: Optional[Mapping[str, Any]] = None, protected: Iterable[Any] = (),
           on_path: Iterable[Any] = ()) -> "Places":
        home = os.path.abspath(str(home))
        known = {name: os.path.abspath(str(path)) for name, path in (known or {}).items()}
        state = os.path.join(home, STATE_FOLDER)
        app_data = list(app_data)
        return cls(
            home=home, homes=_roots([home]), store=os.path.join(state, HISTORY_FOLDER), state=_roots([state]),
            connector=_roots([connector]), system=_roots(system),
            app_data=_roots([*app_data, *_moved_away(app_data, home)]), protected=_roots(protected),
            on_path=_roots(on_path), known=known,
            documents=_roots([known.get("Documents", os.path.join(home, "Documents")), os.path.join(home, "Documents")]),
        )

    @classmethod
    def detect(cls) -> "Places":
        home = str(Path.home())
        base = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))
        return cls.of(
            home=home, connector=base, system=_system_folders(), app_data=_app_data_folders(home),
            known=known_folders(home), protected=_protected_list(home),
            on_path=[p for p in os.environ.get("PATH", "").split(os.pathsep) if os.path.isabs(p)],
        )


def _moved_away(folders: Iterable[Any], home: str) -> List[str]:
    """Programs' folders that stand on another drive, with a junction in AppData or in the home folder that leads there."""
    found = [os.path.realpath(entry.path) for entry in Walk(home, limit=5000, enter=lambda _entry: False)
             if entry.link and entry.name.startswith(".")]
    for folder in folders:
        for part in (str(folder), *(os.path.join(str(folder), name) for name in ("Local", "LocalLow", "Roaming"))):
            for entry in Walk(part, limit=5000, enter=lambda _entry: False):
                if entry.link:
                    found.append(os.path.realpath(entry.path))
    return found


def _system_folders() -> List[str]:
    if WINDOWS:
        names = ("SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData")
        return [os.environ[name] for name in names if os.environ.get(name)]
    folders = ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/run", "/sbin", "/sys", "/usr"]
    if sys.platform == "darwin":
        return [*folders, "/System", "/Library", "/Applications"]
    return [*folders, "/var"]


def _app_data_folders(home: str) -> List[str]:
    shared = [os.path.join(home, ".config"), os.path.join(home, ".local", "share")]
    if WINDOWS:
        return [os.path.join(home, "AppData"), os.environ.get("APPDATA", ""), os.environ.get("LOCALAPPDATA", ""), *shared]
    return [os.path.join(home, "Library" if sys.platform == "darwin" else ".var"), *shared]


def known_folders(home: str) -> Dict[str, str]:
    """The user's own folders. Windows lets them stand elsewhere (OneDrive, another drive)."""
    names = {"Desktop": "Desktop", "Documents": "Personal", "Downloads": "{374DE290-123F-4565-9164-39C4925E467B}",
             "Pictures": "My Pictures", "Music": "My Music", "Videos": "My Video"}
    found = {name: os.path.join(home, name) for name in names}
    if WINDOWS:
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as key:
                for name, value in names.items():
                    try:
                        found[name] = os.path.expandvars(winreg.QueryValueEx(key, value)[0])
                    except OSError:
                        continue
        except OSError:
            pass
    return {name: path for name, path in found.items() if os.path.isdir(path)}


def _protected_list(home: str) -> List[str]:
    try:
        text = Path(home, STATE_FOLDER, PROTECTED_LIST).read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return []
    lines = (line.strip().strip('"') for line in text.splitlines())
    return [line for line in lines if line and not line.startswith("#") and os.path.isabs(line)]


# -- which path is meant -----------------------------------------------------

_FULL_PATH = "Give the full path, like C:/Users/name/Documents/file.txt or ~/Documents/file.txt. list_places shows the user's folders." \
    if WINDOWS else "Give the full path, like /home/name/file.txt or ~/file.txt. list_places shows the user's folders."
_RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)", re.IGNORECASE)


@dataclass(frozen=True)
class Target:
    path: str  # as given, made plain
    real: str  # where it is on the disk

    @property
    def shown(self) -> str:
        return shown(self.path)

    @property
    def spellings(self) -> Tuple[str, ...]:
        return tuple(dict.fromkeys((self.path, self.real)))


def shown(path: str) -> str:
    """Paths go out with "/": a "\\" in JSON is read as something else."""
    return path.replace("\\", "/") if WINDOWS else path


def locate(given: Any, places: Places, follow: bool = True) -> Target:
    """The place a path means. With `follow=False` a link itself is meant, not where it leads."""
    if not isinstance(given, str) or not given.strip():
        raise Refused(_FULL_PATH)
    if any(ord(char) < 32 or ord(char) == 127 for char in given):
        raise Refused("The path holds a control character. A backslash in JSON does that: write the path with forward slashes, "
                      "like C:/Users/name/file.txt.")
    path = given.replace("\\", "/") if WINDOWS else given
    if path == "~" or path.startswith("~/"):
        path = (shown(places.home) + path[1:]).rstrip("/")
    if WINDOWS:
        if path.startswith("//"):
            raise Refused("Network and device paths are not open to this target. Use a path on a drive, like C:/Users/name/file.txt.")
        if re.fullmatch(r"[A-Za-z]:", path):
            path += "/"
        if not re.match(r"[A-Za-z]:/", path):
            raise Refused(_FULL_PATH)
        for part in path[3:].split("/"):
            if part in ("", ".", ".."):
                continue
            if re.search(r'[<>:"|?*]', part):
                raise Refused(f"'{part}' cannot stand in a Windows path.")
            if part != part.rstrip(". "):
                raise Refused(f"'{part}' ends with a dot or a space. Windows would drop it and mean another file.")
            if _RESERVED.match(part):
                raise Refused(f"'{part}' is a reserved device name in Windows.")
    elif not path.startswith("/"):
        raise Refused(_FULL_PATH)
    plain = os.path.normpath(path)
    if not follow and is_link(plain):
        real = os.path.join(os.path.realpath(os.path.dirname(plain)), os.path.basename(plain))
    else:
        real = os.path.realpath(plain)
    if WINDOWS and real.startswith("\\\\"):
        if _is_network_drive(plain):
            real = plain  # a drive letter the user gave to a network folder
        else:
            raise Refused(f"{shown(plain)} leads to a network place, which is not open to this target.")
    return Target(plain, real)


def _is_network_drive(path: str) -> bool:
    import ctypes

    return ctypes.windll.kernel32.GetDriveTypeW(path[:3]) == 4


# -- what may happen there ---------------------------------------------------

@dataclass(frozen=True)
class Verdict:
    level: str  # "ok", "ask", "never"
    category: str = "safe"
    reason: str = ""
    paths: Tuple[str, ...] = ()  # the real places the user is asked about


OK = Verdict("ok")
_ORDER = {"ok": 0, "ask": 1, "never": 2}

# "design-tokens.css" and "password-reset.tsx" are about secrets, they hold none.
_NO_SECRET_ENDINGS = (r"\.(py[ic]?|[cm]?[jt]sx?|vue|svelte|astro|s?css|less|html?|rs|go|java|kts?|c|cc|cpp|hh?|hpp|cs|rb|php|swift|dart|lua[u]?"
                      r"|sql|png|jpe?g|gif|webp|svg|ico|mp[34]|wav|ttf|woff2?|example|sample|template|dist)"
                      r"|\.(example|sample|template)\.[^/.]*")
SECRET_NAMES: Tuple[Tuple[re.Pattern, str], ...] = SENSITIVE_READ_PATTERNS + tuple(
    (re.compile(pattern, re.IGNORECASE), label) for pattern, label in (
        (r"(^|/)\.(aws|azure|gnupg|kube|docker|password-store)(/|$)", "credentials folder"),
        (r"(^|/)(\.git-credentials|\.pgpass|_netrc|rclone\.conf|\.htpasswd)$", "saved passwords"),
        (r"\.(kdbx?|ppk|keystore|gpg|asc|ovpn|rdp)$", "key or password store"),
        (r"(^|/)(wallet\.dat|keystore)(/|$)", "wallet"),
        (r"(^|/)adbkey$", "key"),
        (r"(^|/)\.claude\.json$", "account of an AI agent"),
        (r"(^|/)(auth|oauth[^/]*|client_secret[^/]*|service[-_]account[^/]*)\.json$", "login file"),
        (r"(^|/)(user data|tdata)(/|$)", "browser or messenger profile"),
        (r"(^|/)(login data|cookies|web data|local state|key[34]\.db|logins\.json|cookies\.sqlite|cert9\.db)$", "browser logins"),
        (rf"(^|/)(?![^/]*({_NO_SECRET_ENDINGS})$)([^/]*[^a-z/])?(passwords?|passwd|secrets?|credentials?|tokens?|api[-_ ]?keys?|private[-_ ]?keys?|kata[-_ ]?sandi"
         r"|recovery[-_ ]?(codes?|phrases?|keys?)|seed[-_ ]?phrases?)([^a-z/.][^/.]*)?(\.[^/]*)?$", "file named like a secret"),
    ))
RUNS_BY_ITSELF: Tuple[Tuple[re.Pattern, str], ...] = SENSITIVE_WRITE_PATTERNS + tuple(
    (re.compile(pattern, re.IGNORECASE), label) for pattern, label in (
        (r"(^|/)\.git(/|$)", "inside of a Git repository"),
        (r"(^|/)\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|gitconfig|vimrc|curlrc|wgetrc)$", "shell start file"),
        (r"(^|/)\.(claude|codex|gemini|cursor|windsurf|continue|agents|antigravity)(/|$)", "settings of an AI agent"),
        (r"(^|/)\.?mcp\.json$", "list of programs an AI agent starts"),
    ))
_APP_DATA = re.compile(r"/appdata/(local|locallow|roaming)(/|$)", re.IGNORECASE)
_SYSTEM_TOP = {"system volume information", "recovery", "documents and settings", "boot", "efi", "windowsapps", "config.msi"}


def _match(patterns: Sequence[Tuple[re.Pattern, str]], path: str) -> str:
    text = path.replace("\\", "/")
    return next((label for pattern, label in patterns if pattern.search(text)), "")


def _closed(act: str, path: str, places: Places) -> str:
    """Why this can never happen here, or nothing."""
    key, name = _key(path), shown(path)
    if any(_inside(key, root) for root in places.protected):
        return f"{name} is on this computer's list of protected places ({STATE_FOLDER}/{PROTECTED_LIST})."
    if any(_inside(key, root) for root in places.state) or f"/{DRIVE_HISTORY_FOLDER}/" in f"{name}/".lower():
        return f"{name} belongs to Sub-In Connect: its keys and its undo copies."
    if WINDOWS:
        top = os.path.splitdrive(key)[1].strip("\\").split("\\")[0]
        if top.startswith("$") or top in _SYSTEM_TOP:
            return f"{name} belongs to Windows."
    elif any(_inside(key, root) for root in ("/proc", "/sys", "/dev")):
        return f"{name} belongs to the system."
    for root in places.connector:
        if _inside(key, root):
            if act not in ("list", "read") and not (act == "run" and os.environ.get("ZS_DEV_MODE") == "1"):
                return f"{name} is a part of Sub-In Connect, which this target never changes."
            if act == "read" and key == os.path.join(root, "config.json"):
                return f"{name} holds the API keys of Sub-In Connect."
    if act in ("list", "read"):
        return ""
    if any(_inside(key, root) for root in places.system):
        return f"{name} belongs to the system. It can be read, not changed."
    try:
        if getattr(os.lstat(path), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_SYSTEM and not is_link(path):
            return f"Windows marks {name} as a system file. It can be read, not changed."
    except OSError:
        pass
    return ""


def _of_programs(path: str, places: Places) -> bool:
    """AppData, and a folder in the home folder whose name starts with a dot: programs keep logins and settings there."""
    key = _key(path)
    if any(_inside(key, root) for root in places.app_data) or _APP_DATA.search(_below_home(path, places)):
        return True
    for home in places.homes:
        if _inside(key, home):
            first, _, rest = key[len(home):].lstrip(os.sep).partition(os.sep)
            return first.startswith(".") and (bool(rest) or os.path.isdir(path))
    return False


def _below_home(path: str, places: Places) -> str:
    home = _key(places.home)
    return shown("/" + path[len(home):] if _inside(_key(path), home) else path)


def _held(path: str, places: Places, everything: bool) -> str:
    """What stands inside this folder that must not be carried along with it."""
    key = _key(path)
    closed = [*places.protected, *places.state]
    if everything:
        closed += [*places.connector, *places.system, *places.app_data, _key(places.home),
                   *(_key(folder) for folder in places.known.values()),
                   *(_key(os.path.realpath(folder)) for folder in places.known.values())]
    return next((root for root in closed if _inside(root, key)), "")


def _size(count: int) -> str:
    return f"{count:,} byte{'' if count == 1 else 's'}" if count < 1024 else next(
        f"{count / 1024 ** power:,.1f} {unit}" for power, unit in ((4, "TB"), (3, "GB"), (2, "MB"), (1, "KB")) if count >= 1024 ** power)


def _amount(path: str) -> str:
    if is_link(path):
        return "a link; what it leads to stays"
    if not os.path.isdir(path):
        try:
            return _size(os.stat(path).st_size)
        except OSError:
            return "not there"
    walk = Walk(path, seconds=LOOK_SECONDS, limit=LOOK_ENTRIES)
    files = [entry.size for entry in walk if not entry.folder]
    more = "more than " if walk.stopped else ""
    return f"a folder with {more}{len(files):,} file{'' if len(files) == 1 else 's'}, {_size(sum(files))}"


def _secret_inside(folder: str) -> str:
    """The first secret in a folder; what could not be looked through counts as one."""
    if is_link(folder) or not os.path.isdir(folder):
        return ""
    walk = Walk(folder, seconds=LOOK_SECONDS, limit=LOOK_ENTRIES)
    for entry in walk:
        label = _match(SECRET_NAMES, entry.path)
        if label:
            return f"{shown(os.path.relpath(entry.path, folder))} ({label})"
    return "too many files to look for secrets in them" if walk.stopped else ""


def _check(act: str, target: Target, places: Places, content: Optional[str] = None) -> Verdict:
    """One path of a call. Acts: list, read, write, replace, delete, take (move away), copy (out of), run."""
    for path in target.spellings:
        why = _closed("read" if act == "copy" else act, path, places)
        if why:
            return Verdict("never", "refused", why)
    if act in ("delete", "take") and os.path.dirname(target.real) == target.real:
        return Verdict("never", "refused", f"{target.shown} is a whole drive.")
    if act in ("delete", "take", "copy") and not is_link(target.real):
        held = next(filter(None, (_held(path, places, act != "copy") for path in target.spellings)), "")
        if held:
            return Verdict("never", "refused", f"{target.shown} holds {shown(held)}, so it cannot be "
                                               f"{ {'delete': 'deleted', 'take': 'moved', 'copy': 'copied'}[act]} as a whole.")
    name, ask = target.shown, lambda category, reason: Verdict("ask", category, reason, (target.real,))
    app = any(_of_programs(path, places) for path in target.spellings)
    secret = next(filter(None, (_match(SECRET_NAMES, path) for path in target.spellings)), "")
    if act == "run":
        command = " ".join((content or "").split())
        if len(command) > 240:
            command = command[:237] + "..."
        return ask("destructive_tool", f"Run this command in {name}: {command} "
                                       f"It runs with your files and programs until it ends or the time limit.")
    if act == "delete":
        return ask("destructive_tool", f"Delete {name} ({_amount(target.real)}). It can be brought back for {KEPT_DAYS} days.")
    if act in ("read", "copy", "take") and (secret or app):
        category = "sensitive_read" if act != "take" else "sensitive_write"
        what = f"{secret}" if secret else "programs keep logins and settings there"
        verb = {"read": "Read", "copy": "Copy", "take": "Move"}[act]
        return ask(category, f"{verb} {name} ({what}). What is read is sent to the AI.")
    if act in ("copy", "take"):
        inside = _secret_inside(target.real)
        if inside:
            return ask("sensitive_read", f"{'Copy' if act == 'copy' else 'Move'} {name}, which holds {inside}.")
    if act in ("write", "replace"):
        runs = next(filter(None, (_match(RUNS_BY_ITSELF, path) for path in target.spellings)), "")
        for path in target.spellings:
            key = _key(path)
            if any(_inside(key, os.path.join(root, shell)) for root in places.documents
                   for shell in ("windowspowershell" if WINDOWS else "WindowsPowerShell", "powershell" if WINDOWS else "PowerShell")):
                runs = "PowerShell start files"
            if os.path.dirname(key) in places.on_path:
                runs = "programs are started from this folder"
        what = secret or runs or ("programs keep logins and settings there" if app else "")
        if what:
            return ask("sensitive_write", f"Change {name} ({what}).")
        if act == "replace":
            return replacing(target, len((content or "").encode("utf-8", "replace")))
    return OK


def replacing(target: Target, size: int) -> Verdict:
    return Verdict("ask", "destructive_tool",
                   f"Replace everything in {target.shown}, now {_amount(target.real)}, then {_size(size)}. "
                   f"The old content can be brought back for {KEPT_DAYS} days.", (target.real,))


# Tool -> what it does with which argument.
_ACTS: Dict[str, Tuple[Tuple[str, str], ...]] = {
    "list_places": (), "list_changes": (),
    "list_dir": (("list", "path"),), "list_tree": (("list", "path"),), "find_files": (("list", "path"),),
    "get_file_info": (("list", "path"),),
    "search_files": (("read", "path"),), "read_file": (("read", "path"),), "read_files": (("read", "paths"),),
    "create_file": (("write", "path"),), "write_file": (("write", "path"),), "edit_file": (("write", "path"),),
    "apply_patch": (("write", "path"),), "create_directory": (("write", "path"),),
    "move_file": (("take", "source"), ("write", "destination")),
    "copy_file": (("copy", "source"), ("write", "destination")),
    "delete_file": (("delete", "path"),),
    "run_command": (("run", "cwd"),),
}
_LINK_ITSELF = {"delete", "take"}


def acts_of(tool: str, arguments: Mapping[str, Any], undo: Optional[Callable[[Any], List[Tuple[str, str]]]] = None
            ) -> List[Tuple[str, Any]]:
    if tool == "undo_change":
        if undo is None:
            raise Refused("Undo is not available here.")
        return list(undo(arguments.get("id")))
    if tool not in _ACTS:
        raise Refused(f"Unknown tool: {tool}")
    found: List[Tuple[str, Any]] = []
    for act, name in _ACTS[tool]:
        value = arguments.get(name)
        values = value if name == "paths" and isinstance(value, (list, tuple)) else [value]
        found += [(act, item) for item in values]
    return found


def judge(tool: str, arguments: Mapping[str, Any], places: Places,
          undo: Optional[Callable[[Any], List[Tuple[str, str]]]] = None) -> Verdict:
    """The strictest answer over all paths of a call."""
    verdicts = [OK]
    try:
        for act, given in acts_of(tool, arguments, undo):
            if tool == "run_command" and given is None:
                given = places.home
            target = locate(given, places, follow=act not in _LINK_ITSELF)
            if tool == "write_file" and os.path.lexists(target.real):
                act = "replace"
            extra = arguments.get("content") if act == "replace" else (
                arguments.get("command") if act == "run" else None)
            verdicts.append(_check(act, target, places, extra))
    except Refused as error:
        return Verdict("never", "refused", str(error))
    worst = max(verdicts, key=lambda verdict: _ORDER[verdict.level])
    if worst.level != "ask":
        return worst
    asked = [verdict for verdict in verdicts if verdict.level == "ask"]
    first = next((v for v in asked if v.category.startswith("sensitive")), asked[0])
    return Verdict("ask", first.category, " ".join(v.reason for v in asked), tuple(p for v in asked for p in v.paths))
