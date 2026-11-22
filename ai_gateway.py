#!/usr/bin/env python3
"""Local OpenAI-compatible AI Gateway for Snapgent Bridge.

Provides:
- Unified provider registry (Ollama, LM Studio, OpenRouter, OpenAI, custom endpoints)
- Model resolution and automatic fallback chains (API -> API -> browser:<provider>)
- Headless subagent execution with MCP tool-calling loop
- Lightweight stdlib HTTP server exposing /v1/models, /v1/providers, /v1/chat/completions
"""

import asyncio
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlparse

from snapgent_security import (
    classify_tool_action,
    ensure_auth_token,
    extract_token_with_source,
    is_allowed_host,
    is_allowed_origin,
    load_security_config,
    redact_secrets,
    verify_token,
)


ENV_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
SAFE_ENV_NAME_RE = re.compile(r"^[A-Z0-9_]+$")
PROVIDER_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
DEFAULT_BROWSER_PROVIDERS = (
    "claude",
    "chatgpt",
    "gemini",
    "deepseek",
    "qwen",
    "grok",
    "mistral",
    "meta",
    "kimi",
    "glm",
    "arena",
    "ptero",
)
READONLY_TOOL_NAMES = frozenset({
    "get_workspace_info",
    "get_project_info",
    "list_dir",
    "list_tree",
    "find_files",
    "search_files",
    "read_file",
    "read_files",
    "read_file_lines",
    "get_file_info",
    "get_file_outline",
    "git_status",
    "git_diff",
    "git_log",
    "git_branches",
})
DEFAULT_RATE_LIMIT_COOLDOWN_S = 60.0
DEFAULT_TOOL_CACHE_TTL_S = 5.0
DEFAULT_MAX_BROWSER_CONCURRENCY = 3
DEFAULT_MAX_GATEWAY_DEPTH = 2


def _is_allowed_env_var(name: str) -> bool:
    """Allow ${VAR} expansion only for *_API_KEY / *_TOKEN env vars, never SNAPGENT_*."""
    if not name or name.upper().startswith("SNAPGENT_"):
        return False
    return bool(SAFE_ENV_NAME_RE.fullmatch(name)) and (
        name.endswith("_API_KEY") or name.endswith("_TOKEN")
    )


def _resolve_env_api_key(value: str) -> str:
    """Replace ${ENV_VAR} tokens with environment variable values from an explicit allowlist."""
    if not isinstance(value, str) or "${" not in value:
        return value
    return ENV_PATTERN.sub(
        lambda m: os.environ.get(m.group(1), "") if _is_allowed_env_var(m.group(1)) else "",
        value,
    )


def _validate_base_url(url: str) -> str:
    """Require a literal http:// or https:// baseUrl with a netloc and no ${...} expansion."""
    cleaned = str(url or "").strip().rstrip("/")
    if not cleaned or "${" in cleaned:
        raise ValueError("baseUrl must be a literal http:// or https:// URL without ${...} variables.")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError("baseUrl must use http:// or https:// scheme with a valid host.")
    return cleaned


def _http_post_json(
    url: str,
    headers: Dict[str, str],
    payload: Dict[str, Any],
    timeout: float,
) -> Tuple[int, Dict[str, Any]]:
    """Blocking stdlib HTTP POST returning (status_code, parsed_json)."""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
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


