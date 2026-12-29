package control

import (
	"encoding/json"
	"errors"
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

func refreshSessionRequest(t *testing.T, client *http.Client, baseURL, origin, csrf string) *http.Response {
	t.Helper()
	return request(t, client, http.MethodPost, baseURL+"/api/session/refresh", "{}", map[string]string{
		"Content-Type":   "application/json",
		"Origin":         origin,
		"X-Control-CSRF": csrf,
	})
}

func cookieNamed(t *testing.T, client *http.Client, baseURL, name string) *http.Cookie {
	t.Helper()
	u, err := url.Parse(baseURL)
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range client.Jar.Cookies(u) {
		if cookie.Name == name {
			return cookie
		}
	}
	return nil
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
	if info.RenewAfterSeconds == nil || *info.RenewAfterSeconds != int64((24*time.Hour).Seconds()) {
		t.Fatalf("renewAfterSeconds = %v, want 86400", info.RenewAfterSeconds)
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
			srv, api, cfg := newLifetimeTestServer(t, values)
			if cfg.SessionTTL != tc.wantPrimary {
				t.Fatalf("SESSION_TTL = %s, want %s", cfg.SessionTTL, tc.wantPrimary)
			}
			if cfg.PairedSessionTTL != tc.wantPaired {
				t.Fatalf("CONTROL_PAIRED_TTL = %s, want %s", cfg.PairedSessionTTL, tc.wantPaired)
			}

			base := time.Now().UTC().Truncate(time.Second)
			now := base
			api.auth.now = func() time.Time { return now }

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

			// Advance to the shortest eligible renewal window. Both sessions
			// renew against their own configured TTL and independent records.
			step := sessionRenewalInterval(tc.wantPrimary)
			if pairedStep := sessionRenewalInterval(tc.wantPaired); pairedStep < step {
				step = pairedStep
			}
			now = base.Add(step)
			resp := refreshSessionRequest(t, primary, srv.URL, pairingTestOrigin, csrfFor(t, primary, srv.URL))
			var refresh struct {
				Renewed           bool      `json:"renewed"`
				RenewAfterSeconds int64     `json:"renewAfterSeconds"`
				ExpiresAt         time.Time `json:"expiresAt"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&refresh); err != nil {
				resp.Body.Close()
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK || !refresh.Renewed {
				t.Fatalf("primary refresh = %d %+v, want renewed", resp.StatusCode, refresh)
			}
			if want := now.Add(tc.wantPrimary); !refresh.ExpiresAt.Equal(want) {
				t.Fatalf("primary renewed expiry = %s, want %s", refresh.ExpiresAt, want)
			}

			// The paired session's original expiry is untouched by primary renewal.
			pairedInfo := sessionInfo(t, paired.client, srv.URL, pairingTestOrigin)
			if !pairedInfo.ExpiresAt.Equal(base.Add(tc.wantPaired)) {
				t.Fatalf("paired expiry changed to %s, want %s", pairedInfo.ExpiresAt, base.Add(tc.wantPaired))
			}

			// Paired renewal uses CONTROL_PAIRED_TTL independent of SESSION_TTL.
			if step := sessionRenewalInterval(tc.wantPaired); step > sessionRenewalInterval(tc.wantPrimary) {
				now = base.Add(step)
			}
			resp = refreshSessionRequest(t, paired.client, srv.URL, pairingTestOrigin, csrfFor(t, paired.client, srv.URL))
			var pairedRefresh struct {
				Renewed   bool      `json:"renewed"`
				ExpiresAt time.Time `json:"expiresAt"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&pairedRefresh); err != nil {
				resp.Body.Close()
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK || !pairedRefresh.Renewed {
				t.Fatalf("paired refresh = %d %+v, want renewed", resp.StatusCode, pairedRefresh)
			}
			if want := now.Add(tc.wantPaired); !pairedRefresh.ExpiresAt.Equal(want) {
				t.Fatalf("paired renewed expiry = %s, want %s", pairedRefresh.ExpiresAt, want)
			}
		})
	}
}

