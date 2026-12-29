"""files_mcp.py: the "My files" tools, called as the bridge calls them."""

import json
import os
import re
import subprocess
import sys
import time

import pytest

import files_mcp
from files_mcp import FilesServer, PAGE_CHARS, PAGE_LINES, TOOLS
from files_policy import Places
from test_files_policy import WINDOWS, link


class PC:
    """A small computer and the server on it."""

    def __init__(self, tmp_path):
        self.root = tmp_path / "pc"
        for folder in ("home/Documents", "home/work", "home/AppData/Local/App", "home/AppData/Roaming", "home/system", "home/closed"):
            (self.root / folder).mkdir(parents=True)
        self.places = Places.of(
            home=self.root / "home", system=[self.root / "home/system"], app_data=[self.root / "home/AppData"],
            known={"Documents": self.root / "home/Documents"}, protected=[self.root / "home/closed"])
        self.work = self.root / "home/work"
        self.server = FilesServer(self.places)

    def at(self, name):
        return str(self.work / name).replace("\\", "/")

    def put(self, name, data):
        path = self.work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return self.at(name)

    def __call__(self, tool, approved=(), user=False, **arguments):
        for name in ("path", "source", "destination", "cwd"):
            if name in arguments and isinstance(arguments[name], str) and not re.match(r"~|/|[A-Za-z]:", arguments[name]):
                arguments[name] = self.at(arguments[name])
        meta = {"snapgent/approved": [os.path.realpath(self.work / name) for name in approved]}
        if user:
            meta["snapgent/user"] = True
        return self.server.call(tool, arguments, meta)

    def refused(self, tool, **arguments):
        with pytest.raises(Exception) as caught:
            self(tool, **arguments)
        return files_mcp.told(caught.value)


@pytest.fixture
def pc(tmp_path):
    return PC(tmp_path)


def version(text):
    return re.search(r"[Vv]ersion ([0-9a-f]{12})", text).group(1)


def body(text):
    return text.split("\n---\n", 1)[1]


# -- reading -----------------------------------------------------------------

def test_a_whole_file_is_read_with_its_version(pc):
    path = pc.put("a.txt", "één\r\ntwo\r\n".encode())
    text = pc("read_file", path="a.txt")
    head = text.split("\n---\n")[0]
    assert path in head and "lines 1-2 of 2" in head and "whole file" in head and "CRLF" in head
    assert body(text) == "één\ntwo\n"
    assert version(text)


def test_a_part_of_a_file_never_gives_a_version(pc):
    pc.put("long.txt", "".join(f"line {n}\n" for n in range(1, PAGE_LINES + 101)).encode())
    first = pc("read_file", path="long.txt")
    assert f"lines 1-{PAGE_LINES} of {PAGE_LINES + 100}" in first and f"start_line {PAGE_LINES + 1}" in first
    assert not re.search(r"[Vv]ersion [0-9a-f]{12}", first)
    assert body(first).splitlines()[-1] == f"line {PAGE_LINES}"
    last = pc("read_file", path="long.txt", start_line=PAGE_LINES + 1)
    assert body(last).splitlines() == [f"line {n}" for n in range(PAGE_LINES + 1, PAGE_LINES + 101)]
    assert not re.search(r"[Vv]ersion [0-9a-f]{12}", last)
    some = pc("read_file", path="long.txt", start_line=3, end_line=4)
    assert body(some) == "line 3\nline 4\n"


def test_no_answer_is_longer_than_a_chat_takes(pc):
    pc.put("wide.txt", ("x" * 999 + "\n").encode() * 400)
    text = pc("read_file", path="wide.txt")
    assert len(text) <= PAGE_CHARS + 1000 and "of 400" in text and "start_line" in text
    shown = len(body(text).splitlines())
    assert body(text) == ("x" * 999 + "\n") * shown
    pc.put("one-line.json", b"[" + b"1," * PAGE_CHARS + b"1]")
    text = pc("read_file", path="one-line.json")
    assert len(text) <= PAGE_CHARS + 1000 and "too long" in text and not re.search(r"[Vv]ersion [0-9a-f]{12}", text)


