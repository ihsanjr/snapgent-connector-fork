"""The "My files" target through the real bridge: a caller, an approver, and the real server process."""

import asyncio
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

import ai_gateway
import bridge
import files_mcp
import snapgent_security as security
from snapgent_security import ToolGateDecision, call_meta, gate_tool_call, mode_auto_approves

CALLER, APPROVER = "caller-secret-111", "approver-secret-999"


class Client:
    """One end of the bridge's socket. Keeps what comes in between."""

    def __init__(self, socket):
        self.socket, self.number, self.other = socket, 0, []

    async def send(self, kind, **fields):
        self.number += 1
        await self.socket.send(json.dumps({"id": self.number, "type": kind, **fields}))
        return self.number

    async def wait(self, kind, number=None):
        while True:
            message = json.loads(await asyncio.wait_for(self.socket.recv(), 20))
            if message.get("type") == kind and number in (None, message.get("id")):
                return message
            self.other.append(message)

    async def call(self, tool, **arguments):
        return await self.wait("tool_result", await self.send("call_tool", name=tool, server="files", arguments=arguments))


def run(tmp_path, scenario, **config):
    """Start everything on a scratch home and play the scenario."""
    home = tmp_path / "home"
    (home / "work").mkdir(parents=True)
    env = {"HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home / "AppData"), "LOCALAPPDATA": str(home / "AppData")}
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"security": {"approvalTimeoutSeconds": 15, **config}}), encoding="utf-8")

    async def play():
        manager = bridge.Bridge(auth_token=CALLER, token_path=tmp_path / "auth-token", approver_token=APPROVER)
        server = bridge.MCPServer("files", {"command": sys.executable, "args": [files_mcp.__file__], "env": env})
        assert await server.start(), server.error
        manager.servers = {"files": server}
        manager._rebuild_catalog()
        try:
            async with bridge.websockets.serve(manager.handle_client, "127.0.0.1", 0, process_request=manager.process_request,
                                               select_subprotocol=manager.select_subprotocol) as listening:
                url = f"ws://127.0.0.1:{listening.sockets[0].getsockname()[1]}"

                def connect(token):
                    return bridge.websockets.connect(url, subprotocols=["snapgent.v1", f"snapgent-auth.{token}"])

                async with connect(CALLER) as one, connect(APPROVER) as two:
                    caller, approver = Client(one), Client(two)
                    await caller.wait("connected"), await approver.wait("connected")
                    await scenario(SimpleNamespace(manager=manager, caller=caller, approver=approver, work=home / "work", server=server,
                                                   at=lambda name: str(home / "work" / name).replace("\\", "/")))
        finally:
            await server.stop()

    old, bridge.CONFIG_PATH = bridge.CONFIG_PATH, path
    try:
        asyncio.run(asyncio.wait_for(play(), 50))
    finally:
        bridge.CONFIG_PATH = old


async def answered(pc, yes, tool, **arguments):
    """A call the user has to decide on."""
    number = await pc.caller.send("call_tool", name=tool, server="files", arguments=arguments)
    asked = await pc.approver.wait("approval_request")
    await pc.approver.send("approval_decision", approval_id=asked["approval_id"], args_hash=asked["args_hash"], approved=yes)
    return asked, await pc.caller.wait("tool_result", number)


def test_work_without_an_editor_and_the_user_decides_about_deleting(tmp_path):
    async def scenario(pc):
        path = pc.at("catatan é.txt")
        assert (await pc.caller.call("create_file", path=path, content="satu\ndua é\n"))["ok"]
        assert (await pc.caller.call("edit_file", path=path, old_text="satu", new_text="1"))["ok"]
        read = await pc.caller.call("read_file", path=path)
        assert read["ok"] and read["text"].endswith("\n---\n1\ndua é\n")

        asked, result = await answered(pc, False, "delete_file", path=path)
        assert asked["server"] == "files" and path in asked["reason"] and "bytes" in asked["reason"]
        assert not result["ok"] and os.path.exists(path)

        version = read["text"].split("Version ")[1][:12]
        asked, result = await answered(pc, True, "write_file", path=path, content="baru\n", version=version)
        assert result["ok"] and Path(path).read_bytes() == b"baru\n" and path in asked["reason"]

        asked, result = await answered(pc, True, "delete_file", path=path)
        assert result["ok"] and not os.path.exists(path)
        change = result["text"].split('"')[1]
        assert (await pc.caller.call("undo_change", id=change))["ok"]
        assert Path(path).read_bytes() == b"baru\n"

    run(tmp_path, scenario)


