package control

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

type apiArtistAlbum struct {
	URI       string   `json:"uri"`
	Name      string   `json:"name"`
	Artists   []string `json:"artists"`
	Image     string   `json:"image"`
	Year      int      `json:"year"`
	AlbumType string   `json:"albumType"`
}

type apiArtistDetail struct {
	Source            string               `json:"source"`
	Available         bool                 `json:"available"`
	Error             string               `json:"error"`
	Reason            string               `json:"reason"`
	URI               string               `json:"uri"`
	Name              string               `json:"name"`
	Image             string               `json:"image"`
	MonthlyListeners  int64                `json:"monthlyListeners"`
	TopTracks         []apiDiscoveryTrack  `json:"topTracks"`
	TopTracksDegraded bool                 `json:"topTracksDegraded"`
	Albums            []apiArtistAlbum     `json:"albums"`
	RelatedArtists    []apiDiscoveryArtist `json:"relatedArtists"`
}

type apiAlbumArtist struct {
	URI   string `json:"uri"`
	Name  string `json:"name"`
	Image string `json:"image"`
}

type apiAlbumTrack struct {
	URI        string   `json:"uri"`
	Name       string   `json:"name"`
	Artists    []string `json:"artists"`
	Album      string   `json:"album"`
	DurationMs int64    `json:"durationMs"`
	Image      string   `json:"image"`
	Playable   *bool    `json:"playable"`
}

type apiAlbumDetail struct {
	Source      string           `json:"source"`
	Available   bool             `json:"available"`
	Error       string           `json:"error"`
	Reason      string           `json:"reason"`
	URI         string           `json:"uri"`
	Name        string           `json:"name"`
	Image       string           `json:"image"`
	Artists     []apiAlbumArtist `json:"artists"`
	ReleaseDate string           `json:"releaseDate"`
	Year        int              `json:"year"`
	AlbumType   string           `json:"albumType"`
	Copyrights  []string         `json:"copyrights"`
	Tracks      []apiAlbumTrack  `json:"tracks"`
	Offset      int              `json:"offset"`
	Limit       int              `json:"limit"`
	Total       int              `json:"total"`
	HasMore     bool             `json:"hasMore"`
}

func TestDiscoveryArtist(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	const artistURI = "spotify:artist:0000000000000000000101"

	t.Run("loads artist overview with tracks, albums and related artists", func(t *testing.T) {
		var artist apiArtistDetail
		target := srv.URL + "/api/artist?uri=" + url.QueryEscape(artistURI)
		resp := getDiscoveryJSON(t, client, target, &artist)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/artist = %d, want 200", resp.StatusCode)
		}
		if artist.Source != "mock" || artist.URI != artistURI || !artist.Available {
			t.Fatalf("artist identity = %+v", artist)
		}
		if artist.Name != "Mock Ensemble" {
			t.Fatalf("artist name = %q, want Mock Ensemble", artist.Name)
		}
		if len(artist.TopTracks) != 2 || artist.TopTracks[0].Name != "Discovery Track A" ||
			artist.TopTracks[1].Name != "Discovery Track B" {
			t.Fatalf("top tracks = %+v", artist.TopTracks)
		}
		if len(artist.Albums) != 1 || artist.Albums[0].URI != "spotify:album:0000000000000000000201" ||
			artist.Albums[0].Year != 2024 || artist.Albums[0].AlbumType != "ALBUM" {
			t.Fatalf("albums = %+v", artist.Albums)
		}
		if len(artist.RelatedArtists) != 1 || artist.RelatedArtists[0].Name != "Another Fixture" {
			t.Fatalf("related artists = %+v", artist.RelatedArtists)
		}
		if artist.Image != "" || artist.Albums[0].Image != "" || artist.RelatedArtists[0].Image != "" {
			t.Fatalf("artist payload leaked unexpected images: %+v", artist)
		}
	})

	t.Run("unknown artist is honestly unavailable", func(t *testing.T) {
		var artist apiArtistDetail
		target := srv.URL + "/api/artist?uri=" + url.QueryEscape("spotify:artist:0000000000000000000199")
		resp := getDiscoveryJSON(t, client, target, &artist)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET unknown artist = %d, want 200", resp.StatusCode)
		}
		if artist.Available || artist.Reason != "not_found" || strings.TrimSpace(artist.Error) == "" {
			t.Fatalf("unknown artist = %+v, want unavailable not_found with error", artist)
		}
		if artist.TopTracks == nil || artist.Albums == nil || artist.RelatedArtists == nil {
			t.Fatalf("unknown artist arrays must be empty arrays, not null: %+v", artist)
		}
		if len(artist.TopTracks) != 0 || len(artist.Albums) != 0 || len(artist.RelatedArtists) != 0 {
			t.Fatalf("unknown artist leaked content: %+v", artist)
		}
	})

	t.Run("validation and auth", func(t *testing.T) {
		for _, uri := range []string{
			"",
			"spotify:album:0000000000000000000201",
			"spotify:artist:bad!id",
			"https://evil.example/artist",
			"spotify:artist:" + strings.Repeat("a", 180),
		} {
			resp := request(t, client, http.MethodGet, srv.URL+"/api/artist?uri="+url.QueryEscape(uri), "", nil)
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("invalid artist uri %q = %d, want 400", uri, resp.StatusCode)
			}
		}
		anonymous := newClient()
		resp := request(t, anonymous, http.MethodGet, srv.URL+"/api/artist?uri="+url.QueryEscape(artistURI), "", nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("anonymous artist = %d, want 401", resp.StatusCode)
		}
	})

	t.Run("without bridge", func(t *testing.T) {
		noBridge, _, _ := newTestServerWith(t, func(cfg *Config) {
			cfg.Provider = ProviderMPRIS
		})
		c := newClient()
		login(t, c, noBridge.URL, "test-control-token-123456")
		resp := request(t, c, http.MethodGet, noBridge.URL+"/api/artist?uri="+url.QueryEscape(artistURI), "", nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("artist without bridge = %d, want 503", resp.StatusCode)
		}
	})
}

