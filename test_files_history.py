"""files_history.py: nothing is lost, and every change goes back."""

import json
import os
import sys

import pytest

import files_history
import text_files
from files_history import Journal, NotUndone
from files_policy import Places
from files_walk import is_link
from test_files_policy import link


@pytest.fixture
def pc(tmp_path):
    (tmp_path / "home").mkdir()
    (tmp_path / "work").mkdir()
    return tmp_path / "work", Journal(Places.of(home=tmp_path / "home"))


def tree(folder):
    """Every file with its bytes, every folder with None."""
    return {str(p.relative_to(folder)).replace("\\", "/"): p.read_bytes() if p.is_file() else None
            for p in sorted(folder.rglob("*"))}


def fill(folder):
    (folder / "d/e").mkdir(parents=True)
    (folder / "a.txt").write_bytes(b"one\r\n")
    (folder / "d/b.txt").write_bytes(b"two\n")
    (folder / "d/e/c.bin").write_bytes(b"\0\1\2")
    return tree(folder)


CHANGES = {
    "create": lambda j, w: j.create(w / "x/y/new.txt", b"new"),
    "replace": lambda j, w: j.replace(w / "a.txt", b"one\r\n", b"1"),
    "make a folder": lambda j, w: j.make_folder(w / "p/q/r"),
    "move a file": lambda j, w: j.move(w / "a.txt", w / "z/b.txt"),
    "rename a folder": lambda j, w: j.move(w / "d", w / "D2"),
    "copy a file": lambda j, w: j.copy(w / "a.txt", w / "copy.txt"),
    "copy a folder": lambda j, w: j.copy(w / "d", w / "d copy"),
    "delete a file": lambda j, w: j.delete(w / "a.txt"),
    "delete a folder": lambda j, w: j.delete(w / "d"),
}


@pytest.mark.parametrize("name", CHANGES)
def test_every_change_goes_back_and_forth(pc, name):
    work, journal = pc
    before = fill(work)
    change = CHANGES[name](journal, work)
    after = tree(work)
    assert after != before
    back = journal.undo(change)
    assert tree(work) == before
    # An undo is a change like any other, so it can be undone too.
    journal.undo(back)
    assert tree(work) == after
    with pytest.raises(NotUndone, match="already"):
        journal.undo(change)


def test_the_list_says_what_happened_newest_first(pc):
    work, journal = pc
    fill(work)
    first = journal.replace(work / "a.txt", b"one\r\n", b"1")
    second = journal.delete(work / "d")
    listed = journal.listed()
    assert [item["id"] for item in listed] == [second, first]
    assert "Deleted" in listed[0]["what"] and listed[0]["path"].endswith("work/d")
    assert "\\" not in json.dumps(listed)
    assert all(item["undo"] for item in listed)
    journal.undo(second)
    assert [item["undo"] for item in journal.listed()] == [True, False, True]
    assert [item["back"] for item in journal.listed()] == [True, False, False]
    assert len(journal.listed(limit=1)) == 1


# -- what an undo must not do ------------------------------------------------

def test_undo_does_not_overwrite_later_work(pc):
    work, journal = pc
    fill(work)
    change = journal.replace(work / "a.txt", b"one\r\n", b"1")
    (work / "a.txt").write_bytes(b"mine")
    with pytest.raises(NotUndone, match="changed after"):
        journal.undo(change)
    assert (work / "a.txt").read_bytes() == b"mine"


def test_undo_does_not_remove_a_created_file_somebody_worked_on(pc):
    work, journal = pc
    created = journal.create(work / "n.txt", b"n")
    copied = (fill(work), journal.copy(work / "d", work / "d2"))[1]
    made = journal.make_folder(work / "m")
    (work / "n.txt").write_bytes(b"more")
    (work / "d2/own.txt").write_bytes(b"own")
    (work / "m/own.txt").write_bytes(b"own")
    for change in (created, copied, made):
        with pytest.raises(NotUndone):
            journal.undo(change)
    assert (work / "d2/own.txt").exists() and (work / "m/own.txt").exists()


def test_undo_does_not_put_a_deleted_thing_over_a_new_one(pc):
    work, journal = pc
    fill(work)
    change = journal.delete(work / "a.txt")
    (work / "a.txt").write_bytes(b"new one")
    with pytest.raises(NotUndone, match="something"):
        journal.undo(change)
    assert (work / "a.txt").read_bytes() == b"new one"
    os.unlink(work / "a.txt")
    journal.undo(change)
    assert (work / "a.txt").read_bytes() == b"one\r\n"


@pytest.mark.parametrize("bad", ["", None, 5, "nope", "../../x", "20260101-000000-abcd", ".."])
def test_undo_needs_an_id_from_the_list(pc, bad):
    with pytest.raises(NotUndone, match="list_changes"):
        pc[1].undo(bad)


# -- changes that must not happen --------------------------------------------

