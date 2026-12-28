package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// ---- decoded discovery payloads ------------------------------------------

type apiBridgeStatus struct {
	Available          bool `json:"available"`
	ExtensionConnected bool `json:"extensionConnected"`
}

type apiDiscoveryTrack struct {
	URI        string   `json:"uri"`
	QueueUID   string   `json:"queueUid"`
	Name       string   `json:"name"`
	Artists    []string `json:"artists"`
	Album      string   `json:"album"`
	DurationMs int64    `json:"durationMs"`
	Image      string   `json:"image"`
}

type apiDiscoveryArtist struct {
	URI   string `json:"uri"`
	Name  string `json:"name"`
	Image string `json:"image"`
}

type apiDiscoveryAlbum struct {
	URI     string   `json:"uri"`
	Name    string   `json:"name"`
	Artists []string `json:"artists"`
	Image   string   `json:"image"`
}

type apiDiscoveryPlaylist struct {
	URI    string `json:"uri"`
	Name   string `json:"name"`
	Owner  string `json:"owner"`
	Tracks int    `json:"tracks"`
	Image  string `json:"image"`
}

type apiDiscoveryHome struct {
	Available bool                   `json:"available"`
	Error     string                 `json:"error"`
	Recent    []apiDiscoveryTrack    `json:"recent"`
	Liked     []apiDiscoveryTrack    `json:"liked"`
	Playlists []apiDiscoveryPlaylist `json:"playlists"`
}

type apiRecommendationItem struct {
	Kind       string   `json:"kind"`
	URI        string   `json:"uri"`
	Name       string   `json:"name"`
	Artists    []string `json:"artists"`
	Album      string   `json:"album"`
	Owner      string   `json:"owner"`
	Tracks     int      `json:"tracks"`
	DurationMs int64    `json:"durationMs"`
	Image      string   `json:"image"`
}

type apiRecommendationSection struct {
	Title string                  `json:"title"`
	Items []apiRecommendationItem `json:"items"`
}

type apiRecommendations struct {
	Available bool                       `json:"available"`
	Error     string                     `json:"error"`
	Sections  []apiRecommendationSection `json:"sections"`
}

type apiDiscoveryLibrary struct {
	Available bool                   `json:"available"`
	Error     string                 `json:"error"`
	Liked     []apiDiscoveryTrack    `json:"liked"`
	Playlists []apiDiscoveryPlaylist `json:"playlists"`
}

type apiDiscoverySearch struct {
	Source    string                 `json:"source"`
	Query     string                 `json:"query"`
	Tracks    []apiDiscoveryTrack    `json:"tracks"`
	Artists   []apiDiscoveryArtist   `json:"artists"`
	Albums    []apiDiscoveryAlbum    `json:"albums"`
	Playlists []apiDiscoveryPlaylist `json:"playlists"`
}

type apiDiscoveryQueue struct {
	Source  string              `json:"source"`
	Current *apiDiscoveryTrack  `json:"current"`
	Queue   []apiDiscoveryTrack `json:"queue"`
	NextUp  []apiDiscoveryTrack `json:"nextUp"`
}

type apiDiscoveryPlaylistTracks struct {
	Source  string              `json:"source"`
	URI     string              `json:"uri"`
	Items   []apiDiscoveryTrack `json:"items"`
	Offset  int                 `json:"offset"`
	Limit   int                 `json:"limit"`
	Total   int                 `json:"total"`
	HasMore bool                `json:"hasMore"`
}

// ---- helpers --------------------------------------------------------------

// newDiscoveryServer builds the existing test server in mock mode, which pairs
// the mock player with the deterministic mock discovery bridge, and logs a
// client in.
func newDiscoveryServer(t *testing.T) (*httptest.Server, *http.Client) {
	t.Helper()
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMock
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	return srv, client
}

func decodeDiscoveryJSON(t *testing.T, resp *http.Response, out any) {
	t.Helper()
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		t.Fatalf("decode response: %v", err)
	}
}

func getDiscoveryJSON(t *testing.T, client *http.Client, target string, out any) *http.Response {
	t.Helper()
	resp := request(t, client, http.MethodGet, target, "", nil)
	decodeDiscoveryJSON(t, resp, out)
	return resp
}

func discoveryTrackNames(tracks []apiDiscoveryTrack) map[string]bool {
	names := make(map[string]bool, len(tracks))
	for _, track := range tracks {
		names[track.Name] = true
	}
	return names
}

func discoveryPlaylistNames(playlists []apiDiscoveryPlaylist) map[string]bool {
	names := make(map[string]bool, len(playlists))
	for _, playlist := range playlists {
		names[playlist.Name] = true
	}
	return names
}

