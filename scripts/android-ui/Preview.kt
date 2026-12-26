package dev.remoteaudio.control

import dev.remoteaudio.control.data.*

// Compiled only in the throwaway Docker copy, never in the app.
internal fun previewState(screen: String): AppUiState {
    val cover = "android.resource://dev.remoteaudio.control.preview/drawable/night_train"
    val track = Track(title = "Late Night Lines", artist = "River West", album = "Night Trains", artworkUrl = cover,
        uri = "spotify:track:0123456789012345678901", durationMs = 212000)
    val rows = listOf("The train slips out at midnight", "A city painted gold", "I count the empty stations",
        "And watch the night unfold", "We left the lights on", "For the last train home",
        "Every window frames a different sky", "We follow the river", "All the way back to the coast",
        "The paper map is folded", "A blue line to the sea", "Another quiet morning", "Just ahead of me")
    val songs = rows.mapIndexed { i, name -> DiscoveryTrack(uri="spotify:track:" + i.toString().padStart(22, '0'),
        name=name, artists=listOf("River West"), image=cover, album=track.album, durationMs=212000, playable=true) }
    return AppUiState(auth=AuthState.Main, displayedTrack=track, trackKey="preview", positionMs=20000,
        connectionKind="connected", connectionText="Connected", playback="idle", durationMs=212000,
        state=StatePayload(available=true, connection="connected", track=track, playing=false,
            capabilities=Capabilities(play=true, pause=true, seek=true, next=true, previous=true)),
        playerOpen=screen=="lyrics" || screen=="player", lyricsOpen=screen=="lyrics",
        lyrics=LyricsState(uri=track.uri.orEmpty(), trackKey="preview", status=LyricsStatus.Ready, synced=true,
            lines=(rows + rows).mapIndexed { i, line -> LyricsLine(i*4000L, line) }),
        home=HomeData(available=true, recent=songs, liked=songs.take(3)),
        library=LibraryData(available=true, liked=songs, playlists=listOf(
            DiscoveryPlaylist(uri="spotify:playlist:0123456789012345678901",name="After hours",tracks=13,image=cover))),
        queue=QueueData(available=true, current=songs.first().copy(name=track.title.orEmpty(), uri=track.uri.orEmpty()), nextUp=songs.drop(1).take(2), queue=songs.drop(3)),
        activeTab=MainTab.entries.firstOrNull { it.name.equals(screen,true) } ?: MainTab.Home)
}