func TestDiscoveryAlbum(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	const albumURI = "spotify:album:0000000000000000000201"

	t.Run("returns metadata and ordered playable tracks", func(t *testing.T) {
		var album apiAlbumDetail
		target := srv.URL + "/api/album?uri=" + url.QueryEscape(albumURI)
		resp := getDiscoveryJSON(t, client, target, &album)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/album = %d, want 200", resp.StatusCode)
		}
		if album.Source != "mock" || album.URI != albumURI || !album.Available {
			t.Fatalf("album identity = %+v", album)
		}
		if album.Name != "Fixture Album" || album.ReleaseDate != "2024-05-10" ||
			album.Year != 2024 || album.AlbumType != "ALBUM" {
			t.Fatalf("album metadata = %+v", album)
		}
		if len(album.Copyrights) != 1 || album.Copyrights[0] != "Fixture copyright" {
			t.Fatalf("copyrights = %+v", album.Copyrights)
		}
		if len(album.Artists) != 1 || album.Artists[0].Name != "Mock Ensemble" ||
			album.Artists[0].URI != "spotify:artist:0000000000000000000101" {
			t.Fatalf("album artists = %+v", album.Artists)
		}
		if album.Offset != 0 || album.Limit != 50 || album.Total != 2 || album.HasMore {
			t.Fatalf("page metadata = offset %d limit %d total %d hasMore %v",
				album.Offset, album.Limit, album.Total, album.HasMore)
		}
		if len(album.Tracks) != 2 || album.Tracks[0].Name != "Discovery Track A" ||
			album.Tracks[1].Name != "Discovery Track B" {
			t.Fatalf("tracks = %+v", album.Tracks)
		}
		if album.Tracks[0].Album != "Fixture Album" || album.Tracks[0].Artists[0] != "Mock Ensemble" {
			t.Fatalf("track metadata = %+v", album.Tracks[0])
		}
		if album.Tracks[0].Image != "" || album.Tracks[1].Image != "" {
			t.Fatalf("album track images = %+v", album.Tracks)
		}
	})

	t.Run("paginates with hasMore and caps limits", func(t *testing.T) {
		var first apiAlbumDetail
		target := srv.URL + "/api/album?uri=" + url.QueryEscape(albumURI) + "&offset=0&limit=1"
		resp := getDiscoveryJSON(t, client, target, &first)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET first page = %d, want 200", resp.StatusCode)
		}
		if first.Offset != 0 || first.Limit != 1 || first.Total != 2 || !first.HasMore {
			t.Fatalf("first page = %+v", first)
		}
		if len(first.Tracks) != 1 || first.Tracks[0].Name != "Discovery Track A" {
			t.Fatalf("first page tracks = %+v", first.Tracks)
		}

		var second apiAlbumDetail
		target = srv.URL + "/api/album?uri=" + url.QueryEscape(albumURI) + "&offset=1&limit=1"
		resp = getDiscoveryJSON(t, client, target, &second)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET second page = %d, want 200", resp.StatusCode)
		}
		if second.Offset != 1 || second.Limit != 1 || second.Total != 2 || second.HasMore {
			t.Fatalf("second page = %+v", second)
		}
		if len(second.Tracks) != 1 || second.Tracks[0].Name != "Discovery Track B" {
			t.Fatalf("second page tracks = %+v", second.Tracks)
		}

		var capped apiAlbumDetail
		target = srv.URL + "/api/album?uri=" + url.QueryEscape(albumURI) + "&limit=1000"
		resp = getDiscoveryJSON(t, client, target, &capped)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET capped page = %d, want 200", resp.StatusCode)
		}
		if capped.Limit != albumPageMaxLimit {
			t.Fatalf("capped limit = %d, want %d", capped.Limit, albumPageMaxLimit)
		}

		var past apiAlbumDetail
		target = srv.URL + "/api/album?uri=" + url.QueryEscape(albumURI) + "&offset=99&limit=10"
		resp = getDiscoveryJSON(t, client, target, &past)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET past-end page = %d, want 200", resp.StatusCode)
		}
		if len(past.Tracks) != 0 || past.HasMore {
			t.Fatalf("past-end page = %+v, want empty/false", past)
		}
	})

	t.Run("unknown album is honestly unavailable", func(t *testing.T) {
		var album apiAlbumDetail
		target := srv.URL + "/api/album?uri=" + url.QueryEscape("spotify:album:0000000000000000000299")
		resp := getDiscoveryJSON(t, client, target, &album)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET unknown album = %d, want 200", resp.StatusCode)
		}
		if album.Available || album.Reason != "not_found" || strings.TrimSpace(album.Error) == "" {
			t.Fatalf("unknown album = %+v, want unavailable not_found with error", album)
		}
		if album.Tracks == nil || album.Artists == nil || album.Copyrights == nil {
			t.Fatalf("unknown album arrays must be empty arrays, not null: %+v", album)
		}
		if len(album.Tracks) != 0 || album.HasMore {
			t.Fatalf("unknown album leaked tracks: %+v", album)
		}
	})

	t.Run("validation and auth", func(t *testing.T) {
		badTargets := []string{
			"/api/album",
			"/api/album?uri=" + url.QueryEscape("spotify:playlist:123"),
			"/api/album?uri=" + url.QueryEscape("https://evil.example/album"),
			"/api/album?uri=" + url.QueryEscape("spotify:album:bad!id"),
			"/api/album?uri=" + url.QueryEscape(albumURI) + "&offset=-1",
			"/api/album?uri=" + url.QueryEscape(albumURI) + "&offset=abc",
			"/api/album?uri=" + url.QueryEscape(albumURI) + "&offset=1000001",
			"/api/album?uri=" + url.QueryEscape(albumURI) + "&limit=0",
			"/api/album?uri=" + url.QueryEscape(albumURI) + "&limit=-1",
			"/api/album?uri=" + url.QueryEscape(albumURI) + "&limit=abc",
		}
		for _, target := range badTargets {
			resp := request(t, client, http.MethodGet, srv.URL+target, "", nil)
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("GET %s = %d, want 400", target, resp.StatusCode)
			}
		}
		anonymous := newClient()
		resp := request(t, anonymous, http.MethodGet, srv.URL+"/api/album?uri="+url.QueryEscape(albumURI), "", nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("anonymous album = %d, want 401", resp.StatusCode)
		}
	})

	t.Run("without bridge", func(t *testing.T) {
		noBridge, _, _ := newTestServerWith(t, func(cfg *Config) {
			cfg.Provider = ProviderMPRIS
		})
		c := newClient()
		login(t, c, noBridge.URL, "test-control-token-123456")
		resp := request(t, c, http.MethodGet, noBridge.URL+"/api/album?uri="+url.QueryEscape(albumURI), "", nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("album without bridge = %d, want 503", resp.StatusCode)
		}
	})
}

