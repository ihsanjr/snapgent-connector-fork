#!/usr/bin/env python3
"""Local OpenAI-compatible AI Gateway for Snapgent Bridge.

Provides:
- Unified provider registry (Ollama, LM Studio, OpenRouter, OpenAI, custom endpoints)
- Model resolution and automatic fallback chains (API -> API -> browser:<provider>)
- Headless subagent execution with MCP tool-calling loop
- Lightweight stdlib HTTP server exposing /v1/models, /v1/providers, /v1/chat/completions
"""

import asyncio
import inspect
import json
import math
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import quote_plus, urlparse

from snapgent_security import (
    FILES_SERVER,
    call_meta,
    gate_tool_call,
    ensure_auth_token,
    extract_token_with_source,
    is_allowed_host,
    is_allowed_origin,
    load_security_config,
    mode_auto_approves,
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
    "aimode",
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
BROWSER_PROVIDER_ALIASES = {
    "gpt": "chatgpt",
    "openai": "chatgpt",
    "chatgpt-cm": "chatgpt",
    "anthropic": "claude",
    "google": "gemini",
    "ai-mode": "aimode",
    "aimode": "aimode",
    "google-ai-mode": "aimode",
    "google-ai": "aimode",
    "google_ai_mode": "aimode",
    "aim": "aimode",
    "carbon": "aimode",
    "zai": "glm",
    "z.ai": "glm",
    "chatglm": "glm",
    "qwen-net": "qwen",
    "meta-ai": "meta",
    "lechat": "mistral",
}
BROWSER_MODEL_ALIASES = {
    "4-carbon": "4 Carbon",
    "carbon": "4 Carbon",
    "4-argon": "4 Argon",
    "argon": "4 Argon",
    "4-neon": "4 Neon",
    "neon": "4 Neon",
    "4-hydrogen": "4 Hydrogen",
    "hydrogen": "4 Hydrogen",
    "3.1-pro": "3.1 Pro",
    "pro": "3.1 Pro",
    "auto": "auto",
}
BROWSER_PROVIDER_CAPABILITIES: Dict[str, Dict[str, Any]] = {
    "aimode": {
        "transport": "get_folif",
        "max_url_bytes": 56000,
        "max_encoded_query_bytes": 53000,
        "max_prompt_chars": 36000,
        "overflow_reroute": "gemini:4-argon:high",
    },
}
BROWSER_FAST_FAIL_CODES = frozenset({
    "capability_exceeded",
    "http_413_too_long",
    "http_429_rate_limit",
    "captcha_sorry",
    "google_refusal",
    "empty_reply",
    "mtid_expired",
    "tab_discarded",
})
BROWSER_ERROR_COOLDOWNS_S: Dict[str, float] = {
    "http_429_rate_limit": 120.0,
    "captcha_sorry": 180.0,
    "empty_reply": 60.0,
}
# A streamed chat holds its status line back this long. A web AI that fails in that time (usage
# limit, captcha, no extension) then gets a real HTTP status: many clients do not show an error
# that arrives inside a stream that began with 200. Keep it below 60 s, the time that clients
# and proxies commonly wait for the status line.
STREAM_STATUS_HOLD_S = 50.0
_BROWSER_ROLE_TAG_RE = re.compile(r"\[(SYSTEM|USER|ASSISTANT|TOOL_RESULT)\b", re.IGNORECASE)


def _parse_browser_target(raw: str) -> Tuple[str, str, str]:
    """Parse 'browser/<provider>[:<model_preset>[:<thinking>]]' into (provider, preset, thinking)."""
    token = str(raw or "").strip()
    if token.startswith("browser:") or token.startswith("browser/"):
        token = token.split(":", 1)[1] if token.startswith("browser:") else token.split("/", 1)[1]
    token = token.strip()
    if not token:
        return "", "", ""
    parts = [p.strip() for p in re.split(r"[:/]", token) if p.strip()]
    raw_prov = parts[0].lower() if parts else ""
    provider = BROWSER_PROVIDER_ALIASES.get(raw_prov, raw_prov)
    preset_raw = parts[1] if len(parts) > 1 else ""
    preset = BROWSER_MODEL_ALIASES.get(preset_raw.lower(), preset_raw.replace("-", " ").strip()) if preset_raw else ""
    thinking = parts[2].lower() if len(parts) > 2 else ""
    if thinking not in ("", "high", "medium", "low"):
        thinking = ""
    return provider, preset, thinking


def get_browser_provider_capabilities(provider: Optional[str]) -> Optional[Dict[str, Any]]:
    """Return capability limits for a canonical browser provider or alias, if registered."""
    canon_prov, _, _ = _parse_browser_target(provider or "")
    caps = BROWSER_PROVIDER_CAPABILITIES.get(canon_prov)
    return dict(caps) if isinstance(caps, dict) else None


def _sanitize_browser_role_tags(value: str) -> str:
    return _BROWSER_ROLE_TAG_RE.sub("[\u200b\\1", value)


def _message_text(content: Any) -> str:
    """The text of an OpenAI message, whose content is a string or a list of parts."""
    if isinstance(content, list):
        return "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("text"))
    return str(content or "")


def _earlier_call_json(tc: Dict[str, Any]) -> str:
    """One entry of an assistant message's `tool_calls` as the JSON of a `<tool_call>`."""
    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
    args = fn.get("arguments")
    if isinstance(args, str):
        try:
            args = json.loads(args) if args.strip() else {}
        except json.JSONDecodeError:
            args = {"_raw": args}
    elif not isinstance(args, dict):
        args = {}
    payload = {"id": str(tc.get("id") or ""), "name": str(fn.get("name") or tc.get("name") or ""), "arguments": args}
    return json.dumps(payload, ensure_ascii=False)


def _flatten_browser_messages(
    messages: List[Dict[str, Any]],
    redact_outbound_secrets: bool = True,
) -> str:
    """Flatten OpenAI messages into the exact prompt string sent by bridge.execute_browser_chat."""
    if not isinstance(messages, list):
        return ""
    parts: List[str] = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "user").strip().lower()
        text = _sanitize_browser_role_tags(_message_text(m.get("content")).strip())
        tool_calls = m.get("tool_calls")
        if role == "assistant" and isinstance(tool_calls, list) and tool_calls:
            tc_lines: List[str] = []
            for tc in tool_calls:
                if not isinstance(tc, dict):
                    continue
                tc_lines.append(f"<tool_call>{_earlier_call_json(tc)}</tool_call>")
            tc_block = "\n".join(tc_lines)
            text = f"{text}\n{tc_block}".strip() if text else tc_block
        elif role == "tool":
            tc_id = str(m.get("tool_call_id") or "").strip()
            t_name = str(m.get("name") or "").strip()
            header_bits = ["TOOL_RESULT"]
            if t_name:
                header_bits.append(f"name={t_name}")
            if tc_id:
                header_bits.append(f"tool_call_id={tc_id}")
            parts.append(f"[{' '.join(header_bits)}]\n{text or '(empty tool output)'}")
            continue
        if not text:
            continue
        if len(messages) == 1 and role == "user":
            parts.append(text)
        else:
            parts.append(f"[{role.upper()}]\n{text}")
    prompt = "\n\n".join(parts).strip()
    if not prompt:
        return ""
    if redact_outbound_secrets:
        prompt = redact_secrets(prompt)
    return prompt


def _measure_browser_prompt(
    messages: List[Dict[str, Any]],
    redact_outbound_secrets: bool = True,
) -> Dict[str, int]:
    """Measure raw char length and URL-encoded query byte length for a browser prompt."""
    prompt = _flatten_browser_messages(messages, redact_outbound_secrets=redact_outbound_secrets)
    raw_chars = len(prompt)
    encoded_query_bytes = len(quote_plus(prompt).encode("utf-8")) if prompt else 0
    return {
        "raw_chars": raw_chars,
        "encoded_query_bytes": encoded_query_bytes,
    }


