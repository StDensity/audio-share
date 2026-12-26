package control

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

// mockBridge serves deterministic discovery fixtures when the control service
// runs with CONTROL_PROVIDER=mock. It exists so the browser suite can exercise
// Home, Search, Library and Queue without Spotify or a Unix-socket bridge. It is
// never selected when BRIDGE_SOCKET is configured.
type mockBridge struct {
	mu          sync.Mutex
	tracks      []discoveryTrack
	artists     []discoveryArtist
	albums      []discoveryAlbum
	lists       []discoveryPlaylist
	current     discoveryTrack
	nextUp      []discoveryTrack
	queued      []discoveryTrack
	queueUIDSeq int
	likedTracks map[string]bool
	history     []discoveryTrack
	lyrics      map[string]lyricsPayload
}

func newMockBridge() *mockBridge {
	tracks := []discoveryTrack{
		{
			URI:        "spotify:track:0000000000000000000001",
			Name:       "Discovery Track A",
			Artists:    []string{"Mock Ensemble"},
			Album:      "Fixture Album",
			DurationMs: 210000,
		},
		{
			URI:        "spotify:track:0000000000000000000002",
			Name:       "Discovery Track B",
			Artists:    []string{"Mock Ensemble", "Second Fixture"},
			Album:      "Fixture Album",
			DurationMs: 183000,
		},
		{
			URI:        "spotify:track:0000000000000000000003",
			Name:       "Discovery Track C",
			Artists:    []string{"Another Fixture"},
			Album:      "Fixture Album Two",
			DurationMs: 240000,
		},
	}
	likedTracks := make(map[string]bool, len(tracks))
	for _, track := range tracks {
		likedTracks[track.URI] = true
	}
	history := make([]discoveryTrack, 0, 25)
	for i := 0; i < 25; i++ {
		// Repeats are intentional: listening history keeps every play, not just
		// unique tracks, and the history endpoint must not deduplicate them.
		history = append(history, tracks[i%len(tracks)])
	}
	return &mockBridge{
		tracks:      tracks,
		likedTracks: likedTracks,
		history:     history,
		artists: []discoveryArtist{
			{URI: "spotify:artist:0000000000000000000101", Name: "Mock Ensemble"},
			{URI: "spotify:artist:0000000000000000000102", Name: "Another Fixture"},
		},
		albums: []discoveryAlbum{
			{URI: "spotify:album:0000000000000000000201", Name: "Fixture Album", Artists: []string{"Mock Ensemble"}, Year: 2024, AlbumType: "ALBUM"},
			{URI: "spotify:album:0000000000000000000202", Name: "Fixture Album Two", Artists: []string{"Another Fixture"}, Year: 2023, AlbumType: "ALBUM"},
		},
		lists: []discoveryPlaylist{
			{URI: "spotify:playlist:0000000000000000000301", Name: "Fixture Playlist One", Owner: "You", Tracks: 12},
			{URI: "spotify:playlist:0000000000000000000302", Name: "Fixture Playlist Two", Owner: "You", Tracks: 4},
		},
		current: tracks[0],
		nextUp:  []discoveryTrack{tracks[1]},
		lyrics: map[string]lyricsPayload{
			tracks[0].URI: {
				URI:       tracks[0].URI,
				Available: true,
				Synced:    true,
				Lines: []lyricsLine{
					{StartTimeMs: 0, Text: "Synthetic fixture line one"},
					{StartTimeMs: 4200, Text: "Synthetic fixture line two"},
					{StartTimeMs: 9100, Text: "Synthetic fixture line three"},
					{StartTimeMs: 15000, Text: "Synthetic fixture line four"},
				},
			},
			tracks[1].URI: {
				URI:       tracks[1].URI,
				Available: true,
				Synced:    false,
				Lines: []lyricsLine{
					{Text: "Synthetic plain fixture line one"},
					{Text: ""},
					{Text: "Synthetic plain fixture line two"},
				},
			},
			tracks[2].URI: {
				URI:       tracks[2].URI,
				Available: false,
				Synced:    false,
				Lines:     []lyricsLine{},
				Reason:    "instrumental",
			},
		},
	}
}

func (m *mockBridge) status(context.Context) (bridgeStatus, error) {
	return bridgeStatus{ExtensionConnected: true}, nil
}