def _mcp_tools_to_openai(tools: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Convert MCP tool definitions to OpenAI function-calling tool specs."""
    converted = []
    for tool in tools:
        name = tool.get("name")
        if not isinstance(name, str) or not name:
            continue
        schema = tool.get("inputSchema")
        if not isinstance(schema, dict):
            schema = {"type": "object", "properties": {}}
        converted.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": str(tool.get("description") or "")[:1024],
                    "parameters": schema,
                },
            }
        )
    return converted


TOOL_CALL_TAG_RE = re.compile(r"<tool_call>\s*([\s\S]*?)\s*</tool_call>", re.IGNORECASE)
UNCLOSED_TOOL_CALL_TAG_RE = re.compile(r"<tool_call>\s*([\s\S]+)$", re.IGNORECASE)
FENCED_TOOL_CALL_RE = re.compile(r"```(?:tool_call|json)?\s*\n([\s\S]*?)```", re.IGNORECASE)
SMART_DOUBLE_QUOTE_TRANS = str.maketrans(
    {
        "\u201c": '"',
        "\u201d": '"',
        "\u201e": '"',
        "\u201f": '"',
    }
)
TREE_GLYPH_RE = re.compile(r"[▲▴▶▸►▼▾◀◂]")
MAX_FULL_TOOLS_JSON_CHARS = 20000


def _strip_optional_code_fence(text: str) -> str:
    stripped = text.strip()
    m = re.match(r"^```[A-Za-z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n?```\s*$", stripped)
    return m.group(1).strip() if m else stripped


def _decode_json_objects(text: str) -> List[Any]:
    """Decode one JSON value/array or a sequence of whitespace-separated JSON objects."""
    decoder = json.JSONDecoder()
    objs: List[Any] = []
    idx = 0
    length = len(text)
    while idx < length:
        while idx < length and text[idx].isspace():
            idx += 1
        if idx >= length:
            break
        val, next_idx = decoder.raw_decode(text, idx)
        objs.append(val)
        idx = next_idx
    return objs


def _load_tolerant_json_items(raw_text: str) -> List[Any]:
    """Parse JSON tolerating optional fences, code-header chrome, trailing commas, and curly quotes."""
    base = TREE_GLYPH_RE.sub("", _strip_optional_code_fence(raw_text)).strip()
    if not base:
        return []

    slices = [base]
    first_brace = min((i for i in (base.find("{"), base.find("[")) if i >= 0), default=-1)
    if first_brace > 0:
        slices.append(base[first_brace:])

    candidates: List[str] = []
    for chunk in slices:
        candidates.append(chunk)
        normalized_quotes = chunk.translate(SMART_DOUBLE_QUOTE_TRANS)
        if normalized_quotes != chunk:
            candidates.append(normalized_quotes)
        for q_variant in (chunk, normalized_quotes):
            no_trailing = re.sub(r",(\s*[}\]])", r"\1", q_variant)
            if no_trailing not in candidates:
                candidates.append(no_trailing)

    for cand in candidates:
        try:
            decoded = _decode_json_objects(cand)
        except json.JSONDecodeError:
            continue
        items: List[Any] = []
        for obj in decoded:
            if isinstance(obj, list):
                items.extend(obj)
            else:
                items.append(obj)
        if items:
            return items
    return []


def _compact_schema_type(schema: Any, depth: int = 0) -> str:
    """Render a compact, readable type notation for an OpenAI JSON Schema node."""
    if not isinstance(schema, dict):
        return "any"
    enum_vals = schema.get("enum")
    if isinstance(enum_vals, list) and enum_vals:
        preview = "|".join(json.dumps(v, ensure_ascii=False) for v in enum_vals[:6])
        if len(enum_vals) > 6:
            preview += "|..."
        return preview
    raw_type = schema.get("type")
    if isinstance(raw_type, list):
        type_str = "|".join(str(t) for t in raw_type if t) or "any"
    else:
        type_str = str(raw_type or "").strip()

    if type_str == "array" or ("items" in schema and not type_str):
        item_type = _compact_schema_type(schema.get("items"), depth + 1) if depth < 2 else "any"
        return f"[{item_type}]"

    props = schema.get("properties")
    if (type_str == "object" or isinstance(props, dict)) and isinstance(props, dict) and props and depth < 2:
        req = set(schema.get("required") or []) if isinstance(schema.get("required"), list) else set()
        parts: List[str] = []
        for k, v in list(props.items())[:12]:
            star = "*" if k in req else ""
            parts.append(f"{k}{star}:{_compact_schema_type(v, depth + 1)}")
        if len(props) > 12:
            parts.append("...")
        return "{" + ", ".join(parts) + "}"

    return type_str or "any"


def _format_tools_for_browser(specs: List[Dict[str, Any]]) -> str:
    """Format OpenAI tools compactly so huge toolkits stay well under every web chat's input cap."""
    compact_json = json.dumps(specs, ensure_ascii=False, separators=(",", ":"))
    if len(compact_json) <= MAX_FULL_TOOLS_JSON_CHARS:
        return compact_json

    lines: List[str] = []
    for spec in specs:
        params = spec.get("parameters") if isinstance(spec.get("parameters"), dict) else {}
        props = params.get("properties") if isinstance(params.get("properties"), dict) else {}
        req = set(params.get("required") or []) if isinstance(params.get("required"), list) else set()
        sig_parts: List[str] = []
        for pname, pschema in props.items():
            mark = "*" if pname in req else "?"
            sig_parts.append(f"{pname}{mark}: {_compact_schema_type(pschema)}")
        raw_desc = str(spec.get("description") or "").replace("\r\n", "\n").split("\n", 1)[0].strip()
        desc = (raw_desc[:157] + "...") if len(raw_desc) > 160 else raw_desc
        sig = f"- {spec['name']}({', '.join(sig_parts)})"
        lines.append(f"{sig} — {desc}" if desc else sig)
    return "\n".join(lines)


def _normalize_openai_tool_specs(tools: Optional[List[Dict[str, Any]]]) -> List[Dict[str, Any]]:
    """Extract normalized `{name, description, parameters}` definitions from OpenAI `tools`."""
    specs: List[Dict[str, Any]] = []
    if not isinstance(tools, list):
        return specs
    for item in tools:
        if not isinstance(item, dict):
            continue
        fn = item.get("function") if isinstance(item.get("function"), dict) else item
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        params = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {"type": "object", "properties": {}}
        specs.append(
            {
                "name": name.strip(),
                "description": str(fn.get("description") or "").strip()[:1024],
                "parameters": params,
            }
        )
    return specs


def _inject_browser_tools_prompt(
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
) -> List[Dict[str, Any]]:
    """Augment messages with deterministic OpenAI function-calling instructions for browser providers."""
    specs = _normalize_openai_tool_specs(tools)
    if not specs:
        return messages

    tools_block = _format_tools_for_browser(specs)
    protocol_instruction = (
        "[OPENAI FUNCTION-CALLING BRIDGE — HOST TOOLS AVAILABLE]\n"
        "You are serving an OpenAI-compatible `/v1/chat/completions` API request from an external host application "
        "(such as Craft Anything or an MCP/OpenAI client). The host application has provided the following callable tools "
        "and will execute them directly when you emit a `<tool_call>` block.\n"
        "IMPORTANT:\n"
        "1. These tools ARE available right now through the calling host application (independent of any VS Code or IDE MCP target).\n"
        "2. Whenever you need to call one or more of these tools, emit each call inside `<tool_call>...</tool_call>` tags wrapping a fenced ```json code block containing a valid JSON object with ASCII straight double quotes (`\"`), `\"name\"`, and `\"arguments\"` keys:\n"
        "<tool_call>\n"
        "```json\n"
        "{\"name\":\"tool_name_here\",\"arguments\":{\"param\":\"value\"}}\n"
        "```\n"
        "</tool_call>\n"
        "3. Do NOT claim the tools are unavailable or blocked by a target server. After emitting `<tool_call>` blocks, stop your turn and wait for the `[TOOL_RESULT]` message.\n"
        "4. When no further tool calls are needed, reply normally with your final answer.\n\n"
        f"Available Host Tools:\n{tools_block}"
    )
    out = [dict(m) for m in messages if isinstance(m, dict)]
    if out and str(out[0].get("role") or "").lower() == "system":
        existing = str(out[0].get("content") or "").strip()
        out[0]["content"] = f"{existing}\n\n{protocol_instruction}".strip()
    else:
        out.insert(0, {"role": "system", "content": protocol_instruction})
    return out


def _parse_browser_tool_calls(
    content: str,
    tools: Optional[List[Dict[str, Any]]],
) -> Tuple[str, List[Dict[str, Any]]]:
    """Parse `<tool_call>` blocks (or matching JSON tool call blocks) from a browser reply into OpenAI `tool_calls`."""
    specs = _normalize_openai_tool_specs(tools)
    if not specs or not isinstance(content, str) or not content.strip():
        return content, []

    allowed_names = {s["name"] for s in specs}
    parsed_calls: List[Dict[str, Any]] = []
    spans_to_strip: List[Tuple[int, int]] = []

    def _try_extract_call(raw_json: str) -> List[Dict[str, Any]]:
        items = _load_tolerant_json_items(raw_json)
        extracted: List[Dict[str, Any]] = []
        for entry in items:
            if not isinstance(entry, dict):
                continue
            fn_block = entry.get("function") if isinstance(entry.get("function"), dict) else None
            name = str(
                (fn_block.get("name") if fn_block else None)
                or entry.get("name")
                or entry.get("tool")
                or entry.get("command")
                or ""
            ).strip()
            if not name or name not in allowed_names:
                continue
            raw_args = (
                fn_block.get("arguments")
                if fn_block and "arguments" in fn_block
                else entry.get("arguments", entry.get("params", entry.get("parameters", {})))
            )
            if isinstance(raw_args, str):
                try:
                    args_str = json.dumps(json.loads(raw_args), ensure_ascii=False)
                except json.JSONDecodeError:
                    args_str = json.dumps({"_raw": raw_args}, ensure_ascii=False)
            elif isinstance(raw_args, dict):
                args_str = json.dumps(raw_args, ensure_ascii=False)
            else:
                args_str = "{}"
            call_id = str(entry.get("id") or f"call_{uuid.uuid4().hex[:12]}")
            extracted.append(
                {
                    "id": call_id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": args_str,
                    },
                }
            )
        return extracted

    for match in TOOL_CALL_TAG_RE.finditer(content):
        calls = _try_extract_call(match.group(1))
        if calls:
            parsed_calls.extend(calls)
            spans_to_strip.append(match.span())

    if not parsed_calls:
        return content, []

    cleaned_parts: List[str] = []
    last_idx = 0
    for start, end in sorted(spans_to_strip):
        if start > last_idx:
            cleaned_parts.append(content[last_idx:start])
        last_idx = max(last_idx, end)
    if last_idx < len(content):
        cleaned_parts.append(content[last_idx:])
    cleaned_text = "\n".join(part.strip() for part in cleaned_parts if part.strip()).strip()
    return cleaned_text, parsed_calls


