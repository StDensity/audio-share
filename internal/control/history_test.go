package control

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

type apiHistory struct {
	Source    string              `json:"source"`
	Available bool                `json:"available"`
	Items     []apiDiscoveryTrack `json:"items"`
	Offset    int                 `json:"offset"`
	Limit     int                 `json:"limit"`
	Total     int                 `json:"total"`
	HasMore   bool                `json:"hasMore"`
}

type historyStubBridge struct {
	recent []discoveryTrack
	liked  []discoveryTrack
}

func (b *historyStubBridge) call(_ context.Context, op string, _ any, out any) error {
	switch op {
	case "recent":
		return assign(out, bridgeLibrary{Source: "stub", Items: b.recent})
	case "liked":
		return assign(out, bridgeLibrary{Source: "stub", Items: b.liked})
	case "playlists":
		return assign(out, bridgePlaylists{Source: "stub"})
	}
	return nil
}

func (b *historyStubBridge) status(context.Context) (bridgeStatus, error) {
	return bridgeStatus{ExtensionConnected: true}, nil
}

func TestDiscoveryHomeRecentStaysCappedAtTen(t *testing.T) {
	items := make([]discoveryTrack, 0, 15)
	for i := 0; i < 15; i++ {
		items = append(items, discoveryTrack{
			URI:  "spotify:track:0000000000000000000001",
			Name: "Repeated Track",
		})
	}
	s := &Server{
		log:    slog.Default(),
		bridge: &historyStubBridge{recent: items, liked: items},
	}
	home := s.fetchHome(context.Background())
	if !home.Available {
		t.Fatalf("home unavailable: %q", home.Error)
	}
	if len(home.Recent) != 10 || len(home.Liked) != 10 {
		t.Fatalf("home recent=%d liked=%d, want 10 each", len(home.Recent), len(home.Liked))
	}
}

func TestDiscoveryHistory(t *testing.T) {
	srv, client := newDiscoveryServer(t)

	t.Run("first page preserves repeats and reports actual total", func(t *testing.T) {
		var page apiHistory
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/history", &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/history = %d, want 200", resp.StatusCode)
		}
		if !page.Available || page.Source != "mock" {
			t.Fatalf("history available=%v source=%q", page.Available, page.Source)
		}
		if page.Offset != 0 || page.Limit != historyPageDefaultLimit || page.Total != 25 || !page.HasMore {
			t.Fatalf("history metadata = offset %d limit %d total %d hasMore %v", page.Offset, page.Limit, page.Total, page.HasMore)
		}
		if len(page.Items) != historyPageDefaultLimit {
			t.Fatalf("items = %d, want %d", len(page.Items), historyPageDefaultLimit)
		}
		if page.Items[0].Name != "Discovery Track A" ||
			page.Items[1].Name != "Discovery Track B" ||
			page.Items[2].Name != "Discovery Track C" ||
			page.Items[3].Name != "Discovery Track A" {
			t.Fatalf("repeat ordering changed: %q %q %q %q",
				page.Items[0].Name, page.Items[1].Name, page.Items[2].Name, page.Items[3].Name)
		}
	})

	t.Run("second page stops at actual end", func(t *testing.T) {
		var page apiHistory
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/history?offset=20&limit=20", &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET history page 2 = %d, want 200", resp.StatusCode)
		}
		if page.Offset != 20 || page.Limit != 20 || page.Total != 25 || page.HasMore {
			t.Fatalf("history page 2 metadata = offset %d limit %d total %d hasMore %v", page.Offset, page.Limit, page.Total, page.HasMore)
		}
		if len(page.Items) != 5 {
			t.Fatalf("page 2 items = %d, want 5", len(page.Items))
		}
		if page.Items[0].Name != "Discovery Track C" || page.Items[4].Name != "Discovery Track A" {
			t.Fatalf("page 2 boundaries = %q .. %q", page.Items[0].Name, page.Items[4].Name)
		}
	})

	t.Run("limit is capped", func(t *testing.T) {
		var page apiHistory
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/history?offset=1&limit=1000", &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET capped history = %d, want 200", resp.StatusCode)
		}
		if page.Limit != historyPageMaxLimit {
			t.Fatalf("limit = %d, want %d", page.Limit, historyPageMaxLimit)
		}
		if len(page.Items) != 24 || page.HasMore {
			t.Fatalf("capped items = %d hasMore=%v, want 24/false", len(page.Items), page.HasMore)
		}
	})

	t.Run("offset past end is empty", func(t *testing.T) {
		var page apiHistory
		resp := getDiscoveryJSON(t, client, srv.URL+"/api/history?offset=99&limit=5", &page)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET past-end history = %d, want 200", resp.StatusCode)
		}
		if len(page.Items) != 0 || page.Total != 25 || page.HasMore {
			t.Fatalf("past-end page = items %d total %d hasMore %v", len(page.Items), page.Total, page.HasMore)
		}
	})

	t.Run("query validation", func(t *testing.T) {
		tests := []struct {
			name   string
			target string
		}{
			{name: "negative offset", target: "/api/history?offset=-1"},
			{name: "non-numeric offset", target: "/api/history?offset=abc"},
			{name: "huge offset", target: "/api/history?offset=1000001"},
			{name: "zero limit", target: "/api/history?limit=0"},
			{name: "negative limit", target: "/api/history?limit=-2"},
			{name: "non-numeric limit", target: "/api/history?limit=abc"},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				resp := request(t, client, http.MethodGet, srv.URL+tc.target, "", nil)
				defer resp.Body.Close()
				if resp.StatusCode != http.StatusBadRequest {
					t.Fatalf("GET %s = %d, want 400", tc.target, resp.StatusCode)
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
	})

	t.Run("requires authentication", func(t *testing.T) {
		anonymous := newClient()
		resp := request(t, anonymous, http.MethodGet, srv.URL+"/api/history", "", nil)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("anonymous history = %d, want 401", resp.StatusCode)
		}
	})
}

func TestDiscoveryHistoryWithoutBridge(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMPRIS
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/api/history", "", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("history without bridge = %d, want 503", resp.StatusCode)
	}
	var body map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode error body: %v", err)
	}
	if strings.TrimSpace(body["error"]) == "" {
		t.Fatalf("error body = %v, want an error message", body)
	}
}

func TestDiscoveryHistoryEncodedQueryStillValidates(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	resp := request(t, client, http.MethodGet, srv.URL+"/api/history?offset="+url.QueryEscape(" 0 "), "", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("spaced offset = %d, want 200", resp.StatusCode)
	}
}
