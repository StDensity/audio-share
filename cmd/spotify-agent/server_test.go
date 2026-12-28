package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestBearerAuthOnAllEndpointsExceptHealth(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	handler := NewHandler(agent, testConfig().Token, discardLogger())

	tests := []struct {
		method string
		path   string
		token  string
		want   int
	}{
		{"GET", "/healthz", "", http.StatusOK},
		{"GET", "/status", "", http.StatusUnauthorized},
		{"GET", "/status", "wrong-token", http.StatusUnauthorized},
		{"GET", "/status", testConfig().Token, http.StatusOK},
		{"POST", "/start", "", http.StatusUnauthorized},
		{"POST", "/stop", "", http.StatusUnauthorized},
		{"POST", "/touch", "", http.StatusUnauthorized},
		{"GET", "/login/qr", "", http.StatusUnauthorized},
		{"GET", "/login/qr", testConfig().Token, http.StatusServiceUnavailable},
	}
	for _, tc := range tests {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if tc.token != "" {
			req.Header.Set("Authorization", "Bearer "+tc.token)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Errorf("%s %s token=%q = %d, want %d", tc.method, tc.path, tc.token, rec.Code, tc.want)
		}
	}

	if launcher.startCount() != 0 {
		t.Fatal("unauthenticated /start launched Spotify")
	}
}

func TestStatusEndpointDoesNotTouchActivity(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	handler := NewHandler(agent, testConfig().Token, discardLogger())

	startReady(t, agent, probe)
	before := getStatus(t, handler)

	clock.Advance(20 * time.Second)
	// Health is public and must also be read-only.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz = %d", rec.Code)
	}
	after := getStatus(t, handler)

	if after.LastActivity != before.LastActivity {
		t.Fatalf("GET /status or /healthz changed lastActivity: %q -> %q", before.LastActivity, after.LastActivity)
	}
	launcher.lastProcess().exit(nil)
}

func TestTouchEndpointNeverLaunches(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	handler := NewHandler(agent, testConfig().Token, discardLogger())

	req := httptest.NewRequest("POST", "/touch", nil)
	req.Header.Set("Authorization", "Bearer "+testConfig().Token)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("touch = %d", rec.Code)
	}
	var st Status
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if st.State != StateStopped {
		t.Fatalf("state = %s", st.State)
	}
	if st.LastActivity == "" {
		t.Fatal("touch did not set lastActivity")
	}
	if launcher.startCount() != 0 {
		t.Fatal("POST /touch launched Spotify")
	}
}

func TestStartEndpointLaunchesOnce(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	handler := NewHandler(agent, testConfig().Token, discardLogger())

	for i := 0; i < 2; i++ {
		rec := authedRequest(handler, "POST", "/start")
		if rec.Code != http.StatusOK {
			t.Fatalf("start = %d", rec.Code)
		}
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d, want 1", launcher.startCount())
	}
	launcher.lastProcess().exit(nil)
}

func TestUnixSocketServer(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "lifecycle.sock")

	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	logger := discardLogger()

	ln, err := listenUnix(path)
	if err != nil {
		t.Fatalf("listenUnix: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat socket: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o660 {
		t.Fatalf("socket mode = %o, want 660", perm)
	}

	srv := newHTTPServer(NewHandler(agent, testConfig().Token, logger), logger)
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
		_ = os.Remove(path)
	})

	client := unixClient(path)
	resp, err := client.Get("http://agent/healthz")
	if err != nil {
		t.Fatalf("healthz: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthz = %d", resp.StatusCode)
	}
	var health healthResponse
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if health.State != StateStopped {
		t.Fatalf("health state = %s", health.State)
	}

	req, err := http.NewRequest("GET", "http://agent/status", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testConfig().Token)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	var st Status
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.State != StateStopped {
		t.Fatalf("state = %s", st.State)
	}
	if st.IdleTimeoutMs != testConfig().IdleTimeout.Milliseconds() {
		t.Fatalf("idleTimeoutMs = %d", st.IdleTimeoutMs)
	}
}

