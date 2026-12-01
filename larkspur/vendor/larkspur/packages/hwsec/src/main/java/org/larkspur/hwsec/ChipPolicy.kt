package org.larkspur.hwsec

/** The kinds of hardware that can hold the Vault's keys, best first. */
enum class ChipKind(val label: String) {
    STRONGBOX("Secure element (StrongBox)"),
    TPM("TPM 2.0"),
    TEE("Trusted execution environment"),
    CUSTOM("Custom security chip"),
    NONE("None"),
}

/** larkspur.conf SECURE_CHIP, carried into the image as ro.larkspur.secure_chip. */
enum class ChipPolicy {
    AUTO, STRONGBOX, TPM, TEE, CUSTOM, OFF;

    companion object {
        fun parse(value: String?): ChipPolicy = when (value?.trim()?.lowercase()) {
            "strongbox" -> STRONGBOX
            "tpm" -> TPM
            "tee" -> TEE
            "custom" -> CUSTOM
            "off" -> OFF
            else -> AUTO
        }
    }
}

/** What detection found, before policy is applied. */
data class ChipCapabilities(
    /** A key really was generated inside a StrongBox and KeyInfo confirmed it. */
    val strongBox: Boolean,
    /** A key really was generated inside the TEE and KeyInfo confirmed it. */
    val tee: Boolean,
    /** A TPM 2.0 is present (ro.larkspur.tpm, set at boot by larkspur-tune). */
    val tpmPresent: Boolean,
    /**
     * The key store reports TPM-backed keys (ro.larkspur.tpm.keystore=1, set by
     * a TPM KeyMint backend). Without it a TPM is present but holds no keys.
     */
    val tpmKeystore: Boolean,
)

object ChipChooser {
    /**
     * Picks the hardware the Vault will use, or NONE. NONE means the Vault is
     * not set up at all — Larkspur never pretends software keys are a chip.
     */
    fun choose(policy: ChipPolicy, caps: ChipCapabilities): ChipKind {
        val tpmUsable = caps.tpmPresent && caps.tpmKeystore
        return when (policy) {
            ChipPolicy.OFF -> ChipKind.NONE
            ChipPolicy.STRONGBOX -> if (caps.strongBox) ChipKind.STRONGBOX else ChipKind.NONE
            ChipPolicy.TPM -> if (tpmUsable) ChipKind.TPM else ChipKind.NONE
            ChipPolicy.TEE -> if (caps.tee) ChipKind.TEE else ChipKind.NONE
            // A custom chip's KeyMint HAL registers as StrongBox, so that is what we see.
            ChipPolicy.CUSTOM -> if (caps.strongBox) ChipKind.CUSTOM else ChipKind.NONE
            ChipPolicy.AUTO -> when {
                caps.strongBox -> ChipKind.STRONGBOX
                tpmUsable -> ChipKind.TPM
                caps.tee -> ChipKind.TEE
                else -> ChipKind.NONE
            }
        }
    }

    /** Whether keys for this kind should be requested with setIsStrongBoxBacked(true). */
    fun usesStrongBoxFlag(kind: ChipKind) = kind == ChipKind.STRONGBOX || kind == ChipKind.CUSTOM
}
