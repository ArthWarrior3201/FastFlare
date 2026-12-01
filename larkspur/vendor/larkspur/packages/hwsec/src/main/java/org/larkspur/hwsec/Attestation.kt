package org.larkspur.hwsec

import java.security.cert.X509Certificate

/** What the secure hardware itself says about how the phone booted. */
enum class BootState { VERIFIED, SELF_SIGNED, UNVERIFIED, FAILED, UNKNOWN }

enum class HwLevel { SOFTWARE, TEE, STRONGBOX, UNKNOWN }

data class AttestationRecord(
    val attestationVersion: Int,
    val attestationLevel: HwLevel,
    val keymintLevel: HwLevel,
    val challenge: ByteArray,
    val bootState: BootState,
    val bootloaderLocked: Boolean?,
    val osPatchLevel: Int?,
)

/**
 * Parses the Android key attestation extension (OID 1.3.6.1.4.1.11129.2.1.17)
 * from the leaf certificate of a hardware-generated key. Because the record
 * is signed inside the TEE/StrongBox, an attacker in Android cannot fake it.
 */
object Attestation {
    const val OID = "1.3.6.1.4.1.11129.2.1.17"
    private const val TAG_ROOT_OF_TRUST = 704
    private const val TAG_OS_PATCH_LEVEL = 706

    fun fromCertificate(cert: X509Certificate): AttestationRecord? {
        val ext = cert.getExtensionValue(OID) ?: return null
        return parse(Der.unwrapOctetString(ext))
    }

    fun parse(keyDescription: ByteArray): AttestationRecord {
        val seq = Der.parse(keyDescription).children()
        require(seq.size >= 8) { "KeyDescription has ${seq.size} fields" }
        val software = seq[6].children()
        val hardware = seq[7].children()

        var boot = BootState.UNKNOWN
        var locked: Boolean? = null
        // Root of trust is only meaningful when enforced by hardware.
        hardware.firstOrNull { it.isContext && it.tagNumber == TAG_ROOT_OF_TRUST }?.let { tagged ->
            val rot = tagged.children().first().children()
            // RootOfTrust ::= SEQUENCE { verifiedBootKey OCTET STRING, deviceLocked BOOLEAN,
            //                            verifiedBootState ENUMERATED, verifiedBootHash OCTET STRING (v3+) }
            locked = rot[1].asBoolean()
            boot = when (rot[2].asInt()) {
                0 -> BootState.VERIFIED
                1 -> BootState.SELF_SIGNED
                2 -> BootState.UNVERIFIED
                3 -> BootState.FAILED
                else -> BootState.UNKNOWN
            }
        }
        val patch = (hardware + software)
            .firstOrNull { it.isContext && it.tagNumber == TAG_OS_PATCH_LEVEL }
            ?.children()?.first()?.asInt()

        return AttestationRecord(
            attestationVersion = seq[0].asInt(),
            attestationLevel = level(seq[1].asInt()),
            keymintLevel = level(seq[3].asInt()),
            challenge = seq[4].content(),
            bootState = boot,
            bootloaderLocked = locked,
            osPatchLevel = patch,
        )
    }

    private fun level(v: Int) = when (v) {
        0 -> HwLevel.SOFTWARE
        1 -> HwLevel.TEE
        2 -> HwLevel.STRONGBOX
        else -> HwLevel.UNKNOWN
    }
}
