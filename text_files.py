#!/usr/bin/env python3
"""Text files, changed byte for byte: what an edit does not touch stays exactly as it was.

Encoding, byte order mark and line endings belong to the file, not to the caller. The
caller always sees and sends plain "\\n"; the file keeps what it had.
"""

import codecs
import hashlib
import os
import re
import secrets
import stat
import sys
from bisect import bisect_left
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, List, Sequence, Tuple

MAX_BYTES = 20 * 1024 * 1024
TEMP_PREFIX = ".snapgent-"
TEMP_SUFFIX = ".tmp"

# UTF-32 first: its mark starts with the one of UTF-16.
BOMS: Tuple[Tuple[bytes, str], ...] = (
    (codecs.BOM_UTF8, "utf-8"),
    (codecs.BOM_UTF32_LE, "utf-32-le"),
    (codecs.BOM_UTF32_BE, "utf-32-be"),
    (codecs.BOM_UTF16_LE, "utf-16-le"),
    (codecs.BOM_UTF16_BE, "utf-16-be"),
)
CONTROL_BYTES = bytes(set(range(32)) - {8, 9, 10, 12, 13, 27})


def _ansi_code_page() -> str:
    """The encoding old Windows programs save in on this computer."""
    if sys.platform == "win32":
        import ctypes

        page = ctypes.windll.kernel32.GetACP()
        if page != 65001:
            return f"cp{page}"
    return "cp1252"


ANSI = _ansi_code_page()


class NotText(ValueError):
    """The file holds something else than text."""


@dataclass(frozen=True)
class TextFile:
    data: bytes
    text: str  # with the file's own line endings
    encoding: str
    bom: bytes = b""

    @property
    def version(self) -> str:
        return version_of(self.data)

    @property
    def newline(self) -> str:
        windows = self.text.count("\r\n")
        return "\r\n" if windows > self.text.count("\n") - windows else "\n"

    @property
    def shown(self) -> str:
        return self.text.replace("\r\n", "\n")

    def encode(self, text: str) -> bytes:
        try:
            return self.bom + text.encode(self.encoding)
        except UnicodeEncodeError as error:
            raise ValueError(
                f"The file is saved as {self.encoding}, which has no '{error.object[error.start]}'. "
                "Nothing was changed. Use only characters this encoding has."
            ) from error


def version_of(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:12]


def decode(data: bytes) -> TextFile:
    for bom, encoding in BOMS:
        if data.startswith(bom):
            try:
                return TextFile(data, data[len(bom):].decode(encoding), encoding, bom)
            except UnicodeDecodeError as error:
                raise NotText("This is not a text file.") from error
    if b"\0" in data:
        raise NotText("This is not a text file.")
    try:
        return TextFile(data, data.decode("utf-8"), "utf-8")
    except UnicodeDecodeError:
        pass
    if len(data.translate(None, CONTROL_BYTES)) < len(data):
        raise NotText("This is not a text file.")
    # latin-1 knows every byte, so the way back is always exact.
    for encoding in (ANSI, "latin-1"):
        try:
            text = data.decode(encoding)
            if text.encode(encoding) == data:
                return TextFile(data, text, encoding)
        except (UnicodeError, LookupError):
            continue
    raise NotText("This is not a text file.")


def load(path: Path) -> TextFile:
    size = os.stat(path).st_size
    if size > MAX_BYTES:
        raise ValueError(f"The file is too large for a text command ({size:,} bytes, the limit is {MAX_BYTES:,}).")
    with open(path, "rb") as file:
        return decode(file.read())


# -- changes -----------------------------------------------------------------

def _lf(text: str) -> str:
    return text.replace("\r\n", "\n")


def _places(text: str, old: str) -> List[int]:
    """Every place `old` stands at, overlapping ones too."""
    found, at = [], text.find(old)
    while at >= 0:
        found.append(at)
        at = text.find(old, at + 1)
    return found