def _browser_provider_attempted(attempts_list: List[Dict[str, Any]], prov: str) -> bool:
    target = str(prov or "").strip().lower()
    if not target:
        return False
    for att in attempts_list:
        if not isinstance(att, dict):
            continue
        p = str(att.get("provider") or "").strip().lower()
        m = str(att.get("model") or "").strip().lower()
        if p == f"browser/{target}" or p.startswith(f"browser/{target}:"):
            return True
        if p == "browser" and (m == target or m.startswith(f"{target}:")):
            return True
    return False


def _classify_browser_error(bres: Any) -> Tuple[str, bool, str]:
    """Normalize explicit worker error codes or infer them from error text."""
    if not isinstance(bres, dict):
        return "", False, "Browser extension execution failed."
    err_msg = str(bres.get("error") or "").strip() or "Browser extension execution failed."
    raw_code = str(
        bres.get("error_code") or bres.get("errorCode") or bres.get("code") or bres.get("reason") or ""
    ).strip().lower()
    code = ""
    if raw_code:
        if raw_code in BROWSER_FAST_FAIL_CODES:
            code = raw_code
        elif raw_code in ("413", "http_413", "too_long", "payload_too_large"):
            code = "http_413_too_long"
        elif raw_code in ("429", "http_429", "rate_limit", "rate_limited"):
            code = "http_429_rate_limit"
        elif raw_code in ("sorry", "captcha", "recaptcha"):
            code = "captcha_sorry"
        elif raw_code in ("refusal", "no_response_available"):
            code = "google_refusal"
        elif raw_code in ("empty", "empty_response"):
            code = "empty_reply"
        elif raw_code in ("mtid_missing", "mtid_lost"):
            code = "mtid_expired"
        elif raw_code in ("discarded", "tab_discard"):
            code = "tab_discarded"
    if not code and bres.get("discarded") is True:
        code = "tab_discarded"
    if not code and err_msg:
        if re.search(
            r"http_413_too_long|\b413\b|too long|request entity too large|try shortening|shorten|character limit|context limit",
            err_msg,
            re.IGNORECASE,
        ):
            code = "http_413_too_long"
        elif re.search(
            r"http_429_rate_limit|\b429\b|rate[\s_-]?limit|too many requests|temporarily unavailable|try again later",
            err_msg,
            re.IGNORECASE,
        ):
            code = "http_429_rate_limit"
        elif re.search(r"captcha_sorry|/sorry\b|sorry\.google\.com|captcha", err_msg, re.IGNORECASE):
            code = "captcha_sorry"
        elif re.search(r"no response available|google_refusal|refused the prompt", err_msg, re.IGNORECASE):
            code = "google_refusal"
        elif re.search(
            r"mtid_expired|"
            r"\bmtid\b.*(?:expired|reverted|lost|missing|disappeared|not present|did not materialize|was not created)|"
            r"(?:expired|reverted|lost|missing|did not mint(?:\s+an)?|not mint)\b.*\bmtid\b|"
            r"before\s+mtid\s+settled|"
            r"google ai mode backoff active",
            err_msg,
            re.IGNORECASE,
        ):
            code = "mtid_expired"
        elif re.search(r"discarded|tab_discarded", err_msg, re.IGNORECASE):
            code = "tab_discarded"
        elif re.search(
            r"empty[\s_-]?reply|empty[\s_-]?response|without producing a final text|"
            r"without rendering a reply|empty dom content|\bno reply\b(?!.*within the timeout)",
            err_msg,
            re.IGNORECASE,
        ):
            code = "empty_reply"
        elif re.search(r"capability_exceeded", err_msg, re.IGNORECASE):
            code = "capability_exceeded"
    fast_failed = bool(
        bres.get("fast_failed") or bres.get("fastFailed") or (code in BROWSER_FAST_FAIL_CODES)
    )
    return code, fast_failed, err_msg


def _estimate_usage(
    messages: List[Dict[str, Any]],
    content: str = "",
    tool_calls: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, int]:
    """Estimate non-zero OpenAI token usage using 4 chars/token when upstream omits usage."""
    prompt_chars = 0
    for m in messages or []:
        if not isinstance(m, dict):
            continue
        prompt_chars += 16
        c = m.get("content")
        if isinstance(c, str):
            prompt_chars += len(c)
        elif isinstance(c, list):
            for p in c:
                if isinstance(p, dict):
                    prompt_chars += len(str(p.get("text") or ""))
        if isinstance(m.get("tool_calls"), list):
            prompt_chars += len(json.dumps(m["tool_calls"], ensure_ascii=False))
    comp_chars = len(str(content or ""))
    if isinstance(tool_calls, list) and tool_calls:
        comp_chars += len(json.dumps(tool_calls, ensure_ascii=False))
    prompt_tokens = max(1, math.ceil(prompt_chars / 4))
    completion_tokens = max(1, math.ceil(comp_chars / 4)) if comp_chars > 0 else 1
    return {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": prompt_tokens + completion_tokens,
    }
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


def _escape_json_ctrl_in_strings(raw: str) -> str:
    """Escape raw newlines/tabs inside JSON string literals when upstream model output omits escaping."""
    out: List[str] = []
    in_str = False
    esc = False
    for ch in raw:
        if in_str:
            if esc:
                esc = False
                out.append(ch)
            elif ch == "\\":
                esc = True
                out.append(ch)
            elif ch == '"':
                in_str = False
                out.append(ch)
            elif ch == "\n":
                out.append("\\n")
            elif ch == "\r":
                out.append("\\r")
            elif ch == "\t":
                out.append("\\t")
            else:
                out.append(ch)
        else:
            if ch == '"':
                in_str = True
            out.append(ch)
    return "".join(out)


def _load_tolerant_json_items(raw_text: str) -> List[Any]:
    """Parse JSON tolerating optional fences, code-header chrome, trailing commas, raw control chars, and curly quotes."""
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
            ctrl_escaped = _escape_json_ctrl_in_strings(no_trailing)
            if ctrl_escaped not in candidates:
                candidates.append(ctrl_escaped)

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
        lines.append(f"{sig} - {desc}" if desc else sig)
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


ATTR_TOOL_CALL_TAG_RE = re.compile(
    r"<tool_call\s+([^>]*?)>([\s\S]*?)</tool_call>",
    re.IGNORECASE,
)
TOOL_NAME_ATTR_RE = re.compile(r"""\bname\s*=\s*["']([^"']+)["']""", re.IGNORECASE)
ARG_TAG_RE = re.compile(
    r"""<arg\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)</arg>""",
    re.IGNORECASE,
)


def _coerce_arg_value(raw_val: str, schema: Any) -> Any:
    """Coerce an unescaped <arg> string payload according to its OpenAI JSON Schema property type."""
    cleaned = re.sub(r"\r?\n$", "", re.sub(r"^\r?\n", "", raw_val))
    if not isinstance(schema, dict):
        return cleaned
    ptype = schema.get("type")
    if isinstance(ptype, list):
        ptype = next((t for t in ptype if t and t != "null"), "string")
    s_stripped = cleaned.strip()
    if ptype == "integer":
        try:
            return int(s_stripped)
        except ValueError:
            return cleaned
    if ptype == "number":
        try:
            return float(s_stripped)
        except ValueError:
            return cleaned
    if ptype == "boolean":
        if s_stripped.lower() in ("true", "1", "yes"):
            return True
        if s_stripped.lower() in ("false", "0", "no"):
            return False
        return cleaned
    if ptype in ("array", "object"):
        parsed_list = _load_tolerant_json_items(s_stripped)
        if parsed_list:
            return parsed_list[0] if ptype == "object" and isinstance(parsed_list[0], dict) else (
                parsed_list if ptype == "array" and len(parsed_list) > 1 else parsed_list[0]
            )
    return cleaned