func TestCleanDetailPayloads(t *testing.T) {
	playableFalse := false
	playableTrue := true
	_ = playableTrue
	artist := cleanArtist(bridgeArtist{
		Source:            "client",
		Available:         true,
		Name:              "  Bad\u0000 Artist  ",
		Image:             "https://evil.example/artist.jpg",
		MonthlyListeners:  -5,
		TopTracksDegraded: true,
		TopTracks: []discoveryTrack{
			{URI: "https://evil.example/track", Name: "Bad", Image: "https://evil.example/x"},
			{
				URI:      "spotify:track:ok",
				Name:     "  Good\u0007 Track  ",
				Artists:  []string{"Artist\u0000One"},
				Album:    "Album",
				Image:    "https://evil.example/image",
				Playable: &playableFalse,
			},
			{
				URI:      "spotify:track:ok2",
				Name:     "Playable",
				Playable: &playableTrue,
			},
		},
		Albums: []discoveryAlbum{
			{URI: "https://evil.example/album", Name: "Bad", Image: "https://i.scdn.co/image/ok"},
			{
				URI:       "spotify:album:0000000000000000000201",
				Name:      "  Album\u0000 Name  ",
				Artists:   []string{" Artist "},
				Image:     "https://i.scdn.co/image/ok",
				Year:      99,
				AlbumType: "mixtape",
			},
		},
		RelatedArtists: []discoveryArtist{
			{URI: "spotify:track:notartist", Name: "Wrong"},
			{URI: "spotify:artist:0000000000000000000101", Name: " Related ", Image: "https://evil.example/x"},
		},
	}, "spotify:artist:0000000000000000000101")
	if !artist.Available || artist.Name != "Bad Artist" || artist.Image != "" || artist.MonthlyListeners != 0 ||
		!artist.TopTracksDegraded {
		t.Fatalf("cleaned artist = %+v", artist)
	}
	unknownReason := cleanArtist(bridgeArtist{Available: false, Reason: "mystery"}, "spotify:artist:0000000000000000000101")
	if unknownReason.Available || unknownReason.Reason != "unavailable" ||
		strings.TrimSpace(unknownReason.Error) == "" {
		t.Fatalf("unknown detail reason should be retryable unavailable: %+v", unknownReason)
	}
	if len(artist.TopTracks) != 2 || artist.TopTracks[0].Name != "Good Track" ||
		artist.TopTracks[0].Image != "" || artist.TopTracks[0].Playable == nil || *artist.TopTracks[0].Playable {
		t.Fatalf("cleaned top tracks = %+v", artist.TopTracks)
	}
	if artist.TopTracks[1].Playable != nil {
		t.Fatalf("playable=true should be omitted: %+v", artist.TopTracks[1])
	}
	if len(artist.Albums) != 1 || artist.Albums[0].Name != "Album Name" ||
		artist.Albums[0].Year != 0 || artist.Albums[0].AlbumType != "" ||
		artist.Albums[0].Image != "https://i.scdn.co/image/ok" {
		t.Fatalf("cleaned albums = %+v", artist.Albums)
	}
	if len(artist.RelatedArtists) != 1 || artist.RelatedArtists[0].Name != "Related" ||
		artist.RelatedArtists[0].Image != "" {
		t.Fatalf("cleaned related = %+v", artist.RelatedArtists)
	}

	album := cleanAlbum(bridgeAlbum{
		Source:      "client",
		Available:   true,
		Name:        "  Album\u0000 Name  ",
		Image:       "https://evil.example/cover",
		ReleaseDate: "2024-99-99",
		Year:        99,
		AlbumType:   "single",
		Artists: []bridgeAlbumArtist{
			{URI: "spotify:artist:0000000000000000000101", Name: " Artist One ", Image: "https://i.scdn.co/image/a1"},
			{URI: "https://evil.example/artist", Name: "Bad Link", Image: "https://evil.example/x"},
			{URI: "spotify:artist:0000000000000000000102", Name: "   "},
		},
		Copyrights: []string{"  One\u0000 ", "", "Two", "Three", "Four", "Five"},
		Tracks: []discoveryTrack{
			{URI: "https://evil.example/track", Name: "Bad"},
			{
				URI:      "spotify:track:ok",
				Name:     "Track",
				Artists:  []string{"Artist"},
				Album:    "Album",
				Image:    "https://evil.example/image",
				Playable: &playableFalse,
			},
		},
		Offset: 0,
		Limit:  50,
		Total:  100,
	}, "spotify:album:0000000000000000000201", 0, 50)
	if !album.Available || album.Name != "Album Name" || album.Image != "" ||
		album.ReleaseDate != "" || album.Year != 0 || album.AlbumType != "SINGLE" {
		t.Fatalf("cleaned album = %+v", album)
	}
	if len(album.Artists) != 2 || album.Artists[0].URI != "spotify:artist:0000000000000000000101" ||
		album.Artists[1].URI != "" || album.Artists[1].Name != "Bad Link" {
		t.Fatalf("cleaned album artists = %+v", album.Artists)
	}
	if len(album.Copyrights) != albumCopyrightMax || album.Copyrights[0] != "One" {
		t.Fatalf("cleaned copyrights = %+v", album.Copyrights)
	}
	if len(album.Tracks) != 1 || album.Tracks[0].Playable == nil || *album.Tracks[0].Playable ||
		album.Tracks[0].Image != "" {
		t.Fatalf("cleaned album tracks = %+v", album.Tracks)
	}
	if album.Total != 100 || !album.HasMore {
		t.Fatalf("album paging = total %d hasMore %v, want 100/true", album.Total, album.HasMore)
	}

	date := cleanAlbum(bridgeAlbum{
		Source:      "client",
		Available:   true,
		Name:        "Album",
		ReleaseDate: "2024-05-10",
		Year:        0,
		AlbumType:   "EP",
		Total:       1,
		Tracks:      []discoveryTrack{{URI: "spotify:track:ok", Name: "Track"}},
	}, "spotify:album:0000000000000000000201", 0, 50)
	if date.ReleaseDate != "2024-05-10" || date.Year != 2024 || date.AlbumType != "EP" {
		t.Fatalf("release info = %+v", date)
	}

	missingTotal := cleanAlbum(bridgeAlbum{
		Source:    "client",
		Available: true,
		Name:      "Unknown Total Album",
		Tracks:    []discoveryTrack{{URI: " spotify:track:ok ", Name: " Track "}},
		Offset:    0,
		Limit:     50,
		Total:     0,
		HasMore:   true,
	}, "spotify:album:0000000000000000000201", 0, 50)
	if missingTotal.Total != 0 || !missingTotal.HasMore || len(missingTotal.Tracks) != 1 ||
		missingTotal.Tracks[0].URI != "spotify:track:ok" || missingTotal.Tracks[0].Name != "Track" {
		t.Fatalf("missing total paging = %+v", missingTotal)
	}
	finishedUnknownTotal := cleanAlbum(bridgeAlbum{
		Source:    "client",
		Available: true,
		Name:      "Finished Album",
		Tracks:    []discoveryTrack{{URI: "spotify:track:ok", Name: "Track"}},
		Offset:    2,
		Limit:     50,
		Total:     0,
		HasMore:   false,
	}, "spotify:album:0000000000000000000201", 2, 50)
	if finishedUnknownTotal.Total != 3 || finishedUnknownTotal.HasMore {
		t.Fatalf("finished unknown total = %+v, want total 3 without more pages", finishedUnknownTotal)
	}

	for _, unavailable := range []struct {
		kind   string
		reason string
	}{
		{kind: "artist", reason: "not_found"},
		{kind: "artist", reason: "unsupported"},
		{kind: "artist", reason: "something"},
		{kind: "album", reason: "not_found"},
		{kind: "album", reason: "unsupported"},
	} {
		msg := detailUnavailableMessage(unavailable.kind, unavailable.reason)
		if strings.TrimSpace(msg) == "" {
			t.Fatalf("empty unavailable message for %+v", unavailable)
		}
		if strings.Contains(msg, "something") {
			t.Fatalf("unknown reason leaked into message: %q", msg)
		}
	}

	_ = playableTrue
}