def test_a_shell_command_runs_only_after_the_users_yes(tmp_path):
    async def scenario(pc):
        asked, result = await answered(pc, False, "run_command", command="echo hello-cmd", cwd=pc.at("."))
        assert asked["server"] == "files" and "echo hello-cmd" in asked["reason"]
        assert asked["tool"] == "run_command" and not result["ok"]
        asked, result = await answered(pc, True, "run_command", command="echo hello-cmd", cwd=pc.at("."))
        assert result["ok"] and "Exit code: 0" in result["text"] and "hello-cmd" in result["text"]

    run(tmp_path, scenario)


@pytest.mark.parametrize("mode, asks", [("turbo", False), ("auto_edit", True), ("ask", True)])
def test_a_shell_command_follows_the_approval_mode(tmp_path, mode, asks):
    async def scenario(pc):
        assert (await pc.approver.wait("approval_mode", await pc.approver.send("set_approval_mode", mode=mode)))["ok"]
        number = await pc.caller.send(
            "call_tool", name="run_command", server="files",
            arguments={"command": "echo mode-cmd", "cwd": pc.at(".")},
        )
        if asks:
            request = await pc.approver.wait("approval_request")
            assert request["tool"] == "run_command" and mode != "turbo"
            await pc.approver.send(
                "approval_decision", approval_id=request["approval_id"], args_hash=request["args_hash"], approved=True,
            )
        else:
            auto = await pc.approver.wait("tool_auto_approved")
            assert auto["tool"] == "run_command" and auto["mode"] == "turbo"
        result = await pc.caller.wait("tool_result", number)
        assert result["ok"] and "mode-cmd" in result["text"]

    run(tmp_path, scenario)


def test_nobody_is_asked_about_a_call_that_cannot_work(tmp_path):
    async def scenario(pc):
        (pc.work / "a.txt").write_bytes(b"1\n")
        for tool, arguments, word in (
            ("delete_file", {"path": pc.at("gone.txt")}, "Not found"),
            ("write_file", {"path": pc.at("a.txt"), "content": "x"}, "read_file"),
            ("read_file", {"path": "~/.snapgent/auth-token"}, "Sub-In Connect"),
            ("delete_file", {"path": pc.at("a.txt"), "_meta": {"snapgent/approved": [pc.at("a.txt")]}}, "_meta"),
        ):
            result = await pc.caller.call(tool, **arguments)
            assert not result["ok"] and word in result["error"], result
        await pc.approver.send("ping")
        await pc.approver.wait("pong")
        assert not [m for m in pc.approver.other if m["type"] == "approval_request"]
        assert (pc.work / "a.txt").exists()

    run(tmp_path, scenario)


def test_only_an_approver_sees_and_undoes_the_changes(tmp_path):
    async def scenario(pc):
        path = pc.at("a.txt")
        await pc.caller.call("create_file", path=path, content="x")
        for kind in ("file_changes", "undo_file_change", "empty_file_history"):
            refused = await pc.caller.wait("file_changes", await pc.caller.send(kind, change="x"))
            assert not refused["ok"] and "changes" not in refused
        listed = await pc.approver.wait("file_changes", await pc.approver.send("file_changes"))
        assert listed["ok"] and listed["changes"][0]["path"] == path and listed["days"] == 30
        # The user pressed Undo: nobody is asked again.
        undone = await pc.approver.wait("file_changes", await pc.approver.send("undo_file_change", change=listed["changes"][0]["id"]))
        assert undone["ok"] and not os.path.exists(path) and undone["changes"][0]["what"].startswith("Undo")
        again = await pc.approver.wait("file_changes", await pc.approver.send("undo_file_change", change=listed["changes"][0]["id"]))
        assert not again["ok"] and "already" in again["error"]
        empty = await pc.approver.wait("file_changes", await pc.approver.send("empty_file_history"))
        assert empty["ok"] and empty["changes"] == []
        assert not (await pc.caller.call("empty_history"))["ok"]

    run(tmp_path, scenario)