def test_an_empty_file_and_a_missing_last_newline_are_said(pc):
    pc.put("empty.txt", b"")
    assert "empty" in pc("read_file", path="empty.txt") and version(pc("read_file", path="empty.txt"))
    pc.put("bare.txt", b"a\nb")
    text = pc("read_file", path="bare.txt")
    assert body(text) == "a\nb" and "no newline at the end" in text


def test_lines_are_split_where_an_editor_splits_them(pc):
    pc.put("odd.txt", "a\u2028b\x0cc\n2\n".encode())
    assert "of 2" in pc("read_file", path="odd.txt")
    assert body(pc("read_file", path="odd.txt", start_line=2)) == "2\n"


@pytest.mark.parametrize("start, end", [(0, None), (5, 4), (99, None), ("x", None), (True, None)])
def test_impossible_lines_are_refused(pc, start, end):
    pc.put("a.txt", b"1\n2\n")
    assert "line" in pc.refused("read_file", path="a.txt", start_line=start, **({} if end is None else {"end_line": end}))


def test_what_is_not_a_text_file_is_said_plainly(pc):
    pc.put("a.bin", b"\0\1\2")
    assert "not a text file" in pc.refused("read_file", path="a.bin") and pc.at("a.bin") in pc.refused("read_file", path="a.bin")
    assert "list_dir" in pc.refused("read_file", path=pc.at(""))


def test_a_wrong_name_gets_the_right_one(pc):
    pc.put("Laporan 2026.txt", b"x")
    message = pc.refused("read_file", path="laporan-2026.txt")
    assert "Not found" in message and "Laporan 2026.txt" in message
    assert pc.at("") .rstrip("/") in pc.refused("read_file", path="no/such/folder/a.txt")


def test_several_files_share_one_answer(pc):
    small, large = pc.put("s.txt", b"small\n"), pc.put("l.txt", b"y" * 999 + b"\n" + (b"z" * 999 + b"\n") * 300)
    text = pc("read_files", paths=[small, pc.at("missing.txt"), large, large])
    assert len(text) <= PAGE_CHARS + 3000
    assert "small\n" in text and "Not found" in text and text.count(version(text)) == 1
    assert "read_file" in text  # what did not fit is named
    assert "paths" in pc.refused("read_files", paths=[]) and "paths" in pc.refused("read_files", paths="a.txt")


# -- lists -------------------------------------------------------------------

def test_a_folder_is_listed_in_pages(pc):
    for n in range(files_mcp.PAGE_ITEMS + 5):
        pc.put(f"many/f{n:04}.txt", b"12345")
    pc.put("many/sub/x.txt", b"")
    first = pc("list_dir", path="many")
    assert "sub/" in first.splitlines()[1] and "f0000.txt" in first and "5 bytes" in first
    assert f"of {files_mcp.PAGE_ITEMS + 6}" in first and "start" in first
    rest = pc("list_dir", path="many", start=files_mcp.PAGE_ITEMS + 1)
    assert "f0304.txt" in rest and "f0000.txt" not in rest
    names = [line for text in (first, rest) for line in text.splitlines() if ".txt" in line and "/f" not in line]
    assert len(names) == files_mcp.PAGE_ITEMS + 5
    assert "empty" in pc("list_dir", path=pc.at("many/sub/../../../Documents"))


def test_links_are_shown_as_links_and_not_walked(pc):
    pc.put("real/deep.txt", b"needle")
    link(pc.work / "real", pc.work / "shortcut")
    assert "link to" in pc("list_dir", path=pc.at(""))
    assert pc("list_tree", path=pc.at("")).count("deep.txt") == 1
    assert pc("find_files", path=pc.at(""), pattern="deep*").count("deep.txt") == 1
    assert pc("search_files", path=pc.at(""), query="needle").count("deep.txt") == 1


