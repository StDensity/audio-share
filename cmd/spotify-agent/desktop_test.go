package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeDesktopChild struct {
	done chan struct{}
	once sync.Once
}

func newFakeDesktopChild() *fakeDesktopChild {
	return &fakeDesktopChild{done: make(chan struct{})}
}

func (c *fakeDesktopChild) Wait() error {
	<-c.done
	return nil
}

func (c *fakeDesktopChild) Kill() error {
	c.once.Do(func() { close(c.done) })
	return nil
}

func (c *fakeDesktopChild) Done() <-chan struct{} { return c.done }

func (c *fakeDesktopChild) exited() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

type fakeDesktopStarter struct {
	mu       sync.Mutex
	children []*fakeDesktopChild
	names    []string
	failAt   int
	portErr  error
}

func (s *fakeDesktopStarter) start(name string, _ []string) (desktopChild, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failAt > 0 && len(s.children)+1 == s.failAt {
		return nil, errors.New("injected start failure")
	}
	child := newFakeDesktopChild()
	s.children = append(s.children, child)
	s.names = append(s.names, name)
	return child, nil
}

func (s *fakeDesktopStarter) waitPort(context.Context, string, desktopChild) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.portErr
}

func (s *fakeDesktopStarter) snapshot() ([]*fakeDesktopChild, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*fakeDesktopChild(nil), s.children...), append([]string(nil), s.names...)
}

func newDesktopTestManager(t *testing.T, clock Clock) (*desktopManager, *fakeDesktopStarter) {
	t.Helper()
	starter := &fakeDesktopStarter{}
	m := &desktopManager{
		clock:        clock,
		logger:       discardLogger(),
		ttl:          time.Minute,
		passwordPath: filepath.Join(t.TempDir(), "vnc.pass"),
		vncAddr:      "127.0.0.1:5900",
		webAddr:      "127.0.0.1:6080",
		startChild:   starter.start,
		waitPort:     starter.waitPort,
	}
	return m, starter
}

func TestDesktopPasswordCipherUsesRFBFormat(t *testing.T) {
	// Reference value from the fixed-key DES obfuscation used by
	// vncpasswd/x11vnc for the password "password".
	want, err := hex.DecodeString("dbd83cfd727a1458")
	if err != nil {
		t.Fatal(err)
	}
	if got := desktopPasswordCipher("password"); !bytes.Equal(got, want) {
		t.Fatalf("RFB cipher = %x, want %x", got, want)
	}
}

