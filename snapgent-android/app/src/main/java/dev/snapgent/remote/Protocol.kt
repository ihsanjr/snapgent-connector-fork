// SPDX-License-Identifier: GPL-3.0-or-later
// Snapgent Remote protocol v1, device side. Mirrors remote_protocol.py byte for byte;
// ProtocolTest.kt pins the shared known-answer vectors.
package dev.snapgent.remote

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECFieldFp
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

class ProtocolException(message: String) : Exception(message)

object Protocol {
    const val VERSION = 1
    val LABEL: ByteArray = "snapgent-remote/v1".toByteArray(Charsets.US_ASCII)
    const val PBKDF2_ITERATIONS = 100_000
    const val PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
    const val PASSWORD_LENGTH = 8
    const val FRAME_DATA: Byte = 0x01
    val DIR_C2D = byteArrayOf('C'.code.toByte(), '2'.code.toByte(), 'D'.code.toByte(), 0)
    val DIR_D2C = byteArrayOf('D'.code.toByte(), '2'.code.toByte(), 'C'.code.toByte(), 0)

    private val random = SecureRandom()

    fun b64e(raw: ByteArray): String = Base64.getEncoder().encodeToString(raw)

    fun b64d(text: String): ByteArray = try {
        Base64.getDecoder().decode(text)
    } catch (e: IllegalArgumentException) {
        throw ProtocolException("malformed base64 field")
    }

    fun randomBytes(n: Int): ByteArray = ByteArray(n).also { random.nextBytes(it) }

    fun newDeviceId(): String = (100_000_000 + random.nextInt(900_000_000)).toString()

    fun newPassword(): String = buildString {
        repeat(PASSWORD_LENGTH) { append(PASSWORD_ALPHABET[random.nextInt(PASSWORD_ALPHABET.length)]) }
    }

    fun normalizePassword(value: String): String = value.filterNot { it.isWhitespace() }.lowercase()

    fun derivePasswordKey(password: String, deviceId: String): ByteArray {
        val salt = LABEL + "/".toByteArray() + deviceId.toByteArray(Charsets.US_ASCII)
        val spec = PBEKeySpec(normalizePassword(password).toCharArray(), salt, PBKDF2_ITERATIONS, 256)
        return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
    }

    fun keyIdFor(key: ByteArray): String = hex(sha256(key)).substring(0, 16)

    fun transcriptHash(
        deviceId: String, mode: String, kid: String,
        pubC: ByteArray, nC: ByteArray, pubD: ByteArray, nD: ByteArray,
    ): ByteArray {
        val md = MessageDigest.getInstance("SHA-256")
        for (part in listOf(LABEL, deviceId.toByteArray(Charsets.US_ASCII), mode.toByteArray(Charsets.US_ASCII),
            kid.toByteArray(Charsets.US_ASCII), pubC, nC, pubD, nD)) {
            md.update(ByteBuffer.allocate(4).putInt(part.size).array())
            md.update(part)
        }
        return md.digest()
    }

    fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        for (p in parts) mac.update(p)
        return mac.doFinal()
    }

    /** HKDF-SHA256 (RFC 5869). */
    fun hkdf(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val prk = hmac(salt, ikm)
        val out = ByteArrayOutputStream()
        var t = ByteArray(0)
        var counter = 1
        while (out.size() < length) {
            t = hmac(prk, t, info, byteArrayOf(counter.toByte()))
            out.write(t)
            counter++
        }
        return out.toByteArray().copyOf(length)
    }

    /** k_confirm, k_c2d, k_d2c */
    fun deriveSessionKeys(shared: ByteArray, authKey: ByteArray, th: ByteArray): Triple<ByteArray, ByteArray, ByteArray> {
        val okm = hkdf(shared, authKey, LABEL + "/keys".toByteArray() + th, 96)
        return Triple(okm.copyOfRange(0, 32), okm.copyOfRange(32, 64), okm.copyOfRange(64, 96))
    }

    fun confirmMac(kConfirm: ByteArray, side: Char, th: ByteArray): ByteArray =
        hmac(kConfirm, byteArrayOf(side.code.toByte()), th)

    fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

    fun hex(data: ByteArray): String = data.joinToString("") { "%02x".format(it) }

    fun unhex(text: String): ByteArray = ByteArray(text.length / 2) { i ->
        text.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }

    fun constantTimeEquals(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

    // ── P-256 ECDH ──────────────────────────────────────────────────────────
    class EphemeralKey {
        private val pair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"), random)
        }.generateKeyPair()
        val params: ECParameterSpec = (pair.public as ECPublicKey).params
        val publicBytes: ByteArray = encodePoint((pair.public as ECPublicKey).w)

        fun agree(peerPublic: ByteArray): ByteArray {
            val point = decodePoint(peerPublic, params)
            val peerKey = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(point, params))
            val ka = KeyAgreement.getInstance("ECDH")
            ka.init(pair.private)
            ka.doPhase(peerKey, true)
            return ka.generateSecret()
        }
    }

    private fun fixed32(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        return when {
            raw.size == 32 -> raw
            raw.size == 33 && raw[0] == 0.toByte() -> raw.copyOfRange(1, 33)
            raw.size < 32 -> ByteArray(32 - raw.size) + raw
            else -> throw ProtocolException("coordinate too large")
        }
    }

    fun encodePoint(w: ECPoint): ByteArray = byteArrayOf(0x04) + fixed32(w.affineX) + fixed32(w.affineY)

    fun decodePoint(raw: ByteArray, params: ECParameterSpec): ECPoint {
        if (raw.size != 65 || raw[0] != 0x04.toByte()) throw ProtocolException("peer public key is not an uncompressed P-256 point")
        val x = BigInteger(1, raw.copyOfRange(1, 33))
        val y = BigInteger(1, raw.copyOfRange(33, 65))
        val curve = params.curve
        val p = (curve.field as ECFieldFp).p
        if (x >= p || y >= p) throw ProtocolException("peer public key is not on P-256")
        // y^2 == x^3 + a*x + b (mod p): reject invalid-curve points.
        val lhs = y.modPow(BigInteger.valueOf(2), p)
        val rhs = x.modPow(BigInteger.valueOf(3), p).add(curve.a.multiply(x)).add(curve.b).mod(p)
        if (lhs != rhs) throw ProtocolException("peer public key is not on P-256")
        return ECPoint(x, y)
    }
}