// assertNoDiscoveryImages checks that no artwork URL survived cleaning. The
// mock fixtures carry no images, so every payload field must be empty.
func assertNoDiscoveryImages(t *testing.T, what string, tracks []apiDiscoveryTrack, playlists []apiDiscoveryPlaylist) {
	t.Helper()
	if len(tracks) != 0 {
		for i, track := range tracks {
			if track.Image != "" {
				t.Fatalf("%s track %d image = %q, want empty", what, i, track.Image)
			}
		}
	}
	for i, playlist := range playlists {
		if playlist.Image != "" {
			t.Fatalf("%s playlist %d image = %q, want empty", what, i, playlist.Image)
		}
	}
}

func TestDiscoveryBridgeStatus(t *testing.T) {
	srv, client := newDiscoveryServer(t)

	resp := request(t, client, http.MethodGet, srv.URL+"/api/bridge", "", nil)
	var status apiBridgeStatus
	decodeDiscoveryJSON(t, resp, &status)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/bridge = %d, want 200", resp.StatusCode)
	}
	if !status.Available || !status.ExtensionConnected {
		t.Fatalf("bridge status = %+v, want available and extension connected", status)
	}

	anonymous := newClient()
	resp = request(t, anonymous, http.MethodGet, srv.URL+"/api/bridge", "", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/bridge without session = %d, want 401", resp.StatusCode)
	}
}

func TestDiscoveryHome(t *testing.T) {
	srv, client := newDiscoveryServer(t)

	var home apiDiscoveryHome
	resp := getDiscoveryJSON(t, client, srv.URL+"/api/home", &home)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/home = %d, want 200", resp.StatusCode)
	}
	if !home.Available {
		t.Fatalf("home available = false, error = %q", home.Error)
	}
	if len(home.Recent) != 3 || len(home.Liked) != 3 {
		t.Fatalf("home recent=%d liked=%d, want 3 each", len(home.Recent), len(home.Liked))
	}
	wantTracks := []string{"Discovery Track A", "Discovery Track B", "Discovery Track C"}
	recent := discoveryTrackNames(home.Recent)
	liked := discoveryTrackNames(home.Liked)
	for _, name := range wantTracks {
		if !recent[name] {
			t.Fatalf("recent missing %q: %v", name, recent)
		}
		if !liked[name] {
			t.Fatalf("liked missing %q: %v", name, liked)
		}
	}
	if len(home.Playlists) != 2 {
		t.Fatalf("home playlists = %d, want 2", len(home.Playlists))
	}
	playlists := discoveryPlaylistNames(home.Playlists)
	for _, name := range []string{"Fixture Playlist One", "Fixture Playlist Two"} {
		if !playlists[name] {
			t.Fatalf("playlists missing %q: %v", name, playlists)
		}
	}
	assertNoDiscoveryImages(t, "home", append(append([]apiDiscoveryTrack(nil), home.Recent...), home.Liked...), home.Playlists)
}

func TestRecommendations(t *testing.T) {
	srv, client := newDiscoveryServer(t)

	var recs apiRecommendations
	resp := getDiscoveryJSON(t, client, srv.URL+"/api/recommendations", &recs)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/recommendations = %d, want 200", resp.StatusCode)
	}
	if !recs.Available {
		t.Fatalf("recommendations available = false, error = %q", recs.Error)
	}
	if len(recs.Sections) != 2 {
		t.Fatalf("recommendation sections = %d, want 2", len(recs.Sections))
	}
	if recs.Sections[0].Title != "Made for You" || len(recs.Sections[0].Items) != 2 {
		t.Fatalf("first shelf = %+v", recs.Sections[0])
	}
	if recs.Sections[0].Items[0].Kind != "playlist" || recs.Sections[0].Items[0].URI != "spotify:playlist:0000000000000000000301" {
		t.Fatalf("first item = %+v", recs.Sections[0].Items[0])
	}
	if recs.Sections[1].Title != "Recommended Albums" || recs.Sections[1].Items[0].Kind != "album" ||
		len(recs.Sections[1].Items[0].Artists) != 1 || recs.Sections[1].Items[0].Artists[0] != "Mock Ensemble" {
		t.Fatalf("second shelf = %+v", recs.Sections[1])
	}

	anonymous := newClient()
	resp = request(t, anonymous, http.MethodGet, srv.URL+"/api/recommendations", "", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/recommendations without session = %d, want 401", resp.StatusCode)
	}
}

