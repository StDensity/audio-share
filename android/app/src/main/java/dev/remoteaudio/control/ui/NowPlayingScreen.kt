package dev.remoteaudio.control.ui

import androidx.compose.animation.BoundsTransform
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Lyrics
import androidx.compose.material.icons.rounded.Favorite
import androidx.compose.material.icons.rounded.FavoriteBorder
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.QueueMusic
import androidx.compose.material.icons.rounded.Repeat
import androidx.compose.material.icons.rounded.RepeatOne
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material.icons.rounded.VolumeOff
import androidx.compose.material.icons.rounded.VolumeUp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.SliderState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.AudioTone
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.LOGIN_REQUIRED_HINT
import dev.remoteaudio.control.data.MainTab
import dev.remoteaudio.control.data.PlaybackTransport
import dev.remoteaudio.control.data.PlaybackTransportPreference
import dev.remoteaudio.control.data.artistNamesOf
import android.widget.Toast
import androidx.compose.ui.platform.LocalContext
import dev.remoteaudio.control.data.playbackShowsTrack
import dev.remoteaudio.control.data.sleepTimerSummary
import dev.remoteaudio.control.data.spotifyTrackUri
import dev.remoteaudio.control.data.trackDisplay
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.formatTime
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.abs
import kotlin.math.roundToInt

private const val PLAYER_SEEK_TICK_DIVISIONS = 25
private const val SEEK_POSITION_ACK_TOLERANCE_MS = 1_250L
private const val SEEK_POSITION_ACK_TIMEOUT_MS = 5_000L

private data class PendingSeekPreview(
    val positionMs: Long,
    val trackIdentity: String,
    val requestId: Long,
)

private fun connectionColor(kind: String): Color = when (kind) {
    "connected" -> AppColors.Live
    "stale" -> Color(0xFFFFC266)
    "starting", "stopping" -> Color(0xFFFFC266)
    else -> AppColors.TextMuted
}

