package dev.remoteaudio.control.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import dev.remoteaudio.control.util.formatTime
import androidx.compose.material.icons.rounded.Lyrics
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.LyricsState
import dev.remoteaudio.control.data.LyricsStatus
import dev.remoteaudio.control.data.activeLyricIndex
import dev.remoteaudio.control.data.artistNamesOf
import dev.remoteaudio.control.data.lyricsStateMessage
import dev.remoteaudio.control.data.lyricsUnavailableTitle
import dev.remoteaudio.control.ui.theme.AppColors
import kotlinx.coroutines.delay
import kotlin.math.abs

private val LyricPlainColor = Color(0xFFE2E4DD)

// Shared-transition artwork renders in the transition overlay at zIndex 0f.
// Lyrics must join that overlay above it so the composed Now Playing screen
// underneath can never draw through the lyrics surface.
internal const val LYRICS_SHARED_OVERLAY_Z_INDEX = 1f
internal val LyricsFooterMinHeight = 60.dp
internal val LyricsFooterVerticalPadding = 8.dp
internal val LyricsFooterHorizontalPadding = 20.dp

internal fun shouldShowFollowAction(
    status: LyricsStatus,
    synced: Boolean,
    following: Boolean,
    activeIndex: Int,
): Boolean = status == LyricsStatus.Ready &&
    synced &&
    !following &&
    activeIndex >= 0

/**
 * Swipe-down-to-dismiss that observes the gesture in the Initial pass without
 * consuming it, so the lyrics list keeps scrolling normally.
 */
private fun Modifier.swipeDownToDismiss(enabled: Boolean, onDismiss: () -> Unit): Modifier =
    pointerInput(enabled) {
        if (!enabled) return@pointerInput
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            val pointerId = down.id
            var totalX = 0f
            var totalY = 0f
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                val change = event.changes.firstOrNull { it.id == pointerId } ?: break
                if (!change.pressed) break
                val delta = change.positionChange()
                totalX += delta.x
                totalY += delta.y
            }
            val threshold = 96.dp.toPx()
            if (totalY > threshold && totalY > abs(totalX) * 1.5f) {
                onDismiss()
            }
        }
    }

