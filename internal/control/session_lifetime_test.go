package control

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"audiostream/internal/provider"
)

func newLifetimeTestServer(t *testing.T, values map[string]string) (*httptest.Server, *Server, *Config) {
	t.Helper()
	cfg, err := LoadConfig(env(values))
	if err != nil {
		t.Fatal(err)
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
	return srv, api, cfg
}

func TestPrimaryLoginDefaultSessionLifetime(t *testing.T) {
	const want = 30 * 24 * time.Hour
	srv, _, cfg := newLifetimeTestServer(t, validEnv())
	if cfg.SessionTTL != want {
		t.Fatalf("default SESSION_TTL = %s, want %s", cfg.SessionTTL, want)
	}

	client := newClient()
	started := time.Now()
	form := url.Values{"token": {validEnv()["CONTROL_TOKEN"]}}
	resp := request(t, client, http.MethodPost, srv.URL+"/api/session", form.Encode(), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
		"Origin":       srv.URL,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("login status = %d, want 303", resp.StatusCode)
	}

	var sessionCookie *http.Cookie
	for _, cookie := range resp.Cookies() {
		if cookie.Name == sessionCookieName {
			sessionCookie = cookie
		}
	}
	if sessionCookie == nil {
		t.Fatal("login did not issue a session cookie")
	}
	if !sessionCookie.HttpOnly {
		t.Fatal("session cookie is not HttpOnly")
	}
	if sessionCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("session cookie SameSite = %v, want Strict", sessionCookie.SameSite)
	}
	if maxAge := time.Duration(sessionCookie.MaxAge) * time.Second; maxAge < want-2*time.Second || maxAge > want {
		t.Fatalf("session cookie Max-Age = %s, want about %s", maxAge, want)
	}
	if sessionCookie.Expires.Before(started.Add(want-5*time.Second)) || sessionCookie.Expires.After(started.Add(want+5*time.Second)) {
		t.Fatalf("session cookie Expires = %s, want about %s", sessionCookie.Expires, started.Add(want))
	}

	info := sessionInfo(t, client, srv.URL, srv.URL)
	if lifetime := info.ExpiresAt.Sub(info.CreatedAt); lifetime != want {
		t.Fatalf("primary session lifetime = %s, want %s", lifetime, want)
	}
}

func TestPrimaryAndPairedSessionSettingsStayIndependent(t *testing.T) {
	cases := []struct {
		name        string
		extraEnv    map[string]string
		wantPrimary time.Duration
		wantPaired  time.Duration
	}{
		{
			name:        "defaults",
			wantPrimary: 30 * 24 * time.Hour,
			wantPaired:  30 * 24 * time.Hour,
		},
		{
			name:        "shorter primary preserves paired default",
			extraEnv:    map[string]string{"SESSION_TTL": "12h"},
			wantPrimary: 12 * time.Hour,
			wantPaired:  30 * 24 * time.Hour,
		},
		{
			name: "independent explicit settings",
			extraEnv: map[string]string{
				"SESSION_TTL":        "48h",
				"CONTROL_PAIRED_TTL": "168h",
			},
			wantPrimary: 48 * time.Hour,
			wantPaired:  168 * time.Hour,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			values := validEnv()
			values["CONTROL_ORIGIN"] = pairingTestOrigin
			for key, value := range tc.extraEnv {
				values[key] = value
			}
			srv, _, cfg := newLifetimeTestServer(t, values)
			if cfg.SessionTTL != tc.wantPrimary {
				t.Fatalf("SESSION_TTL = %s, want %s", cfg.SessionTTL, tc.wantPrimary)
			}
			if cfg.PairedSessionTTL != tc.wantPaired {
				t.Fatalf("CONTROL_PAIRED_TTL = %s, want %s", cfg.PairedSessionTTL, tc.wantPaired)
			}

			primary := newClient()
			loginWithOrigin(t, primary, srv.URL, values["CONTROL_TOKEN"], pairingTestOrigin)
			primaryInfo := sessionInfo(t, primary, srv.URL, pairingTestOrigin)
			if lifetime := primaryInfo.ExpiresAt.Sub(primaryInfo.CreatedAt); lifetime != tc.wantPrimary {
				t.Fatalf("primary session lifetime = %s, want %s", lifetime, tc.wantPrimary)
			}

			grant := createPairGrant(t, primary, srv.URL, pairingTestOrigin)
			paired := exchangePairing(t, srv.URL, pairingTestOrigin, grant.Grant, "Lifetime test")
			var exchangePayload sessionPayload
			if err := json.Unmarshal(paired.body, &exchangePayload); err != nil {
				t.Fatalf("decode exchange response: %v", err)
			}
			if lifetime := exchangePayload.ExpiresAt.Sub(exchangePayload.CreatedAt); lifetime != tc.wantPaired {
				t.Fatalf("paired session lifetime = %s, want %s", lifetime, tc.wantPaired)
			}
		})
	}
}