def test_a_tree_is_cut_at_the_far_end_and_says_so(pc):
    pc.put("z-near.txt", b"")
    for n in range(files_mcp.PAGE_ITEMS + 50):
        pc.put(f"a/b/f{n}.txt", b"")
    pc.put("node_modules/x/y.js", b"")
    text = pc("list_tree", path=pc.at(""), depth=5)
    assert "z-near.txt" in text and "not shown" in text and "y.js" not in text
    assert len(text.splitlines()) <= files_mcp.PAGE_ITEMS + 5
    assert "b/" not in pc("list_tree", path=pc.at(""), depth=1)


def test_files_are_found_by_name(pc):
    pc.put("x/CV Budi.docx", b"1")
    pc.put("x/other.txt", b"1")
    pc.put(".git/cv.txt", b"1")
    assert "CV Budi.docx" in pc("find_files", path="~", pattern="cv")
    assert "cv.txt" not in pc("find_files", path="~", pattern="cv")
    assert "CV Budi.docx" in pc("find_files", path="~", pattern="*.DOCX")
    assert "CV Budi.docx" in pc("find_files", path="~", pattern="x/*.docx")
    assert "Nothing" in pc("find_files", path="~", pattern="nope")
    assert "pattern" in pc.refused("find_files", path="~", pattern=" ")


def test_a_search_names_the_links_it_did_not_follow(pc):
    film = pc.root / "home/Documents/moved/film.txt"
    film.parent.mkdir()
    film.write_bytes(b"needle")
    pc.put("inside/a.txt", b"needle")
    link(film.parent, pc.work / "Videos")
    link(film.parent, pc.work / "Videos too")
    link(pc.work / "inside", pc.work / "again")
    link(pc.root / "home/closed", pc.work / "shut")
    for tool, more in (("find_files", {"pattern": "film*"}), ("search_files", {"query": "needle"})):
        text = pc(tool, path=str(pc.work), **more)
        assert "film.txt" not in text
        # Only what this search cannot have seen, and once: "again" leads to a folder it went through.
        note = [line for line in text.splitlines() if line.startswith("Not searched")]
        assert len(note) == 1 and "work/Videos (leads to" in note[0] and "Documents/moved" in note[0], text
        assert not any(word in note[0] for word in ("again", "shut", "too")), text
        assert "film.txt" in pc(tool, path="Videos", **more)
        assert "Not searched" not in pc(tool, path="inside", **more)


def test_a_search_stays_out_of_the_dot_folders_of_programs(pc):
    (pc.root / "home/.tool").mkdir()
    (pc.root / "home/.tool/log.txt").write_bytes(b"needle")
    pc.put(".notes/log.txt", b"needle")
    text = pc("search_files", path="~", query="needle")
    assert ".notes/log.txt" in text and ".tool" not in text and "data folders of programs" in text
    assert "log.txt" in pc("find_files", path=str(pc.root / "home/.tool"), pattern="log")


def test_text_is_found_with_its_line(pc):
    pc.put("a.txt", "x\r\nGrüße Budi\r\n".encode("cp1252"))
    pc.put("b.md", "Budi\n".encode())
    pc.put("c.bin", b"\0Budi")
    text = pc("search_files", path="~", query="budi")
    assert f"{pc.at('a.txt')}:2: Grüße Budi" in text and "b.md:1" in text and "c.bin" not in text
    assert "b.md" not in pc("search_files", path="~", query="budi", pattern="*.txt")
    assert "Nothing" in pc("search_files", path="~", query="budi", case_sensitive=True)
    assert "a.txt:2" in pc("search_files", path="a.txt", query="Budi")
    assert "not a text file" in pc.refused("search_files", path="c.bin", query="Budi")


def test_a_search_leaves_secrets_and_programs_alone_and_says_so(pc):
    pc.put("ok.txt", b"needle")
    pc.put(".env", b"needle")
    (pc.root / "home/AppData/Local/App/log.txt").write_bytes(b"needle")
    (pc.root / "home/closed/data.txt").write_bytes(b"needle")
    text = pc("search_files", path="~", query="needle")
    assert "ok.txt" in text and ".env:" not in text and "log.txt" not in text and "data.txt" not in text
    assert "1 file that may hold secrets" in text and "AppData" in text
    names = pc("find_files", path="~", pattern="*.txt")
    assert "ok.txt" in names and "data.txt" not in names and "closed" not in names


