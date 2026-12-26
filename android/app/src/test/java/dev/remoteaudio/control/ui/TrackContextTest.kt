package dev.remoteaudio.control.ui

import dev.remoteaudio.control.data.DiscoveryAlbum
import dev.remoteaudio.control.data.DiscoveryArtist
import dev.remoteaudio.control.data.DiscoveryTrack
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TrackContextTest {
    private fun track(album: String? = "Album", artists: List<String> = listOf("Artist")) =
        DiscoveryTrack(uri = "spotify:track:t1", name = "Track", album = album, artists = artists)

    @Test
    fun uniqueAlbumRequiresOneUriBackedCaseInsensitiveMatch() {
        val albums = listOf(
            DiscoveryAlbum(uri = "spotify:album:a1", name = " Album "),
            DiscoveryAlbum(uri = "spotify:album:a2", name = "Other"),
        )
        assertEquals("spotify:album:a1", uniqueAlbumForTrack(track(album = "album"), albums)?.uri)
        assertNull(uniqueAlbumForTrack(track(album = "missing"), albums))
        assertNull(uniqueAlbumForTrack(track(album = null), albums))
        assertNull(uniqueAlbumForTrack(track(album = "Other"), listOf(DiscoveryAlbum(uri = " ", name = "Other"))))
    }

    @Test
    fun duplicateAlbumNamesAreAmbiguousAndOmitted() {
        val albums = listOf(
            DiscoveryAlbum(uri = "spotify:album:a1", name = "Same"),
            DiscoveryAlbum(uri = "spotify:album:a2", name = "same"),
        )
        assertNull(uniqueAlbumForTrack(track(album = "Same"), albums))
    }

    @Test
    fun uniqueArtistRequiresSingleCreditAndSingleMatch() {
        val artists = listOf(
            DiscoveryArtist(uri = "spotify:artist:r1", name = " Artist "),
            DiscoveryArtist(uri = "spotify:artist:r2", name = "Other"),
        )
        assertEquals(
            "spotify:artist:r1",
            uniqueArtistForTrack(track(artists = listOf("artist")), artists)?.uri,
        )
        assertEquals(
            "spotify:artist:r1",
            uniqueArtistForTrack(track(artists = listOf("Artist", " artist ")), artists)?.uri,
        )
        // Multiple distinct track credits are ambiguous.
        assertNull(uniqueArtistForTrack(track(artists = listOf("Artist", "Other")), artists))
        assertNull(uniqueArtistForTrack(track(artists = emptyList()), artists))
        assertNull(uniqueArtistForTrack(track(artists = listOf("Missing")), artists))
        assertNull(uniqueArtistForTrack(track(artists = listOf("Other")), listOf(DiscoveryArtist(uri = "", name = "Other"))))
    }

    @Test
    fun duplicateArtistNamesAreAmbiguousAndOmitted() {
        val artists = listOf(
            DiscoveryArtist(uri = "spotify:artist:r1", name = "Same"),
            DiscoveryArtist(uri = "spotify:artist:r2", name = "Same"),
        )
        assertNull(uniqueArtistForTrack(track(artists = listOf("Same")), artists))
    }
}