func TestDesktopStartStopIsSingletonAndUsesPrivatePasswordFile(t *testing.T) {
	clock := newFakeClock()
	m, starter := newDesktopTestManager(t, clock)

	first, err := m.Start(context.Background())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if len(first.Password) != desktopPasswordLength {
		t.Fatalf("password length = %d", len(first.Password))
	}
	if _, err := time.Parse(time.RFC3339, first.ExpiresAt); err != nil {
		t.Fatalf("expiresAt = %q: %v", first.ExpiresAt, err)
	}
	if !m.Active() {
		t.Fatal("session is not active after Start")
	}

	data, err := os.ReadFile(m.passwordPath)
	if err != nil {
		t.Fatalf("read password file: %v", err)
	}
	if len(data) != 8 {
		t.Fatalf("RFB password file length = %d, want 8", len(data))
	}
	if bytes.Contains(data, []byte(first.Password)) {
		t.Fatal("RFB password file contains the plaintext password")
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(m.passwordPath)
		if err != nil {
			t.Fatal(err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("password file mode = %o, want 600", perm)
		}
	}

	children, names := starter.snapshot()
	if len(children) != 2 || names[0] != desktopX11VNCBin || names[1] != desktopWebsockifyBin {
		t.Fatalf("children = %v", names)
	}

	clock.Advance(30 * time.Second)
	if second, err := m.Start(context.Background()); !errors.Is(err, errDesktopBusy) || second.Password != "" {
		t.Fatal("competing start must not disclose credentials")
	}
	children, _ = starter.snapshot()
	if len(children) != 2 {
		t.Fatalf("second Start launched %d children", len(children))
	}

	m.Stop()
	if m.Active() {
		t.Fatal("session is active after Stop")
	}
	if _, err := os.Stat(m.passwordPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("password file still exists after Stop: %v", err)
	}
	for _, child := range children {
		if !child.exited() {
			t.Fatal("desktop child was not killed by Stop")
		}
	}
}

func TestDesktopExpiresAtHardTTL(t *testing.T) {
	clock := newFakeClock()
	m, starter := newDesktopTestManager(t, clock)
	start, err := m.Start(context.Background())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	children, _ := starter.snapshot()

	// The expiry goroutine registers its timer asynchronously after Start.
	waitFor(t, "desktop TTL timer", func() bool {
		clock.mu.Lock()
		defer clock.mu.Unlock()
		return len(clock.timers) > 0
	})
	clock.Advance(m.ttl)
	waitFor(t, "desktop TTL cleanup", func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		return m.session == nil
	})
	if m.Active() {
		t.Fatal("expired session is still active")
	}
	if _, err := os.Stat(m.passwordPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("password file still exists after expiry: %v", err)
	}
	for _, child := range children {
		if !child.exited() {
			t.Fatal("desktop child was not killed by TTL expiry")
		}
	}

	// A new session gets a fresh password and full TTL.
	clock.Advance(time.Second)
	next, err := m.Start(context.Background())
	if err != nil {
		t.Fatalf("Start after expiry: %v", err)
	}
	if next.Password == start.Password {
		t.Fatal("new session reused the old password")
	}
	if next.ExpiresAt == start.ExpiresAt {
		t.Fatal("new session reused the old expiry")
	}
	m.Stop()
}

func TestDesktopFailsClosedWhenWebsockifyCannotStart(t *testing.T) {
	clock := newFakeClock()
	m, starter := newDesktopTestManager(t, clock)
	starter.failAt = 2

	if _, err := m.Start(context.Background()); !errors.Is(err, errDesktopStart) {
		t.Fatalf("Start = %v, want errDesktopStart", err)
	}
	if m.Active() {
		t.Fatal("failed start left an active session")
	}
	if _, err := os.Stat(m.passwordPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("password file still exists after failed start: %v", err)
	}
	children, _ := starter.snapshot()
	if len(children) != 1 || !children[0].exited() {
		t.Fatal("failed start did not kill x11vnc")
	}
}

func TestDesktopFailsClosedWhenPortNeverOpens(t *testing.T) {
	clock := newFakeClock()
	m, starter := newDesktopTestManager(t, clock)
	starter.portErr = errors.New("port unavailable")

	if _, err := m.Start(context.Background()); !errors.Is(err, errDesktopStart) {
		t.Fatalf("Start = %v, want errDesktopStart", err)
	}
	if m.Active() {
		t.Fatal("failed start left an active session")
	}
	if _, err := os.Stat(m.passwordPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("password file still exists after failed start: %v", err)
	}
	children, _ := starter.snapshot()
	for _, child := range children {
		if !child.exited() {
			t.Fatal("port failure did not kill the started child")
		}
	}
}