func TestHomeFailureDiagnosticsKeepOnlySafeCategoryAndStatus(t *testing.T) {
	var logs bytes.Buffer
	s := &Server{log: slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))}
	const sensitive = "SENSITIVE_COOKIE_AND_VARIABLES"
	sensitiveErr := &bridgeHTTPError{Status: http.StatusTooManyRequests, Message: sensitive + " Bearer raw-token"}
	s.logBridgeFailure("home recommendations failed", sensitiveErr)
	out := logs.String()
	if !strings.Contains(out, "category=rate_limited") || !strings.Contains(out, "status=429") {
		t.Fatalf("rate-limit log = %q, want safe category/status", out)
	}
	if strings.Contains(out, sensitive) || strings.Contains(out, "raw-token") {
		t.Fatalf("log leaked raw bridge error: %q", out)
	}

	logs.Reset()
	s.logHomeUnavailable(bridgeHome{
		Error:   sensitive,
		Message: sensitive + " raw-message",
		Status:  http.StatusTeapot,
	})
	out = logs.String()
	if !strings.Contains(out, "category=failed") || !strings.Contains(out, "status=418") {
		t.Fatalf("failure log = %q, want safe failed category and numeric status", out)
	}
	if strings.Contains(out, sensitive) || strings.Contains(out, "raw-message") {
		t.Fatalf("log leaked raw home diagnostics: %q", out)
	}

	logs.Reset()
	s.logHomeUnavailable(bridgeHome{Error: "graphql_error", Status: 999})
	out = logs.String()
	if !strings.Contains(out, "category=graphql_error") || !strings.Contains(out, "status=0") {
		t.Fatalf("graphql failure log = %q, want known category and bounded status", out)
	}

	logs.Reset()
	s.logBridgeFailure("home discovery failed", context.DeadlineExceeded)
	out = logs.String()
	if !strings.Contains(out, "category=timeout") || strings.Contains(out, sensitive) {
		t.Fatalf("timeout log = %q, want category-only diagnostic", out)
	}
}

func TestCleanRecommendationSections(t *testing.T) {
	sections := cleanRecommendationSections([]recommendationSection{
		{Title: "  ", Items: []recommendationItem{{Kind: "playlist", URI: "spotify:playlist:ok", Name: "No title"}}},
		{
			Title: "Shelf",
			Items: []recommendationItem{
				{Kind: "playlist", URI: "https://evil.example/x", Name: "Bad URI"},
				{Kind: "album", URI: "spotify:playlist:wrongkind", Name: "Mismatched kind"},
				{Kind: "show", URI: "spotify:show:123", Name: "Unsupported kind"},
				{Kind: "playlist", URI: "spotify:playlist:0000000000000000000301", Name: "Valid", Image: "https://evil.example/img"},
				{Kind: "playlist", URI: "spotify:playlist:0000000000000000000301", Name: "Duplicate"},
			},
		},
	})
	if len(sections) != 1 || sections[0].Title != "Shelf" {
		t.Fatalf("sections = %+v", sections)
	}
	if len(sections[0].Items) != 1 {
		t.Fatalf("items = %+v, want only the valid deduplicated item", sections[0].Items)
	}
	item := sections[0].Items[0]
	if item.Name != "Valid" || item.Image != "" {
		t.Fatalf("cleaned item = %+v", item)
	}

	many := make([]recommendationItem, 0, recommendationMaxItems+4)
	for i := 0; i < recommendationMaxItems+4; i++ {
		many = append(many, recommendationItem{
			Kind: "track",
			URI:  "spotify:track:" + strings.Repeat("a", i+1),
			Name: "Track",
		})
	}
	capped := cleanRecommendationSections([]recommendationSection{{Title: "Tracks", Items: many}})
	if len(capped) != 1 || len(capped[0].Items) != recommendationMaxItems {
		t.Fatalf("capped items = %d, want %d", len(capped[0].Items), recommendationMaxItems)
	}
}