def test_a_search_ends_in_time_and_says_so(pc, monkeypatch):
    for n in range(50):
        pc.put(f"f{n}.txt", b"needle")
    monkeypatch.setattr(files_mcp, "SEARCH_SECONDS", 0.0)
    for text in (pc("search_files", path="~", query="needle"), pc("find_files", path="~", pattern="f")):
        assert "Stopped" in text and "smaller folder" in text


def test_a_long_result_list_is_cut_and_says_so(pc):
    pc.put("a.txt", b"needle\n" * 1000)
    text = pc("search_files", path="~", query="needle")
    assert text.count(": needle") == files_mcp.MAX_FOUND and "more" in text


def test_places_are_the_folders_of_the_user_and_the_drives(pc):
    text = pc("list_places")
    assert "Documents" in text and "home" in text and "free" in text and "\\" not in text


def test_info_about_a_file_and_a_folder(pc):
    pc.put("d/a.txt", b"12345")
    text = pc("get_file_info", path="d/a.txt")
    assert "5 bytes" in text and re.search(r"20\d\d-\d\d-\d\d \d\d:\d\d", text)
    assert "1 file" in pc("get_file_info", path="d")


# -- changing ----------------------------------------------------------------

def test_a_new_file(pc):
    text = pc("create_file", path="new/a.txt", content="satu\ndua é\n")
    assert (pc.work / "new/a.txt").read_bytes() == "satu\ndua é\n".encode()
    assert version(text) and "undo_change" in text
    message = pc.refused("create_file", path="new/a.txt", content="x")
    assert "already" in message and "edit_file" in message
    assert (pc.work / "new/a.txt").read_bytes() == "satu\ndua é\n".encode()


def test_an_edit_changes_nothing_else(pc):
    pc.put("a.txt", b"\xef\xbb\xbfone\r\ntwo\r\nthree\n")
    pc("edit_file", path="a.txt", old_text="two\nthree", new_text="2\n3")
    assert (pc.work / "a.txt").read_bytes() == b"\xef\xbb\xbfone\r\n2\r\n3\n"
    pc("apply_patch", path="a.txt", edits=[{"old_text": "one", "new_text": "1"}, {"old_text": "3", "new_text": "drei"}])
    assert (pc.work / "a.txt").read_bytes() == b"\xef\xbb\xbf1\r\n2\r\ndrei\n"
    for wrong in ({"old_text": "nope", "new_text": "x"}, {"old_text": "", "new_text": "x"}):
        assert pc.refused("edit_file", path="a.txt", **wrong)
    assert pc.refused("apply_patch", path="a.txt", edits=[{"old_text": "1", "new_text": "x"}, {"old_text": "nope", "new_text": ""}])
    assert (pc.work / "a.txt").read_bytes() == b"\xef\xbb\xbf1\r\n2\r\ndrei\n"


TEN_LINES = "".join(f"line number {n}\n" for n in range(10))


@pytest.mark.parametrize("tool, more", [
    ("edit_file", {"old_text": TEN_LINES, "new_text": "gone\n"}),
    ("edit_file", {"old_text": TEN_LINES, "new_text": ""}),
    ("edit_file", {"old_text": "line number", "new_text": "", "replace_all": True}),
    ("apply_patch", {"edits": [{"old_text": f"line number {n}\n", "new_text": "x\n"} for n in range(10)]}),
])
def test_an_edit_that_leaves_nothing_of_the_file_asks_like_replacing_it(pc, tool, more):
    pc.put("a.txt", TEN_LINES.encode())
    verdict = judged(pc, tool, path="a.txt", **more)
    assert (verdict.level, verdict.category) == ("ask", "destructive_tool") and "Replace everything" in verdict.reason
    assert "approv" in pc.refused(tool, path="a.txt", **more)
    assert (pc.work / "a.txt").read_bytes() == TEN_LINES.encode()
    pc(tool, path="a.txt", approved=["a.txt"], **more)
    assert (pc.work / "a.txt").read_bytes() != TEN_LINES.encode()