func TestCleanArtistSectionsDropsEmptyAndUnsafeItems(t *testing.T) {
	sections := cleanArtistSections([]bridgeArtistSection{
		{Title: "  ", Albums: []discoveryAlbum{{URI: "spotify:album:ok", Name: "Ok"}}},
		{Title: "Empty"},
		{
			Title: "Appears on",
			Albums: []discoveryAlbum{
				{URI: "spotify:album:ok", Name: " Good Album ", Artists: []string{" Artist "}, Year: 2024},
				{URI: "https://evil.example/album", Name: "Bad"},
			},
		},
		{
			Title:  "Radio",
			Artists: []discoveryArtist{
				{URI: "spotify:artist:ok", Name: "Good Artist"},
				{URI: "spotify:user:bad", Name: "Bad Artist"},
			},
			Playlists: []discoveryPlaylist{
				{URI: "spotify:playlist:ok", Name: "Good Playlist", Owner: "Spotify", Tracks: 12},
				{URI: "spotify:playlist:empty", Name: " "},
			},
		},
	}, artistSectionMax, artistSectionItemMax)
	if len(sections) != 2 {
		t.Fatalf("sections = %+v, want two non-empty sections", sections)
	}
	if sections[0].Title != "Appears on" || len(sections[0].Albums) != 1 ||
		sections[0].Albums[0].Name != "Good Album" {
		t.Fatalf("appears on section = %+v", sections[0])
	}
	if sections[1].Title != "Radio" || len(sections[1].Artists) != 1 ||
		sections[1].Artists[0].Name != "Good Artist" ||
		len(sections[1].Playlists) != 1 || sections[1].Playlists[0].Name != "Good Playlist" {
		t.Fatalf("radio section = %+v", sections[1])
	}
	if got := cleanArtistSections([]bridgeArtistSection{{Title: "Empty"}}, artistSectionMax, artistSectionItemMax); got != nil {
		t.Fatalf("all-empty sections = %+v, want nil", got)
	}
}