@Composable
fun LyricsScreen(ui: AppUiState, controller: ControlController, modifier: Modifier = Modifier) {
    val lyrics = ui.lyrics
    val track = ui.displayedTrack
    val palette = rememberArtworkPalette(track?.artworkUrl)
    val lyricsKey = "${lyrics.uri}\u0000${lyrics.trackKey}\u0000${ui.trackKey}"
    val listState = remember(lyricsKey) { LazyListState() }
    var following by remember(lyricsKey) { mutableStateOf(true) }

    val pollProgress = ui.isPlaying && lyrics.status == LyricsStatus.Ready && lyrics.synced
    val pausedPosition = if (ui.isPlaying) 0L else ui.positionMs
    val progress by produceState(
        initialValue = controller.currentPositionMs(),
        ui.trackKey,
        lyrics.uri,
        lyrics.status,
        lyrics.synced,
        pollProgress,
        pausedPosition,
    ) {
        value = controller.currentPositionMs()
        if (pollProgress) {
            while (true) {
                delay(250)
                value = controller.currentPositionMs()
            }
        }
    }
    val activeIndex = if (lyrics.status == LyricsStatus.Ready && lyrics.synced) {
        activeLyricIndex(lyrics.lines, progress)
    } else {
        -1
    }
    val atTop by remember(listState) {
        derivedStateOf {
            listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0
        }
    }
    val dragged by listState.interactionSource.collectIsDraggedAsState()
    val canSeek = !ui.transportDisabled && ui.capabilities.seek == true && ui.durationMs > 0L
    val dismissEnabled = lyrics.status != LyricsStatus.Ready || atTop

    // Only an actual user drag pauses follow; programmatic animateScrollToItem
    // does not emit drag interactions, so there is no auto-scroll race.
    LaunchedEffect(dragged) {
        if (dragged) following = false
    }
    LaunchedEffect(activeIndex, following, lyrics.status, lyrics.synced, lyricsKey) {
        if (following && lyrics.status == LyricsStatus.Ready && lyrics.synced && activeIndex >= 0) {
            // LazyColumn contentPadding is already part of the item placement:
            // scrollToItem(index, 0) aligns the active line with topPadding.
            // Do not pass -topPadding here or the active line moves down twice.
            listState.animateScrollToItem(activeIndex)
        }
    }

    val showFollowAction = shouldShowFollowAction(
        status = lyrics.status,
        synced = lyrics.synced,
        following = following,
        activeIndex = activeIndex,
    )

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(
                    listOf(palette.backgroundTop, palette.backgroundBottom, AppColors.Background),
                ),
            )
            .swipeDownToDismiss(dismissEnabled) { controller.closeLyrics() }
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp),
            ) {
                IconButton(onClick = { controller.closeLyrics() }) {
                    Icon(
                        Icons.Rounded.ArrowBack,
                        contentDescription = "Back",
                        tint = AppColors.TextSecondary,
                    )
                }
                Artwork(track?.artworkUrl, modifier = Modifier.size(44.dp))
                Spacer(Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        track?.title?.takeIf { it.isNotBlank() } ?: "Now playing",
                        color = AppColors.TextPrimary,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!track?.artist.isNullOrBlank()) {
                        ArtistLinks(
                            names = artistNamesOf(track?.artist),
                            color = AppColors.TextSecondary,
                            style = MaterialTheme.typography.labelSmall,
                            linkColor = AppColors.TextSecondary,
                            onOpenArtist = { name -> controller.openArtistByName(name) },
                        )
                    }
                }
                IconButton(
                    enabled = !ui.miniPlayDisabled,
                    onClick = { controller.togglePlay() },
                    modifier = Modifier.background(palette.accent, CircleShape),
                ) {
                    Icon(
                        if (ui.isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                        contentDescription = if (ui.isPlaying) "Pause" else "Play",
                        tint = palette.onAccent,
                    )
                }
            }

            if (lyrics.synced && ui.durationMs > 0) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(formatTime(progress), color = palette.accent, style = MaterialTheme.typography.labelMedium)
                    androidx.compose.material3.LinearProgressIndicator(
                        progress = { (progress.toFloat() / ui.durationMs).coerceIn(0f, 1f) },
                        modifier = Modifier.weight(1f).height(3.dp),
                        color = palette.accent,
                        trackColor = Color.White.copy(alpha = 0.15f),
                        drawStopIndicator = {},
                        gapSize = 0.dp,
                    )
                    Text(formatTime(ui.durationMs), color = palette.textSecondary, style = MaterialTheme.typography.labelMedium)
                }
            }
            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                when (lyrics.status) {
                    LyricsStatus.Idle, LyricsStatus.Loading -> LyricsCenteredState {
                        CircularProgressIndicator(
                            modifier = Modifier.size(30.dp),
                            strokeWidth = 2.dp,
                            color = AppColors.Accent,
                        )
                        Spacer(Modifier.height(12.dp))
                        Text(
                            "Looking for lyrics\u2026",
                            color = AppColors.TextSecondary,
                            style = MaterialTheme.typography.bodyLarge,
                            textAlign = TextAlign.Center,
                        )
                    }

                    LyricsStatus.Failed -> LyricsCenteredState {
                        Text(
                            "Lyrics unavailable",
                            color = AppColors.TextPrimary,
                            style = MaterialTheme.typography.titleLarge,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            lyricsStateMessage(lyrics),
                            color = AppColors.TextSecondary,
                            style = MaterialTheme.typography.bodyLarge,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(16.dp))
                        OutlinedButton(
                            onClick = { controller.retryLyrics() },
                            shape = RoundedCornerShape(999.dp),
                            border = BorderStroke(1.dp, AppColors.Accent.copy(alpha = 0.7f)),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = AppColors.Accent),
                        ) {
                            Text("Try again", fontWeight = FontWeight.SemiBold)
                        }
                    }

                    LyricsStatus.Unavailable -> LyricsCenteredState {
                        Box(
                            modifier = Modifier
                                .size(60.dp)
                                .background(AppColors.Accent.copy(alpha = 0.1f), CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.Lyrics,
                                contentDescription = null,
                                tint = AppColors.Accent,
                                modifier = Modifier.size(28.dp),
                            )
                        }
                        Spacer(Modifier.height(12.dp))
                        Text(
                            lyricsUnavailableTitle(lyrics.reason),
                            color = AppColors.TextPrimary,
                            style = MaterialTheme.typography.titleLarge,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            lyricsStateMessage(lyrics),
                            color = AppColors.TextSecondary,
                            style = MaterialTheme.typography.bodyLarge,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(horizontal = 18.dp),
                        )
                    }

                    LyricsStatus.Ready -> if (lyrics.synced) {
                        SyncedLyricsList(
                            lyrics = lyrics,
                            listState = listState,
                            activeIndex = activeIndex,
                            accent = palette.accent,
                            canSeek = canSeek,
                            onSeek = { controller.seekTo(it) },
                        )
                    } else {
                        PlainLyricsList(lyrics = lyrics, listState = listState)
                    }
                }
            }
            // Keep the Follow action in a dedicated footer below the scroll
            // viewport so it never covers lyric lines. The footer only takes
            // space while manual scrolling shows the action, and sits inside
            // the safe-drawing inset so it clears the gesture bar.
            if (showFollowAction) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = LyricsFooterMinHeight)
                        .padding(
                            horizontal = LyricsFooterHorizontalPadding,
                            vertical = LyricsFooterVerticalPadding,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Button(
                        onClick = { following = true },
                        shape = RoundedCornerShape(999.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = palette.accent,
                            contentColor = palette.onAccent,
                        ),
                        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp),
                    ) {
                        Text("Follow current line", fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}

@Composable
private fun LyricsCenteredState(content: @Composable () -> Unit) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 28.dp, vertical = 24.dp),
    ) {
        content()
    }
}