private fun seekTickIndex(value: Float, maxValue: Float): Int {
    val fraction = if (maxValue > 0f) value / maxValue else 0f
    return (fraction.coerceIn(0f, 1f) * PLAYER_SEEK_TICK_DIVISIONS)
        .toInt()
        .coerceIn(0, PLAYER_SEEK_TICK_DIVISIONS - 1)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PlayerSlider(
    value: Float,
    onValueChange: (Float) -> Unit,
    onValueChangeFinished: () -> Unit,
    valueRange: ClosedFloatingPointRange<Float>,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    trackHeight: Dp,
    thumbSize: Dp,
    activeColor: Color,
    inactiveColor: Color,
    thumbColor: Color,
    tickMarks: Boolean = false,
) {
    val disabledThumb = AppColors.TextMuted
    val disabledTrack = AppColors.SurfaceHigh
    val thumbColorState = if (enabled) thumbColor else disabledThumb
    val activeColorState = if (enabled) activeColor else disabledTrack
    val inactiveColorState = if (enabled) inactiveColor else disabledTrack
    val colors = SliderDefaults.colors(
        thumbColor = thumbColor,
        activeTrackColor = activeColor,
        inactiveTrackColor = inactiveColor,
        disabledThumbColor = disabledThumb,
        disabledActiveTrackColor = disabledTrack,
        disabledInactiveTrackColor = disabledTrack,
    )
    // The seek range changes when a track loads or playback moves to another song.
    val sliderState = remember(valueRange) { SliderState(value = value, trackRange = valueRange) }
    sliderState.value = value
    Slider(
        state = sliderState,
        onValueChange = onValueChange,
        modifier = modifier,
        enabled = enabled,
        onValueChangeFinished = onValueChangeFinished,
        colors = colors,
        thumb = {
            // Keep Material touch and endpoint geometry, draw both parts on one axis.
            Spacer(Modifier.size(thumbSize))
        },
        track = { state ->
            val range = state.trackRange.endInclusive - state.trackRange.start
            val fraction = if (range > 0f) {
                ((state.value - state.trackRange.start) / range).coerceIn(0f, 1f)
            } else {
                0f
            }
            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(thumbSize),
            ) {
                val heightPx = trackHeight.toPx()
                val y = size.height / 2f
                val radius = CornerRadius(heightPx / 2f)
                drawRoundRect(
                    color = inactiveColorState,
                    topLeft = Offset(0f, y - heightPx / 2f),
                    size = Size(size.width, heightPx),
                    cornerRadius = radius,
                )
                if (tickMarks) {
                    val tickTop = y - heightPx / 2f - 5.dp.toPx()
                    val tickBottom = tickTop + 3.dp.toPx()
                    for (index in 1 until PLAYER_SEEK_TICK_DIVISIONS) {
                        val x = size.width * index / PLAYER_SEEK_TICK_DIVISIONS.toFloat()
                        drawLine(
                            color = Color.White.copy(alpha = if (enabled) 0.22f else 0.10f),
                            start = Offset(x, tickTop),
                            end = Offset(x, tickBottom),
                            strokeWidth = 1.dp.toPx(),
                        )
                    }
                }
                if (fraction > 0f) {
                    drawRoundRect(
                        color = activeColorState,
                        topLeft = Offset(0f, y - heightPx / 2f),
                        size = Size(size.width * fraction, heightPx),
                        cornerRadius = radius,
                    )
                }
                drawCircle(thumbColorState, thumbSize.toPx() / 2f, Offset(size.width * fraction, y))
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalSharedTransitionApi::class)
@Composable
fun NowPlayingScreen(
    ui: AppUiState,
    controller: ControlController,
    sharedTransitionScope: SharedTransitionScope? = null,
    sharedElementVisible: Boolean = true,
) {
    val playback = ui.playback
    val sourceTrack = ui.displayedTrack ?: ui.state?.track
    val visibleTrack = playbackShowsTrack(playback, sourceTrack)
    val track = if (visibleTrack) sourceTrack else null
    val display = trackDisplay(playback, track)
    val playing = ui.isPlaying
    val duration = ui.durationMs
    val haptics = rememberAppHaptics()
    val reducedMotion = rememberReducedMotion()
    val artworkUrl = if (visibleTrack) track?.artworkUrl else null
    val palette = rememberArtworkPalette(artworkUrl)
    val accent by animateColorAsState(
        targetValue = palette.accent,
        animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
        label = "player-accent",
    )
    val onAccent by animateColorAsState(
        targetValue = palette.onAccent,
        animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
        label = "player-on-accent",
    )
    val backgroundTop by animateColorAsState(
        targetValue = palette.backgroundTop,
        animationSpec = tween(durationMillis = 480, easing = FastOutSlowInEasing),
        label = "player-background-top",
    )
    val backgroundBottom by animateColorAsState(
        targetValue = palette.backgroundBottom,
        animationSpec = tween(durationMillis = 480, easing = FastOutSlowInEasing),
        label = "player-background-bottom",
    )
    val textPrimary by animateColorAsState(
        targetValue = palette.textPrimary,
        animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
        label = "player-text-primary",
    )
    val textSecondary by animateColorAsState(
        targetValue = palette.textSecondary,
        animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
        label = "player-text-secondary",
    )
    val progressState = produceState(
        initialValue = controller.currentPositionMs(),
        ui.isPlaying,
        ui.trackKey,
        duration,
    ) {
        while (true) {
            value = controller.currentPositionMs()
            delay(500)
        }
    }
    val progress by progressState
    var seekPreview by remember { mutableStateOf<Float?>(null) }
    var pendingSeekPreview by remember { mutableStateOf<PendingSeekPreview?>(null) }
    var seekRequestId by remember { mutableStateOf(0L) }
    var volumeDrag by remember { mutableStateOf<Int?>(null) }
    var menuExpanded by remember { mutableStateOf(false) }
    var showConnectionDetails by remember { mutableStateOf(false) }
    var showSpotifyMissing by remember { mutableStateOf(false) }
    val caps = ui.capabilities
    val disabled = ui.transportDisabled
    val seekDisabled = disabled || caps.seek != true || duration <= 0L
    val volumeDisabled = disabled || caps.volume != true
    val repeatLabel = when (ui.repeatMode) {
        "track" -> "Repeat one"
        "context" -> "Repeat all"
        else -> "Repeat off"
    }
    val like = ui.like
    val likeLiked = like.ready && like.liked
    val likeEnabled = like.canRetryOrToggle && like.uri.isNotBlank()
    val likeLabel = when {
        like.busy -> "Updating favorite"
        like.loading -> "Checking favorite"
        like.failed -> "Retry favorite"
        !like.ready -> "Favorite unavailable"
        likeLiked -> "Unlike"
        else -> "Like"
    }
    val context = LocalContext.current
    val currentTrackUri = if (visibleTrack) spotifyTrackUri(track) else null
    val trackIdentity = "${ui.trackKey}|${currentTrackUri.orEmpty()}"
    var seekHapticTick by remember(currentTrackUri) { mutableStateOf<Int?>(null) }
    LaunchedEffect(pendingSeekPreview, trackIdentity) {
        val pending = pendingSeekPreview ?: return@LaunchedEffect
        if (pending.trackIdentity != trackIdentity) {
            pendingSeekPreview = null
            return@LaunchedEffect
        }
        withTimeoutOrNull(SEEK_POSITION_ACK_TIMEOUT_MS) {
            snapshotFlow { progressState.value }.first { reportedPosition ->
                abs(reportedPosition - pending.positionMs) <= SEEK_POSITION_ACK_TOLERANCE_MS
            }
        }
        if (pendingSeekPreview?.requestId == pending.requestId) {
            pendingSeekPreview = null
        }
    }
    val optimisticSeekPosition = pendingSeekPreview
        ?.takeIf { it.trackIdentity == trackIdentity }
        ?.positionMs
        ?.toFloat()
    val displayedSeekPosition = seekPreview ?: optimisticSeekPosition ?: progress.toFloat()
    val confirmedLiked = currentTrackUri != null &&
        like.ready &&
        like.liked &&
        like.uri == currentTrackUri
    var likePulseState by remember(currentTrackUri) {
        mutableStateOf(LikePulseState(trackUri = currentTrackUri))
    }
    val heartAlpha = remember { Animatable(0f) }
    val heartScale = remember { Animatable(0.62f) }
    LaunchedEffect(currentTrackUri) {
        heartAlpha.snapTo(0f)
        heartScale.snapTo(0.62f)
    }
    LaunchedEffect(
        currentTrackUri,
        confirmedLiked,
        likePulseState.armed,
        like.loading,
        like.busy,
        like.ready,
        like.failed,
    ) {
        val previous = likePulseState
        val next = previous.observe(
            confirmedLiked = confirmedLiked,
            ready = like.ready,
            loading = like.loading,
            busy = like.busy,
            failed = like.failed,
        )
        if (next != previous) {
            likePulseState = next
            if (next.token != previous.token) {
                haptics.likeConfirmed()
            }
        }
    }
    LaunchedEffect(currentTrackUri, likePulseState.token) {
        if (likePulseState.token == 0) return@LaunchedEffect
        if (reducedMotion) {
            heartScale.snapTo(1f)
            heartAlpha.snapTo(0.9f)
            delay(550)
            heartAlpha.snapTo(0f)
        } else {
            heartScale.snapTo(0.62f)
            heartAlpha.snapTo(0f)
            coroutineScope {
                launch {
                    heartScale.animateTo(
                        targetValue = 1f,
                        animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
                    )
                }
                launch {
                    heartAlpha.animateTo(
                        targetValue = 1f,
                        animationSpec = tween(durationMillis = 140, easing = FastOutSlowInEasing),
                    )
                }
            }
            delay(360)
            heartAlpha.animateTo(
                targetValue = 0f,
                animationSpec = tween(durationMillis = 220, easing = FastOutSlowInEasing),
            )
        }
    }
    val streamInfo = ui.state?.stream
    val codec = streamInfo?.codec?.replaceFirstChar { it.uppercase() } ?: "Opus"
    val bitrate = streamInfo?.bitrateKbps ?: 128
    val playEnabled = !(ui.busy || ui.lifecycleBusy) && (ui.canStartLifecycle || !ui.playDisabled)
    val actionableAudio = ui.audioState.takeIf { text ->
        text.isNotBlank() && (
            ui.audioTone == AudioTone.Error ||
                text.contains("Press play", ignoreCase = true) ||
                text.contains("Take over", ignoreCase = true)
            )
    }
    val errorText = when {
        ui.loginRequired -> LOGIN_REQUIRED_HINT
        actionableAudio != null -> actionableAudio
        else -> null
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            // Empty space in this overlay must not hit controls in the underlying tab,
            // but it must not consume events either: the dismissal gesture inspects
            // Final-pass consumption from sliders, buttons and scroll containers.
            .pointerInput(Unit) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        if (event.changes.none { it.pressed }) break
                    }
                }
            }
            .background(AppColors.Background),
    ) {
        val fontScale = LocalDensity.current.fontScale
        val extraChrome = ui.banner != null || errorText != null
        val layout = computeNowPlayingLayout(
            maxWidthDp = maxWidth.value,
            maxHeightDp = maxHeight.value,
            fontScale = fontScale,
            extraChrome = extraChrome,
        )
        val artworkSize = layout.artworkSizeDp.dp
        val cardPadding = layout.cardPaddingDp.dp
        val fallbackScroll = layout.fallbackScroll
        val compact = layout.compact
        val horizontalMargin = if (maxWidth < 340.dp) 8.dp else 12.dp
        val verticalMargin = if (compact) 8.dp else 12.dp
        val cardShape = RoundedCornerShape(if (compact) 20.dp else 28.dp)
        val artworkShape = RoundedCornerShape(if (artworkSize < 220.dp) 16.dp else 22.dp)
        val scrollState = rememberScrollState()
        val sharedArtworkModifier = if (sharedTransitionScope != null) {
            with(sharedTransitionScope) {
                Modifier.sharedElementWithCallerManagedVisibility(
                    sharedContentState = rememberSharedContentState(key = "player-artwork"),
                    visible = sharedElementVisible,
                    boundsTransform = BoundsTransform { _, _ ->
                        tween(durationMillis = 280, easing = FastOutSlowInEasing)
                    },
                )
            }
        } else {
            Modifier
        }
        val transportSurface = AppColors.Surface.copy(alpha = 0.82f)
        val transportBorder = BorderStroke(1.dp, Color.White.copy(alpha = 0.08f))

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = horizontalMargin, vertical = verticalMargin)
                .clip(cardShape)
                .background(
                    Brush.verticalGradient(
                        listOf(backgroundTop, backgroundBottom, backgroundBottom),
                    ),
                )
                .border(1.dp, Color.White.copy(alpha = 0.09f), cardShape)
                .swipeDownToDismiss(
                    enabled = true,
                    atTop = { !fallbackScroll || scrollState.value == 0 },
                ) {
                    haptics.expandCollapse()
                    controller.closePlayer()
                }
                .then(if (fallbackScroll) Modifier.verticalScroll(scrollState) else Modifier)
                .padding(horizontal = cardPadding, vertical = if (compact) 10.dp else 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Top,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth(),
            ) {
                IconButton(onClick = { controller.closePlayer() }) {
                    Icon(
                        Icons.Rounded.ExpandMore,
                        contentDescription = "Minimize player",
                        tint = textPrimary,
                    )
                }
                Text(
                    "Now playing",
                    style = MaterialTheme.typography.labelLarge,
                    color = textSecondary,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Box {
                    IconButton(onClick = { menuExpanded = true }) {
                        Icon(
                            Icons.Rounded.MoreVert,
                            contentDescription = "Player options",
                            tint = textSecondary,
                        )
                    }
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false },
                        shape = RoundedCornerShape(20.dp),
                        containerColor = AppColors.Surface,
                        tonalElevation = 0.dp,
                        shadowElevation = 8.dp,
                        border = BorderStroke(1.dp, AppColors.Border),
                    ) {
                        DropdownMenuItem(
                            text = { Text("Open queue", color = AppColors.TextPrimary, style = MaterialTheme.typography.titleMedium) },
                            leadingIcon = {
                                Icon(Icons.Rounded.QueueMusic, contentDescription = null, tint = accent)
                            },
                            onClick = {
                                menuExpanded = false
                                controller.showTab(MainTab.Queue)
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("Open in Spotify", color = AppColors.TextPrimary, style = MaterialTheme.typography.titleMedium) },
                            leadingIcon = {
                                Icon(Icons.Rounded.OpenInNew, contentDescription = null, tint = accent)
                            },
                            onClick = {
                                menuExpanded = false
                                if (!openSpotifyAndroidApp(context)) {
                                    showSpotifyMissing = true
                                }
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("Connection details", color = AppColors.TextPrimary, style = MaterialTheme.typography.titleMedium) },
                            leadingIcon = {
                                Icon(Icons.Rounded.Info, contentDescription = null, tint = accent)
                            },
                            onClick = {
                                menuExpanded = false
                                showConnectionDetails = true
                            },
                        )
                        HorizontalDivider(color = AppColors.Border)
                        Column(
                            modifier = Modifier
                                .widthIn(min = 240.dp, max = 320.dp)
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                        ) {
                            Text(
                                "SLEEP TIMER",
                                color = AppColors.TextSecondary,
                                style = MaterialTheme.typography.labelSmall,
                            )
                            Spacer(Modifier.height(8.dp))
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                SleepTimerChip("Off", "off", ui.sleepTimerMode, accent, onAccent, Modifier.weight(1f)) { controller.setSleepTimer("off") }
                                SleepTimerChip("15m", "15", ui.sleepTimerMode, accent, onAccent, Modifier.weight(1f)) { controller.setSleepTimer("15") }
                                SleepTimerChip("30m", "30", ui.sleepTimerMode, accent, onAccent, Modifier.weight(1f)) { controller.setSleepTimer("30") }
                            }
                            Spacer(Modifier.height(6.dp))
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                SleepTimerChip("60m", "60", ui.sleepTimerMode, accent, onAccent, Modifier.weight(1f)) { controller.setSleepTimer("60") }
                                SleepTimerChip("End of track", "end", ui.sleepTimerMode, accent, onAccent, Modifier.weight(1f)) { controller.setSleepTimer("end") }
                            }
                            if (ui.sleepTimerMode != "off") {
                                Spacer(Modifier.height(8.dp))
                                val trackRemainingMs = if (duration > 0L) {
                                    (duration - (seekPreview?.toLong() ?: progress)).coerceAtLeast(0L)
                                } else {
                                    null
                                }
                                Text(
                                    sleepTimerSummary(
                                        ui.sleepTimerMode,
                                        ui.sleepTimerEndsAt,
                                        System.currentTimeMillis(),
                                        ui.isPlaying,
                                        trackRemainingMs,
                                    ),
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.labelSmall,
                                )
                            }
                        }
                        HorizontalDivider(color = AppColors.Border)
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier
                                .widthIn(min = 220.dp, max = 300.dp)
                                .padding(start = 22.dp, end = 16.dp, top = 14.dp, bottom = 14.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(9.dp)
                                    .clip(CircleShape)
                                    .background(connectionColor(ui.connectionKind)),
                            )
                            Spacer(Modifier.width(17.dp))
                            Column {
                                Text(
                                    ui.connectionText,
                                    color = AppColors.TextPrimary,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Text(
                                    "$codec \u00b7 $bitrate kbps",
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                            }
                        }
                        if (ui.canStartLifecycle || ui.canStopLifecycle) {
                            HorizontalDivider(color = AppColors.Border)
                            if (ui.canStartLifecycle) {
                                DropdownMenuItem(
                                    text = { Text("Start Spotify", color = AppColors.TextPrimary, style = MaterialTheme.typography.titleMedium) },
                                    leadingIcon = { Icon(Icons.Rounded.PlayArrow, null, tint = accent) },
                                    enabled = !ui.busy && !ui.lifecycleBusy,
                                    onClick = {
                                        menuExpanded = false
                                        controller.startSpotify()
                                    },
                                )
                            }
                            if (ui.canStopLifecycle) {
                                DropdownMenuItem(
                                    text = { Text("Stop Spotify", color = AppColors.TextPrimary, style = MaterialTheme.typography.titleMedium) },
                                    leadingIcon = { Icon(Icons.Rounded.StopCircle, null, tint = accent) },
                                    enabled = !ui.busy && !ui.lifecycleBusy,
                                    onClick = {
                                        menuExpanded = false
                                        controller.stopSpotify()
                                    },
                                )
                            }
                        }
                    }
                }
            }

            if (ui.banner != null) {
                BannerView(ui.banner) { controller.dismissBanner() }
            }
            if (ui.transportPreference == PlaybackTransportPreference.WebRtc &&
                ui.webRtcTrouble && ui.activeTransport != PlaybackTransport.Http
            ) {
                TransportTroubleNotice(ui.webRtcTroubleReason) { controller.switchToHttp() }
            }
            if (!fallbackScroll) Spacer(Modifier.weight(0.2f)) else Spacer(Modifier.height(4.dp))
            Box(
                modifier = Modifier.size(artworkSize),
                contentAlignment = Alignment.Center,
            ) {
                if (!artworkUrl.isNullOrBlank()) {
                    AmbientArtworkGlow(
                        palette = palette.copy(accent = accent, backgroundTop = backgroundTop),
                        reducedMotion = reducedMotion,
                        modifier = Modifier.requiredSize(artworkSize + 48.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .size(artworkSize)
                        .clip(artworkShape)
                        .artworkGestures(
                            swipeLeftEnabled = !disabled && caps.next == true,
                            swipeRightEnabled = !disabled && caps.previous == true,
                            onSwipeLeft = {
                                if (controller.nextTrack()) haptics.swipeCommitted()
                            },
                            onSwipeRight = {
                                if (controller.previousTrack()) haptics.swipeCommitted()
                            },
                            onDoubleTap = {
                                if (currentTrackUri != null) {
                                    val accepted = controller.likeCurrentTrack(
                                        expectedTrackKey = ui.trackKey,
                                        expectedUri = currentTrackUri,
                                    )
                                    if (accepted) {
                                        likePulseState = likePulseState.armedFor(currentTrackUri)
                                    }
                                }
                            },
                        ),
                ) {
                    Box(
                        modifier = Modifier
                            .matchParentSize()
                            .then(sharedArtworkModifier),
                    ) {
                        Artwork(
                            url = artworkUrl,
                            contentDescription = track?.title?.let { "Album artwork for $it" },
                            modifier = Modifier.matchParentSize(),
                            iconSize = if (artworkSize < 160.dp) 40.dp else 64.dp,
                            shape = artworkShape,
                        )
                    }
                    if (heartAlpha.value > 0.001f) {
                        Box(
                            modifier = Modifier.matchParentSize(),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(artworkSize * 0.34f)
                                    .graphicsLayer {
                                        scaleX = heartScale.value
                                        scaleY = heartScale.value
                                        alpha = heartAlpha.value
                                    }
                                    .clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.32f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    Icons.Rounded.Favorite,
                                    contentDescription = null,
                                    tint = Color.White,
                                    modifier = Modifier.size(artworkSize * 0.2f),
                                )
                            }
                        }
                    }
                }
            }
            if (!fallbackScroll) Spacer(Modifier.weight(0.3f)) else Spacer(Modifier.height(12.dp))

            Column(modifier = Modifier.fillMaxWidth()) {
                Text(
                    display.first,
                    color = textPrimary,
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.Start,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(4.dp))
                if (visibleTrack && !track?.artist.isNullOrBlank()) {
                    ArtistLinks(
                        names = artistNamesOf(track?.artist),
                        color = textSecondary,
                        style = MaterialTheme.typography.bodyLarge,
                        linkColor = textSecondary,
                        onOpenArtist = { name -> controller.openArtistByName(name) },
                    )
                } else {
                    Text(
                        display.second,
                        color = textSecondary,
                        style = MaterialTheme.typography.bodyLarge,
                        textAlign = TextAlign.Start,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (display.third.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        display.third,
                        color = textSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                        textAlign = TextAlign.Start,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Spacer(Modifier.height(8.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    PlayerMetaAction(
                        label = if (likeLiked) "Liked" else "Like",
                        contentDescription = likeLabel,
                        active = likeLiked,
                        enabled = likeEnabled || like.loading || like.busy,
                        accent = accent,
                        modifier = Modifier.weight(1f),
                        icon = if (likeLiked) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                    ) {
                        if (like.busy) {
                            Toast.makeText(context, "Updating favorite. Please wait.", Toast.LENGTH_SHORT).show()
                        } else if (like.loading) {
                            Toast.makeText(context, "Checking favorite. Please wait.", Toast.LENGTH_SHORT).show()
                        } else if (!like.ready) {
                            if (controller.toggleLike()) {
                                Toast.makeText(context, "Couldn't check favorite. Retrying...", Toast.LENGTH_SHORT).show()
                            }
                        } else if (controller.toggleLike() && !likeLiked) {
                            likePulseState = likePulseState.armedFor(currentTrackUri)
                        }
                    }
                    PlayerMetaAction(
                        label = "Lyrics",
                        contentDescription = "Lyrics",
                        active = ui.lyricsOpen,
                        enabled = true,
                        accent = accent,
                        modifier = Modifier.weight(1f),
                        icon = Icons.Rounded.Lyrics,
                        onClick = { controller.openLyrics() },
                    )
                    PlayerMetaAction(
                        label = "Repeat",
                        contentDescription = repeatLabel,
                        active = ui.repeatMode != "none",
                        enabled = !disabled && caps.repeat == true,
                        accent = accent,
                        modifier = Modifier.weight(1f),
                        icon = if (ui.repeatMode == "track") Icons.Rounded.RepeatOne else Icons.Rounded.Repeat,
                        onClick = { controller.cycleRepeat() },
                    )
                }
            }
            if (!fallbackScroll) Spacer(Modifier.weight(0.3f)) else Spacer(Modifier.height(12.dp))

            Column(modifier = Modifier.fillMaxWidth()) {
                PlayerSlider(
                    value = displayedSeekPosition.coerceIn(0f, duration.toFloat().coerceAtLeast(1f)),
                    onValueChange = { value ->
                        val maxValue = duration.toFloat().coerceAtLeast(1f)
                        val previousTick = seekHapticTick ?: seekTickIndex(
                            seekPreview ?: progress.toFloat(),
                            maxValue,
                        )
                        val nextTick = seekTickIndex(value, maxValue)
                        repeat(abs(nextTick - previousTick)) { haptics.lightTap() }
                        seekHapticTick = nextTick
                        seekPreview = value
                    },
                    onValueChangeFinished = {
                        val target = seekPreview
                        seekPreview = null
                        seekHapticTick = null
                        if (target != null) {
                            seekRequestId += 1L
                            pendingSeekPreview = PendingSeekPreview(
                                positionMs = target.toLong(),
                                trackIdentity = trackIdentity,
                                requestId = seekRequestId,
                            )
                            controller.seekTo(target.toLong())
                        }
                    },
                    valueRange = 0f..duration.toFloat().coerceAtLeast(1f),
                    enabled = !seekDisabled,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp),
                    trackHeight = 4.dp,
                    thumbSize = 14.dp,
                    activeColor = accent,
                    inactiveColor = AppColors.SurfaceHighest,
                    thumbColor = accent,
                    tickMarks = true,
                )
                Row(
                    horizontalArrangement = Arrangement.SpaceBetween,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        formatTime(
                            seekPreview?.toLong() ?: optimisticSeekPosition?.toLong() ?: progress,
                        ),
                        color = textSecondary,
                        style = MaterialTheme.typography.labelMedium,
                        maxLines = 1,
                    )
                    Text(
                        formatTime(duration),
                        color = textSecondary,
                        style = MaterialTheme.typography.labelMedium,
                        maxLines = 1,
                    )
                }
            }
            if (!fallbackScroll) Spacer(Modifier.weight(0.3f)) else Spacer(Modifier.height(12.dp))

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                val previousEnabled = !disabled && caps.previous == true
                TransportButton(
                    onClick = {
                        haptics.lightTap()
                        controller.previousTrack()
                    },
                    enabled = previousEnabled,
                    modifier = Modifier.weight(1f),
                    containerColor = transportSurface,
                    border = transportBorder,
                ) {
                    Icon(
                        Icons.Rounded.SkipPrevious,
                        contentDescription = "Previous track",
                        tint = if (previousEnabled) textPrimary else AppColors.TextMuted,
                        modifier = Modifier.size(30.dp),
                    )
                }
                TransportButton(
                    onClick = {
                        haptics.lightTap()
                        if (ui.canStartLifecycle) controller.startSpotify() else controller.togglePlay()
                    },
                    enabled = playEnabled,
                    modifier = Modifier.weight(1.3f),
                    containerColor = accent,
                ) {
                    if (ui.busy && !ui.canStartLifecycle) {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .size(26.dp)
                                .semantics { contentDescription = "Starting Spotify" },
                            strokeWidth = 2.5.dp,
                            color = onAccent,
                        )
                    } else {
                        Icon(
                            if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                            contentDescription = if (playing) "Pause" else "Play",
                            tint = if (playEnabled) onAccent else onAccent.copy(alpha = 0.45f),
                            modifier = Modifier.size(32.dp),
                        )
                    }
                }
                val nextEnabled = !disabled && caps.next == true
                TransportButton(
                    onClick = {
                        haptics.lightTap()
                        controller.nextTrack()
                    },
                    enabled = nextEnabled,
                    modifier = Modifier.weight(1f),
                    containerColor = transportSurface,
                    border = transportBorder,
                ) {
                    Icon(
                        Icons.Rounded.SkipNext,
                        contentDescription = "Next track",
                        tint = if (nextEnabled) textPrimary else AppColors.TextMuted,
                        modifier = Modifier.size(30.dp),
                    )
                }
            }
            if (!fallbackScroll) Spacer(Modifier.weight(0.3f)) else Spacer(Modifier.height(12.dp))

            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth(),
            ) {
                val effectiveVolume = volumeDrag ?: ui.effectiveVolumePercent
                IconButton(
                    onClick = { controller.toggleMute() },
                    enabled = !volumeDisabled,
                ) {
                    Icon(
                        if (effectiveVolume == 0) Icons.Rounded.VolumeOff else Icons.Rounded.VolumeUp,
                        contentDescription = if (effectiveVolume == 0) "Unmute" else "Mute",
                        tint = if (!volumeDisabled) textSecondary else AppColors.TextMuted,
                    )
                }
                PlayerSlider(
                    value = effectiveVolume.toFloat().coerceIn(0f, 100f),
                    onValueChange = {
                        val rounded = it.roundToInt().coerceIn(0, 100)
                        volumeDrag = rounded
                        controller.previewVolume(rounded)
                    },
                    onValueChangeFinished = {
                        val target = volumeDrag ?: ui.effectiveVolumePercent
                        volumeDrag = null
                        controller.commitVolume(target)
                    },
                    valueRange = 0f..100f,
                    enabled = !volumeDisabled,
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 6.dp),
                    trackHeight = 3.dp,
                    thumbSize = 12.dp,
                    activeColor = accent,
                    inactiveColor = AppColors.SurfaceHighest,
                    thumbColor = accent,
                )
                Text(
                    "$effectiveVolume%",
                    color = textSecondary,
                    style = MaterialTheme.typography.labelMedium,
                    modifier = Modifier.widthIn(min = 42.dp),
                    textAlign = TextAlign.End,
                    maxLines = 1,
                )
            }

            if (!fallbackScroll) Spacer(Modifier.weight(0.4f)) else Spacer(Modifier.height(4.dp))
            if (errorText != null) {
                Spacer(Modifier.height(4.dp))
                Text(
                    errorText,
                    color = AppColors.Error,
                    style = MaterialTheme.typography.bodyMedium,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    if (showConnectionDetails) {
        ConnectionDetailsDialog(ui, controller) { showConnectionDetails = false }
    }
    if (showSpotifyMissing) {
        SpotifyNotInstalledDialog { showSpotifyMissing = false }
    }
}

@Composable
private fun TransportButton(
    onClick: () -> Unit,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    containerColor: Color,
    border: BorderStroke? = null,
    content: @Composable BoxScope.() -> Unit,
) {
    val shape = RoundedCornerShape(14.dp)
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val pressOffset by animateDpAsState(
        targetValue = if (pressed && enabled) 3.dp else 0.dp,
        animationSpec = tween(durationMillis = if (pressed) 70 else 150),
        label = "transport-key-press",
    )
    val elevation by animateDpAsState(
        targetValue = if (enabled && !pressed) 3.dp else 0.dp,
        animationSpec = tween(durationMillis = if (pressed) 70 else 150),
        label = "transport-key-elevation",
    )
    val lipColor = Color(
        red = containerColor.red * 0.44f,
        green = containerColor.green * 0.44f,
        blue = containerColor.blue * 0.44f,
        alpha = 1f,
    )
    Box(modifier = modifier.height(67.dp)) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .clip(shape)
                .background(lipColor),
        )
        Surface(
            onClick = onClick,
            enabled = enabled,
            interactionSource = interactionSource,
            shape = shape,
            color = if (enabled) containerColor else containerColor.copy(alpha = 0.48f),
            tonalElevation = 0.dp,
            shadowElevation = elevation,
            border = border,
            modifier = Modifier
                .fillMaxWidth()
                .height(64.dp)
                .graphicsLayer { translationY = pressOffset.toPx() },
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.verticalGradient(
                            listOf(Color.White.copy(alpha = 0.09f), Color.Transparent),
                        ),
                    )
                    .drawBehind {
                        val inset = 12.dp.toPx()
                        drawLine(
                            color = Color.White.copy(alpha = 0.20f),
                            start = Offset(inset, 1.dp.toPx()),
                            end = Offset(size.width - inset, 1.dp.toPx()),
                            strokeWidth = 1.dp.toPx(),
                        )
                    },
                contentAlignment = Alignment.Center,
                content = content,
            )
        }
    }
}

