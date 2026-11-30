package dev.snapgent.remote

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Known-answer vectors shared with test_remote.py (KAT). Any mismatch breaks interop with Windows. */
class ProtocolTest {
    private val kPw = "ad9530d633327c36da71ab82782ceb340700232b4c7355505c297647b0c572d2"
    private val th = "9f8763482a50b0302add5535c7ea5a5eacd80501ce4f01a011c204a5aae9c13b"
    private val okm = "7c2453cfd60c9fc0984a33d3703ca247112a7161bc837f8ee4dc50e740742dbb" +
        "7ab838c338d17f7644d66a165135bdceb18af66b94f6e25aef89384829dd50a7" +
        "d7e8da4623ef39b66a52f1baf8e719db6dd0e6de7324d0bfd23c5c2f3a394f05"
    private val macD = "279e508015299fd86b83d62d50c638def192b9032197bec3bd2d0065221c3fcd"
    private val frame1 = "010000000000000001eb0cf66675f27bd8d883e818172cc92c8d78339f2c0948a30b48ab54ed6b8923521adf378e3f98cb6380"

    private fun bytes(n: Int, v: Int) = ByteArray(n) { v.toByte() }

    @Test
    fun passwordKeyMatchesPython() {
        assertEquals(kPw, Protocol.hex(Protocol.derivePasswordKey("abcd2345", "123456789")))
        assertEquals(kPw, Protocol.hex(Protocol.derivePasswordKey(" ABCD 2345 ", "123456789")))
    }

    @Test
    fun transcriptKeysMacAndFrameMatchPython() {
        val t = Protocol.transcriptHash("123456789", "pw", "",
            byteArrayOf(4) + bytes(64, 0x11), bytes(16, 0x22), byteArrayOf(4) + bytes(64, 0x33), bytes(16, 0x44))
        assertEquals(th, Protocol.hex(t))
        val (kc, k1, k2) = Protocol.deriveSessionKeys(bytes(32, 0x55), Protocol.unhex(kPw), t)
        assertEquals(okm, Protocol.hex(kc + k1 + k2))
        assertEquals(macD, Protocol.hex(Protocol.confirmMac(kc, 'D', t)))
        // Controller-direction cipher, counter 1, compact JSON exactly as Python's json.dumps(separators=(",", ":")).
        val c = FrameCipher(k1, k2, Protocol.DIR_C2D, Protocol.DIR_D2C)
        assertEquals(frame1, Protocol.hex(c.seal("{\"id\":1,\"m\":\"ping\",\"p\":{}}".toByteArray())))
    }

    @Test
    fun keyIdMatchesPython() {
        assertEquals("630dcd2966c43366", Protocol.keyIdFor(ByteArray(32) { it.toByte() }))
    }

    /** Plays the controller with the same primitives and checks the device side end to end. */
    @Test
    fun handshakeRoundTripPasswordAndKey() {
        for (mode in listOf("pw", "key")) {
            val key = ByteArray(32) { (it * 7).toByte() }
            val kid = Protocol.keyIdFor(key)
            val dev = DeviceHandshake("123456789", "abcd2345", mapOf(kid to key))
            val eph = Protocol.EphemeralKey()
            val nC = Protocol.randomBytes(16)
            val hs2 = dev.respond(1, mode, if (mode == "key") kid else "", Protocol.b64e(eph.publicBytes), Protocol.b64e(nC))
            val pubD = Protocol.b64d(hs2.pub)
            val t = Protocol.transcriptHash("123456789", mode, if (mode == "key") kid else "", eph.publicBytes, nC, pubD,
                Protocol.b64d(hs2.nonce))
            val auth = if (mode == "pw") Protocol.derivePasswordKey("abcd2345", "123456789") else key
            val (kc, kC2d, kD2c) = Protocol.deriveSessionKeys(eph.agree(pubD), auth, t)
            assertArrayEquals(Protocol.confirmMac(kc, 'D', t), Protocol.b64d(hs2.mac))
            val devCipher = dev.verify(Protocol.b64e(Protocol.confirmMac(kc, 'C', t)))
            val ctl = FrameCipher(kC2d, kD2c, Protocol.DIR_C2D, Protocol.DIR_D2C)
            assertEquals("hi ✓", String(devCipher.open(ctl.seal("hi ✓".toByteArray())), Charsets.UTF_8))
            assertEquals("ok", String(ctl.open(devCipher.seal("ok".toByteArray())), Charsets.UTF_8))
        }
    }

    @Test
    fun wrongConfirmationAndUnknownKeyAreRejected() {
        val dev = DeviceHandshake("123456789", "abcd2345", emptyMap())
        val eph = Protocol.EphemeralKey()
        dev.respond(1, "pw", "", Protocol.b64e(eph.publicBytes), Protocol.b64e(Protocol.randomBytes(16)))
        try {
            dev.verify(Protocol.b64e(ByteArray(32)))
            fail("forged confirmation accepted")
        } catch (e: ProtocolException) {
            assertTrue(e.message!!.contains("wrong password"))
        }
        try {
            DeviceHandshake("123456789", "x", emptyMap())
                .respond(1, "key", "deadbeefdeadbeef", Protocol.b64e(eph.publicBytes), Protocol.b64e(Protocol.randomBytes(16)))
            fail("unknown key accepted")
        } catch (e: ProtocolException) {
            assertEquals("unknown pairing key", e.message)
        }
    }

    @Test
    fun invalidCurvePointIsRejected() {
        val bad = byteArrayOf(4) + bytes(64, 0x01)
        try {
            Protocol.EphemeralKey().agree(bad)
            fail("off-curve point accepted")
        } catch (e: ProtocolException) {
            assertTrue(e.message!!.contains("not on P-256"))
        }
    }

    @Test
    fun replayedAndTamperedFramesAreRejected() {
        val a = FrameCipher(bytes(32, 1), bytes(32, 2), Protocol.DIR_C2D, Protocol.DIR_D2C)
        val b = FrameCipher(bytes(32, 2), bytes(32, 1), Protocol.DIR_D2C, Protocol.DIR_C2D)
        val f = a.seal("x".toByteArray())
        b.open(f)
        try { b.open(f); fail("replay accepted") } catch (e: ProtocolException) {}
        val t = a.seal("y".toByteArray()).also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }
        try { b.open(t); fail("tampered frame accepted") } catch (e: ProtocolException) {}
    }

    @Test
    fun identities() {
        assertTrue(Regex("^[1-9]\\d{8}$").matches(Protocol.newDeviceId()))
        val pw = Protocol.newPassword()
        assertEquals(8, pw.length)
        assertFalse(pw.any { it !in Protocol.PASSWORD_ALPHABET })
    }
}