def test_a_file_that_changed_meanwhile_is_not_replaced(pc):
    work, journal = pc
    (work / "a.txt").write_bytes(b"theirs")
    with pytest.raises(ValueError, match="changed"):
        journal.replace(work / "a.txt", b"what was read", b"new")
    assert (work / "a.txt").read_bytes() == b"theirs"
    assert journal.listed() == []


def test_nothing_is_overwritten(pc):
    work, journal = pc
    before = fill(work)
    for change in (lambda: journal.create(work / "a.txt", b"x"), lambda: journal.move(work / "a.txt", work / "d/b.txt"),
                   lambda: journal.copy(work / "a.txt", work / "d/b.txt"), lambda: journal.copy(work / "d", work / "a.txt"),
                   lambda: journal.move(work / "d", work / "a.txt")):
        with pytest.raises(FileExistsError):
            change()
    assert tree(work) == before
    assert journal.listed() == []


def test_a_folder_does_not_go_into_itself(pc):
    work, journal = pc
    before = fill(work)
    for change in (journal.move, journal.copy):
        with pytest.raises(ValueError, match="itself"):
            change(work / "d", work / "d/e/x")
    assert tree(work) == before


def test_a_failed_write_leaves_everything_as_it_was(pc, monkeypatch):
    work, journal = pc
    before = fill(work)

    def broken(*_args, **_kwargs):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(text_files, "write_atomic", broken)
    monkeypatch.setattr(text_files, "write_new", broken)
    monkeypatch.setattr(files_history, "_copy_file", broken)
    for change in (lambda: journal.create(work / "x/y/n.txt", b"x"), lambda: journal.replace(work / "a.txt", b"one\r\n", b"x"),
                   lambda: journal.copy(work / "d", work / "n/d2")):
        with pytest.raises(OSError):
            change()
    assert tree(work) == before
    assert journal.listed() == []


def test_a_half_written_file_is_put_back(pc, monkeypatch):
    work, journal = pc
    fill(work)

    def half(path, _data):
        path = str(path)
        with open(path, "wb") as file:
            file.write(b"ha")
        raise OSError(5, "I/O error")

    monkeypatch.setattr(text_files, "write_atomic", half)
    with pytest.raises(OSError):
        journal.replace(work / "a.txt", b"one\r\n", b"half of this")
    assert (work / "a.txt").read_bytes() == b"one\r\n"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows locks open files")
def test_a_file_in_use_is_neither_moved_nor_deleted(pc):
    import ctypes
    work, journal = pc
    before = fill(work)
    handle = ctypes.windll.kernel32.CreateFileW(str(work / "d/b.txt"), 0x80000000, 1, None, 3, 0, None)
    try:
        for change in (lambda: journal.delete(work / "d/b.txt"), lambda: journal.delete(work / "d"),
                       lambda: journal.move(work / "d", work / "d2")):
            with pytest.raises(OSError):
                change()
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)
    assert tree(work) == before
    assert journal.listed() == []


# -- links -------------------------------------------------------------------

def test_deleting_a_link_leaves_what_it_leads_to(pc):
    work, journal = pc
    fill(work)
    link(work / "d", work / "way")
    change = journal.delete(work / "way")
    assert not os.path.lexists(work / "way") and (work / "d/b.txt").exists()
    journal.undo(change)
    assert is_link(work / "way") and (work / "way/b.txt").read_bytes() == b"two\n"


def test_a_copy_leaves_links_out_and_says_so(pc):
    work, journal = pc
    fill(work)
    link(work / "d/e", work / "d/way")
    change = journal.copy(work / "d", work / "d2")
    assert not os.path.lexists(work / "d2/way")
    assert journal.record(change)["left_out"] == ["way"]


# -- another drive -----------------------------------------------------------

@pytest.fixture
def two_drives(pc, monkeypatch):
    """`work/other` behaves like another drive: nothing can be renamed into or out of it."""
    work, journal = pc
    other = work / "other"
    other.mkdir()
    marker, rename = str(other), os.rename

    def drive(path):
        path = str(path)
        return "O" if path == marker or path.startswith(marker + os.sep) else "C"

    def guarded(source, target):
        if drive(source) != drive(target):
            raise OSError(18, "Invalid cross-device link")
        rename(source, target)

    monkeypatch.setattr(files_history.os, "rename", guarded)
    monkeypatch.setattr(files_history, "_drive_of", drive)
    monkeypatch.setattr(files_history, "_drive_root", lambda path: marker if drive(path) == "O" else str(work.parent))
    return work, other, journal


def test_a_move_to_another_drive_copies_checks_and_then_removes(two_drives):
    work, other, journal = two_drives
    fill(work)
    source = {k: v for k, v in tree(work / "d").items()}
    change = journal.move(work / "d", other / "x/d")
    assert tree(other / "x/d") == source and not (work / "d").exists()
    journal.undo(change)
    assert tree(work / "d") == source and not (other / "x").exists()


