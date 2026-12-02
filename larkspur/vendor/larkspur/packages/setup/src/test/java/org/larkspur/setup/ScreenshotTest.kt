package org.larkspur.setup

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.larkspur.setup.ui.Backdrop
import org.larkspur.setup.ui.DoneScreen
import org.larkspur.setup.ui.LarkTheme
import org.larkspur.setup.ui.LockScreen
import org.larkspur.setup.ui.PageAction
import org.larkspur.setup.ui.RecoveryScreen
import org.larkspur.setup.ui.StyleScreen
import org.larkspur.setup.ui.VaultScreen
import org.larkspur.setup.ui.VerifyOwnerScreen
import org.larkspur.setup.ui.WelcomeScreen
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Renders every setup page in both looks to PNGs under
 * setup/build/outputs/roborazzi. Run: gradle :setup:recordRoborazziDebug
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w411dp-h891dp-xxhdpi")
class ScreenshotTest {
    @get:Rule val compose = createComposeRule()

    private val accentMin = Color(0xFF4F6D7A)
    private val accentMax = Color(0xFFE0533D)
    private val next = PageAction("Next") {}
    private val back = PageAction("Back") {}

    private fun shot(name: String, look: Look, dark: Boolean = false, content: @Composable () -> Unit) {
        compose.setContent {
            LarkTheme(look, dark, accentMin, accentMax, effects = false) { Backdrop { content() } }
        }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/$name.png")
    }

    @Test fun welcome() = shot("01_welcome", Look.NEUTRAL) { WelcomeScreen("Larkspur", {}, {}) }

    @Test fun stylePickerEmpty() = shot("02_style_unpicked", Look.NEUTRAL) {
        StyleScreen(null, false, accentMin, accentMax, {}, {}, next.copy(enabled = false), back)
    }

    @Test fun stylePickerMinimal() = shot("03_style_minimal", Look.MINIMAL) {
        StyleScreen(Style.MINIMAL, false, accentMin, accentMax, {}, {}, next, back)
    }

    @Test fun stylePickerMaximal() = shot("04_style_maximal", Look.MAXIMAL) {
        StyleScreen(Style.MAXIMAL, false, accentMin, accentMax, {}, {}, next, back)
    }

    @Test fun stylePickerMaximalDark() = shot("05_style_maximal_dark", Look.MAXIMAL, dark = true) {
        StyleScreen(Style.MAXIMAL, true, accentMin, accentMax, {}, {}, next, back)
    }

    @Test fun lockMinimal() = shot("06_lock_minimal", Look.MINIMAL) { LockScreen(true, {}, next, back) }

    @Test fun vaultReadyMaximal() = shot("07_vault_maximal", Look.MAXIMAL) {
        VaultScreen(VaultUi.Ready("Secure element (StrongBox)", bootWarning = false), {}, {}, next, back)
    }

    @Test fun vaultNoChipMinimal() = shot("08_vault_nochip_minimal_dark", Look.MINIMAL, dark = true) {
        VaultScreen(VaultUi.NoChip(false), {}, {}, next, back)
    }

    @Test fun recoveryMinimal() = shot("09_recovery_minimal", Look.MINIMAL) {
        RecoveryScreen("7KQ2-M9XD-4TPW-H3ZB-8RNC-V6JF", next)
    }

    @Test fun ownerCheck() = shot("10_owner_check_maximal_dark", Look.MAXIMAL, dark = true) {
        VerifyOwnerScreen(OwnerCheck(canUsePreviousLock = true, canUseCode = true), {}, {})
    }

    @Test fun vaultNeedsLockPermission() = shot("12_vault_allow_locking_minimal", Look.MINIMAL) {
        VaultScreen(VaultUi.On("Secure element (StrongBox)", canLock = false), {}, {}, next, back)
    }

    @Test fun doneMaximal() = shot("11_done_maximal", Look.MAXIMAL) { DoneScreen(Look.MAXIMAL, false) {} }
}