func TestDiscoverySearch(t *testing.T) {
	srv, client := newDiscoveryServer(t)

	tests := []struct {
		name       string
		query      string
		wantStatus int
		wantRetry  string
		check      func(t *testing.T, res apiDiscoverySearch)
	}{
		{
			name:       "fixture matches every category",
			query:      "fixture",
			wantStatus: http.StatusOK,
			check: func(t *testing.T, res apiDiscoverySearch) {
				t.Helper()
				if res.Query != "fixture" {
					t.Fatalf("query = %q, want fixture", res.Query)
				}
				if len(res.Tracks) != 3 {
					t.Fatalf("tracks = %d, want 3", len(res.Tracks))
				}
				if len(res.Artists) != 1 {
					t.Fatalf("artists = %d, want 1", len(res.Artists))
				}
				if len(res.Albums) != 2 {
					t.Fatalf("albums = %d, want 2", len(res.Albums))
				}
				if len(res.Playlists) != 2 {
					t.Fatalf("playlists = %d, want 2", len(res.Playlists))
				}
				assertNoDiscoveryImages(t, "search", res.Tracks, res.Playlists)
				for i, artist := range res.Artists {
					if artist.Image != "" {
						t.Fatalf("search artist %d image = %q, want empty", i, artist.Image)
					}
				}
				for i, album := range res.Albums {
					if album.Image != "" {
						t.Fatalf("search album %d image = %q, want empty", i, album.Image)
					}
				}
			},
		},
		{
			name:       "empty query is rejected",
			query:      "",
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "query longer than 128 runes is rejected",
			query:      strings.Repeat("a", 129),
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "rate limit is translated with retry-after",
			query:      "ratelimit",
			wantStatus: http.StatusTooManyRequests,
			wantRetry:  "2",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			target := srv.URL + "/api/search?q=" + url.QueryEscape(tc.query)
			resp := request(t, client, http.MethodGet, target, "", nil)
			if resp.StatusCode != tc.wantStatus {
				resp.Body.Close()
				t.Fatalf("GET %s = %d, want %d", target, resp.StatusCode, tc.wantStatus)
			}
			if tc.wantRetry != "" {
				if got := resp.Header.Get("Retry-After"); got != tc.wantRetry {
					resp.Body.Close()
					t.Fatalf("Retry-After = %q, want %q", got, tc.wantRetry)
				}
			}
			if tc.wantStatus != http.StatusOK {
				defer resp.Body.Close()
				if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
					t.Fatalf("Content-Type = %q, want JSON", ct)
				}
				var body map[string]any
				if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
					t.Fatalf("decode error body: %v", err)
				}
				message, _ := body["error"].(string)
				if strings.TrimSpace(message) == "" {
					t.Fatalf("error body = %v, want a non-empty error", body)
				}
				return
			}
			var res apiDiscoverySearch
			decodeDiscoveryJSON(t, resp, &res)
			tc.check(t, res)
		})
	}
}

func TestDiscoveryLibrary(t *testing.T) {
	srv, client := newDiscoveryServer(t)

	var library apiDiscoveryLibrary
	resp := getDiscoveryJSON(t, client, srv.URL+"/api/library", &library)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/library = %d, want 200", resp.StatusCode)
	}
	if !library.Available {
		t.Fatalf("library available = false, error = %q", library.Error)
	}
	if len(library.Liked) != 3 {
		t.Fatalf("liked = %d, want 3", len(library.Liked))
	}
	if len(library.Playlists) != 2 {
		t.Fatalf("playlists = %d, want 2", len(library.Playlists))
	}
	assertNoDiscoveryImages(t, "library", library.Liked, library.Playlists)
}

func TestDiscoveryPlaylistTracks(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	const playlistURIValue = "spotify:playlist:0000000000000000000301"

	t.Run("first page", func(t *testing.T) {
		var page apiDiscoveryPlaylistTracks
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/playlist?uri="+url.QueryEscape(playlistURIValue), &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/playlist = %d, want 200", resp.StatusCode)
		}
		if page.Source != "mock" || page.URI != playlistURIValue {
			t.Fatalf("page source/uri = %q/%q", page.Source, page.URI)
		}
		if page.Offset != 0 || page.Limit != 50 || page.Total != 3 || page.HasMore {
			t.Fatalf("page metadata = offset %d limit %d total %d hasMore %v", page.Offset, page.Limit, page.Total, page.HasMore)
		}
		if len(page.Items) != 3 {
			t.Fatalf("items = %d, want 3", len(page.Items))
		}
		names := discoveryTrackNames(page.Items)
		for _, name := range []string{"Discovery Track A", "Discovery Track B", "Discovery Track C"} {
			if !names[name] {
				t.Fatalf("playlist missing %q: %v", name, names)
			}
		}
		for i, item := range page.Items {
			if item.Image != "" {
				t.Fatalf("playlist item %d image = %q, want empty", i, item.Image)
			}
		}
	})

	t.Run("paginated middle page", func(t *testing.T) {
		var page apiDiscoveryPlaylistTracks
		target := srv.URL + "/api/playlist?uri=" + url.QueryEscape(playlistURIValue) + "&offset=1&limit=1"
		resp := getDiscoveryJSON(t, client, target, &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", target, resp.StatusCode)
		}
		if page.Offset != 1 || page.Limit != 1 || page.Total != 3 || !page.HasMore {
			t.Fatalf("page metadata = offset %d limit %d total %d hasMore %v", page.Offset, page.Limit, page.Total, page.HasMore)
		}
		if len(page.Items) != 1 || page.Items[0].Name != "Discovery Track B" {
			t.Fatalf("items = %+v, want Discovery Track B", page.Items)
		}
	})

	t.Run("last page", func(t *testing.T) {
		var page apiDiscoveryPlaylistTracks
		target := srv.URL + "/api/playlist?uri=" + url.QueryEscape(playlistURIValue) + "&offset=2&limit=1"
		resp := getDiscoveryJSON(t, client, target, &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", target, resp.StatusCode)
		}
		if page.Offset != 2 || page.Limit != 1 || page.Total != 3 || page.HasMore {
			t.Fatalf("page metadata = offset %d limit %d total %d hasMore %v", page.Offset, page.Limit, page.Total, page.HasMore)
		}
		if len(page.Items) != 1 || page.Items[0].Name != "Discovery Track C" {
			t.Fatalf("items = %+v, want Discovery Track C", page.Items)
		}
	})

	t.Run("limit is capped", func(t *testing.T) {
		var page apiDiscoveryPlaylistTracks
		target := srv.URL + "/api/playlist?uri=" + url.QueryEscape(playlistURIValue) + "&limit=1000"
		resp := getDiscoveryJSON(t, client, target, &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", target, resp.StatusCode)
		}
		if page.Limit != playlistPageMaxLimit {
			t.Fatalf("limit = %d, want %d", page.Limit, playlistPageMaxLimit)
		}
	})

	t.Run("offset past end is empty", func(t *testing.T) {
		var page apiDiscoveryPlaylistTracks
		target := srv.URL + "/api/playlist?uri=" + url.QueryEscape(playlistURIValue) + "&offset=99&limit=10"
		resp := getDiscoveryJSON(t, client, target, &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", target, resp.StatusCode)
		}
		if len(page.Items) != 0 || page.HasMore {
			t.Fatalf("items = %+v hasMore=%v, want empty/false", page.Items, page.HasMore)
		}
	})

	t.Run("unknown playlist conflicts", func(t *testing.T) {
		var body map[string]string
		target := srv.URL + "/api/playlist?uri=" + url.QueryEscape("spotify:playlist:0000000000000000000399")
		resp := request(t, client, http.MethodGet, target, "", nil)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("GET unknown playlist = %d, want 409", resp.StatusCode)
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("decode conflict: %v", err)
		}
		if strings.TrimSpace(body["error"]) == "" {
			t.Fatalf("conflict body = %v", body)
		}
	})
}

