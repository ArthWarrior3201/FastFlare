package org.larkspur.setup

import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.larkspur.hwsec.DeviceClass
import org.larkspur.hwsec.Hidden
import org.larkspur.setup.ui.Backdrop
import org.larkspur.setup.ui.LarkTheme
import org.larkspur.setup.ui.PageAction
import org.larkspur.setup.ui.StyleScreen

/** "Style" in the app drawer: switch between Minimal and Maximal after setup. */
class StyleActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val device = DeviceClass.current()
        val accentMin = StylePlanner.parseColor(Hidden.prop("ro.larkspur.accent.minimal"), 0xFF4F6D7A.toInt())
        val accentMax = StylePlanner.parseColor(Hidden.prop("ro.larkspur.accent.maximal"), 0xFFE0533D.toInt())
        val startDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val startStyle = StyleApplier.current(this) ?: Style.MINIMAL
        setContent {
            var style by remember { mutableStateOf(startStyle) }
            var dark by remember { mutableStateOf(startDark) }
            var busy by remember { mutableStateOf(false) }
            val scope = rememberCoroutineScope()
            val look = if (style == Style.MAXIMAL) Look.MAXIMAL else Look.MINIMAL
            LarkTheme(look, dark, Color(accentMin), Color(accentMax), device.fullEffects) {
                Backdrop {
                    StyleScreen(
                        selected = style, dark = dark,
                        accentMinimal = Color(accentMin), accentMaximal = Color(accentMax),
                        onPick = { style = it }, onDark = { dark = it },
                        primary = PageAction(if (busy) "Applying…" else "Apply", enabled = !busy) {
                            busy = true
                            scope.launch {
                                val plan = StylePlanner.plan(style, device, dark, accentMin, accentMax)
                                withContext(Dispatchers.Default) { StyleApplier(this@StyleActivity).apply(plan) }
                                finish()
                            }
                        },
                        secondary = PageAction("Cancel") { finish() },
                    )
                }
            }
        }
    }
}
