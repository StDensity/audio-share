package dev.remoteaudio.control.ui

import dev.remoteaudio.control.data.DiscoveryAlbum
import dev.remoteaudio.control.data.DiscoveryArtist
import dev.remoteaudio.control.data.DiscoveryTrack

/**
 * Track rows only carry artist/album names, so only offer a navigation action
 * when the current page has one unambiguous URI-backed match. Duplicate names
 * (deluxe/single albums, same-name artists) or multiple track credits omit the
 * action rather than opening the wrong page.
 */
internal fun uniqueAlbumForTrack(track: DiscoveryTrack, albums: List<DiscoveryAlbum>): DiscoveryAlbum? {
    val name = track.album?.trim().orEmpty()
    if (name.isEmpty()) return null
    val matches = albums.filter { album ->
        !album.uri.isNullOrBlank() && album.name?.trim().equals(name, ignoreCase = true)
    }
    return matches.singleOrNull()
}

internal fun uniqueArtistForTrack(track: DiscoveryTrack, artists: List<DiscoveryArtist>): DiscoveryArtist? {
    val names = track.artists
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .distinctBy { it.lowercase() }
    if (names.size != 1) return null
    val name = names.single()
    val matches = artists.filter { artist ->
        !artist.uri.isNullOrBlank() && artist.name?.trim().equals(name, ignoreCase = true)
    }
    return matches.singleOrNull()
}
