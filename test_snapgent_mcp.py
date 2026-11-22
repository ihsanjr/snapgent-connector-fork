import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import ai_gateway
import snapgent_mcp


class SnapgentMCPTests(unittest.IsolatedAsyncioTestCase):
    async def test_mcp_rpc_and_tools_against_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "mcpServers": {},
                        "aiProviders": {},
                        "routing": {
                            "defaultProvider": "",
                            "defaultBrowserProvider": "gemini",
                            "fallbackChain": ["browser:gemini"],
                            "subagentRouting": {},
                        },
                    }
                ),
                encoding="utf-8",
            )

            captured = []

            async def fake_browser_executor(provider, messages, timeout):
                captured.append((provider, messages, timeout))
                return {"ok": True, "provider": provider, "content": f"reply-from-{provider}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=fake_browser_executor)
            fake_bridge = SimpleNamespace(gateway=gw, auth_token="mcp-test-token", clients={object()}, servers={})
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="mcp-test-token")
            port = server.sockets[0].getsockname()[1]
            base_url = f"http://127.0.0.1:{port}"

            try:
                init_resp = snapgent_mcp.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
                self.assertEqual(init_resp["result"]["serverInfo"]["name"], "snapgent-mcp")

                list_resp = snapgent_mcp.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
                tool_names = [t["name"] for t in list_resp["result"]["tools"]]
                self.assertEqual(
                    tool_names,
                    [
                        "ask_browser_subagent",
                        "run_parallel_subagents",
                        "trigger_emergency_stop",
                        "get_snapgent_status",
                        "list_snapgent_models",
                    ],
                )

                status_resp = await asyncio.to_thread(
                    snapgent_mcp.handle_rpc,
                    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_snapgent_status", "arguments": {}}},
                    base_url,
                    "mcp-test-token",
                )
                self.assertFalse(status_resp["result"]["isError"])
                self.assertIn('"extension_connected": true', status_resp["result"]["content"][0]["text"])

                models_resp = await asyncio.to_thread(
                    snapgent_mcp.handle_rpc,
                    {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "list_snapgent_models", "arguments": {}}},
                    base_url,
                    "mcp-test-token",
                )
                self.assertFalse(models_resp["result"]["isError"])
                self.assertIn("browser/gemini", models_resp["result"]["content"][0]["text"])

                ask_resp = await asyncio.to_thread(
                    snapgent_mcp.handle_rpc,
                    {
                        "jsonrpc": "2.0",
                        "id": 5,
                        "method": "tools/call",
                        "params": {
                            "name": "ask_browser_subagent",
                            "arguments": {"task": "hello craft", "provider": "claude"},
                        },
                    },
                    base_url,
                    "mcp-test-token",
                )
                self.assertFalse(ask_resp["result"]["isError"])
                self.assertEqual(ask_resp["result"]["content"][0]["text"], "reply-from-claude")
                self.assertEqual(captured[0][0], "claude")
            finally:
                server.close()
                await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
