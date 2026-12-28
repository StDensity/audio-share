package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"audiostream/internal/provider"
)

type fakeAgent struct {
	mu              sync.Mutex
	token           string
	state           string
	starts          int
	stops           int
	touches         int
	activity        time.Time
	qrCalls         int
	qrStatus        int
	loginURL        string
	profileStarting bool
}

func (f *fakeAgent) auth(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Authorization") != "Bearer "+f.token {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return false
	}
	return true
}

func (f *fakeAgent) snapshot() LifecycleStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	return LifecycleStatus{
		ProfileStarting: f.profileStarting,
		State:           f.state,
		Since:           time.Now().UTC(),
		LastActivity:    f.activity,
		IdleTimeoutMs:   int64(30 * time.Minute / time.Millisecond),
	}
}

func (f *fakeAgent) write(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(f.snapshot())
}

func (f *fakeAgent) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
		if !f.auth(w, r) {
			return
		}
		f.write(w)
	})
	mux.HandleFunc("POST /start", func(w http.ResponseWriter, r *http.Request) {
		if !f.auth(w, r) {
			return
		}
		f.mu.Lock()
		f.starts++
		f.state = LifecycleStarting
		f.activity = time.Now()
		f.mu.Unlock()
		f.write(w)
	})
	mux.HandleFunc("POST /stop", func(w http.ResponseWriter, r *http.Request) {
		if !f.auth(w, r) {
			return
		}
		f.mu.Lock()
		f.stops++
		f.state = LifecycleStopped
		f.mu.Unlock()
		f.write(w)
	})
	mux.HandleFunc("POST /touch", func(w http.ResponseWriter, r *http.Request) {
		if !f.auth(w, r) {
			return
		}
		f.mu.Lock()
		f.touches++
		f.activity = time.Now()
		f.mu.Unlock()
		f.write(w)
	})
	mux.HandleFunc("GET /login/qr", func(w http.ResponseWriter, r *http.Request) {
		if !f.auth(w, r) {
			return
		}
		f.mu.Lock()
		f.qrCalls++
		status := f.qrStatus
		loginURL := f.loginURL
		f.mu.Unlock()
		if loginURL == "" {
			loginURL = "https://spotify.com/pair?code=TEST01"
		}
		if status != 0 && status != http.StatusOK {
			writeJSONStatus(w, status, map[string]string{"error": "test"})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"image":      base64.StdEncoding.EncodeToString(append(append([]byte{}, loginQRPNGMagic...), []byte("png")...)),
			"loginUrl":   loginURL,
			"capturedAt": time.Now().UTC().Format(time.RFC3339Nano),
		})
	})
	return mux
}

func writeJSONStatus(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func startFakeAgent(t *testing.T, token string) (string, *fakeAgent) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "lifecycle.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	agent := &fakeAgent{token: token, state: LifecycleStopped}
	srv := &http.Server{Handler: agent.handler()}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = os.Remove(path)
	})
	return path, agent
}

func TestLifecycleClient(t *testing.T) {
	path, agent := startFakeAgent(t, "lifecycle-token-123456")
	client := newLifecycleClient(path, "lifecycle-token-123456")
	ctx := context.Background()

	status, err := client.Status(ctx)
	if err != nil || status.State != LifecycleStopped {
		t.Fatalf("status = %+v err=%v", status, err)
	}
	status, err = client.Start(ctx)
	if err != nil || status.State != LifecycleStarting {
		t.Fatalf("start = %+v err=%v", status, err)
	}
	if agent.starts != 1 {
		t.Fatalf("starts = %d", agent.starts)
	}
	status, err = client.Touch(ctx)
	if err != nil || status.State != LifecycleStarting {
		t.Fatalf("touch = %+v err=%v", status, err)
	}
	if agent.touches != 1 {
		t.Fatalf("touches = %d", agent.touches)
	}
	status, err = client.Stop(ctx)
	if err != nil || status.State != LifecycleStopped {
		t.Fatalf("stop = %+v err=%v", status, err)
	}
	if agent.stops != 1 {
		t.Fatalf("stops = %d", agent.stops)
	}

	bad := newLifecycleClient(path, "wrong-token")
	if _, err := bad.Status(ctx); err == nil {
		t.Fatal("wrong token accepted")
	}

	none := newLifecycleClient("", "")
	status, err = none.Status(ctx)
	if err == nil || status.State != LifecycleUnavailable {
		t.Fatalf("unconfigured lifecycle = %+v err=%v", status, err)
	}
}

