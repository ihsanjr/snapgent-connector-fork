# SPDX-License-Identifier: GPL-3.0-or-later
"""Snapgent Remote protocol v1: end-to-end encrypted control of a phone over a relay.

Three parties, RustDesk style:

* the **device** (the Android app) registers a 9-digit ID with a relay and shows a
  one-time password on its screen;
* the **controller** (Windows: ``android_mcp.py`` / ``snapgent_remote.py``) asks the
  relay for that ID;
* the **relay** (``snapgent_relay.py``) pairs the two sockets and forwards frames. It
  never sees keys or plaintext.

Handshake (JSON text frames, forwarded by the relay)::

    controller -> device  hs1 {mode, kid?, pub_c, n_c, name}
    device -> controller  hs2 {pub_d, n_d, mac_d}
    controller -> device  hs3 {mac_c}
    device -> controller  hs_ok | hs_fail

    th     = SHA256(len-prefixed: LABEL, id, mode, kid, pub_c, n_c, pub_d, n_d)
    shared = ECDH-P256(x coordinate)
    K_auth = PBKDF2-SHA256(password, "snapgent-remote/v1/" + id, 100000)   (mode "pw")
           | trusted pairing key                                          (mode "key")
    okm    = HKDF-SHA256(ikm=shared, salt=K_auth, info="snapgent-remote/v1/keys" + th, 96)
    k_confirm | k_c2d | k_d2c = okm
    mac_d  = HMAC(k_confirm, "D" + th),  mac_c = HMAC(k_confirm, "C" + th)

Data frames are binary: ``0x01 | counter (8 bytes BE) | AES-256-GCM(ct + tag)`` with
nonce ``"C2D\\0"|"D2C\\0" + counter`` and the 9-byte header as AAD. Counters start at 1
and must strictly increase. Inside sits JSON-RPC-lite:
``{"id": n, "m": method, "p": {...}}`` -> ``{"id": n, "ok": bool, "r": ..., "e": "..."}``.

A passive relay learns nothing. An actively malicious relay that swaps ECDH keys can
attempt an offline guess of the 8-character password (31^8 ~ 2^40, each guess costs
100k PBKDF2 rounds); pairing once and then using the trusted 256-bit key removes that.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import struct
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

PROTOCOL_VERSION = 1
LABEL = b"snapgent-remote/v1"
PBKDF2_ITERATIONS = 100_000
PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
PASSWORD_LENGTH = 8
FRAME_DATA = 0x01
DIR_C2D = b"C2D\x00"
DIR_D2C = b"D2C\x00"
MAX_FRAME_BYTES = 16 * 1024 * 1024
DEFAULT_RELAY_PORT = 21118


class ProtocolError(Exception):
    """Handshake or frame failure. The message is safe to show to the user."""


def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: str) -> bytes:
    try:
        return base64.b64decode(str(text).encode("ascii"), validate=True)
    except Exception as error:  # binascii.Error, UnicodeEncodeError
        raise ProtocolError("malformed base64 field") from error


# ── identities ──────────────────────────────────────────────────────────────
def new_device_id() -> str:
    return str(secrets.randbelow(900_000_000) + 100_000_000)


def new_password() -> str:
    return "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(PASSWORD_LENGTH))


def normalize_device_id(value: str) -> str:
    digits = "".join(ch for ch in str(value) if ch.isdigit())
    if len(digits) != 9:
        raise ProtocolError("device ID must have 9 digits")
    return digits


def normalize_password(value: str) -> str:
    return "".join(str(value).split()).lower()


def derive_password_key(password: str, device_id: str) -> bytes:
    return hashlib.pbkdf2_hmac(
        "sha256",
        normalize_password(password).encode("utf-8"),
        LABEL + b"/" + device_id.encode("ascii"),
        PBKDF2_ITERATIONS,
        32,
    )


def key_id_for(key: bytes) -> str:
    return hashlib.sha256(key).hexdigest()[:16]


def transcript_hash(device_id: str, mode: str, kid: str, pub_c: bytes, n_c: bytes, pub_d: bytes, n_d: bytes) -> bytes:
    h = hashlib.sha256()
    for part in (LABEL, device_id.encode("ascii"), mode.encode("ascii"), kid.encode("ascii"), pub_c, n_c, pub_d, n_d):
        h.update(struct.pack(">I", len(part)))
        h.update(part)
    return h.digest()


def derive_session_keys(shared: bytes, auth_key: bytes, th: bytes) -> Tuple[bytes, bytes, bytes]:
    okm = HKDF(algorithm=hashes.SHA256(), length=96, salt=auth_key, info=LABEL + b"/keys" + th).derive(shared)
    return okm[:32], okm[32:64], okm[64:96]


def confirm_mac(k_confirm: bytes, side: bytes, th: bytes) -> bytes:
    return hmac.new(k_confirm, side + th, hashlib.sha256).digest()


def _new_ec_key() -> Tuple[ec.EllipticCurvePrivateKey, bytes]:
    priv = ec.generate_private_key(ec.SECP256R1())
    pub = priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return priv, pub


def _ecdh(priv: ec.EllipticCurvePrivateKey, peer_pub: bytes) -> bytes:
    if len(peer_pub) != 65 or peer_pub[0] != 0x04:
        raise ProtocolError("peer public key is not an uncompressed P-256 point")
    try:
        peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), peer_pub)
    except ValueError as error:
        raise ProtocolError("peer public key is not on P-256") from error
    return priv.exchange(ec.ECDH(), peer)


# ── encrypted frames ────────────────────────────────────────────────────────
class FrameCipher:
    """AES-256-GCM with per-direction keys and strictly increasing counters."""

    def __init__(self, send_key: bytes, recv_key: bytes, send_dir: bytes, recv_dir: bytes) -> None:
        self._send = AESGCM(send_key)
        self._recv = AESGCM(recv_key)
        self._send_dir = send_dir
        self._recv_dir = recv_dir
        self._send_ctr = 0
        self._recv_ctr = 0

    def seal(self, payload: Dict[str, Any]) -> bytes:
        self._send_ctr += 1
        header = bytes([FRAME_DATA]) + struct.pack(">Q", self._send_ctr)
        nonce = self._send_dir + struct.pack(">Q", self._send_ctr)
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return header + self._send.encrypt(nonce, body, header)

    def open(self, frame: bytes) -> Dict[str, Any]:
        if len(frame) < 9 + 16 or frame[0] != FRAME_DATA:
            raise ProtocolError("bad frame header")
        if len(frame) > MAX_FRAME_BYTES:
            raise ProtocolError("frame too large")
        header = frame[:9]
        (ctr,) = struct.unpack(">Q", frame[1:9])
        if ctr <= self._recv_ctr:
            raise ProtocolError("replayed or reordered frame")
        nonce = self._recv_dir + struct.pack(">Q", ctr)
        try:
            body = self._recv.decrypt(nonce, frame[9:], header)
        except Exception as error:  # cryptography.exceptions.InvalidTag
            raise ProtocolError("frame failed authentication") from error
        self._recv_ctr = ctr
        try:
            data = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ProtocolError("frame is not JSON") from error
        if not isinstance(data, dict):
            raise ProtocolError("frame is not a JSON object")
        return data


# ── handshake, controller side ─────────────────────────────────────────────
@dataclass
class ControllerHandshake:
    device_id: str
    auth_key: bytes
    mode: str = "pw"  # "pw" or "key"
    kid: str = ""
    name: str = "snapgent"
    _priv: Any = field(default=None, repr=False)
    _pub: bytes = b""
    _nonce: bytes = b""
    _k_confirm: bytes = b""
    _th: bytes = b""
    _keys: Tuple[bytes, bytes] = (b"", b"")

    @classmethod
    def with_password(cls, device_id: str, password: str, name: str = "snapgent") -> "ControllerHandshake":
        did = normalize_device_id(device_id)
        return cls(device_id=did, auth_key=derive_password_key(password, did), mode="pw", name=name)

    @classmethod
    def with_key(cls, device_id: str, key: bytes, name: str = "snapgent") -> "ControllerHandshake":
        return cls(device_id=normalize_device_id(device_id), auth_key=key, mode="key", kid=key_id_for(key), name=name)

    def hello(self) -> Dict[str, Any]:
        self._priv, self._pub = _new_ec_key()
        self._nonce = secrets.token_bytes(16)
        msg: Dict[str, Any] = {"t": "hs1", "v": PROTOCOL_VERSION, "mode": self.mode, "pub": b64e(self._pub),
                               "n": b64e(self._nonce), "name": self.name[:64]}
        if self.mode == "key":
            msg["kid"] = self.kid
        return msg

    def finish(self, hs2: Dict[str, Any]) -> Tuple[Dict[str, Any], FrameCipher]:
        if hs2.get("t") != "hs2":
            raise ProtocolError(str(hs2.get("why") or "device refused the connection"))
        pub_d, n_d, mac_d = b64d(hs2.get("pub", "")), b64d(hs2.get("n", "")), b64d(hs2.get("mac", ""))
        if len(n_d) != 16:
            raise ProtocolError("bad device nonce")
        shared = _ecdh(self._priv, pub_d)
        self._th = transcript_hash(self.device_id, self.mode, self.kid, self._pub, self._nonce, pub_d, n_d)
        self._k_confirm, k_c2d, k_d2c = derive_session_keys(shared, self.auth_key, self._th)
        if not hmac.compare_digest(mac_d, confirm_mac(self._k_confirm, b"D", self._th)):
            raise ProtocolError("wrong password or pairing key")
        hs3 = {"t": "hs3", "mac": b64e(confirm_mac(self._k_confirm, b"C", self._th))}
        return hs3, FrameCipher(k_c2d, k_d2c, DIR_C2D, DIR_D2C)


# ── handshake, device side (reference implementation; the Android app mirrors it) ──
@dataclass
class DeviceHandshake:
    device_id: str
    password: str
    trusted: Dict[str, bytes] = field(default_factory=dict)  # kid -> key
    _k_confirm: bytes = b""
    _th: bytes = b""
    _cipher: Optional[FrameCipher] = None
    controller_name: str = ""
    mode: str = ""

    def respond(self, hs1: Dict[str, Any]) -> Dict[str, Any]:
        if hs1.get("t") != "hs1" or int(hs1.get("v", 0)) != PROTOCOL_VERSION:
            return {"t": "hs_fail", "why": "unsupported protocol version"}
        mode = str(hs1.get("mode", ""))
        kid = str(hs1.get("kid", "")) if mode == "key" else ""
        if mode == "pw":
            auth = derive_password_key(self.password, self.device_id)
        elif mode == "key" and kid in self.trusted:
            auth = self.trusted[kid]
        else:
            return {"t": "hs_fail", "why": "unknown pairing key"}
        try:
            pub_c, n_c = b64d(hs1.get("pub", "")), b64d(hs1.get("n", ""))
            if len(n_c) != 16:
                raise ProtocolError("bad controller nonce")
            priv, pub_d = _new_ec_key()
            n_d = secrets.token_bytes(16)
            shared = _ecdh(priv, pub_c)
        except ProtocolError as error:
            return {"t": "hs_fail", "why": str(error)}
        self.mode = mode
        self.controller_name = str(hs1.get("name", ""))[:64]
        self._th = transcript_hash(self.device_id, mode, kid, pub_c, n_c, pub_d, n_d)
        self._k_confirm, k_c2d, k_d2c = derive_session_keys(shared, auth, self._th)
        self._cipher = FrameCipher(k_d2c, k_c2d, DIR_D2C, DIR_C2D)
        return {"t": "hs2", "pub": b64e(pub_d), "n": b64e(n_d), "mac": b64e(confirm_mac(self._k_confirm, b"D", self._th))}

    def verify(self, hs3: Dict[str, Any]) -> FrameCipher:
        if hs3.get("t") != "hs3" or self._cipher is None:
            raise ProtocolError("unexpected handshake message")
        if not hmac.compare_digest(b64d(hs3.get("mac", "")), confirm_mac(self._k_confirm, b"C", self._th)):
            raise ProtocolError("wrong password or pairing key")
        return self._cipher


# ── trusted devices store (controller side) ────────────────────────────────
def trusted_store_path() -> Path:
    raw = os.environ.get("SNAPGENT_REMOTE_STORE", "").strip()
    return Path(raw).expanduser() if raw else Path.home() / ".snapgent" / "remote-devices.json"


def load_trusted() -> Dict[str, Dict[str, Any]]:
    path = trusted_store_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def save_trusted(entries: Dict[str, Dict[str, Any]]) -> Path:
    path = trusted_store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(entries, indent=2), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)
    return path


def remember_device(device_id: str, key: bytes, relay: str, relay_key: str = "", name: str = "") -> Path:
    entries = load_trusted()
    entries[normalize_device_id(device_id)] = {
        "kid": key_id_for(key),
        "key": b64e(key),
        "relay": relay,
        "relay_key": relay_key,
        "name": name,
        "paired_at": int(time.time()),
    }
    return save_trusted(entries)


def forget_device(device_id: str) -> bool:
    entries = load_trusted()
    removed = entries.pop(normalize_device_id(device_id), None) is not None
    if removed:
        save_trusted(entries)
    return removed