func (m *mockBridge) call(ctx context.Context, op string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	switch op {
	case "search":
		query := strings.ToLower(strings.TrimSpace(stringParam(params, "query")))
		if query == "ratelimit" {
			return &bridgeHTTPError{Status: http.StatusTooManyRequests, RetryAfter: "2"}
		}
		match := func(name string) bool {
			return query == "" || strings.Contains(strings.ToLower(name), query)
		}
		res := bridgeSearch{Source: "mock", Query: query}
		for _, track := range m.tracks {
			if match(track.Name) || match(track.Album) || match(strings.Join(track.Artists, " ")) {
				res.Tracks = append(res.Tracks, track)
			}
		}
		for _, artist := range m.artists {
			if match(artist.Name) {
				res.Artists = append(res.Artists, artist)
			}
		}
		for _, album := range m.albums {
			if match(album.Name) {
				res.Albums = append(res.Albums, album)
			}
		}
		for _, list := range m.lists {
			if match(list.Name) {
				res.Playlists = append(res.Playlists, list)
			}
		}
		return assign(out, res)
	case "recent":
		return assign(out, bridgeLibrary{Source: "mock", Items: append([]discoveryTrack(nil), m.tracks...)})
	case "history":
		offset := intParam(params, "offset", 0)
		if offset < 0 {
			offset = 0
		}
		if offset > playlistPageMaxOffset {
			offset = playlistPageMaxOffset
		}
		pageLimit := intParam(params, "limit", historyPageDefaultLimit)
		if pageLimit < 1 {
			pageLimit = historyPageDefaultLimit
		}
		if pageLimit > historyPageMaxLimit {
			pageLimit = historyPageMaxLimit
		}
		start := offset
		if start > len(m.history) {
			start = len(m.history)
		}
		end := start + pageLimit
		if end > len(m.history) {
			end = len(m.history)
		}
		items := append([]discoveryTrack(nil), m.history[start:end]...)
		return assign(out, bridgeHistory{
			Source:  "mock",
			Items:   items,
			Offset:  offset,
			Limit:   pageLimit,
			Total:   len(m.history),
			HasMore: len(items) > 0 && offset+pageLimit < len(m.history),
		})
	case "liked":
		items := make([]discoveryTrack, 0, len(m.tracks))
		for _, track := range m.tracks {
			if m.likedTracks[track.URI] {
				items = append(items, track)
			}
		}
		return assign(out, bridgeLibrary{Source: "mock", Items: items})
	case "trackLiked":
		uri := stringParam(params, "uri")
		if !validTrackURI(uri) {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "invalid uri"}
		}
		if _, ok := m.track(uri); !ok {
			return &bridgeHTTPError{Status: http.StatusConflict, Message: "unknown track"}
		}
		return assign(out, map[string]any{"uri": uri, "liked": m.likedTracks[uri]})
	case "setTrackLiked":
		uri := stringParam(params, "uri")
		if !validTrackURI(uri) {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "invalid uri"}
		}
		fields, _ := params.(map[string]any)
		liked, ok := fields["liked"].(bool)
		if !ok {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "liked must be boolean"}
		}
		if _, ok := m.track(uri); !ok {
			return &bridgeHTTPError{Status: http.StatusConflict, Message: "unknown track"}
		}
		m.likedTracks[uri] = liked
		return assign(out, map[string]any{"uri": uri, "liked": m.likedTracks[uri]})
	case "lyrics":
		uri := stringParam(params, "uri")
		if !validTrackURI(uri) {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "invalid uri"}
		}
		if _, ok := m.track(uri); !ok {
			return &bridgeHTTPError{Status: http.StatusConflict, Message: "unknown track"}
		}
		payload, ok := m.lyrics[uri]
		if !ok {
			payload = lyricsPayload{
				URI:       uri,
				Available: false,
				Synced:    false,
				Lines:     []lyricsLine{},
				Reason:    "no_lyrics",
			}
		}
		return assign(out, payload)
	case "playlists":
		return assign(out, bridgePlaylists{Source: "mock", Items: append([]discoveryPlaylist(nil), m.lists...)})
	case "home":
		return assign(out, bridgeHome{
			Source: "mock",
			Sections: []recommendationSection{
				{
					Title: "Made for You",
					Items: []recommendationItem{
						{Kind: "playlist", URI: "spotify:playlist:0000000000000000000301", Name: "Fixture Daily Mix", Owner: "You", Tracks: 12},
						{Kind: "playlist", URI: "spotify:playlist:0000000000000000000302", Name: "Fixture Radio", Owner: "Spotify", Tracks: 20},
					},
				},
				{
					Title: "Recommended Albums",
					Items: []recommendationItem{
						{Kind: "album", URI: "spotify:album:0000000000000000000201", Name: "Fixture Album", Artists: []string{"Mock Ensemble"}},
					},
				},
			},
		})
	case "artist":
		uri := strings.TrimSpace(stringParam(params, "uri"))
		if !artistDetailURI.MatchString(uri) {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "invalid uri"}
		}
		var found *discoveryArtist
		for i := range m.artists {
			if m.artists[i].URI == uri {
				found = &m.artists[i]
				break
			}
		}
		if found == nil {
			return assign(out, bridgeArtist{
				Source:         "mock",
				URI:            uri,
				Available:      false,
				Reason:         "not_found",
				TopTracks:      []discoveryTrack{},
				Albums:         []discoveryAlbum{},
				RelatedArtists: []discoveryArtist{},
			})
		}
		topTracks := make([]discoveryTrack, 0, len(m.tracks))
		for _, track := range m.tracks {
			for _, artist := range track.Artists {
				if artist == found.Name {
					topTracks = append(topTracks, track)
					break
				}
			}
		}
		albums := make([]discoveryAlbum, 0, len(m.albums))
		for _, album := range m.albums {
			for _, artist := range album.Artists {
				if artist == found.Name {
					albums = append(albums, album)
					break
				}
			}
		}
		related := make([]discoveryArtist, 0, len(m.artists))
		for _, artist := range m.artists {
			if artist.URI != found.URI {
				related = append(related, artist)
			}
		}
		return assign(out, bridgeArtist{
			Source:         "mock",
			URI:            uri,
			Available:      true,
			Name:           found.Name,
			Image:          found.Image,
			TopTracks:      topTracks,
			Albums:         albums,
			RelatedArtists: related,
		})
	case "album":
		uri := strings.TrimSpace(stringParam(params, "uri"))
		if !albumDetailURI.MatchString(uri) {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "invalid uri"}
		}
		offset := intParam(params, "offset", 0)
		if offset < 0 {
			offset = 0
		}
		if offset > albumPageMaxOffset {
			offset = albumPageMaxOffset
		}
		pageLimit := intParam(params, "limit", albumPageDefaultLimit)
		if pageLimit < 1 {
			pageLimit = albumPageDefaultLimit
		}
		if pageLimit > albumPageMaxLimit {
			pageLimit = albumPageMaxLimit
		}
		var found *discoveryAlbum
		for i := range m.albums {
			if m.albums[i].URI == uri {
				found = &m.albums[i]
				break
			}
		}
		if found == nil {
			return assign(out, bridgeAlbum{
				Source:     "mock",
				URI:        uri,
				Available:  false,
				Reason:     "not_found",
				Artists:    []bridgeAlbumArtist{},
				Copyrights: []string{},
				Tracks:     []discoveryTrack{},
				Offset:     offset,
				Limit:      pageLimit,
			})
		}
		allTracks := make([]discoveryTrack, 0, len(m.tracks))
		for _, track := range m.tracks {
			if track.Album == found.Name {
				allTracks = append(allTracks, track)
			}
		}
		start := offset
		if start > len(allTracks) {
			start = len(allTracks)
		}
		end := start + pageLimit
		if end > len(allTracks) {
			end = len(allTracks)
		}
		page := append([]discoveryTrack(nil), allTracks[start:end]...)
		artists := make([]bridgeAlbumArtist, 0, len(found.Artists))
		for _, name := range found.Artists {
			entry := bridgeAlbumArtist{Name: name}
			for _, artist := range m.artists {
				if artist.Name == name {
					entry.URI = artist.URI
					entry.Image = artist.Image
					break
				}
			}
			artists = append(artists, entry)
		}
		releaseDate := "2024-05-10"
		if found.Year == 2023 {
			releaseDate = "2023-09-01"
		}
		return assign(out, bridgeAlbum{
			Source:      "mock",
			URI:         uri,
			Available:   true,
			Name:        found.Name,
			Image:       found.Image,
			Artists:     artists,
			ReleaseDate: releaseDate,
			Year:        found.Year,
			AlbumType:   found.AlbumType,
			Copyrights:  []string{"Fixture copyright"},
			Tracks:      page,
			Offset:      offset,
			Limit:       pageLimit,
			Total:       len(allTracks),
			HasMore:     len(page) > 0 && offset+pageLimit < len(allTracks),
		})
	case "playlistTracks":
		uri := stringParam(params, "uri")
		if !playlistURI.MatchString(uri) {
			return &bridgeHTTPError{Status: http.StatusBadRequest, Message: "invalid uri"}
		}
		known := false
		for _, list := range m.lists {
			if list.URI == uri {
				known = true
				break
			}
		}
		if !known {
			return &bridgeHTTPError{Status: http.StatusConflict, Message: "unknown playlist"}
		}
		offset := intParam(params, "offset", 0)
		if offset < 0 {
			offset = 0
		}
		if offset > playlistPageMaxOffset {
			offset = playlistPageMaxOffset
		}
		pageLimit := intParam(params, "limit", playlistPageDefaultLimit)
		if pageLimit < 1 {
			pageLimit = playlistPageDefaultLimit
		}
		if pageLimit > playlistPageMaxLimit {
			pageLimit = playlistPageMaxLimit
		}
		start := offset
		if start > len(m.tracks) {
			start = len(m.tracks)
		}
		end := start + pageLimit
		if end > len(m.tracks) {
			end = len(m.tracks)
		}
		items := append([]discoveryTrack(nil), m.tracks[start:end]...)
		return assign(out, bridgePlaylistTracks{
			Source:  "mock",
			URI:     uri,
			Items:   items,
			Offset:  offset,
			Limit:   pageLimit,
			Total:   len(m.tracks),
			HasMore: len(items) > 0 && offset+pageLimit < len(m.tracks),
		})
	case "queueList":
		current := m.current
		return assign(out, bridgeQueue{
			Source:  "mock",
			Current: &current,
			Queue:   append([]discoveryTrack(nil), m.queued...),
			NextUp:  append([]discoveryTrack(nil), m.nextUp...),
		})
	case "queueAdd":
		uri := stringParam(params, "uri")
		track, ok := m.track(uri)
		if !ok {
			return &bridgeHTTPError{Status: http.StatusConflict, Message: "unknown track"}
		}
		m.queueUIDSeq++
		track.QueueUID = "mock-queue-" + strconv.Itoa(m.queueUIDSeq)
		m.queued = append(m.queued, track)
		return assign(out, map[string]string{"queued": uri})
	case "queueRemove":
		uri := stringParam(params, "uri")
		uid := stringParam(params, "uid")
		if uid == "" {
			kept := m.queued[:0]
			for _, track := range m.queued {
				if track.URI != uri {
					kept = append(kept, track)
				}
			}
			if len(kept) != len(m.queued) {
				m.queued = kept
				return assign(out, map[string]string{"removed": uri})
			}
			return &bridgeHTTPError{Status: http.StatusConflict, Message: "track is not in the queue"}
		}
		for i, track := range m.queued {
			if track.URI == uri && track.QueueUID == uid {
				m.queued = append(m.queued[:i], m.queued[i+1:]...)
				return assign(out, map[string]string{"removed": uri})
			}
		}
		return &bridgeHTTPError{Status: http.StatusConflict, Message: "track is not in the queue"}
	case "play":
		uri := stringParam(params, "uri")
		if strings.HasPrefix(uri, "spotify:track:") {
			track, ok := m.track(uri)
			if !ok {
				return &bridgeHTTPError{Status: http.StatusConflict, Message: "unknown track"}
			}
			m.current = track
		} else {
			m.current = m.tracks[0]
		}
		return assign(out, map[string]string{"playing": uri})
	case "getShuffle":
		return assign(out, map[string]bool{"shuffle": false})
	case "setShuffle":
		return assign(out, map[string]bool{"shuffle": boolParam(params, "shuffle")})
	case "playerState":
		return assign(out, map[string]any{"paused": true})
	}
	return &bridgeHTTPError{Status: http.StatusNotImplemented, Message: "unsupported operation in mock bridge"}
}

func (m *mockBridge) track(uri string) (discoveryTrack, bool) {
	for _, track := range m.tracks {
		if track.URI == uri {
			return track, true
		}
	}
	return discoveryTrack{}, false
}

// nowPlaying returns the mock bridge's current track. Callers use it after a
// successful play to mirror state without holding the bridge mutex.
func (m *mockBridge) nowPlaying() discoveryTrack {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.current
}

func assign(out any, value any) error {
	if out == nil {
		return nil
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return json.Unmarshal(encoded, out)
}

func stringParam(params any, key string) string {
	fields, ok := params.(map[string]any)
	if !ok {
		return ""
	}
	value, _ := fields[key].(string)
	return value
}

func boolParam(params any, key string) bool {
	fields, ok := params.(map[string]any)
	if !ok {
		return false
	}
	value, _ := fields[key].(bool)
	return value
}

func intParam(params any, key string, def int) int {
	fields, ok := params.(map[string]any)
	if !ok {
		return def
	}
	switch value := fields[key].(type) {
	case int:
		return value
	case int64:
		return int(value)
	case float64:
		return int(value)
	case json.Number:
		if n, err := value.Int64(); err == nil {
			return int(n)
		}
	}
	return def
}