/** AES-256-GCM with per-direction keys and strictly increasing counters. */
class FrameCipher(sendKey: ByteArray, recvKey: ByteArray, private val sendDir: ByteArray, private val recvDir: ByteArray) {
    private val sendKey = SecretKeySpec(sendKey, "AES")
    private val recvKey = SecretKeySpec(recvKey, "AES")
    private var sendCtr = 0L
    private var recvCtr = 0L

    @Synchronized
    fun seal(plaintext: ByteArray): ByteArray {
        sendCtr += 1
        val header = ByteBuffer.allocate(9).put(Protocol.FRAME_DATA).putLong(sendCtr).array()
        val nonce = sendDir + ByteBuffer.allocate(8).putLong(sendCtr).array()
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, sendKey, GCMParameterSpec(128, nonce))
        c.updateAAD(header)
        return header + c.doFinal(plaintext)
    }

    @Synchronized
    fun open(frame: ByteArray): ByteArray {
        if (frame.size < 9 + 16 || frame[0] != Protocol.FRAME_DATA) throw ProtocolException("bad frame header")
        val header = frame.copyOfRange(0, 9)
        val ctr = ByteBuffer.wrap(frame, 1, 8).long
        if (ctr <= recvCtr) throw ProtocolException("replayed or reordered frame")
        val nonce = recvDir + ByteBuffer.allocate(8).putLong(ctr).array()
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, recvKey, GCMParameterSpec(128, nonce))
        c.updateAAD(header)
        val body = try {
            c.doFinal(frame, 9, frame.size - 9)
        } catch (e: Exception) {
            throw ProtocolException("frame failed authentication")
        }
        recvCtr = ctr
        return body
    }
}

/** Result of answering hs1: the hs2 fields, plus what is needed to check hs3. */
class DeviceHandshake(private val deviceId: String, private val password: String, private val trusted: Map<String, ByteArray>) {
    var mode = ""
        private set
    private var kConfirm = ByteArray(0)
    private var th = ByteArray(0)
    private var cipher: FrameCipher? = null

    data class Hs2(val pub: String, val nonce: String, val mac: String)

    /** Throws ProtocolException with a message safe to send back as hs_fail. */
    fun respond(version: Int, mode: String, kid: String, pubC64: String, nC64: String): Hs2 {
        if (version != Protocol.VERSION) throw ProtocolException("unsupported protocol version")
        val auth = when {
            mode == "pw" -> Protocol.derivePasswordKey(password, deviceId)
            mode == "key" && trusted.containsKey(kid) -> trusted.getValue(kid)
            else -> throw ProtocolException("unknown pairing key")
        }
        val usedKid = if (mode == "key") kid else ""
        val pubC = Protocol.b64d(pubC64)
        val nC = Protocol.b64d(nC64)
        if (nC.size != 16) throw ProtocolException("bad controller nonce")
        val eph = Protocol.EphemeralKey()
        val nD = Protocol.randomBytes(16)
        val shared = eph.agree(pubC)
        this.mode = mode
        th = Protocol.transcriptHash(deviceId, mode, usedKid, pubC, nC, eph.publicBytes, nD)
        val (kc, kC2d, kD2c) = Protocol.deriveSessionKeys(shared, auth, th)
        kConfirm = kc
        cipher = FrameCipher(kD2c, kC2d, Protocol.DIR_D2C, Protocol.DIR_C2D)
        return Hs2(Protocol.b64e(eph.publicBytes), Protocol.b64e(nD), Protocol.b64e(Protocol.confirmMac(kConfirm, 'D', th)))
    }

    fun verify(mac64: String): FrameCipher {
        val c = cipher ?: throw ProtocolException("unexpected handshake message")
        if (!Protocol.constantTimeEquals(Protocol.b64d(mac64), Protocol.confirmMac(kConfirm, 'C', th))) {
            throw ProtocolException("wrong password or pairing key")
        }
        return c
    }
}
