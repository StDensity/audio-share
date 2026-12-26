package dev.remoteaudio.control.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.data.AlbumDetailPage
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.ArtistDetailPage
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.DetailPageState
import dev.remoteaudio.control.data.DiscoveryAlbum
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.albumReleaseMeta
import dev.remoteaudio.control.util.albumTypeLabel
import dev.remoteaudio.control.util.detailUnavailableCanRetry
import dev.remoteaudio.control.util.detailUnavailableMessage
import dev.remoteaudio.control.util.formatMonthlyListeners

@Composable
fun DetailOverlay(ui: AppUiState, controller: ControlController) {
    val page = ui.activeDetail ?: return
    val stateHolder = rememberSaveableStateHolder()
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(AppColors.Background)
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        stateHolder.SaveableStateProvider(page.key) {
            when (page) {
                is ArtistDetailPage -> ArtistDetailScreen(page, ui, controller)
                is AlbumDetailPage -> AlbumDetailScreen(page, ui, controller)
            }
        }
    }
}

@Composable
private fun DetailTopBar(kind: String, controller: ControlController) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 4.dp),
    ) {
        IconButton(onClick = controller::closeDetail) {
            Icon(
                Icons.AutoMirrored.Rounded.ArrowBack,
                contentDescription = "Back",
                tint = AppColors.TextPrimary,
            )
        }
        Text(
            text = kind,
            color = AppColors.Accent,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
private fun DetailState(
    page: DetailPageState,
    loading: Boolean,
    message: String?,
    showRetry: Boolean,
    controller: ControlController,
) {
    if (loading) {
        SkeletonDetailHero(label = "Loading ${page.kind}")
        return
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 8.dp, bottom = 12.dp),
    ) {
        Artwork(
            url = page.image,
            contentDescription = null,
            modifier = Modifier.size(104.dp),
            iconSize = 28.dp,
        )
        Spacer(Modifier.width(16.dp))
        Column(Modifier.weight(1f)) {
            Text(
                text = page.name,
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(6.dp))
            if (!message.isNullOrBlank()) {
                Text(
                    text = message,
                    color = AppColors.Error,
                    style = MaterialTheme.typography.bodyMedium,
                )
                if (showRetry) {
                    TextButton(onClick = controller::retryDetail) {
                        Text("Retry", color = AppColors.Accent)
                    }
                }
            }
        }
    }
}

@Composable
private fun ArtistDetailScreen(page: ArtistDetailPage, ui: AppUiState, controller: ControlController) {
    val data = page.data
    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val columns = gridColumnCount(maxWidth)
        val listState = rememberLazyListState()
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            item(key = "detail-artist-bar-${page.key}") {
                DetailTopBar(kind = "Artist", controller = controller)
            }
            if (data == null) {
                item(key = "detail-artist-state-${page.key}") {
                    val loading = page.loading
                    val retry = if (page.unavailable) detailUnavailableCanRetry(page.reason) else true
                    DetailState(
                        page = page,
                        loading = loading,
                        message = if (loading) null else (page.error ?: detailUnavailableMessage("artist", page.reason)),
                        showRetry = !loading && retry,
                        controller = controller,
                    )
                }
                if (page.loading) {
                    item(key = "detail-artist-skeleton-${page.key}") {
                        SkeletonTrackList(
                            count = 6,
                            label = "Loading artist",
                        )
                    }
                }
            } else {
                item(key = "detail-artist-hero-${page.key}") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 4.dp, bottom = 8.dp),
                    ) {
                        Artwork(
                            url = data.image?.takeIf { it.isNotBlank() } ?: page.image,
                            contentDescription = null,
                            modifier = Modifier.size(112.dp),
                            iconSize = 30.dp,
                        )
                        Spacer(Modifier.width(16.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = data.name?.takeIf { it.isNotBlank() } ?: page.name,
                                color = AppColors.TextPrimary,
                                style = MaterialTheme.typography.headlineSmall,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                            formatMonthlyListeners(data.monthlyListeners)?.let { listeners ->
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    text = listeners,
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                            }
                            Spacer(Modifier.height(10.dp))
                            OutlinedButton(
                                onClick = { controller.playUri(page.uri) },
                                shape = RoundedCornerShape(12.dp),
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                            ) {
                                Icon(Icons.Rounded.PlayArrow, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("Play artist", maxLines = 1)
                            }
                        }
                    }
                }

                val tracks = data.topTracks
                val tracksDegraded = data.topTracksDegraded == true
                if (tracks.isNotEmpty() || tracksDegraded) {
                    item(key = "detail-artist-tracks-title-${page.key}") { SectionTitle("Popular tracks") }
                    itemsIndexed(
                        tracks,
                        key = { index, item -> "detail-artist-track-${item.uri ?: index}-$index" },
                    ) { index, item ->
                        val album = uniqueAlbumForTrack(item, data.albums)
                        TrackRow(
                            track = item,
                            active = item.uri != null && item.uri == ui.state?.track?.trackId,
                            number = index + 1,
                            showQueueAdd = true,
                            onPlay = { item.uri?.let(controller::playUri) },
                            onAddToQueue = { item.uri?.let(controller::addToQueue) },
                            onOpenAlbum = album?.let { selected -> { controller.openAlbum(selected) } },
                            onOpenArtistName = { name -> controller.openArtistByName(name) },
                        )
                    }
                    if (tracksDegraded) {
                        item(key = "detail-artist-tracks-degraded-${page.key}") {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 4.dp),
                            ) {
                                Text(
                                    text = if (tracks.isEmpty()) {
                                        "Popular tracks could not be loaded."
                                    } else {
                                        "Some popular tracks could not be loaded."
                                    },
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.bodyMedium,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = controller::retryDetail) {
                                    Text("Retry", color = AppColors.Accent)
                                }
                            }
                        }
                    }
                }

                val albums = data.albums
                if (albums.isNotEmpty()) {
                    item(key = "detail-artist-albums-title-${page.key}") { SectionTitle("Albums") }
                    val rows = albums.chunked(columns)
                    itemsIndexed(
                        rows,
                        key = { index, row -> "detail-artist-album-${row.firstOrNull()?.uri ?: index}-$index" },
                    ) { _, row ->
                        GridCardRow(
                            items = row,
                            columns = columns,
                            name = { it.name ?: "Album" },
                            meta = { detailAlbumMeta(it) },
                            image = { it.image },
                            onOpen = { album -> controller.openAlbum(album) },
                            onPlay = { album -> album.uri?.let(controller::playUri) },
                        )
                    }
                }

                val related = data.relatedArtists
                if (related.isNotEmpty()) {
                    item(key = "detail-artist-related-title-${page.key}") { SectionTitle("Related artists") }
                    val rows = related.chunked(columns)
                    itemsIndexed(
                        rows,
                        key = { index, row -> "detail-artist-related-${row.firstOrNull()?.uri ?: index}-$index" },
                    ) { _, row ->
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

                // Any additional sections returned by the bridge (for example
                // appearances or radio) are rendered only when they carry data.
                data.sections.forEachIndexed { sectionIndex, section ->
                    if (section.isEmpty) return@forEachIndexed
                    val title = section.title?.takeIf { it.isNotBlank() } ?: "More"
                    item(key = "detail-artist-extra-title-${page.key}-$sectionIndex") {
                        SectionTitle(title)
                    }
                    if (section.tracks.isNotEmpty()) {
                        itemsIndexed(
                            section.tracks,
                            key = { index, item -> "detail-artist-extra-track-${page.key}-$sectionIndex-${item.uri ?: index}-$index" },
                        ) { index, item ->
                            val album = uniqueAlbumForTrack(item, section.albums)
                            TrackRow(
                                track = item,
                                active = item.uri != null && item.uri == ui.state?.track?.trackId,
                                number = index + 1,
                                showQueueAdd = true,
                                onPlay = { item.uri?.let(controller::playUri) },
                                onAddToQueue = { item.uri?.let(controller::addToQueue) },
                                onOpenAlbum = album?.let { selected -> { controller.openAlbum(selected) } },
                                onOpenArtistName = { name -> controller.openArtistByName(name) },
                            )
                        }
                    }
                    if (section.albums.isNotEmpty()) {
                        val rows = section.albums.chunked(columns)
                        itemsIndexed(
                            rows,
                            key = { index, row -> "detail-artist-extra-album-${page.key}-$sectionIndex-${row.firstOrNull()?.uri ?: index}-$index" },
                        ) { _, row ->
                            GridCardRow(
                                items = row,
                                columns = columns,
                                name = { it.name ?: "Album" },
                                meta = { detailAlbumMeta(it) },
                                image = { it.image },
                                onOpen = { album -> controller.openAlbum(album) },
                                onPlay = { album -> album.uri?.let(controller::playUri) },
                            )
                        }
                    }
                    if (section.artists.isNotEmpty()) {
                        val rows = section.artists.chunked(columns)
                        itemsIndexed(
                            rows,
                            key = { index, row -> "detail-artist-extra-artist-${page.key}-$sectionIndex-${row.firstOrNull()?.uri ?: index}-$index" },
                        ) { _, row ->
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
                    if (section.playlists.isNotEmpty()) {
                        itemsIndexed(
                            section.playlists,
                            key = { index, item -> "detail-artist-extra-playlist-${page.key}-$sectionIndex-${item.uri ?: index}-$index" },
                        ) { _, playlist ->
                            PlaylistRow(
                                name = playlist.name ?: "Playlist",
                                meta = playlist.owner?.takeIf { it.isNotBlank() } ?: "Playlist",
                                image = playlist.image,
                                onOpen = { controller.openPlaylist(playlist) },
                                onPlay = { playlist.uri?.let(controller::playUri) },
                            )
                        }
                    }
                }
            }
            item(key = "detail-artist-end-${page.key}") { Spacer(Modifier.height(24.dp)) }
        }
    }
}

