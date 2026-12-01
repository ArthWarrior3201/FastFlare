package org.larkspur.setup

/** The pages of setup, in order. Which ones appear depends on the device. */
enum class Step { VERIFY_OWNER, WELCOME, STYLE, NETWORK, LOCK, VAULT, RECOVERY, DONE }

data class FlowInput(
    /** larkspur.conf DEFAULT_STYLE: "ask", "minimal" or "maximal". */
    val defaultStyle: String,
    /** The phone was factory reset while protected: the owner must prove it's theirs. */
    val ownerCheckNeeded: Boolean,
    /** The Vault made a recovery code and stored it in the FRP partition. */
    val recoveryCodeToShow: Boolean,
)

object Flow {
    fun steps(i: FlowInput): List<Step> = buildList {
        if (i.ownerCheckNeeded) add(Step.VERIFY_OWNER)
        add(Step.WELCOME)
        if (i.defaultStyle.lowercase() !in setOf("minimal", "maximal")) add(Step.STYLE)
        add(Step.NETWORK)
        add(Step.LOCK)
        add(Step.VAULT)
        if (i.recoveryCodeToShow) add(Step.RECOVERY)
        add(Step.DONE)
    }

    fun next(steps: List<Step>, current: Step): Step =
        steps.getOrNull(steps.indexOf(current) + 1) ?: Step.DONE

    /** Back never returns to the owner check, and never leaves the recovery code unseen. */
    fun previous(steps: List<Step>, current: Step): Step? {
        if (current == Step.VERIFY_OWNER || current == Step.DONE && Step.RECOVERY in steps) return null
        val prev = steps.getOrNull(steps.indexOf(current) - 1) ?: return null
        return prev.takeUnless { it == Step.VERIFY_OWNER || it == Step.RECOVERY }
    }

    fun initialStyle(defaultStyle: String): Look = when (defaultStyle.lowercase()) {
        "maximal" -> Look.MAXIMAL
        "minimal" -> Look.MINIMAL
        else -> Look.NEUTRAL
    }
}