@pytest.mark.parametrize("text, more", [
    (TEN_LINES, {"old_text": TEN_LINES, "new_text": TEN_LINES.replace("number 4", "number four")}),  # the whole file as context
    (TEN_LINES, {"old_text": "number", "new_text": "no.", "replace_all": True}),
    (TEN_LINES, {"old_text": TEN_LINES[:80], "new_text": ""}),
    (TEN_LINES, {"old_text": TEN_LINES, "new_text": TEN_LINES.replace("number 0", "first").replace("number 9", "last")}),
    ("1.2.3\n", {"old_text": "1.2.3", "new_text": "1.2.4"}),
])
def test_an_ordinary_edit_never_asks(pc, text, more):
    pc.put("a.txt", text.encode())
    assert judged(pc, "edit_file", path="a.txt", **more).level == "ok"
    pc("edit_file", path="a.txt", **more)


def test_overwriting_needs_the_version_and_the_users_ok(pc):
    pc.put("a.txt", b"one\r\ntwo\r\n")
    seen = version(pc("read_file", path="a.txt"))
    assert "approv" in pc.refused("write_file", path="a.txt", content="x\n", version=seen)
    assert "read_file" in pc.refused("write_file", path="a.txt", content="x\n", approved=["a.txt"])
    assert (pc.work / "a.txt").read_bytes() == b"one\r\ntwo\r\n"
    text = pc("write_file", path="a.txt", content="x\ny\n", version=seen, approved=["a.txt"])
    assert (pc.work / "a.txt").read_bytes() == b"x\r\ny\r\n"
    # The answer carries the new version, so the next change needs no new read.
    pc("write_file", path="a.txt", content="z\n", version=version(text), approved=["a.txt"])
    assert "changed since" in pc.refused("write_file", path="a.txt", content="q\n", version=seen, approved=["a.txt"])
    assert (pc.work / "a.txt").read_bytes() == b"z\r\n"


def test_write_file_makes_a_new_file_too(pc):
    pc("write_file", path="new.txt", content="x")
    assert (pc.work / "new.txt").read_bytes() == b"x"


def test_what_the_bridge_blacked_out_is_never_written_back(pc):
    pc.put("a.txt", b"key=sk-ant-0123456789abcdef0123\nname=x\n")
    seen = version(pc("read_file", path="a.txt"))
    message = pc.refused("write_file", path="a.txt", version=seen, approved=["a.txt"], content="key=[REDACTED_ANTHROPIC_KEY]\nname=y\n")
    assert "REDACTED" in message and "edit_file" in message
    assert "REDACTED" in pc.refused("edit_file", path="a.txt", old_text="name=x", new_text="copy=[REDACTED_API_KEY]")
    assert "REDACTED" in pc.refused("create_file", path="b.txt", content="[REDACTED_API_KEY]")
    pc.put("doc.txt", b"[REDACTED_API_KEY] is what you see\n")
    pc("edit_file", path="doc.txt", old_text="[REDACTED_API_KEY] is", new_text="[REDACTED_API_KEY] was")


def test_folders_move_and_copy(pc):
    pc("create_directory", path="p/q")
    assert "already" in pc("create_directory", path="p/q")
    pc.put("p/q/a.txt", b"1")
    pc("copy_file", source="p", destination="p2")
    pc("move_file", source="p", destination="r/p")
    assert (pc.work / "r/p/q/a.txt").read_bytes() == b"1" == (pc.work / "p2/q/a.txt").read_bytes()
    assert not (pc.work / "p").exists()
    message = pc.refused("move_file", source="p2/q/a.txt", destination="r")
    assert pc.at("r/a.txt") in message  # a folder as the destination: the full new name is offered


def test_delete_asks_and_comes_back(pc):
    pc.put("d/a.txt", b"1")
    assert "approv" in pc.refused("delete_file", path="d")
    assert (pc.work / "d/a.txt").exists()
    text = pc("delete_file", path="d", approved=["d"])
    assert not (pc.work / "d").exists()
    change = re.search(r'undo_change[^"]*"([^"]+)"', text).group(1)
    assert "Deleted" in pc("list_changes") and change in pc("list_changes")
    pc("undo_change", id=change)
    assert (pc.work / "d/a.txt").read_bytes() == b"1"