def test_a_bad_copy_is_noticed_and_the_original_stays(two_drives, monkeypatch):
    work, other, journal = two_drives
    before = fill(work)
    copy = files_history._copy_bytes

    def spoiled(source, target, deadline):
        copy(source, target, deadline)
        with open(target, "r+b") as file:
            file.write(b"X")

    monkeypatch.setattr(files_history, "_copy_bytes", spoiled)
    with pytest.raises(OSError, match="not the same"):
        journal.move(work / "d", other / "d")
    assert tree(work / "d") == {k[2:]: v for k, v in before.items() if k.startswith("d/")}
    assert list(other.iterdir()) == []


def test_a_copy_that_takes_too_long_leaves_nothing_behind(pc):
    work, journal = pc
    fill(work)
    with pytest.raises(TimeoutError, match="Nothing was changed"):
        journal.copy(work / "d", work / "x/d2", seconds=0)
    assert not (work / "x").exists() and journal.listed() == []


def test_a_deleted_thing_stays_on_its_drive(two_drives):
    work, other, journal = two_drives
    (other / "big.bin").write_bytes(b"big")
    change = journal.delete(other / "big.bin")
    kept = journal.record(change)["item"]
    assert kept.startswith(str(other)) and ".snapgent-history" in kept
    journal.undo(change)
    assert (other / "big.bin").read_bytes() == b"big"


# -- keeping and forgetting --------------------------------------------------

def test_old_changes_are_forgotten_new_ones_stay(pc, monkeypatch):
    work, journal = pc
    fill(work)
    old = journal.delete(work / "d")
    monkeypatch.setattr(files_history, "_now", lambda: files_history.time.time() + 31 * 86400)
    new = journal.delete(work / "a.txt")
    journal.forget_old()
    assert [item["id"] for item in journal.listed()] == [new]
    assert not os.path.exists(os.path.join(journal.store, old))


def test_emptying_removes_the_copies_and_nothing_else(pc):
    work, journal = pc
    fill(work)
    link(work / "a", work / "d/way") if (work / "a").mkdir() is None else None
    (work / "a/keep.txt").write_bytes(b"keep")
    os.chmod(work / "d/b.txt", 0o400)
    journal.delete(work / "d")
    journal.replace(work / "a.txt", b"one\r\n", b"1")
    assert journal.size() >= len(b"two\n") + 3 + 5
    journal.empty()
    assert journal.listed() == [] and journal.size() == 0
    assert (work / "a/keep.txt").read_bytes() == b"keep" and (work / "a.txt").read_bytes() == b"1"


def test_emptying_refuses_an_item_outside_the_store(pc):
    work, journal = pc
    before = fill(work)
    change = journal.delete(work / "a.txt")
    path = os.path.join(journal.store, change, "record.json")
    with open(path, encoding="utf-8") as file:
        record = json.load(file)
    record["item"] = str(work / "d")
    with open(path, "w", encoding="utf-8") as file:
        json.dump(record, file)
    journal.empty()
    assert {k: v for k, v in tree(work).items()} == {k: v for k, v in before.items() if k != "a.txt"}


# -- a crash in the middle ---------------------------------------------------

@pytest.mark.parametrize("name", CHANGES)
def test_a_crash_before_the_change_leaves_no_trace_in_the_list(pc, monkeypatch, name):
    work, journal = pc
    before = fill(work)

    class Crash(BaseException):
        pass

    def crash(*_args, **_kwargs):
        raise Crash()

    with monkeypatch.context() as patched:
        patched.setattr(Journal, "_do", crash)
        with pytest.raises(Crash):
            CHANGES[name](journal, work)
    journal.tidy()
    assert journal.listed() == []
    assert tree(work) == before


@pytest.mark.parametrize("name", CHANGES)
def test_a_crash_right_after_the_change_can_still_be_undone(pc, monkeypatch, name):
    work, journal = pc
    before = fill(work)

    class Crash(BaseException):
        pass

    with monkeypatch.context() as patched:
        patched.setattr(Journal, "_finish", lambda *_a, **_k: (_ for _ in ()).throw(Crash()))
        with pytest.raises(Crash):
            CHANGES[name](journal, work)
    journal.tidy()
    [item] = journal.listed()
    journal.undo(item["id"])
    assert tree(work) == before


def test_a_change_another_running_process_is_making_is_left_alone(pc, monkeypatch):
    work, journal = pc
    monkeypatch.setattr(files_history, "_alive", lambda pid: pid == 4242)
    record = journal._new("create", str(work / "a.txt"), after="x")
    for pid, age, left in ((4242, 0, True), (4243, 0, False), (4242, 3600, False)):
        journal._save({**record, "pid": pid, "at": record["at"] - age})
        journal.tidy()
        assert (journal._load(record["id"]) is not None) == left
        os.makedirs(journal._folder(record["id"]), exist_ok=True)


def test_this_process_is_alive_and_a_made_up_one_is_not():
    assert files_history._alive(os.getpid()) and not files_history._alive(2 ** 22 + 1)