func TestControlLifecycleEndpoints(t *testing.T) {
	path, agent := startFakeAgent(t, "lifecycle-token-123456")
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.LifecycleSocket = path
		cfg.LifecycleToken = "lifecycle-token-123456"
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	mutationHeaders := map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}

	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if state.Lifecycle.State != LifecycleStopped {
		t.Fatalf("state lifecycle = %+v", state.Lifecycle)
	}
	if agent.touches != 0 {
		t.Fatal("state polling touched the inactivity timer")
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/lifecycle", "", nil)
	var status LifecycleStatus
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if status.State != LifecycleStopped {
		t.Fatalf("lifecycle status = %+v", status)
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/lifecycle/start", "", mutationHeaders)
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || status.State != LifecycleStarting || agent.starts != 1 {
		t.Fatalf("start = %d %+v starts=%d", resp.StatusCode, status, agent.starts)
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/play", "", mutationHeaders)
	state = decodeState(t, resp)
	if resp.StatusCode != http.StatusOK || !state.Playing {
		t.Fatalf("play = %d playing=%v", resp.StatusCode, state.Playing)
	}
	if agent.touches == 0 {
		t.Fatal("explicit play did not touch the inactivity timer")
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/status", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status endpoint = %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = request(t, client, http.MethodPost, srv.URL+"/api/lifecycle/stop", "", mutationHeaders)
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || status.State != LifecycleStopped || agent.stops != 1 {
		t.Fatalf("stop = %d %+v stops=%d", resp.StatusCode, status, agent.stops)
	}
}

func TestControlLifecycleUnavailable(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
	state := decodeState(t, resp)
	if state.Lifecycle.State != LifecycleUnavailable {
		t.Fatalf("state lifecycle = %+v", state.Lifecycle)
	}
	resp = request(t, client, http.MethodPost, srv.URL+"/api/lifecycle/start", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured start = %d, want 503", resp.StatusCode)
	}
}

func TestLifecycleClientLoginQR(t *testing.T) {
	path, _ := startFakeAgent(t, "lifecycle-token-123456")
	client := newLifecycleClient(path, "lifecycle-token-123456")

	qr, err := client.LoginQR(context.Background())
	if err != nil {
		t.Fatalf("LoginQR: %v", err)
	}
	if qr.LoginURL != "https://spotify.com/pair?code=TEST01" {
		t.Fatalf("LoginURL = %q", qr.LoginURL)
	}
	image, err := base64.StdEncoding.DecodeString(qr.ImageBase64)
	if err != nil || len(image) == 0 {
		t.Fatalf("image = %q err=%v", qr.ImageBase64, err)
	}
	if !bytes.HasPrefix(image, loginQRPNGMagic) {
		t.Fatalf("image is not PNG: %q", image)
	}
	if qr.CapturedAt.IsZero() {
		t.Fatal("missing capturedAt")
	}
}

func TestControlLoginQREndpoint(t *testing.T) {
	path, agent := startFakeAgent(t, "lifecycle-token-123456")
	agent.mu.Lock()
	agent.state = LifecycleReady
	agent.mu.Unlock()

	srv, mock, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.LifecycleSocket = path
		cfg.LifecycleToken = "lifecycle-token-123456"
	})
	mock.SetPlaying(false)
	mock.SetCapabilities(provider.Capabilities{})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/login/qr = %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q", got)
	}
	var payload struct {
		Image      string `json:"image"`
		LoginURL   string `json:"loginUrl"`
		CapturedAt string `json:"capturedAt"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	image, err := base64.StdEncoding.DecodeString(payload.Image)
	if err != nil || !bytes.HasPrefix(image, loginQRPNGMagic) {
		t.Fatalf("image = %q err=%v", payload.Image, err)
	}
	if payload.LoginURL != "https://spotify.com/pair?code=TEST01" || payload.CapturedAt == "" {
		t.Fatalf("payload = %+v", payload)
	}

	// Agent rate limit maps to 429 with Retry-After.
	agent.mu.Lock()
	agent.qrStatus = http.StatusTooManyRequests
	agent.mu.Unlock()
	resp = request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("rate limited QR = %d retry=%q", resp.StatusCode, resp.Header.Get("Retry-After"))
	}
	agent.mu.Lock()
	agent.qrStatus = 0
	agent.mu.Unlock()

	// Authenticated player: the QR endpoint refuses to capture.
	mock.SetCapabilities(provider.Capabilities{Play: true, Pause: true})
	resp = request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("authenticated QR = %d, want 409", resp.StatusCode)
	}

	// Unauthenticated requests are rejected before any agent call.
	anon := newClient()
	resp = request(t, anon, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous QR = %d, want 401", resp.StatusCode)
	}
}

func TestControlLoginQRUnavailableWithoutAgent(t *testing.T) {
	srv, mock, _ := newTestServer(t)
	mock.SetPlaying(false)
	mock.SetCapabilities(provider.Capabilities{})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/api/login/qr", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("/api/login/qr without agent = %d, want 503", resp.StatusCode)
	}
}