func TestSessionRenewalSlidesAtMostOncePerInterval(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	store, err := newSessionStore("", func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	const ttl = 30 * 24 * time.Hour
	record, err := store.createSession(sessionRolePrimary, "Sliding", ttl)
	if err != nil {
		t.Fatal(err)
	}
	if !record.ExpiresAt.Equal(now.Add(ttl)) {
		t.Fatalf("initial expiry = %s, want %s", record.ExpiresAt, now.Add(ttl))
	}
	if !record.RenewedAt.Equal(now) {
		t.Fatalf("initial RenewedAt = %s, want %s", record.RenewedAt, now)
	}
	start := now
	originalCookieExpiry := record.ExpiresAt
	signCalls := 0
	sign := func(rec sessionRecord) error {
		signCalls++
		if !rec.ExpiresAt.After(originalCookieExpiry) {
			t.Fatalf("sign called without extending expiry: %s", rec.ExpiresAt)
		}
		return nil
	}

	// Ordinary validation updates LastUsedAt but never renews the session.
	now = start.Add(10 * time.Hour)
	validated, ok := store.validate(record.ID, now)
	if !ok {
		t.Fatal("session rejected before expiry")
	}
	if !validated.ExpiresAt.Equal(originalCookieExpiry) {
		t.Fatalf("validate changed expiry to %s", validated.ExpiresAt)
	}
	if !validated.LastUsedAt.Equal(now) {
		t.Fatalf("LastUsedAt = %s, want %s", validated.LastUsedAt, now)
	}

	// One nanosecond before the daily window is still too early.
	now = start.Add(24*time.Hour - time.Nanosecond)
	notYet, renewed, err := store.renew(record.ID, originalCookieExpiry, ttl, sign)
	if err != nil {
		t.Fatal(err)
	}
	if renewed || signCalls != 0 || !notYet.ExpiresAt.Equal(originalCookieExpiry) {
		t.Fatalf("early renew = renewed %v calls %d expiry %s", renewed, signCalls, notYet.ExpiresAt)
	}

	// Exactly at the daily boundary, meaningful activity slides from now.
	now = start.Add(24 * time.Hour)
	renewedRecord, renewed, err := store.renew(record.ID, originalCookieExpiry, ttl, sign)
	if err != nil {
		t.Fatal(err)
	}
	if !renewed || signCalls != 1 {
		t.Fatalf("renew at boundary = renewed %v calls %d", renewed, signCalls)
	}
	wantExpiry := now.Add(ttl)
	if !renewedRecord.ExpiresAt.Equal(wantExpiry) || !renewedRecord.RenewedAt.Equal(now) {
		t.Fatalf("renewed record = expiry %s renewed %s, want %s %s",
			renewedRecord.ExpiresAt, renewedRecord.RenewedAt, wantExpiry, now)
	}

	// A second renewal in the same window is a no-op.
	recordNow, again, err := store.renew(record.ID, renewedRecord.ExpiresAt, ttl, sign)
	if err != nil {
		t.Fatal(err)
	}
	if again || signCalls != 1 || !recordNow.ExpiresAt.Equal(wantExpiry) {
		t.Fatalf("duplicate renew = renewed %v calls %d expiry %s", again, signCalls, recordNow.ExpiresAt)
	}

	// A stale signed cookie from before the renewal authenticates elsewhere,
	// but it cannot extend or refresh the session even after the next window.
	now = start.Add(47 * time.Hour)
	stale, renewed, err := store.renew(record.ID, originalCookieExpiry, ttl, sign)
	if err != nil {
		t.Fatal(err)
	}
	if renewed || signCalls != 1 || !stale.ExpiresAt.Equal(wantExpiry) {
		t.Fatalf("stale cookie renew = renewed %v calls %d expiry %s", renewed, signCalls, stale.ExpiresAt)
	}
	if _, ok := store.validate(record.ID, now); !ok {
		t.Fatal("stale cookie's session should remain active until renewed expiry")
	}

	// The current signed cookie can renew again on the next boundary.
	now = start.Add(48 * time.Hour)
	current, renewed, err := store.renew(record.ID, wantExpiry, ttl, sign)
	if err != nil {
		t.Fatal(err)
	}
	if !renewed || signCalls != 2 || !current.ExpiresAt.Equal(now.Add(ttl)) {
		t.Fatalf("next renew = renewed %v calls %d expiry %s", renewed, signCalls, current.ExpiresAt)
	}

	// Persist only metadata and keep the renewed expiry across restarts.
	stateFile := filepath.Join(t.TempDir(), "sessions.json")
	persisted, err := newSessionStore(stateFile, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	pRecord, err := persisted.createSession(sessionRolePrimary, "Persisted", ttl)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(24 * time.Hour)
	renewedPersisted, renewed, err := persisted.renew(pRecord.ID, pRecord.ExpiresAt, ttl, nil)
	if err != nil || !renewed {
		t.Fatalf("persisted renew = %v %v", renewed, err)
	}
	reloaded, err := newSessionStore(stateFile, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	restored, ok := reloaded.get(pRecord.ID)
	if !ok || !restored.ExpiresAt.Equal(renewedPersisted.ExpiresAt) {
		t.Fatalf("restored = %+v ok %v, want expiry %s", restored, ok, renewedPersisted.ExpiresAt)
	}
}

func TestSessionRenewalShortTTLAndBoundary(t *testing.T) {
	now := time.Unix(2_000_000, 0)
	store, err := newSessionStore("", func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	const ttl = time.Minute
	record, err := store.createSession(sessionRolePrimary, "Short", ttl)
	if err != nil {
		t.Fatal(err)
	}
	start := now
	if interval := sessionRenewalInterval(ttl); interval != 30*time.Second {
		t.Fatalf("renewal interval for %s = %s, want 30s", ttl, interval)
	}
	if sessionRenewAfterSeconds(record, ttl, now) != 30 {
		t.Fatalf("initial renewAfterSeconds = %d, want 30", sessionRenewAfterSeconds(record, ttl, now))
	}

	now = start.Add(29 * time.Second)
	if _, renewed, err := store.renew(record.ID, record.ExpiresAt, ttl, nil); err != nil || renewed {
		t.Fatalf("renew before half TTL = %v %v, want no-op", renewed, err)
	}
	now = start.Add(30 * time.Second)
	first, renewed, err := store.renew(record.ID, record.ExpiresAt, ttl, nil)
	if err != nil || !renewed || !first.ExpiresAt.Equal(now.Add(ttl)) {
		t.Fatalf("renew at half TTL = %v %v expiry %s", renewed, err, first.ExpiresAt)
	}
	// The next short-TTL window is measured from the renewed timestamp.
	now = start.Add(59 * time.Second)
	if _, renewed, err := store.renew(record.ID, first.ExpiresAt, ttl, nil); err != nil || renewed {
		t.Fatalf("early short renew = %v %v, want no-op", renewed, err)
	}
	now = start.Add(60 * time.Second)
	second, renewed, err := store.renew(record.ID, first.ExpiresAt, ttl, nil)
	if err != nil || !renewed || !second.ExpiresAt.Equal(now.Add(ttl)) {
		t.Fatalf("second short renew = %v %v expiry %s", renewed, err, second.ExpiresAt)
	}
	if _, ok := store.validate(record.ID, second.ExpiresAt.Add(-time.Nanosecond)); !ok {
		t.Fatal("session rejected immediately before expiry")
	}
	if _, ok := store.validate(record.ID, second.ExpiresAt); ok {
		t.Fatal("session accepted at exact expiry")
	}
	// Calling renew at the expiry boundary must not revive the session.
	if _, renewed, err := store.renew(record.ID, second.ExpiresAt, ttl, nil); !errors.Is(err, errSessionInactive) || renewed {
		t.Fatalf("expired renew = renewed %v err %v, want inactive", renewed, err)
	}
}

func TestSessionHardCapIs365DaysFromCreation(t *testing.T) {
	start := time.Unix(3_000_000, 0)
	now := start
	store, err := newSessionStore("", func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	ttl := 30 * 24 * time.Hour
	record, err := store.createSession(sessionRolePrimary, "Long lived", ttl)
	if err != nil {
		t.Fatal(err)
	}
	hardCap := start.Add(365 * 24 * time.Hour)
	lastExpiry := record.ExpiresAt
	for day := 1; day < 365; day++ {
		now = start.Add(time.Duration(day) * 24 * time.Hour)
		next, _, err := store.renew(record.ID, record.ExpiresAt, ttl, nil)
		if err != nil {
			t.Fatalf("day %d renew: %v", day, err)
		}
		if next.ExpiresAt.After(hardCap) {
			t.Fatalf("day %d expiry %s exceeded hard cap %s", day, next.ExpiresAt, hardCap)
		}
		lastExpiry = next.ExpiresAt
		record = next
	}
	if !lastExpiry.Equal(hardCap) {
		t.Fatalf("max expiry = %s, want hard cap %s", lastExpiry, hardCap)
	}
	now = hardCap
	record, renewed, err := store.renew(record.ID, record.ExpiresAt, ttl, nil)
	if !errors.Is(err, errSessionInactive) || renewed {
		t.Fatalf("renew at hard cap = renewed %v err %v expiry %s", renewed, err, record.ExpiresAt)
	}
	if _, ok := store.validate(record.ID, hardCap); ok {
		t.Fatal("session accepted at 365-day hard cap")
	}

	// Creation also clamps an oversized direct TTL to the hard lifetime.
	now = start
	oversized, err := store.createSession(sessionRolePaired, "Oversized", 400*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if !oversized.ExpiresAt.Equal(hardCap) {
		t.Fatalf("oversized creation expiry = %s, want %s", oversized.ExpiresAt, hardCap)
	}
}

func TestRefreshEndpointSlidesAndRejectsStaleOrExpiredCookies(t *testing.T) {
	srv, api, _ := newLifetimeTestServer(t, validEnv())
	base := time.Now().UTC().Truncate(time.Second)
	now := base
	api.auth.now = func() time.Time { return now }
	client := newClient()
	login(t, client, srv.URL, validEnv()["CONTROL_TOKEN"])
	firstCSRF := csrfFor(t, client, srv.URL)
	firstSessionCookie := cookieNamed(t, client, srv.URL, sessionCookieName)
	firstCSRFCookie := cookieNamed(t, client, srv.URL, csrfCookieName)
	if firstSessionCookie == nil || firstCSRFCookie == nil {
		t.Fatal("login cookies missing")
	}
	firstSession := firstSessionCookie.Value
	firstExpiry := base.Add(30 * 24 * time.Hour)
	initial := sessionInfo(t, client, srv.URL, srv.URL)
	if !initial.ExpiresAt.Equal(firstExpiry) {
		t.Fatalf("initial expiry = %s, want %s", initial.ExpiresAt, firstExpiry)
	}

	// Passive state polling and stream HEADs must not extend the session.
	now = base.Add(24 * time.Hour)
	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("state status = %d", resp.StatusCode)
	}
	resp = request(t, client, http.MethodHead, srv.URL+"/stream", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stream HEAD status = %d", resp.StatusCode)
	}
	if info := sessionInfo(t, client, srv.URL, srv.URL); !info.ExpiresAt.Equal(firstExpiry) {
		t.Fatalf("passive requests extended expiry to %s, want %s", info.ExpiresAt, firstExpiry)
	}

	// Meaningful activity at the daily boundary renews both cookies and moves
	// the sliding expiry 30 days from now.
	resp = refreshSessionRequest(t, client, srv.URL, srv.URL, firstCSRF)
	setCookies := resp.Cookies()
	var refreshed struct {
		Renewed           bool      `json:"renewed"`
		RenewAfterSeconds int64     `json:"renewAfterSeconds"`
		ExpiresAt         time.Time `json:"expiresAt"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&refreshed); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !refreshed.Renewed {
		t.Fatalf("refresh = %d %+v, want renewed", resp.StatusCode, refreshed)
	}
	wantExpiry := now.Add(30 * 24 * time.Hour)
	if !refreshed.ExpiresAt.Equal(wantExpiry) || refreshed.RenewAfterSeconds != int64((24*time.Hour).Seconds()) {
		t.Fatalf("refresh payload = %+v, want expiry %s and next day", refreshed, wantExpiry)
	}
	var updatedSession, updatedCSRF *http.Cookie
	for _, cookie := range setCookies {
		switch cookie.Name {
		case sessionCookieName:
			updatedSession = cookie
		case csrfCookieName:
			updatedCSRF = cookie
		}
	}
	if updatedSession == nil || updatedSession.Value == firstSession || !updatedSession.HttpOnly {
		t.Fatal("refresh did not issue a fresh signed session cookie")
	}
	if updatedCSRF == nil || updatedCSRF.Value != firstCSRFCookie.Value || updatedCSRF.Value != csrfFor(t, client, srv.URL) {
		t.Fatal("refresh did not keep the per-session CSRF token stable across concurrent tabs")
	}
	if updatedSession.SameSite != http.SameSiteStrictMode || updatedCSRF.SameSite != http.SameSiteStrictMode {
		t.Fatal("refreshed cookies weakened SameSite")
	}
	if !updatedSession.Expires.Equal(wantExpiry) || !updatedCSRF.Expires.Equal(wantExpiry) {
		t.Fatalf("refreshed cookie expiry = %s/%s, want %s", updatedSession.Expires, updatedCSRF.Expires, wantExpiry)
	}
	if maxAge := time.Duration(updatedSession.MaxAge) * time.Second; maxAge != 30*24*time.Hour {
		t.Fatalf("refreshed session Max-Age = %s, want 30 days", maxAge)
	}
	if info := sessionInfo(t, client, srv.URL, srv.URL); !info.ExpiresAt.Equal(wantExpiry) {
		t.Fatalf("session info expiry = %s, want %s", info.ExpiresAt, wantExpiry)
	}

	// A copied pre-renewal cookie still authenticates (so an in-flight tab does
	// not log out) but can never extend the session or obtain a new cookie.
	staleClient := newClient()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	staleClient.Jar.SetCookies(u, []*http.Cookie{
		{Name: sessionCookieName, Value: firstSession, Path: "/", Expires: firstExpiry, HttpOnly: true},
		{Name: csrfCookieName, Value: firstCSRF, Path: "/", Expires: firstExpiry},
	})
	now = base.Add(48 * time.Hour)
	resp = request(t, staleClient, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stale cookie state request = %d, want 200 until its signed expiry", resp.StatusCode)
	}
	resp = refreshSessionRequest(t, staleClient, srv.URL, srv.URL, firstCSRF)
	var staleRefresh struct {
		Renewed bool `json:"renewed"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&staleRefresh); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || staleRefresh.Renewed || len(resp.Cookies()) != 0 {
		t.Fatalf("stale refresh = %d cookies %d %+v, want no renewal", resp.StatusCode, len(resp.Cookies()), staleRefresh)
	}
	if info := sessionInfo(t, client, srv.URL, srv.URL); !info.ExpiresAt.Equal(wantExpiry) {
		t.Fatalf("stale cookie changed expiry to %s, want %s", info.ExpiresAt, wantExpiry)
	}

	// Expired sessions never revive; the old cookie also expired long ago.
	now = wantExpiry
	resp = refreshSessionRequest(t, client, srv.URL, srv.URL, csrfFor(t, client, srv.URL))
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired refresh = %d, want 401", resp.StatusCode)
	}
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired state = %d, want 401", resp.StatusCode)
	}
}

func TestSessionRefreshRequiresAuthOriginAndCSRF(t *testing.T) {
	srv, _, _ := newLifetimeTestServer(t, validEnv())
	anonymous := newClient()
	resp := refreshSessionRequest(t, anonymous, srv.URL, srv.URL, "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous refresh = %d, want 401", resp.StatusCode)
	}

	client := newClient()
	login(t, client, srv.URL, validEnv()["CONTROL_TOKEN"])
	csrf := csrfFor(t, client, srv.URL)
	oldSession := cookieNamed(t, client, srv.URL, sessionCookieName).Value
	resp = refreshSessionRequest(t, client, srv.URL, "https://evil.example", csrf)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin refresh = %d, want 403", resp.StatusCode)
	}
	resp = refreshSessionRequest(t, client, srv.URL, srv.URL, "wrong-csrf-value-123456")
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad-csrf refresh = %d, want 403", resp.StatusCode)
	}
	resp = request(t, client, http.MethodGet, srv.URL+"/api/session/refresh", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		t.Fatal("GET refresh unexpectedly succeeded; only POST may renew")
	}

	// Logout/revocation remains immediate: a revoked cookie cannot refresh.
	resp = request(t, client, http.MethodDelete, srv.URL+"/api/session", "", map[string]string{
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d, want 204", resp.StatusCode)
	}
	revokedClient := newClient()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	revokedClient.Jar.SetCookies(u, []*http.Cookie{
		{Name: sessionCookieName, Value: oldSession, Path: "/", HttpOnly: true},
		{Name: csrfCookieName, Value: csrf, Path: "/"},
	})
	resp = refreshSessionRequest(t, revokedClient, srv.URL, srv.URL, csrf)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("refresh with logged-out cookie = %d, want 401", resp.StatusCode)
	}
}

