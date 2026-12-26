package control

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeDesktopAgent struct {
	token string

	mu           sync.Mutex
	password     string
	expiresAt    time.Time
	startStatus  int
	failStopOnce bool
	starts       int
	stops        int
	vncBody      string
	wsPayload    string
	lastAuth     string
	lastCookie   string
	lastCSRF     string
	lastQuery    string
	lastOrigin   string
}

func (f *fakeDesktopAgent) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /desktop/start", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.starts++
		status := f.startStatus
		password := f.password
		expires := f.expiresAt
		f.mu.Unlock()
		if status != 0 {
			writeJSON(w, status, map[string]string{"error": "fake start failed"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{
			"password":  password,
			"expiresAt": expires.UTC().Format(time.RFC3339),
		})
	})
	mux.HandleFunc("POST /desktop/stop", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.stops++
		fail := f.failStopOnce && f.stops == 1
		f.mu.Unlock()
		if fail {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"stopped": true})
	})
	mux.HandleFunc("GET /desktop/vnc/", func(w http.ResponseWriter, r *http.Request) {
		if isWebSocketUpgrade(r) {
			if r.URL.Path != "/desktop/vnc/websockify" {
				http.NotFound(w, r)
				return
			}
			conn, rw, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = fmt.Fprint(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n")
			_ = rw.Flush()
			f.mu.Lock()
			payload := f.wsPayload
			f.mu.Unlock()
			if len(payload) > 0 && len(payload) < 126 {
				_, _ = rw.Write([]byte{0x81, byte(len(payload))})
				_, _ = rw.Write([]byte(payload))
				_ = rw.Flush()
			}
			_, _ = io.Copy(io.Discard, conn)
			return
		}
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		f.mu.Lock()
		body := f.vncBody
		f.mu.Unlock()
		_, _ = w.Write([]byte(body))
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.lastAuth = r.Header.Get("Authorization")
		f.lastCookie = r.Header.Get("Cookie")
		f.lastCSRF = r.Header.Get("X-Control-CSRF")
		f.lastQuery = r.URL.RawQuery
		f.lastOrigin = r.Header.Get("Origin")
		f.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+f.token {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func startFakeDesktopAgent(t *testing.T, token string) (string, *fakeDesktopAgent) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "desktop.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	agent := &fakeDesktopAgent{
		token:     token,
		password:  "test-vnc-password",
		expiresAt: time.Now().Add(time.Hour).UTC().Truncate(time.Second),
		vncBody:   "export default class RFB {}\n",
		wsPayload: "desktop-ready",
	}
	srv := &http.Server{Handler: agent.handler()}
	done := make(chan struct{})
	go func() {
		_ = srv.Serve(listener)
		close(done)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		<-done
	})
	return path, agent
}

func startDesktopTestServer(t *testing.T, mutate func(*Config)) (*httptest.Server, *fakeDesktopAgent, *Config) {
	t.Helper()
	const agentToken = "desktop-agent-token-1234567890"
	socket, agent := startFakeDesktopAgent(t, agentToken)
	srv, _, cfg := newTestServerWith(t, func(cfg *Config) {
		cfg.LifecycleSocket = socket
		cfg.LifecycleToken = agentToken
		if mutate != nil {
			mutate(cfg)
		}
	})
	return srv, agent, cfg
}

func desktopStart(t *testing.T, client *http.Client, baseURL string) (int, string, string) {
	t.Helper()
	resp := request(t, client, http.MethodPost, baseURL+"/api/desktop/start", "", map[string]string{
		"Origin":         baseURL,
		"X-Control-CSRF": csrfFor(t, client, baseURL),
	})
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body), resp.Header.Get("Set-Cookie")
}

func desktopCookie(t *testing.T, client *http.Client, baseURL string) *http.Cookie {
	t.Helper()
	u, err := url.Parse(baseURL + "/desktop/")
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range client.Jar.Cookies(u) {
		if cookie.Name == desktopCookieName {
			return cookie
		}
	}
	t.Fatal("desktop cookie missing")
	return nil
}