func TestDiscoveryPlaylistValidation(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	valid := "spotify:playlist:0000000000000000000301"

	tests := []struct {
		name       string
		target     string
		wantStatus int
	}{
		{name: "missing uri", target: "/api/playlist", wantStatus: http.StatusBadRequest},
		{name: "track uri rejected", target: "/api/playlist?uri=" + url.QueryEscape("spotify:track:0000000000000000000001"), wantStatus: http.StatusBadRequest},
		{name: "https uri rejected", target: "/api/playlist?uri=" + url.QueryEscape("https://evil.example/playlist"), wantStatus: http.StatusBadRequest},
		{name: "invalid playlist uri rejected", target: "/api/playlist?uri=" + url.QueryEscape("spotify:playlist:bad!id"), wantStatus: http.StatusBadRequest},
		{name: "oversized uri rejected", target: "/api/playlist?uri=" + url.QueryEscape("spotify:playlist:"+strings.Repeat("a", 200)), wantStatus: http.StatusBadRequest},
		{name: "negative offset rejected", target: "/api/playlist?uri=" + url.QueryEscape(valid) + "&offset=-1", wantStatus: http.StatusBadRequest},
		{name: "non-numeric offset rejected", target: "/api/playlist?uri=" + url.QueryEscape(valid) + "&offset=abc", wantStatus: http.StatusBadRequest},
		{name: "huge offset rejected", target: "/api/playlist?uri=" + url.QueryEscape(valid) + "&offset=1000001", wantStatus: http.StatusBadRequest},
		{name: "zero limit rejected", target: "/api/playlist?uri=" + url.QueryEscape(valid) + "&limit=0", wantStatus: http.StatusBadRequest},
		{name: "negative limit rejected", target: "/api/playlist?uri=" + url.QueryEscape(valid) + "&limit=-2", wantStatus: http.StatusBadRequest},
		{name: "non-numeric limit rejected", target: "/api/playlist?uri=" + url.QueryEscape(valid) + "&limit=abc", wantStatus: http.StatusBadRequest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp := request(t, client, http.MethodGet, srv.URL+tc.target, "", nil)
			defer resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("GET %s = %d, want %d", tc.target, resp.StatusCode, tc.wantStatus)
			}
			var body map[string]string
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if strings.TrimSpace(body["error"]) == "" {
				t.Fatalf("error body = %v, want non-empty error", body)
			}
		})
	}

	t.Run("requires authentication", func(t *testing.T) {
		anonymous := newClient()
		resp := request(t, anonymous, http.MethodGet, srv.URL+"/api/playlist?uri="+url.QueryEscape(valid), "", nil)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("anonymous playlist = %d, want 401", resp.StatusCode)
		}
	})
}

func TestDiscoveryPlaylistWithoutBridge(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMPRIS
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	resp := request(t, client, http.MethodGet, srv.URL+"/api/playlist?uri="+url.QueryEscape("spotify:playlist:0000000000000000000301"), "", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("playlist without bridge = %d, want 503", resp.StatusCode)
	}
}

