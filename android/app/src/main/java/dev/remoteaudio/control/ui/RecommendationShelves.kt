package dev.remoteaudio.control.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.DiscoveryAlbum
import dev.remoteaudio.control.data.DiscoveryArtist
import dev.remoteaudio.control.data.DiscoveryPlaylist
import dev.remoteaudio.control.data.RecommendationItem
import dev.remoteaudio.control.data.RecommendationSection

private val playableRecommendationKinds = setOf("track", "episode", "album", "playlist", "artist")

private fun recommendationMeta(item: RecommendationItem): String {
    val artists = item.artists.joinToString(", ").trim()
    return when (item.kind) {
        "artist" -> "Artist"
        "album" -> artists.ifBlank { "Album" }
        "playlist" -> {
            val owner = item.owner?.takeIf { it.isNotBlank() } ?: "Playlist"
            val count = item.tracks ?: 0
            if (count > 0) "$owner \u00b7 $count track${if (count == 1) "" else "s"}" else owner
        }
        "episode" -> artists.ifBlank { item.album?.takeIf { it.isNotBlank() } ?: "Episode" }
        "track" -> artists.ifBlank { item.album?.takeIf { it.isNotBlank() } ?: "Track" }
        else -> artists.ifBlank { item.owner?.takeIf { it.isNotBlank() } ?: item.album?.takeIf { it.isNotBlank() } ?: "Spotify" }
    }
}

fun LazyListScope.recommendationShelves(
    sections: List<RecommendationSection>,
    controller: ControlController,
) {
    sections.forEachIndexed { shelfIndex, section ->
        val title = section.title?.trim().orEmpty()
        if (title.isEmpty()) return@forEachIndexed
        val items = section.items.filter { item ->
            val uri = item.uri?.trim().orEmpty()
            val kind = item.kind.orEmpty()
            val name = item.name?.trim().orEmpty()
            name.isNotEmpty() &&
                kind in playableRecommendationKinds &&
                uri.length <= 180 &&
                uri.startsWith("spotify:$kind:")
        }
        if (items.isEmpty()) return@forEachIndexed
        item(key = "recommendation-title-$shelfIndex-$title") {
            SectionTitle(title)
        }
        item(key = "recommendation-row-$shelfIndex-$title") {
            LazyRow(
                contentPadding = PaddingValues(horizontal = 0.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                itemsIndexed(
                    items,
                    key = { index, item -> "recommendation-${item.uri ?: "item"}-$index" },
                ) { _, item ->
                    val uri = item.uri.orEmpty()
                    val kind = item.kind.orEmpty()
                    val playlist = DiscoveryPlaylist(
                        uri = uri,
                        name = item.name,
                        owner = item.owner,
                        tracks = item.tracks,
                        image = item.image,
                    )
                    PlaylistCard(
                        name = item.name?.takeIf { it.isNotBlank() } ?: "Spotify",
                        meta = recommendationMeta(item),
                        image = item.image,
                        onClick = {
                            when (kind) {
                                "playlist" -> controller.openPlaylist(playlist)
                                "album" -> controller.openAlbum(
                                    DiscoveryAlbum(
                                        uri = uri,
                                        name = item.name,
                                        artists = item.artists,
                                        image = item.image,
                                    ),
                                )
                                "artist" -> controller.openArtist(
                                    DiscoveryArtist(uri = uri, name = item.name, image = item.image),
                                )
                                else -> controller.playUri(uri)
                            }
                        },
                        onPlay = { controller.playUri(uri) },
                    )
                }
            }
        }
    }
}
