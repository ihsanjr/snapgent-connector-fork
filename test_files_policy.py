"""files_policy.py: which path is meant, and what may happen there."""

import os
import sys
import time

import pytest

import files_policy as policy
from files_policy import Places, Refused, judge, locate
from files_walk import Walk, is_link

WINDOWS = sys.platform == "win32"
windows_only = pytest.mark.skipif(not WINDOWS, reason="Windows paths")


def link(target, at):
    """A folder that leads somewhere else, made without administrator rights."""
    if WINDOWS:
        import _winapi
        _winapi.CreateJunction(str(target), str(at))
    else:
        os.symlink(target, at, target_is_directory=True)


@pytest.fixture
def pc(tmp_path):
    """A small computer: home, a system folder, the connector, something protected."""
    root = tmp_path / "pc"
    for folder in ("home/Documents", "home/Desktop", "home/AppData/Local/App", "home/AppData/Roaming", "home/system/bin",
                   "home/code/connector", "home/code/agent/data", "home/.snapgent/file-history", "home/work", "home/tools"):
        (root / folder).mkdir(parents=True)
    places = Places.of(
        home=root / "home",
        connector=root / "home/code/connector",
        system=[root / "home/system"],
        app_data=[root / "home/AppData", root / "home/.config"],
        known={"Documents": root / "home/Documents", "Desktop": root / "home/Desktop"},
        protected=[root / "home/code/agent/data"],
        on_path=[root / "home/tools"],
    )
    return root, places


def level(pc, tool, **arguments):
    root, places = pc
    full = {k: str(root / v).replace("\\", "/") if k in ("path", "source", "destination", "cwd") else v
            for k, v in arguments.items()}
    return judge(tool, full, places)


# -- which path --------------------------------------------------------------

def test_locate_takes_full_paths_and_home(pc):
    root, places = pc
    (root / "home/work/a.txt").write_text("x")
    plain = str(root / "home/work/a.txt")
    for given in (plain, plain.replace("\\", "/"), plain.replace("home/work", "home/work/../work")):
        assert os.path.samefile(locate(given, places).real, plain)
    assert locate("~/Documents/new.txt", places).shown.endswith("home/Documents/new.txt")
    assert locate("~", places).shown.endswith("/home")
    assert "\\" not in locate(plain, places).shown


@pytest.mark.parametrize("given, hint", [
    ("", "full path"), ("notes.txt", "full path"), ("./a", "full path"), (None, "full path"), (5, "full path"),
    ("C:/te\tmp/x", "forward slashes"), ("C:/a\nb", "forward slashes"), ("C:/a\0b", "forward slashes"),
])
def test_locate_refuses_what_is_no_full_path(pc, given, hint):
    with pytest.raises(Refused, match=hint):
        locate(given, pc[1])


@windows_only
@pytest.mark.parametrize("given, hint", [
    ("C:notes.txt", "full path"), ("/Users/x", "full path"),
    ("//server/share/x", "etwork"), ("\\\\server\\share", "etwork"), ("\\\\?\\C:\\x", "etwork"),
    ("\\\\.\\PhysicalDrive0", "etwork"), ("//./pipe/x", "etwork"),
    ("C:/x/a.txt:hidden", "cannot stand in a Windows"), ("C:/x/a?.txt", "cannot stand in a Windows"),
    ("C:/x/nul", "reserved"), ("C:/x/CON.txt", "reserved"), ("C:/com1/x", "reserved"),
    ("C:/x/.ssh./id", "ends with"), ("C:/x/a.txt ", "ends with"),
])
def test_locate_refuses_windows_tricks(pc, given, hint):
    with pytest.raises(Refused, match=hint):
        locate(given, pc[1])


def test_locate_follows_links_except_the_last_one_when_asked(pc):
    root, places = pc
    link(root / "home/work", root / "home/Documents/w")
    assert is_link(root / "home/Documents/w")
    assert not is_link(root / "home/work")
    given = str(root / "home/Documents/w/new.txt")
    assert os.path.normcase(locate(given, places).real) == os.path.normcase(os.path.realpath(root / "home/work/new.txt"))
    last = locate(str(root / "home/Documents/w"), places, follow=False)
    assert os.path.basename(last.real) == "w"


