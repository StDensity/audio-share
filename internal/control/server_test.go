package control

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"audiostream/internal/config"
	"audiostream/internal/provider"
)

type apiTrack struct {
	Title      string `json:"title"`
	Artist     string `json:"artist"`
	Album      string `json:"album"`
	ArtworkURL string `json:"artworkUrl"`
	DurationMs int64  `json:"durationMs"`
	TrackID    string `json:"trackId"`
}

type apiCaps struct {
	Play     bool `json:"play"`
	Pause    bool `json:"pause"`
	Next     bool `json:"next"`
	Previous bool `json:"previous"`
	Seek     bool `json:"seek"`
	Volume   bool `json:"volume"`
	Repeat   bool `json:"repeat"`
}

type apiState struct {
	Available            bool     `json:"available"`
	Connection           string   `json:"connection"`
	Playing              bool     `json:"playing"`
	Playback             string   `json:"playback"`
	SessionAuthenticated bool     `json:"sessionAuthenticated"`
	Track                apiTrack `json:"track"`
	PositionMs           int64    `json:"positionMs"`
	Volume               float64  `json:"volume"`
	Repeat               string   `json:"repeat"`
	Capabilities         apiCaps  `json:"capabilities"`
	Reconciled           bool     `json:"reconciled"`
	Warning              string   `json:"warning"`
	Stream               struct {
		Codec       string `json:"codec"`
		BitrateKbps int    `json:"bitrateKbps"`
	} `json:"stream"`
	Lifecycle LifecycleStatus `json:"lifecycle"`
	Intent    struct {
		Kind    string `json:"kind"`
		Version uint64 `json:"version"`
	} `json:"intent"`
	Listener struct {
		State            string `json:"state"`
		ListenerID       string `json:"listenerId"`
		Generation       uint64 `json:"generation"`
		Held             bool   `json:"held"`
		PausedByRecovery bool   `json:"pausedByRecovery"`
	} `json:"listener"`
	Audio struct {
		LeaseID       string `json:"leaseId"`
		Generation    uint64 `json:"generation"`
		StreamPath    string `json:"streamPath"`
		LatencyHintMs int    `json:"latencyHintMs"`
	} `json:"audio"`
}

type apiError struct {
	Error string   `json:"error"`
	State apiState `json:"state"`
}

func testConfig() *Config {
	return &Config{
		Token:          "test-control-token-123456",
		SessionTTL:     time.Hour,
		SecureCookies:  false,
		MutationLimit:  1000,
		LoginLimit:     5,
		DiscoveryLimit: 1000,
		StaleAfter:     50 * time.Millisecond,
		Audio: config.Audio{
			Source:      config.SourceSynthetic,
			BitrateKbps: 128,
			SampleRate:  48000,
			Channels:    2,
		},
		FFmpegPath: "ffmpeg",
	}
}

func newTestServer(t *testing.T) (*httptest.Server, *provider.Mock, *Config) {
	return newTestServerWith(t, nil)
}