def _nearly(shown: str, old: str) -> str:
    """Where `old` would stand if spaces did not count."""
    def squeezed(text: str) -> List[str]:
        return [" ".join(line.split()) for line in text.strip("\n").split("\n")]

    lines, wanted = [" ".join(line.split()) for line in shown.split("\n")], squeezed(old)
    if not any(wanted):
        return ""
    for start in range(len(lines) - len(wanted) + 1):
        if lines[start:start + len(wanted)] == wanted:
            return f" Text that differs only in its spaces stands at line {start + 1}: copy it from there exactly."
    return ""


def _replace(text: str, old: str, new: str, every: bool) -> Tuple[str, int]:
    old, new, shown = _lf(old), _lf(new), _lf(text)
    places = _places(shown, old)
    if not places:
        raise ValueError(f"The exact old_text was not found.{_nearly(shown, old)}")
    if every:
        apart = places[:1]
        for place in places[1:]:
            if place >= apart[-1] + len(old):
                apart.append(place)
        places = apart
    elif len(places) != 1:
        raise ValueError(
            f"old_text occurs {len(places)} times; provide a unique snippet (add the lines around it) or set replace_all."
        )
    # Where the "\n" the caller sees is "\r\n" in the file, in the caller's count.
    windows = [match.start() - number for number, match in enumerate(re.finditer("\r\n", text))]
    out, done = [], 0
    for place in places:
        start = place + bisect_left(windows, place)
        end = place + len(old) + bisect_left(windows, place + len(old))
        out += [text[done:start], new.replace("\n", _newline_at(text, start, end))]
        done = end
    out.append(text[done:])
    return "".join(out), len(places)


def _newline_at(text: str, start: int, end: int) -> str:
    """The line ending in use where a change lands, so a mixed file stays as mixed as it was."""
    for at in (text.find("\n", start, end), text.find("\n", end), text.rfind("\n", 0, start)):
        if at >= 0:
            return "\r\n" if text[at - 1:at] == "\r" else "\n"
    return "\n"


def edit(file: TextFile, edits: Sequence[Tuple[Any, ...]]) -> bytes:
    """Apply `(old, new[, everywhere])` in order. All of them or none."""
    return edit_counted(file, edits)[0]


def _weight(text: str) -> int:
    return len(text) - sum(map(text.count, " \t\n"))


def _kept(old: str, new: str) -> int:
    """How much of the old text stands in the new one: whole lines, or a beginning and an end."""
    lines = Counter(map(str.strip, old.split("\n"))) & Counter(map(str.strip, new.split("\n")))
    start = len(os.path.commonprefix([old, new]))
    end = len(os.path.commonprefix([old[start:][::-1], new[start:][::-1]]))
    return max(sum(_weight(line) * times for line, times in lines.items()),
               _weight(old[:start]) + _weight(old[len(old) - end:]))


def leave_little(file: TextFile, edits: Sequence[Tuple[Any, ...]]) -> bool:
    """Edits that keep less than a tenth of the text replace the file, whatever they are called."""
    text, changed = file.shown, 0
    for old, new, *rest in edits:
        old, new = _lf(old), _lf(new)
        changed += (text.count(old) if rest and rest[0] else 1) * (_weight(old) - _kept(old, new))
    return changed > 0.9 * _weight(text)


def edit_counted(file: TextFile, edits: Sequence[Tuple[Any, ...]]) -> Tuple[bytes, int]:
    text, count = file.text, 0
    for number, (old, new, *rest) in enumerate(edits, start=1):
        try:
            if not isinstance(old, str) or not old:
                raise ValueError("old_text cannot be empty.")
            if not isinstance(new, str):
                raise ValueError("new_text must be a string.")
            text, done = _replace(text, old, new, bool(rest and rest[0]))
            count += done
        except ValueError as error:
            if len(edits) > 1:
                raise ValueError(f"Edit {number}: {error} No changes were written.") from error
            raise
    data = file.encode(text)
    if data == file.data:
        raise ValueError("old_text and new_text are the same, so nothing would change.")
    return data, count


