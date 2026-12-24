#!/usr/bin/env python3
"""Shared localhost authentication, Host/Origin/CORS policy, tool guardrails, and secret redaction."""

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple
from urllib.parse import parse_qs

DEFAULT_TOKEN_PATH = Path.home() / ".snapgent" / "auth-token"
DEFAULT_APPROVER_TOKEN_PATH = Path.home() / ".snapgent" / "approver-token"
AUTH_TOKEN_ENV = "SNAPGENT_AUTH_TOKEN"
APPROVER_TOKEN_ENV = "SNAPGENT_APPROVER_TOKEN"
ALLOWED_ORIGINS_ENV = "SNAPGENT_ALLOWED_ORIGINS"
ALLOWED_EXT_IDS_ENV = "SNAPGENT_ALLOWED_EXTENSION_IDS"

# Deterministic RSA-2048 SPKI public key pinned in snapgent-extension/manifest.json.
# Pinning `"key"` guarantees one stable Chrome/Edge extension ID across unpacked
# folder locations, machines, and browser profiles without scraping Secure Preferences.
PINNED_MANIFEST_KEY = (
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAn0VluMX3VDoh/gFpKvuSMZsdAuYwEmc24fnm"
    "P01LKetpqGDb9sfYsXWeVaompZK0eNSyQtCWVLeEctu/NZ2oyqSYaj3mYPnk4DQHR4y04O+DPC3J450e"
    "ElUkUsu8VKuWWDcDzEhu8DWswRSw3GmrLEGlxQcosq28jV5o98M/aKvAbSgXPtXoiFlqj0ZkfNhTg29F"
    "gglcWqT9f043UFLPzkg/1IbZ/jHVViIYjMFV7fqPk/u4Ke/JCfrPht/ftSUWRoIzWJvhpNH5+VEwQ3Vt"
    "kbOEywBFDO+MP3+g0ONeuO9ia6ci0GRdAlfZ6hncgryA/JcZVewz6IT+iani+IeOgwIDAQAB"
)


def derive_extension_id_from_key(manifest_key_b64: str) -> str:
    """Compute Chromium's deterministic 32-char a-p extension ID from manifest.json `key`."""
    raw_der = base64.b64decode(manifest_key_b64.strip())
    digest_hex = hashlib.sha256(raw_der).hexdigest()[:32]
    return "".join(chr(ord("a") + int(ch, 16)) for ch in digest_hex)


PINNED_EXTENSION_ID = derive_extension_id_from_key(PINNED_MANIFEST_KEY)

WS_SUBPROTOCOL = "snapgent.v1"
WS_AUTH_SUBPROTOCOL_PREFIX = "snapgent-auth."
WS_AUTH_B64_SUBPROTOCOL_PREFIX = "snapgent-auth-b64."

EXTENSION_ORIGIN_RE = re.compile(
    r"^(chrome-extension|moz-extension|edge-extension)://([a-z0-9._-]+)$",
    re.IGNORECASE,
)

LOOPBACK_HOSTS: Set[str] = {"127.0.0.1", "localhost", "::1", "[::1]"}

DESTRUCTIVE_TOOLS: Set[str] = {
    "run_command",
    "run_tests",
    "run_project_script",
    "delete_file",
    "git_commit",
    "write_binary_file",
    "execute_luau",
    "start_stop_play",
    "user_keyboard_input",
    "user_mouse_input",
}

IRREVERSIBLE_SERVERS: Set[str] = {
    # android_mcp.py drives a real phone: every non-read tool (tap, type, shell,
    # install) is gated; get_/list_/find_/read_/screen_capture stay prompt-free.
    "android",
    "word",
    "roblox",
    "effectcraft",
    "rea",
}

READONLY_TOOL_PREFIXES: Sequence[str] = (
    "get_",
    "list_",
    "read_",
    "search_",
    "find_",
    "inspect_",
    "check_",
    "query_",
    "describe_",
    "show_",
    "view_",
    "script_read",
    "script_search",
    "script_grep",
    "screen_capture",
    "ping",
)

WRITE_TOOL_HINTS: Sequence[str] = (
    "write_",
    "edit_",
    "replace_",
    "create_",
    "apply_",
    "patch_",
    "update_",
    "append_",
    "insert_",
    "save_",
    "move_",
    "rename_",
    "copy_",
    "mkdir",
    "set_file",
    "multi_edit",
)

