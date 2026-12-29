package control

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"audiostream/internal/provider"
)

const pairingTestOrigin = "https://control.example"

func newPairingTestServer(t *testing.T, mutate func(*Config), logBuffer *bytes.Buffer) (*httptest.Server, *provider.Mock, *Config) {
	t.Helper()
	cfg := testConfig()
	cfg.AllowedOrigin = pairingTestOrigin
	cfg.PairLimit = 100
	cfg.PairExchangeLimit = 100
	if mutate != nil {
		mutate(cfg)
	}
	mock := provider.NewMock()
	streams := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/ogg; codecs=opus")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OggS"))
	})
	var logger *slog.Logger
	if logBuffer != nil {
		logger = slog.New(slog.NewTextHandler(logBuffer, &slog.HandlerOptions{Level: slog.LevelDebug}))
	} else {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	api, err := New(Deps{
		Config:   cfg,
		Provider: mock,
		Streams:  streams,
		Logger:   logger,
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

func newPairingTestServerTLS(t *testing.T, mutate func(*Config)) (*httptest.Server, *provider.Mock, *Config) {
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
	srv := httptest.NewTLSServer(api.Handler())
	t.Cleanup(srv.Close)
	t.Cleanup(api.Close)
	return srv, mock, cfg
}

func newTLSClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{
		Jar:       jar,
		Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}, //nolint:gosec // test-only loopback certificate
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func loginWithOrigin(t *testing.T, client *http.Client, baseURL, token, origin string) {
	t.Helper()
	form := url.Values{"token": {token}}
	resp := request(t, client, http.MethodPost, baseURL+"/api/session", form.Encode(), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
		"Origin":       origin,
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("login with origin %q status = %d %s, want 303", origin, resp.StatusCode, body)
	}
	if !hasSessionCookie(client, baseURL) {
		t.Fatal("login did not set a session cookie")
	}
}

type pairGrantResponse struct {
	ID         string `json:"id"`
	Grant      string `json:"grant"`
	Origin     string `json:"origin"`
	Payload    string `json:"payload"`
	ExpiresAt  string `json:"expiresAt"`
	TTLSeconds int    `json:"ttlSeconds"`
}

func createPairGrant(t *testing.T, client *http.Client, baseURL, origin string) pairGrantResponse {
	t.Helper()
	resp := request(t, client, http.MethodPost, baseURL+"/api/pair/grants", "{}", map[string]string{
		"Content-Type":   "application/json",
		"Origin":         origin,
		"X-Control-CSRF": csrfFor(t, client, baseURL),
	})
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create pair grant = %d %s, want 200", resp.StatusCode, body)
	}
	var grant pairGrantResponse
	if err := json.Unmarshal(body, &grant); err != nil {
		t.Fatalf("decode grant: %v (%s)", err, body)
	}
	return grant
}

type exchangeResult struct {
	client *http.Client
	status int
	body   []byte
	header http.Header
}

func performExchange(baseURL, origin, grant, label string) exchangeResult {
	client := newClient()
	payload, _ := json.Marshal(map[string]string{"grant": grant, "label": label})
	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/pair/exchange", bytes.NewReader(payload))
	if err != nil {
		return exchangeResult{client: client, status: 0, body: []byte(err.Error())}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", origin)
	resp, err := client.Do(req)
	if err != nil {
		return exchangeResult{client: client, status: 0, body: []byte(err.Error())}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return exchangeResult{client: client, status: resp.StatusCode, body: body, header: resp.Header.Clone()}
}

func exchangePairing(t *testing.T, baseURL, origin, grant, label string) exchangeResult {
	t.Helper()
	res := performExchange(baseURL, origin, grant, label)
	if res.status != http.StatusOK {
		t.Fatalf("pair exchange = %d %s, want 200", res.status, res.body)
	}
	if !hasSessionCookie(res.client, baseURL) {
		t.Fatal("pair exchange did not set a session cookie")
	}
	return res
}

func sessionInfo(t *testing.T, client *http.Client, baseURL, origin string) sessionPayload {
	t.Helper()
	resp := request(t, client, http.MethodGet, baseURL+"/api/session", "", map[string]string{"Origin": origin})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET /api/session = %d %s", resp.StatusCode, body)
	}
	var info sessionPayload
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	return info
}

func grantStatus(t *testing.T, client *http.Client, baseURL, origin, id string) (string, string) {
	t.Helper()
	resp := request(t, client, http.MethodGet, baseURL+"/api/pair/grants/"+id, "", map[string]string{"Origin": origin})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("grant status = %d %s", resp.StatusCode, body)
	}
	var payload struct {
		State         string `json:"state"`
		PairedSession *struct {
			ID    string `json:"id"`
			Label string `json:"label"`
		} `json:"pairedSession"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	pairedID := ""
	if payload.PairedSession != nil {
		pairedID = payload.PairedSession.ID
	}
	return payload.State, pairedID
}

func TestPairingGrantExchangeLifecycleAndPrivilegeBoundary(t *testing.T) {
	srv, _, _ := newPairingTestServer(t, nil, nil)
	primary := newClient()
	loginWithOrigin(t, primary, srv.URL, "test-control-token-123456", pairingTestOrigin)

	primaryInfo := sessionInfo(t, primary, srv.URL, pairingTestOrigin)
	if primaryInfo.Role != sessionRolePrimary || !primaryInfo.Capabilities.Desktop || !primaryInfo.Capabilities.Pairing {
		t.Fatalf("primary session info = %+v", primaryInfo)
	}

	grant := createPairGrant(t, primary, srv.URL, pairingTestOrigin)
	if len(grant.Grant) != 32 || !validGrantID(grant.ID) || grant.Origin != pairingTestOrigin {
		t.Fatalf("unexpected grant response = %+v", grant)
	}
	if !strings.HasPrefix(grant.Payload, "remoteaudio-pair:v1:") {
		t.Fatalf("payload = %q", grant.Payload)
	}
	if state, _ := grantStatus(t, primary, srv.URL, pairingTestOrigin, grant.ID); state != "pending" {
		t.Fatalf("initial grant state = %q, want pending", state)
	}

	// Manual entry may include visual grouping and lowercase characters.
	manual := strings.ToLower(formatPairingGrant(grant.Grant))
	paired := exchangePairing(t, srv.URL, pairingTestOrigin, manual, "Pixel test")
	var exchangePayload sessionPayload
	if err := json.Unmarshal(paired.body, &exchangePayload); err != nil {
		t.Fatalf("decode exchange response: %v (%s)", err, paired.body)
	}
	if exchangePayload.Role != sessionRolePaired || exchangePayload.Label != "Pixel test" {
		t.Fatalf("exchange response = %+v", exchangePayload)
	}
	if exchangePayload.Capabilities.Desktop || exchangePayload.Capabilities.Pairing ||
		exchangePayload.Capabilities.Sessions || exchangePayload.Capabilities.LoginQR ||
		exchangePayload.Capabilities.LifecycleStop || !exchangePayload.Capabilities.Playback {
		t.Fatalf("paired capabilities = %+v", exchangePayload.Capabilities)
	}
	state, pairedID := grantStatus(t, primary, srv.URL, pairingTestOrigin, grant.ID)
	if state != "exchanged" || pairedID != exchangePayload.ID {
		t.Fatalf("grant status after exchange = %q %q, want exchanged %q", state, pairedID, exchangePayload.ID)
	}
	pairedInfo := sessionInfo(t, paired.client, srv.URL, pairingTestOrigin)
	if pairedInfo.Role != sessionRolePaired || pairedInfo.ID == primaryInfo.ID {
		t.Fatalf("paired session info = %+v", pairedInfo)
	}

	// A paired credential can control playback and read state.
	resp := request(t, paired.client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("paired state = %d", resp.StatusCode)
	}
	resp = request(t, paired.client, http.MethodPost, srv.URL+"/api/play", "{}", map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, paired.client, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("paired play = %d", resp.StatusCode)
	}

	// Sensitive desktop, login QR, pairing, session management, diagnostics and
	// lifecycle stop stay primary-only.
	pairedCSRF := csrfFor(t, paired.client, srv.URL)
	privilegedReads := []string{
		"/api/sessions",
		"/api/pair/grants/" + grant.ID,
		"/api/login/qr",
		"/api/status",
		"/desktop",
		"/desktop/vnc/core/rfb.js",
	}
	for _, path := range privilegedReads {
		resp := request(t, paired.client, http.MethodGet, srv.URL+path, "", map[string]string{"Origin": pairingTestOrigin})
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("paired GET %s = %d, want 403", path, resp.StatusCode)
		}
	}
	privilegedMutations := []struct{ path, body string }{
		{"/api/pair/grants", "{}"},
		{"/api/pair/grants/revoke", fmt.Sprintf(`{"id":%q}`, grant.ID)},
		{"/api/sessions/revoke", fmt.Sprintf(`{"id":%q}`, primaryInfo.ID)},
		{"/api/desktop/start", "{}"},
		{"/api/desktop/stop", "{}"},
		{"/api/lifecycle/stop", "{}"},
	}
	for _, tc := range privilegedMutations {
		resp := request(t, paired.client, http.MethodPost, srv.URL+tc.path, tc.body, map[string]string{
			"Content-Type":   "application/json",
			"Origin":         pairingTestOrigin,
			"X-Control-CSRF": pairedCSRF,
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("paired POST %s = %d, want 403", tc.path, resp.StatusCode)
		}
	}
	// Starting Spotify is allowed for a paired playback client, but no lifecycle
	// agent is configured in this test, so it must fail as unavailable (not 403).
	resp = request(t, paired.client, http.MethodPost, srv.URL+"/api/lifecycle/start", "{}", map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": pairedCSRF,
	})
	resp.Body.Close()
	if resp.StatusCode == http.StatusForbidden {
		t.Fatal("paired lifecycle start was incorrectly treated as admin-only")
	}

	// Primary lists both credentials and can revoke the paired device.
	resp = request(t, primary, http.MethodGet, srv.URL+"/api/sessions", "", map[string]string{"Origin": pairingTestOrigin})
	var list struct {
		Sessions []sessionPayload `json:"sessions"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if len(list.Sessions) != 2 {
		t.Fatalf("sessions = %+v, want 2", list.Sessions)
	}
	revokeBody := fmt.Sprintf(`{"id":%q}`, pairedInfo.ID)
	resp = request(t, primary, http.MethodPost, srv.URL+"/api/sessions/revoke", revokeBody, map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, primary, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke paired session = %d", resp.StatusCode)
	}
	resp = request(t, paired.client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked paired state = %d, want 401", resp.StatusCode)
	}
	resp = request(t, paired.client, http.MethodPost, srv.URL+"/api/play", "{}", map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": pairedCSRF,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked paired play = %d, want 401", resp.StatusCode)
	}
}

func TestPairingGrantSingleUseAndConcurrency(t *testing.T) {
	srv, _, _ := newPairingTestServer(t, nil, nil)
	primary := newClient()
	loginWithOrigin(t, primary, srv.URL, "test-control-token-123456", pairingTestOrigin)
	grant := createPairGrant(t, primary, srv.URL, pairingTestOrigin)

	const attempts = 16
	results := make(chan exchangeResult, attempts)
	var wg sync.WaitGroup
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results <- performExchange(srv.URL, pairingTestOrigin, grant.Grant, fmt.Sprintf("Device %d", i))
		}(i)
	}
	wg.Wait()
	close(results)
	successes := 0
	used := 0
	for result := range results {
		switch result.status {
		case http.StatusOK:
			successes++
		case http.StatusConflict:
			used++
		default:
			t.Errorf("concurrent exchange = %d %s", result.status, result.body)
		}
	}
	if successes != 1 || used != attempts-1 {
		t.Fatalf("concurrent exchange successes=%d used=%d, want 1 and %d", successes, used, attempts-1)
	}
	// A later replay is also rejected.
	replay := performExchange(srv.URL, pairingTestOrigin, grant.Grant, "Replay")
	if replay.status != http.StatusConflict {
		t.Fatalf("replayed grant = %d %s, want 409", replay.status, replay.body)
	}
	resp := request(t, primary, http.MethodGet, srv.URL+"/api/sessions", "", map[string]string{"Origin": pairingTestOrigin})
	var list struct {
		Sessions []sessionPayload `json:"sessions"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	pairedCount := 0
	for _, session := range list.Sessions {
		if session.Role == sessionRolePaired {
			pairedCount++
		}
	}
	if pairedCount != 1 {
		t.Fatalf("paired sessions after concurrent exchange = %d, want 1", pairedCount)
	}
}

func TestPairingGrantExpiryReplacementAndRevocation(t *testing.T) {
	srv, _, _ := newPairingTestServer(t, func(cfg *Config) {
		cfg.PairGrantTTL = 60 * time.Millisecond
	}, nil)
	primary := newClient()
	loginWithOrigin(t, primary, srv.URL, "test-control-token-123456", pairingTestOrigin)

	expiring := createPairGrant(t, primary, srv.URL, pairingTestOrigin)
	time.Sleep(100 * time.Millisecond)
	if state, _ := grantStatus(t, primary, srv.URL, pairingTestOrigin, expiring.ID); state != "expired" {
		t.Fatalf("expired grant status = %q, want expired", state)
	}
	result := performExchange(srv.URL, pairingTestOrigin, expiring.Grant, "Expired")
	if result.status != http.StatusGone {
		t.Fatalf("expired exchange = %d %s, want 410", result.status, result.body)
	}

	// A new grant replaces the creator's previous pending grant.
	first := createPairGrant(t, primary, srv.URL, pairingTestOrigin)
	second := createPairGrant(t, primary, srv.URL, pairingTestOrigin)
	replaced := performExchange(srv.URL, pairingTestOrigin, first.Grant, "Old")
	if replaced.status != http.StatusNotFound {
		t.Fatalf("replaced grant exchange = %d %s, want 404", replaced.status, replaced.body)
	}
	// Explicitly revoking a pending grant invalidates it before expiry.
	resp := request(t, primary, http.MethodPost, srv.URL+"/api/pair/grants/revoke", fmt.Sprintf(`{"id":%q}`, second.ID), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, primary, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke grant = %d, want 204", resp.StatusCode)
	}
	revoked := performExchange(srv.URL, pairingTestOrigin, second.Grant, "Revoked")
	if revoked.status != http.StatusNotFound {
		t.Fatalf("revoked grant exchange = %d %s, want 404", revoked.status, revoked.body)
	}
	resp = request(t, primary, http.MethodGet, srv.URL+"/api/pair/grants/"+second.ID, "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("revoked grant status = %d, want 404", resp.StatusCode)
	}
}

func TestPairingOriginMalformedAndRateLimits(t *testing.T) {
	srv, _, _ := newPairingTestServer(t, func(cfg *Config) {
		cfg.AllowedOrigin = ""
		cfg.PairLimit = 2
		cfg.PairExchangeLimit = 2
	}, nil)
	primary := newClient()
	login(t, primary, srv.URL, "test-control-token-123456")

	// Plain HTTP (no configured HTTPS origin) refuses to mint a QR grant.
	resp := request(t, primary, http.MethodPost, srv.URL+"/api/pair/grants", "{}", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrfFor(t, primary, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("HTTP grant create = %d, want 409", resp.StatusCode)
	}

	// A TLS test origin is required for a successful grant.
	secureSrv, _, _ := newPairingTestServerTLS(t, func(cfg *Config) {
		cfg.AllowedOrigin = ""
		cfg.PairLimit = 2
		cfg.PairExchangeLimit = 3
	})
	secureClient := newTLSClient(t)
	loginWithOrigin(t, secureClient, secureSrv.URL, "test-control-token-123456", secureSrv.URL)
	g1 := createPairGrant(t, secureClient, secureSrv.URL, secureSrv.URL)
	if g1.Origin != secureSrv.URL {
		t.Fatalf("TLS origin = %q, want %q", g1.Origin, secureSrv.URL)
	}
	_ = createPairGrant(t, secureClient, secureSrv.URL, secureSrv.URL)
	resp = request(t, secureClient, http.MethodPost, secureSrv.URL+"/api/pair/grants", "{}", map[string]string{
		"Content-Type":   "application/json",
		"Origin":         secureSrv.URL,
		"X-Control-CSRF": csrfFor(t, secureClient, secureSrv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") != "1" {
		t.Fatalf("pair grant rate limit = %d Retry-After=%q", resp.StatusCode, resp.Header.Get("Retry-After"))
	}

	// Exchange rejects cross-origin, malformed/missing codes, and rate limits.
	secureExchange := newTLSClient(t)
	postExchange := func(client *http.Client, origin, body string) *http.Response {
		req, err := http.NewRequest(http.MethodPost, secureSrv.URL+"/api/pair/exchange", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	resp = postExchange(secureExchange, "https://evil.example", fmt.Sprintf(`{"grant":%q}`, g1.Grant))
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin exchange = %d, want 403", resp.StatusCode)
	}
	resp = postExchange(secureExchange, secureSrv.URL, `{"grant":`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed exchange = %d, want 400", resp.StatusCode)
	}
	resp = postExchange(secureExchange, secureSrv.URL, `{}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing grant exchange = %d, want 400", resp.StatusCode)
	}
	resp = postExchange(secureExchange, secureSrv.URL, `{"grant":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown grant exchange = %d, want 404", resp.StatusCode)
	}
	// The invalid attempts consumed the exchange rate limit; the next valid
	// attempt is rate limited instead of allowing unlimited guessing.
	resp = postExchange(secureExchange, secureSrv.URL, fmt.Sprintf(`{"grant":%q}`, g1.Grant))
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("exchange rate limit = %d, want 429", resp.StatusCode)
	}
}

func TestSessionsPersistInIsolatedStateAndRevokeAcrossRestart(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "control-state")
	stateFile := filepath.Join(stateDir, "sessions.json")
	cfg := testConfig()
	cfg.AllowedOrigin = pairingTestOrigin
	cfg.PairLimit = 20
	cfg.PairExchangeLimit = 20
	cfg.StateFile = stateFile
	cfg.PairedSessionTTL = time.Hour
	makeServer := func() (*httptest.Server, *Server) {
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
		return httptest.NewServer(api.Handler()), api
	}
	srv1, api1 := makeServer()
	primaryA := newClient()
	primaryB := newClient()
	loginWithOrigin(t, primaryA, srv1.URL, "test-control-token-123456", pairingTestOrigin)
	loginWithOrigin(t, primaryB, srv1.URL, "test-control-token-123456", pairingTestOrigin)
	grant := createPairGrant(t, primaryA, srv1.URL, pairingTestOrigin)
	paired := exchangePairing(t, srv1.URL, pairingTestOrigin, grant.Grant, "Android persist test")
	infoA := sessionInfo(t, primaryA, srv1.URL, pairingTestOrigin)
	loginWithOriginInfo := sessionInfo(t, primaryB, srv1.URL, pairingTestOrigin)
	if loginWithOriginInfo.Role != sessionRolePrimary || loginWithOriginInfo.ID == infoA.ID {
		t.Fatalf("primary B info = %+v", loginWithOriginInfo)
	}
	infoP := sessionInfo(t, paired.client, srv1.URL, pairingTestOrigin)

	// State is isolated from Spotify/shared bridge and stores no cookie/CSRF
	// bearer value. Permissions are private to the control service user.
	st, err := os.Stat(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("state file mode = %o, want 600", st.Mode().Perm())
	}
	data, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte("test-control-token-123456")) {
		t.Fatal("state file leaked the control token")
	}
	for _, session := range []struct {
		name   string
		client *http.Client
	}{{"primaryA", primaryA}, {"primaryB", primaryB}, {"paired", paired.client}} {
		u, _ := url.Parse(srv1.URL)
		for _, cookie := range session.client.Jar.Cookies(u) {
			if cookie.Name == sessionCookieName || cookie.Name == csrfCookieName {
				if bytes.Contains(data, []byte(cookie.Value)) {
					t.Fatalf("state file leaked %s cookie %s", session.name, cookie.Name)
				}
			}
		}
	}

	// Revoking primary A from primary B invalidates A's session while leaving
	// B and the paired device alive.
	resp := request(t, primaryB, http.MethodPost, srv1.URL+"/api/sessions/revoke", fmt.Sprintf(`{"id":%q}`, infoA.ID), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, primaryB, srv1.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke primary A = %d", resp.StatusCode)
	}
	resp = request(t, primaryA, http.MethodGet, srv1.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked primary A state = %d, want 401", resp.StatusCode)
	}

	// Grants are intentionally volatile (not persisted); after restart the
	// pending grant is unknown, while valid sessions remain usable and revoked
	// sessions remain revoked.
	pendingGrant := createPairGrant(t, primaryB, srv1.URL, pairingTestOrigin)
	srv1.Close()
	api1.Close()

	srv2, api2 := makeServer()
	defer srv2.Close()
	defer api2.Close()
	resp = request(t, primaryB, http.MethodGet, srv2.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("primary B after restart = %d, want 200", resp.StatusCode)
	}
	resp = request(t, paired.client, http.MethodGet, srv2.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("paired session after restart = %d, want 200", resp.StatusCode)
	}
	resp = request(t, primaryA, http.MethodGet, srv2.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked primary A after restart = %d, want 401", resp.StatusCode)
	}
	afterRestart := performExchange(srv2.URL, pairingTestOrigin, pendingGrant.Grant, "Old grant")
	if afterRestart.status != http.StatusNotFound {
		t.Fatalf("grant persisted across restart = %d %s, want 404", afterRestart.status, afterRestart.body)
	}
	// Stop B with a fresh session? B's cookie is still valid, so revoke paired P.
	resp = request(t, primaryB, http.MethodPost, srv2.URL+"/api/sessions/revoke", fmt.Sprintf(`{"id":%q}`, infoP.ID), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, primaryB, srv2.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke paired after restart = %d", resp.StatusCode)
	}
	resp = request(t, paired.client, http.MethodGet, srv2.URL+"/api/state", "", map[string]string{"Origin": pairingTestOrigin})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked paired after restart = %d, want 401", resp.StatusCode)
	}
}

func TestSessionRevocationFailsClosedWhenPersistenceFails(t *testing.T) {
	root := t.TempDir()
	statePath := filepath.Join(root, "state", "sessions.json")
	store, err := newSessionStore(statePath, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	record, err := store.createSession(sessionRolePaired, "Test phone", time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	blocker := filepath.Join(root, "not-a-directory")
	if err := os.WriteFile(blocker, []byte("block"), 0o600); err != nil {
		t.Fatal(err)
	}
	store.mu.Lock()
	store.path = filepath.Join(blocker, "sessions.json")
	store.mu.Unlock()

	revoked, err := store.revoke(record.ID)
	if err == nil || revoked {
		t.Fatalf("revoke = %v, %v; want persistence error and no reported revocation", revoked, err)
	}
	if _, ok := store.get(record.ID); !ok {
		t.Fatal("session was removed from memory despite failed persistence")
	}

	store.mu.Lock()
	store.path = statePath
	store.mu.Unlock()
	reloaded, err := newSessionStore(statePath, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := reloaded.get(record.ID); !ok {
		t.Fatal("session was unexpectedly absent from durable state after failed revocation")
	}
}

func TestPairingAndSessionsNeverLogSecrets(t *testing.T) {
	var logs bytes.Buffer
	srv, _, _ := newPairingTestServer(t, nil, &logs)
	primary := newClient()
	loginWithOrigin(t, primary, srv.URL, "test-control-token-123456", pairingTestOrigin)
	grant := createPairGrant(t, primary, srv.URL, pairingTestOrigin)
	paired := exchangePairing(t, srv.URL, pairingTestOrigin, grant.Grant, "Log test")
	info := sessionInfo(t, paired.client, srv.URL, pairingTestOrigin)
	resp := request(t, primary, http.MethodPost, srv.URL+"/api/sessions/revoke", fmt.Sprintf(`{"id":%q}`, info.ID), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, primary, srv.URL),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke = %d", resp.StatusCode)
	}
	text := logs.String()
	secrets := []string{
		"test-control-token-123456",
		grant.Grant,
		formatPairingGrant(grant.Grant),
		grant.Payload,
		grant.ID,
	}
	for _, secret := range secrets {
		if strings.Contains(text, secret) {
			t.Fatalf("logs leaked secret %q:\n%s", secret, text)
		}
	}
	u, _ := url.Parse(srv.URL)
	for _, client := range []*http.Client{primary, paired.client} {
		for _, cookie := range client.Jar.Cookies(u) {
			if cookie.Value != "" && strings.Contains(text, cookie.Value) {
				t.Fatalf("logs leaked %s cookie value", cookie.Name)
			}
		}
	}
	if strings.Contains(text, "grant=") || strings.Contains(text, "code=") {
		t.Fatalf("logs appear to include secret query parameters:\n%s", text)
	}
}

func TestRevokingSessionClosesLiveEvents(t *testing.T) {
	srv, _, _ := newPairingTestServer(t, nil, nil)
	owner := newClient()
	admin := newClient()
	loginWithOrigin(t, owner, srv.URL, "test-control-token-123456", pairingTestOrigin)
	loginWithOrigin(t, admin, srv.URL, "test-control-token-123456", pairingTestOrigin)

	req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", pairingTestOrigin)
	req.Header.Set("Accept", "text/event-stream")
	resp, err := owner.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("events status = %d", resp.StatusCode)
	}
	reader := bufio.NewReader(resp.Body)
	line, err := reader.ReadString('\n')
	if err != nil || !strings.HasPrefix(line, "retry:") {
		t.Fatalf("events preamble = %q %v", line, err)
	}
	ownerInfo := sessionInfo(t, owner, srv.URL, pairingTestOrigin)
	revoke := request(t, admin, http.MethodPost, srv.URL+"/api/sessions/revoke", fmt.Sprintf(`{"id":%q}`, ownerInfo.ID), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         pairingTestOrigin,
		"X-Control-CSRF": csrfFor(t, admin, srv.URL),
	})
	revoke.Body.Close()
	if revoke.StatusCode != http.StatusOK {
		t.Fatalf("revoke = %d", revoke.StatusCode)
	}
	done := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, reader)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("closing revoked events stream: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("revoking the session did not close the live events stream")
	}
}

func TestRevokingSessionClosesTemporaryDesktop(t *testing.T) {
	srv, agent, _ := startDesktopTestServer(t, nil)
	owner := newClient()
	admin := newClient()
	login(t, owner, srv.URL, "test-control-token-123456")
	login(t, admin, srv.URL, "test-control-token-123456")
	if status, body, _ := desktopStart(t, owner, srv.URL); status != http.StatusOK {
		t.Fatalf("desktop start = %d %s", status, body)
	}
	ownerInfo := sessionInfo(t, owner, srv.URL, srv.URL)
	adminCSRF := csrfFor(t, admin, srv.URL)
	resp := request(t, admin, http.MethodPost, srv.URL+"/api/sessions/revoke", fmt.Sprintf(`{"id":%q}`, ownerInfo.ID), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": adminCSRF,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke owner session = %d", resp.StatusCode)
	}
	resp = request(t, owner, http.MethodGet, srv.URL+"/desktop/vnc/core/rfb.js", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked owner desktop asset = %d, want 401", resp.StatusCode)
	}
	agent.mu.Lock()
	stops := agent.stops
	agent.mu.Unlock()
	if stops != 1 {
		t.Fatalf("desktop agent stops after session revoke = %d, want 1", stops)
	}
	// The admin session remains usable.
	resp = request(t, admin, http.MethodGet, srv.URL+"/api/state", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin session after revoke = %d", resp.StatusCode)
	}
}
