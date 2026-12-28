package control

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"audiostream/internal/provider"
)

type sessionBridgeFixture struct {
	mu            sync.Mutex
	known         bool
	authenticated bool
	httpStatus    int
	sessionCalls  int
	delay         time.Duration
}

func (f *sessionBridgeFixture) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Op string `json:"op"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		if req.Op != "session" {
			http.Error(w, "unexpected operation", http.StatusBadRequest)
			return
		}

		f.mu.Lock()
		f.sessionCalls++
		status, known, authenticated := f.httpStatus, f.known, f.authenticated
		f.mu.Unlock()

		if f.delay > 0 {
			time.Sleep(f.delay)
		}
		if status != 0 {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"ok":false,"error":"session probe unavailable"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true,
			"data": map[string]bool{
				"known":         known,
				"authenticated": authenticated,
			},
		})
	})
}

func (f *sessionBridgeFixture) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sessionCalls
}

func (f *sessionBridgeFixture) setStatus(status int, known, authenticated bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.httpStatus = status
	f.known = known
	f.authenticated = authenticated
}

// newSessionTestServer wires a real control server to a fake bridge socket and
// a ready lifecycle agent, with MPRIS in the ambiguous stopped/no-capabilities
// shape. This exercises the bridge client and session resolver together.
func newSessionTestServer(t *testing.T, fixture *sessionBridgeFixture) (*httptest.Server, *provider.Mock, *fakeAgent) {
	t.Helper()
	dir := t.TempDir()
	socket := filepath.Join(dir, "bridge.sock")
	tokenFile := filepath.Join(dir, "bridge-token")
	writeBridgeToken(t, tokenFile, "bridge-token-999999999999")
	startBridgeServer(t, socket, fixture.handler())

	lifecyclePath, agent := startFakeAgent(t, "lifecycle-token-123456")
	agent.mu.Lock()
	agent.state = LifecycleReady
	agent.mu.Unlock()

	srv, mock, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.LifecycleSocket = lifecyclePath
		cfg.LifecycleToken = "lifecycle-token-123456"
		cfg.BridgeSocket = socket
		cfg.BridgeTokenFile = tokenFile
		cfg.BridgeTimeout = 2 * time.Second
	})
	mock.SetPlaying(false)
	mock.SetCapabilities(provider.Capabilities{})
	mock.SetTrack(0, provider.Track{})
	return srv, mock, agent
}

func TestControlAuthenticatedSessionWithoutTrackClearsLogin(t *testing.T) {
	fixture := &sessionBridgeFixture{known: true, authenticated: true}
	srv, _, agent := newSessionTestServer(t, fixture)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/state = %d", resp.StatusCode)
	}
	if state.Playback != PlaybackReady {
		t.Fatalf("playback = %q, want %q", state.Playback, PlaybackReady)
	}
	if !state.SessionAuthenticated {
		t.Fatal("sessionAuthenticated = false, want true")
	}
	if state.Capabilities.Play || state.Capabilities.Pause {
		t.Fatalf("test fixture unexpectedly advertised transport: %+v", state.Capabilities)
	}
	if state.Track.TrackID != "" || state.Track.Title != "" {
		t.Fatalf("track = %+v, want no current item", state.Track)
	}

	// Repeated polling must use the cached positive signal, not probe the
	// bridge or the screen on every request.
	for i := 0; i < 3; i++ {
		resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
		state = decodeState(t, resp)
		if state.Playback != PlaybackReady {
			t.Fatalf("poll %d playback = %q, want %q", i, state.Playback, PlaybackReady)
		}
	}
	if got := fixture.callCount(); got != 1 {
		t.Fatalf("session probes = %d, want 1 after 4 state polls", got)
	}

	// An authenticated session is not showing the login screen, so the QR
	// endpoint must not capture or return a pairing code.
	resp = request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("/api/login/qr = %d, want 409", resp.StatusCode)
	}
	agent.mu.Lock()
	qrCalls := agent.qrCalls
	agent.mu.Unlock()
	if qrCalls != 0 {
		t.Fatalf("agent QR captures = %d, want 0", qrCalls)
	}
}

func TestProfileStartupKeepsCheckingForConfirmation(t *testing.T) {
	fixture := &sessionBridgeFixture{httpStatus: http.StatusServiceUnavailable}
	srv, _, agent := newSessionTestServer(t, fixture)
	agent.mu.Lock()
	agent.profileStarting = true
	agent.mu.Unlock()
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	state := decodeState(t, request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil))
	if state.Playback != PlaybackStarting || state.SessionAuthenticated {
		t.Fatal("expected pending startup without claiming authentication")
	}
	fixture.setStatus(0, true, true)
	time.Sleep(sessionUnknownTTL + 50*time.Millisecond)
	state = decodeState(t, request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil))
	if state.Playback != PlaybackReady || !state.SessionAuthenticated {
		t.Fatal("expected automatic transition to ready once the bridge confirms sign-in")
	}
}

func TestControlSlowApprovedSessionLeavesQR(t *testing.T) {
	// A cold extension may need several poll intervals to answer after approval.
	fixture := &sessionBridgeFixture{known: true, authenticated: true, delay: 1200 * time.Millisecond}
	srv, _, agent := newSessionTestServer(t, fixture)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	resp := request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("approved session still served QR: HTTP %d", resp.StatusCode)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.qrCalls != 0 {
		t.Fatalf("captured QR %d times after approval", agent.qrCalls)
	}
}

func TestControlSignedOutSessionKeepsLoginQR(t *testing.T) {
	fixture := &sessionBridgeFixture{known: true, authenticated: false}
	srv, _, agent := newSessionTestServer(t, fixture)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if state.Playback != PlaybackLoginRequired {
		t.Fatalf("playback = %q, want %q", state.Playback, PlaybackLoginRequired)
	}
	if state.SessionAuthenticated {
		t.Fatal("sessionAuthenticated = true for a signed-out session")
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/login/qr = %d, want 200", resp.StatusCode)
	}
	var payload struct {
		Image    string `json:"image"`
		LoginURL string `json:"loginUrl"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if payload.Image == "" || payload.LoginURL == "" {
		t.Fatalf("QR payload = %+v", payload)
	}
	agent.mu.Lock()
	qrCalls := agent.qrCalls
	agent.mu.Unlock()
	if qrCalls != 1 {
		t.Fatalf("agent QR captures = %d, want 1", qrCalls)
	}
}

func TestControlUnknownSessionDoesNotClearLogin(t *testing.T) {
	fixture := &sessionBridgeFixture{httpStatus: http.StatusServiceUnavailable}
	srv, _, _ := newSessionTestServer(t, fixture)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if state.Playback != PlaybackLoginRequired {
		t.Fatalf("playback = %q, want %q for an unknown session", state.Playback, PlaybackLoginRequired)
	}
	if state.SessionAuthenticated {
		t.Fatal("sessionAuthenticated = true for an unknown session")
	}
}

func TestControlWithoutBridgeKeepsLogin(t *testing.T) {
	srv, mock, _ := newTestServerWith(t, func(cfg *Config) {
		// newTestServerWith injects the mock provider directly; asking New not
		// to build the mock bridge leaves the bridge disabled.
		cfg.Provider = ProviderMPRIS
	})
	mock.SetPlaying(false)
	mock.SetCapabilities(provider.Capabilities{})
	mock.SetTrack(0, provider.Track{})

	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if state.Playback != PlaybackLoginRequired {
		t.Fatalf("playback = %q, want %q without a bridge", state.Playback, PlaybackLoginRequired)
	}
	if state.SessionAuthenticated {
		t.Fatal("sessionAuthenticated = true without a bridge")
	}
}