func TestDesktopCSPAllowsOnlyItsOwnWebSocket(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/desktop", "", nil)
	csp := resp.Header.Get("Content-Security-Policy")
	resp.Body.Close()
	host := strings.TrimPrefix(srv.URL, "http://")
	if !strings.Contains(csp, "connect-src 'self' ws://"+host+" wss://"+host) {
		t.Fatalf("desktop CSP = %q", csp)
	}

	anon := newClient()
	resp = request(t, anon, http.MethodGet, srv.URL+"/login", "", nil)
	loginCSP := resp.Header.Get("Content-Security-Policy")
	resp.Body.Close()
	if strings.Contains(loginCSP, "ws://") {
		t.Fatalf("login CSP unexpectedly allows a websocket: %q", loginCSP)
	}
}

func TestDesktopUnavailableWithoutAgent(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	resp := request(t, client, http.MethodGet, srv.URL+"/desktop", "", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /desktop = %d, want 200", resp.StatusCode)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("desktop page cache-control = %q", resp.Header.Get("Cache-Control"))
	}

	status, body, _ := desktopStart(t, client, srv.URL)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("start without agent = %d %s, want 503", status, body)
	}
}

func TestDesktopStartProxyStop(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, nil)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	// The mutation guard is the same as every other control command.
	resp := request(t, client, http.MethodPost, srv.URL+"/api/desktop/start", "", map[string]string{
		"Origin": srv.URL,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("start without CSRF = %d, want 403", resp.StatusCode)
	}
	resp.Body.Close()
	resp = request(t, client, http.MethodPost, srv.URL+"/api/desktop/start", "", map[string]string{
		"Origin":         "https://evil.example",
		"X-Control-CSRF": csrf,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("start cross-origin = %d, want 403", resp.StatusCode)
	}
	resp.Body.Close()

	status, body, setCookie := desktopStart(t, client, srv.URL)
	if status != http.StatusOK {
		t.Fatalf("start = %d %s, want 200", status, body)
	}
	var payload struct {
		Password  string `json:"password"`
		ExpiresAt string `json:"expiresAt"`
	}
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatalf("start body = %q: %v", body, err)
	}
	if payload.Password != agent.password {
		t.Fatalf("start password = %q, want agent password", payload.Password)
	}
	if _, err := time.Parse(time.RFC3339, payload.ExpiresAt); err != nil {
		t.Fatalf("expiresAt = %q: %v", payload.ExpiresAt, err)
	}
	if strings.Contains(body, "test-control-token") {
		t.Fatalf("start response leaked the control token: %s", body)
	}

	cookie := desktopCookie(t, client, srv.URL)
	if cookie.Value == payload.Password || strings.Contains(cookie.Value, payload.Password) {
		t.Fatal("desktop cookie must not contain the VNC password")
	}
	setCookieHeader := http.Header{}
	setCookieHeader.Add("Set-Cookie", setCookie)
	parsedCookies := (&http.Response{Header: setCookieHeader}).Cookies()
	if len(parsedCookies) != 1 {
		t.Fatalf("desktop Set-Cookie = %q", setCookie)
	}
	parsed := parsedCookies[0]
	if !parsed.HttpOnly {
		t.Fatal("desktop cookie is not HttpOnly")
	}
	if parsed.SameSite != http.SameSiteStrictMode {
		t.Fatalf("desktop cookie SameSite = %v", parsed.SameSite)
	}
	if parsed.Path != desktopCookiePath {
		t.Fatalf("desktop cookie path = %q", parsed.Path)
	}

	// The proxied noVNC asset reaches the agent over the Unix socket, not a
	// published port, and the control cookie/CSRF header are not forwarded.
	resp = request(t, client, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js?password=should-not-forward", "", nil)
	asset, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(asset) != agent.vncBody {
		t.Fatalf("asset = %d %q, want 200 %q", resp.StatusCode, string(asset), agent.vncBody)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("asset cache-control = %q", resp.Header.Get("Cache-Control"))
	}
	agent.mu.Lock()
	if agent.lastAuth != "Bearer "+agent.token {
		t.Fatalf("agent auth = %q", agent.lastAuth)
	}
	if agent.lastCookie != "" || agent.lastCSRF != "" {
		t.Fatalf("control cookies forwarded to agent: cookie=%q csrf=%q", agent.lastCookie, agent.lastCSRF)
	}
	if agent.lastQuery != "" {
		t.Fatalf("query forwarded to agent: %q", agent.lastQuery)
	}
	if agent.lastOrigin != "" {
		t.Fatalf("origin forwarded to agent: %q", agent.lastOrigin)
	}
	agent.mu.Unlock()

	// A session that has the control cookies but not the desktop cookie cannot
	// use the proxy.
	controlCookies := copyControlCookies(t, client, srv.URL)
	other := newClient()
	u, _ := url.Parse(srv.URL)
	other.Jar.SetCookies(u, controlCookies)
	resp = request(t, other, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("desktop proxy without desktop cookie = %d, want 401", resp.StatusCode)
	}

	// A second independently authenticated session cannot reuse a desktop
	// cookie issued to the first session.
	second := newClient()
	login(t, second, srv.URL, "test-control-token-123456")
	if status, _, _ := desktopStart(t, second, srv.URL); status != http.StatusConflict {
		t.Fatalf("competing start = %d, want 409", status)
	}
	second.Jar.SetCookies(u, []*http.Cookie{{
		Name:  desktopCookieName,
		Value: cookie.Value,
		Path:  desktopCookiePath,
	}})
	resp = request(t, second, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("desktop cookie from another session = %d, want 401", resp.StatusCode)
	}
	resp = request(t, second, http.MethodPost, srv.URL+"/api/desktop/stop", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrfFor(t, second, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("non-owner stop = %d, want 204", resp.StatusCode)
	}
	agent.mu.Lock()
	if agent.stops != 0 {
		t.Fatalf("non-owner stop closed the agent session")
	}
	agent.mu.Unlock()

	resp = request(t, client, http.MethodPost, srv.URL+"/api/desktop/stop", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("stop = %d, want 204", resp.StatusCode)
	}
	agent.mu.Lock()
	stops := agent.stops
	agent.mu.Unlock()
	if stops != 1 {
		t.Fatalf("agent stops = %d, want 1", stops)
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("asset after stop = %d, want 401", resp.StatusCode)
	}
}

func copyControlCookies(t *testing.T, client *http.Client, baseURL string) []*http.Cookie {
	t.Helper()
	u, _ := url.Parse(baseURL)
	var out []*http.Cookie
	for _, cookie := range client.Jar.Cookies(u) {
		if cookie.Name == sessionCookieName || cookie.Name == csrfCookieName {
			out = append(out, &http.Cookie{Name: cookie.Name, Value: cookie.Value, Path: "/"})
		}
	}
	if len(out) != 2 {
		t.Fatalf("control cookies = %d, want session and csrf", len(out))
	}
	return out
}

func TestDesktopWebSocketAuthorizationAndProxy(t *testing.T) {
	srv, _, _ := startDesktopTestServer(t, nil)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	if status, body, _ := desktopStart(t, client, srv.URL); status != http.StatusOK {
		t.Fatalf("start = %d %s", status, body)
	}

	cookieHeader := websocketCookieHeader(t, client, srv.URL)
	status, response := rawWebSocket(t, srv.URL, cookieHeader, "https://evil.example", "/desktop/vnc/websockify")
	if status != http.StatusForbidden {
		t.Fatalf("cross-origin websocket = %d %s, want 403", status, response)
	}
	status, response = rawWebSocket(t, srv.URL, cookieHeader, "", "/desktop/vnc/websockify")
	if status != http.StatusForbidden {
		t.Fatalf("websocket without Origin = %d %s, want 403", status, response)
	}

	status, response = rawWebSocket(t, srv.URL, cookieHeader, srv.URL, "/desktop/vnc/websockify")
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("websocket = %d %s, want 101", status, response)
	}
	if !strings.Contains(response, "desktop-ready") {
		t.Fatalf("websocket payload = %q", response)
	}
}

func websocketCookieHeader(t *testing.T, client *http.Client, baseURL string) string {
	t.Helper()
	u, _ := url.Parse(baseURL + "/desktop/vnc/websockify")
	var parts []string
	for _, cookie := range client.Jar.Cookies(u) {
		parts = append(parts, cookie.Name+"="+cookie.Value)
	}
	if len(parts) == 0 {
		t.Fatal("websocket cookies missing")
	}
	return strings.Join(parts, "; ")
}

func rawWebSocket(t *testing.T, baseURL, cookies, origin, path string) (int, string) {
	t.Helper()
	u, err := url.Parse(baseURL)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp", u.Host, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	req := "GET " + path + " HTTP/1.1\r\n" +
		"Host: " + u.Host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n" +
		"Cookie: " + cookies + "\r\n"
	if origin != "" {
		req += "Origin: " + origin + "\r\n"
	}
	req += "\r\n"
	if _, err := io.WriteString(conn, req); err != nil {
		t.Fatal(err)
	}

	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	fields := strings.Fields(statusLine)
	if len(fields) < 2 {
		t.Fatalf("bad status line %q", statusLine)
	}
	status := atoiSafe(fields[1])
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	if status != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(io.LimitReader(br, 512))
		return status, string(body)
	}
	header := make([]byte, 2)
	if _, err := io.ReadFull(br, header); err != nil {
		t.Fatal(err)
	}
	length := int(header[1] & 0x7f)
	payload := make([]byte, length)
	if _, err := io.ReadFull(br, payload); err != nil {
		t.Fatal(err)
	}
	return status, string(payload)
}

