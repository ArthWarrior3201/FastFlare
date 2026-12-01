package org.larkspur.vault

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.SecureRandom

class FrpRecordTest {
    private val fast = 10_000 // keep tests quick; production uses 210k

    @Test fun recoveryCodesAreLongAndUnambiguous() {
        val code = RecoveryCode.generate()
        assertEquals(24, code.length)
        assertTrue(code.none { it in "ILOU" })
        assertEquals(29, RecoveryCode.format(code).length)
    }

    @Test fun normalizeForgivesTyping() {
        assertEquals("0123456789ABCDEFGHJKMNPQ", RecoveryCode.normalize("o123-4567 89ab-cdef ghjk-mnpq"))
        assertEquals("1111111111111111111111" + "11", RecoveryCode.normalize("IiLl".repeat(6)))
        assertNull(RecoveryCode.normalize("too-short"))
        assertNull(RecoveryCode.normalize("U".repeat(24))) // U is not in the alphabet
    }

    @Test fun rightCodeReleasesTheSecret() {
        val secret = ByteArray(32).also(SecureRandom()::nextBytes)
        val code = RecoveryCode.generate()
        val stored = FrpRecord.create(code, secret, fast).encode()
        val back = assertNotNull(FrpRecord.decode(stored)).let { FrpRecord.decode(stored)!! }
        assertArrayEquals(secret, back.unlock(RecoveryCode.format(code).lowercase()))
    }

    @Test fun wrongCodeReleasesNothing() {
        val code = RecoveryCode.generate()
        val record = FrpRecord.create(code, ByteArray(32) { 9 }, fast)
        val wrong = (if (code[0] == 'A') "B" else "A") + code.substring(1)
        assertNull(record.unlock(wrong))
        assertNull(record.unlock("not a code"))
    }

    @Test fun ignoresForeignOrDamagedData() {
        assertNull(FrpRecord.decode(null))
        assertNull(FrpRecord.decode(ByteArray(0)))
        assertNull(FrpRecord.decode(ByteArray(200) { 1 }))
        val ok = FrpRecord.create(RecoveryCode.generate(), ByteArray(32), fast).encode()
        ok[5] = 0x7F // absurd iteration count
        assertNull(FrpRecord.decode(ok))
    }

    @Test fun tamperedCiphertextFails() {
        val code = RecoveryCode.generate()
        val bytes = FrpRecord.create(code, ByteArray(32) { 3 }, fast).encode()
        bytes[bytes.size - 1] = (bytes[bytes.size - 1] + 1).toByte()
        assertNull(FrpRecord.decode(bytes)!!.unlock(code))
    }
}