func TestDesktopProxyStripsPrefixCredentialsAndCookies(t *testing.T) {
	type seen struct {
		path    string
		query   string
		auth    string
		cookie  string
		forward string
		origin  string
	}
	got := make(chan seen, 1)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got <- seen{
			path:    r.URL.Path,
			query:   r.URL.RawQuery,
			auth:    r.Header.Get("Authorization"),
			cookie:  r.Header.Get("Cookie"),
			forward: r.Header.Get("X-Forwarded-For"),
			origin:  r.Header.Get("Origin"),
		}
		http.SetCookie(w, &http.Cookie{Name: "session", Value: "secret"})
		_, _ = w.Write([]byte("ok"))
	}))
	defer backend.Close()

	clock := newFakeClock()
	m, _ := newDesktopTestManager(t, clock)
	m.webAddr = strings.TrimPrefix(backend.URL, "http://")
	if _, err := m.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer m.Stop()

	req := httptest.NewRequest("GET", "http://agent/desktop/vnc/vnc.html?autoconnect=1", nil)
	req.Header.Set("Authorization", "Bearer lifecycle-secret")
	req.Header.Set("Cookie", "control=secret")
	req.Header.Set("X-Forwarded-For", "203.0.113.9")
	req.Header.Set("Origin", "https://control.example")
	rec := httptest.NewRecorder()
	m.ProxyHandler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("proxy status = %d body=%s", rec.Code, rec.Body.String())
	}
	if cookies := rec.Header().Values("Set-Cookie"); len(cookies) != 0 {
		t.Fatalf("proxy forwarded Set-Cookie: %v", cookies)
	}
	select {
	case s := <-got:
		if s.path != "/vnc.html" || s.query != "autoconnect=1" {
			t.Fatalf("backend saw path=%q query=%q", s.path, s.query)
		}
		if s.auth != "" || s.cookie != "" || s.forward != "" || s.origin != "" {
			t.Fatalf("sensitive headers leaked: %+v", s)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("backend did not receive the proxied request")
	}

	m.Stop()
	rec = httptest.NewRecorder()
	m.ProxyHandler().ServeHTTP(rec, httptest.NewRequest("GET", "http://agent/desktop/vnc/vnc.html", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("proxy after Stop = %d, want 409", rec.Code)
	}

	rec = httptest.NewRecorder()
	m.ProxyHandler().ServeHTTP(rec, httptest.NewRequest("POST", "http://agent/desktop/vnc/", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST proxy = %d, want 405", rec.Code)
	}
}

func TestDesktopProxySupportsWebSocketUpgrade(t *testing.T) {
	release := make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/websockify" {
			http.Error(w, "wrong path: "+r.URL.Path, http.StatusNotFound)
			return
		}
		hijacker, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijacker", http.StatusInternalServerError)
			return
		}
		conn, _, err := hijacker.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = conn.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"))
		_, _ = conn.Write([]byte("ok"))
		// Keep the upgraded connection open until the test has read the
		// payload; closing immediately races the proxy's copy loop.
		<-release
	}))
	defer backend.Close()
	defer close(release)

	clock := newFakeClock()
	m, _ := newDesktopTestManager(t, clock)
	m.webAddr = strings.TrimPrefix(backend.URL, "http://")
	if _, err := m.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer m.Stop()

	proxy := httptest.NewServer(m.ProxyHandler())
	defer proxy.Close()

	conn, err := net.Dial("tcp", strings.TrimPrefix(proxy.URL, "http://"))
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	defer conn.Close()
	_, err = fmt.Fprintf(conn,
		"GET /desktop/vnc/websockify HTTP/1.1\r\n"+
			"Host: agent\r\n"+
			"Connection: Upgrade\r\n"+
			"Upgrade: websocket\r\n"+
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"+
			"Sec-WebSocket-Version: 13\r\n\r\n")
	if err != nil {
		t.Fatalf("write handshake: %v", err)
	}
	req, _ := http.NewRequest("GET", "http://agent/desktop/vnc/websockify", nil)
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		t.Fatalf("read handshake: %v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("status = %d, want 101", resp.StatusCode)
	}
	payload := make([]byte, 2)
	if _, err := io.ReadFull(br, payload); err != nil {
		t.Fatalf("read payload: %v", err)
	}
	if string(payload) != "ok" {
		t.Fatalf("payload = %q", payload)
	}
}

