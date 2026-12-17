import asyncio
import json
import os
import re
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import ai_gateway

READ_FILE_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "parameters": {"type": "object", "properties": {"Path": {"type": "string"}}, "required": ["Path"]},
        },
    }
]


def _calls_shown_in(prompt):
    """Every tool call a prompt shows, with the code block around it if it has one."""
    return re.findall(r"^(?:````xml\n)?<tool_call\b[\s\S]*?</tool_call>(?:\n````)?", prompt, re.MULTILINE)


def _as_page_text(markdown):
    """What can be read from a page that shows `markdown`: code as it is, under the block's label;
    outside of code no HTML tags, no emphasis marks and no backslash before punctuation."""
    out = []
    fence = ""
    for line in markdown.split("\n"):
        mark = re.match(r"(`{3,})(\w*)\s*$", line)
        if fence:
            if mark and len(mark.group(1)) >= len(fence) and not mark.group(2):
                fence = ""
            else:
                out.append(line)
        elif mark:
            fence = mark.group(1)
            out.append(mark.group(2))
        else:
            line = re.sub(r"</?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?>", "", line)
            line = re.sub(r"(?<!\w)(\*\*|__|\*|_)(?=\S)(.+?)(?<=\S)\1(?!\w)", r"\2", line)
            out.append(re.sub(r"\\([!-/:-@\[-`{-~])", r"\1", line))
    return "\n".join(out)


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

    async def test_health_tells_a_browser_from_other_clients(self):
        import bridge as bridge_mod

        with tempfile.TemporaryDirectory() as tmp:
            b = bridge_mod.Bridge(
                auth_token="test-token",
                token_path=Path(tmp) / "auth-token",
                approver_token_path=Path(tmp) / "approver-token",
            )
            server = await ai_gateway.start_http_gateway(b, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]

            def extension_connected():
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/health", headers={"Authorization": "Bearer test-token"}
                )
                with urllib.request.urlopen(req, timeout=5) as r:
                    return json.loads(r.read().decode("utf-8"))["extension_connected"]

            try:
                self.assertFalse(await asyncio.to_thread(extension_connected))
                for client_type, expected in (("vscode", False), ("unknown", False), ("extension", True)):
                    client = object()
                    b.clients.add(client)
                    b._client_meta[client] = {"client_type": client_type}
                    self.assertEqual(await asyncio.to_thread(extension_connected), expected, client_type)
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

    def test_tool_prompt_keeps_a_system_message_that_comes_in_parts(self):
        tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object", "properties": {}}}}]
        rules = 'Rule one: say "ok".\nRule two: use C:\\work.'
        messages = [
            {"role": "system", "content": [{"type": "text", "text": rules}, {"type": "text", "text": "Rule three."}]},
            {"role": "user", "content": "hi"},
        ]
        prompt = ai_gateway._flatten_browser_messages(ai_gateway._inject_browser_tools_prompt(messages, tools))
        self.assertTrue(prompt.startswith(f"[SYSTEM]\n{rules}\nRule three.\n\n[OPENAI FUNCTION-CALLING BRIDGE"), prompt[:200])
        self.assertIsInstance(messages[0]["content"], list)  # the caller's messages stay as they were

    def test_tool_prompt_ends_with_the_call_format(self):
        # A long system message puts the protocol far above the question. A web AI then asks the
        # user for an upload instead of calling a tool.
        messages = [{"role": "system", "content": "Rules."}, {"role": "user", "content": "Read a.txt"}]
        for provider in ("chatgpt", "gemini", "aimode", ""):
            with self.subTest(provider=provider):
                out = ai_gateway._inject_browser_tools_prompt(messages, READ_FILE_TOOLS, provider)
                self.assertEqual(out[1], messages[1])
                self.assertEqual(out[-1]["role"], "system")
                self.assertLess(len(out[-1]["content"]), 700)
                prompt = ai_gateway._flatten_browser_messages(out)
                self.assertGreater(prompt.rfind("</tool_call>"), prompt.find("Read a.txt"))
        self.assertEqual(ai_gateway._inject_browser_tools_prompt(messages, []), messages)

    def test_every_call_a_prompt_shows_survives_the_page(self):
        # The page shows an answer as Markdown. Gemini wrote `<arg>` outside of a code block, the page
        # took the tags out, and the bare values that were left could not be read as a call.
        earlier_call = {"id": "call_1", "type": "function", "function": {"name": "read_file", "arguments": '{"Path": "pkg/__init__.py"}'}}
        messages = [
            {"role": "user", "content": "Read it"},
            {"role": "assistant", "content": "Reading.", "tool_calls": [earlier_call]},
            {"role": "tool", "name": "read_file", "tool_call_id": "call_1", "content": "x = 1"},
        ]
        for provider in ("gemini", "aimode", "claude", ""):
            with self.subTest(provider=provider):
                prompt = ai_gateway._flatten_browser_messages(
                    ai_gateway._inject_browser_tools_prompt(messages, READ_FILE_TOOLS, provider)
                )
                shown = _calls_shown_in(prompt)
                self.assertEqual(len(shown), 3)  # the protocol, the earlier call, the reminder
                self.assertNotIn("<arg", prompt)
                for example in shown:
                    example = example.replace("tool_name_here", "read_file").replace('"param"', '"Path"')
                    _, calls = ai_gateway._parse_browser_tool_calls(_as_page_text(example), READ_FILE_TOOLS)
                    self.assertEqual([c["function"]["name"] for c in calls], ["read_file"], example)
                _, calls = ai_gateway._parse_browser_tool_calls(_as_page_text(shown[1]), READ_FILE_TOOLS)
                self.assertEqual(json.loads(calls[0]["function"]["arguments"]), {"Path": "pkg/__init__.py"})
        self.assertIn("tool_calls", messages[1])  # the caller's messages stay as they were

    def test_chatgpt_keeps_the_arg_form_in_a_code_block(self):
        messages = [{"role": "user", "content": "Read a.txt"}]
        prompt = ai_gateway._flatten_browser_messages(
            ai_gateway._inject_browser_tools_prompt(messages, READ_FILE_TOOLS, "chatgpt")
        )
        shown = _calls_shown_in(prompt)
        self.assertEqual(len(shown), 2)
        for example in shown:
            self.assertTrue(example.startswith('````xml\n<tool_call name="'), example)
            self.assertIn("<arg ", _as_page_text(example))

    async def test_retry_after_lost_arg_tags_shows_a_form_that_survives(self):
        # The reply is what Gemini's page showed on 2026-12-17, twice in a row: the retry asked for
        # the form that had just been lost.
        lost = (
            '<tool_call name="run_command">\ndir\n5000\nList workspace directory\n</tool_call>\n'
            '<tool_call name="read_file">\nC:/Users/me/.gemini/references/core.md\n</tool_call>'
        )
        self.assertEqual(lost, _as_page_text(
            '<tool_call name="run_command">\n<arg name="CommandLine">dir</arg>\n<arg name="WaitMsBeforeAsync">5000</arg>\n'
            '<arg name="toolSummary">List workspace directory</arg>\n</tool_call>\n'
            '<tool_call name="read_file">\n<arg name="Path">C:/Users/me/.gemini/references/core.md</arg>\n</tool_call>'
        ))
        for provider in ("gemini", "chatgpt"):
            seen = []

            async def executor(provider, messages, timeout):
                seen.append(messages)
                if len(seen) == 1:
                    return {"ok": True, "provider": provider, "content": lost}
                example = _calls_shown_in(str(messages[-1]["content"]))[-1]
                reply = example.replace("tool_name_here", "read_file").replace('"param"', '"Path"')
                return {"ok": True, "provider": provider, "content": _as_page_text(reply)}

            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as tmp:
                gw = ai_gateway.AIGateway(self._make_config(Path(tmp)), browser_executor=executor)
                res = await gw.chat_completion(
                    model=f"browser/{provider}",
                    messages=[{"role": "user", "content": "hello"}],
                    tools=READ_FILE_TOOLS,
                )
                self.assertEqual(len(seen), 2)
                self.assertEqual(seen[1][-1]["role"], "user")
                calls = res["message"].get("tool_calls") or []
                self.assertEqual([c["function"]["name"] for c in calls], ["read_file"])
                self.assertEqual(list(json.loads(calls[0]["function"]["arguments"])), ["Path"])

    async def test_call_form_follows_the_web_ai_that_answers(self):
        # A prompt too long for AI Mode goes to another web AI, which needs its own form.
        seen = []

        async def executor(provider, messages, timeout):
            seen.append((provider, ai_gateway._flatten_browser_messages(messages)))
            return {"ok": True, "provider": provider, "content": "done"}

        caps = {"aimode": {**ai_gateway.BROWSER_PROVIDER_CAPABILITIES["aimode"], "overflow_reroute": "chatgpt"}}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(ai_gateway.BROWSER_PROVIDER_CAPABILITIES, caps):
            gw = ai_gateway.AIGateway(self._make_config(Path(tmp)), browser_executor=executor)
            for text in ("short", "x" * 40000):
                await gw.chat_completion(
                    model="browser/aimode",
                    messages=[{"role": "user", "content": text}],
                    tools=READ_FILE_TOOLS,
                )
        self.assertEqual([provider for provider, _ in seen], ["aimode", "chatgpt"])
        self.assertNotIn("<arg ", seen[0][1])
        self.assertIn("<arg ", seen[1][1])

    def test_tool_call_in_a_code_block_leaves_no_block_remains(self):
        tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object", "properties": {"Path": {"type": "string"}}}}}]
        call = '<tool_call name="read_file">\n<arg name="Path">a.txt</arg>\n</tool_call>'
        for content, rest in [
            (f"````xml\n{call}\n````", ""),  # the reply as the web AI wrote it
            (f"XML\n{call}\n", ""),  # the same reply as page text: the block's label stays
            (f"I read it first.\nxml\n{call}\nXML\n{call}", "I read it first."),
            (f"The file is XML\n{call}", "The file is XML"),
        ]:
            with self.subTest(content=content):
                text, calls = ai_gateway._parse_browser_tool_calls(content, tools)
                self.assertEqual(text, rest)
                self.assertEqual(json.loads(calls[0]["function"]["arguments"]), {"Path": "a.txt"})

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

    async def test_phase4_aimode_presets_raw_arg_coercion_retry_and_usage(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(
                Path(tmp),
                extra={
                    "routing": {
                        "defaultProvider": "primary",
                        "defaultBrowserProvider": "aimode:4-carbon",
                        "fallbackChain": ["backup"],
                        "temporaryBrowserChat": True,
                        "browserModels": {
                            "carbon": "browser/aimode:4-carbon",
                            "argon": "browser/gemini:argon:high",
                        },
                    }
                },
            )
            exec_calls = []

            async def rich_browser_executor(
                provider,
                messages,
                timeout,
                temporary=True,
                model_preset="",
                thinking_level="",
                reuse_worker=True,
            ):
                exec_calls.append(
                    {
                        "provider": provider,
                        "timeout": timeout,
                        "temporary": temporary,
                        "model_preset": model_preset,
                        "thinking_level": thinking_level,
                        "reuse_worker": reuse_worker,
                        "messages": messages,
                    }
                )
                last_user = str([m for m in messages if m.get("role") == "user"][-1].get("content") or "")
                if "RAW_RUST" in last_user:
                    return {
                        "ok": True,
                        "provider": provider,
                        "content": (
                            'Writing main.rs.\n'
                            '<tool_call name="build_file_write">\n'
                            '<arg name="path">src/main.rs</arg>\n'
                            '<arg name="content">fn main() {\n    println!("hello");\n}\n</arg>\n'
                            '<arg name="overwrite">true</arg>\n'
                            '</tool_call>'
                        ),
                    }
                if "RETRY_FIX" in last_user and len(exec_calls) == 2:
                    return {
                        "ok": True,
                        "provider": provider,
                        "content": '<tool_call name="build_files_list"><arg name="path">app</arg>',
                    }
                if "Retry ONCE using exact delimiters" in last_user and any("RETRY_FIX" in str(m.get("content") or "") for m in messages):
                    return {
                        "ok": True,
                        "provider": provider,
                        "content": '<tool_call name="build_files_list"><arg name="path">app</arg></tool_call>',
                    }
                if "ALWAYS_BROKEN" in last_user or any("ALWAYS_BROKEN" in str(m.get("content") or "") for m in messages):
                    return {
                        "ok": True,
                        "provider": provider,
                        "content": 'Partial note.\n<tool_call name="build_file_write"><arg name="content">' + ("X" * 2000),
                    }
                return {"ok": True, "provider": provider, "content": f"ok:{provider}:{model_preset}:{thinking_level}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=rich_browser_executor)

            # 1. Preset resolution & /v1/models exposure.
            model_ids = [m["id"] for m in gw.list_models()]
            self.assertIn("browser/aimode", model_ids)
            self.assertIn("browser/aimode:4-carbon", model_ids)
            self.assertIn("browser/gemini:argon:high", model_ids)
            self.assertEqual(gw.resolve_route(model="browser/aimode:4-carbon"), ([], "aimode:4-carbon"))
            self.assertEqual(gw.resolve_route(model="carbon"), ([], "aimode:4-carbon"))
            self.assertEqual(gw.resolve_route(model="browser/gemini:argon:high"), ([], "gemini:argon:high"))

            tools_spec = [
                {
                    "type": "function",
                    "function": {
                        "name": "build_file_write",
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "path": {"type": "string"},
                                "content": {"type": "string"},
                                "overwrite": {"type": "boolean"},
                            },
                            "required": ["path", "content"],
                        },
                    },
                },
                {
                    "type": "function",
                    "function": {
                        "name": "build_files_list",
                        "parameters": {
                            "type": "object",
                            "properties": {"path": {"type": "string"}},
                        },
                    },
                },
            ]

            # 2. Raw <tool_call name><arg name> preserves multiline Rust and coerces boolean arg.
            res_raw = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "RAW_RUST"}],
                tools=tools_spec,
            )
            self.assertTrue(res_raw["ok"])
            self.assertEqual(res_raw["provider"], "browser")
            self.assertEqual(res_raw["model"], "aimode")
            self.assertEqual(exec_calls[0]["model_preset"], "4 Carbon")
            self.assertTrue(exec_calls[0]["temporary"])
            self.assertTrue(exec_calls[0]["reuse_worker"])
            tc0 = res_raw["message"]["tool_calls"][0]
            self.assertEqual(tc0["function"]["name"], "build_file_write")
            parsed_args = json.loads(tc0["function"]["arguments"])
            self.assertEqual(parsed_args["path"], "src/main.rs")
            self.assertIs(parsed_args["overwrite"], True)
            self.assertIn('println!("hello");', parsed_args["content"])
            self.assertGreater(res_raw["usage"]["total_tokens"], 0)

            # 3. Truncated <tool_call> retries once and recovers valid tool_calls.
            res_retry = await gw.chat_completion(
                model="browser/gemini:argon:high",
                messages=[{"role": "user", "content": "RETRY_FIX"}],
                tools=tools_spec,
            )
            self.assertTrue(res_retry["ok"])
            self.assertEqual(exec_calls[1]["model_preset"], "4 Argon")
            self.assertEqual(exec_calls[1]["thinking_level"], "high")
            self.assertEqual(res_retry["message"]["tool_calls"][0]["function"]["name"], "build_files_list")

            # 4. Persistently broken <tool_call> is stripped cleanly without leaking 2KB/40KB payload.
            res_broken = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "ALWAYS_BROKEN"}],
                tools=tools_spec,
            )
            self.assertTrue(res_broken["ok"])
            self.assertNotIn("<tool_call", res_broken["content"])
            self.assertLess(len(res_broken["content"]), 200)
            self.assertIn("Partial note.", res_broken["content"])

            # 5. HTTP JSON & SSE include non-zero usage telemetry.
            fake_bridge = SimpleNamespace(gateway=gw, auth_token="test-token")
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            auth_hdr = {"Content-Type": "application/json", "Authorization": "Bearer test-token"}
            try:
                def _post_http(payload):
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/v1/chat/completions",
                        data=json.dumps(payload).encode("utf-8"),
                        headers=auth_hdr,
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, r.read().decode("utf-8")

                st_j, raw_j = await asyncio.to_thread(
                    _post_http,
                    {"model": "browser/aimode:4-carbon", "messages": [{"role": "user", "content": "hello"}]},
                )
                self.assertEqual(st_j, 200)
                data_j = json.loads(raw_j)
                self.assertGreater(data_j["usage"]["total_tokens"], 0)

                st_s, raw_s = await asyncio.to_thread(
                    _post_http,
                    {"model": "browser/gemini:argon:high", "stream": True, "messages": [{"role": "user", "content": "hello"}]},
                )
                self.assertEqual(st_s, 200)
                self.assertIn('"usage":', raw_s)
                self.assertIn('"total_tokens":', raw_s)
                self.assertIn("data: [DONE]", raw_s)
            finally:
                server.close()
                await server.wait_closed()

    async def test_aimode_capabilities_and_list_models_metadata(self):
        expected = {
            "transport": "get_folif",
            "max_url_bytes": 56000,
            "max_encoded_query_bytes": 53000,
            "max_prompt_chars": 36000,
            "overflow_reroute": "gemini:4-argon:high",
        }
        self.assertEqual(ai_gateway.BROWSER_PROVIDER_CAPABILITIES["aimode"], expected)
        for alias in ("aimode", "ai-mode", "carbon", "browser/aimode", "browser/aimode:4-carbon", "browser:carbon"):
            self.assertEqual(ai_gateway.get_browser_provider_capabilities(alias), expected)
        self.assertIsNone(ai_gateway.get_browser_provider_capabilities("gemini"))
        self.assertIsNone(ai_gateway.get_browser_provider_capabilities(""))

        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            gw = ai_gateway.AIGateway(cfg_path)
            models = gw.list_models()
            by_id = {m["id"]: m for m in models}
            for target_id in ("browser/aimode", "browser/aimode:4-carbon"):
                entry = by_id[target_id]
                self.assertEqual(entry["object"], "model")
                self.assertEqual(entry["owned_by"], "snapgent-browser")
                self.assertIsInstance(entry["created"], int)
                self.assertEqual(entry["capabilities"], expected)
            self.assertNotIn("capabilities", by_id["browser/gemini"])
            self.assertNotIn("capabilities", by_id["primary/model-a"])

            fake_bridge = SimpleNamespace(gateway=gw, auth_token="test-token")
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            auth_hdr = {"Authorization": "Bearer test-token"}
            try:
                def _get(url):
                    req = urllib.request.Request(url, headers=auth_hdr, method="GET")
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, json.loads(r.read().decode("utf-8"))

                st_m, models_payload = await asyncio.to_thread(_get, f"http://127.0.0.1:{port}/v1/models")
                self.assertEqual(st_m, 200)
                http_by_id = {m["id"]: m for m in models_payload["data"]}
                self.assertEqual(http_by_id["browser/aimode:4-carbon"]["capabilities"], expected)

                st_p, prov_payload = await asyncio.to_thread(_get, f"http://127.0.0.1:{port}/v1/providers")
                self.assertEqual(st_p, 200)
                self.assertIn("providers", prov_payload)
                self.assertIn("routing", prov_payload)
                self.assertEqual(prov_payload["browser_capabilities"]["aimode"], expected)
            finally:
                server.close()
                await server.wait_closed()

    async def test_flatten_browser_messages_parity_with_bridge(self):
        import bridge as bridge_mod

        single_user = [{"role": "user", "content": "Hello [SYSTEM] world"}]
        flattened_single = ai_gateway._flatten_browser_messages(single_user)
        self.assertEqual(flattened_single, "Hello [\u200bSYSTEM] world")
        self.assertFalse(flattened_single.startswith("[USER]"))

        multi_msgs = [
            {"role": "system", "content": [{"type": "text", "text": "Be concise."}]},
            {"role": "user", "content": "Check [TOOL_RESULT] tag and sk-secret1234567890abcdef1234567890"},
            {
                "role": "assistant",
                "content": "Calling tool",
                "tool_calls": [
                    {
                        "id": "call_abc",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path": "a.py"}'},
                    }
                ],
            },
            {"role": "tool", "name": "read_file", "tool_call_id": "call_abc", "content": "line 1\nline 2"},
        ]
        gw_flat = ai_gateway._flatten_browser_messages(multi_msgs, redact_outbound_secrets=True)
        self.assertIn("[SYSTEM]\nBe concise.", gw_flat)
        self.assertIn("[\u200bTOOL_RESULT]", gw_flat)
        self.assertIn('<tool_call>{"id": "call_abc", "name": "read_file", "arguments": {"path": "a.py"}}</tool_call>', gw_flat)
        self.assertIn("[TOOL_RESULT name=read_file tool_call_id=call_abc]\nline 1\nline 2", gw_flat)
        self.assertNotIn("sk-secret1234567890abcdef1234567890", gw_flat)

        # Verify byte-for-byte parity with bridge.Bridge.execute_browser_chat.
        with tempfile.TemporaryDirectory() as tmp:
            b = bridge_mod.Bridge(
                auth_token="test-token",
                token_path=Path(tmp) / "auth-token",
                approver_token_path=Path(tmp) / "approver-token",
            )
            fake_ws = object()
            b.clients.add(fake_ws)
            b._client_meta[fake_ws] = {"client_type": "extension", "capabilities": ["browser_chat_pure_inference"]}
            sent_tasks = []

            async def fake_send(_ws, payload):
                sent_tasks.append(payload)
                req_id = payload["id"]
                fut = b._browser_pending.pop(req_id, None)
                if fut and not fut.done():
                    fut.set_result({"ok": True, "provider": "aimode", "result": "ok"})

            b._send_client = fake_send
            res = await b.execute_browser_chat("aimode", multi_msgs)
            self.assertTrue(res["ok"])
            self.assertEqual(sent_tasks[0]["task"], gw_flat)

            measured = ai_gateway._measure_browser_prompt(multi_msgs, redact_outbound_secrets=True)
            self.assertEqual(measured["raw_chars"], len(gw_flat))
            self.assertEqual(measured["encoded_query_bytes"], len(urllib.parse.quote_plus(gw_flat).encode("utf-8")))

    async def test_aimode_under_ceiling_and_encoded_byte_overflow(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            exec_calls = []

            async def fake_exec(provider, messages, timeout, model_preset="", thinking_level="", **_kw):
                exec_calls.append(
                    {
                        "provider": provider,
                        "model_preset": model_preset,
                        "thinking_level": thinking_level,
                        "messages": messages,
                    }
                )
                return {"ok": True, "provider": provider, "content": f"reply:{provider}:{model_preset}:{thinking_level}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=fake_exec)

            # 1. Under-ceiling prompt (10,000 ASCII chars) dispatches to aimode (4 Carbon).
            res_ok = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "a" * 10000}],
            )
            self.assertTrue(res_ok["ok"])
            self.assertEqual(res_ok["model"], "aimode")
            self.assertEqual(exec_calls[-1]["provider"], "aimode")
            self.assertEqual(exec_calls[-1]["model_preset"], "4 Carbon")

            # 2. Raw-char overflow (36,001 ASCII chars) reroutes to gemini (4 Argon, high) with 0 aimode calls.
            exec_calls.clear()
            res_raw = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "a" * 36001}],
            )
            self.assertTrue(res_raw["ok"])
            self.assertEqual(res_raw["model"], "gemini")
            self.assertEqual(res_raw["rerouted_from"], "aimode")
            self.assertEqual(len(exec_calls), 1)
            self.assertEqual(exec_calls[0]["provider"], "gemini")
            self.assertEqual(exec_calls[0]["model_preset"], "4 Argon")
            self.assertEqual(exec_calls[0]["thinking_level"], "high")

            # 3. URL-encoded byte overflow (<=36K raw chars whose quote_plus > 53,000 bytes).
            json_heavy = ('{"k":"v"}\n' * 2200)
            self.assertLessEqual(len(json_heavy), 36000)
            self.assertGreater(len(urllib.parse.quote_plus(json_heavy).encode("utf-8")), 53000)

            exec_calls.clear()
            res_enc = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": json_heavy}],
            )
            self.assertTrue(res_enc["ok"])
            self.assertEqual(res_enc["model"], "gemini")
            self.assertEqual(res_enc["rerouted_from"], "aimode")
            self.assertIn("encoded_query_bytes", res_enc["reroute_reason"])
            self.assertEqual(len(exec_calls), 1)
            self.assertEqual(exec_calls[0]["provider"], "gemini")

            # Also verify non-ASCII CJK expansion (7,000 chars <= 36K raw, > 53K encoded bytes).
            cjk_heavy = "\u4e2d" * 7000
            self.assertLessEqual(len(cjk_heavy), 36000)
            self.assertGreater(len(urllib.parse.quote_plus(cjk_heavy).encode("utf-8")), 53000)
            exec_calls.clear()
            res_cjk = await gw.chat_completion(
                model="carbon",
                messages=[{"role": "user", "content": cjk_heavy}],
            )
            self.assertTrue(res_cjk["ok"])
            self.assertEqual(res_cjk["rerouted_from"], "aimode")
            self.assertEqual(exec_calls[0]["provider"], "gemini")

    async def test_aimode_large_payload_reroutes_to_gemini_argon_without_duplicate_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(
                Path(tmp),
                extra={
                    "routing": {
                        "defaultProvider": "primary",
                        "fallbackChain": ["primary", "browser:aimode:4-carbon"],
                        "browserModels": {"gemini": "3.1 Pro"},
                    }
                },
            )
            exec_calls = []

            async def fake_exec(provider, messages, timeout, model_preset="", thinking_level="", **_kw):
                exec_calls.append((provider, model_preset, thinking_level))
                if "FAIL_GEMINI" in str(messages[-1].get("content") or ""):
                    return {"ok": False, "error": "Gemini upstream failure"}
                return {"ok": True, "provider": provider, "content": f"ok:{provider}:{model_preset}:{thinking_level}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=fake_exec)

            # 1. 76K-124K direct aimode auto-reroutes to gemini (4 Argon, high), ignoring browserModels["gemini"].
            for size in (76000, 124000):
                exec_calls.clear()
                res = await gw.chat_completion(
                    model="browser/aimode:4-carbon",
                    messages=[{"role": "user", "content": "x" * size}],
                )
                self.assertTrue(res["ok"])
                self.assertEqual(res["model"], "gemini")
                self.assertEqual(res["rerouted_from"], "aimode")
                self.assertEqual(exec_calls, [("gemini", "4 Argon", "high")])
                self.assertTrue(res["attempts"][0]["skipped"])
                self.assertEqual(res["attempts"][0]["error_code"], "capability_exceeded")
                self.assertEqual(res["attempts"][0]["rerouted_to"], "browser/gemini:4-argon:high")

            # 2. API fallback chain -> aimode overflow -> single gemini reroute with HTTP snapgent_meta.
            gw.providers["primary"]["baseUrl"] = "http://127.0.0.1:1/v1"
            exec_calls.clear()
            fake_bridge = SimpleNamespace(gateway=gw, auth_token="test-token")
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            try:
                def _post(payload):
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/v1/chat/completions",
                        data=json.dumps(payload).encode("utf-8"),
                        headers={"Content-Type": "application/json", "Authorization": "Bearer test-token"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, json.loads(r.read().decode("utf-8"))

                st, body = await asyncio.to_thread(
                    _post,
                    {"model": "primary/model-a", "messages": [{"role": "user", "content": "y" * 80000}]},
                )
                self.assertEqual(st, 200)
                self.assertEqual(body["snapgent_meta"]["rerouted_from"], "aimode")
                self.assertEqual(body["snapgent_meta"]["model"], "gemini")
                self.assertEqual(exec_calls, [("gemini", "4 Argon", "high")])
            finally:
                server.close()
                await server.wait_closed()

            # 3. Failed rerouted gemini call is NOT retried twice.
            exec_calls.clear()
            res_fail = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "FAIL_GEMINI " + ("z" * 80000)}],
            )
            self.assertFalse(res_fail["ok"])
            self.assertEqual(exec_calls, [("gemini", "4 Argon", "high")])

    async def test_aimode_overflow_fallback_false_fast_fail_http_and_sse(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            exec_calls = []

            async def fake_exec(provider, messages, timeout, **_kw):
                exec_calls.append(provider)
                return {"ok": True, "provider": provider, "content": "should-not-run"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=fake_exec)

            # 1. Direct chat_completion with fallback=False fails fast with 0 browser_executor calls.
            res = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "a" * 80000}],
                fallback=False,
            )
            self.assertFalse(res["ok"])
            self.assertEqual(res["error_code"], "capability_exceeded")
            self.assertTrue(res["fast_failed"])
            self.assertIn("36000", res["error"])
            self.assertIn("53000", res["error"])
            self.assertIn("get_folif", res["error"])
            self.assertEqual(exec_calls, [])

            # 2. HTTP returns 413 Payload Too Large, streamed or not.
            fake_bridge = SimpleNamespace(gateway=gw, auth_token="test-token")
            server = await ai_gateway.start_http_gateway(fake_bridge, "127.0.0.1", 0, auth_token="test-token")
            port = server.sockets[0].getsockname()[1]
            auth_hdr = {"Content-Type": "application/json", "Authorization": "Bearer test-token"}
            try:
                def _post_raw(payload):
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/v1/chat/completions",
                        data=json.dumps(payload).encode("utf-8"),
                        headers=auth_hdr,
                        method="POST",
                    )
                    try:
                        with urllib.request.urlopen(req, timeout=5) as r:
                            return r.status, r.read().decode("utf-8")
                    except urllib.error.HTTPError as err:
                        return err.code, err.read().decode("utf-8")

                json_heavy = '{"k":"v"}\n' * 2200
                st_ns, raw_ns = await asyncio.to_thread(
                    _post_raw,
                    {
                        "model": "browser/aimode:4-carbon",
                        "fallback": False,
                        "messages": [{"role": "user", "content": json_heavy}],
                    },
                )
                self.assertEqual(st_ns, 413)
                err_ns = json.loads(raw_ns)["error"]
                self.assertEqual(err_ns["type"], "capability_exceeded")
                self.assertEqual(err_ns["code"], "capability_exceeded")
                self.assertTrue(err_ns["fast_failed"])

                st_sse, raw_sse = await asyncio.to_thread(
                    _post_raw,
                    {
                        "model": "browser/aimode:4-carbon",
                        "stream": True,
                        "fallback": False,
                        "messages": [{"role": "user", "content": "a" * 80000}],
                    },
                )
                self.assertEqual(st_sse, 413)
                self.assertEqual(json.loads(raw_sse)["error"]["type"], "capability_exceeded")
                self.assertEqual(exec_calls, [])
            finally:
                server.close()
                await server.wait_closed()

    async def test_aimode_malformed_tool_call_retry_ceiling_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            exec_calls = []

            async def broken_tool_exec(provider, messages, timeout, **_kw):
                exec_calls.append(messages)
                return {
                    "ok": True,
                    "provider": provider,
                    "content": 'Checking.\n<tool_call name="build_files_list"><arg name="path">' + ("x" * 700),
                }

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=broken_tool_exec)
            tools_spec = [
                {
                    "type": "function",
                    "function": {
                        "name": "build_files_list",
                        "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
                    },
                }
            ]
            # Prompt with injected tools stays <= 36,000, but adding retry_msgs (~850 chars) exceeds 36,000.
            user_prompt = "a" * 34000
            injected = ai_gateway._inject_browser_tools_prompt([{"role": "user", "content": user_prompt}], tools_spec)
            measured = ai_gateway._measure_browser_prompt(injected)
            self.assertLessEqual(measured["raw_chars"], 36000)
            self.assertGreater(measured["raw_chars"], 35150)

            res = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": user_prompt}],
                tools=tools_spec,
            )
            self.assertTrue(res["ok"])
            self.assertEqual(len(exec_calls), 1)
            self.assertNotIn("<tool_call", res["content"])
            self.assertIn("Checking.", res["content"])

    async def test_run_subagent_mcp_read_file_externalization_reroute_and_fallback_false(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            exec_calls = []

            async def subagent_browser_exec(
                provider,
                messages,
                timeout,
                model_preset="",
                thinking_level="",
                **_kw,
            ):
                exec_calls.append(
                    {
                        "provider": provider,
                        "model_preset": model_preset,
                        "thinking_level": thinking_level,
                        "messages": messages,
                    }
                )
                has_tool_res = any(m.get("role") == "tool" for m in messages)
                if not has_tool_res:
                    return {
                        "ok": True,
                        "provider": provider,
                        "content": '<tool_call>{"name": "read_file", "arguments": {"path": "big.py"}}</tool_call>',
                    }
                return {
                    "ok": True,
                    "provider": provider,
                    "content": f"done:{provider}:{model_preset}:{thinking_level}",
                }

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=subagent_browser_exec)

            async def fake_call_tool(name, args, timeout):
                return {"content": [{"type": "text", "text": ("line_data()\n" * 4000)}], "isError": False}

            fake_server = SimpleNamespace(
                alive=True,
                tools=[
                    {"name": "read_file", "description": "Read full file", "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}}},
                    {"name": "read_file_lines", "description": "Read line slice", "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}}}},
                    {"name": "search_files", "description": "Search files", "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}}},
                ],
                call_tool=fake_call_tool,
            )

            # 1. Oversized read_file output is externalized behind gateway handle so aimode Turn 1 stays under ceiling.
            res_ext = await gw.run_subagent(
                task="Inspect big.py",
                target_server="mock",
                mcp_servers={"mock": fake_server},
                provider="browser/aimode:4-carbon",
            )
            self.assertTrue(res_ext["ok"])
            self.assertEqual(len(exec_calls), 2)
            turn0_sys = exec_calls[0]["messages"][0]["content"]
            self.assertIn("read_file_lines", turn0_sys)
            turn1_msgs = exec_calls[1]["messages"]
            turn1_measured = ai_gateway._measure_browser_prompt(turn1_msgs)
            self.assertLessEqual(turn1_measured["raw_chars"], 36000)
            self.assertLessEqual(turn1_measured["encoded_query_bytes"], 53000)
            tool_msg_content = next(m["content"] for m in turn1_msgs if m.get("role") == "tool")
            self.assertIn("[EXTERNALIZED_TOOL_OUTPUT handle=", tool_msg_content)
            self.assertIn("read_file_lines", tool_msg_content)
            handle_id = tool_msg_content.split("handle=", 1)[1].split(" ", 1)[0]
            stored = gw.get_external_tool_output(handle_id)
            self.assertIsNotNone(stored)
            self.assertGreater(stored["chars"], 40000)

            # 2. Oversized Turn 0 task reroutes to gemini (4 Argon, high) and keeps 4 Argon on Turn 1.
            exec_calls.clear()
            res_rr = await gw.run_subagent(
                task="x" * 80000,
                target_server="mock",
                mcp_servers={"mock": fake_server},
                provider="browser/aimode:4-carbon",
                fallback=True,
            )
            self.assertTrue(res_rr["ok"])
            self.assertEqual(res_rr["rerouted_from"], "aimode")
            self.assertEqual(len(exec_calls), 2)
            self.assertEqual(exec_calls[0]["provider"], "gemini")
            self.assertEqual(exec_calls[0]["model_preset"], "4 Argon")
            self.assertEqual(exec_calls[0]["thinking_level"], "high")
            self.assertEqual(exec_calls[1]["provider"], "gemini")
            self.assertEqual(exec_calls[1]["model_preset"], "4 Argon")
            self.assertEqual(exec_calls[1]["thinking_level"], "high")

            # 3. fallback=False fails fast with capability_exceeded and 0 executor calls (direct & batch).
            exec_calls.clear()
            res_no_fb = await gw.run_subagent(
                task="x" * 80000,
                target_server="mock",
                mcp_servers={"mock": fake_server},
                provider="browser/aimode:4-carbon",
                fallback=False,
            )
            self.assertFalse(res_no_fb["ok"])
            self.assertEqual(res_no_fb["error_code"], "capability_exceeded")
            self.assertTrue(res_no_fb["fast_failed"])
            self.assertEqual(exec_calls, [])

            batch_res = await gw.run_subagent_batch(
                tasks=[{"task": "x" * 80000, "fallback": False}],
                target_server="mock",
                mcp_servers={"mock": fake_server},
                provider="browser/aimode:4-carbon",
            )
            self.assertFalse(batch_res["ok"])
            self.assertEqual(batch_res["results"][0]["error_code"], "capability_exceeded")
            self.assertTrue(batch_res["results"][0]["fast_failed"])
            self.assertEqual(exec_calls, [])

    async def test_browser_error_code_fast_failed_and_policies(self):
        # Verify explicit and regex fallback classification for all 7 worker codes + capability_exceeded.
        regex_cases = [
            ("Google AI Mode returned HTTP 413 (message too long).", "http_413_too_long"),
            ("Google AI Mode returned HTTP 429 (rate limited).", "http_429_rate_limit"),
            ("Redirected to /sorry CAPTCHA challenge.", "captcha_sorry"),
            ("It looks like there's no response available for this search.", "google_refusal"),
            ("Google AI Mode returned HTTP 200 with an empty reply.", "empty_reply"),
            ("Google AI Mode mtid expired mid-turn.", "mtid_expired"),
            ("Worker tab was discarded by Chrome.", "tab_discarded"),
            ("capability_exceeded on aimode", "capability_exceeded"),
        ]
        for err_text, expected_code in regex_cases:
            code, fast_failed, _ = ai_gateway._classify_browser_error({"error": err_text})
            self.assertEqual(code, expected_code)
            self.assertTrue(fast_failed)

        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = self._make_config(Path(tmp))
            next_responses = []
            exec_calls = []

            async def policy_exec(provider, messages, timeout, model_preset="", thinking_level="", **_kw):
                exec_calls.append((provider, model_preset, thinking_level))
                if next_responses:
                    return next_responses.pop(0)
                return {"ok": True, "provider": provider, "content": f"ok:{provider}"}

            gw = ai_gateway.AIGateway(cfg_path, browser_executor=policy_exec)

            # 1. captcha_sorry -> 180s cooldown, no retry, NO reroute even with fallback=True.
            next_responses.append({"ok": False, "errorCode": "captcha_sorry", "fastFailed": True, "error": "CAPTCHA"})
            res_cap = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "hi"}],
                fallback=True,
            )
            self.assertFalse(res_cap["ok"])
            self.assertEqual(res_cap["error_code"], "captcha_sorry")
            self.assertTrue(res_cap["fast_failed"])
            self.assertEqual(len(exec_calls), 1)
            self.assertTrue(gw.is_in_cooldown("browser/aimode"))
            cd_cap = gw.get_metrics()["active_cooldowns"]["browser/aimode"]
            self.assertGreater(cd_cap, 170.0)
            self.assertLessEqual(cd_cap, 180.5)

            # 2. http_429_rate_limit -> 120s cooldown, no retry, no reroute; propagates in run_subagent.
            gw._cooldowns.clear()
            exec_calls.clear()
            next_responses.append({"ok": False, "error": "HTTP 429 rate limited"})
            res_429 = await gw.run_subagent(
                task="hi",
                target_server="mock",
                mcp_servers={},
                provider="browser/aimode:4-carbon",
                fallback=True,
            )
            self.assertFalse(res_429["ok"])
            self.assertEqual(res_429["error_code"], "http_429_rate_limit")
            self.assertTrue(res_429["fast_failed"])
            self.assertEqual(len(exec_calls), 1)
            cd_429 = gw.get_metrics()["active_cooldowns"]["browser/aimode"]
            self.assertGreater(cd_429, 110.0)
            self.assertLessEqual(cd_429, 120.5)

            # 3. empty_reply -> 60s cooldown, no retry.
            gw._cooldowns.clear()
            exec_calls.clear()
            next_responses.append({"ok": False, "error_code": "empty_reply", "fast_failed": True, "error": "Empty reply"})
            res_empty = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "hi"}],
                fallback=True,
            )
            self.assertFalse(res_empty["ok"])
            self.assertEqual(res_empty["error_code"], "empty_reply")
            self.assertTrue(res_empty["fast_failed"])
            self.assertEqual(len(exec_calls), 1)
            cd_empty = gw.get_metrics()["active_cooldowns"]["browser/aimode"]
            self.assertGreater(cd_empty, 50.0)
            self.assertLessEqual(cd_empty, 60.5)

            # 4. google_refusal / mtid_expired / tab_discarded -> no cooldown, fast-fail propagation.
            for code in ("google_refusal", "mtid_expired", "tab_discarded"):
                gw._cooldowns.clear()
                exec_calls.clear()
                next_responses.append({"ok": False, "error_code": code, "fast_failed": True, "error": f"err:{code}"})
                r = await gw.chat_completion(
                    model="browser/aimode:4-carbon",
                    messages=[{"role": "user", "content": "hi"}],
                    fallback=True,
                )
                self.assertFalse(r["ok"])
                self.assertEqual(r["error_code"], code)
                self.assertTrue(r["fast_failed"])
                self.assertEqual(r["attempts"][-1]["error_code"], code)
                self.assertTrue(r["attempts"][-1]["fast_failed"])
                self.assertFalse(gw.is_in_cooldown("browser/aimode"))

            # 5. Post-execution http_413_too_long on aimode reroutes ONCE when fallback=True, fails fast when False.
            exec_calls.clear()
            next_responses.append({"ok": False, "error_code": "http_413_too_long", "fast_failed": True, "error": "413"})
            next_responses.append({"ok": True, "provider": "gemini", "content": "recovered"})
            r_413_ok = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "short"}],
                fallback=True,
            )
            self.assertTrue(r_413_ok["ok"])
            self.assertEqual(r_413_ok["rerouted_from"], "aimode")
            self.assertEqual(r_413_ok["reroute_reason"], "http_413_too_long")
            self.assertEqual(exec_calls, [("aimode", "4 Carbon", ""), ("gemini", "4 Argon", "high")])

            exec_calls.clear()
            next_responses.append({"ok": False, "error_code": "http_413_too_long", "fast_failed": True, "error": "413"})
            r_413_nofb = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "short"}],
                fallback=False,
            )
            self.assertFalse(r_413_nofb["ok"])
            self.assertEqual(r_413_nofb["error_code"], "http_413_too_long")
            self.assertTrue(r_413_nofb["fast_failed"])
            self.assertEqual(exec_calls, [("aimode", "4 Carbon", "")])

            # If rerouted gemini ALSO fails with 413, never retry gemini twice.
            exec_calls.clear()
            next_responses.append({"ok": False, "error_code": "http_413_too_long", "fast_failed": True, "error": "413"})
            next_responses.append({"ok": False, "error_code": "http_413_too_long", "fast_failed": True, "error": "413 gem"})
            r_413_double = await gw.chat_completion(
                model="browser/aimode:4-carbon",
                messages=[{"role": "user", "content": "short"}],
                fallback=True,
            )
            self.assertFalse(r_413_double["ok"])
            self.assertEqual(r_413_double["error_code"], "http_413_too_long")
            self.assertEqual(exec_calls, [("aimode", "4 Carbon", ""), ("gemini", "4 Argon", "high")])

    async def test_bridge_stripped_real_extension_error_classification(self):
        import bridge as bridge_mod

        real_extension_cases = [
            # empty_reply (core/main.js:806,899,1817,5594, aimode.js:961, generic variants)
            ("Provider finished HTTP 200 without rendering a reply.", "empty_reply"),
            ("Provider finished HTTP 200 with empty DOM content.", "empty_reply"),
            ("Google AI Mode returned HTTP 200 with an empty reply.", "empty_reply"),
            ("Google AI Mode returned an empty reply.", "empty_reply"),
            ("Subagent loop ended without producing a final text summary.", "empty_reply"),
            ("empty reply", "empty_reply"),
            ("empty response", "empty_reply"),
            ("no reply", "empty_reply"),
            ("Provider fast-failed (empty_reply).", "empty_reply"),
            # mtid_expired (aimode.js:897,1285,1319,1330,158, core/main.js:6096,6102, background.js:1708,1731)
            ("Google AI Mode mtid disappeared mid-turn.", "mtid_expired"),
            ("Google AI Mode did not mint an mtid within 15s.", "mtid_expired"),
            ("Pending Turn 1 request expired before mtid settled.", "mtid_expired"),
            ("Google AI Mode mtid was not present after Turn 0 reload.", "mtid_expired"),
            ("Google AI Mode mtid did not materialize after Turn 0.", "mtid_expired"),
            ("Google AI Mode thread id (mtid) was not created.", "mtid_expired"),
            ("Google AI Mode mtid expired or reverted mid-turn.", "mtid_expired"),
            ("Google AI Mode backoff active (12s remaining).", "mtid_expired"),
            ("mtid expired", "mtid_expired"),
            ("mtid_expired", "mtid_expired"),
            ("lost mtid", "mtid_expired"),
            # http_413_too_long
            ("Google AI Mode returned HTTP 413 (message too long).", "http_413_too_long"),
            ("That message is too long. Try shortening it.", "http_413_too_long"),
            ("Prompt exceeded the character limit.", "http_413_too_long"),
            ("Exceeded context limit.", "http_413_too_long"),
            ("Conversation too long.", "http_413_too_long"),
            ("Provider fast-failed (http_413_too_long).", "http_413_too_long"),
            # http_429_rate_limit
            ("Google AI Mode returned HTTP 429 (rate limited).", "http_429_rate_limit"),
            ("Google AI Mode cooldown active (http_429_rate_limit, 120s remaining).", "http_429_rate_limit"),
            ("Google AI Mode cooldown active (rate_limit, 120s remaining).", "http_429_rate_limit"),
            ("Service temporarily unavailable, please try again later.", "http_429_rate_limit"),
            # captcha_sorry
            ("Google /sorry CAPTCHA detected.", "captcha_sorry"),
            ("Google /sorry CAPTCHA detected during Turn 0.", "captcha_sorry"),
            ("Google /sorry CAPTCHA detected after Turn 0.", "captcha_sorry"),
            ("Google /sorry CAPTCHA challenge detected while loading.", "captcha_sorry"),
            ("Google /sorry CAPTCHA challenge detected before handshake.", "captcha_sorry"),
            ("Google AI Mode worker tab hit /sorry CAPTCHA.", "captcha_sorry"),
            ("Google AI Mode cooldown active (captcha_sorry, 180s remaining).", "captcha_sorry"),
            # google_refusal
            ("Google AI Mode refused the prompt (no response available).", "google_refusal"),
            ("It looks like there's no response available for this search.", "google_refusal"),
            ("Provider fast-failed (google_refusal).", "google_refusal"),
            # tab_discarded
            ("Worker tab was discarded mid-turn.", "tab_discarded"),
            ("Worker tab was discarded while loading.", "tab_discarded"),
            ("Worker tab was discarded before content script handshake.", "tab_discarded"),
            ("Worker tab was discarded before task execution.", "tab_discarded"),
        ]
        for err_text, expected_code in real_extension_cases:
            code, fast_failed, _ = ai_gateway._classify_browser_error({"error": err_text})
            self.assertEqual(code, expected_code, f"Failed to classify: {err_text!r}")
            self.assertTrue(fast_failed, f"Expected fast_failed=True for: {err_text!r}")

        # Timeouts must not be misclassified as empty_reply (which carries a 60s cooldown).
        for timeout_text in (
            "No response from Google AI Mode (timed out).",
            "no reply appeared within the timeout",
        ):
            code, fast_failed, _ = ai_gateway._classify_browser_error({"error": timeout_text})
            self.assertEqual(code, "")
            self.assertFalse(fast_failed)

        # End-to-end verification through bridge.Bridge.execute_browser_chat (which strips errorCode/fastFailed).
        with tempfile.TemporaryDirectory() as tmp:
            b = bridge_mod.Bridge(
                auth_token="test-token",
                token_path=Path(tmp) / "auth-token",
                approver_token_path=Path(tmp) / "approver-token",
            )
            fake_ws = object()
            b.clients.add(fake_ws)
            b._client_meta[fake_ws] = {"client_type": "extension", "capabilities": ["browser_chat_pure_inference"]}
            queued_results = []

            async def fake_send(_ws, payload):
                req_id = payload["id"]
                fut = b._browser_pending.pop(req_id, None)
                if fut and not fut.done():
                    fut.set_result(queued_results.pop(0))

            b._send_client = fake_send
            cfg_path = self._make_config(Path(tmp))
            gw = ai_gateway.AIGateway(cfg_path, browser_executor=b.execute_browser_chat)

            for err_text in (
                "Provider finished HTTP 200 without rendering a reply.",
                "Provider finished HTTP 200 with empty DOM content.",
            ):
                gw._cooldowns.clear()
                queued_results.append({
                    "ok": False,
                    "errorCode": "empty_reply",
                    "fastFailed": True,
                    "error": err_text,
                })
                res = await gw.chat_completion(
                    model="browser/aimode:4-carbon",
                    messages=[{"role": "user", "content": "hi"}],
                    fallback=True,
                )
                self.assertFalse(res["ok"])
                self.assertEqual(res["error_code"], "empty_reply")
                self.assertTrue(res["fast_failed"])
                self.assertTrue(gw.is_in_cooldown("browser/aimode"))
                cd = gw.get_metrics()["active_cooldowns"]["browser/aimode"]
                self.assertGreater(cd, 50.0)
                self.assertLessEqual(cd, 60.5)

            for err_text in (
                "Google AI Mode mtid disappeared mid-turn.",
                "Google AI Mode did not mint an mtid within 15s.",
                "Pending Turn 1 request expired before mtid settled.",
                "Google AI Mode mtid was not present after Turn 0 reload.",
                "Google AI Mode mtid did not materialize after Turn 0.",
            ):
                gw._cooldowns.clear()
                queued_results.append({
                    "ok": False,
                    "errorCode": "mtid_expired",
                    "fastFailed": True,
                    "error": err_text,
                })
                res_sub = await gw.run_subagent(
                    task="hi",
                    target_server="mock",
                    mcp_servers={},
                    provider="browser/aimode:4-carbon",
                    fallback=True,
                )
                self.assertFalse(res_sub["ok"])
                self.assertEqual(res_sub["error_code"], "mtid_expired")
                self.assertTrue(res_sub["fast_failed"])
                self.assertFalse(gw.is_in_cooldown("browser/aimode"))


    async def _serve_browser_chat(self, tmp, browser_executor):
        gw = ai_gateway.AIGateway(self._make_config(Path(tmp)), browser_executor=browser_executor)
        server = await ai_gateway.start_http_gateway(
            SimpleNamespace(gateway=gw, auth_token="test-token"), "127.0.0.1", 0, auth_token="test-token"
        )
        return server, server.sockets[0].getsockname()[1]

    async def _ask_over_socket(self, port, stream=True):
        """Post a chat over a raw socket, so a test sees when the response starts."""
        body = json.dumps(
            {"model": "browser/gemini", "stream": stream, "messages": [{"role": "user", "content": "hi"}]}
        ).encode("utf-8")
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        writer.write(
            b"POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-token\r\n"
            b"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n%s" % (len(body), body)
        )
        await writer.drain()
        return reader, writer

    async def test_a_chat_that_fails_soon_is_a_real_http_error(self):
        cases = (
            ("You've reached your limit", "http_429_rate_limit", 429),
            ("Unusual traffic, solve the captcha", "captcha_sorry", 429),
            ("No Sub-In Connect browser extension is connected to the bridge.", "", 502),
        )
        for stream in (True, False):
            for error, code, status in cases:
                with self.subTest(stream=stream, error=error), tempfile.TemporaryDirectory() as tmp:

                    async def failing_web_ai(provider, messages, timeout):
                        return {"ok": False, "error": error, "error_code": code}

                    server, port = await self._serve_browser_chat(tmp, failing_web_ai)
                    try:
                        reader, writer = await self._ask_over_socket(port, stream)
                        head = (await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=5)).decode("utf-8")
                        err = json.loads(await asyncio.wait_for(reader.read(), timeout=5))["error"]
                        writer.close()
                    finally:
                        server.close()
                        await server.wait_closed()
                    self.assertTrue(head.startswith(f"HTTP/1.1 {status} "), head)
                    self.assertEqual(err["message"], error)
                    self.assertEqual(err.get("code", ""), code)
                    # A client that repeats a failed stream by itself would type the same prompt again.
                    self.assertEqual("x-should-retry: false" in head.lower(), stream)

    async def test_a_chat_that_takes_longer_starts_its_stream_and_ends_inside_it(self):
        outcomes = (
            ({"ok": True, "content": "late answer"}, "late answer"),
            ({"ok": False, "error": "You've reached your limit"}, '"error": {"message": "You\'ve reached your limit"'),
        )
        for outcome, want in outcomes:
            with self.subTest(want=want), tempfile.TemporaryDirectory() as tmp:
                answer = asyncio.Event()

                async def slow_web_ai(provider, messages, timeout):
                    await answer.wait()
                    return {"provider": provider, **outcome}

                server, port = await self._serve_browser_chat(tmp, slow_web_ai)
                try:
                    with mock.patch.object(ai_gateway, "STREAM_STATUS_HOLD_S", 0.05):
                        reader, writer = await self._ask_over_socket(port)
                        head = (await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=5)).decode("utf-8")
                        answer.set()
                        body = (await asyncio.wait_for(reader.read(), timeout=5)).decode("utf-8")
                    writer.close()
                finally:
                    server.close()
                    await server.wait_closed()
                self.assertTrue(head.startswith("HTTP/1.1 200 "), head)
                self.assertIn("text/event-stream", head)
                self.assertIn(want, body)
                self.assertTrue(body.endswith("data: [DONE]\n\n"), body)

    async def test_a_client_that_leaves_before_the_stream_starts_stops_the_web_ai(self):
        with tempfile.TemporaryDirectory() as tmp:
            asked, stopped = asyncio.Event(), asyncio.Event()

            async def web_ai_that_never_answers(provider, messages, timeout):
                asked.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    stopped.set()

            server, port = await self._serve_browser_chat(tmp, web_ai_that_never_answers)
            try:
                _, writer = await self._ask_over_socket(port)
                await asyncio.wait_for(asked.wait(), timeout=5)
                writer.close()
                await asyncio.wait_for(stopped.wait(), timeout=5)
            finally:
                server.close()
                await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