@Composable
private fun PlayerMetaAction(
    label: String,
    contentDescription: String,
    active: Boolean,
    enabled: Boolean,
    accent: Color,
    modifier: Modifier = Modifier,
    icon: ImageVector,
    onClick: () -> Unit,
) {
    val tint = when {
        !enabled -> AppColors.TextMuted
        active -> accent
        else -> AppColors.TextSecondary
    }
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(14.dp),
        color = if (active) accent.copy(alpha = 0.12f) else Color.White.copy(alpha = 0.035f),
        contentColor = tint,
        tonalElevation = 0.dp,
        shadowElevation = 0.dp,
        border = BorderStroke(
            1.dp,
            if (active) accent.copy(alpha = 0.28f) else Color.White.copy(alpha = 0.07f),
        ),
        modifier = modifier.height(48.dp),
    ) {
        Row(
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxSize()
                .semantics { this.contentDescription = contentDescription },
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(5.dp))
            Text(
                label,
                color = tint,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun AmbientArtworkGlow(
    palette: PlayerColors,
    reducedMotion: Boolean,
    modifier: Modifier = Modifier,
) {
    if (shouldAnimateAmbientArtwork(reducedMotion)) {
        val transition = rememberInfiniteTransition(label = "player-artwork-glow")
        val phase = transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 48_000, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "player-artwork-glow-drift",
        )
        Canvas(modifier = modifier) {
            drawAmbientArtworkGlow(palette, phase.value)
        }
    } else {
        Canvas(modifier = modifier) {
            drawAmbientArtworkGlow(palette, phase = 0.5f)
        }
    }
}

private fun DrawScope.drawAmbientArtworkGlow(palette: PlayerColors, phase: Float) {
    val width = size.width
    val height = size.height
    val radius = maxOf(width, height) * 0.72f
    val drift = (phase.coerceIn(0f, 1f) - 0.5f) * 0.16f
    val firstCenter = Offset(
        x = width * (0.30f + drift),
        y = height * (0.32f - drift),
    )
    val secondCenter = Offset(
        x = width * (0.72f - drift),
        y = height * (0.70f + drift),
    )

    drawCircle(
        brush = Brush.radialGradient(
            colors = listOf(palette.accent.copy(alpha = 0.22f), Color.Transparent),
            center = firstCenter,
            radius = radius,
        ),
        radius = radius,
        center = firstCenter,
    )
    drawCircle(
        brush = Brush.radialGradient(
            colors = listOf(palette.backgroundTop.copy(alpha = 0.30f), Color.Transparent),
            center = secondCenter,
            radius = radius,
        ),
        radius = radius,
        center = secondCenter,
    )
}

@Composable
private fun TransportTroubleNotice(reason: String, onSwitchToHttp: () -> Unit) {
    Surface(
        color = AppColors.ErrorContainer,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(start = 12.dp, end = 2.dp, top = 4.dp, bottom = 4.dp),
        ) {
            Text(
                reason.ifBlank { "WebRTC trouble" },
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = onSwitchToHttp) {
                Text("Switch to HTTP", color = AppColors.Accent)
            }
        }
    }
}

