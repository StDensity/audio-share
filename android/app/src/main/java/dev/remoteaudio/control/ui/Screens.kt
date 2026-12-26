package dev.remoteaudio.control.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.Capabilities
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.DiscoveryAlbum
import dev.remoteaudio.control.data.DiscoveryArtist
import dev.remoteaudio.control.data.DiscoveryPlaylist
import dev.remoteaudio.control.data.DiscoveryTrack
import dev.remoteaudio.control.data.LibraryTab
import dev.remoteaudio.control.data.historyCanLoadMore
import dev.remoteaudio.control.data.lifecycleLabel
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.formatTime
import kotlinx.coroutines.flow.collect

private fun playlistMeta(item: DiscoveryPlaylist): String {
    val owner = item.owner?.takeIf { it.isNotBlank() } ?: "Playlist"
    val count = item.tracks ?: 0
    return if (count > 0) "$owner \u00b7 $count track${if (count == 1) "" else "s"}" else owner
}

private fun albumMeta(item: DiscoveryAlbum): String =
    item.artists.joinToString(", ").ifBlank { "Album" }

@Composable
fun HomeScreen(ui: AppUiState, controller: ControlController, refreshing: Boolean) {
    val playback = ui.playback
    val lifecycle = ui.lifecycleState
    val loginRequired = ui.loginRequired
    val home = ui.home
    val available = home?.available == true
    val playlists = if (available) home?.playlists.orEmpty() else emptyList()
    val recent = if (available) home?.recent.orEmpty() else emptyList()
    val liked = if (available) home?.liked.orEmpty().take(5) else emptyList()
    val notice = resolveHomeNotice(
        playback = playback,
        lifecycle = lifecycle,
        loginRequired = loginRequired,
        busy = ui.busy,
        lifecycleBusy = ui.lifecycleBusy,
        homeBusy = ui.homeBusy,
        refreshing = refreshing,
        available = available,
        status = ui.homeStatus,
    )

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        if (ui.home == null && ui.homeBusy && !refreshing) {
            item { SkeletonHomeContent() }
        } else if (ui.homeBusy && !refreshing) {
            item {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(vertical = 8.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = AppColors.Accent,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text("Loading your music\u2026", color = AppColors.TextSecondary)
                }
            }
        }
        if (notice != null) {
            item {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(vertical = 2.dp),
                ) {
                    Text(
                        notice.text,
                        color = if (notice.isError) AppColors.Error else AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier
                            .weight(1f)
                            .padding(vertical = 6.dp),
                    )
                    if (notice.showStartSpotify) {
                        TextButton(
                            onClick = { controller.startSpotify() },
                            enabled = notice.startEnabled,
                        ) {
                            Text(
                                "Start Spotify",
                                color = if (notice.startEnabled) AppColors.Accent else AppColors.TextMuted,
                            )
                        }
                    }
                    if (notice.showRetry) {
                        TextButton(onClick = { controller.loadHome(true) }) {
                            Text("Retry", color = AppColors.Accent)
                        }
                    }
                }
            }
        }

        if (available && playlists.isNotEmpty()) {
            item {
                SectionTitle(
                    title = "Your playlists",
                    actionLabel = "See all",
                    onAction = { controller.setLibraryTab(LibraryTab.Playlists); controller.showTab(dev.remoteaudio.control.data.MainTab.Library) },
                )
            }
            item {
                LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    items(playlists, key = { it.uri ?: it.name ?: it.hashCode().toString() }) { playlist ->
                        PlaylistCard(
                            name = playlist.name ?: "Playlist",
                            meta = playlistMeta(playlist),
                            image = playlist.image,
                            onClick = { controller.openPlaylist(playlist) },
                            onPlay = { playlist.uri?.let(controller::playUri) },
                        )
                    }
                }
            }
        }

        recommendationShelves(ui.recommendations, controller)

        item {
            SectionTitle(
                title = "Recently played",
                actionLabel = "History",
                onAction = { controller.setLibraryTab(LibraryTab.History); controller.showTab(dev.remoteaudio.control.data.MainTab.Library) },
            )
        }
        if (recent.isNotEmpty()) {
            itemsIndexed(recent, key = { index, item -> "${item.uri ?: "recent"}-$index" }) { _, item ->
                TrackRow(
                    track = item,
                    active = item.uri != null && item.uri == ui.state?.track?.trackId,
                    showQueueAdd = true,
                    onPlay = { item.uri?.let(controller::playUri) },
                    onAddToQueue = { item.uri?.let(controller::addToQueue) },
                    onOpenArtistName = { name -> controller.openArtistByName(name) },
                )
            }
        } else if (available) {
            item {
                Text(
                    "Songs you play will appear here.",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = 6.dp),
                )
            }
        }

        if (available && liked.isNotEmpty()) {
            item {
                SectionTitle(
                    title = "Liked songs",
                    actionLabel = "See all",
                    onAction = { controller.setLibraryTab(LibraryTab.Liked); controller.showTab(dev.remoteaudio.control.data.MainTab.Library) },
                )
            }
            itemsIndexed(liked, key = { index, item -> "${item.uri ?: "liked"}-$index" }) { _, item ->
                TrackRow(
                    track = item,
                    active = item.uri != null && item.uri == ui.state?.track?.trackId,
                    showQueueAdd = true,
                    onPlay = { item.uri?.let(controller::playUri) },
                    onAddToQueue = { item.uri?.let(controller::addToQueue) },
                    onOpenArtistName = { name -> controller.openArtistByName(name) },
                )
            }
        }

        item { Spacer(Modifier.height(24.dp)) }
    }
}

