package ai.nexuscore.mobile.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/**
 * 简单朴素的默认主题占位；视觉精修与暗色/品牌主题由 Astra 接手替换。
 */
private val PlainLightColors = lightColorScheme(
    primary = Color(0xFF265C8F),
    onPrimary = Color.White,
    surface = Color(0xFFF8F9FA),
    background = Color(0xFFFFFFFF),
    error = Color(0xFFB3261E),
)

@Composable
fun NexusTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = PlainLightColors,
        content = content,
    )
}