func TestDesktopEndpointsRequireAuthAndReportUnavailable(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	handler := NewHandlerWithDesktop(agent, nil, testConfig().Token, discardLogger())
	for _, tc := range []struct{ method, path string }{
		{"POST", "/desktop/start"},
		{"POST", "/desktop/stop"},
		{"GET", "/desktop/vnc/"},
		{"GET", "/desktop/vnc/vnc.html"},
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s without token = %d, want 401", tc.method, tc.path, rec.Code)
		}
	}

	rec := authedRequest(handler, "POST", "/desktop/start")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled desktop start = %d, want 503", rec.Code)
	}
	for _, path := range []string{"/desktop/vnc/", "/desktop/vnc/vnc.html"} {
		rec = authedRequest(handler, "GET", path)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("disabled desktop proxy %s = %d, want 503", path, rec.Code)
		}
	}
}

func TestDesktopStartEndpointReturnsRFC3339AndStopsOnSpotifyStop(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	m, _ := newDesktopTestManager(t, clock)
	handler := NewHandlerWithDesktop(agent, m, testConfig().Token, discardLogger())

	rec := authedRequest(handler, "POST", "/desktop/start")
	if rec.Code != http.StatusOK {
		t.Fatalf("desktop start = %d body=%s", rec.Code, rec.Body.String())
	}
	var resp desktopStartResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(resp.Password) != desktopPasswordLength {
		t.Fatalf("password = %q", resp.Password)
	}
	if _, err := time.Parse(time.RFC3339, resp.ExpiresAt); err != nil {
		t.Fatalf("expiresAt = %q: %v", resp.ExpiresAt, err)
	}

	rec = authedRequest(handler, "POST", "/stop")
	if rec.Code != http.StatusOK {
		t.Fatalf("stop = %d", rec.Code)
	}
	if m.Active() {
		t.Fatal("POST /stop left the temporary desktop active")
	}

	rec = authedRequest(handler, "POST", "/desktop/stop")
	if rec.Code != http.StatusOK {
		t.Fatalf("desktop stop = %d", rec.Code)
	}
	var stopped desktopStopResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &stopped); err != nil || !stopped.Stopped {
		t.Fatalf("desktop stop body = %s err=%v", rec.Body.String(), err)
	}
}

func TestDesktopCancelDuringStartup(t *testing.T) {
	for _, byStop := range []bool{false, true} {
		m, starter := newDesktopTestManager(t, newFakeClock())
		ctx, cancel := context.WithCancel(context.Background())
		ready := make(chan struct{})
		m.waitPort = func(ctx context.Context, addr string, _ desktopChild) error {
			if addr == m.vncAddr {
				return nil
			}
			close(ready)
			<-ctx.Done()
			return ctx.Err()
		}
		done := make(chan error, 1)
		go func() { _, err := m.Start(ctx); done <- err }()
		<-ready
		if byStop {
			m.Stop()
		}
		cancel()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("canceled start succeeded")
			}
		case <-time.After(time.Second):
			t.Fatal("startup did not cancel promptly")
		}
		children, _ := starter.snapshot()
		for _, c := range children {
			if !c.exited() {
				t.Fatal("child still alive")
			}
		}
		if _, err := os.Stat(m.passwordPath); !os.IsNotExist(err) || m.Active() {
			t.Fatal("canceled session leaked")
		}
	}
}

func TestDesktopKeepsPausedClientActiveOnlyWhileOpen(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.termExits = true
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	agent.desktop, _ = newDesktopTestManager(t, clock)
	agent.cfg.IdleTimeout = 5 * time.Second
	startReady(t, agent, probe)
	if _, err := agent.desktop.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	clock.Advance(6 * time.Second)
	agent.idleCheck()
	if agent.Status().State != StateReady {
		t.Fatal("idle stop interrupted viewer")
	}
	agent.desktop.Stop()
	clock.Advance(6 * time.Second)
	agent.idleCheck()
	if agent.Status().State != StateStopped {
		t.Fatal("idle stop failed after viewer closed")
	}
}
