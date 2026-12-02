package org.deepx.hwsec

/** The kinds of hardware that can hold the Vault's keys, best first. */
enum class ChipKind(val label: String) {
    STRONGBOX("Secure element (StrongBox)"),
    TEE("Trusted execution environment"),
    CUSTOM("Custom security chip"),
    NONE("None"),
}

/** deepx.conf SECURE_CHIP, carried into the image as ro.deepx.secure_chip. */
enum class ChipPolicy {
    AUTO, STRONGBOX, TEE, CUSTOM, OFF;

    companion object {
        fun parse(value: String?): ChipPolicy = when (value?.trim()?.lowercase()) {
            "strongbox" -> STRONGBOX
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
)

object ChipChooser {
    /**
     * Picks the hardware the Vault will use, or NONE. NONE means the Vault is
     * not set up at all — DeepX never pretends software keys are a chip.
     */
    fun choose(policy: ChipPolicy, caps: ChipCapabilities): ChipKind {
        return when (policy) {
            ChipPolicy.OFF -> ChipKind.NONE
            ChipPolicy.STRONGBOX -> if (caps.strongBox) ChipKind.STRONGBOX else ChipKind.NONE
            ChipPolicy.TEE -> if (caps.tee) ChipKind.TEE else ChipKind.NONE
            // A custom chip's KeyMint HAL registers as StrongBox, so that is what we see.
            ChipPolicy.CUSTOM -> if (caps.strongBox) ChipKind.CUSTOM else ChipKind.NONE
            ChipPolicy.AUTO -> when {
                caps.strongBox -> ChipKind.STRONGBOX
                caps.tee -> ChipKind.TEE
                else -> ChipKind.NONE
            }
        }
    }

    /** Whether keys for this kind should be requested with setIsStrongBoxBacked(true). */
    fun usesStrongBoxFlag(kind: ChipKind) = kind == ChipKind.STRONGBOX || kind == ChipKind.CUSTOM
}
