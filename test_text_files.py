"""text_files.py: a change touches the bytes it was asked to touch and no others."""

import os
import stat
import sys

import pytest

import text_files
from text_files import NotText, edit, explain, load, new_bytes, rewritten, write_atomic, write_new


def write(path, data):
    path.write_bytes(data)
    return path


# -- what a file is ----------------------------------------------------------

@pytest.mark.parametrize("data, encoding, newline", [
    (b"a\nb\n", "utf-8", "\n"),
    (b"a\r\nb\r\n", "utf-8", "\r\n"),
    ("caf\u00e9\n".encode("utf-8"), "utf-8", "\n"),
    (b"\xef\xbb\xbfa\r\n", "utf-8", "\r\n"),
    ("\ufeffa\r\nb".encode("utf-16-le"), "utf-16-le", "\r\n"),
    ("\ufeffa\nb".encode("utf-16-be"), "utf-16-be", "\n"),
    (b"", "utf-8", "\n"),
])
def test_load_knows_the_encoding_and_the_line_ending(tmp_path, data, encoding, newline):
    file = load(write(tmp_path / "f.txt", data))
    assert (file.encoding, file.newline) == (encoding, newline)
    assert "\ufeff" not in file.text
    assert file.encode(file.text) == data


def test_load_reads_a_windows_1252_file(tmp_path, monkeypatch):
    monkeypatch.setattr(text_files, "ANSI", "cp1252")
    file = load(write(tmp_path / "f.txt", b"caf\xe9 \x805\r\n"))
    assert file.text == "caf\u00e9 \u20ac5\r\n"
    assert file.encoding == "cp1252"


def test_load_reads_bytes_that_no_code_page_knows(tmp_path, monkeypatch):
    monkeypatch.setattr(text_files, "ANSI", "cp1252")
    data = b"x\x81y\n"
    file = load(write(tmp_path / "f.txt", data))
    assert file.encode(file.text) == data