func atoiSafe(s string) int {
	n := 0
	for _, r := range s {
		if r < '0' || r > '9' {
			return 0
		}
		n = n*10 + int(r-'0')
	}
	return n
}

func TestDesktopStaleUnattachedSessionIsReplaced(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, func(cfg *Config) {
		cfg.DesktopAttachGrace = 40 * time.Millisecond
	})
	first := newClient()
	login(t, first, srv.URL, "test-control-token-123456")
	if status, body, _ := desktopStart(t, first, srv.URL); status != http.StatusOK {
		t.Fatalf("first start = %d %s", status, body)
	}

	// Inside the grace window a competing start is still rejected.
	second := newClient()
	login(t, second, srv.URL, "test-control-token-123456")
	if status, _, _ := desktopStart(t, second, srv.URL); status != http.StatusConflict {
		t.Fatalf("immediate competing start = %d, want 409", status)
	}

	// Once the first session is old enough and still unattached, a new start
	// replaces it instead of locking the desktop until the full TTL.
	time.Sleep(80 * time.Millisecond)
	if status, body, _ := desktopStart(t, second, srv.URL); status != http.StatusOK {
		t.Fatalf("replacement start = %d %s, want 200", status, body)
	}
	agent.mu.Lock()
	stops, starts := agent.stops, agent.starts
	agent.mu.Unlock()
	if stops != 1 {
		t.Fatalf("abandoned session stops = %d, want 1", stops)
	}
	if starts != 2 {
		t.Fatalf("agent starts = %d, want 2", starts)
	}

	resp := request(t, first, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old session asset after replacement = %d, want 401", resp.StatusCode)
	}
	resp = request(t, second, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("new session asset after replacement = %d, want 200", resp.StatusCode)
	}
}