def test_an_approval_counts_for_its_own_path_only(pc):
    pc.put("a.txt", b"1"), pc.put("b.txt", b"1")
    assert "approv" in pc.refused("delete_file", path="b.txt", approved=["a.txt"])
    assert (pc.work / "b.txt").exists()


def test_undo_of_a_new_file_deletes_so_it_asks(pc):
    pc("create_file", path="a.txt", content="x")
    change = json.loads(pc("file_changes", user=True))["changes"][0]["id"]
    assert "approv" in pc.refused("undo_change", id=change)
    pc("undo_change", id=change, approved=["a.txt"])
    assert not (pc.work / "a.txt").exists()
    assert "list_changes" in pc.refused("undo_change", id="../../x")


# -- asking first ------------------------------------------------------------

def judged(pc, tool, **arguments):
    arguments = {k: pc.at(v) if k in ("path", "source", "destination") else v for k, v in arguments.items()}
    return pc.server.judge(tool, arguments)


def test_the_user_is_asked_only_about_calls_that_can_work(pc):
    pc.put("a.txt", b"1\n"), pc.put("b.txt", b"1\n"), pc.put(".env", b"K=1\n")
    assert judged(pc, "read_file", path="a.txt").level == "ok"
    verdict = judged(pc, "delete_file", path="a.txt")
    assert verdict.level == "ask" and pc.at("a.txt") in verdict.reason and verdict.paths == (os.path.realpath(pc.work / "a.txt"),)
    seen = version(pc("read_file", path="a.txt"))
    assert judged(pc, "write_file", path="a.txt", content="x", version=seen).level == "ask"
    for tool, arguments, word in (
        ("delete_file", {"path": "gone.txt"}, "Not found"), ("read_file", {"path": "gone/.env"}, "Not found"),
        ("write_file", {"path": "a.txt", "content": "x"}, "version"),
        ("write_file", {"path": "a.txt", "content": "x", "version": "0" * 12}, "changed since"),
        ("write_file", {"path": "a.txt", "content": "[REDACTED_API_KEY]", "version": seen}, "REDACTED"),
        ("copy_file", {"source": ".env", "destination": "b.txt"}, "already"),
        ("delete_file", {"path": "../closed"}, "protected"), ("format_disk", {}, "Unknown tool"),
    ):
        with pytest.raises(Exception, match=word):
            judged(pc, tool, **arguments)


def test_an_error_never_tells_what_stands_in_a_secret_file(pc):
    pc.put(".env", b"API_KEY=abc\n")
    told = {pc.refused("edit_file", path=".env", old_text=guess, new_text="x") for guess in ("API_KEY=abc", "API_KEY=abd", "zzz")}
    told |= {pc.refused("write_file", path=".env", content="x", version=v).split(", now")[0] for v in ("0" * 12, "1" * 12)}
    assert all("approv" in message and "abc" not in message for message in told)
    assert len({pc.refused("edit_file", path=".env", old_text=guess, new_text="x") for guess in ("API_KEY=abc", "zzz")}) == 1
    pc("edit_file", path=".env", old_text="abc", new_text="def", approved=[".env"])
    assert (pc.work / ".env").read_bytes() == b"API_KEY=def\n"


def test_a_name_changes_its_case(pc):
    pc.put("Notes/a.txt", b"1")
    pc("move_file", source="Notes", destination="notes")
    assert os.listdir(pc.work) == ["notes"]


def test_a_move_never_lands_on_something(pc):
    pc.put("a.txt", b"1"), pc.put("b.txt", b"2")
    for tool in ("move_file", "copy_file"):
        assert "already" in pc.refused(tool, source="a.txt", destination="b.txt")
    assert (pc.work / "a.txt").read_bytes() == b"1" and (pc.work / "b.txt").read_bytes() == b"2"


