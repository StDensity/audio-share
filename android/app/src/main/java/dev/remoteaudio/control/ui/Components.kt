package dev.remoteaudio.control.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Album
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.MusicNote
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.PlaylistAdd
import androidx.compose.material.icons.rounded.PlaylistRemove
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshState
import androidx.compose.material3.pulltorefresh.pullToRefreshIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.remoteaudio.control.data.Banner
import dev.remoteaudio.control.data.DiscoveryStatus
import dev.remoteaudio.control.data.DiscoveryTrack
import dev.remoteaudio.control.data.ListenerNotice
import dev.remoteaudio.control.data.SpotifyStartupState
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.SpotifyAndroidApp
import dev.remoteaudio.control.util.formatTime

@Composable
fun Artwork(
    url: String?,
    modifier: Modifier = Modifier,
    contentDescription: String? = null,
    iconSize: Dp = 24.dp,
    shape: Shape = RoundedCornerShape(10.dp),
) {
    Box(
        modifier = modifier
            .clip(shape)
            .background(AppColors.SurfaceHighest),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = Icons.Rounded.MusicNote,
            contentDescription = null,
            tint = AppColors.TextMuted,
            modifier = Modifier.size(iconSize),
        )
        if (!url.isNullOrBlank()) {
            AsyncImage(
                model = url,
                contentDescription = contentDescription,
                contentScale = ContentScale.Crop,
                modifier = Modifier.matchParentSize(),
            )
        }
    }
}

@Composable
fun BannerView(banner: Banner?, onDismiss: () -> Unit) {
    if (banner == null) return
    Surface(
        color = if (banner.isError) AppColors.ErrorContainer else AppColors.InfoContainer,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(start = 14.dp, top = 4.dp, bottom = 4.dp, end = 4.dp),
        ) {
            Text(
                text = banner.text,
                color = if (banner.isError) AppColors.Error else AppColors.TextPrimary,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onDismiss, modifier = Modifier.size(36.dp)) {
                Icon(
                    Icons.Rounded.Close,
                    contentDescription = "Dismiss",
                    tint = AppColors.TextSecondary,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
    }
}

@Composable
fun SpotifyStartupNotice(state: SpotifyStartupState, onReload: () -> Unit) {
    if (!state.visible) return
    Surface(
        color = if (state.canRetry) AppColors.ErrorContainer else AppColors.InfoContainer,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
        ) {
            if (state.active) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = AppColors.Accent,
                )
                Spacer(Modifier.width(10.dp))
            }
            Text(
                text = if (state.active) "Starting Spotify\u2026" else state.message.ifBlank { "Spotify could not start." },
                color = if (state.canRetry) AppColors.Error else AppColors.TextPrimary,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            if (state.canRetry) {
                TextButton(onClick = onReload) {
                    Text("Reload", color = AppColors.Accent)
                }
            }
        }
    }
}

/**
 * Launch the installed Spotify Android app without touching playback routing.
 * Returns false when Spotify is not installed so callers can show the store
 * prompt instead of silently doing nothing.
 */
fun openSpotifyAndroidApp(context: android.content.Context): Boolean =
    SpotifyAndroidApp.open(context)

@Composable
fun SpotifyNotInstalledDialog(onDismiss: () -> Unit) {
    val context = LocalContext.current
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = AppColors.SurfaceHigh,
        titleContentColor = AppColors.TextPrimary,
        textContentColor = AppColors.TextSecondary,
        title = { Text("Spotify isn't installed", style = MaterialTheme.typography.titleLarge) },
        text = {
            Text(
                "Install Spotify from the Play Store to open the app on this device.\n\n${SpotifyAndroidApp.PLAY_STORE_WEB_URL}",
                style = MaterialTheme.typography.bodyMedium,
            )
        },
        confirmButton = {
            Button(onClick = {
                SpotifyAndroidApp.openPlayStore(context)
                onDismiss()
            }) {
                Text("Open Play Store")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel")
            }
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ArtistLinks(
    names: List<String>,
    color: Color,
    style: TextStyle,
    onOpenArtist: (String) -> Unit,
    modifier: Modifier = Modifier,
    linkColor: Color = AppColors.Accent,
    textAlign: androidx.compose.ui.text.style.TextAlign? = null,
) {
    val cleaned = names.map { it.trim() }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }
    if (cleaned.isEmpty()) return
    FlowRow(
        modifier = modifier,
        horizontalArrangement = Arrangement.Start,
    ) {
        cleaned.forEachIndexed { index, name ->
            Text(
                text = if (index < cleaned.lastIndex) "$name, " else name,
                color = linkColor,
                style = style,
                fontWeight = FontWeight.Medium,
                textDecoration = TextDecoration.Underline,
                textAlign = textAlign,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable { onOpenArtist(name) }
                    .padding(vertical = 2.dp),
            )
        }
    }
}

@Composable
fun ListenerNoticeView(notice: ListenerNotice?, onAction: () -> Unit) {
    if (notice == null) return
    Surface(
        color = AppColors.InfoContainer,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
        ) {
            Text(
                text = notice.text,
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            if (notice.actionLabel.isNotBlank()) {
                TextButton(onClick = onAction) {
                    Text(notice.actionLabel, color = AppColors.Accent)
                }
            }
        }
    }
}

@Composable
fun DiscoveryStatusView(status: DiscoveryStatus?, modifier: Modifier = Modifier) {
    if (status == null || status.text.isBlank()) return
    Text(
        text = status.text,
        color = if (status.isError) AppColors.Error else AppColors.TextSecondary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = modifier.padding(vertical = 6.dp),
    )
}

@Composable
fun SectionTitle(
    title: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 18.dp, bottom = 8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            color = AppColors.TextPrimary,
            modifier = Modifier.weight(1f),
        )
        if (actionLabel != null && onAction != null) {
            TextButton(onClick = onAction) {
                Text(actionLabel, color = AppColors.Accent, style = MaterialTheme.typography.labelMedium)
            }
        }
    }
}