internal fun gridColumnCount(width: Dp): Int = when {
    width >= 820.dp -> 4
    width >= 560.dp -> 3
    else -> 2
}

@Composable
private fun GridSectionTitle(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleMedium,
        color = AppColors.TextPrimary,
        modifier = Modifier.padding(top = 14.dp, bottom = 6.dp),
    )
}

@Composable
internal fun GridArtworkCard(
    name: String,
    meta: String,
    image: String?,
    onClick: () -> Unit,
    onPlay: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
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

@Composable
internal fun <T> GridCardRow(
    items: List<T>,
    columns: Int,
    name: (T) -> String,
    meta: (T) -> String,
    image: (T) -> String?,
    onOpen: (T) -> Unit,
    onPlay: (T) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        items.forEach { item ->
            GridArtworkCard(
                name = name(item),
                meta = meta(item),
                image = image(item),
                onClick = { onOpen(item) },
                onPlay = { onPlay(item) },
                modifier = Modifier.weight(1f),
            )
        }
        repeat((columns - items.size).coerceAtLeast(0)) {
            Spacer(Modifier.weight(1f))
        }
    }
}

@Composable
fun SearchScreen(ui: AppUiState, controller: ControlController, refreshing: Boolean) {
    val focusRequester = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val interactionSource = remember { MutableInteractionSource() }
    val focusNonce = ui.searchFocusNonce
    var handledNonce by remember { mutableIntStateOf(focusNonce) }
    LaunchedEffect(focusNonce) {
        if (focusNonce != handledNonce) {
            handledNonce = focusNonce
            focusRequester.requestFocus()
            withFrameNanos { }
            keyboard?.show()
        }
    }
    LaunchedEffect(interactionSource) {
        interactionSource.interactions.collect { interaction ->
            if (interaction is PressInteraction.Release) {
                focusRequester.requestFocus()
                withFrameNanos { }
                keyboard?.show()
            }
        }
    }
    val displayedQuery = if (ui.searchQuery.isBlank()) "" else ui.searchQuery
    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val columns = gridColumnCount(maxWidth)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 16.dp),
        ) {
            OutlinedTextField(
                value = displayedQuery,
                onValueChange = controller::onSearchQueryChange,
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester),
                singleLine = true,
                interactionSource = interactionSource,
                shape = RoundedCornerShape(14.dp),
                leadingIcon = {
                    Icon(
                        Icons.Rounded.Search,
                        contentDescription = null,
                        tint = AppColors.TextSecondary,
                        modifier = Modifier.size(20.dp),
                    )
                },
                placeholder = { Text("Songs, artists, albums or playlists", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                trailingIcon = {
                    if (displayedQuery.isNotEmpty()) {
                        IconButton(onClick = { controller.clearSearch() }) {
                            Icon(Icons.Rounded.Close, contentDescription = "Clear search")
                        }
                    }
                },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = {
                    controller.submitSearch()
                    keyboard?.hide()
                }),
            )
            if (!ui.searchBusy) {
                DiscoveryStatusView(ui.searchStatus, Modifier.padding(top = 6.dp))
            }
            val results = ui.searchResults
            val query = ui.searchQuery.trim()
            val total = if (results == null) 0 else results.tracks.size + results.artists.size + results.albums.size + results.playlists.size
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (query.isEmpty()) {
                    val recent = ui.recentSearches
                    if (recent.isNotEmpty()) {
                        item {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(top = 6.dp),
                            ) {
                                Text(
                                    "Recent searches",
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.labelLarge,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = { controller.clearRecentSearches() }) {
                                    Text("Clear", color = AppColors.Accent)
                                }
                            }
                        }
                        item {
                            Column(
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                recent.forEach { term ->
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(12.dp))
                                            .clickable { controller.submitRecentSearch(term) }
                                            .padding(horizontal = 6.dp, vertical = 10.dp),
                                    ) {
                                        Icon(
                                            Icons.Rounded.Search,
                                            contentDescription = null,
                                            tint = AppColors.TextSecondary,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Spacer(Modifier.width(10.dp))
                                        Text(
                                            term,
                                            color = AppColors.TextPrimary,
                                            style = MaterialTheme.typography.bodyLarge,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                    }
                    val browse = ui.home?.playlists.orEmpty()
                    if (browse.isNotEmpty()) {
                        item { GridSectionTitle("Browse playlists") }
                        val rows = browse.chunked(columns)
                        itemsIndexed(rows, key = { index, row -> "browse-${row.firstOrNull()?.uri ?: index}-$index" }) { _, row ->
                            GridCardRow(
                                items = row,
                                columns = columns,
                                name = { it.name ?: "Playlist" },
                                meta = { playlistMeta(it) },
                                image = { it.image },
                                onOpen = { playlist -> controller.openPlaylist(playlist) },
                                onPlay = { playlist -> playlist.uri?.let(controller::playUri) },
                            )
                        }
                    } else if (results == null && recent.isEmpty()) {
                        val suggestions = ui.home?.recent.orEmpty().distinctBy { it.uri }.take(5)
                        if (suggestions.isNotEmpty()) item { GridSectionTitle("Recently played") }
                        itemsIndexed(suggestions) { _, track ->
                            TrackRow(
                                track = track,
                                active = track.uri != null && track.uri == ui.displayedTrack?.uri,
                                showQueueAdd = true,
                                onPlay = { track.uri?.let(controller::playUri) },
                                onAddToQueue = { track.uri?.let(controller::addToQueue) },
                                onOpenArtistName = { name -> controller.openArtistByName(name) },
                            )
                        }
                    }
                } else if (ui.searchBusy && !refreshing) {
                    if (ui.searchResults == null) {
                        item { SkeletonTrackList(count = 6, label = "Searching") }
                    } else {
                        item {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(top = 12.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = AppColors.Accent,
                                )
                                Spacer(Modifier.width(8.dp))
                                Text("Searching\u2026", color = AppColors.TextSecondary)
                            }
                        }
                    }
                } else if (results != null) {
                    if (results.tracks.isNotEmpty()) {
                        item { GridSectionTitle("Tracks") }
                        itemsIndexed(results.tracks, key = { index, item -> "st-${item.uri ?: index}-$index" }) { _, item ->
                            TrackRow(
                                track = item,
                                active = item.uri != null && item.uri == ui.state?.track?.trackId,
                                showQueueAdd = true,
                                onPlay = { item.uri?.let(controller::playUri) },
                                onAddToQueue = { item.uri?.let(controller::addToQueue) },
                                onOpenArtistName = { name -> controller.openArtistByName(name) },
                            )
                        }
                    }
                    if (results.artists.isNotEmpty()) {
                        item { GridSectionTitle("Artists") }
                        val rows = results.artists.chunked(columns)
                        itemsIndexed(rows, key = { index, row -> "artist-${row.firstOrNull()?.uri ?: index}-$index" }) { _, row ->
                            GridCardRow(
                                items = row,
                                columns = columns,
                                name = { it.name ?: "Artist" },
                                meta = { "Artist" },
                                image = { it.image },
                                onOpen = { artist -> controller.openArtist(artist) },
                                onPlay = { artist -> artist.uri?.let(controller::playUri) },
                            )
                        }
                    }
                    if (results.albums.isNotEmpty()) {
                        item { GridSectionTitle("Albums") }
                        val rows = results.albums.chunked(columns)
                        itemsIndexed(rows, key = { index, row -> "album-${row.firstOrNull()?.uri ?: index}-$index" }) { _, row ->
                            GridCardRow(
                                items = row,
                                columns = columns,
                                name = { it.name ?: "Album" },
                                meta = { albumMeta(it) },
                                image = { it.image },
                                onOpen = { album -> controller.openAlbum(album) },
                                onPlay = { album -> album.uri?.let(controller::playUri) },
                            )
                        }
                    }
                    if (results.playlists.isNotEmpty()) {
                        item { GridSectionTitle("Playlists") }
                        val rows = results.playlists.chunked(columns)
                        itemsIndexed(rows, key = { index, row -> "playlist-${row.firstOrNull()?.uri ?: index}-$index" }) { _, row ->
                            GridCardRow(
                                items = row,
                                columns = columns,
                                name = { it.name ?: "Playlist" },
                                meta = { playlistMeta(it) },
                                image = { it.image },
                                onOpen = { playlist -> controller.openPlaylist(playlist) },
                                onPlay = { playlist -> playlist.uri?.let(controller::playUri) },
                            )
                        }
                    }
                    if (total == 0) {
                        item {
                            Text(
                                "No results for \u201c$query\u201d.",
                                color = AppColors.TextSecondary,
                                style = MaterialTheme.typography.bodyMedium,
                                modifier = Modifier.padding(top = 16.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun matchesFilter(query: String, values: List<String?>): Boolean {
    if (query.isBlank()) return true
    val needle = query.trim().lowercase()
    return values.any { it?.lowercase()?.contains(needle) == true }
}

@Composable
private fun LibraryHeader(ui: AppUiState, controller: ControlController, refreshing: Boolean) {
    val tabs = LibraryTab.entries
    val selectedIndex = tabs.indexOf(ui.libraryTab).coerceIn(0, tabs.lastIndex)
    val history = ui.libraryTab == LibraryTab.History
    val initialLoading = !refreshing &&
        (if (history) ui.historyBusy else ui.libraryBusy) &&
        (if (history) ui.history == null else ui.library == null)
    val filterInteraction = remember { MutableInteractionSource() }
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(filterInteraction) {
        filterInteraction.interactions.collect { interaction ->
            if (interaction is PressInteraction.Release) {
                withFrameNanos { }
                keyboard?.show()
            }
        }
    }
    Column {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(AppColors.Surface)
                .padding(4.dp),
        ) {
            tabs.forEachIndexed { index, tab ->
                val selected = index == selectedIndex
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(9.dp))
                        .background(if (selected) AppColors.SurfaceHigh else Color.Transparent)
                        .clickable { controller.setLibraryTab(tab) }
                        .padding(horizontal = 4.dp, vertical = 10.dp),
                ) {
                    Text(
                        when (tab) {
                            LibraryTab.Liked -> "Liked"
                            LibraryTab.Playlists -> "Playlists"
                            LibraryTab.History -> "History"
                        },
                        color = if (selected) AppColors.Accent else AppColors.TextSecondary,
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
            value = ui.libraryFilter,
            onValueChange = controller::setLibraryFilter,
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            interactionSource = filterInteraction,
            shape = RoundedCornerShape(14.dp),
            leadingIcon = {
                Icon(
                    Icons.Rounded.Search,
                    contentDescription = null,
                    tint = AppColors.TextSecondary,
                    modifier = Modifier.size(20.dp),
                )
            },
            placeholder = {
                Text(
                    when (ui.libraryTab) {
                        LibraryTab.History -> "Find in history"
                        LibraryTab.Liked -> "Find in liked songs"
                        LibraryTab.Playlists -> "Find a playlist"
                    },
                )
            },
            trailingIcon = {
                if (ui.libraryFilter.isNotEmpty()) {
                    IconButton(onClick = { controller.clearLibraryFilter() }) {
                        Icon(Icons.Rounded.Close, contentDescription = "Clear filter")
                    }
                }
            },
        )
        val sectionStatus = if (history) ui.historyStatus else ui.libraryStatus
        val visibleStatus = if (initialLoading) null else sectionStatus?.takeUnless {
            refreshing && !it.isError && (if (history) ui.historyBusy else ui.libraryBusy)
        }
        if (history && visibleStatus != null && (visibleStatus.isError || visibleStatus.text.startsWith("Start Spotify"))) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(top = 4.dp),
            ) {
                DiscoveryStatusView(visibleStatus, Modifier.weight(1f))
                TextButton(onClick = {
                    if (historyCanLoadMore(ui.history)) {
                        controller.loadMoreHistory()
                    } else {
                        controller.loadHistory(true)
                    }
                }) {
                    Text("Retry", color = AppColors.Accent)
                }
            }
        } else {
            DiscoveryStatusView(visibleStatus, Modifier.padding(top = 4.dp))
        }
        Spacer(Modifier.height(4.dp))
    }
}

@Composable
fun LibraryScreen(ui: AppUiState, controller: ControlController, refreshing: Boolean) {
    val history = ui.libraryTab == LibraryTab.History
    val historyData = ui.history
    val available = if (history) historyData?.available == true else ui.library?.available == true
    val music = ui.state?.track
    val likedTracks = if (available && !history) ui.library?.liked.orEmpty() else emptyList()
    val playlists = if (available && !history) ui.library?.playlists.orEmpty() else emptyList()
    val recentTracks = if (history && historyData?.available == true) historyData.items else emptyList()
    val filteredTracks = when (ui.libraryTab) {
        LibraryTab.History -> recentTracks.filter { matchesFilter(ui.libraryFilter, listOf(it.name, it.album) + it.artists) }
        else -> likedTracks.filter { matchesFilter(ui.libraryFilter, listOf(it.name, it.album) + it.artists) }
    }
    val filteredPlaylists = playlists.filter { matchesFilter(ui.libraryFilter, listOf(it.name, it.owner)) }
    val sectionStatus = if (history) ui.historyStatus else ui.libraryStatus
    val isPlaylistTab = ui.libraryTab == LibraryTab.Playlists
    val initialLoading = !refreshing &&
        (if (history) ui.historyBusy else ui.libraryBusy) &&
        (if (history) historyData == null else ui.library == null)

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val columns = gridColumnCount(maxWidth)
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            item { LibraryHeader(ui = ui, controller = controller, refreshing = refreshing) }
            if (initialLoading) {
                item {
                    SkeletonTrackList(
                        count = 6,
                        label = if (history) "Loading history" else "Loading library",
                    )
                }
            } else if (!available) {
                if (sectionStatus?.text.isNullOrBlank()) {
                    item {
                        Text(
                            "Library is not available.",
                            color = AppColors.TextSecondary,
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(vertical = 8.dp),
                        )
                    }
                }
            } else if (isPlaylistTab) {
                if (filteredPlaylists.isEmpty()) {
                    item {
                        Text(
                            if (ui.libraryFilter.isBlank()) "This library section is empty." else "No matches in this list.",
                            color = AppColors.TextSecondary,
                            modifier = Modifier.padding(vertical = 10.dp),
                        )
                    }
                } else {
                    val rows = filteredPlaylists.chunked(columns)
                    itemsIndexed(
                        rows,
                        key = { index, row -> "library-playlist-${row.firstOrNull()?.uri ?: index}-$index" },
                    ) { _, row ->
                        GridCardRow(
                            items = row,
                            columns = columns,
                            name = { it.name ?: "Playlist" },
                            meta = { playlistMeta(it) },
                            image = { it.image },
                            onOpen = { playlist -> controller.openPlaylist(playlist) },
                            onPlay = { playlist -> playlist.uri?.let(controller::playUri) },
                        )
                    }
                }
            } else {
                if (filteredTracks.isEmpty()) {
                    item {
                        Text(
                            when {
                                ui.libraryFilter.isNotBlank() -> "No matches in this list."
                                history -> "Songs you play will appear here."
                                else -> "This library section is empty."
                            },
                            color = AppColors.TextSecondary,
                            modifier = Modifier.padding(vertical = 10.dp),
                        )
                    }
                } else {
                    itemsIndexed(
                        filteredTracks,
                        key = { index, item -> "library-track-${item.uri ?: "${item.name}-${item.hashCode()}"}-$index" },
                    ) { _, item ->
                        TrackRow(
                            track = item,
                            active = item.uri != null && item.uri == music?.trackId,
                            showQueueAdd = true,
                            onPlay = { item.uri?.let(controller::playUri) },
                            onAddToQueue = { item.uri?.let(controller::addToQueue) },
                            onOpenArtistName = { name -> controller.openArtistByName(name) },
                        )
                    }
                }
                if (history && historyCanLoadMore(historyData)) {
                    item {
                        Row(
                            horizontalArrangement = Arrangement.Center,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 10.dp),
                        ) {
                            OutlinedButton(
                                onClick = { controller.loadMoreHistory() },
                                enabled = !ui.historyLoadingMore,
                            ) {
                                Text(if (ui.historyLoadingMore) "Loading\u2026" else "Show more")
                            }
                        }
                    }
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
fun QueueScreen(ui: AppUiState, controller: ControlController, compact: Boolean = false, refreshing: Boolean = false) {
    val cache = ui.queue
    val available = cache?.available == true
    val current = if (available) cache?.current else null
    val nextUp = if (available) cache?.nextUp.orEmpty() else emptyList()
    val queued = if (available) cache?.queue.orEmpty() else emptyList()
    var confirmClear by remember { mutableStateOf(false) }
    if (confirmClear && queued.isNotEmpty()) {
        AlertDialog(
            onDismissRequest = { if (!ui.queueClearing) confirmClear = false },
            containerColor = AppColors.SurfaceHigh,
            titleContentColor = AppColors.TextPrimary,
            textContentColor = AppColors.TextSecondary,
            title = { Text("Clear queue?", style = MaterialTheme.typography.titleLarge) },
            text = {
                Text(
                    "Remove ${queued.size} queued track${if (queued.size == 1) "" else "s"}? Tracks in Next up are not affected.",
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        confirmClear = false
                        controller.clearQueue()
                    },
                    enabled = !ui.queueClearing,
                ) { Text("Clear") }
            },
            dismissButton = {
                TextButton(onClick = { confirmClear = false }, enabled = !ui.queueClearing) {
                    Text("Cancel")
                }
            },
        )
    }
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            horizontal = 16.dp,
            vertical = if (compact) 4.dp else 8.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        if (cache == null && ui.queueBusy && !refreshing) {
            item { SkeletonTrackList(count = 6, label = "Loading queue") }
        } else if (ui.queueBusy && !refreshing) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(vertical = 8.dp)) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = AppColors.Accent)
                    Spacer(Modifier.width(8.dp))
                    Text("Loading the queue\u2026", color = AppColors.TextSecondary)
                }
            }
        }
        ui.queueStatus?.takeUnless { ui.queueBusy && !it.isError }?.let { status ->
            item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    DiscoveryStatusView(status, Modifier.weight(1f))
                    if (status.isError) {
                        TextButton(onClick = { controller.loadQueue(true) }) { Text("Retry", color = AppColors.Accent) }
                    }
                }
            }
        }
        if (available) {
            item { SectionTitle("Now playing") }
            if (current != null) {
                item {
                    TrackRow(
                        track = current,
                        active = true,
                        onPlay = { current.uri?.let(controller::playUri) },
                        onOpenArtistName = { name -> controller.openArtistByName(name) },
                    )
                }
            } else {
                item {
                    Text("Nothing playing.", color = AppColors.TextSecondary, modifier = Modifier.padding(vertical = 4.dp))
                }
            }
            item { SectionTitle("Next up") }
            if (nextUp.isEmpty()) {
                item {
                    Text("Nothing up next.", color = AppColors.TextSecondary, modifier = Modifier.padding(vertical = 4.dp))
                }
            } else {
                itemsIndexed(nextUp, key = { index, item -> "next-${item.uri ?: index}-$index" }) { index, item ->
                    TrackRow(
                        track = item,
                        active = item.uri != null && item.uri == ui.state?.track?.trackId,
                        number = index + 1,
                        showQueueRemove = false,
                        showQueueAdd = false,
                        onPlay = { item.uri?.let(controller::playUri) },
                        onOpenArtistName = { name -> controller.openArtistByName(name) },
                    )
                }
            }
            item {
                SectionTitle(
                    title = "Queued",
                    actionLabel = if (queued.isNotEmpty() && !ui.queueClearing) "Clear queue" else null,
                    onAction = { confirmClear = true },
                )
            }
            if (queued.isEmpty()) {
                item {
                    Text("The queue is empty.", color = AppColors.TextSecondary, modifier = Modifier.padding(vertical = 4.dp))
                }
            } else {
                itemsIndexed(queued, key = { index, item -> "queued-${item.uri ?: index}-$index" }) { index, item ->
                    TrackRow(
                        track = item,
                        active = item.uri != null && item.uri == ui.state?.track?.trackId,
                        number = nextUp.size + index + 1,
                        showQueueRemove = true,
                        onPlay = { item.uri?.let(controller::playUri) },
                        onRemoveFromQueue = {
                            item.uri?.let { uri -> controller.removeFromQueue(uri, item.queueUid) }
                        },
                        onOpenArtistName = { name -> controller.openArtistByName(name) },
                    )
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}