def test_a_shell_command_always_asks_and_runs_after_approval(pc):
    assert "approv" in pc.refused("run_command", command="echo should-not-run", cwd=".")
    assert not (pc.work / "created.txt").exists()
    result = pc("run_command", approved=["."], cwd=".", command="echo made > created.txt")
    assert "Exit code: 0" in result and (pc.work / "created.txt").read_text(encoding="utf-8").strip() == "made"
    output = pc("run_command", approved=["."], cwd=".", command="echo hello-cmd")
    assert "Exit code: 0" in output and "hello-cmd" in output


def test_a_command_runs_in_the_home_folder_when_no_cwd_is_given(pc):
    home = os.path.realpath(pc.root / "home")
    result = pc.server.call("run_command", {"command": "echo home-cmd"}, {"snapgent/approved": [home]})
    assert "Exit code: 0" in result and "home-cmd" in result and "home" in result


def test_a_command_that_takes_too_long_is_stopped(pc):
    command = "ping -n 10 127.0.0.1 > nul" if os.name == "nt" else "sleep 10"
    started = time.monotonic()
    result = pc("run_command", approved=["."], cwd=".", command=command, timeout_seconds=1)
    assert "Timed out after 1 seconds" in result and time.monotonic() - started < 8


def test_a_command_with_too_much_output_is_cut(pc):
    python = f'"{sys.executable}"'
    command = f"{python} -c \"print('A' * 50000)\"" if os.name == "nt" else f"{python} -c 'print(\"A\" * 50000)'"
    result = pc("run_command", approved=["."], cwd=".", command=command)
    assert "Output was cut after 40,000 characters" in result and len(result) < 50000
    assert any(len(line) >= 5000 and set(line) == {"A"} for line in result.split("\n"))


def test_a_command_in_a_closed_place_stays_closed(pc):
    for folder in ("home/closed", "home/system"):
        path = str(pc.root / folder).replace("\\", "/")
        with pytest.raises(Exception, match="protected|system"):
            pc.server.call("run_command", {"command": "echo no", "cwd": path},
                           {"snapgent/approved": [os.path.realpath(path)], "snapgent/user": True})


def test_an_empty_command_or_missing_folder_never_asks(pc):
    assert "empty" in pc.refused("run_command", command="   ", cwd=".")
    assert "Not found" in pc.refused("run_command", command="echo x", cwd="gone")


def test_closed_places_stay_closed_with_any_approval(pc):
    (pc.root / "home/closed/k").write_bytes(b"k")
    for tool, more in (("read_file", {}), ("list_dir", {}), ("delete_file", {}), ("create_file", {"content": "x"})):
        path = str(pc.root / "home/closed" / ("k" if tool != "create_file" else "n"))
        with pytest.raises(Exception, match="protected"):
            pc.server.call(tool, {"path": path, **more}, {"snapgent/approved": [os.path.realpath(path)], "snapgent/user": True})
    assert (pc.root / "home/closed/k").read_bytes() == b"k"


def test_only_the_user_sees_the_list_as_data_and_empties_it(pc):
    pc.put("a.txt", b"12345")
    pc("delete_file", path="a.txt", approved=["a.txt"])
    for tool in ("file_changes", "empty_history"):
        assert "Unknown tool" in pc.refused(tool)
        assert tool not in {item["name"] for item in TOOLS}
    data = json.loads(pc("file_changes", user=True))
    assert data["bytes"] == 5 and data["changes"][0]["undo"] is True and data["days"] == 30
    pc("undo_change", user=True, id=data["changes"][0]["id"])
    assert (pc.work / "a.txt").exists()
    pc("empty_history", user=True)
    assert json.loads(pc("file_changes", user=True))["changes"] == []


def test_a_call_that_waited_too_long_changes_nothing(pc):
    with pytest.raises(Exception, match="too late"):
        pc.server.call("create_file", {"path": pc.at("a.txt"), "content": "x"}, {"snapgent/until": time.time() - 1})
    assert not (pc.work / "a.txt").exists()