# How a web AI writes a tool call: the form, and what to watch for in it. The call is read from the
# page, which shows the answer as Markdown, so the form has to come through that. `<tool_call>` does
# (the underscore keeps it from being an HTML tag) and so does JSON in a code block. `<arg>` is a
# valid tag: outside of a code block Gemini's page takes it out and only the bare values are left.
JSON_CALL_FORM = (
    "<tool_call>\n"
    "```json\n"
    "{\"name\":\"tool_name_here\",\"arguments\":{\"param\":\"value\"}}\n"
    "```\n"
    "</tool_call>\n",
    "Keep the ```json code block inside the tags. It holds one valid JSON object with straight double quotes; "
    "in a value write a line break as \\n, a backslash as \\\\ and a double quote as \\\".",
)
# Needs no JSON escaping, which long files are better off with. Four backticks, because the text in
# it can hold a block with three.
ARG_CALL_FORM = (
    "````xml\n"
    "<tool_call name=\"tool_name_here\">\n"
    "<arg name=\"param\">raw text or code here</arg>\n"
    "</tool_call>\n"
    "````\n",
    "The code block around the call is required: the page changes whatever stands outside of one. "
    "Write text and code in <arg> as it is, without JSON escaping.",
)
# The web AIs seen to keep to that code block.
ARG_CALL_PROVIDERS = frozenset({"chatgpt"})

# Comes last in every prompt with tools. The protocol itself stands in the system message, which can
# be far above the question: a web AI then looks for the file in its own sandbox and asks for an
# upload.
BROWSER_TOOLS_REMINDER = (
    "Reminder from the host application: it runs the host tools listed above on the user's own computer. "
    "Your built-in tools and your sandbox cannot reach that computer, so never ask the user to upload or paste "
    "what a host tool can read. If the next step needs a file, a command or a change, write the call now, "
    "as plain text in exactly this form, then stop:\n"
    "{form}"
    "If no tool is needed any more, give the final answer."
)
# What is left of such a code block when its calls are taken out: the empty block, or in text read
# from the page the block's label on a line of its own.
EMPTY_CODE_BLOCK_RE = re.compile(r"^(`{3,})\w+[ \t]*\n\s*\1[ \t]*$", re.MULTILINE)
CODE_BLOCK_LABEL_RE = re.compile(r"(?:^|\n)[ \t]*xml\s*$", re.IGNORECASE)


def _browser_call_form(provider: str) -> Tuple[str, str]:
    """The form in which the web AI `provider` writes a tool call, and the rules for it."""
    return ARG_CALL_FORM if provider in ARG_CALL_PROVIDERS else JSON_CALL_FORM


def _inject_browser_tools_prompt(
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
    provider: str = "",
) -> List[Dict[str, Any]]:
    """Augment messages with deterministic OpenAI function-calling instructions for browser providers.

    `provider` is the web AI that gets the prompt. A model repeats the form it sees, so the protocol,
    the earlier calls and the reminder all show the same one.
    """
    specs = _normalize_openai_tool_specs(tools)
    if not specs:
        return messages

    call_form, call_rules = _browser_call_form(provider)
    tools_block = _format_tools_for_browser(specs)
    protocol_instruction = (
        "[OPENAI FUNCTION-CALLING BRIDGE - HOST TOOLS AVAILABLE]\n"
        "You are serving an OpenAI-compatible `/v1/chat/completions` API request from an external host application "
        "(such as Craft Anything or an MCP/OpenAI client). The host application has provided the following callable tools "
        "and will execute them directly when you emit a `<tool_call>` block.\n"
        "IMPORTANT:\n"
        "1. These tools ARE available right now through the calling host application (independent of any VS Code or IDE MCP target).\n"
        "2. Write each call in exactly this form:\n"
        f"{call_form}"
        f"{call_rules}\n"
        "3. Do NOT claim the tools are unavailable or blocked by a target server. After emitting `<tool_call>` blocks, stop your turn and wait for the `[TOOL_RESULT]` message.\n"
        "4. When no further tool calls are needed, reply normally with your final answer.\n\n"
        f"Available Host Tools:\n{tools_block}"
    )
    out = [dict(m) for m in messages if isinstance(m, dict)]
    if call_form is JSON_CALL_FORM[0]:
        for m in out:
            if m.get("role") == "assistant" and isinstance(m.get("tool_calls"), list):
                earlier = [_earlier_call_json(tc) for tc in m.pop("tool_calls") if isinstance(tc, dict)]
                shown = [f"<tool_call>\n```json\n{call}\n```\n</tool_call>" for call in earlier]
                m["content"] = "\n".join([_message_text(m.get("content")).strip(), *shown]).strip()
    if out and str(out[0].get("role") or "").lower() == "system":
        existing = _message_text(out[0].get("content")).strip()
        out[0]["content"] = f"{existing}\n\n{protocol_instruction}".strip()
    else:
        out.insert(0, {"role": "system", "content": protocol_instruction})
    out.append({"role": "system", "content": BROWSER_TOOLS_REMINDER.replace("{form}", call_form)})
    return out


def _parse_browser_tool_calls(
    content: str,
    tools: Optional[List[Dict[str, Any]]],
) -> Tuple[str, List[Dict[str, Any]]]:
    """Parse `<tool_call>` blocks (both raw `<arg>` delimited and JSON blocks) into OpenAI `tool_calls`."""
    specs = _normalize_openai_tool_specs(tools)
    if not specs or not isinstance(content, str) or not content.strip():
        return content, []

    spec_map = {s["name"]: s for s in specs}
    allowed_names = set(spec_map.keys())
    found_blocks: List[Tuple[int, int, List[Dict[str, Any]]]] = []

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

    for match in ATTR_TOOL_CALL_TAG_RE.finditer(content):
        attrs_raw, body = match.group(1), match.group(2)
        name_m = TOOL_NAME_ATTR_RE.search(attrs_raw)
        if not name_m:
            continue
        tname = name_m.group(1).strip()
        if tname not in allowed_names:
            continue
        props = (spec_map[tname].get("parameters") or {}).get("properties") or {}
        arg_matches = list(ARG_TAG_RE.finditer(body))
        if arg_matches:
            args_dict: Dict[str, Any] = {}
            for am in arg_matches:
                aname = am.group(1).strip()
                if aname:
                    args_dict[aname] = _coerce_arg_value(am.group(2), props.get(aname))
            call_id = f"call_{uuid.uuid4().hex[:12]}"
            found_blocks.append((
                match.start(),
                match.end(),
                [{
                    "id": call_id,
                    "type": "function",
                    "function": {
                        "name": tname,
                        "arguments": json.dumps(args_dict, ensure_ascii=False),
                    },
                }],
            ))
        else:
            parsed_raw = _load_tolerant_json_items(body)
            if parsed_raw and isinstance(parsed_raw[0], dict):
                entry = parsed_raw[0]
                if "name" not in entry and "tool" not in entry:
                    args_obj = entry.get("arguments") if isinstance(entry.get("arguments"), dict) else entry
                    call_id = f"call_{uuid.uuid4().hex[:12]}"
                    found_blocks.append((
                        match.start(),
                        match.end(),
                        [{
                            "id": call_id,
                            "type": "function",
                            "function": {
                                "name": tname,
                                "arguments": json.dumps(args_obj, ensure_ascii=False),
                            },
                        }],
                    ))

    for match in TOOL_CALL_TAG_RE.finditer(content):
        if any(match.start() >= s and match.end() <= e for s, e, _ in found_blocks):
            continue
        calls = _try_extract_call(match.group(1))
        if calls:
            found_blocks.append((match.start(), match.end(), calls))

    if not found_blocks:
        return content, []

    found_blocks.sort(key=lambda b: (b[0], b[1]))
    parsed_calls: List[Dict[str, Any]] = []
    spans_to_strip: List[Tuple[int, int]] = []
    for start, end, calls in found_blocks:
        parsed_calls.extend(calls)
        spans_to_strip.append((start, end))

    cleaned_parts: List[str] = []
    last_idx = 0
    for start, end in spans_to_strip:
        if start > last_idx:
            cleaned_parts.append(CODE_BLOCK_LABEL_RE.sub("", content[last_idx:start]))
        last_idx = max(last_idx, end)
    if last_idx < len(content):
        cleaned_parts.append(content[last_idx:])
    cleaned_text = "\n".join(part.strip() for part in cleaned_parts if part.strip())
    return EMPTY_CODE_BLOCK_RE.sub("", cleaned_text).strip(), parsed_calls


