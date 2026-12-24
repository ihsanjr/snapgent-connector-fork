import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import text_files
import vscode_mcp


class VscodeMcpTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.root_patch = patch.object(vscode_mcp, "get_root", return_value=self.workspace)
        self.root_patch.start()
        self.addCleanup(self.root_patch.stop)
        self.addCleanup(self.temp.cleanup)

    def test_catalog_has_30_unique_tools(self):
        names = [tool["name"] for tool in vscode_mcp.TOOLS]
        self.assertEqual(len(names), 30)
        self.assertEqual(len(set(names)), 30)
        for name in ("delete_file", "apply_patch", "git_add", "git_commit", "get_diagnostics"):
            self.assertIn(name, names)

    def test_delete_file_refuses_unsafe_targets(self):
        vscode_mcp.create_file("notes.txt", "x")
        (self.workspace / "folder").mkdir()
        (self.workspace / ".git").mkdir()
        (self.workspace / ".git" / "config").write_text("x", encoding="utf-8")
        self.assertIn("Deleted", vscode_mcp.delete_file("notes.txt"))
        self.assertFalse((self.workspace / "notes.txt").exists())
        with self.assertRaises(IsADirectoryError):
            vscode_mcp.delete_file("folder")
        with self.assertRaises(ValueError):
            vscode_mcp.delete_file(".git/config")
        with self.assertRaises(ValueError):
            vscode_mcp.delete_file(".")
        with self.assertRaises(ValueError):
            vscode_mcp.delete_file("../outside.txt")
        with self.assertRaises(FileNotFoundError):
            vscode_mcp.delete_file("missing.txt")

    def test_apply_patch_is_all_or_nothing(self):
        vscode_mcp.create_file("app.txt", "alpha beta gamma")
        vscode_mcp.apply_patch(
            "app.txt",
            [
                {"old_text": "alpha", "new_text": "one"},
                {"old_text": "gamma", "new_text": "three"},
            ],
        )
        self.assertEqual(vscode_mcp.read_file("app.txt"), "one beta three")
        with self.assertRaises(ValueError):
            vscode_mcp.apply_patch(
                "app.txt",
                [
                    {"old_text": "one", "new_text": "1"},
                    {"old_text": "missing", "new_text": "x"},
                ],
            )
        self.assertEqual(vscode_mcp.read_file("app.txt"), "one beta three")
        with self.assertRaises(ValueError):
            vscode_mcp.apply_patch("app.txt", [])

    def test_vscode_storage_paths_include_macos_installations(self):
        with patch.object(vscode_mcp.sys, "platform", "darwin"):
            paths = vscode_mcp._vscode_storage_paths()
        self.assertEqual(len(paths), 3)
        self.assertTrue(all(path.name == "storage.json" for path in paths))
        self.assertTrue(any("Code - Insiders" in str(path) for path in paths))

    def test_vscode_storage_paths_include_linux_installations(self):
        with patch.object(vscode_mcp.sys, "platform", "linux"), patch.dict(
            "os.environ", {"XDG_CONFIG_HOME": "/tmp/vscode-config"}
        ):
            paths = vscode_mcp._vscode_storage_paths()
        # Code, Insiders, VSCodium, plus codium / Code - OSS / Flatpak / Snap roots.
        self.assertEqual(len(paths), 7)
        self.assertTrue(any("com.vscodium.codium" in str(path) for path in paths))
        self.assertTrue(any("snap" in str(path) for path in paths))
        self.assertEqual(paths[0], Path("/tmp/vscode-config/Code/User/globalStorage/storage.json"))
        self.assertTrue(any("VSCodium" in str(path) for path in paths))

    def test_vscode_active_folder_windows_handles_process_checks(self):
        with patch.object(vscode_mcp.sys, "platform", "win32"), patch.dict("os.environ", {}, clear=True):
            # 1. tasklist command fails (non-zero return code) -> returns None
            with patch("subprocess.run", return_value=type("SubResult", (), {"returncode": 1, "stdout": ""})()):
                self.assertIsNone(vscode_mcp._vscode_active_folder())

            # 2. tasklist raises OSError -> returns None
            with patch("subprocess.run", side_effect=OSError("command not found")):
                self.assertIsNone(vscode_mcp._vscode_active_folder())

            # 3. tasklist has no matching VS Code/Codium/Insiders process -> returns None
            with patch("subprocess.run", return_value=type("SubResult", (), {"returncode": 0, "stdout": "notepad.exe\nexplorer.exe"})):
                self.assertIsNone(vscode_mcp._vscode_active_folder())

            # 4. tasklist recognizes Code - Insiders.exe
            with patch("subprocess.run", return_value=type("SubResult", (), {"returncode": 0, "stdout": "Code - Insiders.exe 1234"})):
                with patch.object(vscode_mcp, "_vscode_storage_paths", return_value=[]):
                    self.assertIsNone(vscode_mcp._vscode_active_folder())

    def test_file_operations_stay_in_workspace(self):
        vscode_mcp.create_file("src/app.js", "export function start() {}\n")
        vscode_mcp.create_file(".github/workflows/check.yml", "name: check\n")
        self.assertIn("export function start", vscode_mcp.read_file("src/app.js"))
        outline = vscode_mcp.get_file_outline("src/app.js")
        self.assertEqual(outline, [{"name": "start", "line": 1}])
        vscode_mcp.edit_file("src/app.js", "start", "run")
        self.assertIn("function run", vscode_mcp.read_file("src/app.js"))
        self.assertEqual(vscode_mcp.find_files(".", "*.js"), ["src/app.js"])
        self.assertEqual(
            vscode_mcp.find_files(".", "*.yml"),
            [".github/workflows/check.yml"],
        )
        self.assertEqual(len(vscode_mcp.read_files(["src/app.js"])), 1)
        with self.assertRaises(ValueError):
            vscode_mcp.read_file("../outside.txt")

    def test_copy_and_move_do_not_overwrite(self):
        (self.workspace / "source.txt").write_text("content", encoding="utf-8")
        vscode_mcp.copy_file("source.txt", "copy.txt")
        self.assertEqual((self.workspace / "copy.txt").read_text(encoding="utf-8"), "content")
        with self.assertRaises(FileExistsError):
            vscode_mcp.copy_file("source.txt", "copy.txt")
        vscode_mcp.move_file("source.txt", "moved.txt")
        self.assertFalse((self.workspace / "source.txt").exists())
        self.assertTrue((self.workspace / "moved.txt").exists())

    def test_edit_requires_unique_snippet_by_default(self):
        (self.workspace / "duplicate.txt").write_text("same same", encoding="utf-8")
        with self.assertRaises(ValueError):
            vscode_mcp.edit_file("duplicate.txt", "same", "new")
        vscode_mcp.edit_file("duplicate.txt", "same", "new", replace_all=True)
        self.assertEqual(
            (self.workspace / "duplicate.txt").read_text(encoding="utf-8"),
            "new new",
        )


    def bytes_of(self, name):
        return (self.workspace / name).read_bytes()

    def test_changes_keep_line_endings_and_encoding(self):
        (self.workspace / "run.sh").write_bytes(b"#!/bin/sh\necho a\necho b\n")
        vscode_mcp.edit_file("run.sh", "echo a", "echo x")
        self.assertEqual(self.bytes_of("run.sh"), b"#!/bin/sh\necho x\necho b\n")
        vscode_mcp.apply_patch("run.sh", [{"old_text": "echo x\necho b", "new_text": "echo y"}])
        self.assertEqual(self.bytes_of("run.sh"), b"#!/bin/sh\necho y\n")

        (self.workspace / "old.txt").write_bytes(b"caf\xe9 x\r\nb\r\n")
        with patch.object(text_files, "ANSI", "cp1252"):
            self.assertEqual(vscode_mcp.read_file("old.txt"), "caf\u00e9 x\nb\n")
            vscode_mcp.edit_file("old.txt", "x\nb", "y\nc")
            self.assertEqual(self.bytes_of("old.txt"), b"caf\xe9 y\r\nc\r\n")
            vscode_mcp.write_file("old.txt", "\u00fc\n")
        self.assertEqual(self.bytes_of("old.txt"), b"\xfc\r\n")

        vscode_mcp.write_file("new.txt", "a\nb\n")
        self.assertEqual(self.bytes_of("new.txt"), b"a\nb\n")

    def test_write_file_still_replaces_what_is_no_text(self):
        (self.workspace / "f.bin").write_bytes(b"\0\1\2")
        vscode_mcp.write_file("f.bin", "text\n")
        self.assertEqual(self.bytes_of("f.bin"), b"text\n")

    def test_arguments_arrive_as_utf8_whatever_the_code_page(self):
        """The bridge sends UTF-8; Python on Windows reads a pipe in the ANSI code page."""
        env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
        env.update(ZS_WORKSPACE=str(self.workspace), PYTHONIOENCODING="cp1252")
        call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "create_file", "arguments": {"path": "\u00e9.txt", "content": "caf\u00e9 \u20ac \u2713\n"}}}
        done = subprocess.run(
            [sys.executable, vscode_mcp.__file__], env=env, timeout=30, capture_output=True,
            input=(json.dumps(call, ensure_ascii=False) + "\n").encode("utf-8"))
        self.assertIn("result", json.loads(done.stdout.decode("utf-8")), done.stderr)
        self.assertEqual(self.bytes_of("\u00e9.txt"), "caf\u00e9 \u20ac \u2713\n".encode("utf-8"))


if __name__ == "__main__":
    unittest.main()
