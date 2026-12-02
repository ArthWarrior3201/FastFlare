package org.larkspur.setup.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import org.larkspur.setup.Look
import org.larkspur.setup.OwnerCheck
import org.larkspur.setup.Style
import org.larkspur.setup.VaultUi
import java.util.Locale

// ---------------------------------------------------------------------------
// Owner check (only after a factory reset of a protected phone)

@Composable
fun VerifyOwnerScreen(state: OwnerCheck, onUsePreviousLock: () -> Unit, onCode: (String) -> Unit) {
    var code by rememberSaveable { mutableStateOf("") }
    SetupPage(
        title = "Welcome back",
        body = "This phone was reset. To make sure a lost or stolen phone stays useless to anyone else, " +
            "confirm it's yours first.",
        primary = if (state.canUseCode) PageAction("Unlock", enabled = code.count { it.isLetterOrDigit() } >= 24) { onCode(code) } else null,
    ) {
        if (state.canUsePreviousLock) {
            OutlineAction("Use the screen lock this phone had before", onClick = onUsePreviousLock)
            Spacer(Modifier.height(20.dp))
        }
        if (state.canUseCode) {
            Text("Or enter your recovery code", style = Lark.d.title)
            Spacer(Modifier.height(10.dp))
            OutlinedTextField(
                value = code,
                onValueChange = { code = it.take(40) },
                singleLine = true,
                placeholder = { Text("XXXX-XXXX-XXXX-XXXX-XXXX-XXXX") },
                textStyle = Lark.d.title.copy(fontFamily = FontFamily.Monospace),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { onCode(code) }),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        state.error?.let {
            Spacer(Modifier.height(12.dp))
            Text(it, style = Lark.d.body.copy(color = Color(0xFFD64545)))
        }
    }
}

// ---------------------------------------------------------------------------
// Welcome

@Composable
fun WelcomeScreen(osName: String, onLanguage: () -> Unit, onStart: () -> Unit) {
    val d = Lark.d
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { shown = true }
    Box(Modifier.fillMaxSize().safeDrawingPadding(), contentAlignment = Alignment.Center) {
        Column(
            Modifier.widthIn(max = 600.dp).fillMaxSize().padding(horizontal = 24.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            Spacer(Modifier.height(24.dp))
            AnimatedVisibility(
                shown,
                enter = fadeIn(tween(if (d.effects) 700 else 150)) +
                    slideInVertically(tween(if (d.effects) 700 else 150)) { it / 6 },
            ) {
                Column {
                    Text("Hello.", style = d.body.copy(fontSize = 22.sp))
                    Spacer(Modifier.height(8.dp))
                    Text(osName, style = d.display.copy(fontSize = d.display.fontSize * 1.5f, lineHeight = d.display.lineHeight * 1.5f))
                    Spacer(Modifier.height(16.dp))
                    Text("Let's get your phone ready. It takes about a minute.", style = d.body)
                }
            }
            Column {
                QuietButton(Locale.getDefault().getDisplayName(Locale.getDefault()).replaceFirstChar { it.titlecase() } + "  ▾", onClick = onLanguage)
                Spacer(Modifier.height(8.dp))
                PrimaryButton("Get started", Modifier.fillMaxWidth(), onClick = onStart)
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}

@Composable
fun LanguageDialog(tags: List<String>, onPick: (Locale) -> Unit, onDismiss: () -> Unit) {
    val d = Lark.d
    val locales = remember(tags) {
        tags.map { Locale.forLanguageTag(it) }
            .filter { it.language.isNotEmpty() && it.country.isNotEmpty() }
            .distinctBy { it.toLanguageTag() }
            .sortedBy { it.getDisplayName(it).lowercase() }
    }
    Dialog(onDismissRequest = onDismiss) {
        Column(
            Modifier.clip(RoundedCornerShape(d.cardRadius)).background(d.colors.surface)
                .heightIn(max = 520.dp).padding(vertical = 12.dp),
        ) {
            Text("Language", style = d.title, modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
            LazyColumn {
                items(locales, key = { it.toLanguageTag() }) { loc ->
                    Text(
                        loc.getDisplayName(loc).replaceFirstChar { it.titlecase(loc) },
                        style = d.body.copy(color = d.colors.ink),
                        modifier = Modifier.fillMaxWidth().clickable { onPick(loc) }.padding(horizontal = 20.dp, vertical = 14.dp),
                    )
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Style: the Minimal / Maximal choice

@Composable
fun StyleScreen(
    selected: Style?,
    dark: Boolean,
    accentMinimal: Color,
    accentMaximal: Color,
    onPick: (Style) -> Unit,
    onDark: (Boolean) -> Unit,
    primary: PageAction,
    secondary: PageAction?,
) {
    val d = Lark.d
    SetupPage(
        title = when (selected) {
            Style.MINIMAL -> "Calm and clean."
            Style.MAXIMAL -> "Loud and proud!"
            null -> "Pick your look"
        },
        body = "Minimal keeps things quiet. Maximal goes big on colour, type and motion. " +
            "Both stay fast, and you can switch any time with the Style app.",
        primary = primary,
        secondary = secondary,
    ) {
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val side = maxWidth >= 360.dp
            val minimal: @Composable (Modifier) -> Unit = {
                StyleCard(Style.MINIMAL, selected == Style.MINIMAL, accentMinimal, dark, "Minimal",
                    "Soft tones, thin type, nothing extra.", it) { onPick(Style.MINIMAL) }
            }
            val maximal: @Composable (Modifier) -> Unit = {
                StyleCard(Style.MAXIMAL, selected == Style.MAXIMAL, accentMaximal, dark, "Maximal",
                    "Bold colour, big type, playful shapes.", it) { onPick(Style.MAXIMAL) }
            }
            if (side) {
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    minimal(Modifier.weight(1f))
                    maximal(Modifier.weight(1f))
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    minimal(Modifier.fillMaxWidth())
                    maximal(Modifier.fillMaxWidth())
                }
            }
        }
        Spacer(Modifier.height(20.dp))
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(d.cardRadius)).clickable { onDark(!dark) }
                .padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Dark theme", style = d.title, modifier = Modifier.weight(1f))
            Switch(dark, onDark)
        }
    }
}

// ---------------------------------------------------------------------------
// Network

@Composable
fun NetworkScreen(connected: Boolean, onOpenWifi: () -> Unit, primary: PageAction, secondary: PageAction?) {
    SetupPage(
        title = "Get connected",
        body = "Wi-Fi lets you download apps and get security updates. You can also do this later.",
        primary = primary.copy(text = if (connected) "Next" else "Skip"),
        secondary = secondary,
    ) {
        StatusRow(connected, if (connected) "You're online" else "Not connected yet")
        Spacer(Modifier.height(16.dp))
        OutlineAction(if (connected) "Change Wi-Fi network" else "Choose a Wi-Fi network", onClick = onOpenWifi)
    }
}

// ---------------------------------------------------------------------------
// Screen lock

@Composable
fun LockScreen(secure: Boolean, onSetLock: () -> Unit, primary: PageAction, secondary: PageAction?) {
    SetupPage(
        title = "Lock it down",
        body = "A PIN, pattern or password encrypts everything on this phone, and the Vault needs one " +
            "to protect you if the phone is lost or stolen.",
        primary = primary.copy(text = if (secure) "Next" else "Skip"),
        secondary = secondary,
    ) {
        StatusRow(secure, if (secure) "Screen lock is on" else "No screen lock yet")
        Spacer(Modifier.height(16.dp))
        OutlineAction(if (secure) "Change screen lock" else "Set a screen lock", onClick = onSetLock)
    }
}

// ---------------------------------------------------------------------------
// Vault

@Composable
fun VaultScreen(
    state: VaultUi,
    onTurnOn: () -> Unit,
    onSetLock: () -> Unit,
    primary: PageAction,
    secondary: PageAction?,
    onAllowLocking: () -> Unit = {},
) {
    val d = Lark.d
    when (state) {
        VaultUi.Checking, VaultUi.Enrolling -> SetupPage(
            title = "Vault",
            body = if (state == VaultUi.Enrolling) "Creating your keys inside the security chip…" else "Looking for a security chip…",
            primary = null,
        ) {
            Box(Modifier.fillMaxWidth().padding(top = 24.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = d.colors.accent)
            }
        }
        is VaultUi.NoChip -> SetupPage(
            title = "No security chip",
            body = if (state.tpmWithoutKeystore) {
                "This computer has a TPM, but this build has no TPM-backed key store yet, so the Vault stays off. " +
                    "Everything else works normally."
            } else {
                "This device has no security chip the Vault can trust, so the Vault isn't set up. " +
                    "Everything else works normally, and your data is still encrypted with your screen lock."
            },
            primary = primary,
        )
        is VaultUi.NeedsLock -> SetupPage(
            title = "Vault",
            body = "Your phone has a ${state.chip.lowercaseFirst()}. Set a screen lock first, then the Vault can use it to protect you.",
            primary = primary.copy(text = "Skip"),
            secondary = secondary,
        ) { OutlineAction("Set a screen lock", onClick = onSetLock) }
        is VaultUi.Ready -> SetupPage(
            title = "Vault",
            body = "Theft protection that lives in your phone's ${state.chip.lowercaseFirst()}, so it can't be switched off by software.",
            primary = PageAction("Turn on", onClick = onTurnOn),
            secondary = PageAction("Not now", onClick = primary.onClick),
        ) {
            Bullet("Pull the SIM, phone locks", "Fingerprint and face stop working until your PIN is entered.")
            Bullet("Too many wrong guesses, lockdown", "Repeated wrong PINs lock the phone down the same way.")
            Bullet("Reset doesn't help a thief", "After a factory reset the phone asks for your old lock or your recovery code.")
            Bullet("Banking keys in hardware", "Apps that use Android's hardware key store keep their keys in the chip.")
            if (state.bootWarning) {
                Spacer(Modifier.height(12.dp))
                Card {
                    Text(
                        "Heads up: the chip reports this phone's bootloader is unlocked. The Vault still works, " +
                            "but some banking apps refuse to run on unlocked phones.",
                        style = d.body,
                    )
                }
            }
        }
        is VaultUi.On -> SetupPage(
            title = "Vault is on",
            body = "Protected by your ${state.chip.lowercaseFirst()}." +
                if (state.canLock) "" else " One last thing: allow it to lock the screen.",
            primary = primary,
        ) {
            StatusRow(true, "Keys created in the chip")
            StatusRow(state.canLock, if (state.canLock) "Allowed to lock the phone" else "Not yet allowed to lock the phone")
            if (!state.canLock) {
                Spacer(Modifier.height(16.dp))
                OutlineAction("Allow Vault to lock the phone", onClick = onAllowLocking)
            }
        }
        is VaultUi.Failed -> SetupPage(
            title = "Vault couldn't start",
            body = "Something went wrong (${state.why}). You can turn it on later from the Vault app.",
            primary = primary,
        )
    }
}

// ---------------------------------------------------------------------------
// Recovery code

@Composable
fun RecoveryScreen(code: String, primary: PageAction) {
    val d = Lark.d
    var confirmed by rememberSaveable { mutableStateOf(false) }
    SetupPage(
        title = "Your recovery code",
        body = "Write this down and keep it somewhere safe, away from the phone. If the phone is reset and " +
            "you've forgotten its screen lock, this code is the only way back in. It won't be shown again.",
        primary = primary.copy(enabled = confirmed),
    ) {
        Card {
            val groups = code.split('-')
            groups.chunked(3).forEach { row ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                    row.forEach {
                        Text(it, fontFamily = FontFamily.Monospace, fontSize = 24.sp, fontWeight = FontWeight.Medium,
                            color = d.colors.ink, textAlign = TextAlign.Center, modifier = Modifier.padding(vertical = 6.dp))
                    }
                }
            }
        }
        Spacer(Modifier.height(20.dp))
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(d.cardRadius)).clickable { confirmed = !confirmed }.padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CheckBadge(confirmed, 26.dp)
            Spacer(Modifier.size(14.dp))
            Text("I've written it down", style = d.title)
        }
    }
}

// ---------------------------------------------------------------------------
// Done

@Composable
fun DoneScreen(look: Look, applying: Boolean, onStart: () -> Unit) {
    val d = Lark.d
    SetupPage(
        title = if (look == Look.MAXIMAL) "You're all set!" else "All set.",
        body = if (applying) "Putting on your new look…" else "Enjoy your phone.",
        primary = if (applying) null else PageAction("Start", onClick = onStart),
    ) {
        if (applying) {
            Box(Modifier.fillMaxWidth().padding(top = 24.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = d.colors.accent)
            }
        }
    }
}

/** A thin progress line across the top: how far through setup you are. */
@Composable
fun ProgressLine(fraction: Float) {
    val d = Lark.d
    val f by androidx.compose.animation.core.animateFloatAsState(fraction, tween(if (d.effects) 500 else 0), label = "progress")
    Box(Modifier.fillMaxWidth().height(3.dp).background(d.colors.line)) {
        Box(Modifier.fillMaxWidth(f).height(3.dp).background(d.colors.accent))
    }
}

/** "Secure element (StrongBox)" reads naturally mid-sentence as "secure element (StrongBox)". */
private fun String.lowercaseFirst() = replaceFirstChar { it.lowercase() }