class AIGateway:
    """Manages OpenAI-compatible AI providers, model routing, and fallback chains."""

    def __init__(
        self,
        config_path: Path,
        logger: Optional[Callable[[str], None]] = None,
        browser_executor: Optional[Callable[..., Any]] = None,
        approval_requester: Optional[Callable[..., Any]] = None,
        approval_mode_getter: Optional[Callable[[], str]] = None,
    ) -> None:
        self.config_path = config_path
        self._log = logger or (lambda _msg: None)
        self.browser_executor = browser_executor
        self.approval_requester = approval_requester
        self.approval_mode_getter = approval_mode_getter
        self.providers: Dict[str, Dict[str, Any]] = {}
        self.routing: Dict[str, Any] = {
            "defaultProvider": "",
            "fallbackChain": [],
            "subagentRouting": {},
            "browserModels": {},
            "temporaryBrowserChat": True,
        }
        self._started_at: float = time.monotonic()
        self._cooldowns: Dict[str, float] = {}
        self._tool_cache: Dict[str, Tuple[float, str]] = {}
        self._external_tool_outputs: Dict[str, Dict[str, Any]] = {}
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
            "browserModels": {},
            "temporaryBrowserChat": True,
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
            browser_models_raw = raw_routing.get("browserModels")
            browser_models: Dict[str, str] = {}
            if isinstance(browser_models_raw, dict):
                for bk, bv in browser_models_raw.items():
                    if isinstance(bk, str) and isinstance(bv, str) and bk.strip() and bv.strip():
                        browser_models[bk.strip().lower()] = bv.strip()
            temporary_browser_chat = bool(raw_routing.get("temporaryBrowserChat", True))
            default_browser_provider = str(raw_routing.get("defaultBrowserProvider") or "gemini").strip().lower()
            self.force_browser = bool(raw_routing.get("forceBrowser", False))
            self.routing = {
                "defaultProvider": default_provider,
                "defaultBrowserProvider": default_browser_provider,
                "forceBrowser": self.force_browser,
                "fallbackChain": fallback_chain,
                "subagentRouting": subagent_routing,
                "browserModels": browser_models,
                "temporaryBrowserChat": temporary_browser_chat,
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

    def get_external_tool_output(self, handle_id: str) -> Optional[Dict[str, Any]]:
        """Retrieve a bounded externalized tool output record by handle id."""
        rec = self._external_tool_outputs.get(str(handle_id or "").strip())
        return dict(rec) if isinstance(rec, dict) else None

    def list_models(self, browser_providers: Optional[List[str]] = None) -> List[Dict[str, Any]]:
        """Return OpenAI-compatible /v1/models entries for API + browser providers."""
        now = int(time.time())
        models: List[Dict[str, Any]] = []
        seen_ids = set()
        for pid, cfg in self.providers.items():
            if not cfg.get("enabled"):
                continue
            for model_name in cfg.get("models") or ([cfg["defaultModel"]] if cfg.get("defaultModel") else []):
                mid = f"{pid}/{model_name}"
                seen_ids.add(mid)
                models.append(
                    {
                        "id": mid,
                        "object": "model",
                        "created": now,
                        "owned_by": pid,
                    }
                )
        for bprov in browser_providers or list(DEFAULT_BROWSER_PROVIDERS):
            mid = f"browser/{bprov}"
            if mid not in seen_ids:
                seen_ids.add(mid)
                entry: Dict[str, Any] = {
                    "id": mid,
                    "object": "model",
                    "created": now,
                    "owned_by": "snapgent-browser",
                }
                caps = get_browser_provider_capabilities(mid)
                if caps is not None:
                    entry["capabilities"] = caps
                models.append(entry)
        for preset_id in (
            "browser/aimode:4-carbon",
            "browser/gemini:argon:high",
            "browser/gemini:pro:high",
        ):
            if preset_id not in seen_ids:
                seen_ids.add(preset_id)
                preset_entry: Dict[str, Any] = {
                    "id": preset_id,
                    "object": "model",
                    "created": now,
                    "owned_by": "snapgent-browser",
                }
                caps = get_browser_provider_capabilities(preset_id)
                if caps is not None:
                    preset_entry["capabilities"] = caps
                models.append(preset_entry)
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
        browser_models = self.routing.get("browserModels") if isinstance(self.routing.get("browserModels"), dict) else {}

        def _normalize_browser_token(raw_tok: str) -> str:
            tok = raw_tok.strip()
            if tok.startswith("browser:") or tok.startswith("browser/"):
                tok = tok.split(":", 1)[1] if tok.startswith("browser:") else tok.split("/", 1)[1]
            tok = tok.strip()
            if not tok:
                return ""
            parts = [p.strip() for p in re.split(r"[:/]", tok) if p.strip()]
            if not parts:
                return ""
            canon_prov = BROWSER_PROVIDER_ALIASES.get(parts[0].lower(), parts[0].lower())
            if len(parts) == 1:
                return canon_prov
            return ":".join([canon_prov] + [p.lower() for p in parts[1:]])

        def _is_bare_browser_target(tok: str) -> bool:
            if not tok or "/" in tok and tok.split("/", 1)[0] in self.providers:
                return False
            head = re.split(r"[:/]", tok.strip(), maxsplit=1)[0].lower()
            if head in self.providers:
                return False
            return head in DEFAULT_BROWSER_PROVIDERS or head in BROWSER_PROVIDER_ALIASES

        def _add_target(target: str, explicit_model: Optional[str] = None) -> None:
            nonlocal browser_fallback
            token = target.strip()
            if not token:
                return
            mapped = browser_models.get(token.lower())
            if isinstance(mapped, str) and (mapped.lower().startswith("browser/") or mapped.lower().startswith("browser:")):
                token = mapped.strip()
            if token.startswith("browser:") or token.startswith("browser/") or _is_bare_browser_target(token):
                bname = _normalize_browser_token(token)
                if bname and browser_fallback is None:
                    browser_fallback = bname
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

        if not raw_provider and raw_model:
            mapped_model = browser_models.get(raw_model.lower())
            if isinstance(mapped_model, str) and (mapped_model.lower().startswith("browser/") or mapped_model.lower().startswith("browser:")):
                raw_model = mapped_model.strip()

        # Support OpenAI-style model="browser/gemini" or "browser:gemini" or bare browser target when provider is omitted.
        if not raw_provider and (
            raw_model.startswith("browser/")
            or raw_model.startswith("browser:")
            or _is_bare_browser_target(raw_model)
        ):
            raw_provider, raw_model = raw_model, ""

        # Support OpenAI-style model="ollama/qwen2.5-coder:7b" when provider is omitted.
        if not raw_provider and "/" in raw_model:
            maybe_pid, maybe_model = raw_model.split("/", 1)
            if maybe_pid in self.providers:
                raw_provider, raw_model = maybe_pid, maybe_model

        explicit_browser = (
            raw_provider.startswith("browser/")
            or raw_provider.startswith("browser:")
            or _is_bare_browser_target(raw_provider)
        )

        if force_browser or self.force_browser:
            if explicit_browser:
                _add_target(raw_provider, None)
            if browser_fallback is None:
                default_browser = _normalize_browser_token(str(self.routing.get("defaultBrowserProvider") or "gemini"))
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
                default_browser = _normalize_browser_token(str(self.routing.get("defaultBrowserProvider") or "gemini"))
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
        timeout: float = 300.0,
        profile: Optional[str] = None,
        force_browser: bool = False,
        reasoning_effort: Optional[str] = None,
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

        async def _invoke_browser_executor(
            exec_provider: str,
            exec_messages: List[Dict[str, Any]],
            preset: str,
            thinking: str,
            temporary_flag: bool,
        ) -> Any:
            exec_kwargs: Dict[str, Any] = {
                "provider": exec_provider,
                "messages": exec_messages,
                "timeout": timeout,
            }
            try:
                sig = inspect.signature(self.browser_executor)
                accepts_var_kw = any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                )
                if accepts_var_kw or "temporary" in sig.parameters:
                    exec_kwargs["temporary"] = temporary_flag
                if accepts_var_kw or "model_preset" in sig.parameters:
                    exec_kwargs["model_preset"] = preset
                if accepts_var_kw or "thinking_level" in sig.parameters:
                    exec_kwargs["thinking_level"] = thinking
                if accepts_var_kw or "reuse_worker" in sig.parameters:
                    exec_kwargs["reuse_worker"] = True
            except (ValueError, TypeError):
                pass
            async with self._browser_semaphore:
                return await self.browser_executor(**exec_kwargs)

        async def _try_browser() -> Optional[Dict[str, Any]]:
            nonlocal browser_fallback
            if not browser_fallback or not self.browser_executor:
                return None
            if self._browser_semaphore is None:
                self._browser_semaphore = asyncio.Semaphore(max(1, self.max_browser_concurrency))
            target_prov, target_preset, target_thinking = _parse_browser_target(browser_fallback)
            exec_prov = target_prov or browser_fallback
            browser_models = self.routing.get("browserModels") if isinstance(self.routing.get("browserModels"), dict) else {}
            if not target_preset and isinstance(browser_models.get(exec_prov), str):
                mapped_p = browser_models[exec_prov].strip()
                if mapped_p and not mapped_p.lower().startswith(("browser/", "browser:")):
                    target_preset = BROWSER_MODEL_ALIASES.get(mapped_p.lower(), mapped_p)
            if not target_thinking and isinstance(reasoning_effort, str):
                re_norm = reasoning_effort.strip().lower()
                if re_norm in ("high", "medium", "low"):
                    target_thinking = re_norm
            temporary_flag = bool(self.routing.get("temporaryBrowserChat", True))
            redact_outbound = bool(self.security.get("redactOutboundSecrets", True))

            rerouted_from = ""
            reroute_reason = ""
            caps = get_browser_provider_capabilities(exec_prov)
            if caps:
                measured = _measure_browser_prompt(
                    _inject_browser_tools_prompt(messages, tools, exec_prov) if tools else messages,
                    redact_outbound_secrets=redact_outbound,
                )
                raw_chars = measured["raw_chars"]
                encoded_bytes = measured["encoded_query_bytes"]
                max_chars = int(caps.get("max_prompt_chars") or 0)
                max_encoded = int(caps.get("max_encoded_query_bytes") or 0)
                exceeds_chars = max_chars > 0 and raw_chars > max_chars
                exceeds_bytes = max_encoded > 0 and encoded_bytes > max_encoded
                if exceeds_chars or exceeds_bytes:
                    reasons = []
                    if exceeds_chars:
                        reasons.append(f"raw_chars={raw_chars}>{max_chars}")
                    if exceeds_bytes:
                        reasons.append(f"encoded_query_bytes={encoded_bytes}>{max_encoded}")
                    detail = ", ".join(reasons)
                    transport = str(caps.get("transport") or "get_folif")
                    ceiling_msg = (
                        f"Browser provider '{exec_prov}' capability exceeded for {transport} "
                        f"({detail}; limits: {max_chars} chars / {max_encoded} URL-encoded bytes)."
                    )
                    reroute_spec = str(caps.get("overflow_reroute") or "").strip()
                    reroute_prov, reroute_preset, reroute_thinking = _parse_browser_target(reroute_spec)
                    can_reroute = (
                        bool(fallback)
                        and bool(reroute_prov)
                        and not _browser_provider_attempted(attempts, reroute_prov)
                    )
                    if not can_reroute:
                        attempts.append(
                            {
                                "provider": f"browser/{browser_fallback}",
                                "model": browser_fallback,
                                "ok": False,
                                "error": ceiling_msg,
                                "error_code": "capability_exceeded",
                                "fast_failed": True,
                                "raw_chars": raw_chars,
                                "encoded_query_bytes": encoded_bytes,
                                "duration_ms": 0,
                            }
                        )
                        return None
                    attempts.append(
                        {
                            "provider": f"browser/{browser_fallback}",
                            "model": browser_fallback,
                            "ok": False,
                            "skipped": True,
                            "error": ceiling_msg,
                            "error_code": "capability_exceeded",
                            "fast_failed": True,
                            "rerouted_to": f"browser/{reroute_spec}",
                            "raw_chars": raw_chars,
                            "encoded_query_bytes": encoded_bytes,
                            "duration_ms": 0,
                        }
                    )
                    self._log(
                        f"[gateway] pre-flight overflow on browser/{exec_prov} ({detail}); "
                        f"rerouting to browser/{reroute_spec}"
                    )
                    rerouted_from = exec_prov
                    reroute_reason = f"capability_exceeded ({detail})"
                    browser_fallback = reroute_spec
                    exec_prov = reroute_prov
                    target_preset = reroute_preset
                    target_thinking = reroute_thinking

            async def _run_single_browser_attempt() -> Optional[Dict[str, Any]]:
                nonlocal browser_fallback, exec_prov, target_preset, target_thinking, rerouted_from, reroute_reason
                # Made here, because a reroute changes the web AI and with it the form of a call.
                browser_messages = _inject_browser_tools_prompt(messages, tools, exec_prov) if tools else messages
                started_b = time.monotonic()
                try:
                    bres = await _invoke_browser_executor(
                        exec_prov, browser_messages, target_preset, target_thinking, temporary_flag
                    )
                except Exception as berr:
                    err_text_ex = str(berr) or type(berr).__name__
                    err_code_ex, fast_failed_ex, _ = _classify_browser_error({"error": err_text_ex})
                    ex_entry: Dict[str, Any] = {
                        "provider": f"browser/{browser_fallback}",
                        "model": browser_fallback,
                        "ok": False,
                        "error": err_text_ex,
                        "duration_ms": int((time.monotonic() - started_b) * 1000),
                    }
                    if err_code_ex:
                        ex_entry["error_code"] = err_code_ex
                    if fast_failed_ex:
                        ex_entry["fast_failed"] = True
                    if rerouted_from:
                        ex_entry["rerouted_from"] = rerouted_from
                        ex_entry["reroute_reason"] = reroute_reason
                    attempts.append(ex_entry)
                    if err_code_ex in BROWSER_ERROR_COOLDOWNS_S:
                        self.mark_rate_limited(
                            f"browser/{exec_prov}",
                            cooldown_s=BROWSER_ERROR_COOLDOWNS_S[err_code_ex],
                        )
                    return None
                duration_b = int((time.monotonic() - started_b) * 1000)
                if isinstance(bres, dict) and bres.get("ok"):
                    raw_content_b = str(bres.get("content") or bres.get("result") or "")
                    content_b, parsed_tool_calls = _parse_browser_tool_calls(raw_content_b, tools)
                    used_b = str(bres.get("provider") or exec_prov)

                    # Guard against truncated or malformed <tool_call> tags leaking into upstream history.
                    if tools and not parsed_tool_calls and re.search(r"<tool_call\b", raw_content_b, re.IGNORECASE):
                        call_form, call_rules = _browser_call_form(exec_prov)
                        retry_msgs = list(browser_messages) + [
                            {"role": "assistant", "content": raw_content_b[:600]},
                            {
                                "role": "user",
                                "content": (
                                    "Your previous <tool_call> block was truncated or malformed and could not be parsed. "
                                    "Retry ONCE using exact delimiters. Write every call again, complete, in exactly this form:\n"
                                    f"{call_form}{call_rules}"
                                ),
                            },
                        ]
                        retry_caps = get_browser_provider_capabilities(exec_prov)
                        retry_allowed = True
                        if retry_caps:
                            retry_measured = _measure_browser_prompt(retry_msgs, redact_outbound_secrets=redact_outbound)
                            r_max_chars = int(retry_caps.get("max_prompt_chars") or 0)
                            r_max_encoded = int(retry_caps.get("max_encoded_query_bytes") or 0)
                            if (r_max_chars > 0 and retry_measured["raw_chars"] > r_max_chars) or (
                                r_max_encoded > 0 and retry_measured["encoded_query_bytes"] > r_max_encoded
                            ):
                                retry_allowed = False
                                self._log(
                                    f"[gateway] skipping malformed <tool_call> retry on browser/{used_b}: "
                                    f"retry prompt exceeds ceiling ({retry_measured['raw_chars']} chars / "
                                    f"{retry_measured['encoded_query_bytes']} bytes)"
                                )
                        if retry_allowed:
                            self._log(
                                f"[gateway] browser/{used_b} emitted malformed/truncated <tool_call>; retrying once with delimiter reminder. "
                                f"It began: {redact_secrets(raw_content_b[:160])!r}"
                            )
                            try:
                                bres_retry = await _invoke_browser_executor(
                                    exec_prov, retry_msgs, target_preset, target_thinking, temporary_flag
                                )
                            except Exception:
                                bres_retry = None
                            if isinstance(bres_retry, dict) and bres_retry.get("ok"):
                                raw_retry = str(bres_retry.get("content") or bres_retry.get("result") or "")
                                content_retry, calls_retry = _parse_browser_tool_calls(raw_retry, tools)
                                if calls_retry or not re.search(r"<tool_call\b", raw_retry, re.IGNORECASE):
                                    raw_content_b = raw_retry
                                    content_b = content_retry
                                    parsed_tool_calls = calls_retry
                                    bres = bres_retry
                        if not parsed_tool_calls and re.search(r"<tool_call\b", content_b, re.IGNORECASE):
                            stripped = re.sub(r"<tool_call\b[\s\S]*$", "", content_b, flags=re.IGNORECASE).strip()
                            content_b = stripped or (
                                "[Snapgent Gateway] Browser output had a truncated or malformed <tool_call> block and was discarded after retry."
                            )

                    if tools:
                        self._log(
                            f"[gateway] browser/{used_b} parsed_tool_calls={len(parsed_tool_calls)} "
                            f"raw_chars={len(raw_content_b)} clean_chars={len(content_b)}"
                        )
                    ok_attempt: Dict[str, Any] = {
                        "provider": f"browser/{used_b}",
                        "model": used_b,
                        "ok": True,
                        "duration_ms": duration_b,
                    }
                    if rerouted_from:
                        ok_attempt["rerouted_from"] = rerouted_from
                        ok_attempt["reroute_reason"] = reroute_reason
                    attempts.append(ok_attempt)
                    assistant_message: Dict[str, Any] = {"role": "assistant", "content": content_b}
                    if parsed_tool_calls:
                        assistant_message["tool_calls"] = parsed_tool_calls
                    usage_b = _estimate_usage(messages, content_b, parsed_tool_calls)
                    res_obj: Dict[str, Any] = {
                        "ok": True,
                        "provider": "browser",
                        "model": used_b,
                        "route_target": browser_fallback,
                        "content": content_b,
                        "message": assistant_message,
                        "usage": usage_b,
                        "raw": bres,
                        "attempts": attempts,
                    }
                    if rerouted_from:
                        res_obj["rerouted_from"] = rerouted_from
                        res_obj["reroute_reason"] = reroute_reason
                    return res_obj

                err_code, fast_failed, err_b = _classify_browser_error(bres)
                fail_entry: Dict[str, Any] = {
                    "provider": f"browser/{browser_fallback}",
                    "model": browser_fallback,
                    "ok": False,
                    "error": err_b,
                    "duration_ms": duration_b,
                }
                if err_code:
                    fail_entry["error_code"] = err_code
                if fast_failed:
                    fail_entry["fast_failed"] = True
                if rerouted_from:
                    fail_entry["rerouted_from"] = rerouted_from
                    fail_entry["reroute_reason"] = reroute_reason
                attempts.append(fail_entry)

                if err_code in BROWSER_ERROR_COOLDOWNS_S:
                    self.mark_rate_limited(
                        f"browser/{exec_prov}",
                        cooldown_s=BROWSER_ERROR_COOLDOWNS_S[err_code],
                    )

                if err_code == "http_413_too_long" and exec_prov == "aimode" and fallback:
                    prov_caps = get_browser_provider_capabilities(exec_prov)
                    rr_spec = str((prov_caps or {}).get("overflow_reroute") or "").strip()
                    rr_prov, rr_preset, rr_thinking = _parse_browser_target(rr_spec)
                    if rr_prov and not _browser_provider_attempted(attempts, rr_prov):
                        fail_entry["rerouted_to"] = f"browser/{rr_spec}"
                        self._log(
                            f"[gateway] post-execution http_413_too_long on browser/{exec_prov}; "
                            f"rerouting once to browser/{rr_spec}"
                        )
                        rerouted_from = exec_prov
                        reroute_reason = "http_413_too_long"
                        browser_fallback = rr_spec
                        exec_prov = rr_prov
                        target_preset = rr_preset
                        target_thinking = rr_thinking
                        return await _run_single_browser_attempt()

                return None

            return await _run_single_browser_attempt()

        def _attach_error_meta(err_payload: Dict[str, Any]) -> Dict[str, Any]:
            if attempts:
                last_att = attempts[-1]
                if last_att.get("error_code"):
                    err_payload["error_code"] = last_att["error_code"]
                if "fast_failed" in last_att or last_att.get("error_code") in BROWSER_FAST_FAIL_CODES:
                    err_payload["fast_failed"] = bool(last_att.get("fast_failed", True))
                if last_att.get("rerouted_from"):
                    err_payload["rerouted_from"] = last_att["rerouted_from"]
                    err_payload["reroute_reason"] = last_att.get("reroute_reason", "")
            return err_payload

        if not candidates:
            browser_res = await _try_browser()
            if browser_res:
                if browser_res.get("rerouted_from") or len(attempts) > 1:
                    self._metrics["total_fallbacks"] += 1
                return browser_res
            self._metrics["total_errors"] += 1
            last_err = attempts[-1]["error"] if attempts else "No enabled OpenAI-compatible provider matched the request."
            return _attach_error_meta(
                {
                    "ok": False,
                    "error": last_err,
                    "attempts": attempts,
                    "fallback_browser": browser_fallback,
                }
            )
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
            raw_usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
            api_usage = raw_usage if raw_usage.get("total_tokens") else _estimate_usage(
                messages,
                str(content or ""),
                message.get("tool_calls") if isinstance(message, dict) else None,
            )
            return {
                "ok": True,
                "provider": pid,
                "model": mname,
                "content": str(content or ""),
                "message": message if isinstance(message, dict) else {"role": "assistant", "content": str(content or "")},
                "usage": api_usage,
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
        return _attach_error_meta(
            {
                "ok": False,
                "error": f"All API providers failed. Last error: {last_err}",
                "attempts": attempts,
                "fallback_browser": browser_fallback,
            }
        )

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
        fallback: bool = True,
    ) -> Dict[str, Any]:
        """Run an isolated headless subagent via OpenAI-compatible API or thin browser pipe with MCP tool loop."""
        server = mcp_servers.get(target_server) if allow_tools else None
        openai_tools = _mcp_tools_to_openai(server.tools) if (server and server.alive and server.tools) else None

        def _target_is_aimode(prov_arg: Optional[str], model_arg: Optional[str], allow_fb: bool) -> bool:
            cands, b_fb = self.resolve_route(provider=prov_arg, model=model_arg, fallback=allow_fb)
            if not cands and b_fb:
                b_prov, _, _ = _parse_browser_target(b_fb)
                return b_prov == "aimode"
            return False

        system_prompt = (
            "You are a concise, autonomous Snapgent subagent delegated by a parent AI session. "
            "Complete the assigned task directly and return a clear final summary."
        )
        if openai_tools:
            system_prompt += f" You have access to MCP tools on target server '{target_server}'."
            if _target_is_aimode(provider, model, bool(fallback)):
                tool_names = {
                    str((t.get("function") or {}).get("name") or "")
                    for t in openai_tools
                    if isinstance(t, dict)
                }
                if tool_names & {"read_file", "read_files", "read_file_lines", "search_files"}:
                    system_prompt += (
                        " Prefer targeted read_file_lines or search_files over full read_file calls "
                        "to keep prompts compact."
                    )

        messages: List[Dict[str, Any]] = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": task},
        ]

        deadline = time.monotonic() + max(10.0, timeout)
        redact_outbound = bool(self.security.get("redactOutboundSecrets", True))
        active_provider = provider
        active_model = model
        last_provider = provider or ""
        last_model = model or ""
        first_reroute_from = ""
        first_reroute_reason = ""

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
            turn_fallback = (_turn == 0) and bool(fallback)
            res = await self.chat_completion(
                messages=messages,
                provider=active_provider,
                model=active_model,
                tools=openai_tools,
                fallback=turn_fallback,
                timeout=min(remaining, 120.0),
            )
            if not res.get("ok"):
                err_out: Dict[str, Any] = {
                    "ok": False,
                    "provider": last_provider,
                    "model": last_model,
                    "error": res.get("error") or "Gateway subagent failed.",
                    "fallback_browser": res.get("fallback_browser"),
                    "attempts": res.get("attempts", []),
                }
                if res.get("error_code"):
                    err_out["error_code"] = res["error_code"]
                if "fast_failed" in res:
                    err_out["fast_failed"] = bool(res["fast_failed"])
                if res.get("rerouted_from") or first_reroute_from:
                    err_out["rerouted_from"] = res.get("rerouted_from") or first_reroute_from
                    err_out["reroute_reason"] = res.get("reroute_reason") or first_reroute_reason
                return err_out

            last_provider = res["provider"]
            last_model = res["model"]
            route_target = str(res.get("route_target") or last_model or "").strip()
            active_provider = f"browser/{route_target}" if last_provider == "browser" else last_provider
            active_model = "" if last_provider == "browser" else last_model
            if res.get("rerouted_from") and not first_reroute_from:
                first_reroute_from = str(res.get("rerouted_from") or "")
                first_reroute_reason = str(res.get("reroute_reason") or "")
            assistant_msg = res["message"]
            tool_calls = assistant_msg.get("tool_calls") if isinstance(assistant_msg, dict) else None

            if not tool_calls or not server or not server.alive:
                ok_out: Dict[str, Any] = {
                    "ok": True,
                    "provider": last_provider,
                    "model": last_model,
                    "result": str(res.get("content") or "").strip(),
                    "via": "gateway",
                }
                if first_reroute_from:
                    ok_out["rerouted_from"] = first_reroute_from
                    ok_out["reroute_reason"] = first_reroute_reason
                return ok_out

            next_is_aimode = _target_is_aimode(active_provider, active_model, False)

            def _format_tool_output_for_turn(
                t_call_id: str,
                t_name: str,
                t_args: Dict[str, Any],
                raw_text: str,
            ) -> str:
                if not next_is_aimode:
                    return raw_text[:32000]
                aimode_caps = BROWSER_PROVIDER_CAPABILITIES["aimode"]
                max_chars = int(aimode_caps["max_prompt_chars"])
                max_bytes = int(aimode_caps["max_encoded_query_bytes"])
                safe_chars = max(1000, max_chars - 1500)
                safe_bytes = max(1500, max_bytes - 2500)
                cand_msgs = messages + [
                    {
                        "role": "tool",
                        "tool_call_id": t_call_id,
                        "name": t_name,
                        "content": raw_text,
                    }
                ]
                cand_prompt_msgs = _inject_browser_tools_prompt(cand_msgs, openai_tools, "aimode") if openai_tools else cand_msgs
                cand_measured = _measure_browser_prompt(cand_prompt_msgs, redact_outbound_secrets=redact_outbound)
                if (
                    len(raw_text) <= 6000
                    and cand_measured["raw_chars"] <= safe_chars
                    and cand_measured["encoded_query_bytes"] <= safe_bytes
                ):
                    return raw_text

                handle_id = f"tool_{uuid.uuid4().hex[:12]}"
                total_lines = raw_text.count("\n") + 1
                while len(self._external_tool_outputs) >= 64:
                    oldest_key = next(iter(self._external_tool_outputs))
                    self._external_tool_outputs.pop(oldest_key, None)
                self._external_tool_outputs[handle_id] = {
                    "handle_id": handle_id,
                    "server": target_server,
                    "tool_name": t_name,
                    "arguments": t_args,
                    "content": raw_text,
                    "chars": len(raw_text),
                    "lines": total_lines,
                    "created_at": time.time(),
                }
                path_hint = str(t_args.get("path") or t_args.get("file_path") or "").strip()
                range_hint = (
                    f"Use read_file_lines(path={path_hint!r}, start_line=1, end_line=120) or search_files to inspect targeted lines."
                    if path_hint
                    else "Use read_file_lines (with start_line/end_line) or search_files to inspect targeted lines."
                )
                notice = ""
                for preview_len in (400, 120, 0):
                    preview = raw_text[:preview_len]
                    notice = (
                        f"[EXTERNALIZED_TOOL_OUTPUT handle={handle_id} tool={t_name} "
                        f"chars={len(raw_text)} lines={total_lines}]\n"
                        f"Full output stored under gateway handle '{handle_id}' to respect aimode prompt budget. "
                        f"{range_hint}"
                    )
                    if preview:
                        notice += f"\nPreview (first {len(preview)} chars):\n{preview}"
                    test_msgs = messages + [
                        {
                            "role": "tool",
                            "tool_call_id": t_call_id,
                            "name": t_name,
                            "content": notice,
                        }
                    ]
                    test_prompt_msgs = _inject_browser_tools_prompt(test_msgs, openai_tools, "aimode") if openai_tools else test_msgs
                    test_measured = _measure_browser_prompt(test_prompt_msgs, redact_outbound_secrets=redact_outbound)
                    if test_measured["raw_chars"] <= max_chars and test_measured["encoded_query_bytes"] <= max_bytes:
                        return notice
                return notice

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

                decision = await gate_tool_call(server, target_server, tool_name, parsed_args, self.security)
                live_mode = "ask"
                if callable(self.approval_mode_getter):
                    try:
                        live_mode = str(self.approval_mode_getter() or "ask")
                    except Exception:
                        live_mode = "ask"
                mode_skips_prompt = mode_auto_approves(live_mode, tool_name, decision, parsed_args)
                if mode_skips_prompt:
                    self._log(
                        f"[security] AUTO-APPROVED by mode={live_mode} "
                        f"{target_server}/{tool_name} category={decision.category} (gateway)"
                    )
                if (
                    self.security.get("requireApprovalForDestructive", True)
                    and not self.security.get("autoApproveDestructive", False)
                    and not mode_skips_prompt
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
                # Files change on their own, and an old answer would carry an old version: always read again.
                if self.tool_cache_ttl_s > 0 and tool_name in READONLY_TOOL_NAMES and target_server != FILES_SERVER:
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
                        seconds = min(max(5.0, deadline - time.monotonic()), 60.0)
                        tool_res = await server.call_tool(tool_name, parsed_args, seconds, **call_meta(target_server, decision, seconds))
                        text_parts = [
                            item.get("text", "")
                            for item in tool_res.get("content", [])
                            if isinstance(item, dict) and item.get("type") == "text"
                        ]
                        tool_text = "\n".join(text_parts) or json.dumps(tool_res, ensure_ascii=False)
                        if redact_outbound:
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
                        "content": _format_tool_output_for_turn(call_id, tool_name, parsed_args, tool_text),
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
                item_fallback = item.get("fallback", True) is not False
            else:
                task_text = str(item or "").strip()
                item_provider = provider
                item_model = model
                item_target = target_server
                item_allow_tools = allow_tools
                item_timeout = timeout
                item_fallback = True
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
                fallback=item_fallback,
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


def _chat_failure(result: Dict[str, Any]) -> Tuple[int, str, Dict[str, Any]]:
    """HTTP status, reason phrase and JSON body for a chat that failed."""
    err_code = str(result.get("error_code") or "").strip()
    is_cap_err = err_code == "capability_exceeded"
    err_obj: Dict[str, Any] = {
        "message": result.get("error") or "Gateway error",
        "type": "capability_exceeded" if is_cap_err else "gateway_error",
        "attempts": result.get("attempts", []),
    }
    if err_code:
        err_obj["code"] = err_code
        err_obj["error_code"] = err_code
    if "fast_failed" in result:
        err_obj["fast_failed"] = bool(result.get("fast_failed"))
    if is_cap_err:
        return 413, "Payload Too Large", {"error": err_obj}
    if err_code in ("http_429_rate_limit", "captcha_sorry"):
        return 429, "Too Many Requests", {"error": err_obj}
    return 502, "Bad Gateway", {"error": err_obj}


async def _wait_for_disconnect(reader: asyncio.StreamReader) -> None:
    try:
        while not reader.at_eof():
            if not await reader.read(1):
                break
    except Exception:
        pass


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
                extension_clients = getattr(bridge, "extension_clients", None)
                clients = extension_clients() if callable(extension_clients) else getattr(bridge, "clients", None)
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
                    "browser_capabilities": {
                        k: dict(v) for k, v in BROWSER_PROVIDER_CAPABILITIES.items()
                    },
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

                disc_task = asyncio.create_task(_wait_for_disconnect(reader))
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
                            reasoning_effort=req_json.get("reasoning_effort"),
                        )
                    )
                    left_task = asyncio.create_task(_wait_for_disconnect(reader))
                    await asyncio.wait(
                        {chat_task, left_task},
                        timeout=STREAM_STATUS_HOLD_S,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    client_left = left_task.done() and not chat_task.done()
                    left_task.cancel()
                    if client_left:
                        chat_task.cancel()
                        await asyncio.gather(chat_task, return_exceptions=True)
                        return
                    if chat_task.done() and not chat_task.result().get("ok"):
                        status_code, reason_text, err_payload = _chat_failure(chat_task.result())
                        writer.write(
                            _http_response(
                                status_code,
                                reason_text,
                                json.dumps(err_payload).encode("utf-8"),
                                cors_origin=cors_origin,
                                # The web AI was asked already. OpenAI's clients repeat a 429 or 502 by
                                # themselves, and that would type the same prompt again.
                                extra_headers=["X-Should-Retry: false"],
                            )
                        )
                        await writer.drain()
                        return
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
                    try:
                        writer.write(("\r\n".join(sse_hdrs) + "\r\n\r\n").encode("utf-8"))
                        await writer.drain()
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
                        _, _, err_ev = _chat_failure(result)
                        writer.write(f"data: {json.dumps(err_ev, ensure_ascii=False)}\n\ndata: [DONE]\n\n".encode("utf-8"))
                        await writer.drain()
                        return
                    model_label = f"{result['provider']}/{result['model']}"
                    msg_obj = result.get("message") if isinstance(result.get("message"), dict) else {}
                    tool_calls_out = msg_obj.get("tool_calls") if isinstance(msg_obj.get("tool_calls"), list) else []
                    finish_reason = "tool_calls" if tool_calls_out else "stop"
                    usage_out = result.get("usage") if isinstance(result.get("usage"), dict) and result.get("usage") else _estimate_usage(
                        messages, str(result.get("content") or ""), tool_calls_out
                    )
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
                        "usage": usage_out,
                    }
                    usage_chunk = {
                        "id": completion_id,
                        "object": "chat.completion.chunk",
                        "created": created,
                        "model": model_label,
                        "choices": [],
                        "usage": usage_out,
                    }
                    sse_body = (
                        f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"
                        f"data: {json.dumps(done_chunk, ensure_ascii=False)}\n\n"
                        f"data: {json.dumps(usage_chunk, ensure_ascii=False)}\n\n"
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
                    reasoning_effort=req_json.get("reasoning_effort"),
                )
                if not result.get("ok"):
                    http_status, http_reason, err_payload = _chat_failure(result)
                    writer.write(_http_response(http_status, http_reason, json.dumps(err_payload).encode("utf-8"), cors_origin=cors_origin))
                    await writer.drain()
                    return

                completion_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
                created = int(time.time())
                model_label = f"{result['provider']}/{result['model']}"
                msg_obj = result.get("message") if isinstance(result.get("message"), dict) else {"role": "assistant", "content": result.get("content", "")}
                finish_reason = "tool_calls" if isinstance(msg_obj.get("tool_calls"), list) and msg_obj.get("tool_calls") else "stop"

                snapgent_meta: Dict[str, Any] = {
                    "provider": result["provider"],
                    "model": result["model"],
                    "attempts": result.get("attempts", []),
                }
                if result.get("rerouted_from"):
                    snapgent_meta["rerouted_from"] = result["rerouted_from"]
                    snapgent_meta["reroute_reason"] = result.get("reroute_reason", "")
                if result.get("route_target"):
                    snapgent_meta["route_target"] = result["route_target"]

                resp_payload = {
                    "id": completion_id,
                    "object": "chat.completion",
                    "created": created,
                    "model": model_label,
                    "choices": [
                        {"index": 0, "message": msg_obj, "finish_reason": finish_reason}
                    ],
                    "usage": result.get("usage") or {},
                    "snapgent_meta": snapgent_meta,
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