func TestDiscoveryQueue(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	csrf := csrfFor(t, client, srv.URL)
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}
	const (
		trackA = "spotify:track:0000000000000000000001"
		trackB = "spotify:track:0000000000000000000002"
		trackC = "spotify:track:0000000000000000000003"
	)

	t.Run("initial queue", func(t *testing.T) {
		var queue apiDiscoveryQueue
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/queue", &queue)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/queue = %d, want 200", resp.StatusCode)
		}
		if queue.Current == nil || queue.Current.URI != trackA || queue.Current.Name != "Discovery Track A" {
			t.Fatalf("current = %+v, want Discovery Track A", queue.Current)
		}
		if len(queue.NextUp) != 1 || queue.NextUp[0].URI != trackB || queue.NextUp[0].Name != "Discovery Track B" {
			t.Fatalf("nextUp = %+v, want Discovery Track B", queue.NextUp)
		}
		if len(queue.Queue) != 0 {
			t.Fatalf("queue = %+v, want empty", queue.Queue)
		}
	})

	t.Run("add track", func(t *testing.T) {
		resp := request(t, client, http.MethodPost, srv.URL+"/api/queue", `{"uri":"`+trackC+`"}`, headers)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/queue = %d, want 200", resp.StatusCode)
		}
		var body struct {
			OK  bool   `json:"ok"`
			URI string `json:"uri"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("decode add response: %v", err)
		}
		if !body.OK || body.URI != trackC {
			t.Fatalf("add response = %+v", body)
		}

		var queue apiDiscoveryQueue
		getDiscoveryJSON(t, client, srv.URL+"/api/queue", &queue)
		if len(queue.Queue) != 1 || queue.Queue[0].URI != trackC || queue.Queue[0].Name != "Discovery Track C" ||
			queue.Queue[0].QueueUID != "mock-queue-1" {
			t.Fatalf("queue after add = %+v, want Discovery Track C", queue.Queue)
		}
	})

	t.Run("add duplicate track", func(t *testing.T) {
		resp := request(t, client, http.MethodPost, srv.URL+"/api/queue", `{"uri":"`+trackC+`"}`, headers)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST duplicate /api/queue = %d, want 200", resp.StatusCode)
		}
		var queue apiDiscoveryQueue
		getDiscoveryJSON(t, client, srv.URL+"/api/queue", &queue)
		if len(queue.Queue) != 2 || queue.Queue[0].QueueUID != "mock-queue-1" ||
			queue.Queue[1].QueueUID != "mock-queue-2" {
			t.Fatalf("duplicate queue = %+v, want two uniquely identified items", queue.Queue)
		}
	})

	t.Run("remove track", func(t *testing.T) {
		resp := request(
			t,
			client,
			http.MethodDelete,
			srv.URL+"/api/queue",
			`{"uri":"`+trackC+`","queueUid":"mock-queue-1"}`,
			headers,
		)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("DELETE /api/queue = %d, want 200", resp.StatusCode)
		}
		var body struct {
			OK  bool   `json:"ok"`
			URI string `json:"uri"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("decode remove response: %v", err)
		}
		if !body.OK || body.URI != trackC {
			t.Fatalf("remove response = %+v", body)
		}

		var queue apiDiscoveryQueue
		getDiscoveryJSON(t, client, srv.URL+"/api/queue", &queue)
		if len(queue.Queue) != 1 || queue.Queue[0].QueueUID != "mock-queue-2" {
			t.Fatalf("queue after removing first duplicate = %+v, want second item only", queue.Queue)
		}
	})

	t.Run("removing again conflicts", func(t *testing.T) {
		resp := request(
			t,
			client,
			http.MethodDelete,
			srv.URL+"/api/queue",
			`{"uri":"`+trackC+`","queueUid":"mock-queue-1"}`,
			headers,
		)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("repeat DELETE /api/queue = %d, want 409", resp.StatusCode)
		}
		var body map[string]string
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("decode conflict body: %v", err)
		}
		if strings.TrimSpace(body["error"]) == "" {
			t.Fatalf("conflict body = %v, want an error message", body)
		}
	})

	t.Run("remove without uid removes all matching tracks", func(t *testing.T) {
		resp := request(t, client, http.MethodDelete, srv.URL+"/api/queue", `{"uri":"`+trackC+`"}`, headers)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("DELETE /api/queue without uid = %d, want 200", resp.StatusCode)
		}
		var queue apiDiscoveryQueue
		getDiscoveryJSON(t, client, srv.URL+"/api/queue", &queue)
		if len(queue.Queue) != 0 {
			t.Fatalf("queue after uri-only remove = %+v, want empty", queue.Queue)
		}
	})
}