class AIGateway:
    """Manages OpenAI-compatible AI providers, model routing, and fallback chains."""

    def __init__(
        self,
        config_path: Path,
        logger: Optional[Callable[[str], None]] = None,
        browser_executor: Optional[Callable[..., Any]] = None,
        approval_requester: Optional[Callable[..., Any]] = None,
    ) -> None:
        self.config_path = config_path
        self._log = logger or (lambda _msg: None)
        self.browser_executor = browser_executor
        self.approval_requester = approval_requester
        self.providers: Dict[str, Dict[str, Any]] = {}
        self.routing: Dict[str, Any] = {
            "defaultProvider": "",
            "fallbackChain": [],
            "subagentRouting": {},
        }
        self._started_at: float = time.monotonic()
        self._cooldowns: Dict[str, float] = {}
        self._tool_cache: Dict[str, Tuple[float, str]] = {}
        self._metrics: Dict[str, Any] = {
            "total_requests": 0,
            "total_errors": 0,
            "total_fallbacks": 0,
            "total_rate_limits": 0,
            "tool_cache_hits": 0,
            "tool_cache_misses": 0,
            "providers": {},
        }
        self.rate_limit_cooldown_s: float = DEFAULT_RATE_LIMIT_COOLDOWN_S
        self.tool_cache_ttl_s: float = DEFAULT_TOOL_CACHE_TTL_S
        self.max_browser_concurrency: int = DEFAULT_MAX_BROWSER_CONCURRENCY
        self.max_gateway_depth: int = DEFAULT_MAX_GATEWAY_DEPTH
        self.force_browser: bool = False
        self._browser_semaphore: Optional[asyncio.Semaphore] = None
        self.security: Dict[str, Any] = load_security_config(config_path)
        self.reload()

    def reload(self) -> None:
        """Load aiProviders and routing sections from config.json."""
        self.providers = {}
        self.routing = {
            "defaultProvider": "",
            "fallbackChain": [],
            "subagentRouting": {},
        }
        self.security = load_security_config(self.config_path)
        if not self.config_path.exists():
            return
        try:
            data = json.loads(self.config_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as err:
            self._log(f"[gateway] failed to read {self.config_path.name}: {err}")
            return
        if not isinstance(data, dict):
            return

        raw_providers = data.get("aiProviders")
        if isinstance(raw_providers, dict):
            for pid, cfg in raw_providers.items():
                if not isinstance(pid, str) or not PROVIDER_ID_PATTERN.fullmatch(pid):
                    continue
                if not isinstance(cfg, dict):
                    continue
                base_url = str(cfg.get("baseUrl") or "").strip().rstrip("/")
                if not base_url:
                    continue
                try:
                    base_url = _validate_base_url(base_url)
                except ValueError as err:
                    self._log(f"[gateway] skipping provider '{pid}' with invalid baseUrl: {err}")
                    continue
                models = [str(m) for m in cfg.get("models", []) if isinstance(m, str) and m.strip()]
                default_model = str(cfg.get("defaultModel") or (models[0] if models else "")).strip()
                if default_model and default_model not in models:
                    models.insert(0, default_model)
                self.providers[pid] = {
                    "id": pid,
                    "type": str(cfg.get("type") or "openai").strip().lower(),
                    "baseUrl": base_url,
                    "apiKey": str(cfg.get("apiKey") or ""),
                    "models": models,
                    "defaultModel": default_model,
                    "enabled": bool(cfg.get("enabled", True)),
                    "headers": cfg.get("headers") if isinstance(cfg.get("headers"), dict) else {},
                }

        raw_routing = data.get("routing")
        if isinstance(raw_routing, dict):
            default_provider = str(raw_routing.get("defaultProvider") or "").strip()
            fallback_chain = [
                str(item).strip()
                for item in raw_routing.get("fallbackChain", [])
                if isinstance(item, str) and item.strip()
            ]
            subagent_routing = raw_routing.get("subagentRouting")
            if not isinstance(subagent_routing, dict):
                subagent_routing = {}
            default_browser_provider = str(raw_routing.get("defaultBrowserProvider") or "gemini").strip().lower()
            self.force_browser = bool(raw_routing.get("forceBrowser", False))
            self.routing = {
                "defaultProvider": default_provider,
                "defaultBrowserProvider": default_browser_provider,
                "forceBrowser": self.force_browser,
                "fallbackChain": fallback_chain,
                "subagentRouting": subagent_routing,
            }
            if isinstance(raw_routing.get("cooldownSeconds"), (int, float)) and raw_routing["cooldownSeconds"] >= 0:
                self.rate_limit_cooldown_s = float(raw_routing["cooldownSeconds"])
            if isinstance(raw_routing.get("toolCacheTtlSeconds"), (int, float)) and raw_routing["toolCacheTtlSeconds"] >= 0:
                self.tool_cache_ttl_s = float(raw_routing["toolCacheTtlSeconds"])
            if isinstance(raw_routing.get("maxBrowserConcurrency"), int) and raw_routing["maxBrowserConcurrency"] >= 1:
                self.max_browser_concurrency = raw_routing["maxBrowserConcurrency"]
            if isinstance(raw_routing.get("maxGatewayDepth"), int) and raw_routing["maxGatewayDepth"] >= 1:
                self.max_gateway_depth = raw_routing["maxGatewayDepth"]
            self._browser_semaphore = None

    def _provider_stats(self, pid: str) -> Dict[str, Any]:
        stats = self._metrics["providers"].get(pid)
        if stats is None:
            stats = {"requests": 0, "errors": 0, "rate_limits": 0, "total_latency_ms": 0}
            self._metrics["providers"][pid] = stats
        return stats

    def is_in_cooldown(self, pid: str) -> bool:
        until = self._cooldowns.get(pid)
        if not until:
            return False
        if time.monotonic() >= until:
            self._cooldowns.pop(pid, None)
            return False
        return True

    def mark_rate_limited(self, pid: str, cooldown_s: Optional[float] = None) -> None:
        dur = self.rate_limit_cooldown_s if cooldown_s is None else max(0.0, float(cooldown_s))
        if dur > 0:
            self._cooldowns[pid] = time.monotonic() + dur
        self._metrics["total_rate_limits"] += 1
        self._provider_stats(pid)["rate_limits"] += 1

    def get_metrics(self) -> Dict[str, Any]:
        now = time.monotonic()
        providers_out: Dict[str, Any] = {}
        for pid, st in self._metrics["providers"].items():
            reqs = st["requests"]
            avg_ms = int(st["total_latency_ms"] / reqs) if reqs > 0 else 0
            cd_until = self._cooldowns.get(pid, 0.0)
            cd_rem = round(max(0.0, cd_until - now), 2)
            providers_out[pid] = {
                "requests": reqs,
                "errors": st["errors"],
                "rate_limits": st["rate_limits"],
                "avg_latency_ms": avg_ms,
                "cooldown_remaining_s": cd_rem,
            }
        active_cooldowns = {
            pid: round(max(0.0, until - now), 2)
            for pid, until in list(self._cooldowns.items())
            if until > now
        }
        return {
            "uptime_s": round(now - self._started_at, 2),
            "total_requests": self._metrics["total_requests"],
            "total_errors": self._metrics["total_errors"],
            "total_fallbacks": self._metrics["total_fallbacks"],
            "total_rate_limits": self._metrics["total_rate_limits"],
            "tool_cache_hits": self._metrics["tool_cache_hits"],
            "tool_cache_misses": self._metrics["tool_cache_misses"],
            "active_cooldowns": active_cooldowns,
            "providers": providers_out,
        }

    def list_providers(self) -> List[Dict[str, Any]]:
        """Return sanitized provider metadata (never exposing raw API keys)."""
        result = []
        for pid, cfg in self.providers.items():
            resolved_key = _resolve_env_api_key(cfg.get("apiKey", ""))
            result.append(
                {
                    "id": pid,
                    "type": cfg["type"],
                    "baseUrl": cfg["baseUrl"],
                    "models": list(cfg["models"]),
                    "defaultModel": cfg["defaultModel"],
                    "enabled": cfg["enabled"],
                    "hasApiKey": bool(resolved_key),
                }
            )
        return result

    def list_models(self, browser_providers: Optional[List[str]] = None) -> List[Dict[str, Any]]:
        """Return OpenAI-compatible /v1/models entries for API + browser providers."""
        now = int(time.time())
        models: List[Dict[str, Any]] = []
        for pid, cfg in self.providers.items():
            if not cfg.get("enabled"):
                continue
            for model_name in cfg.get("models") or ([cfg["defaultModel"]] if cfg.get("defaultModel") else []):
                models.append(
                    {
                        "id": f"{pid}/{model_name}",
                        "object": "model",
                        "created": now,
                        "owned_by": pid,
                    }
                )
        for bprov in browser_providers or list(DEFAULT_BROWSER_PROVIDERS):
            models.append(
                {
                    "id": f"browser/{bprov}",
                    "object": "model",
                    "created": now,
                    "owned_by": "snapgent-browser",
                }
            )
        return models

    def is_api_provider(self, provider: Optional[str]) -> bool:
        if not isinstance(provider, str) or not provider.strip():
            return False
        token = provider.strip()
        if token.lower() in ("auto", "gateway"):
            return any(p.get("enabled") for p in self.providers.values())
        if "/" in token:
            pid = token.split("/", 1)[0]
            return pid in self.providers and bool(self.providers[pid].get("enabled"))
        return token in self.providers and bool(self.providers[token].get("enabled"))

    def resolve_route(
        self,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        fallback: bool = True,
        profile: Optional[str] = None,
        force_browser: bool = False,
    ) -> Tuple[List[Tuple[str, str]], Optional[str]]:
        """Build ordered (provider_id, model_name) candidates plus optional browser fallback."""
        candidates: List[Tuple[str, str]] = []
        browser_fallback: Optional[str] = None
        seen = set()

        def _add_target(target: str, explicit_model: Optional[str] = None) -> None:
            nonlocal browser_fallback
            token = target.strip()
            if not token:
                return
            if token.startswith("browser:") or token.startswith("browser/"):
                bname = token.split(":", 1)[1] if ":" in token else token.split("/", 1)[1]
                if bname and browser_fallback is None:
                    browser_fallback = bname.strip().lower()
                return
            pid = token
            mname = explicit_model or ""
            if "/" in token and token.split("/", 1)[0] in self.providers:
                pid, mname = token.split("/", 1)
                if explicit_model:
                    mname = explicit_model
            cfg = self.providers.get(pid)
            if not cfg or not cfg.get("enabled"):
                return
            resolved_model = (mname or cfg.get("defaultModel") or "").strip()
            if not resolved_model:
                return
            key = (pid, resolved_model)
            if key not in seen:
                seen.add(key)
                candidates.append(key)

        raw_provider = (provider or "").strip()
        raw_model = (model or "").strip()

        # Support OpenAI-style model="browser/gemini" or "browser:gemini" when provider is omitted.
        if not raw_provider and (raw_model.startswith("browser/") or raw_model.startswith("browser:")):
            raw_provider, raw_model = raw_model, ""

        # Support OpenAI-style model="ollama/qwen2.5-coder:7b" when provider is omitted.
        if not raw_provider and "/" in raw_model:
            maybe_pid, maybe_model = raw_model.split("/", 1)
            if maybe_pid in self.providers:
                raw_provider, raw_model = maybe_pid, maybe_model

        explicit_browser = raw_provider.startswith("browser/") or raw_provider.startswith("browser:")

        if force_browser or self.force_browser:
            if explicit_browser:
                _add_target(raw_provider, None)
            if browser_fallback is None:
                default_browser = str(self.routing.get("defaultBrowserProvider") or "gemini").strip().lower()
                if default_browser:
                    browser_fallback = default_browser
            return [], browser_fallback

        if raw_provider and raw_provider.lower() not in ("auto", "gateway"):
            _add_target(raw_provider, raw_model or None)
        elif profile and isinstance(self.routing.get("subagentRouting", {}).get(profile), list):
            for entry in self.routing["subagentRouting"][profile]:
                if isinstance(entry, str):
                    _add_target(entry, raw_model or None)
        elif self.routing.get("defaultProvider"):
            _add_target(self.routing["defaultProvider"], raw_model or None)

        if fallback and not explicit_browser:
            for entry in self.routing.get("fallbackChain", []):
                if isinstance(entry, str):
                    _add_target(entry, None)
            # If still empty, include any enabled provider as a last-resort API candidate.
            if not candidates:
                for pid, cfg in self.providers.items():
                    if cfg.get("enabled"):
                        _add_target(pid, raw_model or None)
            if browser_fallback is None:
                default_browser = str(self.routing.get("defaultBrowserProvider") or "gemini").strip().lower()
                if default_browser:
                    browser_fallback = default_browser

        return candidates, browser_fallback

    async def chat_completion(
        self,
        messages: List[Dict[str, Any]],
        provider: Optional[str] = None,
        model: Optional[str] = None,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
        fallback: bool = True,
        timeout: float = 120.0,
        profile: Optional[str] = None,
        force_browser: bool = False,
    ) -> Dict[str, Any]:
        """Execute an OpenAI-compatible chat completion with automatic fallback."""
        self._metrics["total_requests"] += 1
        candidates, browser_fallback = self.resolve_route(
            provider=provider,
            model=model,
            fallback=fallback,
            profile=profile,
            force_browser=force_browser,
        )
        # Reorder cooled-down API providers to the back when healthy alternatives exist.
        if len(candidates) > 1:
            healthy = [c for c in candidates if not self.is_in_cooldown(c[0])]
            cooled = [c for c in candidates if self.is_in_cooldown(c[0])]
            if healthy:
                candidates = healthy + cooled
        attempts: List[Dict[str, Any]] = []

        async def _try_browser() -> Optional[Dict[str, Any]]:
            if not browser_fallback or not self.browser_executor:
                return None
            if self._browser_semaphore is None:
                self._browser_semaphore = asyncio.Semaphore(max(1, self.max_browser_concurrency))
            browser_messages = _inject_browser_tools_prompt(messages, tools) if tools else messages
            started_b = time.monotonic()
            try:
                async with self._browser_semaphore:
                    bres = await self.browser_executor(
                        provider=browser_fallback,
                        messages=browser_messages,
                        timeout=timeout,
                    )
            except Exception as berr:
                attempts.append(
                    {
                        "provider": f"browser/{browser_fallback}",
                        "model": browser_fallback,
                        "ok": False,
                        "error": str(berr) or type(berr).__name__,
                        "duration_ms": int((time.monotonic() - started_b) * 1000),
                    }
                )
                return None
            duration_b = int((time.monotonic() - started_b) * 1000)
            if isinstance(bres, dict) and bres.get("ok"):
                raw_content_b = str(bres.get("content") or bres.get("result") or "")
                content_b, parsed_tool_calls = _parse_browser_tool_calls(raw_content_b, tools)
                used_b = str(bres.get("provider") or browser_fallback)
                if tools:
                    self._log(
                        f"[gateway] browser/{used_b} parsed_tool_calls={len(parsed_tool_calls)} "
                        f"raw_chars={len(raw_content_b)} clean_chars={len(content_b)}"
                    )
                attempts.append(
                    {
                        "provider": f"browser/{used_b}",
                        "model": used_b,
                        "ok": True,
                        "duration_ms": duration_b,
                    }
                )
                assistant_message: Dict[str, Any] = {"role": "assistant", "content": content_b}
                if parsed_tool_calls:
                    assistant_message["tool_calls"] = parsed_tool_calls
                return {
                    "ok": True,
                    "provider": "browser",
                    "model": used_b,
                    "content": content_b,
                    "message": assistant_message,
                    "usage": {},
                    "raw": bres,
                    "attempts": attempts,
                }
            err_b = (bres.get("error") if isinstance(bres, dict) else None) or "Browser extension execution failed."
            attempts.append(
                {
                    "provider": f"browser/{browser_fallback}",
                    "model": browser_fallback,
                    "ok": False,
                    "error": str(err_b),
                    "duration_ms": duration_b,
                }
            )
            return None

        if not candidates:
            browser_res = await _try_browser()
            if browser_res:
                return browser_res
            last_err = attempts[-1]["error"] if attempts else "No enabled OpenAI-compatible provider matched the request."
            return {
                "ok": False,
                "error": last_err,
                "attempts": attempts,
                "fallback_browser": browser_fallback,
            }
        for pid, mname in candidates:
            cfg = self.providers[pid]
            base_url = _validate_base_url(cfg["baseUrl"]).rstrip("/")
            url = base_url if base_url.endswith("/chat/completions") else f"{base_url}/chat/completions"
            api_key = _resolve_env_api_key(cfg.get("apiKey", ""))
            headers = {
                "Content-Type": "application/json",
                "Accept": "application/json",
            }
            if api_key:
                headers["Authorization"] = f"Bearer {api_key}"
            for hk, hv in (cfg.get("headers") or {}).items():
                if isinstance(hk, str) and isinstance(hv, str):
                    headers[hk] = _resolve_env_api_key(hv)

            payload: Dict[str, Any] = {
                "model": mname,
                "messages": messages,
                "stream": False,
            }
            if temperature is not None:
                payload["temperature"] = temperature
            if max_tokens is not None:
                payload["max_tokens"] = max_tokens
            if tools:
                payload["tools"] = tools

            started = time.monotonic()
            pstats = self._provider_stats(pid)
            pstats["requests"] += 1
            try:
                status, data = await asyncio.to_thread(_http_post_json, url, headers, payload, timeout)
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError, ValueError) as err:
                err_text = str(err).strip() or type(err).__name__
                dur_err = int((time.monotonic() - started) * 1000)
                pstats["errors"] += 1
                pstats["total_latency_ms"] += dur_err
                attempts.append(
                    {
                        "provider": pid,
                        "model": mname,
                        "ok": False,
                        "error": err_text,
                        "duration_ms": dur_err,
                    }
                )
                self._log(f"[gateway] {pid}/{mname} failed: {err_text}")
                continue

            duration_ms = int((time.monotonic() - started) * 1000)
            pstats["total_latency_ms"] += duration_ms
            if status >= 400 or not isinstance(data, dict) or not data.get("choices"):
                pstats["errors"] += 1
                if status == 429:
                    self.mark_rate_limited(pid)
                err_obj = data.get("error") if isinstance(data, dict) else str(data)
                if isinstance(err_obj, dict):
                    err_msg = str(err_obj.get("message") or err_obj)
                else:
                    err_msg = str(err_obj or f"HTTP {status}")
                attempts.append(
                    {
                        "provider": pid,
                        "model": mname,
                        "ok": False,
                        "status": status,
                        "error": err_msg,
                        "duration_ms": duration_ms,
                    }
                )
                self._log(f"[gateway] {pid}/{mname} HTTP {status}: {err_msg[:200]}")
                continue

            choice = data["choices"][0]
            message = choice.get("message") if isinstance(choice, dict) else {}
            content = message.get("content") if isinstance(message, dict) else ""
            if isinstance(content, list):
                content = "\n".join(
                    part.get("text", "") for part in content if isinstance(part, dict) and part.get("text")
                )
            attempts.append(
                {
                    "provider": pid,
                    "model": mname,
                    "ok": True,
                    "status": status,
                    "duration_ms": duration_ms,
                }
            )
            if len(attempts) > 1:
                self._metrics["total_fallbacks"] += 1
            return {
                "ok": True,
                "provider": pid,
                "model": mname,
                "content": str(content or ""),
                "message": message if isinstance(message, dict) else {"role": "assistant", "content": str(content or "")},
                "usage": data.get("usage") if isinstance(data.get("usage"), dict) else {},
                "raw": data,
                "attempts": attempts,
            }

        browser_res = await _try_browser()
        if browser_res:
            if len(attempts) > 1:
                self._metrics["total_fallbacks"] += 1
            return browser_res

        self._metrics["total_errors"] += 1
        last_err = attempts[-1]["error"] if attempts else "All providers failed."
        return {
            "ok": False,
            "error": f"All API providers failed. Last error: {last_err}",
            "attempts": attempts,
            "fallback_browser": browser_fallback,
        }

    async def run_subagent(
        self,
        task: str,
        target_server: str,
        mcp_servers: Dict[str, Any],
        provider: Optional[str] = None,
        model: Optional[str] = None,
        allow_tools: bool = True,
        timeout: float = 180.0,
        max_turns: int = 8,
        approved_destructive: bool = False,
        check_stopped: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        """Run an isolated headless subagent via OpenAI-compatible API or thin browser pipe with MCP tool loop."""
        server = mcp_servers.get(target_server) if allow_tools else None
        openai_tools = _mcp_tools_to_openai(server.tools) if (server and server.alive and server.tools) else None

        system_prompt = (
            "You are a concise, autonomous Snapgent subagent delegated by a parent AI session. "
            "Complete the assigned task directly and return a clear final summary."
        )
        if openai_tools:
            system_prompt += f" You have access to MCP tools on target server '{target_server}'."

        messages: List[Dict[str, Any]] = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": task},
        ]

        deadline = time.monotonic() + max(10.0, timeout)
        active_provider = provider
        active_model = model
        last_provider = provider or ""
        last_model = model or ""

        for _turn in range(max_turns):
            if check_stopped and check_stopped():
                return {
                    "ok": False,
                    "provider": last_provider,
                    "model": last_model,
                    "error": "Stopped by Snapgent emergency stop.",
                }
            remaining = deadline - time.monotonic()
            if remaining <= 2.0:
                return {
                    "ok": False,
                    "provider": last_provider,
                    "model": last_model,
                    "error": "Gateway subagent timed out.",
                }
            res = await self.chat_completion(
                messages=messages,
                provider=active_provider,
                model=active_model,
                tools=openai_tools,
                fallback=(_turn == 0),
                timeout=min(remaining, 120.0),
            )
            if not res.get("ok"):
                return {
                    "ok": False,
                    "provider": last_provider,
                    "model": last_model,
                    "error": res.get("error") or "Gateway subagent failed.",
                    "fallback_browser": res.get("fallback_browser"),
                    "attempts": res.get("attempts", []),
                }

            last_provider = res["provider"]
            last_model = res["model"]
            active_provider = f"browser/{last_model}" if last_provider == "browser" else last_provider
            active_model = "" if last_provider == "browser" else last_model
            assistant_msg = res["message"]
            tool_calls = assistant_msg.get("tool_calls") if isinstance(assistant_msg, dict) else None

            if not tool_calls or not server or not server.alive:
                return {
                    "ok": True,
                    "provider": last_provider,
                    "model": last_model,
                    "result": str(res.get("content") or "").strip(),
                    "via": "gateway",
                }

            messages.append(assistant_msg)
            for call in tool_calls:
                if check_stopped and check_stopped():
                    return {
                        "ok": False,
                        "provider": last_provider,
                        "model": last_model,
                        "error": "Stopped by Snapgent emergency stop.",
                    }
                call_id = str(call.get("id") or f"call_{uuid.uuid4().hex[:8]}")
                fn = call.get("function") if isinstance(call, dict) else {}
                tool_name = str(fn.get("name") or "")
                raw_args = fn.get("arguments")
                if isinstance(raw_args, str):
                    try:
                        parsed_args = json.loads(raw_args) if raw_args.strip() else {}
                    except json.JSONDecodeError:
                        parsed_args = {}
                elif isinstance(raw_args, dict):
                    parsed_args = raw_args
                else:
                    parsed_args = {}

                decision = classify_tool_action(
                    target_server,
                    tool_name,
                    parsed_args,
                    extra_destructive=self.security.get("extraDestructiveTools"),
                    gate_sensitive_paths=bool(self.security.get("gateSensitivePaths", True)),
                )
                if (
                    self.security.get("requireApprovalForDestructive", True)
                    and not self.security.get("autoApproveDestructive", False)
                    and decision.requires_approval
                ):
                    if callable(self.approval_requester):
                        approval = await self.approval_requester(
                            server_id=target_server,
                            tool_name=tool_name,
                            arguments=parsed_args,
                            category=decision.category,
                            reason=decision.reason,
                            requester_label=f"gateway/{last_provider or 'subagent'}",
                            timeout_s=min(
                                float(self.security.get("approvalTimeoutSeconds", 60)),
                                max(5.0, deadline - time.monotonic()),
                            ),
                        )
                        if not approval.get("approved"):
                            tool_text = (
                                f"ERROR: {approval.get('error') or decision.reason}"
                            )
                            messages.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": call_id,
                                    "name": tool_name,
                                    "content": tool_text,
                                }
                            )
                            continue
                    else:
                        tool_text = (
                            f"ERROR: {decision.reason} No authenticated Snapgent approval UI is connected."
                        )
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": call_id,
                                "name": tool_name,
                                "content": tool_text,
                            }
                        )
                        continue

                cache_key = None
                if self.tool_cache_ttl_s > 0 and tool_name in READONLY_TOOL_NAMES:
                    cache_key = f"{target_server}:{tool_name}:{json.dumps(parsed_args, sort_keys=True, ensure_ascii=False)}"
                    cached = self._tool_cache.get(cache_key)
                    if cached and cached[0] > time.monotonic():
                        self._metrics["tool_cache_hits"] += 1
                        tool_text = cached[1]
                    else:
                        self._metrics["tool_cache_misses"] += 1
                        cached = None
                else:
                    cached = None

                if cached is None:
                    try:
                        tool_res = await server.call_tool(tool_name, parsed_args, min(max(5.0, deadline - time.monotonic()), 60.0))
                        text_parts = [
                            item.get("text", "")
                            for item in tool_res.get("content", [])
                            if isinstance(item, dict) and item.get("type") == "text"
                        ]
                        tool_text = "\n".join(text_parts) or json.dumps(tool_res, ensure_ascii=False)
                        if self.security.get("redactOutboundSecrets", True):
                            tool_text = redact_secrets(tool_text)
                        if cache_key and not tool_res.get("isError"):
                            self._tool_cache[cache_key] = (time.monotonic() + self.tool_cache_ttl_s, tool_text)
                    except Exception as err:
                        tool_text = f"ERROR: {err}"

                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call_id,
                        "name": tool_name,
                        "content": tool_text[:32000],
                    }
                )

        return {
            "ok": False,
            "provider": last_provider,
            "model": last_model,
            "error": f"Gateway subagent reached max turns ({max_turns}) without a final answer.",
        }

    async def run_subagent_batch(
        self,
        tasks: List[Any],
        target_server: str,
        mcp_servers: Dict[str, Any],
        provider: Optional[str] = None,
        model: Optional[str] = None,
        allow_tools: bool = True,
        timeout: float = 180.0,
        max_parallel: int = 6,
        approved_destructive: bool = False,
        check_stopped: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        """Run up to `max_parallel` subagents concurrently inside the Python daemon spine."""
        if not isinstance(tasks, list) or not tasks:
            return {"ok": False, "error": "tasks must be a non-empty array.", "results": []}
        cap = max(1, min(int(max_parallel), 6))
        if len(tasks) > cap:
            return {
                "ok": False,
                "error": f"Too many parallel subagents ({len(tasks)}); maximum is {cap}.",
                "results": [],
            }

        async def _run_one(index: int, item: Any) -> Dict[str, Any]:
            if isinstance(item, dict):
                task_text = str(item.get("task") or "").strip()
                item_provider = item.get("provider") or provider
                item_model = item.get("model") or model
                item_target = str(item.get("target_server") or target_server)
                item_allow_tools = item.get("allow_tools", allow_tools) is not False
                item_timeout = float(item.get("timeout") or timeout)
            else:
                task_text = str(item or "").strip()
                item_provider = provider
                item_model = model
                item_target = target_server
                item_allow_tools = allow_tools
                item_timeout = timeout
            if not task_text:
                return {"index": index, "ok": False, "error": f"Task at index {index} is empty."}
            out = await self.run_subagent(
                task=task_text,
                target_server=item_target,
                mcp_servers=mcp_servers,
                provider=item_provider,
                model=item_model,
                allow_tools=item_allow_tools,
                timeout=item_timeout,
                approved_destructive=approved_destructive,
                check_stopped=check_stopped,
            )
            return {"index": index, **out}

        results = await asyncio.gather(*(_run_one(i, t) for i, t in enumerate(tasks)))
        succeeded = sum(1 for r in results if r.get("ok"))
        failed = len(results) - succeeded
        return {
            "ok": failed == 0,
            "succeeded": succeeded,
            "failed": failed,
            "results": list(results),
        }

    def update_config(
        self,
        provider_id: Optional[str] = None,
        provider_config: Optional[Dict[str, Any]] = None,
        remove: bool = False,
        routing: Optional[Dict[str, Any]] = None,
    ) -> None:
        """Persist aiProviders / routing changes atomically to config.json and reload."""
        data = json.loads(self.config_path.read_text(encoding="utf-8")) if self.config_path.exists() else {}
        if not isinstance(data, dict):
            raise RuntimeError("config.json root must be a JSON object.")
        providers = data.setdefault("aiProviders", {})
        if not isinstance(providers, dict):
            raise RuntimeError("aiProviders must be a JSON object.")

        if provider_id is not None:
            if not isinstance(provider_id, str) or not PROVIDER_ID_PATTERN.fullmatch(provider_id):
                raise RuntimeError("Invalid AI provider id.")
            if remove:
                providers.pop(provider_id, None)
            else:
                if not isinstance(provider_config, dict):
                    raise RuntimeError("Provider configuration object is required.")
                base_url = _validate_base_url(str(provider_config.get("baseUrl") or ""))
                providers[provider_id] = {
                    "type": str(provider_config.get("type") or "openai").strip().lower(),
                    "baseUrl": base_url,
                    "apiKey": str(provider_config.get("apiKey") or ""),
                    "models": [str(m) for m in provider_config.get("models", []) if isinstance(m, str) and m.strip()],
                    "defaultModel": str(provider_config.get("defaultModel") or "").strip(),
                    "enabled": bool(provider_config.get("enabled", True)),
                }

        if routing is not None:
            if not isinstance(routing, dict):
                raise RuntimeError("routing must be a JSON object.")
            data["routing"] = routing

        tmp = self.config_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        tmp.replace(self.config_path)
        self.reload()


def _http_response(
    status: int,
    reason: str,
    body: bytes,
    content_type: str = "application/json; charset=utf-8",
    cors_origin: Optional[str] = None,
    extra_headers: Optional[List[str]] = None,
) -> bytes:
    headers = [
        f"HTTP/1.1 {status} {reason}",
        f"Content-Type: {content_type}",
        f"Content-Length: {len(body)}",
        "X-Content-Type-Options: nosniff",
        "Cache-Control: no-store",
    ]
    if cors_origin:
        headers.extend(
            [
                f"Access-Control-Allow-Origin: {cors_origin}",
                "Vary: Origin",
                "Access-Control-Allow-Methods: GET, POST, OPTIONS",
                "Access-Control-Allow-Headers: Content-Type, Authorization, X-Snapgent-Token, X-Snapgent-Depth, X-Snapgent-Force-Browser",
            ]
        )
    if extra_headers:
        headers.extend(extra_headers)
    headers.append("Connection: close")
    return ("\r\n".join(headers) + "\r\n\r\n").encode("utf-8") + body


async def start_http_gateway(
    bridge: Any,
    host: str,
    port: int,
    auth_token: Optional[str] = None,
) -> asyncio.AbstractServer:
    """Start a lightweight authenticated asyncio HTTP/1.1 OpenAI-compatible gateway server."""
    resolved_token = (
        auth_token
        if isinstance(auth_token, str) and auth_token.strip()
        else getattr(bridge, "auth_token", None) or ensure_auth_token()
    )

    async def _handle_http(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            header_bytes = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ConnectionError):
            writer.close()
            return

        cors_origin: Optional[str] = None
        try:
            header_text = header_bytes.decode("utf-8", errors="replace")
            lines = header_text.split("\r\n")
            request_line = lines[0].split(" ")
            if len(request_line) < 2:
                writer.write(_http_response(400, "Bad Request", b'{"error":"Malformed HTTP request"}'))
                await writer.drain()
                return
            method = request_line[0].upper()
            raw_target = request_line[1]
            if "?" in raw_target:
                path, query_string = raw_target.split("?", 1)
            else:
                path, query_string = raw_target, ""

            headers: Dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            sec = getattr(bridge, "security", None) or getattr(bridge.gateway, "security", {}) or {}
            host_hdr = headers.get("host", "").strip()
            if not is_allowed_host(host_hdr, allow_empty=False):
                err_host = {"error": {"message": "Host not allowed (loopback only)", "type": "forbidden_host"}}
                writer.write(_http_response(403, "Forbidden", json.dumps(err_host).encode("utf-8")))
                await writer.drain()
                return

            origin = headers.get("origin", "").strip()
            if origin:
                if not is_allowed_origin(
                    origin,
                    allowed_origins=sec.get("allowedOrigins"),
                    allowed_extension_ids=sec.get("allowedExtensionIds"),
                    allow_empty=True,
                ):
                    err_origin = {"error": {"message": "Origin not allowed", "type": "forbidden_origin"}}
                    writer.write(_http_response(403, "Forbidden", json.dumps(err_origin).encode("utf-8")))
                    await writer.drain()
                    return
                cors_origin = origin

            if method == "OPTIONS":
                writer.write(_http_response(204, "No Content", b"", cors_origin=cors_origin))
                await writer.drain()
                return

            require_auth = bool(sec.get("requireAuth", True))
            is_approver_req = False
            if require_auth:
                expected_caller = getattr(bridge, "auth_token", None) or resolved_token
                expected_approver = getattr(bridge, "approver_token", None)
                allow_query = bool(sec.get("allowQueryToken", False))
                candidate, source = extract_token_with_source(headers, query_string, allow_query=allow_query)
                is_approver_req = bool(expected_approver) and verify_token(candidate, expected_approver)
                is_valid = is_approver_req or verify_token(candidate, expected_caller)
                if not is_valid:
                    auth_code = "query_token_deprecated" if source == "query_disallowed" else (
                        "invalid_token" if candidate else "missing_token"
                    )
                    gw_logger = getattr(getattr(bridge, "gateway", None), "_log", None)
                    if callable(gw_logger):
                        ua = headers.get("user-agent", "")[:60]
                        gw_logger(
                            f"[gateway] 401 {method} {path} code={auth_code} source={source or 'none'} "
                            f"origin={origin or 'none'} ua={ua or 'none'}"
                        )
                    err_msg = (
                        "Unauthorized: query string ?token= is disabled; pass Authorization: Bearer <token>."
                        if auth_code == "query_token_deprecated"
                        else "Unauthorized: provide Authorization: Bearer <token> from ~/.snapgent/auth-token."
                    )
                    err_auth = {"error": {"message": err_msg, "type": "unauthorized", "code": auth_code}}
                    writer.write(
                        _http_response(
                            401,
                            "Unauthorized",
                            json.dumps(err_auth).encode("utf-8"),
                            cors_origin=cors_origin,
                            extra_headers=[
                                'WWW-Authenticate: Bearer realm="snapgent"',
                                f"X-Snapgent-Auth-Error: {auth_code}",
                                "Access-Control-Expose-Headers: X-Snapgent-Auth-Error",
                            ],
                        )
                    )
                    await writer.drain()
                    return

            content_length = int(headers.get("content-length", "0") or "0")
            body_bytes = b""
            if content_length > 0:
                if content_length > 16 * 1024 * 1024:
                    writer.write(_http_response(413, "Payload Too Large", b'{"error":"Payload too large"}', cors_origin=cors_origin))
                    await writer.drain()
                    return
                body_bytes = await asyncio.wait_for(reader.readexactly(content_length), timeout=30.0)

            if method == "GET" and path == "/health":
                mcp_servers = getattr(bridge, "servers", None) or {}
                clients = getattr(bridge, "clients", None)
                ext_connected = bool(clients) or bool(getattr(bridge, "extension_ws", None))
                payload = {
                    "ok": True,
                    "auth_required": require_auth,
                    "emergency_stopped": bool(getattr(bridge, "emergency_stopped", False)),
                    "providers": bridge.gateway.list_providers(),
                    "routing": bridge.gateway.routing,
                    "metrics": bridge.gateway.get_metrics(),
                    "extension_connected": ext_connected,
                    "mcp_servers": {
                        sid: {"alive": bool(getattr(srv, "alive", False)), "tools": len(getattr(srv, "tools", []) or [])}
                        for sid, srv in mcp_servers.items()
                    },
                }
                writer.write(_http_response(200, "OK", json.dumps(payload).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            if method == "GET" and path == "/metrics":
                payload = bridge.gateway.get_metrics()
                writer.write(_http_response(200, "OK", json.dumps(payload).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            if method == "GET" and path == "/v1/providers":
                payload = {
                    "providers": bridge.gateway.list_providers(),
                    "routing": bridge.gateway.routing,
                }
                writer.write(_http_response(200, "OK", json.dumps(payload).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            if method == "GET" and path == "/v1/models":
                payload = {"object": "list", "data": bridge.gateway.list_models()}
                writer.write(_http_response(200, "OK", json.dumps(payload).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            if method == "POST" and path == "/v1/emergency-stop":
                try:
                    req_json = json.loads(body_bytes.decode("utf-8")) if body_bytes.strip() else {}
                except (UnicodeDecodeError, json.JSONDecodeError):
                    req_json = {}
                active = bool(req_json.get("active", True)) if isinstance(req_json, dict) else True
                if not active and require_auth and getattr(bridge, "approver_token", None) and not is_approver_req:
                    err_priv = {
                        "error": {
                            "message": "Clearing emergency stop requires the approver token (~/.snapgent/approver-token).",
                            "type": "forbidden",
                        }
                    }
                    writer.write(_http_response(403, "Forbidden", json.dumps(err_priv).encode("utf-8"), cors_origin=cors_origin))
                    await writer.drain()
                    return
                reason = str(req_json.get("reason") or "Emergency stop triggered via gateway API.") if isinstance(req_json, dict) else ""
                setter = getattr(bridge, "set_emergency_stop", None)
                if callable(setter):
                    res_stop = setter(active, reason)
                    if asyncio.iscoroutine(res_stop):
                        await res_stop
                else:
                    setattr(bridge, "emergency_stopped", active)
                payload = {"ok": True, "emergency_stopped": bool(getattr(bridge, "emergency_stopped", active)), "reason": reason}
                writer.write(_http_response(200, "OK", json.dumps(payload).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            if method == "POST" and path == "/v1/subagents/batch":
                if getattr(bridge, "emergency_stopped", False):
                    err_stop = {"error": {"message": "Snapgent emergency stop is active.", "type": "emergency_stopped"}}
                    writer.write(_http_response(503, "Service Unavailable", json.dumps(err_stop).encode("utf-8"), cors_origin=cors_origin))
                    await writer.drain()
                    return
                try:
                    req_json = json.loads(body_bytes.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    writer.write(_http_response(400, "Bad Request", b'{"error":{"message":"Invalid JSON body"}}', cors_origin=cors_origin))
                    await writer.drain()
                    return
                tasks = req_json.get("tasks") if isinstance(req_json, dict) else None
                if not isinstance(tasks, list) or not tasks:
                    writer.write(_http_response(400, "Bad Request", b'{"error":{"message":"tasks array is required"}}', cors_origin=cors_origin))
                    await writer.drain()
                    return
                # Never allow external :17614 callers to self-assert destructive approval;
                # default allow_tools to False and cancel approvals automatically on disconnect.
                batch_task = asyncio.create_task(
                    bridge.gateway.run_subagent_batch(
                        tasks=tasks,
                        target_server=str(req_json.get("target_server") or "vscode"),
                        mcp_servers=getattr(bridge, "servers", None) or {},
                        provider=req_json.get("provider"),
                        model=req_json.get("model"),
                        allow_tools=bool(req_json.get("allow_tools", False)),
                        timeout=max(10.0, min(float(req_json.get("timeout", 180.0)), 600.0)),
                        approved_destructive=False,
                        check_stopped=lambda: bool(getattr(bridge, "emergency_stopped", False)),
                    )
                )

                async def _watch_disconnect() -> None:
                    try:
                        while not reader.at_eof():
                            chunk_eof = await reader.read(1)
                            if not chunk_eof:
                                break
                    except Exception:
                        pass

                disc_task = asyncio.create_task(_watch_disconnect())
                done, pending_tasks = await asyncio.wait(
                    {batch_task, disc_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for pt in pending_tasks:
                    pt.cancel()
                if pending_tasks:
                    await asyncio.gather(*pending_tasks, return_exceptions=True)
                if batch_task not in done or batch_task.cancelled():
                    return
                batch_res = batch_task.result()
                status_code = 200 if batch_res.get("ok") else 207
                reason_text = "OK" if status_code == 200 else "Multi-Status"
                writer.write(_http_response(status_code, reason_text, json.dumps(batch_res, ensure_ascii=False).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            if method == "POST" and path == "/v1/chat/completions":
                if getattr(bridge, "emergency_stopped", False):
                    err_stop = {"error": {"message": "Snapgent emergency stop is active.", "type": "emergency_stopped"}}
                    writer.write(_http_response(503, "Service Unavailable", json.dumps(err_stop).encode("utf-8"), cors_origin=cors_origin))
                    await writer.drain()
                    return
                raw_depth = headers.get("x-snapgent-depth", "0").strip()
                try:
                    req_depth = int(raw_depth)
                except ValueError:
                    req_depth = 0
                if req_depth >= bridge.gateway.max_gateway_depth:
                    err_loop = {
                        "error": {
                            "message": f"Loop guard triggered: X-Snapgent-Depth ({req_depth}) reached limit ({bridge.gateway.max_gateway_depth}).",
                            "type": "loop_detected",
                        }
                    }
                    writer.write(_http_response(508, "Loop Detected", json.dumps(err_loop).encode("utf-8"), cors_origin=cors_origin))
                    await writer.drain()
                    return
                try:
                    req_json = json.loads(body_bytes.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    writer.write(_http_response(400, "Bad Request", b'{"error":{"message":"Invalid JSON body"}}', cors_origin=cors_origin))
                    await writer.drain()
                    return
                messages = req_json.get("messages")
                if not isinstance(messages, list) or not messages:
                    writer.write(_http_response(400, "Bad Request", b'{"error":{"message":"messages array is required"}}', cors_origin=cors_origin))
                    await writer.drain()
                    return
                stream = bool(req_json.get("stream"))
                force_browser = bool(req_json.get("force_browser")) or (
                    headers.get("x-snapgent-force-browser", "").strip().lower() in ("1", "true", "yes")
                )
                if stream:
                    sse_hdrs = [
                        "HTTP/1.1 200 OK",
                        "Content-Type: text/event-stream; charset=utf-8",
                        "Cache-Control: no-cache, no-store",
                        "X-Content-Type-Options: nosniff",
                        "Connection: close",
                    ]
                    if cors_origin:
                        sse_hdrs.extend(
                            [
                                f"Access-Control-Allow-Origin: {cors_origin}",
                                "Vary: Origin",
                            ]
                        )
                    writer.write(("\r\n".join(sse_hdrs) + "\r\n\r\n").encode("utf-8"))
                    await writer.drain()
                    chat_task = asyncio.create_task(
                        bridge.gateway.chat_completion(
                            messages=messages,
                            provider=req_json.get("provider"),
                            model=req_json.get("model"),
                            temperature=req_json.get("temperature"),
                            max_tokens=req_json.get("max_tokens"),
                            tools=req_json.get("tools"),
                            fallback=req_json.get("fallback", True),
                            force_browser=force_browser,
                        )
                    )
                    try:
                        while not chat_task.done():
                            done_wait, _ = await asyncio.wait({chat_task}, timeout=15.0)
                            if not done_wait:
                                writer.write(b": keepalive\n\n")
                                await writer.drain()
                        result = chat_task.result()
                    except (ConnectionError, OSError):
                        chat_task.cancel()
                        await asyncio.gather(chat_task, return_exceptions=True)
                        return
                    completion_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
                    created = int(time.time())
                    if not result.get("ok"):
                        err_ev = {"error": {"message": result.get("error") or "Gateway error", "type": "gateway_error"}}
                        writer.write(f"data: {json.dumps(err_ev, ensure_ascii=False)}\n\ndata: [DONE]\n\n".encode("utf-8"))
                        await writer.drain()
                        return
                    model_label = f"{result['provider']}/{result['model']}"
                    msg_obj = result.get("message") if isinstance(result.get("message"), dict) else {}
                    tool_calls_out = msg_obj.get("tool_calls") if isinstance(msg_obj.get("tool_calls"), list) else []
                    finish_reason = "tool_calls" if tool_calls_out else "stop"
                    delta_payload: Dict[str, Any] = {"role": "assistant"}
                    if result.get("content") or not tool_calls_out:
                        delta_payload["content"] = result.get("content", "")
                    if tool_calls_out:
                        delta_payload["tool_calls"] = [
                            {
                                "index": idx,
                                "id": tc.get("id") or f"call_{idx}",
                                "type": tc.get("type") or "function",
                                "function": tc.get("function") or {},
                            }
                            for idx, tc in enumerate(tool_calls_out)
                            if isinstance(tc, dict)
                        ]
                    chunk = {
                        "id": completion_id,
                        "object": "chat.completion.chunk",
                        "created": created,
                        "model": model_label,
                        "choices": [
                            {"index": 0, "delta": delta_payload, "finish_reason": None}
                        ],
                    }
                    done_chunk = {
                        "id": completion_id,
                        "object": "chat.completion.chunk",
                        "created": created,
                        "model": model_label,
                        "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                    }
                    sse_body = (
                        f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"
                        f"data: {json.dumps(done_chunk, ensure_ascii=False)}\n\n"
                        "data: [DONE]\n\n"
                    ).encode("utf-8")
                    writer.write(sse_body)
                    await writer.drain()
                    return

                result = await bridge.gateway.chat_completion(
                    messages=messages,
                    provider=req_json.get("provider"),
                    model=req_json.get("model"),
                    temperature=req_json.get("temperature"),
                    max_tokens=req_json.get("max_tokens"),
                    tools=req_json.get("tools"),
                    fallback=req_json.get("fallback", True),
                    force_browser=force_browser,
                )
                if not result.get("ok"):
                    err_payload = {
                        "error": {
                            "message": result.get("error") or "Gateway error",
                            "type": "gateway_error",
                            "attempts": result.get("attempts", []),
                        }
                    }
                    writer.write(_http_response(502, "Bad Gateway", json.dumps(err_payload).encode("utf-8"), cors_origin=cors_origin))
                    await writer.drain()
                    return

                completion_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
                created = int(time.time())
                model_label = f"{result['provider']}/{result['model']}"
                msg_obj = result.get("message") if isinstance(result.get("message"), dict) else {"role": "assistant", "content": result.get("content", "")}
                finish_reason = "tool_calls" if isinstance(msg_obj.get("tool_calls"), list) and msg_obj.get("tool_calls") else "stop"

                resp_payload = {
                    "id": completion_id,
                    "object": "chat.completion",
                    "created": created,
                    "model": model_label,
                    "choices": [
                        {"index": 0, "message": msg_obj, "finish_reason": finish_reason}
                    ],
                    "usage": result.get("usage") or {},
                    "snapgent_meta": {
                        "provider": result["provider"],
                        "model": result["model"],
                        "attempts": result.get("attempts", []),
                    },
                }
                writer.write(_http_response(200, "OK", json.dumps(resp_payload, ensure_ascii=False).encode("utf-8"), cors_origin=cors_origin))
                await writer.drain()
                return

            writer.write(_http_response(404, "Not Found", b'{"error":{"message":"Not found"}}', cors_origin=cors_origin))
            await writer.drain()
        except Exception as err:
            err_body = json.dumps({"error": {"message": str(err)}}).encode("utf-8")
            try:
                writer.write(_http_response(500, "Internal Server Error", err_body, cors_origin=cors_origin))
                await writer.drain()
            except OSError:
                pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except OSError:
                pass

    return await asyncio.start_server(_handle_http, host, port, reuse_address=True)