func TestExistingSessionKeepsCurrentExpiryUntilMeaningfulRenewal(t *testing.T) {
	const token = "0123456789abcdef"
	stateFile := filepath.Join(t.TempDir(), "sessions.json")
	start := time.Now().UTC().Truncate(time.Second)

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
	// Simulate a state file written before sliding renewal existed: it has no
	// renewedAt metadata, so its first meaningful activity may renew it.
	var raw map[string]any
	data, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	sessions, _ := raw["sessions"].([]any)
	if len(sessions) != 1 {
		t.Fatalf("sessions in state = %d", len(sessions))
	}
	if record, ok := sessions[0].(map[string]any); ok {
		delete(record, "renewedAt")
	}
	data, err = json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stateFile, data, 0o600); err != nil {
		t.Fatal(err)
	}

	values := validEnv()
	values["CONTROL_STATE_FILE"] = stateFile
	srv, api, cfg := newLifetimeTestServer(t, values)
	if cfg.SessionTTL != defaultPrimarySessionTTL {
		t.Fatalf("upgraded default SESSION_TTL = %s, want %s", cfg.SessionTTL, defaultPrimarySessionTTL)
	}
	now := start
	api.auth.now = func() time.Time { return now }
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
		t.Fatalf("existing session expiry = %s, want original %s", info.ExpiresAt, expires)
	}
	if info.RenewAfterSeconds == nil || *info.RenewAfterSeconds != 0 {
		t.Fatalf("legacy renewAfterSeconds = %v, want due immediately", info.RenewAfterSeconds)
	}
	for _, cookie := range resp.Cookies() {
		if cookie.Name == sessionCookieName {
			t.Fatal("reading session info renewed/reissued the existing cookie")
		}
	}

	// Passive use still leaves the original expiry untouched.
	now = start.Add(time.Hour)
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{"Origin": srv.URL})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("existing state = %d, want 200", resp.StatusCode)
	}
	if info := sessionInfo(t, client, srv.URL, srv.URL); !info.ExpiresAt.Equal(expires) {
		t.Fatalf("passive use extended legacy expiry to %s", info.ExpiresAt)
	}

	// Meaningful activity lets the legacy session adopt sliding renewal.
	resp = refreshSessionRequest(t, client, srv.URL, srv.URL, csrfFor(t, client, srv.URL))
	var refreshed struct {
		Renewed   bool      `json:"renewed"`
		ExpiresAt time.Time `json:"expiresAt"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&refreshed); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !refreshed.Renewed || !refreshed.ExpiresAt.Equal(now.Add(defaultPrimarySessionTTL)) {
		t.Fatalf("legacy refresh = %d %+v, want renewed to %s", resp.StatusCode, refreshed, now.Add(defaultPrimarySessionTTL))
	}

	// The state file stores only non-secret metadata, never bearer secrets.
	data, err = os.ReadFile(stateFile)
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