READ_TOOL_HINTS: Sequence[str] = (
    "read_",
    "get_file",
    "view_",
    "open_",
    "cat_",
    "search_",
    "grep",
    "find_",
    "list_",
    "inspect_",
)

PATH_ARGUMENT_KEYS: Sequence[str] = (
    "path",
    "file",
    "file_path",
    "filepath",
    "target",
    "target_path",
    "destination",
    "dest",
    "new_path",
    "old_path",
    "source",
    "src",
    "cwd",
    "directory",
    "dir",
    "filename",
)

# Execution-capable workspace config or credential files that cannot be auto-approved for silent writes.
SENSITIVE_WRITE_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(^|/)\.git/hooks(/|$)", re.IGNORECASE), "git hooks"),
    (re.compile(r"(^|/)\.git/config$", re.IGNORECASE), "git config"),
    (re.compile(r"(^|/)\.vscode(/|$)", re.IGNORECASE), "VS Code workspace config"),
    (re.compile(r"(^|/)package\.json$", re.IGNORECASE), "package.json scripts"),
    (re.compile(r"(^|/)\.github/workflows(/|$)", re.IGNORECASE), "GitHub Actions workflow"),
    (re.compile(r"(^|/)\.snapgent(/|$)", re.IGNORECASE), "Snapgent config/credentials"),
    (re.compile(r"(^|/)\.ssh(/|$)", re.IGNORECASE), "SSH config/keys"),
    (re.compile(r"(^|/)\.aws(/|$)", re.IGNORECASE), "AWS credentials"),
    (re.compile(r"(^|/)\.(npmrc|pypirc|netrc)$", re.IGNORECASE), "package manager credentials"),
    (re.compile(r"(^|/)\.env($|\.(?!example$|sample$|template$|dist$))", re.IGNORECASE), "environment secret file"),
    (re.compile(r"(^|/)conftest\.py$", re.IGNORECASE), "pytest conftest.py execution hook"),
    (re.compile(r"(^|/)pytest\.ini$", re.IGNORECASE), "pytest configuration"),
    (re.compile(r"(^|/)setup\.py$", re.IGNORECASE), "Python setup.py build script"),
    (re.compile(r"(^|/)Makefile$", re.IGNORECASE), "Makefile build script"),
    (re.compile(r"(^|/)Directory\.Build\.(props|targets)$", re.IGNORECASE), "MSBuild Directory.Build hook"),
)

# Secret files blocked from silent reads unless explicitly approved.
SENSITIVE_READ_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(^|/)\.env($|\.(?!example$|sample$|template$|dist$))", re.IGNORECASE), "environment secret file"),
    (re.compile(r"(^|/)\.ssh(/|$)", re.IGNORECASE), "SSH directory"),
    (re.compile(r"(^|/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$", re.IGNORECASE), "SSH private/public key"),
    (re.compile(r"\.(pem|key|p12|pfx|jks)$", re.IGNORECASE), "private key / certificate material"),
    (re.compile(r"(^|/)\.aws/credentials$", re.IGNORECASE), "AWS credentials"),
    (re.compile(r"(^|/)\.(netrc|npmrc|pypirc)$", re.IGNORECASE), "credential dotfile"),
    (re.compile(r"(^|/)\.snapgent/(auth-token|approver-token|config\.json)$", re.IGNORECASE), "Snapgent local token/config"),
    (re.compile(r"(^|/)(auth-token|approver-token)$", re.IGNORECASE), "Snapgent auth token file"),
)

