"""Watch source/config/extension changes for the developer auto-reload loop."""

import asyncio
import os
from pathlib import Path

import bridge
import auto_reload


def _bump(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")
    now = path.stat().st_mtime_ns + 2_000_000_000
    os.utime(path, ns=(now, now))


def _tree(tmp_path: Path):
    root = tmp_path / "repo"
    ext = root / "snapgent-extension"
    (ext / "core").mkdir(parents=True)
    (root / "bridge.py").write_text("import auto_reload\n", encoding="utf-8")
    (root / "files_mcp.py").write_text("x = 1\n", encoding="utf-8")
    (root / "auto_reload.py").write_text("POLL_SECONDS = 1.0\n", encoding="utf-8")
    (root / "test_bridge.py").write_text("ignored\n", encoding="utf-8")
    (root / "setup-config.py").write_text("ignored\n", encoding="utf-8")
    (root / "config.json").write_text("{}\n", encoding="utf-8")
    (ext / "popup.js").write_text("// popup\n", encoding="utf-8")
    (ext / "popup.html").write_text("<html></html>\n", encoding="utf-8")
    (ext / "test-popup.js").write_text("// ignored by watcher\n", encoding="utf-8")
    (ext / "core" / "main.js").write_text("// main\n", encoding="utf-8")
    return root, ext, root / "config.json"


def test_snapshot_watches_runtime_files_and_skips_tests(tmp_path):
    root, ext, config = _tree(tmp_path)
    files = auto_reload.snapshot(root, ext, config)
    assert "python:bridge.py" in files
    assert "python:files_mcp.py" in files
    assert "python:auto_reload.py" in files
    assert "config:" in files
    assert "extension:popup.js" in files
    assert "extension:popup.html" in files
    assert "extension:core/main.js" in files
    assert "python:test_bridge.py" not in files
    assert "python:setup-config.py" not in files
    assert "extension:test-popup.js" not in files


def test_poll_reports_changed_python_extension_and_config(tmp_path):
    root, ext, config = _tree(tmp_path)
    watcher = auto_reload.Watcher(root, ext, config)
    assert not watcher.poll()

    _bump(root / "files_mcp.py", "x = 2\n")
    changes = watcher.poll()
    assert changes.python == ["files_mcp.py"]
    assert not changes.needs_bridge_restart
    assert not watcher.poll()

    _bump(ext / "core" / "main.js", "// main changed\n")
    changes = watcher.poll()
    assert changes.extension == ["core/main.js"]
    assert not changes.python

    _bump(config, '{"changed": true}\n')
    changes = watcher.poll()
    assert changes.config and not changes.python and not changes.extension


def test_editing_bridge_modules_requests_a_bridge_restart(tmp_path):
    root, ext, config = _tree(tmp_path)
    watcher = auto_reload.Watcher(root, ext, config)
    for name in ("bridge.py", "auto_reload.py"):
        _bump(root / name, f"# changed {name}\n")
        changes = watcher.poll()
        assert changes.needs_bridge_restart, name


def test_priming_config_ignores_the_bridges_own_write(tmp_path):
    root, ext, config = _tree(tmp_path)
    watcher = auto_reload.Watcher(root, ext, config)
    _bump(config, '{"writtenByBridge": true}\n')
    watcher.prime("config")
    assert not watcher.poll()
    _bump(config, '{"external": 1}\n')
    assert watcher.poll().config


def test_only_extension_clients_get_the_reload_frame(tmp_path):
    async def scenario():
        manager = bridge.Bridge(
            auth_token="caller",
            approver_token="approver",
            token_path=tmp_path / "token",
            approver_token_path=tmp_path / "approver",
        )
        extension = object()
        editor = object()
        manager.clients.update({extension, editor})
        manager._client_meta[extension] = {"client_type": "extension"}
        manager._client_meta[editor] = {"client_type": "vscode"}
        sent = []

        async def record(client, message):
            sent.append((client, message))

        manager._send_client = record
        await manager.notify_extension_reload(["core/main.js"], "changed")
        assert sent == [
            (
                extension,
                {
                    "type": "extension_reload",
                    "files": ["core/main.js"],
                    "reason": "changed",
                },
            )
        ]

    asyncio.run(scenario())


def test_auto_reload_loop_restarts_mcp_and_notifies_extension(monkeypatch):
    monkeypatch.setattr(auto_reload, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(auto_reload, "SETTLE_SECONDS", 0.01)

    class FakeHub:
        def snapshot(self):
            return {"queue": 0}

    class FakeBridge:
        def __init__(self):
            self.hub = FakeHub()
            self.extension_files = []
            self.restarts = 0

        async def notify_extension_reload(self, files):
            self.extension_files.extend(files)

        async def restart_servers(self):
            self.restarts += 1

    class OneShotWatcher:
        def __init__(self, changes):
            self.first = changes
            self.calls = 0

        def poll(self):
            self.calls += 1
            return self.first if self.calls == 1 else auto_reload.Changes()

    async def scenario():
        fake = FakeBridge()
        stop = asyncio.Event()
        flag = {"value": False}
        watcher = OneShotWatcher(
            auto_reload.Changes(python=["files_policy.py"], extension=["core/config.js"])
        )
        task = asyncio.create_task(
            bridge._auto_reload_loop(fake, watcher, stop, flag)
        )
        await asyncio.sleep(0.08)
        stop.set()
        await task
        return fake, flag

    fake, flag = asyncio.run(scenario())
    assert fake.restarts == 1
    assert fake.extension_files == ["core/config.js"]
    assert flag["value"] is False


def test_auto_reload_loop_stops_for_a_bridge_restart(monkeypatch):
    monkeypatch.setattr(auto_reload, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(auto_reload, "SETTLE_SECONDS", 0.01)

    class FakeHub:
        def snapshot(self):
            return {"queue": 0}

    class FakeBridge:
        def __init__(self):
            self.hub = FakeHub()

        async def notify_extension_reload(self, files):
            raise AssertionError("not expected")

        async def restart_servers(self):
            raise AssertionError("bridge restart wins over MCP restart")

    class OneShotWatcher:
        def __init__(self):
            self.calls = 0

        def poll(self):
            self.calls += 1
            return auto_reload.Changes(python=["bridge.py"]) if self.calls == 1 else auto_reload.Changes()

    async def scenario():
        stop = asyncio.Event()
        flag = {"value": False}
        task = asyncio.create_task(
            bridge._auto_reload_loop(FakeBridge(), OneShotWatcher(), stop, flag)
        )
        await asyncio.wait_for(task, 1)
        return flag, stop

    flag, stop = asyncio.run(scenario())
    assert flag["value"] is True
    assert stop.is_set()


def test_auto_reload_is_off_for_a_frozen_binary(monkeypatch):
    monkeypatch.setenv("ZS_AUTO_RELOAD", "1")
    monkeypatch.setattr(bridge.sys, "frozen", True, raising=False)
    assert bridge._auto_reload_enabled() is False
    monkeypatch.delenv("ZS_AUTO_RELOAD", raising=False)
    monkeypatch.delattr(bridge.sys, "frozen")
    assert bridge._auto_reload_enabled() is True
    monkeypatch.setenv("ZS_AUTO_RELOAD", "0")
    assert bridge._auto_reload_enabled() is False