# -- what may happen ---------------------------------------------------------

def test_ordinary_work_needs_no_approval(pc):
    root, _ = pc
    (root / "home/work/a.txt").write_text("x")
    for tool, args in [
        ("list_places", {}), ("list_dir", {"path": "home/work"}), ("find_files", {"path": "home/work"}),
        ("read_file", {"path": "home/work/a.txt"}), ("search_files", {"path": "home/work", "query": "x"}),
        ("create_file", {"path": "home/work/b.txt"}), ("write_file", {"path": "home/work/new.txt", "content": "x"}),
        ("edit_file", {"path": "home/work/a.txt"}), ("apply_patch", {"path": "home/work/a.txt"}),
        ("create_directory", {"path": "home/work/d"}), ("list_changes", {}),
        ("move_file", {"source": "home/work/a.txt", "destination": "home/Desktop/a.txt"}),
        ("copy_file", {"source": "home/work/a.txt", "destination": "home/work/c.txt"}),
        ("read_file", {"path": "home/system/bin"}), ("list_dir", {"path": "home/AppData/Local"}),
    ]:
        assert level(pc, tool, **args).level == "ok", (tool, args)


def test_a_shell_command_always_asks_and_names_the_command(pc):
    root, _ = pc
    verdict = level(pc, "run_command", command="echo hello", cwd="home/work")
    assert verdict.level == "ask" and verdict.category == "destructive_tool"
    assert "echo hello" in verdict.reason and verdict.paths == (os.path.realpath(root / "home/work"),)
    default = level(pc, "run_command", command="echo hello")
    assert default.level == "ask" and default.paths == (os.path.realpath(root / "home"),)


@pytest.mark.parametrize("folder", ["home/system", "home/code/agent/data"])
def test_a_shell_command_never_runs_in_a_closed_place(pc, folder):
    assert level(pc, "run_command", command="echo no", cwd=folder).level == "never"


def test_a_shell_command_in_the_connector_folder_asks_first(pc):
    root, _ = pc
    verdict = level(pc, "run_command", command="git status", cwd="home/code/connector")
    assert verdict.level == "ask" and verdict.category == "destructive_tool"
    assert "git status" in verdict.reason and verdict.paths == (os.path.realpath(root / "home/code/connector"),)


def test_delete_and_overwrite_ask_and_say_what_they_do(pc):
    root, _ = pc
    (root / "home/work/a.txt").write_text("hello")
    (root / "home/work/d/e").mkdir(parents=True)
    (root / "home/work/d/e/f.txt").write_text("12345")
    one = level(pc, "delete_file", path="home/work/a.txt")
    assert (one.level, one.category) == ("ask", "destructive_tool")
    assert "home/work/a.txt" in one.reason and "5 bytes" in one.reason
    many = level(pc, "delete_file", path="home/work/d")
    assert many.level == "ask" and "folder" in many.reason and "1 file" in many.reason
    whole = level(pc, "write_file", path="home/work/a.txt", content="xy")
    assert (whole.level, whole.category) == ("ask", "destructive_tool")
    assert "home/work/a.txt" in whole.reason and "2 bytes" in whole.reason
    assert len(whole.paths) == 1 and whole.paths[0].lower().endswith("a.txt")