func newTestServerWith(t *testing.T, mutate func(*Config)) (*httptest.Server, *provider.Mock, *Config) {
	t.Helper()
	cfg := testConfig()
	if mutate != nil {
		mutate(cfg)
	}
	mock := provider.NewMock()
	streams := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/ogg; codecs=opus")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OggS"))
	})
	api, err := New(Deps{
		Config:   cfg,
		Provider: mock,
		Streams:  streams,
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Version:  "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)
	t.Cleanup(api.Close)
	return srv, mock, cfg
}

func newClient() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{
		Jar: jar,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func request(t *testing.T, client *http.Client, method, target, body string, headers map[string]string) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, target, reader)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		if strings.EqualFold(k, "Host") {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func login(t *testing.T, client *http.Client, baseURL, token string) {
	t.Helper()
	form := url.Values{"token": {token}}
	resp := request(t, client, http.MethodPost, baseURL+"/api/session", form.Encode(), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
		"Origin":       baseURL,
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("login status = %d, want 303", resp.StatusCode)
	}
}

func csrfFor(t *testing.T, client *http.Client, baseURL string) string {
	t.Helper()
	u, err := url.Parse(baseURL)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range client.Jar.Cookies(u) {
		if c.Name == csrfCookieName {
			return c.Value
		}
	}
	t.Fatal("csrf cookie missing")
	return ""
}

func hasSessionCookie(client *http.Client, baseURL string) bool {
	u, _ := url.Parse(baseURL)
	for _, c := range client.Jar.Cookies(u) {
		if c.Name == sessionCookieName && c.Value != "" {
			return true
		}
	}
	return false
}

func decodeState(t *testing.T, resp *http.Response) apiState {
	t.Helper()
	defer resp.Body.Close()
	var state apiState
	if err := json.NewDecoder(resp.Body).Decode(&state); err != nil {
		t.Fatal(err)
	}
	return state
}

func TestControlLoginRequired(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()

	resp := request(t, client, http.MethodGet, srv.URL+"/", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/login" {
		t.Fatalf("GET / = %d %q", resp.StatusCode, resp.Header.Get("Location"))
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/state = %d, want 401", resp.StatusCode)
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/stream", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /stream = %d, want 401", resp.StatusCode)
	}
}

func TestControlLoginWrongAndRight(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()

	resp := request(t, client, http.MethodPost, srv.URL+"/api/session", "token=wrong", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
		"Origin":       srv.URL,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/login?error=token" {
		t.Fatalf("wrong login = %d %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	if hasSessionCookie(client, srv.URL) {
		t.Fatal("wrong login set a session cookie")
	}

	login(t, client, srv.URL, "test-control-token-123456")
	if !hasSessionCookie(client, srv.URL) {
		t.Fatal("login did not set a session cookie")
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/", "", nil)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "Remote Audio") {
		t.Fatalf("GET / = %d", resp.StatusCode)
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/state = %d", resp.StatusCode)
	}
	if !state.Available || state.Connection != provider.ConnectionConnected {
		t.Fatalf("state = %+v", state)
	}
	if state.Track.Title != "Mock Track One" || state.Track.Artist != "Mock Artist" {
		t.Fatalf("track = %+v", state.Track)
	}
	if state.Stream.Codec != "opus" || state.Stream.BitrateKbps != 128 {
		t.Fatalf("stream = %+v", state.Stream)
	}
}

func TestControlCSRFAndOrigin(t *testing.T) {
	srv, mock, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	resp := request(t, client, http.MethodPost, srv.URL+"/api/play", "", map[string]string{
		"Origin": srv.URL,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing csrf = %d, want 403", resp.StatusCode)
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/play", "", map[string]string{
		"Origin":         "http://evil.example",
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin = %d, want 403", resp.StatusCode)
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/play", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	state := decodeState(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("play = %d", resp.StatusCode)
	}
	if !state.Playing || !state.Reconciled {
		t.Fatalf("play state = %+v", state)
	}
	snap, _ := mock.Snapshot(t.Context())
	if !snap.Playing {
		t.Fatal("mock did not start playing")
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/pause", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	state = decodeState(t, resp)
	if resp.StatusCode != http.StatusOK || state.Playing {
		t.Fatalf("pause = %d playing=%v", resp.StatusCode, state.Playing)
	}
}

// TestControlSameOriginMatrix covers the production Host/Origin policy for the
// session endpoint (sameOrigin also guards logout and mutations). The expected
// results follow the runbook matrix: the Host must match CONTROL_ALLOWED_HOSTS
// exactly (including a non-default port); when CONTROL_ORIGIN is configured it
// is authoritative for both scheme and host; without an Origin header only a
// same-origin or none Sec-Fetch-Site value is accepted.
func TestControlSameOriginMatrix(t *testing.T) {
	const (
		host       = "audio.example.ts.net:8444"
		hostNoPort = "audio.example.ts.net"
		origin     = "https://audio.example.ts.net:8444"
	)

	cases := []struct {
		name          string
		allowedOrigin string
		allowedHosts  []string
		host          string
		origin        string
		site          string
		want          int
	}{
		{
			name:         "correct host and same-origin origin",
			allowedHosts: []string{host},
			host:         host,
			origin:       origin,
			want:         http.StatusSeeOther,
		},
		{
			name:          "correct host and allowed control origin",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			origin:        origin,
			want:          http.StatusSeeOther,
		},
		{
			name:          "wrong host",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          "evil.example",
			origin:        origin,
			want:          http.StatusForbidden,
		},
		{
			name:          "wrong origin",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			origin:        "https://evil.example",
			want:          http.StatusForbidden,
		},
		{
			name:          "origin null",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			origin:        "null",
			want:          http.StatusForbidden,
		},
		{
			name:          "origin null with same-origin fetch site",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			origin:        "null",
			site:          "same-origin",
			want:          http.StatusSeeOther,
		},
		{
			name:          "missing origin same-origin",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			site:          "same-origin",
			want:          http.StatusSeeOther,
		},
		{
			name:          "missing origin none",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			site:          "none",
			want:          http.StatusSeeOther,
		},
		{
			name:          "missing origin cross-site",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			site:          "cross-site",
			want:          http.StatusForbidden,
		},
		{
			name:          "missing origin without fetch metadata",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			want:          http.StatusForbidden,
		},
		{
			name:          "host without non-default port",
			allowedOrigin: "https://" + hostNoPort,
			allowedHosts:  []string{hostNoPort},
			host:          hostNoPort,
			origin:        "https://" + hostNoPort,
			want:          http.StatusSeeOther,
		},
		{
			name:          "wrong port",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          "audio.example.ts.net:9999",
			origin:        origin,
			want:          http.StatusForbidden,
		},
		{
			name:          "allowed host without port but request has port",
			allowedOrigin: origin,
			allowedHosts:  []string{hostNoPort},
			host:          host,
			origin:        origin,
			want:          http.StatusForbidden,
		},
		{
			name:          "scheme mismatch against control origin",
			allowedOrigin: origin,
			allowedHosts:  []string{host},
			host:          host,
			origin:        "http://" + host,
			want:          http.StatusForbidden,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _, _ := newTestServerWith(t, func(cfg *Config) {
				cfg.AllowedOrigin = tc.allowedOrigin
				cfg.AllowedHosts = tc.allowedHosts
			})
			client := newClient()
			headers := map[string]string{
				"Content-Type": "application/x-www-form-urlencoded",
				"Host":         tc.host,
			}
			if tc.origin != "" {
				headers["Origin"] = tc.origin
			}
			if tc.site != "" {
				headers["Sec-Fetch-Site"] = tc.site
			}
			form := url.Values{"token": {"test-control-token-123456"}}.Encode()
			resp := request(t, client, http.MethodPost, srv.URL+"/api/session", form, headers)
			resp.Body.Close()
			if resp.StatusCode != tc.want {
				t.Fatalf("POST /api/session host=%q origin=%q site=%q = %d, want %d",
					tc.host, tc.origin, tc.site, resp.StatusCode, tc.want)
			}
		})
	}
}

func TestControlUnsupportedControl(t *testing.T) {
	srv, mock, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	mock.SetCapabilities(provider.Capabilities{})
	resp := request(t, client, http.MethodPost, srv.URL+"/api/play", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("unsupported play = %d, want 409", resp.StatusCode)
	}
	var e apiError
	if err := json.NewDecoder(resp.Body).Decode(&e); err != nil {
		t.Fatal(err)
	}
	if e.Error == "" {
		t.Fatal("missing error message")
	}
}

func TestControlUnavailableAndStale(t *testing.T) {
	srv, mock, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	mock.SetAvailable(false)
	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if state.Available || state.Connection != provider.ConnectionDisconnected {
		t.Fatalf("unavailable state = %+v", state)
	}
	resp = request(t, client, http.MethodPost, srv.URL+"/api/play", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unavailable play = %d, want 503", resp.StatusCode)
	}

	mock.SetAvailable(true)
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state = decodeState(t, resp)
	if !state.Available || state.Connection != provider.ConnectionConnected {
		t.Fatalf("recovered state = %+v", state)
	}

	mock.SetSnapshotError(errors.New("dbus read failed"))
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state = decodeState(t, resp)
	if !state.Available || state.Connection != provider.ConnectionStale || state.Warning == "" {
		t.Fatalf("stale state = %+v", state)
	}

	time.Sleep(80 * time.Millisecond)
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state = decodeState(t, resp)
	if state.Available || state.Connection != provider.ConnectionDisconnected {
		t.Fatalf("expired stale state = %+v", state)
	}
}

func TestControlSeekVolumeRepeat(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}

	resp := request(t, client, http.MethodPost, srv.URL+"/api/seek", `{"positionMs":60000}`, headers)
	state := decodeState(t, resp)
	if resp.StatusCode != http.StatusOK || !state.Reconciled {
		t.Fatalf("seek = %d reconciled=%v", resp.StatusCode, state.Reconciled)
	}
	if state.PositionMs < 59000 || state.PositionMs > 61000 {
		t.Fatalf("position = %d", state.PositionMs)
	}

	resp = request(t, client, http.MethodPut, srv.URL+"/api/volume", `{"volume":0.25}`, headers)
	state = decodeState(t, resp)
	if resp.StatusCode != http.StatusOK || state.Volume < 0.24 || state.Volume > 0.26 {
		t.Fatalf("volume = %d %v", resp.StatusCode, state.Volume)
	}

	resp = request(t, client, http.MethodPut, srv.URL+"/api/repeat", `{"mode":"track"}`, headers)
	state = decodeState(t, resp)
	if resp.StatusCode != http.StatusOK || state.Repeat != provider.RepeatTrack {
		t.Fatalf("repeat = %d %q", resp.StatusCode, state.Repeat)
	}

	resp = request(t, client, http.MethodPut, srv.URL+"/api/repeat", `{"mode":"bogus"}`, headers)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid repeat = %d, want 400", resp.StatusCode)
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/seek", `{"positionMs":-1}`, headers)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("negative seek = %d, want 400", resp.StatusCode)
	}

	resp = request(t, client, http.MethodPut, srv.URL+"/api/volume", `{"volume":"loud"}`, headers)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad volume = %d, want 400", resp.StatusCode)
	}
}

