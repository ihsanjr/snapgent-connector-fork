import asyncio
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace

import ai_gateway


class _MockOpenAIHandler(BaseHTTPRequestHandler):
    fail_once = False
    fail_status = 503
    tool_mode = False
    tool_name = "echo"
    tool_args = {"message": "hello-from-mcp"}
    call_count = 0

    def log_message(self, format, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        _MockOpenAIHandler.call_count += 1

        if _MockOpenAIHandler.fail_once:
            _MockOpenAIHandler.fail_once = False
            status_code = _MockOpenAIHandler.fail_status
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": f"Mock HTTP {status_code}"}}).encode("utf-8"))
            return

        messages = body.get("messages", [])
        has_tool_result = any(m.get("role") == "tool" for m in messages)

        if _MockOpenAIHandler.tool_mode and not has_tool_result:
            resp = {
                "id": "chatcmpl-tool",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_1",
                                    "type": "function",
                                    "function": {
                                        "name": _MockOpenAIHandler.tool_name,
                                        "arguments": json.dumps(_MockOpenAIHandler.tool_args),
                                    },
                                }
                            ],
                        },
                        "finish_reason": "tool_calls",
                    }
                ],
            }
        else:
            last_content = messages[-1].get("content", "") if messages else ""
            resp = {
                "id": "chatcmpl-ok",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": f"mock-reply:{last_content}"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 5, "completion_tokens": 5, "total_tokens": 10},
            }

        raw = json.dumps(resp).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class AIGatewayTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.mock_server = HTTPServer(("127.0.0.1", 0), _MockOpenAIHandler)
        cls.mock_port = cls.mock_server.server_address[1]
        cls.mock_thread = threading.Thread(target=cls.mock_server.serve_forever, daemon=True)
        cls.mock_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.mock_server.shutdown()
        cls.mock_server.server_close()

    def setUp(self):
        _MockOpenAIHandler.fail_once = False
        _MockOpenAIHandler.fail_status = 503
        _MockOpenAIHandler.tool_mode = False
        _MockOpenAIHandler.tool_name = "echo"
        _MockOpenAIHandler.tool_args = {"message": "hello-from-mcp"}
        _MockOpenAIHandler.call_count = 0

    def _make_config(self, root: Path, extra=None) -> Path:
        cfg = {
            "mcpServers": {},
            "aiProviders": {
                "primary": {
                    "type": "openai",
                    "baseUrl": f"http://127.0.0.1:{self.mock_port}/v1",
                    "apiKey": "${TEST_GW_API_KEY}",
                    "models": ["model-a"],
                    "defaultModel": "model-a",
                    "enabled": True,
                },
                "backup": {
                    "type": "openai",
                    "baseUrl": f"http://127.0.0.1:{self.mock_port}/v1",
                    "apiKey": "backup-key",
                    "models": ["model-b"],
                    "defaultModel": "model-b",
                    "enabled": True,
                },
            },
            "routing": {
                "defaultProvider": "primary",
                "fallbackChain": ["primary", "backup", "browser:gemini"],
                "subagentRouting": {"fast": ["primary", "browser:deepseek"]},
            },
        }
        if extra:
            cfg.update(extra)
        path = root / "config.json"
        path.write_text(json.dumps(cfg), encoding="utf-8")
        return path

    async def test_fallback_chain_and_browser_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            os.environ["TEST_GW_API_KEY"] = "secret-123"
            gw = ai_gateway.AIGateway(cfg_path)

            # Primary fails with 503 -> automatically falls back to backup.
            _MockOpenAIHandler.fail_once = True
            res = await gw.chat_completion(messages=[{"role": "user", "content": "ping"}])
            self.assertTrue(res["ok"])
            self.assertEqual(res["provider"], "backup")
            self.assertEqual(res["model"], "model-b")
            self.assertEqual(len(res["attempts"]), 2)
            self.assertFalse(res["attempts"][0]["ok"])
            self.assertTrue(res["attempts"][1]["ok"])

            # Browser fallback target is preserved in route resolution.
            candidates, browser_fb = gw.resolve_route(provider="primary", fallback=True)
            self.assertEqual(candidates, [("primary", "model-a"), ("backup", "model-b")])
            self.assertEqual(browser_fb, "gemini")

    async def test_headless_subagent_with_mcp_tool_loop(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            gw = ai_gateway.AIGateway(cfg_path)
            _MockOpenAIHandler.tool_mode = True

            called = []

            async def fake_call_tool(name, args, timeout):
                called.append((name, args))
                return {"content": [{"type": "text", "text": args.get("message", "")}], "isError": False}

            fake_server = SimpleNamespace(
                alive=True,
                tools=[{"name": "echo", "description": "Echo", "inputSchema": {"type": "object", "properties": {"message": {"type": "string"}}}}],
                call_tool=fake_call_tool,
            )

            res = await gw.run_subagent(
                task="Run echo",
                target_server="mock",
                mcp_servers={"mock": fake_server},
                provider="primary",
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["via"], "gateway")
            self.assertEqual(called, [("echo", {"message": "hello-from-mcp"})])
            self.assertIn("hello-from-mcp", res["result"])

    async def test_http_gateway_endpoints(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            gw = ai_gateway.AIGateway(cfg_path)
            fake_bridge = SimpleNamespace(gateway=gw, auth_token="test-token")
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            auth_hdr = {"Authorization": "Bearer test-token"}
            try:
                def _get(url):
                    req = urllib.request.Request(url, headers=auth_hdr, method="GET")
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, json.loads(r.read().decode("utf-8"))

                status, models_data = await asyncio.to_thread(_get, f"http://127.0.0.1:{port}/v1/models")
                self.assertEqual(status, 200)
                ids = [m["id"] for m in models_data["data"]]
                self.assertIn("primary/model-a", ids)
                self.assertIn("browser/gemini", ids)

                def _post(url, payload):
                    req = urllib.request.Request(
                        url,
                        data=json.dumps(payload).encode("utf-8"),
                        headers={"Content-Type": "application/json", **auth_hdr},
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, r.read().decode("utf-8")

                st, raw = await asyncio.to_thread(
                    _post,
                    f"http://127.0.0.1:{port}/v1/chat/completions",
                    {"model": "primary/model-a", "messages": [{"role": "user", "content": "hi"}]},
                )
                self.assertEqual(st, 200)
                parsed = json.loads(raw)
                self.assertEqual(parsed["choices"][0]["message"]["content"], "mock-reply:hi")

                st_sse, raw_sse = await asyncio.to_thread(
                    _post,
                    f"http://127.0.0.1:{port}/v1/chat/completions",
                    {"model": "primary/model-a", "stream": True, "messages": [{"role": "user", "content": "hi"}]},
                )
                self.assertEqual(st_sse, 200)
                self.assertIn("data: [DONE]", raw_sse)
            finally:
                server.close()
                await server.wait_closed()

    async def test_explicit_browser_model_and_api_to_browser_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            browser_calls = []

            async def fake_browser_executor(provider, messages, timeout):
                browser_calls.append((provider, messages, timeout))
                return {"ok": True, "provider": provider, "content": f"browser-reply:{provider}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=fake_browser_executor)

            # 1. Explicit browser/* model skips API candidates and calls browser_executor directly.
            candidates, browser_fb = gw.resolve_route(model="browser/claude", fallback=True)
            self.assertEqual(candidates, [])
            self.assertEqual(browser_fb, "claude")

            res = await gw.chat_completion(model="browser/claude", messages=[{"role": "user", "content": "hello"}])
            self.assertTrue(res["ok"])
            self.assertEqual(res["provider"], "browser")
            self.assertEqual(res["model"], "claude")
            self.assertEqual(res["content"], "browser-reply:claude")
            self.assertEqual(len(browser_calls), 1)
            self.assertEqual(browser_calls[0][0], "claude")

            # 2. When all API providers fail, chat_completion falls back to browser_executor.
            gw.providers["primary"]["baseUrl"] = "http://127.0.0.1:1/v1"
            gw.providers["backup"]["baseUrl"] = "http://127.0.0.1:1/v1"
            res_fb = await gw.chat_completion(messages=[{"role": "user", "content": "fallback please"}])
            self.assertTrue(res_fb["ok"])
            self.assertEqual(res_fb["provider"], "browser")
            self.assertEqual(res_fb["model"], "gemini")
            self.assertEqual(res_fb["content"], "browser-reply:gemini")
            self.assertEqual(len(browser_calls), 2)
            self.assertEqual(browser_calls[1][0], "gemini")
            self.assertTrue(any(not a["ok"] for a in res_fb["attempts"]))
            self.assertTrue(res_fb["attempts"][-1]["ok"])

    async def test_rate_limit_cooldown_and_metrics_endpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            gw = ai_gateway.AIGateway(cfg_path)
            gw.rate_limit_cooldown_s = 30.0

            # Primary hits HTTP 429 -> enters cooldown and falls back to backup.
            _MockOpenAIHandler.fail_once = True
            _MockOpenAIHandler.fail_status = 429
            res1 = await gw.chat_completion(messages=[{"role": "user", "content": "first"}])
            self.assertTrue(res1["ok"])
            self.assertEqual(res1["provider"], "backup")
            self.assertTrue(gw.is_in_cooldown("primary"))

            # Next request prioritizes backup directly (1 attempt) while primary is in cooldown.
            res2 = await gw.chat_completion(messages=[{"role": "user", "content": "second"}])
            self.assertTrue(res2["ok"])
            self.assertEqual(res2["provider"], "backup")
            self.assertEqual(len(res2["attempts"]), 1)

            # Verify /metrics and enriched /health endpoints.
            fake_bridge = SimpleNamespace(
                gateway=gw,
                auth_token="test-token",
                extension_ws=object(),
                servers={"vscode": SimpleNamespace(alive=True, tools=[{"name": "read_file"}])},
            )
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            try:
                def _get(url):
                    req = urllib.request.Request(url, headers={"Authorization": "Bearer test-token"}, method="GET")
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, json.loads(r.read().decode("utf-8"))

                st_m, metrics = await asyncio.to_thread(_get, f"http://127.0.0.1:{port}/metrics")
                self.assertEqual(st_m, 200)
                self.assertEqual(metrics["total_rate_limits"], 1)
                self.assertEqual(metrics["total_fallbacks"], 1)
                self.assertIn("primary", metrics["active_cooldowns"])

                st_h, health = await asyncio.to_thread(_get, f"http://127.0.0.1:{port}/health")
                self.assertEqual(st_h, 200)
                self.assertTrue(health["extension_connected"])
                self.assertEqual(health["mcp_servers"]["vscode"]["tools"], 1)
            finally:
                server.close()
                await server.wait_closed()

    async def test_readonly_tool_cache_in_subagent(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            gw = ai_gateway.AIGateway(cfg_path)
            gw.tool_cache_ttl_s = 10.0
            _MockOpenAIHandler.tool_mode = True
            _MockOpenAIHandler.tool_name = "read_file"
            _MockOpenAIHandler.tool_args = {"path": "README.md"}

            calls = []

            async def fake_call_tool(name, args, timeout):
                calls.append((name, args))
                return {"content": [{"type": "text", "text": "cached-file-content"}], "isError": False}

            fake_server = SimpleNamespace(
                alive=True,
                tools=[{"name": "read_file", "description": "Read", "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}}}],
                call_tool=fake_call_tool,
            )

            r1 = await gw.run_subagent(task="Read 1", target_server="mock", mcp_servers={"mock": fake_server}, provider="primary")
            r2 = await gw.run_subagent(task="Read 2", target_server="mock", mcp_servers={"mock": fake_server}, provider="primary")
            self.assertTrue(r1["ok"] and r2["ok"])
            self.assertEqual(len(calls), 1)
            metrics = gw.get_metrics()
            self.assertEqual(metrics["tool_cache_misses"], 1)
            self.assertEqual(metrics["tool_cache_hits"], 1)

    async def test_force_browser_loop_guard_and_concurrency(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            active = 0
            max_active = 0

            async def slow_browser_executor(provider, messages, timeout):
                nonlocal active, max_active
                active += 1
                max_active = max(max_active, active)
                await asyncio.sleep(0.05)
                active -= 1
                return {"ok": True, "provider": provider, "content": f"web:{provider}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=slow_browser_executor)
            gw.max_browser_concurrency = 2
            gw.max_gateway_depth = 2
            fake_bridge = SimpleNamespace(gateway=gw, auth_token="test-token")
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            try:
                def _post(url, payload, extra_headers=None):
                    hdrs = {"Content-Type": "application/json", "Authorization": "Bearer test-token"}
                    if extra_headers:
                        hdrs.update(extra_headers)
                    req = urllib.request.Request(
                        url,
                        data=json.dumps(payload).encode("utf-8"),
                        headers=hdrs,
                        method="POST",
                    )
                    try:
                        with urllib.request.urlopen(req, timeout=5) as r:
                            return r.status, json.loads(r.read().decode("utf-8"))
                    except urllib.error.HTTPError as err:
                        return err.code, json.loads(err.read().decode("utf-8"))

                # 1. force_browser header bypasses API providers and hits browser_executor directly.
                st, data = await asyncio.to_thread(
                    _post,
                    f"http://127.0.0.1:{port}/v1/chat/completions",
                    {"model": "primary/model-a", "messages": [{"role": "user", "content": "hi"}]},
                    {"X-Snapgent-Force-Browser": "true"},
                )
                self.assertEqual(st, 200)
                self.assertEqual(data["choices"][0]["message"]["content"], "web:gemini")
                self.assertEqual(data["snapgent_meta"]["provider"], "browser")

                # 2. Loop guard rejects requests at or above max_gateway_depth with HTTP 508.
                st_loop, loop_data = await asyncio.to_thread(
                    _post,
                    f"http://127.0.0.1:{port}/v1/chat/completions",
                    {"model": "primary/model-a", "messages": [{"role": "user", "content": "loop"}]},
                    {"X-Snapgent-Depth": "2"},
                )
                self.assertEqual(st_loop, 508)
                self.assertEqual(loop_data["error"]["type"], "loop_detected")

                # 3. Concurrency guard caps parallel browser_executor calls to max_browser_concurrency.
                results = await asyncio.gather(
                    *[
                        gw.chat_completion(
                            messages=[{"role": "user", "content": f"req-{i}"}],
                            force_browser=True,
                        )
                        for i in range(4)
                    ]
                )
                self.assertTrue(all(r["ok"] for r in results))
                self.assertLessEqual(max_active, 2)
            finally:
                server.close()
                await server.wait_closed()

    def test_parse_browser_tool_calls_handles_smart_quotes_and_inner_fences(self):
        tools = [
            {"function": {"name": "snapgent_get_snapgent_status"}},
            {"function": {"name": "build_files_list"}},
            {"function": {"name": "core_unknowns_show"}},
        ]
        curly_reply = (
            "I’ll check what’s already in the app folder and run the Snapgent status check.\n"
            "<tool_call>\n"
            "{“name”: “snapgent_get_snapgent_status”, “arguments”: {}}\n"
            "</tool_call>\n"
            "<tool_call>\n"
            "```json\n"
            "{“name”: “build_files_list”, “arguments”: {“path”: “app”, “depth”: 4}}\n"
            "```\n"
            "</tool_call>\n"
            "<tool_call>\n"
            "{\"name\": \"core_unknowns_show\", \"arguments\": {}}\n"
            "</tool_call>"
        )
        cleaned, calls = ai_gateway._parse_browser_tool_calls(curly_reply, tools)
        self.assertEqual([c["function"]["name"] for c in calls], [
            "snapgent_get_snapgent_status",
            "build_files_list",
            "core_unknowns_show",
        ])
        self.assertEqual(json.loads(calls[1]["function"]["arguments"]), {"path": "app", "depth": 4})
        self.assertNotIn("<tool_call>", cleaned)
        self.assertIn("I’ll check", cleaned)

        # Un-tagged bare JSON, ```json prose fences, and unclosed <tool_call> tags must NOT execute tools (SA-07).
        prose_only = (
            "Here is an example of the JSON format you could inspect:\n"
            "```json\n"
            '{"name": "build_files_list", "arguments": {"path": "app"}}\n'
            "```\n"
            '{"name": "core_unknowns_show", "arguments": {}}\n'
            "<tool_call>{\"name\": \"snapgent_get_snapgent_status\", \"arguments\": {}}"
        )
        prose_clean, prose_calls = ai_gateway._parse_browser_tool_calls(prose_only, tools)
        self.assertEqual(prose_calls, [])
        self.assertEqual(prose_clean, prose_only)

        # SA-03: _resolve_env_api_key only expands *_API_KEY / *_TOKEN excluding SNAPGENT_*, and _validate_base_url rejects bad schemes.
        os.environ["SNAPGENT_AUTH_TOKEN"] = "do-not-leak"
        os.environ["TEST_SAFE_TOKEN"] = "safe-tok"
        self.assertEqual(ai_gateway._resolve_env_api_key("${TEST_SAFE_TOKEN}"), "safe-tok")
        self.assertEqual(ai_gateway._resolve_env_api_key("${SNAPGENT_AUTH_TOKEN}"), "")
        self.assertEqual(ai_gateway._resolve_env_api_key("${PATH}"), "")
        with self.assertRaises(ValueError):
            ai_gateway._validate_base_url("file:///etc/passwd")
        with self.assertRaises(ValueError):
            ai_gateway._validate_base_url("https://example.com/${TEST_SAFE_TOKEN}")

        # Cross-provider rendered DOM artifacts inside <tool_call> (ChatGPT jsonCopy code, Gemini json prefix, Meta JSONTreeRaw▶)
        cross_provider_reply = (
            "<tool_call>\n"
            "jsonCopy code\n"
            "{\"name\": \"snapgent_get_snapgent_status\", \"arguments\": {}}\n"
            "</tool_call>\n"
            "<tool_call>json{“name”: “build_files_list”, “arguments”: {“path”: “app”}}</tool_call>\n"
            "<tool_call>JSONTreeRaw▶{\"name\":\"core_unknowns_show\",\"arguments\":{}}</tool_call>"
        )
        _, cross_calls = ai_gateway._parse_browser_tool_calls(cross_provider_reply, tools)
        self.assertEqual([c["function"]["name"] for c in cross_calls], [
            "snapgent_get_snapgent_status",
            "build_files_list",
            "core_unknowns_show",
        ])

        # Huge tool lists (e.g. Craft Anything 100 tools) compact neatly below provider truncation limits.
        huge_tools = [
            {
                "type": "function",
                "function": {
                    "name": f"tool_{i}",
                    "description": ("Very detailed explanation of tool behavior. " * 12).strip(),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "Verbose path description " * 10},
                            "items": {"type": "array", "items": {"type": "string"}},
                        },
                        "required": ["path"],
                    },
                },
            }
            for i in range(90)
        ]
        prompt_msgs = ai_gateway._inject_browser_tools_prompt([{"role": "user", "content": "hi"}], huge_tools)
        self.assertLess(len(prompt_msgs[0]["content"]), 30000)
        self.assertIn("- tool_0(path*: string, items?: [string])", prompt_msgs[0]["content"])

    async def test_browser_openai_tools_bridge_non_stream_and_sse_stream(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            seen_messages = []

            async def tool_browser_executor(provider, messages, timeout):
                seen_messages.append(messages)
                has_tool_res = any(m.get("role") == "tool" for m in messages)
                if not has_tool_res:
                    return {
                        "ok": True,
                        "provider": provider,
                        "content": (
                            "Inspecting project files.\n"
                            '<tool_call>{"name": "build_files_list", "arguments": {"path": "app"}}</tool_call>'
                        ),
                    }
                return {
                    "ok": True,
                    "provider": provider,
                    "content": "Project files verified and build succeeded.",
                }

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=tool_browser_executor)
            fake_bridge = SimpleNamespace(
                gateway=gw,
                auth_token="test-token",
                emergency_stopped=False,
                security={"requireAuth": True},
            )
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            tools_spec = [
                {
                    "type": "function",
                    "function": {
                        "name": "build_files_list",
                        "description": "List files in the Craft Anything workspace",
                        "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
                    },
                }
            ]
            try:
                def _post_raw(payload, headers=None, path="/v1/chat/completions"):
                    hdrs = {"Content-Type": "application/json"}
                    if headers:
                        hdrs.update(headers)
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}{path}",
                        data=json.dumps(payload).encode("utf-8"),
                        headers=hdrs,
                        method="POST",
                    )
                    try:
                        with urllib.request.urlopen(req, timeout=5) as r:
                            return r.status, r.read().decode("utf-8")
                    except urllib.error.HTTPError as err:
                        return err.code, err.read().decode("utf-8")

                # 1. SA-05 strict Bearer auth: unauthenticated native loopback AND placeholder Bearer key are rejected (401).
                st_unauth, _ = await asyncio.to_thread(
                    _post_raw,
                    {"model": "browser/gemini", "messages": [{"role": "user", "content": "hi"}]},
                )
                self.assertEqual(st_unauth, 401)
                st_placeholder, _ = await asyncio.to_thread(
                    _post_raw,
                    {"model": "browser/gemini", "messages": [{"role": "user", "content": "hi"}]},
                    {"Authorization": "Bearer placeholder-key"},
                )
                self.assertEqual(st_placeholder, 401)

                # 2. Valid Bearer token succeeds and translates browser <tool_call> to OpenAI tool_calls.
                auth_hdr = {"Authorization": "Bearer test-token"}
                st1, raw1 = await asyncio.to_thread(
                    _post_raw,
                    {
                        "model": "browser/gemini",
                        "messages": [{"role": "user", "content": "Build hello app"}],
                        "tools": tools_spec,
                    },
                    auth_hdr,
                )
                self.assertEqual(st1, 200)
                data1 = json.loads(raw1)
                choice1 = data1["choices"][0]
                self.assertEqual(choice1["finish_reason"], "tool_calls")
                tcs = choice1["message"]["tool_calls"]
                self.assertEqual(len(tcs), 1)
                self.assertEqual(tcs[0]["function"]["name"], "build_files_list")
                self.assertEqual(json.loads(tcs[0]["function"]["arguments"]), {"path": "app"})
                self.assertIn("OPENAI FUNCTION-CALLING BRIDGE", seen_messages[0][0]["content"])

                st_browser_unauth, _ = await asyncio.to_thread(
                    _post_raw,
                    {"model": "browser/gemini", "messages": [{"role": "user", "content": "hi"}]},
                    {"Sec-Fetch-Mode": "cors"},
                )
                self.assertEqual(st_browser_unauth, 401)

                # 3. Streaming SSE (`stream: true`) with tools emits delta.tool_calls and finish_reason="tool_calls".
                st_sse, raw_sse = await asyncio.to_thread(
                    _post_raw,
                    {
                        "model": "browser/gemini",
                        "stream": True,
                        "messages": [{"role": "user", "content": "Build hello app via stream"}],
                        "tools": tools_spec,
                    },
                    auth_hdr,
                )
                self.assertEqual(st_sse, 200)
                self.assertIn('"tool_calls"', raw_sse)
                self.assertIn('"finish_reason": "tool_calls"', raw_sse)
                self.assertIn("data: [DONE]", raw_sse)

                # 4. SA-05 & SA-08: /v1/subagents/batch defaults allow_tools=False and returns 503 under emergency stop.
                fake_bridge.emergency_stopped = True
                st_batch_stop, _ = await asyncio.to_thread(
                    _post_raw,
                    {"tasks": ["one"], "provider": "browser/gemini"},
                    auth_hdr,
                    "/v1/subagents/batch",
                )
                self.assertEqual(st_batch_stop, 503)
                fake_bridge.emergency_stopped = False

                seen_messages.clear()
                st_batch_ok, raw_batch = await asyncio.to_thread(
                    _post_raw,
                    {"tasks": ["hello"], "provider": "browser/gemini"},
                    auth_hdr,
                    "/v1/subagents/batch",
                )
                self.assertEqual(st_batch_ok, 200)
                self.assertTrue(json.loads(raw_batch)["ok"])
            finally:
                server.close()
                await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
