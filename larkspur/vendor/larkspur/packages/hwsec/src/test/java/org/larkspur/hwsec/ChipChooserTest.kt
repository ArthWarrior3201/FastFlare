package org.larkspur.hwsec

import org.junit.Assert.assertEquals
import org.junit.Test

class ChipChooserTest {
    private fun caps(sb: Boolean = false, tee: Boolean = false, tpm: Boolean = false, tpmKs: Boolean = false) =
        ChipCapabilities(sb, tee, tpm, tpmKs)

    @Test fun autoPrefersStrongBox() =
        assertEquals(ChipKind.STRONGBOX, ChipChooser.choose(ChipPolicy.AUTO, caps(sb = true, tee = true, tpm = true, tpmKs = true)))

    @Test fun autoUsesTpmOnlyWhenItHoldsKeys() {
        assertEquals(ChipKind.TPM, ChipChooser.choose(ChipPolicy.AUTO, caps(tee = true, tpm = true, tpmKs = true)))
        assertEquals(ChipKind.TEE, ChipChooser.choose(ChipPolicy.AUTO, caps(tee = true, tpm = true, tpmKs = false)))
    }

    @Test fun nothingMeansNoVault() {
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.AUTO, caps()))
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.AUTO, caps(tpm = true)))
    }

    @Test fun explicitPolicyNeverFallsBack() {
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.STRONGBOX, caps(tee = true)))
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.TPM, caps(sb = true, tee = true)))
        assertEquals(ChipKind.TEE, ChipChooser.choose(ChipPolicy.TEE, caps(sb = true, tee = true)))
    }

    @Test fun customChipShowsUpAsStrongBox() {
        assertEquals(ChipKind.CUSTOM, ChipChooser.choose(ChipPolicy.CUSTOM, caps(sb = true)))
        assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.CUSTOM, caps(tee = true)))
    }

    @Test fun offIsOff() = assertEquals(ChipKind.NONE, ChipChooser.choose(ChipPolicy.OFF, caps(sb = true, tee = true)))

    @Test fun parsesConfigValues() {
        assertEquals(ChipPolicy.TPM, ChipPolicy.parse(" TPM "))
        assertEquals(ChipPolicy.AUTO, ChipPolicy.parse("nonsense"))
        assertEquals(ChipPolicy.AUTO, ChipPolicy.parse(null))
    }
}