@Composable
private fun SyncedLyricsList(
    lyrics: LyricsState,
    listState: LazyListState,
    activeIndex: Int,
    accent: Color,
    canSeek: Boolean,
    onSeek: (Long) -> Unit,
) {
    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val topPadding = (maxHeight * 0.32f).coerceAtLeast(72.dp)
        // Leave enough trailing space for the final lines to reach the same
        // upper-third placement as the rest of the lyrics.
        val bottomPadding = (maxHeight * 0.68f).coerceAtLeast(160.dp)
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize()
                .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
                .drawWithContent {
                    drawContent()
                    drawRect(Brush.verticalGradient(
                        0f to Color.Transparent, 0.07f to Color.Black,
                        0.91f to Color.Black, 1f to Color.Transparent,
                    ), blendMode = BlendMode.DstIn)
                },
            contentPadding = PaddingValues(
                start = 14.dp,
                end = 14.dp,
                top = topPadding,
                bottom = bottomPadding,
            ),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            itemsIndexed(lyrics.lines) { index, line ->
                val active = index == activeIndex
                val ink by animateColorAsState(
                    when {
                        active -> accent
                        index < activeIndex -> Color(0xFF92969A)
                        else -> Color(0xFFD3D6D8)
                    }, label = "Lyric emphasis",
                )
                val lineModifier = Modifier
                    .fillMaxWidth()
                    .semantics { selected = active }
                    .then(
                        if (canSeek) {
                            Modifier.clickable(role = Role.Button) { onSeek(line.startTimeMs) }
                        } else {
                            Modifier
                        },
                    )
                    .padding(horizontal = 8.dp, vertical = 10.dp)
                Text(
                    text = line.text,
                    color = ink,
                    style = MaterialTheme.typography.titleLarge.copy(
                        fontSize = 24.sp,
                        lineHeight = 31.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.4).sp,
                    ),
                    modifier = lineModifier,
                )
            }
        }
    }
}

@Composable
private fun PlainLyricsList(lyrics: LyricsState, listState: LazyListState) {
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 22.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        itemsIndexed(lyrics.lines) { _, line ->
            if (line.text.isBlank()) {
                Spacer(Modifier.height(10.dp))
            } else {
                Text(
                    text = line.text,
                    color = LyricPlainColor,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontSize = 20.sp,
                        lineHeight = 30.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 2.dp),
                )
            }
        }
    }
}
