package org.larkspur.setup

import android.app.Application
import android.app.KeyguardManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.larkspur.hwsec.DeviceClass
import org.larkspur.hwsec.Hidden

/** What the Vault page shows. */
sealed interface VaultUi {
    data object Checking : VaultUi
    data class NoChip(val tpmWithoutKeystore: Boolean) : VaultUi
    data class NeedsLock(val chip: String) : VaultUi
    data class Ready(val chip: String, val bootWarning: Boolean) : VaultUi
    data object Enrolling : VaultUi
    data class On(val chip: String, val canLock: Boolean = true) : VaultUi
    data class Failed(val why: String) : VaultUi
}

/** What the owner check (after a factory reset) shows. */
data class OwnerCheck(val canUsePreviousLock: Boolean, val canUseCode: Boolean, val error: String? = null)

/** All setup state. Survives the activity being recreated (e.g. a language change). */
class SetupModel(app: Application) : AndroidViewModel(app) {
    private val ctx get() = getApplication<Application>()
    private val vault = VaultClient(app)

    val osName: String = Hidden.prop("ro.larkspur.name").ifEmpty { app.getString(R.string.default_os_name) }
    val defaultStyle: String = Hidden.prop("ro.larkspur.style.default", "ask")
    val device: DeviceClass = DeviceClass.current()
    val accentMinimal = StylePlanner.parseColor(Hidden.prop("ro.larkspur.accent.minimal"), 0xFF4F6D7A.toInt())
    val accentMaximal = StylePlanner.parseColor(Hidden.prop("ro.larkspur.accent.maximal"), 0xFFE0533D.toInt())

    var steps by mutableStateOf(Flow.steps(FlowInput(defaultStyle, ownerCheckNeeded = false, recoveryCodeToShow = false)))
        private set
    var step by mutableStateOf(Step.WELCOME)
        private set
    var movingForward by mutableStateOf(true)
        private set
    var ready by mutableStateOf(false)
        private set

    var style by mutableStateOf<Style?>(
        when (Flow.initialStyle(defaultStyle)) { Look.MINIMAL -> Style.MINIMAL; Look.MAXIMAL -> Style.MAXIMAL; else -> null },
    )
    var dark by mutableStateOf(false)
    val look: Look get() = when (style) { Style.MINIMAL -> Look.MINIMAL; Style.MAXIMAL -> Look.MAXIMAL; null -> Look.NEUTRAL }

    var connected by mutableStateOf(false)
        private set
    var screenLocked by mutableStateOf(false)
        private set
    var vaultUi by mutableStateOf<VaultUi>(VaultUi.Checking)
        private set
    var recoveryCode by mutableStateOf<String?>(null)
        private set
    var ownerCheck by mutableStateOf<OwnerCheck?>(null)
        private set
    var applying by mutableStateOf(false)
        private set

    init {
        dark = (app.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        watchNetwork()
        viewModelScope.launch {
            // Was this phone reset while protected? Then the owner must prove it's theirs first.
            val frp = withContext(Dispatchers.IO) { vault.frpState() }
            val record = frp?.getBoolean("record") == true
            val active = frp?.getBoolean("frameworkActive") == true
            if (record || active) {
                ownerCheck = OwnerCheck(canUsePreviousLock = active, canUseCode = record)
                steps = Flow.steps(FlowInput(defaultStyle, ownerCheckNeeded = true, recoveryCodeToShow = false))
                step = Step.VERIFY_OWNER
            }
            ready = true
        }
        refresh()
    }

    fun refresh() {
        screenLocked = ctx.getSystemService(KeyguardManager::class.java).isDeviceSecure
        if (vaultUi is VaultUi.Enrolling) return
        viewModelScope.launch {
            val s = withContext(Dispatchers.Default) { vault.status() }
            vaultUi = when {
                s == null -> VaultUi.NoChip(false)
                s.getBoolean("enrolled") -> VaultUi.On(s.getString("chipLabel").orEmpty(), s.getBoolean("adminActive"))
                !s.getBoolean("available") -> VaultUi.NoChip(s.getBoolean("tpmPresent"))
                !s.getBoolean("screenLock") -> VaultUi.NeedsLock(s.getString("chipLabel").orEmpty())
                else -> VaultUi.Ready(s.getString("chipLabel").orEmpty(), s.getBoolean("bootWarning"))
            }
        }
    }

    fun next() {
        movingForward = true
        step = Flow.next(steps, step)
    }

    fun back(): Boolean {
        val prev = Flow.previous(steps, step) ?: return false
        movingForward = false
        step = prev
        return true
    }

    fun turnOnVault() {
        vaultUi = VaultUi.Enrolling
        viewModelScope.launch {
            val r = withContext(Dispatchers.Default) { vault.enroll() }
            if (r?.getBoolean("ok") == true) {
                val s = vault.status()
                vaultUi = VaultUi.On(s?.getString("chipLabel").orEmpty(), s?.getBoolean("adminActive") == true)
                if (r.getBoolean("frpArmed")) {
                    recoveryCode = r.getString("recoveryCode")
                    steps = Flow.steps(FlowInput(defaultStyle, ownerCheckNeeded = false, recoveryCodeToShow = true))
                }
                // Stay on the Vault page if it still needs the one-tap permission.
                if ((vaultUi as VaultUi.On).canLock) next()
            } else {
                vaultUi = VaultUi.Failed(r?.getString("reason") ?: "The Vault app did not answer.")
            }
        }
    }

    fun ownerVerifiedBySystem() = viewModelScope.launch {
        val ok = withContext(Dispatchers.IO) { vault.previousLockConfirmed() }
        if (ok) ownerPassed() else ownerCheck = ownerCheck?.copy(error = "That didn't unlock the phone. Try again.")
    }

    fun tryRecoveryCode(code: String) = viewModelScope.launch {
        val ok = withContext(Dispatchers.Default) { vault.unlockWithRecoveryCode(code) }
        if (ok) ownerPassed() else ownerCheck = ownerCheck?.copy(error = "That code isn't right. Check it and try again.")
    }

    private fun ownerPassed() {
        ownerCheck = null
        steps = Flow.steps(FlowInput(defaultStyle, ownerCheckNeeded = false, recoveryCodeToShow = false))
        movingForward = true
        step = Step.WELCOME
    }

    fun plan(): StylePlan = StylePlanner.plan(style ?: Style.MINIMAL, device, dark, accentMinimal, accentMaximal)

    fun applyAndFinish(onDone: () -> Unit) {
        if (applying) return
        applying = true
        viewModelScope.launch {
            withContext(Dispatchers.Default) { StyleApplier(ctx).apply(plan()) }
            onDone()
        }
    }

    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            connected = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        }
        override fun onLost(network: Network) { connected = false }
    }

    private fun watchNetwork() {
        ctx.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(netCallback)
    }

    override fun onCleared() {
        runCatching { ctx.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(netCallback) }
    }
}
