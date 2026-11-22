#!/usr/bin/env python3
"""Lightweight stdio MCP server exposing Snapgent AI Gateway & Browser Subagents."""

import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "snapgent-mcp"
SERVER_VERSION = "1.0.0"


def _default_gateway_url() -> str:
    explicit = os.environ.get("SNAPGENT_GATEWAY_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    bridge_port = int(os.environ.get("ZS_BRIDGE_PORT", "17613"))
    gateway_port = int(os.environ.get("ZS_GATEWAY_PORT", str(bridge_port + 1)))
    return f"http://127.0.0.1:{gateway_port}"


def _http_request(
    method: str,
    url: str,
    payload: Optional[Dict[str, Any]] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 30.0,
) -> Tuple[int, Any]:
    req_headers = {"Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace") if err.fp else ""
        try:
            parsed = json.loads(raw) if raw.strip() else {"error": raw or str(err)}
        except json.JSONDecodeError:
            parsed = {"error": raw or str(err)}
        return err.code, parsed
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        return 0, {"error": str(err) or type(err).__name__}


TOOLS: List[Dict[str, Any]] = [
    {
        "name": "ask_browser_subagent",
        "description": (
            "Delegate a prompt or task to a Snapgent browser AI subagent tab "
            "(e.g., gemini, claude, chatgpt, deepseek, qwen) via the local Snapgent AI Gateway."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {
                    "type": "string",
                    "description": "The prompt or task to send to the browser AI subagent.",
                },
                "provider": {
                    "type": "string",
                    "description": "Target browser provider (default: gemini).",
                    "default": "gemini",
                },
                "system_prompt": {
                    "type": "string",
                    "description": "Optional system instruction prepended to the task.",
                },
                "timeout": {
                    "type": "number",
                    "description": "Timeout in seconds (default: 180, max: 600).",
                    "default": 180,
                },
            },
            "required": ["task"],
        },
    },
    {
        "name": "get_snapgent_status",
        "description": "Check Snapgent AI Gateway health, browser extension connectivity, and active providers.",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
    },
    {
        "name": "list_snapgent_models",
        "description": "List available API and browser models exposed by the local Snapgent AI Gateway.",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
    },
]


def handle_tool_call(name: str, arguments: Dict[str, Any], gateway_url: Optional[str] = None) -> Dict[str, Any]:
    base_url = (gateway_url or _default_gateway_url()).rstrip("/")

    if name == "get_snapgent_status":
        status, data = _http_request("GET", f"{base_url}/health", timeout=10.0)
        if status != 200:
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Failed to reach Snapgent Gateway ({base_url}/health): {data}"}],
            }
        return {"isError": False, "content": [{"type": "text", "text": json.dumps(data, indent=2, ensure_ascii=False)}]}

    if name == "list_snapgent_models":
        status, data = _http_request("GET", f"{base_url}/v1/models", timeout=10.0)
        if status != 200:
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Failed to list models ({base_url}/v1/models): {data}"}],
            }
        return {"isError": False, "content": [{"type": "text", "text": json.dumps(data, indent=2, ensure_ascii=False)}]}

    if name == "ask_browser_subagent":
        task = str(arguments.get("task") or "").strip()
        if not task:
            return {"isError": True, "content": [{"type": "text", "text": "Parameter 'task' is required."}]}
        provider = str(arguments.get("provider") or "gemini").strip().lower()
        system_prompt = str(arguments.get("system_prompt") or "").strip()
        try:
            timeout = max(10.0, min(float(arguments.get("timeout", 180.0)), 600.0))
        except (TypeError, ValueError):
            timeout = 180.0

        messages: List[Dict[str, str]] = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        messages.append({"role": "user", "content": task})

        payload = {
            "model": f"browser/{provider}",
            "messages": messages,
            "force_browser": True,
        }
        headers = {
            "X-Snapgent-Force-Browser": "true",
            "X-Snapgent-Depth": "1",
        }
        status, data = _http_request(
            "POST",
            f"{base_url}/v1/chat/completions",
            payload=payload,
            headers=headers,
            timeout=timeout,
        )
        if status != 200 or not isinstance(data, dict) or not data.get("choices"):
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Browser subagent error (HTTP {status}): {json.dumps(data, ensure_ascii=False)}"}],
            }
        content = str(data["choices"][0].get("message", {}).get("content") or "").strip()
        return {"isError": False, "content": [{"type": "text", "text": content}]}

    return {"isError": True, "content": [{"type": "text", "text": f"Unknown tool: {name}"}]}


def handle_rpc(req: Dict[str, Any], gateway_url: Optional[str] = None) -> Optional[Dict[str, Any]]:
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") if isinstance(req.get("params"), dict) else {}

    if method == "notifications/initialized":
        return None
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = str(params.get("name") or "")
        arguments = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        result = handle_tool_call(name, arguments, gateway_url=gateway_url)
        return {"jsonrpc": "2.0", "id": req_id, "result": result}
    if req_id is None:
        return None
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main() -> None:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if not isinstance(req, dict):
            continue
        resp = handle_rpc(req)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