func TestSessionExpiryIsFixedAndNotRenewed(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	store, err := newSessionStore("", func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	const ttl = 30 * 24 * time.Hour
	record, err := store.createSession(sessionRolePrimary, "Fixed expiry", ttl)
	if err != nil {
		t.Fatal(err)
	}
	originalExpiry := record.ExpiresAt
	if !originalExpiry.Equal(now.Add(ttl)) {
		t.Fatalf("initial expiry = %s, want %s", originalExpiry, now.Add(ttl))
	}

	// Using the session updates LastUsedAt but must never push ExpiresAt out.
	now = now.Add(29 * 24 * time.Hour)
	validated, ok := store.validate(record.ID, now)
	if !ok {
		t.Fatal("session rejected before its fixed expiry")
	}
	if !validated.ExpiresAt.Equal(originalExpiry) {
		t.Fatalf("expiry renewed to %s, want fixed %s", validated.ExpiresAt, originalExpiry)
	}
	if !validated.LastUsedAt.Equal(now) {
		t.Fatalf("LastUsedAt = %s, want %s", validated.LastUsedAt, now)
	}
	recorded, ok := store.get(record.ID)
	if !ok || !recorded.ExpiresAt.Equal(originalExpiry) {
		t.Fatalf("stored expiry changed to %s, want %s", recorded.ExpiresAt, originalExpiry)
	}

	now = originalExpiry.Add(-time.Second)
	if _, ok := store.validate(record.ID, now); !ok {
		t.Fatal("session rejected immediately before its fixed expiry")
	}
	now = originalExpiry
	if _, ok := store.validate(record.ID, now); ok {
		t.Fatal("session accepted at its fixed expiry")
	}
}

func TestAuthenticatorFixedExpiryIsNotRenewed(t *testing.T) {
	const token = "0123456789abcdef"
	start := time.Unix(2_000_000, 0)
	auth, err := newAuthenticator(token, 30*24*time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	auth.now = func() time.Time { return start }
	session, csrf, expires, err := auth.issue()
	if err != nil {
		t.Fatal(err)
	}
	if !expires.Equal(start.Add(30 * 24 * time.Hour)) {
		t.Fatalf("issued expiry = %s, want %s", expires, start.Add(30*24*time.Hour))
	}

	auth.now = func() time.Time { return start.Add(29 * 24 * time.Hour) }
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: session})
	principal, ok := auth.authenticate(req)
	if !ok {
		t.Fatal("session rejected before fixed expiry")
	}
	if !principal.Expires.Equal(expires) {
		t.Fatalf("authenticated expiry = %s, want fixed %s", principal.Expires, expires)
	}
	if principal.CSRF != csrf {
		t.Fatal("csrf changed after authentication")
	}
	if _, parsedExpires, ok := auth.parse(session); !ok || !parsedExpires.Equal(expires.Truncate(time.Second)) {
		t.Fatalf("cookie expiry = %s, want fixed %s", parsedExpires, expires.Truncate(time.Second))
	}

	auth.now = func() time.Time { return expires }
	if _, ok := auth.authenticate(req); ok {
		t.Fatal("session accepted at its fixed expiry")
	}
}

func TestExistingSessionKeepsOriginalExpiryAfterUpgrade(t *testing.T) {
	const token = "0123456789abcdef"
	stateFile := filepath.Join(t.TempDir(), "sessions.json")
	start := time.Now().UTC().Truncate(time.Second)

	// A session issued under the former 12-hour default before the upgrade.
	oldAuth, err := newAuthenticator(token, 12*time.Hour, false)
	if err != nil {
		t.Fatal(err)
	}
	oldAuth.now = func() time.Time { return start }
	store, err := newSessionStore(stateFile, func() time.Time { return oldAuth.now() })
	if err != nil {
		t.Fatal(err)
	}
	oldAuth.sessions = store
	session, csrf, expires, err := oldAuth.issueSession(sessionRolePrimary, "Android", oldAuth.ttl)
	if err != nil {
		t.Fatal(err)
	}

	values := validEnv()
	values["CONTROL_STATE_FILE"] = stateFile
	srv, api, cfg := newLifetimeTestServer(t, values)
	if cfg.SessionTTL != defaultPrimarySessionTTL {
		t.Fatalf("upgraded default SESSION_TTL = %s, want %s", cfg.SessionTTL, defaultPrimarySessionTTL)
	}

	client := newClient()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	client.Jar.SetCookies(u, []*http.Cookie{
		{Name: sessionCookieName, Value: session, Path: "/", Expires: expires, HttpOnly: true},
		{Name: csrfCookieName, Value: csrf, Path: "/"},
	})

	resp := request(t, client, http.MethodGet, srv.URL+"/api/session", "", map[string]string{"Origin": srv.URL})
	var info sessionPayload
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("existing session info status = %d, want 200", resp.StatusCode)
	}
	if !info.ExpiresAt.Equal(expires) {
		t.Fatalf("existing session expiry = %s, want original fixed %s", info.ExpiresAt, expires)
	}
	if lifetime := info.ExpiresAt.Sub(info.CreatedAt); lifetime != 12*time.Hour {
		t.Fatalf("existing session lifetime = %s, want original 12h", lifetime)
	}
	for _, cookie := range resp.Cookies() {
		if cookie.Name == sessionCookieName {
			t.Fatal("upgrade renewed/reissued the existing session cookie")
		}
	}

	// The session still ends at its original expiry rather than the new 30-day default.
	api.auth.now = func() time.Time { return expires.Add(time.Second) }
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("existing session at original expiry = %d, want 401", resp.StatusCode)
	}

	// The server state stores only non-secret metadata, never the control token.
	data, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) == "" {
		t.Fatal("credential state file is empty")
	}
	for _, secret := range []string{token, session, csrf} {
		if secret != "" && strings.Contains(string(data), secret) {
			t.Fatalf("credential state leaked secret %q", secret)
		}
	}
}
