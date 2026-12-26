package dev.remoteaudio.control.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

object AppColors {
    val Background = Color(0xFF121314)
    val Surface = Color(0xFF1B1D1E)
    val SurfaceHigh = Color(0xFF242728)
    val SurfaceHighest = Color(0xFF2E3233)
    val Border = Color(0xFF343839)
    val FallbackAccent = Color(0xFFD8F36A)
    val FallbackOnAccent = Color(0xFF171A06)
    val Accent: Color
        @Composable get() = MaterialTheme.colorScheme.primary
    val AccentDim: Color
        @Composable get() = MaterialTheme.colorScheme.primary.copy(alpha = 0.62f)
    val OnAccent: Color
        @Composable get() = MaterialTheme.colorScheme.onPrimary
    val TextPrimary = Color(0xFFF4F5EF)
    val TextSecondary = Color(0xFFA5A8A3)
    val TextMuted = Color(0xFF747873)
    val Error = Color(0xFFFF9B8F)
    val ErrorContainer = Color(0xFF3A1A17)
    val InfoContainer = Color(0xFF202B31)
    val Live = Color(0xFF8EE6A8)
}

private val RemoteAudioColors = darkColorScheme(
    primary = AppColors.FallbackAccent,
    onPrimary = AppColors.FallbackOnAccent,
    primaryContainer = Color(0xFF34401A),
    onPrimaryContainer = AppColors.FallbackAccent,
    secondary = Color(0xFFB9C0A0),
    onSecondary = Color(0xFF1A1D12),
    background = AppColors.Background,
    onBackground = AppColors.TextPrimary,
    surface = AppColors.Surface,
    onSurface = AppColors.TextPrimary,
    surfaceVariant = AppColors.SurfaceHigh,
    onSurfaceVariant = AppColors.TextSecondary,
    outline = AppColors.Border,
    error = AppColors.Error,
    onError = Color(0xFF2A0805),
    errorContainer = AppColors.ErrorContainer,
    onErrorContainer = AppColors.Error,
)

private val RemoteAudioTypography = Typography(
    headlineLarge = TextStyle(fontSize = 30.sp, lineHeight = 34.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.5).sp),
    headlineMedium = TextStyle(fontSize = 24.sp, lineHeight = 29.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.3).sp),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 25.sp, fontWeight = FontWeight.SemiBold),
    titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 21.sp, fontWeight = FontWeight.SemiBold),
    bodyLarge = TextStyle(fontSize = 15.sp, lineHeight = 21.sp),
    bodyMedium = TextStyle(fontSize = 13.sp, lineHeight = 18.sp),
    labelLarge = TextStyle(fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold),
    labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
    labelSmall = TextStyle(fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.3.sp),
)

@Composable
fun RemoteAudioTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = RemoteAudioColors,
        typography = RemoteAudioTypography,
        content = content,
    )
}
