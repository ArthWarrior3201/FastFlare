package org.larkspur.vault

import java.security.SecureRandom

/**
 * The owner's recovery code: 24 Crockford base32 characters (120 random bits),
 * shown once during setup as "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX". With it the owner
 * can get back into their own phone after a factory reset even if they forgot
 * the old screen lock. 120 bits cannot be guessed, so no rate limit is needed.
 */
object RecoveryCode {
    private const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // no I L O U
    const val LENGTH = 24

    fun generate(random: SecureRandom = SecureRandom()): String =
        String(CharArray(LENGTH) { ALPHABET[random.nextInt(32)] })

    fun format(code: String): String = code.chunked(4).joinToString("-")

    /** Accepts what a person types: any case, spaces/dashes, O for 0, I/L for 1. */
    fun normalize(input: String): String? {
        val out = StringBuilder()
        for (ch in input.uppercase()) {
            when (ch) {
                ' ', '-', '\t' -> {}
                'O' -> out.append('0')
                'I', 'L' -> out.append('1')
                else -> if (ch in ALPHABET) out.append(ch) else return null
            }
        }
        return out.toString().takeIf { it.length == LENGTH }
    }
}