@pytest.mark.parametrize("how", ["turbo", "auto_edit", {"autoApproveDestructive": True}, {"requireApprovalForDestructive": False}])
def test_a_call_that_needs_no_asking_carries_its_approval(tmp_path, how):
    async def scenario(pc):
        (pc.work / "a.txt").write_bytes(b"1\n")
        (pc.work / ".env").write_bytes(b"K=1\n")
        if isinstance(how, str):
            assert (await pc.approver.wait("approval_mode", await pc.approver.send("set_approval_mode", mode=how)))["ok"]
        if how == "auto_edit":  # edits run, but never on a secret, and a delete is no edit
            read = await pc.caller.call("read_file", path=pc.at("a.txt"))
            written = await pc.caller.call("write_file", path=pc.at("a.txt"), content="2\n", version=read["text"].split("Version ")[1][:12])
            assert written["ok"], written
            for tool, arguments in (("edit_file", {"path": pc.at(".env"), "old_text": "1", "new_text": "2"}), ("delete_file", {"path": pc.at("a.txt")})):
                asked, result = await answered(pc, False, tool, **arguments)
                assert not result["ok"]
            assert (pc.work / ".env").read_bytes() == b"K=1\n"
        else:
            assert (await pc.caller.call("delete_file", path=pc.at("a.txt")))["ok"]
            assert (await pc.caller.call("read_file", path=pc.at(".env")))["ok"]

    run(tmp_path, scenario, **(how if isinstance(how, dict) else {}))


def test_the_log_and_the_progress_never_hold_what_a_file_says(tmp_path, monkeypatch):
    lines = []
    monkeypatch.setattr(bridge, "log", lines.append)

    async def scenario(pc):
        (pc.work / "a.txt").write_bytes(b"isi rahasia\n")
        assert "isi rahasia" in (await pc.caller.call("read_file", path=pc.at("a.txt")))["text"]
        await pc.caller.send("ping"), await pc.caller.wait("pong")
        assert not [m for m in pc.caller.other if "isi rahasia" in json.dumps(m)]
        assert not [line for line in lines if "isi rahasia" in line]

    run(tmp_path, scenario)


# -- the gate alone ----------------------------------------------------------

def judged(verdict, server_id="files", **config):
    async def judge(_tool, _arguments):
        return verdict

    return asyncio.run(gate_tool_call(SimpleNamespace(judge=judge), server_id, "edit_file", {"path": "x"}, config))


def test_the_gate_asks_the_files_server_and_nobody_else():
    decision = judged({"level": "ask", "category": "sensitive_write", "reason": "why", "paths": ["C:\\a"]})
    assert decision == ToolGateDecision(True, "sensitive_write", "why", ("C:\\a",))
    assert not mode_auto_approves("auto_edit", "edit_file", decision, {}) and mode_auto_approves("turbo", "edit_file", decision, {})
    assert not judged({"level": "ok"}).requires_approval
    assert judged({"level": "ok"}, extraDestructiveTools=["files/edit_file"]).requires_approval
    # A server that is not ours does not get to rate itself.
    assert judged({"level": "ok"}, server_id="android").requires_approval
    # An own server the user once named "files" knows no such question: the general rules count.
    assert judged(None).category == "safe"
    assert call_meta("android", decision, 5) == {} and call_meta("files", decision, 5)["meta"]["snapgent/approved"] == ["C:\\a"]


def test_the_gateway_uses_the_same_gate_and_never_an_old_answer(tmp_path):
    """Through a subagent: what the user approved goes along, and a read is read again."""
    calls = []

    async def judge(tool, _arguments):
        return {"level": "ask", "category": "destructive_tool", "reason": "Delete a", "paths": ["C:\\a"]} if tool == "delete_file" else {"level": "ok"}

    async def call_tool(name, arguments, timeout, meta=None):
        calls.append((name, meta))
        return {"content": [{"type": "text", "text": f"answer {len(calls)}"}]}

    async def approve(**asked):
        assert asked["reason"] == "Delete a" and asked["server_id"] == "files"
        return {"approved": True}

    names = ["read_file", "read_file", "delete_file"]
    tools = [{"name": name, "description": name, "inputSchema": {"type": "object", "properties": {}}} for name in set(names)]
    server = SimpleNamespace(server_id="files", alive=True, tools=tools, judge=judge, call_tool=call_tool)
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"ai": {}}), encoding="utf-8")
    gateway = ai_gateway.AIGateway(config)
    gateway.approval_requester = approve
    turns = iter([*names, None])

    async def completion(**_kwargs):
        name = next(turns)
        message = {"role": "assistant", "content": "done"} if name is None else {"role": "assistant", "content": "", "tool_calls": [
            {"id": f"c{len(calls)}", "type": "function", "function": {"name": name, "arguments": "{\"path\": \"C:/a\"}"}}]}
        return {"ok": True, "provider": "p", "model": "m", "message": message, "content": message["content"]}

    gateway.chat_completion = completion
    result = asyncio.run(gateway.run_subagent(task="t", target_server="files", mcp_servers={"files": server}, provider="p"))
    assert result["ok"], result
    assert [name for name, _meta in calls] == names
    assert calls[2][1]["snapgent/approved"] == ["C:\\a"] and calls[0][1]["snapgent/approved"] == []
    assert all(meta["snapgent/until"] > 0 for _name, meta in calls)