@pytest.mark.parametrize("path", [
    "home/work/.env", "home/work/.env.local", "home/work/.ssh/config", "home/.aws", "home/work/server.pem", "home/work/my.kdbx",
    "home/work/.git-credentials", "home/work/credentials.json", "home/work/oauth_creds.json", "home/work/.local-api-token",
    "home/work/passwords.txt", "home/work/Kata Sandi.txt", "home/work/api_keys.json", "home/work/recovery-codes.txt", "home/work/wallet.dat",
    "home/work/jetski-oauth-token.agy.bak", "home/work/api-keys.sqlite", "home/work/tokens.backup", "home/work/adbkey",
    "home/.claude.json", "home/.codex/auth.json", "home/.config/gh/hosts.yml", "home/work/User Data/Default/Cookies", "home/work/Profile 1/Login Data", "home/work/x/key4.db", "home/.docker/config.json",
])
def test_secrets_ask_before_they_are_read_or_changed(pc, path):
    read = level(pc, "read_file", path=path)
    assert (read.level, read.category) == ("ask", "sensitive_read"), path
    assert "sent to the AI" in read.reason
    write = level(pc, "create_file", path=path)
    assert (write.level, write.category) == ("ask", "sensitive_write"), path
    assert level(pc, "copy_file", source=path, destination="home/work/z.txt").level == "ask"
    assert level(pc, "move_file", source=path, destination="home/work/z.txt").level == "ask"


@pytest.mark.parametrize("path", [
    "home/work/.env.example", "home/work/tokenizer.py", "home/work/design-tokens.css", "home/work/password-reset.tsx",
    "home/work/secretary.txt", "home/work/keyboard.txt", "home/work/environment.md", "home/work/cookies.js",
    "home/work/credentials.example.json", "home/work/secrets.yaml.sample", "home/work/create_password_resets.sql", "home/work/token.test.ts",
])
def test_ordinary_names_do_not_count_as_secrets(pc, path):
    assert level(pc, "read_file", path=path).level == "ok", path


@pytest.mark.parametrize("path", [
    "home/.bashrc", "home/.gitconfig", "home/work/.git/hooks/pre-commit", "home/work/.git/config", "home/work/.vscode/tasks.json",
    "home/.claude/settings.json", "home/work/.mcp.json", "home/Documents/WindowsPowerShell/profile.ps1",
    "home/Documents/PowerShell/x.ps1", "home/tools/git.cmd", "home/work/package.json",
])
def test_what_runs_by_itself_asks_before_it_is_changed(pc, path):
    verdict = level(pc, "create_file", path=path)
    assert (verdict.level, verdict.category) == ("ask", "sensitive_write"), path
    if not path.startswith("home/.claude/"):
        assert level(pc, "read_file", path=path).level == "ok", path


def test_app_data_asks_for_content_and_changes_but_shows_names(pc):
    assert level(pc, "read_file", path="home/AppData/Local/App/x.log").category == "sensitive_read"
    assert level(pc, "search_files", path="home/AppData/Local", query="x").category == "sensitive_read"
    assert level(pc, "create_file", path="home/AppData/Roaming/x").category == "sensitive_write"
    assert level(pc, "move_file", source="home/AppData/Local/App", destination="home/work/App").level == "ask"
    assert level(pc, "find_files", path="home/AppData").level == "ok"


def test_a_dot_folder_in_the_home_folder_belongs_to_a_program(pc):
    root, _ = pc
    (root / "home/.t3/userdata").mkdir(parents=True)
    for path in ("home/.t3/userdata/settings.json", "home/.t3/state.sqlite", "home/.codex/config.toml", "home/.cursor/mcp.json"):
        assert level(pc, "read_file", path=path).category == "sensitive_read", path
        assert level(pc, "create_file", path=path).category == "sensitive_write", path
    assert level(pc, "search_files", path="home/.t3", query="x").category == "sensitive_read"
    assert level(pc, "copy_file", source="home/.t3", destination="home/work/t3").level == "ask"
    # Names are free, and so is a dot folder of a project or a dot file.
    assert level(pc, "list_dir", path="home/.t3").level == level(pc, "find_files", path="home/.t3").level == "ok"
    (root / "home/work/.github").mkdir()
    (root / "home/.editorconfig").write_text("x")
    for path in ("home/work/.github/ci.yml", "home/.editorconfig", "home/work/.config/x"):
        assert level(pc, "read_file", path=path).level == "ok", path