private fun detailAlbumMeta(item: DiscoveryAlbum): String {
    val type = albumTypeLabel(item.albumType)
    val year = item.year?.takeIf { it > 0 }?.toString()
    val parts = listOfNotNull(type, year).filter { it.isNotBlank() }
    if (parts.isNotEmpty()) return parts.joinToString(" \u00b7 ")
    return item.artists.joinToString(", ").ifBlank { "Album" }
}

@Composable
private fun DetailEmpty(text: String) {
    Text(
        text = text,
        color = AppColors.TextSecondary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(vertical = 8.dp),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AlbumDetailScreen(page: AlbumDetailPage, ui: AppUiState, controller: ControlController) {
    val data = page.data
    val listState = rememberLazyListState()
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        item(key = "detail-album-bar-${page.key}") {
            DetailTopBar(kind = "Album", controller = controller)
        }
        if (data == null) {
            item(key = "detail-album-state-${page.key}") {
                val loading = page.loading
                val retry = if (page.unavailable) detailUnavailableCanRetry(page.reason) else true
                DetailState(
                    page = page,
                    loading = loading,
                    message = if (loading) null else (page.error ?: detailUnavailableMessage("album", page.reason)),
                    showRetry = !loading && retry,
                    controller = controller,
                )
            }
            if (page.loading) {
                item(key = "detail-album-skeleton-${page.key}") {
                    SkeletonTrackList(
                        count = 6,
                        label = "Loading album",
                    )
                }
            }
        } else {
            item(key = "detail-album-hero-${page.key}") {
                Row(
                    verticalAlignment = Alignment.Top,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 4.dp, bottom = 8.dp),
                ) {
                    Artwork(
                        url = data.image?.takeIf { it.isNotBlank() } ?: page.image,
                        contentDescription = null,
                        modifier = Modifier.size(112.dp),
                        iconSize = 30.dp,
                    )
                    Spacer(Modifier.width(16.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = data.name?.takeIf { it.isNotBlank() } ?: page.name,
                            color = AppColors.TextPrimary,
                            style = MaterialTheme.typography.headlineSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.height(4.dp))
                        val artists = data.artists
                        if (artists.isEmpty()) {
                            Text(
                                text = "Unknown artist",
                                color = AppColors.TextSecondary,
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        } else {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                artists.forEach { artist ->
                                    val linked = !artist.uri.isNullOrBlank() && !artist.name.isNullOrBlank()
                                    Text(
                                        text = artist.name?.takeIf { it.isNotBlank() } ?: "Unknown artist",
                                        color = if (linked) AppColors.Accent else AppColors.TextSecondary,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = if (linked) FontWeight.SemiBold else FontWeight.Normal,
                                        textDecoration = if (linked) TextDecoration.Underline else null,
                                        modifier = if (linked) {
                                            Modifier
                                                .heightIn(min = 32.dp)
                                                .clickable { controller.openArtist(artist) }
                                                .padding(vertical = 4.dp)
                                        } else {
                                            Modifier.padding(vertical = 4.dp)
                                        },
                                    )
                                }
                            }
                        }
                        val release = albumReleaseMeta(data.albumType, data.releaseDate, data.year, page.total)
                        if (release.isNotBlank()) {
                            Text(
                                text = release,
                                color = AppColors.TextSecondary,
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                        if (data.copyrights.isNotEmpty()) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                text = data.copyrights.joinToString(" \u00b7 "),
                                color = AppColors.TextMuted,
                                style = MaterialTheme.typography.labelSmall,
                            )
                        }
                        Spacer(Modifier.height(10.dp))
                        OutlinedButton(
                            onClick = { controller.playUri(page.uri) },
                            shape = RoundedCornerShape(12.dp),
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                        ) {
                            Icon(Icons.Rounded.PlayArrow, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("Play album", maxLines = 1)
                        }
                    }
                }
            }

            item(key = "detail-album-tracks-title-${page.key}") { SectionTitle("Tracks") }
            if (page.items.isEmpty() && !page.loading && !page.loadingMore) {
                item(key = "detail-album-tracks-empty-${page.key}") { DetailEmpty("No playable tracks available.") }
            }
            itemsIndexed(
                page.items,
                key = { index, item -> "detail-album-track-${item.uri ?: index}-$index" },
            ) { index, item ->
                val artist = uniqueArtistForTrack(item, data.artists)
                TrackRow(
                    track = item,
                    active = item.uri != null && item.uri == ui.state?.track?.trackId,
                    number = index + 1,
                    showQueueAdd = true,
                    onPlay = { item.uri?.let(controller::playUri) },
                    onAddToQueue = { item.uri?.let(controller::addToQueue) },
                    onOpenArtist = artist?.let { selected -> { controller.openArtist(selected) } },
                    onOpenArtistName = { name ->
                        val knownUri = data.artists.firstOrNull { artist ->
                            artist.name?.trim().equals(name, ignoreCase = true) && !artist.uri.isNullOrBlank()
                        }?.uri
                        controller.openArtistByName(name, knownUri)
                    },
                )
            }
            if (page.loading || page.loadingMore) {
                item(key = "detail-album-loading-${page.key}") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(vertical = 10.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = AppColors.Accent,
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = if (page.loadingMore) "Loading more\u2026" else "Loading album\u2026",
                            color = AppColors.TextSecondary,
                        )
                    }
                }
            }
            if (!page.loading && !page.loadingMore && !page.error.isNullOrBlank()) {
                item(key = "detail-album-error-${page.key}") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp),
                    ) {
                        Text(
                            text = page.error,
                            color = AppColors.Error,
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.weight(1f),
                        )
                        if (detailUnavailableCanRetry(page.reason)) {
                            TextButton(onClick = controller::retryDetail) {
                                Text("Retry", color = AppColors.Accent)
                            }
                        }
                    }
                }
            }
            if (page.hasMore && !page.loading && !page.loadingMore && detailUnavailableCanRetry(page.reason)) {
                item(key = "detail-album-more-${page.key}") {
                    Row(
                        horizontalArrangement = Arrangement.Center,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 10.dp),
                    ) {
                        OutlinedButton(onClick = controller::loadMoreAlbum) {
                            Text("Load more")
                        }
                    }
                }
            }
        }
        item(key = "detail-album-end-${page.key}") { Spacer(Modifier.height(24.dp)) }
    }
}