@pytest.mark.parametrize("arguments, word", [
    ({}, "path"), ({"path": 5}, "path"), ({"path": "a.txt"}, "content"), ({"path": "a.txt", "content": {"a": 1}}, "content"),
    ({"path": "a.txt", "content": "x", "contnet": "y"}, "contnet"),
    ({"path": "a.txt", "content": "half \ud83d"}, "half of a character"),
])
def test_wrong_arguments_are_named(pc, arguments, word):
    if isinstance(arguments.get("path"), str):
        arguments["path"] = pc.at(arguments["path"])
    with pytest.raises(Exception, match=word):
        pc.server.call("create_file", arguments, {})
    assert not (pc.work / "a.txt").exists()


def test_every_tool_is_judged_and_described(pc):
    from files_policy import _ACTS
    names = {tool["name"] for tool in TOOLS}
    assert names == set(_ACTS) | {"undo_change"}
    for tool in TOOLS:
        schema = tool["inputSchema"]
        assert set(schema["required"]) <= set(schema["properties"]) and len(tool["description"]) > 20
        assert "\u2014" not in json.dumps(tool, ensure_ascii=False)


# -- as a process ------------------------------------------------------------

@pytest.fixture
def process(tmp_path):
    home = tmp_path / "home"
    (home / "AppData").mkdir(parents=True)
    env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home / "AppData"),
           "LOCALAPPDATA": str(home / "AppData"), "PYTHONIOENCODING": "", "PYTHONUTF8": "0"}
    server = subprocess.Popen([sys.executable, files_mcp.__file__], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env, cwd=str(tmp_path))

    def ask(method, **params):
        message = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        server.stdin.write(json.dumps(message, ensure_ascii=False).encode("utf-8") + b"\n")
        server.stdin.flush()
        return json.loads(server.stdout.readline().decode("utf-8"))

    yield home, ask
    server.stdin.close()
    assert server.wait(10) == 0
    assert server.stderr.read() == b""
    server.stdout.close(), server.stderr.close()


def test_bytes_through_the_real_process(process):
    home, ask = process
    assert ask("initialize")["result"]["serverInfo"]["name"] == "files-mcp"
    assert len(ask("tools/list")["result"]["tools"]) == len(TOOLS)
    path = str(home / "catatan é 日本 😀.txt").replace("\\", "/")
    content = "Grüße é 日本 😀 \u2028 \"C:\\x\"\nbaris 2\n"
    done = ask("tools/call", name="create_file", arguments={"path": path, "content": content})
    assert "Created" in done["result"]["content"][0]["text"], done
    with open(path, "rb") as file:
        assert file.read() == content.encode("utf-8")
    read = ask("tools/call", name="read_file", arguments={"path": path})["result"]
    assert body(read["content"][0]["text"]) == content and "structuredContent" not in read
    ask("tools/call", name="edit_file", arguments={"path": path, "old_text": "日本 😀", "new_text": "ñ€"})
    with open(path, "rb") as file:
        assert file.read() == content.replace("日本 😀", "ñ€").encode("utf-8")


def test_errors_come_back_as_errors_and_the_process_lives(process):
    home, ask = process
    path = str(home / "a.txt")
    open(path, "wb").close()
    for name, arguments, word in (("delete_file", {"path": path}, "approv"), ("read_file", {"path": "a.txt"}, "full path"),
                                  ("execute_script", {"command": "dir"}, "Unknown tool"),
                                  ("delete_file", {"path": path, "_meta": {"snapgent/approved": [path]}}, "_meta")):
        reply = ask("tools/call", name=name, arguments=arguments)
        assert word in reply["error"]["message"], reply
    assert os.path.exists(path)
    approved = ask("tools/call", name="delete_file", arguments={"path": path}, _meta={"snapgent/approved": [os.path.realpath(path)]})
    assert "Deleted" in approved["result"]["content"][0]["text"] and not os.path.exists(path)
    assert ask("nonsense")["error"]["code"] == -32601
    open(path, "wb").close()
    verdict = ask("snapgent/judge", name="delete_file", arguments={"path": path})["result"]
    assert verdict["level"] == "ask" and verdict["paths"] == [os.path.realpath(path)] and os.path.exists(path)
