package org.larkspur.vault

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * What the Vault keeps in the factory-reset-protection partition, which a
 * factory reset does not erase:
 *
 *   "LKSP" | version | iterations | salt[16] | verifier[32] | nonce[12] | sealedSecret[48]
 *
 * The recovery code is stretched with PBKDF2-HMAC-SHA256 into an AES key and
 * a verifier. sealedSecret is Android 15's FRP secret, encrypted with that
 * key, so the right recovery code both proves ownership and releases the
 * secret that lifts FRP. Nothing in here reveals the code.
 */
class FrpRecord private constructor(
    val iterations: Int,
    private val salt: ByteArray,
    private val verifier: ByteArray,
    private val nonce: ByteArray,
    private val sealed: ByteArray,
) {
    fun encode(): ByteArray = ByteBuffer.allocate(SIZE)
        .put(MAGIC).put(VERSION).putInt(iterations)
        .put(salt).put(verifier).put(nonce).put(sealed)
        .array()

    /** Returns the FRP secret if [code] is right, otherwise null. */
    fun unlock(code: String): ByteArray? {
        val normalized = RecoveryCode.normalize(code) ?: return null
        val (key, check) = derive(normalized, salt, iterations)
        if (!MessageDigest.isEqual(check, verifier)) return null
        return try {
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
                updateAAD(MAGIC)
                doFinal(sealed)
            }
        } catch (e: Exception) {
            null
        }
    }

    companion object {
        private val MAGIC = "LKSP".toByteArray()
        private const val VERSION: Byte = 1
        const val SECRET_SIZE = 32
        private const val SIZE = 4 + 1 + 4 + 16 + 32 + 12 + SECRET_SIZE + 16
        const val DEFAULT_ITERATIONS = 210_000

        fun create(
            code: String,
            frpSecret: ByteArray,
            iterations: Int = DEFAULT_ITERATIONS,
            random: SecureRandom = SecureRandom(),
        ): FrpRecord {
            require(frpSecret.size == SECRET_SIZE)
            val normalized = requireNotNull(RecoveryCode.normalize(code)) { "bad recovery code" }
            val salt = ByteArray(16).also(random::nextBytes)
            val nonce = ByteArray(12).also(random::nextBytes)
            val (key, verifier) = derive(normalized, salt, iterations)
            val sealed = Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
                updateAAD(MAGIC)
                doFinal(frpSecret)
            }
            return FrpRecord(iterations, salt, verifier, nonce, sealed)
        }

        /** Parses bytes read from the FRP partition; null if it holds no Larkspur record. */
        fun decode(bytes: ByteArray?): FrpRecord? {
            if (bytes == null || bytes.size < SIZE) return null
            val b = ByteBuffer.wrap(bytes)
            val magic = ByteArray(4).also { b.get(it) }
            if (!magic.contentEquals(MAGIC) || b.get() != VERSION) return null
            val iterations = b.int
            if (iterations !in 10_000..10_000_000) return null
            fun take(n: Int) = ByteArray(n).also { b.get(it) }
            return FrpRecord(iterations, take(16), take(32), take(12), take(SECRET_SIZE + 16))
        }

        private fun derive(code: String, salt: ByteArray, iterations: Int): Pair<ByteArray, ByteArray> {
            val spec = PBEKeySpec(code.toCharArray(), salt, iterations, 512)
            val out = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
            spec.clearPassword()
            return out.copyOfRange(0, 32) to out.copyOfRange(32, 64)
        }
    }
}