@pytest.mark.parametrize("data", [b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR", b"MZ\x90\0\x03\0", b"\xff\xfea\0b"])
def test_load_refuses_what_is_not_text(tmp_path, data):
    with pytest.raises(NotText):
        load(write(tmp_path / "f.bin", data))


def test_load_refuses_a_file_that_is_too_large(tmp_path, monkeypatch):
    monkeypatch.setattr(text_files, "MAX_BYTES", 10)
    with pytest.raises(ValueError, match="too large"):
        load(write(tmp_path / "f.txt", b"x" * 11))


def test_the_version_follows_the_bytes(tmp_path):
    one = load(write(tmp_path / "a", b"a\n")).version
    assert one == load(write(tmp_path / "b", b"a\n")).version
    assert one != load(write(tmp_path / "c", b"a\r\n")).version


# -- edits -------------------------------------------------------------------

def edited(tmp_path, data, *edits):
    return edit(load(write(tmp_path / "f.txt", data)), list(edits))


def test_edit_keeps_unix_line_endings(tmp_path):
    assert edited(tmp_path, b"#!/bin/sh\necho a\necho b\n", ("echo a", "echo x")) == b"#!/bin/sh\necho x\necho b\n"


def test_edit_matches_over_windows_line_endings(tmp_path):
    assert edited(tmp_path, b"a\r\nb\r\nc\r\n", ("a\nb", "a\nx\ny")) == b"a\r\nx\r\ny\r\nc\r\n"


def test_edit_accepts_windows_line_endings_in_its_own_text(tmp_path):
    assert edited(tmp_path, b"a\nb\nc\n", ("a\r\nb", "1\r\n2")) == b"1\n2\nc\n"


def test_edit_leaves_the_other_lines_of_a_mixed_file_alone(tmp_path):
    data = b"one\r\ntwo\nthree\r\nfour\nfive"
    assert edited(tmp_path, data, ("two", "2a\n2b")) == b"one\r\n2a\n2b\nthree\r\nfour\nfive"
    assert edited(tmp_path, data, ("three", "3a\n3b")) == b"one\r\ntwo\n3a\r\n3b\r\nfour\nfive"
    assert edited(tmp_path, data, ("five", "5a\n5b")) == b"one\r\ntwo\nthree\r\nfour\n5a\n5b"


def test_edit_keeps_the_bom_and_the_encoding(tmp_path, monkeypatch):
    monkeypatch.setattr(text_files, "ANSI", "cp1252")
    assert edited(tmp_path, b"\xef\xbb\xbfa\r\nb", ("b", "c")) == b"\xef\xbb\xbfa\r\nc"
    assert edited(tmp_path, b"caf\xe9 \x805 x", ("x", "\u00fc")) == b"caf\xe9 \x805 \xfc"
    assert edited(tmp_path, "\ufeffa b".encode("utf-16-le"), ("b", "\u2713")) == "\ufeffa \u2713".encode("utf-16-le")


def test_edit_refuses_a_character_the_file_cannot_hold(tmp_path, monkeypatch):
    monkeypatch.setattr(text_files, "ANSI", "cp1252")
    with pytest.raises(ValueError, match="cp1252.*\u2713"):
        edited(tmp_path, b"caf\xe9 x", ("x", "\u2713"))


def test_edit_only_splits_lines_at_line_endings(tmp_path):
    data = "a\u2028b\x0cc\x85d\n".encode("utf-8")
    assert edited(tmp_path, data, ("d", "e")) == "a\u2028b\x0cc\x85e\n".encode("utf-8")


def test_edit_needs_one_place(tmp_path):
    with pytest.raises(ValueError, match="2 times"):
        edited(tmp_path, b"a b a", ("a", "x"))
    # "aa" stands at two places in "aaa", although str.count says one.
    with pytest.raises(ValueError, match="2 times"):
        edited(tmp_path, b"aaa", ("aa", "x"))
    assert edited(tmp_path, b"a b a\r\n", ("a", "x\ny", True)) == b"x\r\ny b x\r\ny\r\n"


def test_edit_says_where_only_the_spaces_differ(tmp_path):
    with pytest.raises(ValueError, match="not found") as error:
        edited(tmp_path, b"one\n\tif (a)  {\n\t\tb\n", ("if (a) {\n  b", "x"))
    assert "line 2" in str(error.value)
    with pytest.raises(ValueError, match="not found") as error:
        edited(tmp_path, b"one\n", ("two", "x"))
    assert "line" not in str(error.value)


def test_edits_apply_in_order_or_not_at_all(tmp_path):
    assert edited(tmp_path, b"a b\n", ("a", "c"), ("c b", "d")) == b"d\n"
    with pytest.raises(ValueError, match="Edit 2"):
        edited(tmp_path, b"a b\n", ("a", "c"), ("zzz", "d"))


@pytest.mark.parametrize("change", [("", "x"), ("a", "a"), ("a", None), (None, "a")])
def test_edit_refuses_what_changes_nothing_or_is_no_text(tmp_path, change):
    with pytest.raises(ValueError):
        edited(tmp_path, b"a\n", change)


# -- whole files -------------------------------------------------------------

def test_a_new_file_is_written_as_given():
    assert new_bytes("run.sh", "a\nb \u2713\n") == "a\nb \u2713\n".encode("utf-8")
    assert new_bytes("x.txt", "a\r\nb") == b"a\r\nb"


def test_a_new_batch_file_gets_the_line_endings_cmd_needs():
    assert new_bytes("run.BAT", "a\nb\r\nc\n") == b"a\r\nb\r\nc\r\n"


def test_a_rewritten_file_keeps_its_form(tmp_path):
    old = load(write(tmp_path / "f.txt", b"\xef\xbb\xbfa\r\nb\r\n"))
    assert rewritten(old, "x\ny\r\nz\n") == b"\xef\xbb\xbfx\r\ny\r\nz\r\n"
    old = load(write(tmp_path / "g.txt", b"a\n"))
    assert rewritten(old, "x\r\ny") == b"x\ny"


# -- the disk ----------------------------------------------------------------

def test_write_atomic_replaces_the_content_and_leaves_nothing_behind(tmp_path):
    path = write(tmp_path / "f.txt", b"old")
    write_atomic(path, b"new")
    assert path.read_bytes() == b"new"
    assert [p.name for p in tmp_path.iterdir()] == ["f.txt"]


def test_write_atomic_keeps_the_old_file_when_the_write_fails(tmp_path, monkeypatch):
    path = write(tmp_path / "f.txt", b"old")

    def full(*_args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(text_files.os, "fsync", full)
    with pytest.raises(OSError):
        write_atomic(path, b"new")
    assert path.read_bytes() == b"old"
    assert [p.name for p in tmp_path.iterdir()] == ["f.txt"]


def test_write_atomic_refuses_a_read_only_file(tmp_path):
    path = write(tmp_path / "f.txt", b"old")
    os.chmod(path, stat.S_IREAD)
    try:
        with pytest.raises(PermissionError, match="read-only"):
            write_atomic(path, b"new")
        assert path.read_bytes() == b"old"
        assert len(list(tmp_path.iterdir())) == 1
    finally:
        os.chmod(path, stat.S_IREAD | stat.S_IWRITE)


def test_write_atomic_reaches_every_name_of_a_hard_linked_file(tmp_path):
    path = write(tmp_path / "f.txt", b"old")
    os.link(path, tmp_path / "g.txt")
    write_atomic(path, b"new")
    assert (tmp_path / "g.txt").read_bytes() == b"new"


@pytest.mark.skipif(sys.platform != "win32", reason="alternate data streams are a Windows thing")
def test_write_atomic_keeps_what_windows_stores_beside_the_content(tmp_path):
    path = write(tmp_path / "f.txt", b"old")
    with open(f"{path}:note", "wb") as stream:
        stream.write(b"kept")
    created = os.stat(path).st_ctime_ns
    write_atomic(path, b"new")
    with open(f"{path}:note", "rb") as stream:
        assert stream.read() == b"kept"
    assert os.stat(path).st_ctime_ns == created


@pytest.mark.skipif(sys.platform != "win32", reason="Windows locks open files")
def test_write_atomic_says_when_another_program_has_the_file(tmp_path):
    import ctypes
    path = write(tmp_path / "f.txt", b"old")
    # Open for reading, sharing nothing: what Word or Excel does.
    handle = ctypes.windll.kernel32.CreateFileW(str(path), 0x80000000, 0, None, 3, 0, None)
    try:
        with pytest.raises(OSError) as error:
            write_atomic(path, b"new")
        assert "another program" in explain(error.value, path)
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)
    assert path.read_bytes() == b"old"
    assert len(list(tmp_path.iterdir())) == 1


def test_write_new_never_overwrites(tmp_path):
    path = tmp_path / "f.txt"
    write_new(path, b"one")
    with pytest.raises(FileExistsError):
        write_new(path, b"two")
    assert path.read_bytes() == b"one"
    assert len(list(tmp_path.iterdir())) == 1
