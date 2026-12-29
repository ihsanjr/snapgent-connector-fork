# SPDX-License-Identifier: GPL-3.0-or-later
"""Global Context Relay broker and task ledger for Sub-In Connect.

The extension's local handoff moves a task between provider tabs inside one
Chrome profile. This module moves the same task between *workers*: a worker is
one provider session inside one Chrome profile, keyed ``<profile_id>:<provider>``.

Routing policy is ``same_provider_first``: when the source worker runs out of
quota, another profile already signed into the same provider gets first pick
(a fresh account instead of a different model). Remaining providers follow the
user's handoff order. Each worker cools down independently, so a rate limit on
one profile's Claude does not park every profile's Claude.

The task ledger persists handoff tasks as JSON with a TTL. It is intentionally
plain data; the bridge owns all I/O and locks.
"""

from __future__ import annotations

import json
import os
import secrets
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

PROVIDER_ORDER = [
    "claude", "chatgpt", "gemini", "deepseek", "qwen", "kimi",
    "glm", "grok", "mistral", "meta", "arena", "aimode",
]

COOLDOWN_MS = 60_000
RATE_LIMIT_COOLDOWN_MS = 120_000
CAPTCHA_COOLDOWN_MS = 180_000
DEFAULT_TASK_TTL_MS = 24 * 60 * 60 * 1000
MAX_LEDGER_ENTRIES = 200
MAX_PACKET_CHARS = 60_000

ROUTING_SAME_PROVIDER_FIRST = "same_provider_first"


def worker_id(profile_id: str, provider: str) -> str:
    return f"{str(profile_id or 'default').strip()}:{str(provider or '').strip().lower()}"


def cooldown_ms_for_reason(reason: str) -> int:
    text = str(reason or "").lower()
    if any(tok in text for tok in ("429", "rate_limit", "rate limit", "usage_limit", "quota", "too many")):
        return RATE_LIMIT_COOLDOWN_MS
    if any(tok in text for tok in ("captcha", "blocked", "sorry")):
        return CAPTCHA_COOLDOWN_MS
    if text in ("manual", "cooldown_over"):
        return 0
    return COOLDOWN_MS


def normalize_provider(value: Any) -> str:
    return str(value or "").strip().lower()


def normalize_chain(values: Any) -> List[str]:
    if not isinstance(values, list):
        return []
    out: List[str] = []
    for item in values:
        prov = normalize_provider(item)
        if prov and prov not in out:
            out.append(prov)
    return out