func TestListenUnixRemovesStaleSocket(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "lifecycle.sock")

	old, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("seed listener: %v", err)
	}
	old.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := old.Close(); err != nil {
		t.Fatalf("close seed listener: %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("stale socket was not left behind: %v", err)
	}

	ln, err := listenUnix(path)
	if err != nil {
		t.Fatalf("listenUnix over stale socket: %v", err)
	}
	_ = ln.Close()
}

func TestListenUnixReplacesStaleFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "lifecycle.sock")
	if err := os.WriteFile(path, []byte("not a socket"), 0o600); err != nil {
		t.Fatal(err)
	}

	ln, err := listenUnix(path)
	if err != nil {
		t.Fatalf("listenUnix over stale file: %v", err)
	}
	_ = ln.Close()
}

func getStatus(t *testing.T, handler http.Handler) Status {
	t.Helper()
	rec := authedRequest(handler, "GET", "/status")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /status = %d", rec.Code)
	}
	var st Status
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	return st
}

func authedRequest(handler http.Handler, method, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Authorization", "Bearer "+testConfig().Token)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func unixClient(path string) *http.Client {
	return &http.Client{
		Timeout: 3 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var dialer net.Dialer
				return dialer.DialContext(ctx, "unix", path)
			},
		},
	}
}

// ---- login QR --------------------------------------------------------------

func writeLoginQRScript(t *testing.T, urlLine string) string {
	t.Helper()
	dir := t.TempDir()
	fixture := filepath.Join(dir, "qr.png")
	image := append(append([]byte{}, pngMagic...), []byte("fixture")...)
	if err := os.WriteFile(fixture, image, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	script := filepath.Join(dir, "qr.sh")
	body := "#!/bin/sh\nset -eu\ncp '" + fixture + "' \"$1\"\n"
	if urlLine != "" {
		body += "printf '%s\\n' '" + urlLine + "'\n"
	}
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("write script: %v", err)
	}
	return script
}

func TestLoginQREndpoint(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	agent.loginQR = newLoginQRProvider(writeLoginQRScript(t, "https://spotify.com/pair?code=ABC123"))
	handler := NewHandler(agent, testConfig().Token, discardLogger())

	// Stopped: never capture the screen.
	if rec := authedRequest(handler, "GET", "/login/qr"); rec.Code != http.StatusConflict {
		t.Fatalf("stopped /login/qr = %d, want 409", rec.Code)
	}

	startReady(t, agent, probe)

	// Ready but authenticated (fake probe reports loginRequired=false): 409.
	if rec := authedRequest(handler, "GET", "/login/qr"); rec.Code != http.StatusConflict {
		t.Fatalf("authenticated /login/qr = %d, want 409", rec.Code)
	}

	probe.setLoginRequired(true)
	rec := authedRequest(handler, "GET", "/login/qr")
	if rec.Code != http.StatusOK {
		t.Fatalf("/login/qr = %d body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q", got)
	}
	var payload loginQRResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v", err)
	}
	image, err := base64.StdEncoding.DecodeString(payload.Image)
	if err != nil || !bytes.HasPrefix(image, pngMagic) {
		t.Fatalf("image = %q err=%v", payload.Image, err)
	}
	if payload.LoginURL != "https://spotify.com/pair?code=ABC123" {
		t.Fatalf("loginUrl = %q", payload.LoginURL)
	}
	if payload.CapturedAt == "" {
		t.Fatal("missing capturedAt")
	}

	// A second immediate request is rejected instead of recording the screen
	// continuously.
	rec = authedRequest(handler, "GET", "/login/qr")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("rapid /login/qr = %d, want 429", rec.Code)
	}
	if got := rec.Header().Get("Retry-After"); got == "" {
		t.Fatal("missing Retry-After")
	}

	// Once authenticated, capture stops again.
	probe.setLoginRequired(false)
	if rec := authedRequest(handler, "GET", "/login/qr"); rec.Code != http.StatusConflict {
		t.Fatalf("authenticated /login/qr = %d, want 409", rec.Code)
	}
	launcher.lastProcess().exit(nil)
}