def test_a_dot_folder_that_was_moved_away_still_belongs_to_a_program(tmp_path):
    moved, home = tmp_path / "home/moved/tool-home", tmp_path / "home"
    moved.mkdir(parents=True)
    link(moved, home / ".tool")
    places = Places.of(home=home)
    for path in (moved / "state.db", home / ".tool/state.db"):
        assert judge("read_file", {"path": str(path)}, places).category == "sensitive_read", path


def test_a_backup_of_app_data_counts_as_app_data(pc):
    assert level(pc, "read_file", path="home/work/backup/AppData/Roaming/x/y.log").category == "sensitive_read"


def test_app_data_that_was_moved_to_another_place_is_still_app_data(tmp_path):
    moved, local = tmp_path / "home/moved/Discord", tmp_path / "home/AppData/Local"
    moved.mkdir(parents=True)
    local.mkdir(parents=True)
    link(moved, local / "Discord")
    places = Places.of(home=tmp_path / "home", app_data=[tmp_path / "home/AppData"])
    for path in (moved / "x.log", local / "Discord/x.log"):
        assert judge("read_file", {"path": str(path)}, places).category == "sensitive_read", path


@pytest.mark.parametrize("tool", ["create_file", "write_file", "edit_file", "delete_file", "create_directory"])
@pytest.mark.parametrize("path", ["home/system/bin/x", "home/code/connector/bridge.py", "home/code/agent/data/x",
                                  "home/.snapgent/x", "home/.snapgent/file-history/x"])
def test_some_places_are_never_changed(pc, tool, path):
    verdict = level(pc, tool, path=path)
    assert verdict.level == "never", path
    assert verdict.reason


@pytest.mark.parametrize("tool", ["read_file", "list_dir", "find_files", "search_files", "get_file_info"])
@pytest.mark.parametrize("path", ["home/code/agent/data/x", "home/code/agent/data", "home/.snapgent/auth-token",
                                  "home/.snapgent"])
def test_some_places_are_not_even_read(pc, tool, path):
    assert level(pc, tool, path=path, query="x").level == "never"


def test_the_connector_can_be_read_but_not_its_keys(pc):
    assert level(pc, "read_file", path="home/code/connector/bridge.py").level == "ok"
    assert level(pc, "read_file", path="home/code/connector/config.json").level == "never"


def test_a_closed_place_stays_closed_through_a_link(pc):
    root, _ = pc
    link(root / "home/code/agent/data", root / "home/work/way")
    link(root / "home/system", root / "home/work/sys")
    assert level(pc, "read_file", path="home/work/way/x").level == "never"
    assert level(pc, "create_file", path="home/work/sys/x").level == "never"
    (root / "home/.ssh").mkdir()
    link(root / "home/.ssh", root / "home/work/s")
    assert level(pc, "read_file", path="home/work/s/known_hosts").category == "sensitive_read"


def test_a_drive_is_not_a_folder_to_delete(pc):
    root = os.path.splitdrive(str(pc[0]))[0] + "/"
    bare = Places.of(home=pc[0] / "home")
    assert judge("delete_file", {"path": root if not WINDOWS else "Q:/"}, bare).level == "never"


@pytest.mark.parametrize("path", ["home", "home/Documents", "home/code", "home/code/agent", "home/AppData",
                                  "home/.snapgent", ""])
def test_a_folder_that_holds_something_important_stays_where_it_is(pc, path):
    assert level(pc, "delete_file", path=path).level == "never", path
    assert level(pc, "move_file", source=path, destination="home/work/x").level == "never", path


def test_a_copy_does_not_carry_a_closed_place_out(pc):
    assert level(pc, "copy_file", source="home/code/agent", destination="home/work/x").level == "never"
    assert level(pc, "copy_file", source="home/code", destination="home/work/x").level == "never"


def test_a_folder_with_a_secret_inside_asks_before_it_is_copied_or_moved(pc):
    root, _ = pc
    (root / "home/work/p/deep").mkdir(parents=True)
    (root / "home/work/p/a.txt").write_text("x")
    assert level(pc, "copy_file", source="home/work/p", destination="home/work/q").level == "ok"
    (root / "home/work/p/deep/.env").write_text("x")
    for tool in ("copy_file", "move_file"):
        verdict = level(pc, tool, source="home/work/p", destination="home/work/q")
        assert verdict.level == "ask" and "deep/.env" in verdict.reason


