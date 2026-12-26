package dev.remoteaudio.control.ui

/**
 * Deterministic geometry for the contained Now Playing card. Pure Kotlin so
 * short-screen, narrow-width and large-font behavior is covered by JVM tests.
 */
internal data class NowPlayingLayout(
    val artworkSizeDp: Float,
    val cardPaddingDp: Float,
    val fallbackScroll: Boolean,
    val compact: Boolean,
)

internal fun computeNowPlayingLayout(
    maxWidthDp: Float,
    maxHeightDp: Float,
    fontScale: Float,
    extraChrome: Boolean,
): NowPlayingLayout {
    val compact = maxHeightDp < 720f
    val horizontalMargin = if (maxWidthDp < 340f) 8f else 12f
    val cardPadding = if (compact) 14f else 18f
    val contentWidth = (maxWidthDp - horizontalMargin * 2f - cardPadding * 2f).coerceAtLeast(0f)
    val heightFactor = when {
        extraChrome -> 0.30f
        compact -> 0.34f
        else -> 0.42f
    }
    val artworkSize = minOf(
        contentWidth,
        360f,
        maxWidthDp * 0.72f,
        maxHeightDp * heightFactor,
    ).coerceAtLeast(88f)
    val fallbackScroll = maxHeightDp < 720f ||
        fontScale >= 1.3f ||
        (extraChrome && maxHeightDp < 800f)
    return NowPlayingLayout(
        artworkSizeDp = artworkSize,
        cardPaddingDp = cardPadding,
        fallbackScroll = fallbackScroll,
        compact = compact,
    )
}