func TestControlLogout(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	resp := request(t, client, http.MethodDelete, srv.URL+"/api/session", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d, want 204", resp.StatusCode)
	}
	if hasSessionCookie(client, srv.URL) {
		t.Fatal("logout left a session cookie")
	}
	resp = request(t, client, http.MethodGet, srv.URL+"/", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("GET / after logout = %d", resp.StatusCode)
	}
}

func TestControlMetadataSanitized(t *testing.T) {
	srv, mock, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	mock.SetTrack(0, provider.Track{
		Title:      strings.Repeat("a", 1000),
		Artist:     "Artist",
		Album:      "Album",
		ArtworkURL: "file:///etc/passwd",
		DurationMs: 1000,
		TrackID:    "/track/1",
	})
	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if len([]rune(state.Track.Title)) != 512 {
		t.Fatalf("title length = %d", len([]rune(state.Track.Title)))
	}
	if state.Track.ArtworkURL != "" {
		t.Fatalf("unsafe artwork survived: %q", state.Track.ArtworkURL)
	}
}

func TestControlStreamAuth(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	// The control server always requires a lease; an unleased stream is rejected so a
	// legacy tool cannot coexist with the single active listener.
	resp := request(t, client, http.MethodGet, srv.URL+"/stream", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("unleased stream = %d, want 409", resp.StatusCode)
	}

	claim := request(t, client, http.MethodPost, srv.URL+"/api/listener/claim",
		`{"listenerId":"test-listener-0001","takeover":true}`,
		map[string]string{"Content-Type": "application/json", "Origin": srv.URL, "X-Control-CSRF": csrf})
	if claim.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(claim.Body)
		claim.Body.Close()
		t.Fatalf("claim = %d %s", claim.StatusCode, body)
	}
	var lease struct {
		LeaseID    string `json:"leaseId"`
		Generation uint64 `json:"generation"`
		StreamPath string `json:"streamPath"`
	}
	if err := json.NewDecoder(claim.Body).Decode(&lease); err != nil {
		claim.Body.Close()
		t.Fatal(err)
	}
	claim.Body.Close()

	resp = request(t, client, http.MethodGet, srv.URL+lease.StreamPath, "", nil)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "OggS" {
		t.Fatalf("stream = %d %q", resp.StatusCode, string(body))
	}
}

func TestControlSecurityHeaders(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	resp := request(t, client, http.MethodGet, srv.URL+"/login", "", nil)
	resp.Body.Close()
	csp := resp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "img-src 'self' data: https://i.scdn.co") {
		t.Fatalf("CSP = %q", csp)
	}
	if resp.Header.Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("referrer = %q", resp.Header.Get("Referrer-Policy"))
	}
	if resp.Header.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("x-frame-options = %q", resp.Header.Get("X-Frame-Options"))
	}
}

func TestControlLoginRateLimit(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	for i := 0; i < 5; i++ {
		resp := request(t, client, http.MethodPost, srv.URL+"/api/session", "token=wrong", map[string]string{
			"Content-Type": "application/x-www-form-urlencoded",
			"Origin":       srv.URL,
		})
		resp.Body.Close()
	}
	resp := request(t, client, http.MethodPost, srv.URL+"/api/session", "token=wrong", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
		"Origin":       srv.URL,
	})
	resp.Body.Close()
	loc, err := resp.Location()
	if err != nil || !strings.Contains(loc.String(), "error=rate") {
		t.Fatalf("rate limit redirect = %q err=%v", resp.Header.Get("Location"), err)
	}
}