func TestDiscoveryQueueValidation(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	csrf := csrfFor(t, client, srv.URL)
	const trackA = "spotify:track:0000000000000000000001"

	tests := []struct {
		name       string
		body       string
		withCSRF   bool
		wantStatus int
	}{
		{
			name:       "missing csrf",
			body:       `{"uri":"` + trackA + `"}`,
			withCSRF:   false,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "user uri rejected",
			body:       `{"uri":"spotify:user:x"}`,
			withCSRF:   true,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "javascript uri rejected",
			body:       `{"uri":"javascript:alert(1)"}`,
			withCSRF:   true,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "invalid json rejected",
			body:       `{"uri":`,
			withCSRF:   true,
			wantStatus: http.StatusBadRequest,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{
				"Content-Type": "application/json",
				"Origin":       srv.URL,
			}
			if tc.withCSRF {
				headers["X-Control-CSRF"] = csrf
			}
			resp := request(t, client, http.MethodPost, srv.URL+"/api/queue", tc.body, headers)
			defer resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("POST /api/queue = %d, want %d", resp.StatusCode, tc.wantStatus)
			}
			var body map[string]string
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if strings.TrimSpace(body["error"]) == "" {
				t.Fatalf("error body = %v, want an error message", body)
			}
		})
	}
}

func TestDiscoveryQueueRemoveRejectsInvalidQueueUID(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	csrf := csrfFor(t, client, srv.URL)
	tests := []struct {
		name string
		uid  string
	}{
		{name: "overlong", uid: strings.Repeat("x", 257)},
		{name: "leading whitespace", uid: " queue-item"},
		{name: "control character", uid: "queue\nitem"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			body, err := json.Marshal(map[string]string{
				"uri":      "spotify:track:0000000000000000000001",
				"queueUid": tc.uid,
			})
			if err != nil {
				t.Fatal(err)
			}
			resp := request(t, client, http.MethodDelete, srv.URL+"/api/queue", string(body), map[string]string{
				"Content-Type":   "application/json",
				"Origin":         srv.URL,
				"X-Control-CSRF": csrf,
			})
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("DELETE /api/queue = %d, want 400", resp.StatusCode)
			}
		})
	}
}