func TestDesktopAttachedSessionIsNotStale(t *testing.T) {
	auth := newDesktopAuthorizer()
	expires := time.Now().Add(time.Minute)
	if _, err := auth.issue("session", expires, func(string) {}); err != nil {
		t.Fatal(err)
	}
	auth.mu.Lock()
	for _, entry := range auth.entries {
		entry.attached = true
		entry.started = time.Now().Add(-time.Hour)
	}
	auth.mu.Unlock()
	if token, ok := auth.takeStale(time.Now(), time.Second); ok || token != "" {
		t.Fatalf("attached session was taken as stale: %q", token)
	}
	auth.mu.Lock()
	defer auth.mu.Unlock()
	if len(auth.entries) != 1 {
		t.Fatalf("attached authorization entries = %d, want 1", len(auth.entries))
	}
}

func TestDesktopLogoutRevokesViewer(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, nil)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	if status, _, _ := desktopStart(t, client, srv.URL); status != http.StatusOK {
		t.Fatalf("start = %d", status)
	}
	oldCookies := websocketCookieHeader(t, client, srv.URL)
	resp := request(t, client, http.MethodDelete, srv.URL+"/api/session", "", map[string]string{
		"Origin": srv.URL, "X-Control-CSRF": csrfFor(t, client, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d", resp.StatusCode)
	}
	status, _ := rawWebSocket(t, srv.URL, oldCookies, srv.URL, "/desktop/vnc/websockify")
	if status != http.StatusUnauthorized {
		t.Fatalf("replayed viewer cookies after logout = %d", status)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.stops != 1 {
		t.Fatalf("logout issued %d stops, want 1", agent.stops)
	}
}

func TestDesktopAuthorizationExpires(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, func(cfg *Config) {
		cfg.DesktopTTL = 150 * time.Millisecond
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	if status, body, _ := desktopStart(t, client, srv.URL); status != http.StatusOK {
		t.Fatalf("start = %d %s", status, body)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		resp := request(t, client, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
		resp.Body.Close()
		if resp.StatusCode == http.StatusUnauthorized {
			agent.mu.Lock()
			stops := agent.stops
			agent.mu.Unlock()
			if stops == 0 {
				// The timer callback may be a few milliseconds behind the
				// authorization check.
				time.Sleep(50 * time.Millisecond)
				agent.mu.Lock()
				stops = agent.stops
				agent.mu.Unlock()
			}
			if stops == 0 {
				t.Fatal("expired desktop session did not close the agent session")
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("desktop authorization did not expire")
}

func TestDesktopInvalidAgentResponse(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, nil)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")

	agent.mu.Lock()
	agent.password = ""
	agent.mu.Unlock()
	status, body, _ := desktopStart(t, client, srv.URL)
	if status != http.StatusBadGateway {
		t.Fatalf("empty password = %d %s, want 502", status, body)
	}
	if strings.Contains(body, "password") || strings.Contains(body, "test-vnc") {
		t.Fatalf("start error leaked password detail: %s", body)
	}

	agent.mu.Lock()
	agent.password = "test-vnc-password"
	agent.expiresAt = time.Now().Add(-time.Minute)
	agent.mu.Unlock()
	status, body, _ = desktopStart(t, client, srv.URL)
	if status != http.StatusBadGateway {
		t.Fatalf("expired agent session = %d %s, want 502", status, body)
	}
}

func TestLifecycleClientDesktop(t *testing.T) {
	socket, agent := startFakeDesktopAgent(t, "desktop-client-token-123456")
	client := newLifecycleClient(socket, "desktop-client-token-123456")
	ctx := context.Background()

	session, err := client.StartDesktop(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if session.Password != agent.password {
		t.Fatalf("password = %q", session.Password)
	}
	if !session.ExpiresAt.After(time.Now()) {
		t.Fatalf("expiry = %s", session.ExpiresAt)
	}
	if err := client.StopDesktop(ctx); err != nil {
		t.Fatal(err)
	}

	wrong := newLifecycleClient(socket, "wrong-desktop-token-1234567")
	if _, err := wrong.StartDesktop(ctx); err == nil {
		t.Fatal("agent accepted a wrong token")
	} else {
		var httpErr *lifecycleHTTPError
		if !errors.As(err, &httpErr) || httpErr.Status != http.StatusUnauthorized {
			t.Fatalf("wrong token error = %v", err)
		}
	}
}

func TestDesktopStopRetriesTransientFailure(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, nil)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	if status, _, _ := desktopStart(t, client, srv.URL); status != 200 {
		t.Fatal(status)
	}
	agent.mu.Lock()
	agent.failStopOnce = true
	agent.mu.Unlock()
	resp := request(t, client, http.MethodPost, srv.URL+"/api/desktop/stop", "", map[string]string{
		"Origin": srv.URL, "X-Control-CSRF": csrfFor(t, client, srv.URL),
	})
	resp.Body.Close()
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if resp.StatusCode != 204 || agent.stops != 2 {
		t.Fatalf("status %d after %d attempts", resp.StatusCode, agent.stops)
	}
}