private data class TrackMenuAction(
    val label: String,
    val icon: ImageVector,
    val onClick: () -> Unit,
)

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TrackRow(
    track: DiscoveryTrack,
    active: Boolean,
    number: Int? = null,
    showQueueAdd: Boolean = false,
    showQueueRemove: Boolean = false,
    onPlay: () -> Unit,
    onAddToQueue: (() -> Unit)? = null,
    onRemoveFromQueue: (() -> Unit)? = null,
    onOpenArtist: (() -> Unit)? = null,
    onOpenAlbum: (() -> Unit)? = null,
    onOpenArtistName: ((String) -> Unit)? = null,
) {
    val playable = track.playable != false
    val baseSubtitle = track.artists.joinToString(", ").ifBlank { track.album.orEmpty().ifBlank { "Spotify" } }
    val subtitle = if (playable) baseSubtitle else "$baseSubtitle \u00b7 Unavailable"
    val haptics = rememberAppHaptics()
    var menuOpen by remember { mutableStateOf(false) }
    val addToQueue = onAddToQueue
    val removeFromQueue = onRemoveFromQueue
    val openArtist = onOpenArtist
    val openAlbum = onOpenAlbum
    val menuActions = buildList {
        if (playable) {
            add(TrackMenuAction("Play", Icons.Rounded.PlayArrow, onPlay))
        }
        if (addToQueue != null && playable) {
            add(TrackMenuAction("Add to queue", Icons.Rounded.PlaylistAdd, addToQueue))
        }
        if (removeFromQueue != null && playable) {
            add(TrackMenuAction("Remove from queue", Icons.Rounded.PlaylistRemove, removeFromQueue))
        }
        if (openArtist != null) {
            add(TrackMenuAction("Go to artist", Icons.Rounded.Person, openArtist))
        }
        if (openAlbum != null) {
            add(TrackMenuAction("Go to album", Icons.Rounded.Album, openAlbum))
        }
    }
    val hasMenu = menuActions.isNotEmpty()
    Box(modifier = Modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .combinedClickable(
                    enabled = playable,
                    onClick = onPlay,
                    onLongClick = if (hasMenu) {
                        {
                            haptics.contextClick()
                            menuOpen = true
                        }
                    } else {
                        null
                    },
                )
                .background(if (active) AppColors.SurfaceHigh else Color.Transparent)
                .padding(horizontal = 6.dp, vertical = 6.dp),
        ) {
            if (number != null) {
                Text(
                    text = number.toString().padStart(2, '0'),
                    color = if (active) AppColors.Accent else AppColors.TextMuted,
                    style = MaterialTheme.typography.labelMedium,
                    modifier = Modifier.width(28.dp),
                )
            }
            Artwork(
                url = track.image,
                contentDescription = null,
                modifier = Modifier.size(46.dp),
                iconSize = 20.dp,
            )
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = track.name ?: "Unknown track",
                    color = when {
                        !playable -> AppColors.TextMuted
                        active -> AppColors.Accent
                        else -> AppColors.TextPrimary
                    },
                    style = MaterialTheme.typography.bodyLarge,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (onOpenArtistName != null && track.artists.isNotEmpty()) {
                    ArtistLinks(
                        names = track.artists,
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                        onOpenArtist = onOpenArtistName,
                    )
                    if (!playable) {
                        Text(
                            text = "Unavailable",
                            color = AppColors.TextMuted,
                            style = MaterialTheme.typography.labelSmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                } else {
                    Text(
                        text = subtitle,
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if ((track.durationMs ?: 0L) > 0L && !showQueueAdd && !showQueueRemove) {
                Text(
                    text = formatTime(track.durationMs),
                    color = AppColors.TextMuted,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
            }
            if (showQueueAdd && addToQueue != null) {
                IconButton(onClick = addToQueue, enabled = playable, modifier = Modifier.size(38.dp)) {
                    Icon(
                        Icons.Rounded.PlaylistAdd,
                        contentDescription = "Add to queue",
                        tint = if (playable) AppColors.TextSecondary else AppColors.TextMuted,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            if (showQueueRemove && removeFromQueue != null) {
                IconButton(onClick = removeFromQueue, enabled = playable, modifier = Modifier.size(38.dp)) {
                    Icon(
                        Icons.Rounded.PlaylistRemove,
                        contentDescription = "Remove from queue",
                        tint = if (playable) AppColors.TextSecondary else AppColors.TextMuted,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            if (hasMenu) {
                IconButton(
                    onClick = { menuOpen = true },
                    modifier = Modifier.size(38.dp),
                ) {
                    Icon(
                        Icons.Rounded.MoreVert,
                        contentDescription = "More options for ${track.name ?: "track"}",
                        tint = AppColors.TextSecondary,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }
        DropdownMenu(
            expanded = menuOpen,
            onDismissRequest = { menuOpen = false },
            shape = RoundedCornerShape(16.dp),
            containerColor = AppColors.SurfaceHigh,
            tonalElevation = 0.dp,
            shadowElevation = 8.dp,
            border = BorderStroke(1.dp, AppColors.Border),
        ) {
            menuActions.forEach { action ->
                DropdownMenuItem(
                    text = {
                        Text(
                            action.label,
                            color = AppColors.TextPrimary,
                            style = MaterialTheme.typography.titleMedium,
                        )
                    },
                    leadingIcon = {
                        Icon(action.icon, contentDescription = null, tint = AppColors.Accent)
                    },
                    onClick = {
                        menuOpen = false
                        action.onClick()
                    },
                )
            }
        }
    }
}

@Composable
fun PlaylistCard(
    name: String,
    meta: String,
    image: String?,
    onClick: () -> Unit,
    onPlay: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .width(158.dp)
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick)
            .padding(bottom = 4.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(1f),
        ) {
            Artwork(
                url = image,
                contentDescription = null,
                modifier = Modifier.matchParentSize(),
                iconSize = 32.dp,
            )
            Surface(
                color = AppColors.Accent,
                shape = CircleShape,
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(8.dp)
                    .size(34.dp),
            ) {
                IconButton(onClick = onPlay, modifier = Modifier.size(34.dp)) {
                    Icon(
                        Icons.Rounded.PlayArrow,
                        contentDescription = "Play $name",
                        tint = AppColors.OnAccent,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Text(
            text = name,
            color = AppColors.TextPrimary,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = meta,
            color = AppColors.TextSecondary,
            style = MaterialTheme.typography.bodyMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Pull-to-refresh indicator styled with the app's charcoal surface, border and lime accent. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppPullToRefreshIndicator(
    state: PullToRefreshState,
    isRefreshing: Boolean,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .pullToRefreshIndicator(
                state = state,
                isRefreshing = isRefreshing,
                threshold = PullToRefreshDefaults.PositionalThreshold,
                shape = CircleShape,
                containerColor = AppColors.SurfaceHigh,
                elevation = 6.dp,
            )
            .border(1.dp, AppColors.Border, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (isRefreshing) {
            CircularProgressIndicator(
                modifier = Modifier.size(20.dp),
                color = AppColors.Accent,
                trackColor = AppColors.Border,
                strokeWidth = 2.5.dp,
            )
        } else {
            Icon(
                imageVector = Icons.Rounded.Refresh,
                contentDescription = null,
                tint = AppColors.Accent,
                modifier = Modifier.size(20.dp),
            )
        }
    }
}

@Composable
fun PlaylistRow(
    name: String,
    meta: String,
    image: String?,
    onOpen: () -> Unit,
    onPlay: () -> Unit,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onOpen)
            .padding(horizontal = 6.dp, vertical = 6.dp),
    ) {
        Artwork(url = image, modifier = Modifier.size(52.dp), iconSize = 22.dp)
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(
                name,
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                meta,
                color = AppColors.TextSecondary,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        IconButton(onClick = onPlay, modifier = Modifier.size(40.dp)) {
            Icon(
                Icons.Rounded.PlayArrow,
                contentDescription = "Play $name",
                tint = AppColors.Accent,
                modifier = Modifier.size(24.dp),
            )
        }
    }
}
