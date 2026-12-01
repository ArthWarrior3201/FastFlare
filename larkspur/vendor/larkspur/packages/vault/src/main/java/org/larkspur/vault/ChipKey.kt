package org.larkspur.vault

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.larkspur.hwsec.ChipChooser
import org.larkspur.hwsec.ChipKind
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * The Vault's owner key. It is created inside the security chip and can never
 * leave it. It only works right after the owner proves themselves (strong
 * biometric or screen lock) and only while the phone is unlocked. Turning off
 * a theft protection requires a cipher operation with this key, so a thief
 * holding an unlocked phone still cannot disable the Vault without the
 * owner's fingerprint/face or PIN, and nothing in Android can fake it.
 */
object ChipKey {
    private const val ALIAS = "larkspur_vault_owner"

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun exists(): Boolean = store().containsAlias(ALIAS)

    fun create(kind: ChipKind) {
        store().deleteEntry(ALIAS)
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setUserAuthenticationRequired(true)
            .setUserAuthenticationParameters(
                0, // every use needs a fresh authentication
                KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
            )
            .setUnlockedDeviceRequired(true)
            .setIsStrongBoxBacked(ChipChooser.usesStrongBoxFlag(kind))
            .build()
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(spec)
            generateKey()
        }
    }

    /** A cipher to hand to BiometricPrompt; it becomes usable once the owner authenticates. */
    fun cipherForPrompt(): Cipher {
        val key = store().getKey(ALIAS, null) as SecretKey
        return Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
    }

    /** Proves the chip performed an operation after authentication. */
    fun proveUnlocked(cipher: Cipher): Boolean = try {
        cipher.doFinal(ByteArray(16)).isNotEmpty()
    } catch (e: Exception) {
        false
    }

    fun delete() = store().deleteEntry(ALIAS)
}