func TestDiscoveryPlayURI(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	csrf := csrfFor(t, client, srv.URL)
	const trackB = "spotify:track:0000000000000000000002"

	t.Run("missing csrf", func(t *testing.T) {
		resp := request(t, client, http.MethodPost, srv.URL+"/api/play-uri", `{"uri":"`+trackB+`"}`, map[string]string{
			"Content-Type": "application/json",
			"Origin":       srv.URL,
		})
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("POST /api/play-uri without csrf = %d, want 403", resp.StatusCode)
		}
	})

	t.Run("play track b", func(t *testing.T) {
		resp := request(t, client, http.MethodPost, srv.URL+"/api/play-uri", `{"uri":"`+trackB+`"}`, map[string]string{
			"Content-Type":   "application/json",
			"Origin":         srv.URL,
			"X-Control-CSRF": csrf,
		})
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/play-uri = %d, want 200", resp.StatusCode)
		}
		var body struct {
			OK  bool   `json:"ok"`
			URI string `json:"uri"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("decode play response: %v", err)
		}
		if !body.OK || body.URI != trackB {
			t.Fatalf("play response = %+v", body)
		}
	})

	t.Run("player reports track b as current", func(t *testing.T) {
		var state apiState
		getDiscoveryJSON(t, client, srv.URL+"/api/state", &state)
		if state.Track.TrackID != trackB {
			t.Fatalf("player track = %q, want %q", state.Track.TrackID, trackB)
		}
	})

	t.Run("queue reports track b as current", func(t *testing.T) {
		var queue apiDiscoveryQueue
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/queue", &queue)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/queue = %d, want 200", resp.StatusCode)
		}
		if queue.Current == nil || queue.Current.URI != trackB || queue.Current.Name != "Discovery Track B" {
			t.Fatalf("current = %+v, want Discovery Track B", queue.Current)
		}
	})
}

// When no bridge is available, playback still uses MPRIS. Mutations must degrade to 503
// instead of calling through a nil interface (which would panic).
func TestDiscoveryWithoutBridge(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMPRIS
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}
	const track = "spotify:track:0000000000000000000001"

	tests := []struct {
		name   string
		method string
		path   string
	}{
		{name: "queue add", method: http.MethodPost, path: "/api/queue"},
		{name: "queue remove", method: http.MethodDelete, path: "/api/queue"},
		{name: "play uri", method: http.MethodPost, path: "/api/play-uri"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp := request(t, client, tc.method, srv.URL+tc.path, `{"uri":"`+track+`"}`, headers)
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("%s %s = %d, want 503", tc.method, tc.path, resp.StatusCode)
			}
		})
	}
}

func TestCleanDiscoveryDropsInvalidURIs(t *testing.T) {
	tracks := cleanTracks([]discoveryTrack{
		{URI: "javascript:alert(1)", Name: "bad"},
		{URI: "spotify:track:not valid", Name: "also bad"},
		{URI: "spotify:track:0000000000000000000001", Name: "ok", QueueUID: "queue-item-1"},
		{URI: "spotify:track:0000000000000000000002", Name: "bad queue id", QueueUID: "bad\nuid"},
	}, 10)
	if len(tracks) != 2 || tracks[0].Name != "ok" || tracks[0].QueueUID != "queue-item-1" ||
		tracks[1].QueueUID != "" {
		t.Fatalf("tracks = %+v, want cleaned queue item ids", tracks)
	}
	artists := cleanArtists([]discoveryArtist{{URI: "https://evil.example", Name: "bad"}}, 10)
	albums := cleanAlbums([]discoveryAlbum{{URI: "spotify:album:bad!id", Name: "bad"}}, 10)
	playlists := cleanPlaylists([]discoveryPlaylist{{URI: "spotify:playlist:0000000000000000000301", Name: "ok"}}, 10)
	if len(artists) != 0 || len(albums) != 0 || len(playlists) != 1 {
		t.Fatalf("artists=%d albums=%d playlists=%d", len(artists), len(albums), len(playlists))
	}
}

func TestDiscoveryRateLimit(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMock
		cfg.DiscoveryLimit = 1
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	var home apiDiscoveryHome
	resp := getDiscoveryJSON(t, client, srv.URL+"/api/home", &home)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first home = %d, want 200", resp.StatusCode)
	}
	resp = getDiscoveryJSON(t, client, srv.URL+"/api/home", &home)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second home = %d, want 429", resp.StatusCode)
	}
	if got := resp.Header.Get("Retry-After"); got != "2" {
		t.Fatalf("Retry-After = %q, want 2", got)
	}
}

func TestDiscoveryWithoutBridgeIsAvailableFalse(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMPRIS
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	var home apiDiscoveryHome
	resp := getDiscoveryJSON(t, client, srv.URL+"/api/home", &home)
	if resp.StatusCode != http.StatusOK || home.Available {
		t.Fatalf("home = %d available=%v, want 200/false", resp.StatusCode, home.Available)
	}
	var library apiDiscoveryLibrary
	resp = getDiscoveryJSON(t, client, srv.URL+"/api/library", &library)
	if resp.StatusCode != http.StatusOK || library.Available {
		t.Fatalf("library = %d available=%v, want 200/false", resp.StatusCode, library.Available)
	}
	var recs apiRecommendations
	resp = getDiscoveryJSON(t, client, srv.URL+"/api/recommendations", &recs)
	if resp.StatusCode != http.StatusOK || recs.Available {
		t.Fatalf("recommendations = %d available=%v, want 200/false", resp.StatusCode, recs.Available)
	}
	resp = getDiscoveryJSON(t, client, srv.URL+"/api/queue", &apiDiscoveryQueue{})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("queue = %d, want 503", resp.StatusCode)
	}
}

func TestWriteBridgeErrorMapping(t *testing.T) {
	s := &Server{log: slog.Default()}
	tests := []struct {
		name       string
		err        error
		wantStatus int
		wantRetry  string
	}{
		{name: "unavailable", err: errBridgeUnavailable, wantStatus: http.StatusServiceUnavailable},
		{name: "deadline", err: context.DeadlineExceeded, wantStatus: http.StatusGatewayTimeout},
		{name: "canceled", err: context.Canceled, wantStatus: http.StatusOK},
		{name: "rate limited default retry", err: &bridgeHTTPError{Status: http.StatusTooManyRequests}, wantStatus: http.StatusTooManyRequests, wantRetry: "1"},
		{name: "rate limited retry header", err: &bridgeHTTPError{Status: http.StatusTooManyRequests, RetryAfter: "7"}, wantStatus: http.StatusTooManyRequests, wantRetry: "7"},
		{name: "stale token", err: &bridgeHTTPError{Status: http.StatusUnauthorized}, wantStatus: http.StatusServiceUnavailable},
		{name: "conflict", err: &bridgeHTTPError{Status: http.StatusConflict}, wantStatus: http.StatusConflict},
		{name: "gateway timeout", err: &bridgeHTTPError{Status: http.StatusGatewayTimeout}, wantStatus: http.StatusGatewayTimeout},
		{name: "generic", err: errors.New("boom"), wantStatus: http.StatusBadGateway},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			s.writeBridgeError(rec, tc.err)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
			if tc.wantRetry != "" && rec.Header().Get("Retry-After") != tc.wantRetry {
				t.Fatalf("Retry-After = %q, want %q", rec.Header().Get("Retry-After"), tc.wantRetry)
			}
		})
	}
}