class WorkerCooldowns:
    """Per-worker cooldowns keyed ``profile_id:provider``."""

    def __init__(self) -> None:
        self._entries: Dict[str, Dict[str, Any]] = {}

    def prune(self, now_ms: Optional[int] = None) -> None:
        now = now_ms if now_ms is not None else int(time.time() * 1000)
        for key, entry in list(self._entries.items()):
            if int(entry.get("until") or 0) <= now:
                self._entries.pop(key, None)

    def mark(
        self,
        profile_id: str,
        provider: str,
        reason: str,
        now_ms: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        pid = str(profile_id or "").strip()
        prov = normalize_provider(provider)
        if not pid or not prov:
            return None
        duration = cooldown_ms_for_reason(reason)
        key = worker_id(pid, prov)
        if duration <= 0:
            self._entries.pop(key, None)
            return None
        now = now_ms if now_ms is not None else int(time.time() * 1000)
        previous = self._entries.get(key) or {}
        entry = {
            "worker_id": key,
            "profile_id": pid,
            "provider": prov,
            "until": now + duration,
            "reason": str(reason or "failed"),
            "failures": int(previous.get("failures") or 0) + 1,
        }
        self._entries[key] = entry
        return entry

    def cooldown_until(self, profile_id: str, provider: str, now_ms: Optional[int] = None) -> int:
        now = now_ms if now_ms is not None else int(time.time() * 1000)
        key = worker_id(profile_id, provider)
        entry = self._entries.get(key)
        if not entry:
            return 0
        until = int(entry.get("until") or 0)
        if until <= now:
            self._entries.pop(key, None)
            return 0
        return until

    def clear(self, profile_id: Optional[str] = None, provider: Optional[str] = None) -> int:
        if not profile_id:
            count = len(self._entries)
            self._entries.clear()
            return count
        if provider:
            key = worker_id(profile_id, provider)
            return 1 if self._entries.pop(key, None) is not None else 0
        prefix = f"{str(profile_id).strip()}:"
        removed = 0
        for key in list(self._entries):
            if key.startswith(prefix):
                self._entries.pop(key, None)
                removed += 1
        return removed

    def snapshot(self, now_ms: Optional[int] = None) -> List[Dict[str, Any]]:
        self.prune(now_ms)
        return sorted(self._entries.values(), key=lambda e: (e["profile_id"], e["provider"]))

    def as_map(self, now_ms: Optional[int] = None) -> Dict[str, int]:
        return {e["worker_id"]: int(e["until"]) for e in self.snapshot(now_ms)}


def route_handoff(
    *,
    source_profile: str,
    from_provider: str,
    profiles: Iterable[Dict[str, Any]],
    cooldowns: Optional[Dict[str, int]] = None,
    chain: Optional[Iterable[str]] = None,
    order: Optional[Iterable[str]] = None,
    same_provider_first: bool = True,
    now_ms: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """Pick the next worker on another Chrome profile.

    ``profiles`` is an iterable of profile rows (profile_id, label, focused,
    client_id). Returns the chosen profile+provider or None when no other
    profile can take the task.
    """
    source = str(source_profile or "").strip()
    from_prov = normalize_provider(from_provider)
    chain_set = set(chain or [])
    cooling = cooldowns or {}
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    order_list = [normalize_provider(p) for p in (order or PROVIDER_ORDER) if normalize_provider(p)]
    if not order_list:
        order_list = PROVIDER_ORDER[:]

    candidates: List[Dict[str, Any]] = []
    seen_profiles = set()
    for row in profiles:
        if not isinstance(row, dict):
            continue
        pid = str(row.get("profile_id") or "").strip()
        if not pid or pid == source or pid in seen_profiles:
            continue
        seen_profiles.add(pid)
        candidates.append(row)
    if not candidates:
        return None
    candidates.sort(key=lambda r: (
        0 if r.get("focused") else 1,
        str(r.get("label") or r.get("profile_id") or "").lower(),
    ))

    def provider_candidates(row: Dict[str, Any]) -> List[str]:
        pid = str(row.get("profile_id") or "").strip()
        providers: List[str] = []
        if same_provider_first and from_prov:
            providers.append(from_prov)
        for prov in order_list:
            if prov not in providers:
                providers.append(prov)
        # A provider already tried in this chain goes last so a fresh profile
        # account for that provider is preferred over repeating a dead chain.
        providers.sort(key=lambda p: 1 if p in chain_set and p != from_prov else 0)
        return providers

    for row in candidates:
        pid = str(row.get("profile_id") or "").strip()
        for prov in provider_candidates(row):
            key = worker_id(pid, prov)
            if int(cooling.get(key) or 0) > now:
                continue
            return {
                "profile_id": pid,
                "label": str(row.get("label") or ""),
                "client_id": str(row.get("client_id") or ""),
                "provider": prov,
                "worker_id": key,
                "same_provider": bool(from_prov and prov == from_prov),
            }
    return None


class TaskLedger:
    """Persistent handoff task ledger with a TTL and bounded size."""

    def __init__(self, path: Path, ttl_ms: int = DEFAULT_TASK_TTL_MS) -> None:
        self.path = Path(path)
        self.ttl_ms = int(ttl_ms)
        self._entries: Dict[str, Dict[str, Any]] = {}
        self._loaded = False

    def _now(self) -> int:
        return int(time.time() * 1000)

    def load(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        try:
            raw = self.path.read_text(encoding="utf-8")
            data = json.loads(raw)
        except (OSError, ValueError):
            return
        tasks = data.get("tasks") if isinstance(data, dict) else data
        if isinstance(tasks, dict):
            for task_id, entry in tasks.items():
                if isinstance(entry, dict) and task_id:
                    self._entries[str(task_id)] = entry
        elif isinstance(tasks, list):
            for entry in tasks:
                if isinstance(entry, dict) and entry.get("task_id"):
                    self._entries[str(entry["task_id"])] = entry
        self.prune()

    def save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_name(self.path.name + ".tmp")
            payload = {"version": 1, "tasks": self._entries}
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.path)
        except OSError:
            pass

    def prune(self, now_ms: Optional[int] = None) -> None:
        self.load()
        now = now_ms if now_ms is not None else self._now()
        for task_id, entry in list(self._entries.items()):
            expires = int(entry.get("expires_at") or 0)
            if expires and expires <= now:
                self._entries.pop(task_id, None)
        if len(self._entries) > MAX_LEDGER_ENTRIES:
            ordered = sorted(self._entries.values(), key=lambda e: int(e.get("updated_at") or 0))
            for entry in ordered[: len(self._entries) - MAX_LEDGER_ENTRIES]:
                self._entries.pop(str(entry.get("task_id")), None)

    def create(
        self,
        *,
        worker_id_value: str,
        profile_id: str,
        provider: str,
        packet: str,
        goal: str = "",
        target: str = "",
        resolved_target: str = "",
        sdd: Optional[Dict[str, Any]] = None,
        targetMode: str = "",
        companion: Any = None,
        projectRoot: Any = None,
        chain: Optional[List[str]] = None,
        home: Optional[Dict[str, Any]] = None,
        hop: int = 1,
        reason: str = "",
        from_worker_id: str = "",
        from_provider: str = "",
        status: str = "dispatching",
    ) -> Dict[str, Any]:
        self.load()
        now = self._now()
        task_id = f"task_{secrets.token_hex(6)}"
        entry = {
            "task_id": task_id,
            "worker_id": str(worker_id_value),
            "profile_id": str(profile_id),
            "provider": normalize_provider(provider),
            "packet": str(packet)[:MAX_PACKET_CHARS],
            "goal": str(goal or "")[:4000],
            "target": str(target or ""),
            "resolved_target": str(resolved_target or "").strip()[:120],
            "sdd": dict(sdd) if isinstance(sdd, dict) else None,
            "chain": list(chain or []),
            "home": dict(home) if isinstance(home, dict) else None,
            "hop": int(hop),
            "reason": str(reason or ""),
            "from_worker_id": str(from_worker_id or ""),
            "from_provider": normalize_provider(from_provider),
            "status": str(status or "dispatching"),
            "created_at": now,
            "updated_at": now,
            "expires_at": now + self.ttl_ms,
        }
        if targetMode:
            entry["targetMode"] = str(targetMode).strip()[:40]
        if companion is not None and str(companion).strip():
            entry["companion"] = str(companion).strip()[:64]
        if projectRoot is not None and str(projectRoot).strip():
            entry["projectRoot"] = str(projectRoot).strip()[:512]
        self._entries[task_id] = entry
        self.prune(now)
        self.save()
        return entry

    def update(self, task_id: str, **fields: Any) -> Optional[Dict[str, Any]]:
        self.load()
        entry = self._entries.get(str(task_id))
        if not entry:
            return None
        allowed = {
            "status", "packet", "goal", "target", "resolved_target", "sdd",
            "targetMode", "companion", "projectRoot",
            "chain", "home", "hop", "reason", "worker_id", "profile_id",
            "provider", "from_worker_id", "from_provider",
        }
        for key, value in fields.items():
            if key in allowed and value is not None:
                if key == "packet":
                    value = str(value)[:MAX_PACKET_CHARS]
                elif key == "goal":
                    value = str(value)[:4000]
                elif key == "resolved_target":
                    value = str(value or "").strip()[:120]
                elif key == "sdd":
                    value = dict(value) if isinstance(value, dict) else None
                elif key == "targetMode":
                    value = str(value or "").strip()[:40]
                elif key == "companion":
                    value = str(value or "").strip()[:64]
                elif key == "projectRoot":
                    value = str(value or "").strip()[:512]
                elif key in ("provider", "from_provider"):
                    value = normalize_provider(value)
                elif key == "chain":
                    value = normalize_chain(value)
                entry[key] = value
        now = self._now()
        entry["updated_at"] = now
        entry["expires_at"] = now + self.ttl_ms
        self.prune(now)
        self.save()
        return entry

    def get(self, task_id: str) -> Optional[Dict[str, Any]]:
        self.load()
        self.prune()
        return self._entries.get(str(task_id))

    def list(self, status: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
        self.load()
        self.prune()
        rows = sorted(self._entries.values(), key=lambda e: int(e.get("updated_at") or 0), reverse=True)
        if status:
            rows = [r for r in rows if r.get("status") == status]
        return [dict(r) for r in rows[: max(1, int(limit))]]

    def remove(self, task_id: str) -> bool:
        self.load()
        removed = self._entries.pop(str(task_id), None) is not None
        if removed:
            self.save()
        return removed