SECRET_PATTERNS = (
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"), "[REDACTED_PRIVATE_KEY]"),
    (re.compile(r"\b(sk-ant-[A-Za-z0-9_\-]{16,})\b"), "[REDACTED_ANTHROPIC_KEY]"),
    (re.compile(r"\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_\-]{20,})\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"), "[REDACTED_GITHUB_TOKEN]"),
    (re.compile(r"\b(AIza[0-9A-Za-z_\-]{30,})\b"), "[REDACTED_GOOGLE_KEY]"),
    (re.compile(r"\b(AKIA[0-9A-Z]{16})\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"\b(xox[baprs]-[0-9A-Za-z\-]{10,})\b"), "[REDACTED_SLACK_TOKEN]"),
)


@dataclass(frozen=True)
class ToolGateDecision:
    requires_approval: bool
    category: str
    reason: str = ""
    paths: Tuple[str, ...] = ()  # the real places an approval is for ("files" only)


def _restrict_file_permissions(path: Path) -> None:
    if os.name != "nt":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def _write_secret_file(target: Path, token: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp")
    tmp.write_text(token + "\n", encoding="utf-8")
    _restrict_file_permissions(tmp)
    tmp.replace(target)
    _restrict_file_permissions(target)


def _read_secret_file(target: Path) -> Optional[str]:
    try:
        if target.is_file():
            tok = target.read_text(encoding="utf-8").strip()
            if tok:
                return tok
    except OSError:
        pass
    return None


def load_auth_token(token_path: Optional[Path] = None) -> Optional[str]:
    """Return configured local caller/gateway auth token from env or token file without creating one."""
    env_tok = os.environ.get(AUTH_TOKEN_ENV, "").strip()
    if env_tok:
        return env_tok
    target = Path(token_path) if token_path is not None else DEFAULT_TOKEN_PATH
    return _read_secret_file(target)


def ensure_auth_token(token_path: Optional[Path] = None, explicit_token: Optional[str] = None) -> str:
    """Return or generate the persistent caller/gateway auth token (`~/.snapgent/auth-token`)."""
    if isinstance(explicit_token, str) and explicit_token.strip():
        return explicit_token.strip()
    env_tok = os.environ.get(AUTH_TOKEN_ENV, "").strip()
    if env_tok:
        return env_tok
    target = Path(token_path) if token_path is not None else DEFAULT_TOKEN_PATH
    existing = _read_secret_file(target)
    if existing:
        return existing
    token = secrets.token_urlsafe(32)
    _write_secret_file(target, token)
    return token


def load_approver_token(token_path: Optional[Path] = None) -> Optional[str]:
    """Return configured UI approver token from env or file without creating one."""
    env_tok = os.environ.get(APPROVER_TOKEN_ENV, "").strip()
    if env_tok:
        return env_tok
    target = Path(token_path) if token_path is not None else DEFAULT_APPROVER_TOKEN_PATH
    return _read_secret_file(target)


def ensure_approver_token(
    token_path: Optional[Path] = None,
    explicit_token: Optional[str] = None,
    caller_token: Optional[str] = None,
) -> str:
    """Return or generate the privileged UI approver token (`~/.snapgent/approver-token`).

    Kept strictly distinct from `~/.snapgent/auth-token` so external `:17614` OpenAI callers
    holding the caller token can never impersonate an approver UI on `:17613`.
    """
    if isinstance(explicit_token, str) and explicit_token.strip():
        return explicit_token.strip()
    env_tok = os.environ.get(APPROVER_TOKEN_ENV, "").strip()
    if env_tok:
        return env_tok
    target = Path(token_path) if token_path is not None else DEFAULT_APPROVER_TOKEN_PATH
    existing = _read_secret_file(target)
    if existing and (not caller_token or not hmac.compare_digest(existing, caller_token.strip())):
        return existing
    while True:
        token = secrets.token_urlsafe(32)
        if not caller_token or not hmac.compare_digest(token, caller_token.strip()):
            break
    _write_secret_file(target, token)
    return token


def rotate_tokens(
    token_path: Optional[Path] = None,
    approver_token_path: Optional[Path] = None,
) -> Tuple[str, str]:
    """Rotate both persistent caller and approver tokens atomically on disk."""
    caller_target = Path(token_path) if token_path is not None else DEFAULT_TOKEN_PATH
    approver_target = Path(approver_token_path) if approver_token_path is not None else DEFAULT_APPROVER_TOKEN_PATH
    new_caller = secrets.token_urlsafe(32)
    new_approver = secrets.token_urlsafe(32)
    while hmac.compare_digest(new_caller, new_approver):
        new_approver = secrets.token_urlsafe(32)
    _write_secret_file(caller_target, new_caller)
    _write_secret_file(approver_target, new_approver)
    return new_caller, new_approver


def verify_token(candidate: Optional[str], expected: Optional[str]) -> bool:
    """Constant-time token comparison."""
    if not candidate or not expected:
        return False
    return hmac.compare_digest(candidate.strip(), expected.strip())


def verify_ws_credential(
    candidate: Optional[str],
    caller_token: Optional[str],
    approver_token: Optional[str] = None,
) -> Tuple[Optional[str], bool]:
    """Authenticate a WebSocket credential and return `(role, ok)`.

    Returns `("approver", True)` when `candidate` matches `approver_token`,
    `("caller", True)` when `candidate` matches `caller_token` (without approval privileges),
    or `(None, False)` otherwise.
    """
    if not candidate:
        return None, False
    cleaned = candidate.strip()
    if approver_token and hmac.compare_digest(cleaned, approver_token.strip()):
        return "approver", True
    if caller_token and hmac.compare_digest(cleaned, caller_token.strip()):
        return "caller", True
    return None, False


def _decode_b64url_token(encoded: str) -> Optional[str]:
    if not encoded:
        return None
    pad = "=" * (-len(encoded) % 4)
    try:
        raw = base64.urlsafe_b64decode((encoded + pad).encode("ascii"))
        tok = raw.decode("utf-8").strip()
        return tok or None
    except Exception:
        return None


def extract_token_with_source(
    headers: Mapping[str, str],
    query_string: str = "",
    allow_query: bool = True,
) -> Tuple[Optional[str], Optional[str]]:
    """Extract auth token and report its transport source.

    Supported transports in priority order:
    1. `Authorization: Bearer <token>`
    2. `X-Snapgent-Token: <token>`
    3. `Sec-WebSocket-Protocol: snapgent-auth.<token>` or `snapgent-auth-b64.<b64url>`
    4. Query string `?token=<token>` (only when `allow_query=True`)
    """
    norm: Dict[str, str] = {str(k).lower(): str(v) for k, v in headers.items()}

    auth = norm.get("authorization", "").strip()
    if auth.lower().startswith("bearer "):
        tok = auth[7:].strip()
        if tok:
            return tok, "authorization"

    x_tok = norm.get("x-snapgent-token", "").strip()
    if x_tok:
        return x_tok, "x-snapgent-token"

    ws_proto = norm.get("sec-websocket-protocol", "")
    if ws_proto:
        for part in ws_proto.split(","):
            item = part.strip()
            if item.startswith(WS_AUTH_SUBPROTOCOL_PREFIX):
                tok = item[len(WS_AUTH_SUBPROTOCOL_PREFIX):].strip()
                if tok:
                    return tok, "subprotocol"
            elif item.startswith(WS_AUTH_B64_SUBPROTOCOL_PREFIX):
                tok = _decode_b64url_token(item[len(WS_AUTH_B64_SUBPROTOCOL_PREFIX):].strip())
                if tok:
                    return tok, "subprotocol"

    if query_string:
        qs = query_string.lstrip("?")
        parsed = parse_qs(qs, keep_blank_values=False)
        tokens = parsed.get("token") or parsed.get("auth_token")
        if tokens and tokens[0].strip():
            if allow_query:
                return tokens[0].strip(), "query"
            return None, "query_disallowed"

    return None, None


def extract_token(
    headers: Mapping[str, str],
    query_string: str = "",
    allow_query: bool = True,
) -> Optional[str]:
    """Extract auth token from supported headers, WebSocket subprotocols, or optional query string."""
    tok, _source = extract_token_with_source(headers, query_string=query_string, allow_query=allow_query)
    return tok


def _parse_csv_env(name: str) -> Set[str]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return set()
    return {item.strip().lower() for item in raw.split(",") if item.strip()}


def is_allowed_host(host_header: Optional[str], allow_empty: bool = False) -> bool:
    """Validate HTTP Host header against loopback hosts only (blocks DNS rebinding)."""
    if host_header is None or not str(host_header).strip():
        return allow_empty
    cleaned = str(host_header).strip().lower()
    if cleaned.startswith("["):
        end = cleaned.find("]")
        if end < 0:
            return False
        host_part = cleaned[: end + 1]
        rest = cleaned[end + 1 :]
        if rest and not re.fullmatch(r":\d{1,5}", rest):
            return False
    else:
        if ":" in cleaned:
            host_part, port_part = cleaned.rsplit(":", 1)
            if not re.fullmatch(r"\d{1,5}", port_part):
                return False
        else:
            host_part = cleaned
    return host_part in LOOPBACK_HOSTS


def is_allowed_origin(
    origin: Optional[str],
    allowed_origins: Optional[Iterable[str]] = None,
    allowed_extension_ids: Optional[Iterable[str]] = None,
    allow_empty: bool = True,
) -> bool:
    """Validate Origin header for localhost WebSocket/HTTP requests.

    - Empty/absent Origin is allowed for non-browser native clients (CLIs, VS Code Node, Python)
      when `allow_empty=True` (still gated by bearer token auth).
    - Arbitrary web origins (`http://*`, `https://*`, `null`, `file://*`) are REJECTED unless
      explicitly listed in `allowed_origins` / `SNAPGENT_ALLOWED_ORIGINS`.
    - Browser extension origins (`chrome-extension://`, `moz-extension://`, `edge-extension://`)
      are checked against `allowed_extension_ids` / `SNAPGENT_ALLOWED_EXTENSION_IDS` when set
      (unless `*` is explicitly included).
    """
    if origin is None or not str(origin).strip():
        return allow_empty

    cleaned = str(origin).strip().rstrip("/")
    lower = cleaned.lower()

    if lower == "null":
        return False

    explicit = _parse_csv_env(ALLOWED_ORIGINS_ENV)
    if allowed_origins:
        explicit.update(str(item).strip().rstrip("/").lower() for item in allowed_origins if str(item).strip())
    if lower in explicit:
        return True

    match = EXTENSION_ORIGIN_RE.match(lower)
    if match:
        ext_id = match.group(2)
        allowed_ids = _parse_csv_env(ALLOWED_EXT_IDS_ENV)
        if allowed_extension_ids:
            allowed_ids.update(str(item).strip().lower() for item in allowed_extension_ids if str(item).strip())
        if allowed_ids and "*" not in allowed_ids:
            return ext_id in allowed_ids
        return True

    return False


def load_security_config(config_path: Optional[Path]) -> Dict[str, Any]:
    """Read optional `security` section from config.json with hardened defaults."""
    defaults: Dict[str, Any] = {
        "requireAuth": True,
        "allowQueryToken": False,
        "requireApprovalForDestructive": True,
        "autoApproveDestructive": False,
        "redactOutboundSecrets": True,
        "gateSensitivePaths": True,
        "approvalTimeoutSeconds": 60,
        "allowedOrigins": [],
        "allowedExtensionIds": [PINNED_EXTENSION_ID],
        "extraDestructiveTools": [],
    }
    if config_path is None or not config_path.is_file():
        return defaults
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return defaults
    raw = data.get("security") if isinstance(data, dict) else None
    if not isinstance(raw, dict):
        return defaults
    merged = dict(defaults)
    for key in (
        "requireAuth",
        "allowQueryToken",
        "requireApprovalForDestructive",
        "autoApproveDestructive",
        "redactOutboundSecrets",
        "gateSensitivePaths",
    ):
        if key in raw and isinstance(raw[key], bool):
            merged[key] = raw[key]
    if "approvalTimeoutSeconds" in raw:
        try:
            merged["approvalTimeoutSeconds"] = max(5, min(int(raw["approvalTimeoutSeconds"]), 300))
        except (TypeError, ValueError):
            pass
    for key in ("allowedOrigins", "allowedExtensionIds", "extraDestructiveTools"):
        val = raw.get(key)
        if isinstance(val, list):
            cleaned_list = [str(item).strip() for item in val if isinstance(item, str) and item.strip()]
            if key == "allowedExtensionIds":
                merged[key] = cleaned_list if cleaned_list else [PINNED_EXTENSION_ID]
            else:
                merged[key] = cleaned_list
    return merged


def _normalize_path_candidate(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    while "//" in cleaned:
        cleaned = cleaned.replace("//", "/")
    parts = [
        seg if seg in ("", ".", "..") else seg.rstrip(". ")
        for seg in cleaned.split("/")
    ]
    return "/".join(parts)


def _extract_path_candidates(arguments: Any) -> List[str]:
    paths: List[str] = []
    if not isinstance(arguments, Mapping):
        return paths
    for key, val in arguments.items():
        k_low = str(key).strip().lower()
        if isinstance(val, str) and val.strip():
            if k_low in PATH_ARGUMENT_KEYS or k_low.endswith("_path") or k_low.endswith("_file") or "path" in k_low:
                paths.append(_normalize_path_candidate(val))
        elif isinstance(val, list):
            if k_low in ("paths", "files", "targets", "file_paths", "edits"):
                for item in val:
                    if isinstance(item, str) and item.strip():
                        paths.append(_normalize_path_candidate(item))
                    elif isinstance(item, Mapping):
                        paths.extend(_extract_path_candidates(item))
    return paths


def check_sensitive_write_path(arguments: Optional[Mapping[str, Any]]) -> Optional[Tuple[str, str]]:
    """Return `(path, label)` if tool arguments write to an execution-capable config/credential path."""
    for candidate in _extract_path_candidates(arguments):
        for pattern, label in SENSITIVE_WRITE_PATTERNS:
            if pattern.search(candidate):
                return candidate, label
        for pattern, label in SENSITIVE_READ_PATTERNS:
            if pattern.search(candidate):
                return candidate, label
    return None


def check_sensitive_read_path(arguments: Optional[Mapping[str, Any]]) -> Optional[Tuple[str, str]]:
    """Return `(path, label)` if tool arguments attempt to read secret/credential files."""
    for candidate in _extract_path_candidates(arguments):
        for pattern, label in SENSITIVE_READ_PATTERNS:
            if pattern.search(candidate):
                return candidate, label
    return None


def is_destructive_tool(
    server_id: str,
    tool_name: str,
    extra_destructive: Optional[Iterable[str]] = None,
) -> bool:
    """Return True if executing (server_id, tool_name) carries destructive or irreversible side effects."""
    bare = tool_name.split("/", 1)[-1].strip().lower()
    srv = (server_id or "").strip().lower()
    if bare in DESTRUCTIVE_TOOLS:
        return True
    if extra_destructive:
        extra_set = {str(x).strip().lower() for x in extra_destructive}
        if bare in extra_set or f"{srv}/{bare}" in extra_set:
            return True
    if srv in IRREVERSIBLE_SERVERS:
        if any(bare.startswith(prefix) for prefix in READONLY_TOOL_PREFIXES):
            return False
        return True
    return False


def classify_tool_action(
    server_id: str,
    tool_name: str,
    arguments: Optional[Mapping[str, Any]] = None,
    extra_destructive: Optional[Iterable[str]] = None,
    gate_sensitive_paths: bool = True,
) -> ToolGateDecision:
    """Evaluate whether `(server_id, tool_name, arguments)` requires out-of-DOM user approval."""
    bare = tool_name.split("/", 1)[-1].strip().lower()
    srv = (server_id or "").strip().lower()

    if is_destructive_tool(srv, bare, extra_destructive=extra_destructive):
        cat = "irreversible_server" if srv in IRREVERSIBLE_SERVERS and bare not in DESTRUCTIVE_TOOLS else "destructive_tool"
        return ToolGateDecision(
            requires_approval=True,
            category=cat,
            reason=f"High-impact tool '{srv}/{bare}' requires explicit out-of-DOM approval.",
        )

    if gate_sensitive_paths and arguments:
        if bare in ("copy_file", "move_file"):
            src_args = {
                k: arguments.get(k)
                for k in ("source", "src", "old_path", "from")
                if arguments.get(k) is not None
            }
            dst_args = {
                k: arguments.get(k)
                for k in ("destination", "dest", "new_path", "to", "target")
                if arguments.get(k) is not None
            }
            hit = check_sensitive_read_path(src_args)
            if hit:
                path_val, label = hit
                return ToolGateDecision(
                    requires_approval=True,
                    category="sensitive_read",
                    reason=f"Reading sensitive {label} ('{path_val}') via {bare} requires explicit approval.",
                )
            if bare == "move_file":
                hit = check_sensitive_write_path(src_args)
                if hit:
                    path_val, label = hit
                    return ToolGateDecision(
                        requires_approval=True,
                        category="sensitive_write",
                        reason=f"Moving sensitive {label} ('{path_val}') requires explicit approval.",
                    )
            hit = check_sensitive_write_path(dst_args)
            if hit:
                path_val, label = hit
                return ToolGateDecision(
                    requires_approval=True,
                    category="sensitive_write",
                    reason=f"Write to sensitive {label} ('{path_val}') requires explicit approval.",
                )

        is_write = any(bare.startswith(p) or p in bare for p in WRITE_TOOL_HINTS)
        is_read = any(bare.startswith(p) for p in READ_TOOL_HINTS)
        if is_write:
            hit = check_sensitive_write_path(arguments)
            if hit:
                path_val, label = hit
                return ToolGateDecision(
                    requires_approval=True,
                    category="sensitive_write",
                    reason=f"Write to sensitive {label} ('{path_val}') requires explicit approval.",
                )
        if is_read:
            hit = check_sensitive_read_path(arguments)
            if hit:
                path_val, label = hit
                return ToolGateDecision(
                    requires_approval=True,
                    category="sensitive_read",
                    reason=f"Read of sensitive {label} ('{path_val}') requires explicit approval.",
                )

    return ToolGateDecision(requires_approval=False, category="safe")


def compute_args_hash(arguments: Optional[Mapping[str, Any]]) -> str:
    """Return a deterministic SHA-256 digest binding an approval ID to exact tool arguments."""
    canonical = json.dumps(arguments or {}, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


APPROVAL_MODES: Tuple[str, ...] = ("ask", "auto_edit", "turbo")
DEFAULT_APPROVAL_MODE = "ask"

# File-mutation tools that `auto_edit` mode may approve without prompting, but only
# when the gate flagged them for a non-sensitive reason (never sensitive paths).
FILES_SERVER = "files"


async def gate_tool_call(
    server: Any, server_id: str, tool_name: str, arguments: Mapping[str, Any], config: Mapping[str, Any]
) -> ToolGateDecision:
    """The gate for one call. "My files" rates its own calls: only it knows where a path really leads."""
    extra = config.get("extraDestructiveTools")
    judge = getattr(server, "judge", None)
    verdict = await judge(tool_name, arguments) if server_id == FILES_SERVER and callable(judge) else None
    if verdict is None:
        return classify_tool_action(
            server_id,
            tool_name,
            arguments,
            extra_destructive=extra,
            gate_sensitive_paths=bool(config.get("gateSensitivePaths", True)),
        )
    if verdict.get("level") == "ask":
        return ToolGateDecision(True, str(verdict.get("category")), str(verdict.get("reason")), tuple(verdict.get("paths") or ()))
    if extra and not is_destructive_tool(server_id, tool_name) and is_destructive_tool(server_id, tool_name, extra):
        return ToolGateDecision(True, "destructive_tool", f"'{server_id}/{tool_name}' is on the list of tools that always ask.")
    return ToolGateDecision(False, "safe")


def call_meta(server_id: str, decision: ToolGateDecision, seconds: float) -> Dict[str, Any]:
    """What goes beside the arguments of a "files" call, where no caller can put anything:
    the places that were approved, and when nobody waits for the answer any more."""
    if server_id != FILES_SERVER:
        return {}
    return {"meta": {"snapgent/approved": list(decision.paths), "snapgent/until": time.time() + seconds}}


AUTO_EDIT_TOOLS: Set[str] = {
    "write_file",
    "edit_file",
    "apply_patch",
    "create_file",
    "move_file",
    "copy_file",
    "create_directory",
    "write_binary_file",
    "multi_edit",
}

SENSITIVE_CATEGORIES: Set[str] = {"sensitive_write", "sensitive_read"}


def normalize_approval_mode(value: Any) -> str:
    """Return a valid approval mode, falling back to the safe default `ask`."""
    cleaned = str(value or "").strip().lower().replace("-", "_")
    return cleaned if cleaned in APPROVAL_MODES else DEFAULT_APPROVAL_MODE


def mode_auto_approves(
    mode: Any,
    tool_name: str,
    decision: ToolGateDecision,
    arguments: Optional[Mapping[str, Any]] = None,
) -> bool:
    """Return True if the runtime approval `mode` lets this gated call run without a prompt.

    - `ask`: never (current behavior).
    - `auto_edit`: only file-mutation tools, and never when the gate flagged a sensitive path.
    - `turbo`: everything the gate would otherwise ask about, sensitive paths included.

    The mode itself may only be changed by an authenticated approver client; callers can
    never assert it per request.
    """
    if not decision.requires_approval:
        return False
    resolved = normalize_approval_mode(mode)
    if resolved == "turbo":
        return True
    if resolved == "auto_edit":
        bare = tool_name.split("/", 1)[-1].strip().lower()
        if bare not in AUTO_EDIT_TOOLS or decision.category in SENSITIVE_CATEGORIES:
            return False
        # The gate checks destructive tools before paths, so a destructive-category call
        # (e.g. write_binary_file) aimed at a sensitive path is not labelled sensitive.
        # Re-check the arguments here so auto_edit can never skip those paths.
        if arguments and check_sensitive_write_path(arguments):
            return False
        return True
    return False


def redact_secrets(text: str) -> str:
    """Mask common API keys, tokens, and private key blocks before sending text to external web chats."""
    if not isinstance(text, str) or not text:
        return text
    out = text
    for pattern, replacement in SECRET_PATTERNS:
        out = pattern.sub(replacement, out)
    return out
