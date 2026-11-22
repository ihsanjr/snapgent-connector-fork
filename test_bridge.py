import asyncio
import contextlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import bridge


MOCK_MCP = r"""
import json
import sys

for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request.get("method")
    if method == "initialize":
        result = {
            "protocolVersion": request["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "mock", "version": "1"},
        }
    elif method == "tools/list":
        result = {
            "tools": [{
                "name": "echo",
                "description": "Echo a message",
                "inputSchema": {"type": "object", "properties": {"message": {"type": "string"}}},
            }]
        }
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": request["params"]["arguments"]["message"]}]}
    else:
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": {"code": -32601, "message": "Method not found"},
        }), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
"""


MOCK_SLOW_MCP = "import time\n" + MOCK_MCP.replace(
    '    elif method == "tools/call":\n',
    '    elif method == "tools/call":\n'
    '        time.sleep(float(request["params"]["arguments"].get("delay", 0)))\n',
)


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    async def _recv_non_progress(self, client, timeout=10.0):
        while True:
            msg = json.loads(await asyncio.wait_for(client.recv(), timeout))
            if msg.get("type") != "tool_progress":
                return msg

    @contextlib.asynccontextmanager
    async def _ws_client(self, root, script):
        mock_path = root / "mock_mcp.py"
        mock_path.write_text(script, encoding="utf-8")
        config_path = root / "config.json"
        config_path.write_text(
            json.dumps(
                {"mcpServers": {"mock": {"command": sys.executable, "args": [str(mock_path)], "env": {}}}}
            ),
            encoding="utf-8",
        )
        manager = bridge.Bridge()
        with patch.object(bridge, "CONFIG_PATH", config_path):
            await manager.start_servers()
            try:
                async with bridge.websockets.serve(
                    manager.handle_client, "127.0.0.1", 0, max_size=None
                ) as server:
                    port = server.sockets[0].getsockname()[1]
                    async with bridge.websockets.connect(
                        f"ws://127.0.0.1:{port}", max_size=None
                    ) as client:
                        await client.recv()  # initial "connected" message
                        yield client
            finally:
                await manager.stop_servers()

    async def test_stdio_mcp_start_list_call_and_stop(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            mock_path = Path(temp_dir) / "mock_mcp.py"
            mock_path.write_text(MOCK_MCP, encoding="utf-8")
            server = bridge.MCPServer(
                "mock",
                {"command": sys.executable, "args": [str(mock_path)], "env": {}},
            )
            try:
                self.assertTrue(await server.start())
                self.assertTrue(server.alive)
                self.assertEqual([tool["name"] for tool in server.tools], ["echo"])
                result = await server.call_tool("echo", {"message": "hello"}, 2)
                self.assertEqual(result["content"][0]["text"], "hello")
            finally:
                await server.stop()
            self.assertFalse(server.alive)

    async def test_large_response_line_is_received(self):
        # Regression: a single JSON line larger than asyncio's default 64 KB
        # stream limit used to kill the stdout reader while the process stayed
        # alive, so every later request timed out.
        with tempfile.TemporaryDirectory() as temp_dir:
            mock_path = Path(temp_dir) / "mock_mcp.py"
            mock_path.write_text(MOCK_MCP, encoding="utf-8")
            server = bridge.MCPServer(
                "mock",
                {"command": sys.executable, "args": [str(mock_path)], "env": {}},
            )
            try:
                self.assertTrue(await server.start())
                big_message = "x" * 200_000
                result = await server.call_tool("echo", {"message": big_message}, 10)
                self.assertEqual(result["content"][0]["text"], big_message)
                self.assertTrue(server.alive)
                follow_up = await server.call_tool("echo", {"message": "still works"}, 10)
                self.assertEqual(follow_up["content"][0]["text"], "still works")
            finally:
                await server.stop()

    @unittest.skipIf(bridge.websockets is None, "websockets package is not installed")
    async def test_websocket_extension_protocol(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            mock_path = root / "mock_mcp.py"
            mock_path.write_text(MOCK_MCP, encoding="utf-8")
            config_path = root / "config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "mcpServers": {
                            "mock": {
                                "command": sys.executable,
                                "args": [str(mock_path)],
                                "env": {},
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            manager = bridge.Bridge()
            with patch.object(bridge, "CONFIG_PATH", config_path):
                await manager.start_servers()
                try:
                    async with bridge.websockets.serve(
                        manager.handle_client, "127.0.0.1", 0
                    ) as server:
                        port = server.sockets[0].getsockname()[1]
                        async with bridge.websockets.connect(f"ws://127.0.0.1:{port}") as client:
                            connected = json.loads(await client.recv())
                            self.assertEqual(connected["type"], "connected")
                            self.assertEqual(connected["servers"][0]["id"], "mock")

                            await client.send(json.dumps({"id": 1, "type": "list_tools"}))
                            tools = json.loads(await client.recv())
                            self.assertEqual(tools["type"], "tools")
                            self.assertEqual(tools["tools"][0]["server"], "mock")

                            await client.send(
                                json.dumps(
                                    {
                                        "id": 2,
                                        "type": "call_tool",
                                        "name": "echo",
                                        "arguments": {"message": "round trip"},
                                        "timeout": 2000,
                                    }
                                )
                            )
                            result = await self._recv_non_progress(client, 5.0)
                            self.assertTrue(result["ok"])
                            self.assertEqual(result["text"], "round trip")
                finally:
                    await manager.stop_servers()

    @unittest.skipIf(bridge.websockets is None, "websockets package is not installed")
    async def test_slow_tool_call_does_not_block_ping(self):
        # Regression: requests used to be handled inline in the socket read loop,
        # so one slow tool call stopped the bridge from reading pings/pongs.
        with tempfile.TemporaryDirectory() as temp_dir:
            async with self._ws_client(Path(temp_dir), MOCK_SLOW_MCP) as client:
                await client.send(
                    json.dumps(
                        {
                            "id": 1,
                            "type": "call_tool",
                            "name": "echo",
                            "arguments": {"message": "slow", "delay": 1.5},
                            "timeout": 10000,
                        }
                    )
                )
                await client.send(json.dumps({"id": 2, "type": "ping"}))
                first = await self._recv_non_progress(client, 1.0)
                self.assertEqual(first["type"], "pong")
                second = await self._recv_non_progress(client, 8.0)
                self.assertTrue(second["ok"])
                self.assertEqual(second["text"], "slow")

    @unittest.skipIf(bridge.websockets is None, "websockets package is not installed")
    async def test_large_tool_result_over_websocket(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            async with self._ws_client(Path(temp_dir), MOCK_MCP) as client:
                big_message = "y" * 400_000
                await client.send(
                    json.dumps(
                        {
                            "id": 1,
                            "type": "call_tool",
                            "name": "echo",
                            "arguments": {"message": big_message},
                            "timeout": 20000,
                        }
                    )
                )
                result = await self._recv_non_progress(client, 20.0)
                self.assertTrue(result["ok"])
                self.assertEqual(result["text"], big_message)

    async def test_oversized_mcp_line_does_not_kill_server(self):
        # Regression: a response line over the stream limit used to kill the
        # stdout reader, mark the server dead and trigger a restart.
        original = asyncio.create_subprocess_exec

        async def small_limit(*args, **kwargs):
            kwargs["limit"] = 64 * 1024
            return await original(*args, **kwargs)

        with tempfile.TemporaryDirectory() as temp_dir:
            mock_path = Path(temp_dir) / "mock_mcp.py"
            mock_path.write_text(MOCK_MCP, encoding="utf-8")
            server = bridge.MCPServer(
                "mock",
                {"command": sys.executable, "args": [str(mock_path)], "env": {}},
            )
            try:
                with patch.object(bridge.asyncio, "create_subprocess_exec", small_limit):
                    self.assertTrue(await server.start())
                with self.assertRaises(RuntimeError) as ctx:
                    await server.call_tool("echo", {"message": "x" * 400_000}, 10)
                self.assertIn("too large", str(ctx.exception))
                self.assertTrue(server.alive)
                follow_up = await server.call_tool("echo", {"message": "still works"}, 10)
                self.assertEqual(follow_up["content"][0]["text"], "still works")
            finally:
                await server.stop()

    def test_load_config_skips_disabled_mcp_servers(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            cfg_path = Path(temp_dir) / "config.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "mcpServers": {
                            "vscode": {"command": "py", "args": ["vscode_mcp.py"], "enabled": True},
                            "roblox": {"command": "StudioMCP.exe", "args": ["--stdio"], "enabled": False},
                            "antigravity": {"command": "py", "args": ["antigravity_mcp.py"]},
                        }
                    }
                ),
                encoding="utf-8",
            )
            manager = bridge.Bridge()
            with patch.object(bridge, "CONFIG_PATH", cfg_path):
                loaded = manager.load_config()
            self.assertIn("vscode", loaded)
            self.assertIn("antigravity", loaded)
            self.assertNotIn("roblox", loaded)

    def test_duplicate_tool_names_are_server_qualified(self):
        first = bridge.MCPServer("roblox", {})
        second = bridge.MCPServer("effectcraft", {})
        first.process = SimpleNamespace(returncode=None)
        second.process = SimpleNamespace(returncode=None)
        first.ready = second.ready = True
        first.tools = [{"name": "get_state"}]
        second.tools = [{"name": "get_state"}]

        manager = bridge.Bridge()
        manager.servers = {"roblox": first, "effectcraft": second}
        manager._rebuild_catalog()

        self.assertEqual(
            [tool["name"] for tool in manager._catalog],
            ["roblox/get_state", "effectcraft/get_state"],
        )
        self.assertIs(manager._resolve_tool("effectcraft/get_state")[0], second)
        self.assertIsNone(manager._resolve_tool("get_state")[0])

    async def test_execute_browser_chat_without_extension_returns_error(self):
        manager = bridge.Bridge()
        res = await manager.execute_browser_chat(
            provider="gemini",
            messages=[{"role": "user", "content": "ping"}],
        )
        self.assertFalse(res["ok"])
        self.assertIn("No Snapgent browser extension", res["error"])

    @unittest.skipIf(bridge.websockets is None, "websockets package is not installed")
    async def test_execute_browser_chat_roundtrip_over_websocket(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            manager = bridge.Bridge()
            with patch.object(bridge, "CONFIG_PATH", Path(temp_dir) / "config.json"):
                server = await bridge.websockets.serve(
                    manager.handle_client,
                    "127.0.0.1",
                    0,
                    max_size=None,
                )
                port = server.sockets[0].getsockname()[1]
                try:
                    async with bridge.websockets.connect(f"ws://127.0.0.1:{port}") as client:
                        connected_msg = json.loads(await asyncio.wait_for(client.recv(), timeout=5.0))
                        self.assertEqual(connected_msg["type"], "connected")

                        task = asyncio.create_task(
                            manager.execute_browser_chat(
                                provider="claude",
                                messages=[
                                    {"role": "system", "content": "Be brief."},
                                    {"role": "user", "content": "Say hi"},
                                ],
                                timeout=30.0,
                            )
                        )
                        req = json.loads(await asyncio.wait_for(client.recv(), timeout=5.0))
                        self.assertEqual(req["type"], "browser_chat")
                        self.assertEqual(req["provider"], "claude")
                        self.assertIn("[SYSTEM]", req["task"])
                        self.assertIn("Say hi", req["task"])

                        await client.send(
                            json.dumps(
                                {
                                    "type": "browser_chat_result",
                                    "id": req["id"],
                                    "ok": True,
                                    "provider": "claude",
                                    "result": "hello from browser tab",
                                }
                            )
                        )
                        res = await asyncio.wait_for(task, timeout=5.0)
                        self.assertTrue(res["ok"])
                        self.assertEqual(res["provider"], "claude")
                        self.assertEqual(res["content"], "hello from browser tab")
                finally:
                    server.close()
                    await server.wait_closed()

    @unittest.skipIf(bridge.websockets is None, "websockets package is not installed")
    async def test_execute_browser_chat_fails_immediately_on_extension_disconnect(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            manager = bridge.Bridge()
            with patch.object(bridge, "CONFIG_PATH", Path(temp_dir) / "config.json"):
                server = await bridge.websockets.serve(
                    manager.handle_client,
                    "127.0.0.1",
                    0,
                    max_size=None,
                )
                port = server.sockets[0].getsockname()[1]
                try:
                    client = await bridge.websockets.connect(f"ws://127.0.0.1:{port}")
                    connected_msg = json.loads(await asyncio.wait_for(client.recv(), timeout=5.0))
                    self.assertEqual(connected_msg["type"], "connected")

                    task = asyncio.create_task(
                        manager.execute_browser_chat(
                            provider="gemini",
                            messages=[{"role": "user", "content": "Hello before drop"}],
                            timeout=60.0,
                        )
                    )
                    req = json.loads(await asyncio.wait_for(client.recv(), timeout=5.0))
                    self.assertEqual(req["type"], "browser_chat")

                    # Drop the extension connection before replying.
                    await client.close()

                    res = await asyncio.wait_for(task, timeout=5.0)
                    self.assertFalse(res["ok"])
                    self.assertIn("disconnected", res["error"].lower())
                    self.assertEqual(len(manager._browser_pending), 0)
                    self.assertEqual(len(manager._browser_pending_clients), 0)
                finally:
                    server.close()
                    await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
