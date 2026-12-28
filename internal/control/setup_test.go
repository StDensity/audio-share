package control

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"audiostream/internal/provider"
)

func managedTestConfig(t *testing.T) *Config {
	t.Helper()
	dir := t.TempDir()
	v := validEnv()
	delete(v, "CONTROL_TOKEN")
	v["CONTROL_TOKEN_FILE"] = filepath.Join(dir, "control-token")
	v["CONTROL_SETUP_FILE"] = filepath.Join(dir, "setup.json")
	v["CONTROL_STATE_FILE"] = filepath.Join(dir, "sessions.json")
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestLoadOrCreateSecretPersistsAndIsPrivate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "control-token")
	first, created, err := loadOrCreateSecret(path)
	if err != nil {
		t.Fatal(err)
	}
	if !created || len(first) != 64 {
		t.Fatalf("first = %q created=%v", first, created)
	}
	second, created, err := loadOrCreateSecret(path)
	if err != nil {
		t.Fatal(err)
	}
	if created || second != first {
		t.Fatalf("secret was regenerated: created=%v", created)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", info.Mode().Perm())
	}
	other, _, err := loadOrCreateSecret(filepath.Join(t.TempDir(), "other-token"))
	if err != nil {
		t.Fatal(err)
	}
	if other == first {
		t.Fatal("distinct paths must generate distinct secrets")
	}
}

func TestSetupClaimPersistsDiscoveryAndIsOneTime(t *testing.T) {
	cfg := managedTestConfig(t)
	mgr, err := newSetupManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !mgr.pending() || mgr.discoveryApproved() {
		t.Fatal("fresh managed setup should be pending and discovery disabled")
	}
	code := mgr.codeHint()
	if code == "" {
		t.Fatal("fresh setup should have a code")
	}
	if claimed, _, err := mgr.claim("0000-0000-0000-0000"); err != nil || claimed {
		t.Fatalf("wrong code claimed=%v err=%v", claimed, err)
	}
	if !mgr.pending() {
		t.Fatal("wrong code must not complete setup")
	}
	claimed, already, err := mgr.claim(code)
	if err != nil || !claimed || already {
		t.Fatalf("valid code claimed=%v already=%v err=%v", claimed, already, err)
	}
	if mgr.pending() || !mgr.discoveryApproved() {
		t.Fatal("claim should complete setup and approve discovery")
	}
	if claimed, already, err := mgr.claim(code); err != nil || claimed || !already {
		t.Fatalf("second claim claimed=%v already=%v err=%v", claimed, already, err)
	}
	restarted, err := newSetupManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if restarted.pending() || !restarted.discoveryApproved() || restarted.codeHint() != "" {
		t.Fatal("persisted setup should remain claimed after restart")
	}
	info, err := os.Stat(cfg.SetupFile)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("setup state mode = %o", info.Mode().Perm())
	}
}

func TestSetupCodeFormatting(t *testing.T) {
	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	code := formatSetupCode(hex.EncodeToString(raw))
	if !setupCodeMatches(code, strings.ToUpper(strings.ReplaceAll(code, "-", " "))) {
		t.Fatal("normalized setup code should match")
	}
	if setupCodeMatches(code, code[:len(code)-1]) {
		t.Fatal("truncated code must not match")
	}
}

