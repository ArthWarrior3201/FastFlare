package org.larkspur.vault

import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Bundle
import android.os.CancellationSignal
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.larkspur.hwsec.ChipKind

/** The Vault screen: what protects this phone, and switches the owner can flip. */
class VaultActivity : ComponentActivity() {
    private var status by mutableStateOf(Bundle())
    private var newCode by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent {
            val ctx = LocalContext.current
            val dark = isSystemInDarkTheme()
            MaterialTheme(colorScheme = if (dark) dynamicDarkColorScheme(ctx) else dynamicLightColorScheme(ctx)) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    VaultScreen(status, newCode, ::onToggle, ::onLockdown, ::onNewCode, ::onTurnOff, ::onAllowLocking)
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        status = Vault.status(this)
    }

    /** Runs [action] only after the owner key inside the chip was unlocked by the owner. */
    private fun withOwner(reason: String, action: () -> Unit) {
        val cipher = runCatching { ChipKey.cipherForPrompt() }.getOrElse { return }
        BiometricPrompt.Builder(this)
            .setTitle("Confirm it's you")
            .setSubtitle(reason)
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
            .build()
            .authenticate(
                BiometricPrompt.CryptoObject(cipher), CancellationSignal(), mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val c = result.cryptoObject?.cipher ?: return
                        if (ChipKey.proveUnlocked(c)) {
                            action()
                            status = Vault.status(this@VaultActivity)
                        }
                    }
                },
            )
    }

    private fun onToggle(key: String, on: Boolean) {
        val store = VaultStore(this)
        val apply = {
            when (key) {
                "simLock" -> store.simLock = on
                "failedUnlockLockdown" -> store.failedUnlockLockdown = on
            }
            status = Vault.status(this)
        }
        // Turning a protection ON is always allowed; turning it OFF needs the owner.
        if (on) apply() else withOwner("Turn off a theft protection", apply)
    }

    private fun onLockdown() = Vault.lockdown(this, "owner pressed Lock down now")

    private fun onNewCode() = withOwner("Make a new recovery code") {
        newCode = Vault.rotateRecoveryCode(this)?.let(RecoveryCode::format)
    }

    private fun onAllowLocking() = startActivity(AdminRequest.intent(this))

    private fun onTurnOff() = withOwner("Turn off the Vault") { Vault.disable(this) }
}

@Composable
private fun VaultScreen(
    s: Bundle,
    newCode: String?,
    onToggle: (String, Boolean) -> Unit,
    onLockdown: () -> Unit,
    onNewCode: () -> Unit,
    onTurnOff: () -> Unit,
    onAllowLocking: () -> Unit,
) {
    val enrolled = s.getBoolean("enrolled")
    Column(
        Modifier.safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("Vault", style = MaterialTheme.typography.displaySmall, fontWeight = FontWeight.SemiBold)
        Text(
            when {
                !s.getBoolean("available") && s.getBoolean("tpmPresent") ->
                    "A TPM was found, but this build has no TPM-backed key store, so the Vault is off."
                !s.getBoolean("available") -> "This device has no security chip the Vault can use, so the Vault is off. Everything else works as normal."
                enrolled -> "Protected by: ${s.getString("chipLabel")}"
                else -> "Not set up. Open Settings › Security to set a screen lock, then turn the Vault on from setup."
            },
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (s.getBoolean("bootWarning")) {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                Text(
                    "The security chip reports this phone's bootloader is unlocked or its software isn't verified " +
                        "(${s.getString("bootState")}). Keys still work, but some banking apps may refuse to run.",
                    Modifier.padding(16.dp),
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
            }
        }
        AnimatedVisibility(enrolled) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Toggle("Lock when the SIM is removed", "Pulling the SIM locks the phone and turns off fingerprint/face until the PIN is entered.", s.getBoolean("simLock")) { onToggle("simLock", it) }
                Toggle("Lock down after wrong attempts", "Too many wrong PINs turns off fingerprint/face unlock.", s.getBoolean("failedUnlockLockdown")) { onToggle("failedUnlockLockdown", it) }
                Row2("Factory reset protection", if (s.getBoolean("frpArmed")) "On: a reset phone asks for your old screen lock or recovery code." else "Not available on this device.")
                if (newCode != null) {
                    Card(shape = RoundedCornerShape(16.dp)) {
                        Column(Modifier.padding(16.dp)) {
                            Text("Your new recovery code", fontWeight = FontWeight.Medium)
                            Spacer(Modifier.height(8.dp))
                            Text(newCode, fontFamily = FontFamily.Monospace, fontSize = 18.sp)
                            Text("Write it down. The old code no longer works.", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                if (!s.getBoolean("adminActive")) {
                    // Builds made from Google's prebuilt image can't switch this on silently.
                    Button(onAllowLocking, Modifier.fillMaxWidth()) { Text("Allow Vault to lock the phone") }
                }
                Button(onLockdown, Modifier.fillMaxWidth()) { Text("Lock down now") }
                if (s.getBoolean("frpArmed")) OutlinedButton(onNewCode, Modifier.fillMaxWidth()) { Text("Make a new recovery code") }
                OutlinedButton(onTurnOff, Modifier.fillMaxWidth()) { Text("Turn off the Vault") }
            }
        }
        if (s.getString("chip") == ChipKind.NONE.name) Spacer(Modifier.height(8.dp))
    }
}

@Composable
private fun Toggle(title: String, body: String, on: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(end = 12.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(on, onChange)
    }
}

@Composable
private fun Row2(title: String, body: String) = Column {
    Text(title, style = MaterialTheme.typography.titleMedium)
    Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
}
