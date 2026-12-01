package org.larkspur.hwsec

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayOutputStream

/** Builds attestation records by hand so the parser is checked byte by byte. */
class AttestationTest {

    private fun len(n: Int): ByteArray = when {
        n < 0x80 -> byteArrayOf(n.toByte())
        n < 0x100 -> byteArrayOf(0x81.toByte(), n.toByte())
        else -> byteArrayOf(0x82.toByte(), (n shr 8).toByte(), n.toByte())
    }

    private fun tlv(tag: ByteArray, body: ByteArray) =
        ByteArrayOutputStream().apply { write(tag); write(len(body.size)); write(body) }.toByteArray()

    private fun seq(vararg parts: ByteArray) = tlv(byteArrayOf(0x30), parts.fold(ByteArray(0)) { a, b -> a + b })
    private fun int(v: Int) = tlv(byteArrayOf(0x02), if (v < 0x80) byteArrayOf(v.toByte()) else byteArrayOf((v shr 24).toByte(), (v shr 16).toByte(), (v shr 8).toByte(), v.toByte()))
    private fun enum(v: Int) = tlv(byteArrayOf(0x0A), byteArrayOf(v.toByte()))
    private fun octets(b: ByteArray) = tlv(byteArrayOf(0x04), b)
    private fun bool(b: Boolean) = tlv(byteArrayOf(0x01), byteArrayOf(if (b) 0xFF.toByte() else 0))

    /** Explicit context tag with a multi-byte tag number, e.g. [704]. */
    private fun ctx(tag: Int, inner: ByteArray): ByteArray {
        val hi = byteArrayOf(0xBF.toByte(), (0x80 or (tag shr 7)).toByte(), (tag and 0x7F).toByte())
        return tlv(hi, inner)
    }

    private fun record(locked: Boolean, bootState: Int, level: Int = 2, patch: Int = 202411): ByteArray {
        val rootOfTrust = seq(octets(ByteArray(32) { 7 }), bool(locked), enum(bootState), octets(ByteArray(32)))
        val hw = seq(ctx(704, rootOfTrust), ctx(706, int(patch)))
        val sw = seq()
        return seq(int(300), enum(level), int(300), enum(level), octets(byteArrayOf(1, 2, 3)), octets(ByteArray(0)), sw, hw)
    }

    @Test fun parsesLockedVerifiedStrongBox() {
        val r = Attestation.parse(record(locked = true, bootState = 0))
        assertEquals(300, r.attestationVersion)
        assertEquals(HwLevel.STRONGBOX, r.attestationLevel)
        assertEquals(BootState.VERIFIED, r.bootState)
        assertEquals(true, r.bootloaderLocked)
        assertEquals(202411, r.osPatchLevel)
        assertArrayEquals(byteArrayOf(1, 2, 3), r.challenge)
    }

    @Test fun reportsUnlockedBootloader() {
        val r = Attestation.parse(record(locked = false, bootState = 2, level = 1))
        assertEquals(HwLevel.TEE, r.keymintLevel)
        assertEquals(BootState.UNVERIFIED, r.bootState)
        assertEquals(false, r.bootloaderLocked)
    }

    @Test fun softwareOnlyRootOfTrustIsIgnored() {
        // Root of trust in the *software* list must not be believed.
        val rot = seq(octets(ByteArray(32)), bool(true), enum(0), octets(ByteArray(32)))
        val bytes = seq(int(4), enum(0), int(4), enum(0), octets(ByteArray(1)), octets(ByteArray(0)), seq(ctx(704, rot)), seq())
        val r = Attestation.parse(bytes)
        assertEquals(BootState.UNKNOWN, r.bootState)
        assertNull(r.bootloaderLocked)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsTruncatedInput() {
        val good = record(true, 0)
        Attestation.parse(good.copyOf(good.size - 5))
    }

    @Test fun longFormLengths() {
        val big = octets(ByteArray(300) { 1 })
        val e = Der.parse(big)
        assertEquals(300, e.length)
        assertEquals(big.size, e.end)
    }
}
