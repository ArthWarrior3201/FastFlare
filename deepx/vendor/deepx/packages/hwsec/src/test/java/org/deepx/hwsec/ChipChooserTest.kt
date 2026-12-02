package org.deepx.hwsec

import org.junit.Assert.assertEquals
import org.junit.Test

class ChipChooserTest {
    private fun caps(sb: Boolean = false, tee: Boolean = false) = ChipCapabilities(sb, tee)

    @Test fun autoPrefersStrongBox() =
        assertEquals(ChipKind.STRONGBOX, ChipChooser.choose(ChipPolicy.AUTO, caps(sb = true, tee = true)))

    @Test fun autoFallsBackToTee() =
        assertEquals(ChipKind.TEE, ChipChooser.choose(ChipPolicy.AUTO, caps(tee = true)))

    @Test fun nothingMeansNoVault() = assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.AUTO, caps()))

    @Test fun explicitPolicyNeverFallsBack() {
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.STRONGBOX, caps(tee = true)))
        assertEquals(ChipKind.TEE, ChipChooser.choose(ChipPolicy.TEE, caps(sb = true, tee = true)))
    }

    @Test fun customChipShowsUpAsStrongBox() {
        assertEquals(ChipKind.CUSTOM, ChipChooser.choose(ChipPolicy.CUSTOM, caps(sb = true)))
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.CUSTOM, caps(tee = true)))
    }

    @Test fun offIsOff() = assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.OFF, caps(sb = true, tee = true)))

    @Test fun parsesConfigValues() {
        assertEquals(ChipPolicy.TEE, ChipPolicy.parse(" TEE "))
        assertEquals(ChipPolicy.AUTO, ChipPolicy.parse(null))
    }
}
