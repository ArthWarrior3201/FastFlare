package org.larkspur.setup.ui

import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.larkspur.setup.Style

/**
 * A tappable card holding a tiny home screen drawn in that style. Drawn with
 * shapes, not screenshots, so it is crisp at any density and costs no APK size.
 */
@Composable
fun StyleCard(
    style: Style,
    selected: Boolean,
    accent: Color,
    dark: Boolean,
    title: String,
    caption: String,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val d = Lark.d
    val ring by animateDpAsState(if (selected) 2.5.dp else 1.dp, label = "ring")
    val scale by animateFloatAsState(
        if (selected || !d.effects) 1f else 0.97f,
        spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessLow), label = "lift",
    )
    Column(
        modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .clip(RoundedCornerShape(d.cardRadius))
            .background(d.colors.surface.copy(alpha = 0.85f))
            .border(ring, if (selected) d.colors.accent else d.colors.line, RoundedCornerShape(d.cardRadius))
            .clickable(role = Role.RadioButton, onClick = onClick)
            .semantics { this.selected = selected; contentDescription = "$title. $caption" }
            .padding(14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        MiniPhone(style, accent, dark, Modifier.fillMaxWidth().aspectRatio(0.56f))
        Spacer(Modifier.height(14.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            CheckBadge(selected, 20.dp)
            Spacer(Modifier.size(10.dp))
            Text(
                title,
                style = d.title.copy(
                    fontWeight = if (style == Style.MAXIMAL) FontWeight.Black else FontWeight.Light,
                    fontSize = 20.sp,
                ),
            )
        }
        Spacer(Modifier.height(4.dp))
        Text(caption, style = d.body.copy(fontSize = 13.sp, lineHeight = 18.sp))
    }
}

@Composable
private fun MiniPhone(style: Style, accent: Color, dark: Boolean, modifier: Modifier) {
    val max = style == Style.MAXIMAL
    val screenBg = when {
        max && dark -> Color(0xFF1A0E12)
        max -> Color(0xFFFFEDE4)
        dark -> Color(0xFF121415)
        else -> Color(0xFFF1F1EE)
    }
    val ink = if (dark) Color(0xFFF2F2EF) else Color(0xFF17191B)
    val corner = if (max) 22.dp else 14.dp
    Box(
        modifier
            .clip(RoundedCornerShape(corner))
            .background(screenBg)
            .border(1.dp, ink.copy(alpha = 0.12f), RoundedCornerShape(corner)),
    ) {
        if (max) {
            Canvas(Modifier.fillMaxSize()) {
                val r = size.maxDimension * 0.7f
                drawCircle(Brush.radialGradient(listOf(accent.copy(alpha = 0.75f), Color.Transparent), Offset(0f, size.height * 0.15f), r), r, Offset(0f, size.height * 0.15f))
                drawCircle(Brush.radialGradient(listOf(Color(0xFFFFB648).copy(alpha = 0.6f), Color.Transparent), Offset(size.width, size.height * 0.6f), r), r, Offset(size.width, size.height * 0.6f))
            }
        }
        Column(Modifier.fillMaxSize().padding(12.dp)) {
            Text(
                "9:41",
                color = ink,
                fontSize = if (max) 30.sp else 22.sp,
                fontWeight = if (max) FontWeight.Black else FontWeight.ExtraLight,
                lineHeight = 30.sp,
            )
            Spacer(Modifier.height(8.dp))
            // A widget: flat hairline card vs. bold accent block.
            Box(
                Modifier.fillMaxWidth().height(if (max) 46.dp else 30.dp)
                    .clip(RoundedCornerShape(if (max) 16.dp else 8.dp))
                    .background(if (max) accent else ink.copy(alpha = 0.06f)),
            )
            Spacer(Modifier.weight(1f))
            val icons = if (max) 4 else 4
            repeat(2) { row ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    repeat(icons) { i ->
                        val shape = if (max) RoundedCornerShape(40) else RoundedCornerShape(28)
                        val tint = when {
                            !max -> ink.copy(alpha = if ((row + i) % 3 == 0) 0.75f else 0.16f)
                            (row + i) % 3 == 0 -> accent
                            (row + i) % 3 == 1 -> Color(0xFFFFB648)
                            else -> Color(0xFF7B5CFF)
                        }
                        Box(Modifier.size(if (max) 22.dp else 18.dp).clip(shape).background(tint))
                    }
                }
                Spacer(Modifier.height(8.dp))
            }
            Box(
                Modifier.fillMaxWidth().height(if (max) 26.dp else 22.dp)
                    .clip(if (max) CircleShape else RoundedCornerShape(8.dp))
                    .background(ink.copy(alpha = if (max) 0.12f else 0.07f)),
            )
        }
    }
}
