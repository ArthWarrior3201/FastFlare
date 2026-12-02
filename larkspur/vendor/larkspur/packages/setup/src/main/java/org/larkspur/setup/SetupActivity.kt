package org.larkspur.setup

import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.IntOffset
import org.larkspur.hwsec.Hidden
import org.larkspur.setup.ui.Backdrop
import org.larkspur.setup.ui.DoneScreen
import org.larkspur.setup.ui.LanguageDialog
import org.larkspur.setup.ui.LarkTheme
import org.larkspur.setup.ui.LockScreen
import org.larkspur.setup.ui.NetworkScreen
import org.larkspur.setup.ui.PageAction
import org.larkspur.setup.ui.ProgressLine
import org.larkspur.setup.ui.RecoveryScreen
import org.larkspur.setup.ui.StyleScreen
import org.larkspur.setup.ui.VaultScreen
import org.larkspur.setup.ui.VerifyOwnerScreen
import org.larkspur.setup.ui.WelcomeScreen

/** First-boot setup. Runs as the home screen until it finishes. */
class SetupActivity : ComponentActivity() {
    private val model: SetupModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        SystemBars.lockDuringSetup(this)
        setContent {
            LarkTheme(
                look = model.look,
                dark = model.dark,
                accentMinimal = Color(model.accentMinimal),
                accentMaximal = Color(model.accentMaximal),
                effects = model.device.fullEffects,
            ) {
                Backdrop { if (model.ready) SetupFlow(model, this@SetupActivity) }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        model.refresh() // back from Wi-Fi / screen-lock settings
    }
}

@Composable
private fun SetupFlow(m: SetupModel, activity: Activity) {
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { m.refresh() }
    val ownerLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (it.resultCode == Activity.RESULT_OK) m.ownerVerifiedBySystem()
    }
    var languageOpen by remember { mutableStateOf(false) }

    BackHandler(enabled = true) { m.back() } // never leaves setup

    val next = PageAction("Next") { m.next() }
    val back = Flow.previous(m.steps, m.step)?.let { PageAction("Back") { m.back() } }
    val effects = m.device.fullEffects

    Box(Modifier.fillMaxSize()) {
        AnimatedContent(
            targetState = m.step,
            transitionSpec = { stepTransition(m.movingForward, effects) },
            label = "step",
        ) { step ->
            when (step) {
                Step.VERIFY_OWNER -> m.ownerCheck?.let { check ->
                    VerifyOwnerScreen(
                        check,
                        onUsePreviousLock = {
                            Hidden.confirmPreviousOwnerIntent(activity, "Confirm it's your phone", "Enter the screen lock this phone used before it was reset.")
                                ?.let(ownerLauncher::launch)
                        },
                        onCode = m::tryRecoveryCode,
                    )
                }
                Step.WELCOME -> WelcomeScreen(m.osName, onLanguage = { languageOpen = true }, onStart = m::next)
                Step.STYLE -> StyleScreen(
                    selected = m.style,
                    dark = m.dark,
                    accentMinimal = Color(m.accentMinimal),
                    accentMaximal = Color(m.accentMaximal),
                    onPick = { m.style = it },
                    onDark = { m.dark = it },
                    primary = next.copy(enabled = m.style != null),
                    secondary = back,
                )
                Step.NETWORK -> NetworkScreen(
                    m.connected,
                    onOpenWifi = { launcher.launch(Intent(Settings.Panel.ACTION_INTERNET_CONNECTIVITY)) },
                    primary = next, secondary = back,
                )
                Step.LOCK -> LockScreen(
                    m.screenLocked,
                    onSetLock = { launcher.launch(Intent(DevicePolicyManager.ACTION_SET_NEW_PASSWORD)) },
                    primary = next, secondary = back,
                )
                Step.VAULT -> VaultScreen(
                    m.vaultUi,
                    onTurnOn = m::turnOnVault,
                    onSetLock = { launcher.launch(Intent(DevicePolicyManager.ACTION_SET_NEW_PASSWORD)) },
                    primary = next, secondary = back,
                    onAllowLocking = { launcher.launch(adminRequest()) },
                )
                Step.RECOVERY -> RecoveryScreen(m.recoveryCode.orEmpty(), primary = next)
                Step.DONE -> DoneScreen(m.look, m.applying) { m.applyAndFinish { Finisher.finish(activity) } }
            }
        }
        if (m.step != Step.WELCOME && m.step != Step.VERIFY_OWNER) {
            Box(Modifier.statusBarsPadding().align(Alignment.TopCenter)) {
                val idx = m.steps.indexOf(m.step).coerceAtLeast(0)
                ProgressLine((idx + 1f) / m.steps.size)
            }
        }
    }

    if (languageOpen) {
        LanguageDialog(
            tags = remember { Hidden.systemLocales() },
            onPick = { languageOpen = false; Hidden.setSystemLocale(it) },
            onDismiss = { languageOpen = false },
        )
    }
}

/** The system "activate device admin" screen for the Vault (see vault/AdminRequest.kt). */
private fun adminRequest() = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
    .putExtra(
        DevicePolicyManager.EXTRA_DEVICE_ADMIN,
        android.content.ComponentName("org.larkspur.vault", "org.larkspur.vault.AdminReceiver"),
    )
    .putExtra(
        DevicePolicyManager.EXTRA_ADD_EXPLANATION,
        "Lets the Vault lock the screen when the SIM is pulled or after too many wrong PINs.",
    )

/** Forward slides in from the end, back from the start; weak devices just cross-fade. */
private fun stepTransition(forward: Boolean, effects: Boolean): ContentTransform {
    if (!effects) return fadeIn(tween(120)) togetherWith fadeOut(tween(90))
    val dir = if (forward) 1 else -1
    val slide = spring<IntOffset>(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)
    return (slideInHorizontally(slide) { w -> dir * w / 5 } + fadeIn(tween(260, delayMillis = 60))) togetherWith
        (slideOutHorizontally(slide) { w -> -dir * w / 5 } + fadeOut(tween(160)))
}