func TestNewProfileAfterQRSignalsStartupTemporarily(t *testing.T) {
	clock := newFakeClock()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, newFakeLauncher(), probe, clock)
	agent.loginQR = newLoginQRProvider(writeLoginQRScript(t, "https://spotify.com/pair?code=ABC123"))
	users := filepath.Join(t.TempDir(), "Users")
	agent.loginQR.usersDir = users
	startReady(t, agent, probe)
	probe.setLoginRequired(true)
	if _, err := agent.CaptureLoginQR(context.Background()); err != nil {
		t.Fatal(err)
	}
	if agent.Status().ProfileStarting {
		t.Fatal("a QR alone must not signal profile creation")
	}
	if err := os.Mkdir(users, 0700); err != nil {
		t.Fatal(err)
	}
	clock.Advance(time.Second)
	if err := os.Chtimes(users, clock.Now(), clock.Now()); err != nil {
		t.Fatal(err)
	}
	if !agent.Status().ProfileStarting {
		t.Fatal("new profile after QR should signal startup before the extension connects")
	}
	clock.Advance(91 * time.Second)
	if agent.Status().ProfileStarting {
		t.Fatal("profile hint must expire if sign-in cannot be confirmed")
	}
}

func TestLoginQRWithoutScriptIsUnavailable(t *testing.T) {
	clock := newFakeClock()
	probe := &fakeProbe{ready: true, loginRequired: true}
	agent := newTestAgent(t, newFakeLauncher(), probe, clock)
	handler := NewHandler(agent, testConfig().Token, discardLogger())
	startReady(t, agent, probe)

	if rec := authedRequest(handler, "GET", "/login/qr"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("/login/qr = %d, want 503", rec.Code)
	}
}

func TestLoginQRRejectsInvalidPairingURL(t *testing.T) {
	clock := newFakeClock()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, newFakeLauncher(), probe, clock)
	agent.loginQR = newLoginQRProvider(writeLoginQRScript(t, "https://evil.example/pair?code=ABC123"))
	handler := NewHandler(agent, testConfig().Token, discardLogger())
	startReady(t, agent, probe)
	probe.setLoginRequired(true)

	if rec := authedRequest(handler, "GET", "/login/qr"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("invalid pairing URL = %d body=%s, want 503", rec.Code, rec.Body.String())
	}
}

func TestLoginQRSingleFlight(t *testing.T) {
	script := writeLoginQRScript(t, "https://spotify.com/pair?code=ABC123")
	body, err := os.ReadFile(script)
	if err != nil {
		t.Fatal(err)
	}
	slow := strings.Replace(string(body), "set -eu\n", "set -eu\nsleep 0.4\n", 1)
	if err := os.WriteFile(script, []byte(slow), 0o755); err != nil {
		t.Fatal(err)
	}

	provider := newLoginQRProvider(script)
	provider.minInterval = 0 // exercise the busy guard, not the interval
	var wg sync.WaitGroup
	var firstErr error
	started := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-started
		_, firstErr = provider.Capture(context.Background())
	}()
	close(started)
	time.Sleep(100 * time.Millisecond)
	if _, err := provider.Capture(context.Background()); !errors.Is(err, errLoginQRTooSoon) {
		t.Fatalf("overlapping capture = %v, want errLoginQRTooSoon", err)
	}
	wg.Wait()
	if firstErr != nil {
		t.Fatalf("first capture: %v", firstErr)
	}
}

func TestLoginQRPostCaptureRecheck(t *testing.T) {
	clock := newFakeClock()
	probe := &fakeProbe{ready: true, loginRequired: true, loginRequiredAfter: 1}
	agent := newTestAgent(t, newFakeLauncher(), probe, clock)
	agent.loginQR = newLoginQRProvider(writeLoginQRScript(t, "https://spotify.com/pair?code=ABC123"))
	handler := NewHandler(agent, testConfig().Token, discardLogger())
	startReady(t, agent, probe)

	// The first probe sees the login screen; login completes while the capture
	// runs; the post-capture probe must reject the image.
	if rec := authedRequest(handler, "GET", "/login/qr"); rec.Code != http.StatusConflict {
		t.Fatalf("login during capture = %d body=%s, want 409", rec.Code, rec.Body.String())
	}
}