func TestManagedSetupGateAndHTTPClaim(t *testing.T) {
	cfg := managedTestConfig(t)
	api, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(api.Close)
	if !api.setup.pending() {
		t.Fatal("managed server should require setup")
	}
	if api.discoveryApproved.Load() {
		t.Fatal("discovery must remain gated before claim")
	}
	if _, err := api.bridge.status(t.Context()); err != errBridgeUnavailable {
		t.Fatalf("unclaimed bridge status: %v", err)
	}
	code := api.setup.codeHint()
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	resp, err := client.Get(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.Request.URL.Path != "/setup" {
		t.Fatalf("fresh browser should redirect to /setup, got %s", resp.Request.URL.Path)
	}
	resp, err = client.Get(srv.URL + "/setup")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.Contains(string(body), "Enable discovery and continue") {
		t.Fatal("setup page missing acknowledgement form")
	}
	peer := newClient()
	login(t, peer, srv.URL, cfg.Token)
	var pending apiDiscoveryHome
	resp = getDiscoveryJSON(t, peer, srv.URL+"/api/home", &pending)
	if resp.StatusCode != http.StatusOK || pending.Available {
		t.Fatalf("unclaimed home status=%d, available=%v", resp.StatusCode, pending.Available)
	}
	postSetup := func(values url.Values) *http.Response {
		req, err := http.NewRequest(http.MethodPost, srv.URL+"/api/setup", strings.NewReader(values.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", srv.URL)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp
	}
	// Missing acknowledgement must not claim setup.
	_ = postSetup(url.Values{"code": {code}})
	if !api.setup.pending() || api.discoveryApproved.Load() {
		t.Fatal("setup must remain pending without acknowledgement")
	}
	resp = postSetup(url.Values{"code": {code}, "acknowledge": {"on"}})
	if resp.Request.URL.Path != "/" {
		t.Fatalf("successful claim should redirect to /, got %s", resp.Request.URL.Path)
	}
	if api.setup.pending() || !api.discoveryApproved.Load() {
		t.Fatal("claim should enable discovery")
	}
	var home apiDiscoveryHome
	getDiscoveryJSON(t, client, srv.URL+"/api/home", &home)
	if !home.Available {
		t.Fatalf("home unavailable after claim: %s", home.Error)
	}
	// A second claim is rejected and the setup code is gone.
	resp = postSetup(url.Values{"code": {code}, "acknowledge": {"on"}})
	if resp.Request.URL.Path != "/" && resp.Request.URL.Path != "/login" && resp.Request.URL.Path != "/setup" {
		t.Fatalf("post-claim setup POST should not re-claim, ended at %s", resp.Request.URL.Path)
	}
	if !api.setup.discoveryApproved() || api.setup.codeHint() != "" {
		t.Fatal("claimed setup must stay complete with no reusable code")
	}
}

func TestManagedSetupExplicitOptOut(t *testing.T) {
	dir := t.TempDir()
	v := validEnv()
	delete(v, "CONTROL_TOKEN")
	v["APP_ENV"] = "production"
	v["CONTROL_PROVIDER"] = ProviderMPRIS
	v["CONTROL_TOKEN_FILE"] = filepath.Join(dir, "token")
	v["CONTROL_STATE_FILE"] = filepath.Join(dir, "sessions.json")
	v["CONTROL_ALLOWED_HOSTS"] = "127.0.0.1:18090,localhost:18090"
	v["CONTROL_ORIGIN"] = "http://127.0.0.1:18090"
	v["CONTROL_COOKIE_SECURE"] = "false"
	v["DISCOVERY_APPROVED"] = "false"
	start := func() *Server {
		cfg, err := LoadConfig(env(v))
		if err != nil {
			t.Fatal(err)
		}
		api, err := New(Deps{Config: cfg, Provider: provider.NewMock(), Streams: http.NotFoundHandler(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(api.Close)
		return api
	}
	api := start()
	const origin = "http://localhost:18090"
	page := httptest.NewRecorder()
	api.Handler().ServeHTTP(page, httptest.NewRequest("GET", origin+"/setup", nil))
	if !strings.Contains(page.Body.String(), "Claim server") || strings.Contains(page.Body.String(), "acknowledge") {
		t.Fatal("opt-out should not request discovery approval")
	}
	for _, source := range []string{"http://localhost:18091", "https://localhost:18090", "http://other.example", origin} {
		req := httptest.NewRequest("POST", origin+"/api/setup", strings.NewReader("code="+api.setup.codeHint()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", source)
		w := httptest.NewRecorder()
		api.Handler().ServeHTTP(w, req)
		if source != origin && w.Code != 403 {
			t.Fatalf("origin %s returned %d", source, w.Code)
		}
		if source == origin && w.Code != 303 {
			t.Fatalf("localhost setup returned %d: %s", w.Code, w.Body.String())
		}
	}
	if api.setup.pending() || api.discoveryApproved.Load() {
		t.Fatal("expected claimed setup with discovery off")
	}
	restarted := start()
	if restarted.setup.pending() || restarted.discoveryApproved.Load() {
		t.Fatal("opt-out lost after restart")
	}
}