def test_a_folder_too_large_to_look_through_asks(pc, monkeypatch):
    root, _ = pc
    (root / "home/work/p").mkdir()
    for number in range(5):
        (root / f"home/work/p/{number}").write_text("x")
    monkeypatch.setattr(policy, "LOOK_ENTRIES", 3)
    assert level(pc, "copy_file", source="home/work/p", destination="home/work/q").level == "ask"


def test_a_path_that_is_none_is_left_to_the_server_to_refuse(pc):
    verdict = judge("delete_file", {"path": "notes.txt"}, pc[1])
    assert verdict.level == "never" and "full path" in verdict.reason
    assert judge("no_such_tool", {}, pc[1]).level == "never"


def test_the_strictest_path_of_a_call_decides(pc):
    root, places = pc
    paths = [str(root / p) for p in ("home/work/a", "home/work/.env")]
    assert judge("read_files", {"paths": paths}, places).level == "ask"
    paths.append(str(root / "home/.snapgent/auth-token"))
    assert judge("read_files", {"paths": paths}, places).level == "never"


@windows_only
def test_windows_details(pc):
    root, places = pc
    assert judge("read_file", {"path": "D:/$Recycle.Bin/x"}, places).level == "never"
    assert judge("create_file", {"path": "D:/System Volume Information/x"}, places).level == "never"
    file = root / "home/work/desktop.ini"
    file.write_text("x")
    os.system(f'attrib +s "{file}"')
    assert level(pc, "edit_file", path="home/work/desktop.ini").level == "never"
    assert level(pc, "read_file", path="home/work/desktop.ini").level == "ok"
    # Upper and lower case are the same place.
    assert level(pc, "create_file", path="HOME/CODE/CONNECTOR/x.py").level == "never"


# -- this computer -----------------------------------------------------------

def test_detect_reads_the_protected_list_and_is_quick(tmp_path, monkeypatch):
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("APPDATA", "LOCALAPPDATA"):
        monkeypatch.setenv(name, str(tmp_path / "AppData"))
    (tmp_path / ".snapgent").mkdir()
    (tmp_path / "private").mkdir()
    (tmp_path / ".snapgent/protected-paths.txt").write_text(
        f"# comment\n\n{tmp_path / 'private'}\nnot a path\n", encoding="utf-8")
    started = time.perf_counter()
    places = Places.detect()
    assert time.perf_counter() - started < 0.5
    assert judge("list_dir", {"path": str(tmp_path / "private")}, places).level == "never"
    assert judge("create_file", {"path": str(tmp_path / "ok.txt")}, places).level == "ok"
    here = os.path.dirname(os.path.abspath(policy.__file__))
    assert judge("create_file", {"path": here + "/x.py"}, places).level == "never"
    if WINDOWS:
        assert judge("create_file", {"path": "C:/Windows/x"}, places).level == "never"
        assert judge("create_file", {"path": "C:/Program Files/x"}, places).level == "never"
        assert judge("read_file", {"path": "C:/Windows/win.ini"}, places).level == "ok"


# -- walking -----------------------------------------------------------------

def test_walk_does_not_follow_links_and_says_when_it_stopped(pc):
    root, _ = pc
    (root / "home/work/a").mkdir()
    (root / "home/work/a/f.txt").write_text("abc")
    link(root / "home/work", root / "home/work/a/loop")
    walk = Walk(root / "home/work")
    found = {os.path.relpath(e.path, root / "home/work").replace("\\", "/"): e for e in walk}
    assert set(found) == {"a", "a/f.txt", "a/loop"}
    assert found["a/loop"].link and not found["a"].link
    assert found["a/f.txt"].size == 3 and walk.stopped is None
    short = Walk(root / "home/work", limit=1)
    assert len(list(short)) == 1 and short.stopped == "limit"
    late = Walk(root / "home/work", seconds=0)
    assert list(late) == [] and late.stopped == "time"
