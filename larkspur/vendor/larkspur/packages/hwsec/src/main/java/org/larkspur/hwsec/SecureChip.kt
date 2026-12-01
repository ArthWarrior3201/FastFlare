package org.larkspur.hwsec

import android.content.Context
import android.content.pm.PackageManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Log
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec

data class ChipReport(
    val kind: ChipKind,
    val policy: ChipPolicy,
    val caps: ChipCapabilities,
    /** Signed by the chip itself; null when attestation is unavailable. */
    val attestation: AttestationRecord?,
) {
    val available get() = kind != ChipKind.NONE

    /** Bootloader unlocked or boot not verified: keys still work, but say so. */
    val bootWarning: Boolean
        get() = attestation?.let { it.bootloaderLocked == false || it.bootState != BootState.VERIFIED } ?: false
}

/**
 * Finds the security hardware by actually using it: it generates a throwaway
 * key in StrongBox and in the TEE and asks KeyInfo where each really lives.
 * A feature flag alone is not trusted.
 */
object SecureChip {
    private const val TAG = "LarkspurChip"
    private const val PROBE = "larkspur_probe"

    fun detect(context: Context): ChipReport {
        val policy = ChipPolicy.parse(Hidden.prop("ro.larkspur.secure_chip", "auto"))
        val hasSbFeature = context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
        val sb = if (hasSbFeature && policy != ChipPolicy.OFF) probe(strongBox = true) else null
        val tee = if (policy != ChipPolicy.OFF) probe(strongBox = false) else null
        val caps = ChipCapabilities(
            strongBox = sb?.first == KeyProperties.SECURITY_LEVEL_STRONGBOX,
            tee = tee?.first == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ||
                tee?.first == KeyProperties.SECURITY_LEVEL_STRONGBOX,
            tpmPresent = Hidden.prop("ro.larkspur.tpm") == "2",
            tpmKeystore = Hidden.propBool("ro.larkspur.tpm.keystore", false),
        )
        val kind = ChipChooser.choose(policy, caps)
        val att = when {
            kind == ChipKind.NONE -> null
            ChipChooser.usesStrongBoxFlag(kind) -> sb?.second
            else -> tee?.second
        }
        Log.i(TAG, "policy=$policy caps=$caps -> $kind boot=${att?.bootState} locked=${att?.bootloaderLocked}")
        return ChipReport(kind, policy, caps, att)
    }

    /** Returns (security level, attestation) for a fresh key, or null if it could not be made. */
    private fun probe(strongBox: Boolean): Pair<Int, AttestationRecord?>? {
        val alias = "$PROBE${if (strongBox) "_sb" else "_tee"}"
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return try {
            val challenge = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setAttestationChallenge(challenge)
                .setIsStrongBoxBacked(strongBox)
                .build()
            val kp = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
                .apply { initialize(spec) }
                .generateKeyPair()
            val info = KeyFactory.getInstance(kp.private.algorithm, "AndroidKeyStore")
                .getKeySpec(kp.private, KeyInfo::class.java)
            val leaf = ks.getCertificateChain(alias)?.firstOrNull() as? X509Certificate
            val att = leaf?.let { runCatching { Attestation.fromCertificate(it) }.getOrNull() }
                ?.takeIf { it.challenge.contentEquals(challenge) }
            info.securityLevel to att
        } catch (e: StrongBoxUnavailableException) {
            null
        } catch (e: Exception) {
            Log.w(TAG, "probe(strongBox=$strongBox) failed: $e")
            null
        } finally {
            runCatching { ks.deleteEntry(alias) }
        }
    }
}