def new_bytes(name: str, content: str) -> bytes:
    """A new file: UTF-8, as given. cmd.exe misreads batch files with bare "\\n"."""
    if str(name).lower().endswith((".bat", ".cmd")):
        content = _lf(content).replace("\n", "\r\n")
    return content.encode("utf-8")


def rewritten(old: TextFile, content: str) -> bytes:
    """New content for a file that keeps its encoding, its mark and its line endings."""
    return old.encode(_lf(content).replace("\n", old.newline))


# -- the disk ----------------------------------------------------------------

def _write_temp(folder: Path, data: bytes) -> Path:
    temp = Path(folder) / f"{TEMP_PREFIX}{secrets.token_hex(6)}{TEMP_SUFFIX}"
    try:
        with open(temp, "xb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
    except BaseException:
        remove_quietly(temp)
        raise
    return temp


def remove_quietly(path: Path) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def write_atomic(path: Path, data: bytes) -> None:
    """Replace the content of an existing file: afterwards it is the old one or the new one, never half."""
    path = Path(path)
    info = os.stat(path)
    if not info.st_mode & stat.S_IWRITE:
        raise PermissionError(13, "The file is marked read-only", str(path))
    if info.st_nlink > 1:
        # The same file under several names: a replacement would cut them apart.
        with open(path, "r+b") as file:
            file.write(data)
            file.truncate()
            file.flush()
            os.fsync(file.fileno())
        return
    temp = _write_temp(path.parent, data)
    try:
        if sys.platform == "win32":
            _replace_windows(path, temp)
        else:
            os.chmod(temp, stat.S_IMODE(info.st_mode))
            os.replace(temp, path)
    finally:
        remove_quietly(temp)


def _replace_windows(path: Path, temp: Path) -> None:
    """ReplaceFileW keeps the permissions, the creation date and the side streams of the file."""
    import ctypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    if kernel.ReplaceFileW(str(path), str(temp), None, 0, None, None):
        return
    code = ctypes.get_last_error()
    # Drives without these features (FAT, some network drives) take the plain way.
    if code in (1, 50, 87, 1175) or not os.path.lexists(path):
        os.replace(temp, path)
        return
    raise ctypes.WinError(code)


def write_new(path: Path, data: bytes) -> None:
    """Create a file, whole, and never over another one."""
    path = Path(path)
    if os.path.lexists(path):
        raise FileExistsError(17, "File already exists", str(path))
    temp = _write_temp(path.parent, data)
    try:
        if sys.platform == "win32":
            os.rename(temp, path)  # fails when the name is taken
        else:
            try:
                os.link(temp, path)
            except FileExistsError:
                raise
            except OSError:  # a drive without hard links
                with open(path, "xb") as file:
                    file.write(data)
    finally:
        remove_quietly(temp)


def explain(error: OSError, path: Any = None) -> str:
    """An operating system error in words that say what to do."""
    shown = str(path if path is not None else error.filename or "").replace("\\", "/")
    code = getattr(error, "winerror", None)
    if code in (32, 33):
        return f"{shown} is open in another program. Nothing was changed. Close it there and try again."
    if code == 112 or error.errno == 28:
        return f"The disk is full, so {shown} was not written. Nothing was changed."
    if code == 206 or error.errno == 36:
        return f"The path is too long: {shown}"
    if isinstance(error, FileExistsError):
        return f"There is already something at {shown}. Nothing was changed."
    if isinstance(error, FileNotFoundError):
        return f"Not found: {shown}"
    if isinstance(error, PermissionError):
        if "read-only" in str(error.strerror):
            return f"{shown} is marked read-only. Nothing was changed."
        return f"The system does not allow this for {shown}. It may be in use, or need administrator rights."
    return f"{error.strerror or error}: {shown}" if shown else str(error)
