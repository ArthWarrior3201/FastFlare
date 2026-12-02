package org.deepx.hwsec

/** The class deepx-tune picked at boot; the UI scales its effects to it. */
enum class DeviceClass { GO, LITE, STANDARD;

    /** Heavy effects (animated backgrounds, blur, big shadows) are only for STANDARD. */
    val fullEffects get() = this == STANDARD

    companion object {
        fun parse(v: String?) = when (v?.lowercase()) {
            "go" -> GO
            "lite" -> LITE
            else -> STANDARD
        }
        fun current() = parse(Hidden.prop("ro.deepx.ram_class", "standard"))
    }
}