@Composable
private fun ConnectionDetailsRow(label: String, value: String) {
    Row(
        verticalAlignment = Alignment.Top,
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 3.dp),
    ) {
        Text(
            label,
            color = AppColors.TextSecondary,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.weight(1f),
        )
        Spacer(Modifier.width(10.dp))
        Text(
            value,
            color = AppColors.TextPrimary,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.End,
            modifier = Modifier.weight(1.3f),
        )
    }
}

@Composable
private fun ConnectionDetailsDialog(
    ui: AppUiState,
    controller: ControlController,
    onDismiss: () -> Unit,
) {
    val details by produceState(initialValue = controller.connectionDetails(), ui) {
        while (true) {
            value = controller.connectionDetails()
            delay(1000)
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = AppColors.SurfaceHigh,
        titleContentColor = AppColors.TextPrimary,
        textContentColor = AppColors.TextSecondary,
        shape = RoundedCornerShape(20.dp),
        title = { Text("Connection details", style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(modifier = Modifier.fillMaxWidth()) {
                ConnectionDetailsRow("Preference", details.preferenceLabel)
                ConnectionDetailsRow("Active transport", details.activeTransportLabel)
                Spacer(Modifier.height(6.dp))
                Text(
                    details.status,
                    color = if (ui.webRtcTrouble) AppColors.Error else AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                )
                if (details.metrics.isNotEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    details.metrics.forEach { metric ->
                        ConnectionDetailsRow(metric.label, metric.value)
                    }
                }
            }
        },
        confirmButton = {
            if (details.showSwitchToHttp) {
                Button(
                    onClick = {
                        controller.switchToHttp()
                        onDismiss()
                    },
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text("Switch to HTTP")
                }
            } else {
                TextButton(onClick = onDismiss) {
                    Text("Close", color = AppColors.Accent)
                }
            }
        },
        dismissButton = if (details.showSwitchToHttp) {
            {
                TextButton(onClick = onDismiss) {
                    Text("Close", color = AppColors.TextSecondary)
                }
            }
        } else {
            null
        },
    )
}

@Composable
private fun SleepTimerChip(
    label: String,
    mode: String,
    current: String,
    accent: Color,
    onAccent: Color,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val selected = current == mode
    Surface(
        color = if (selected) accent else AppColors.SurfaceHigh,
        contentColor = if (selected) onAccent else AppColors.TextPrimary,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, if (selected) accent else AppColors.Border),
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onClick),
    ) {
        Text(
            label,
            color = if (selected) onAccent else AppColors.TextPrimary,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            textAlign = TextAlign.Center,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp),
        )
    }
}
