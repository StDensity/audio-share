package control

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"audiostream/internal/provider"
)

const validReleaseJSON = `{
  "tag_name": "v1.2.4",
  "html_url": "https://evil.example/releases/tag/v1.2.4",
  "draft": false,
  "prerelease": false,
  "assets": [
    {"name": "Audio-Share-v1.2.3.apk", "browser_download_url": "https://github.com/StDensity/audio-share/releases/download/v1.2.3/Audio-Share-v1.2.3.apk"},
    {"name": "Audio-Share-v1.2.4.apk", "browser_download_url": "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk"}
  ]
}`

type updateTestFixture struct {
	checker  *updateChecker
	requests atomic.Int32
	lastReq  atomic.Pointer[http.Request]
	now      time.Time
	server   *httptest.Server
}

func newUpdateTestFixture(t *testing.T, currentVersion string, handler http.HandlerFunc) *updateTestFixture {
	t.Helper()
	f := &updateTestFixture{now: time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.requests.Add(1)
		copied := r.Clone(r.Context())
		f.lastReq.Store(copied)
		if handler != nil {
			handler(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, validReleaseJSON)
	}))
	t.Cleanup(f.server.Close)
	f.checker = &updateChecker{
		enabled:        true,
		currentVersion: currentVersion,
		apiURL:         f.server.URL + "/repos/StDensity/audio-share/releases/latest",
		client:         &http.Client{Timeout: 2 * time.Second},
		now:            func() time.Time { return f.now },
		ttl:            updateCacheTTL,
		manualThrottle: updateManualThrottle,
	}
	return f
}

func TestUpdateCheckerUpdateAvailableAndTrustedLinks(t *testing.T) {
	f := newUpdateTestFixture(t, "v1.2.3", nil)
	result := f.checker.check(context.Background(), false)
	if result.Throttled {
		t.Fatal("automatic check must not be throttled")
	}
	status := result.Status
	if status.State != updateStateUpdateAvailable || !status.Enabled {
		t.Fatalf("status = %+v", status)
	}
	if status.CurrentVersion != "v1.2.3" || status.LatestVersion != "v1.2.4" {
		t.Fatalf("versions = %q -> %q", status.CurrentVersion, status.LatestVersion)
	}
	if status.ReleaseURL != "https://github.com/StDensity/audio-share/releases/tag/v1.2.4" {
		t.Fatalf("release URL = %q", status.ReleaseURL)
	}
	if status.APKName != "Audio-Share-v1.2.4.apk" ||
		status.APKURL != "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk" {
		t.Fatalf("apk = %q %q", status.APKName, status.APKURL)
	}
	if status.InstallMethod != updateInstallReleaseCompose ||
		status.UpdateCommand != "docker compose up -d --pull always" ||
		status.UpdateHint == "" {
		t.Fatalf("guidance = %+v", status)
	}
	if status.CheckedAt == "" || status.Error != "" {
		t.Fatalf("checkedAt=%q error=%q", status.CheckedAt, status.Error)
	}

	req := f.lastReq.Load()
	if req == nil {
		t.Fatal("missing outbound request")
	}
	if req.Method != http.MethodGet {
		t.Fatalf("method = %s", req.Method)
	}
	if req.URL.Path != "/repos/StDensity/audio-share/releases/latest" {
		t.Fatalf("path = %s", req.URL.Path)
	}
	if got := req.Header.Get("Accept"); got != "application/vnd.github+json" {
		t.Fatalf("Accept = %q", got)
	}
	if got := req.Header.Get("X-GitHub-Api-Version"); got != "2022-11-28" {
		t.Fatalf("X-GitHub-Api-Version = %q", got)
	}
	if got := req.Header.Get("User-Agent"); got == "" {
		t.Fatal("missing User-Agent")
	}
	if got := req.Header.Get("Authorization"); got != "" {
		t.Fatalf("Authorization must not be sent, got %q", got)
	}
	if got := req.Header.Get("Cookie"); got != "" {
		t.Fatalf("Cookie must not be sent, got %q", got)
	}
	if len(req.URL.Query()) != 0 {
		t.Fatalf("unexpected query = %v", req.URL.Query())
	}
}

func TestUpdateCheckerCachesAutomaticChecksFor24Hours(t *testing.T) {
	f := newUpdateTestFixture(t, "v1.2.3", nil)
	first := f.checker.check(context.Background(), false)
	if first.Status.State != updateStateUpdateAvailable {
		t.Fatalf("first = %+v", first.Status)
	}
	if got := f.requests.Load(); got != 1 {
		t.Fatalf("requests = %d, want 1", got)
	}
	f.now = f.now.Add(23*time.Hour + 59*time.Minute)
	second := f.checker.check(context.Background(), false)
	if second.Status.State != updateStateUpdateAvailable || f.requests.Load() != 1 {
		t.Fatalf("cached check made another request: %d %+v", f.requests.Load(), second.Status)
	}
	f.now = f.now.Add(2 * time.Minute)
	third := f.checker.check(context.Background(), false)
	if third.Status.State != updateStateUpdateAvailable || f.requests.Load() != 2 {
		t.Fatalf("stale cache should refresh: %d %+v", f.requests.Load(), third.Status)
	}
}

func TestUpdateCheckerNumericVersionComparison(t *testing.T) {
	cases := []struct {
		current string
		latest  string
		want    string
	}{
		{"v1.2.3", "v1.2.4", updateStateUpdateAvailable},
		{"v1.2.9", "v1.2.10", updateStateUpdateAvailable},
		{"v1.9.9", "v1.10.0", updateStateUpdateAvailable},
		{"v1.2.3", "v1.2.3", updateStateUpToDate},
		{"v1.2.4", "v1.2.3", updateStateUpToDate},
		{"v2.0.0", "v1.99.99", updateStateUpToDate},
		{"1.2.3", "v1.2.4", updateStateUpdateAvailable},
	}
	for _, tc := range cases {
		t.Run(tc.current+"->"+tc.latest, func(t *testing.T) {
			f := newUpdateTestFixture(t, tc.current, func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, `{"tag_name":"`+tc.latest+`","draft":false,"prerelease":false,"assets":[]}`)
			})
			status := f.checker.check(context.Background(), false).Status
			if status.State != tc.want {
				t.Fatalf("state = %q, want %q", status.State, tc.want)
			}
		})
	}
}

func TestUpdateCheckerUnknownVersionsNeverClaimUpdates(t *testing.T) {
	for _, current := range []string{"dev", "prod", "v1.2.3-preview", "v1.2.3-rc1", "v1.2", "v1.2.3.4", "test", ""} {
		t.Run(current, func(t *testing.T) {
			f := newUpdateTestFixture(t, current, nil)
			for _, manual := range []bool{false, true} {
				status := f.checker.check(context.Background(), manual).Status
				if status.State != updateStateUnknown {
					t.Fatalf("state = %q, want unknown", status.State)
				}
				if status.InstallMethod != updateInstallSourceCheckout ||
					status.UpdateCommand != "git pull && docker compose up -d --build" ||
					status.UpdateHint == "" {
					t.Fatalf("guidance = %+v", status)
				}
				if status.LatestVersion != "" || status.APKURL != "" || status.ReleaseURL != "" {
					t.Fatalf("unknown build leaked release data: %+v", status)
				}
			}
			if f.requests.Load() != 0 {
				t.Fatalf("unknown version made %d outbound requests", f.requests.Load())
			}
		})
	}
}

func TestUpdateCheckerHandlesNoReleaseAndFailures(t *testing.T) {
	cases := []struct {
		name    string
		handler http.HandlerFunc
		want    string
		errText string
	}{
		{
			name:    "no releases 404",
			handler: func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) },
			want:    updateStateNoRelease,
		},
		{
			name:    "server error",
			handler: func(w http.ResponseWriter, r *http.Request) { http.Error(w, "boom", http.StatusInternalServerError) },
			want:    updateStateError,
			errText: "HTTP 500",
		},
		{
			name:    "prerelease tag",
			handler: func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{"tag_name":"v1.2.4-beta.1"}`) },
			want:    updateStateNoRelease,
		},
		{
			name:    "draft release",
			handler: func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{"tag_name":"v1.2.4","draft":true}`) },
			want:    updateStateNoRelease,
		},
		{
			name:    "invalid JSON",
			handler: func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{"tag_name":`) },
			want:    updateStateError,
			errText: "invalid response",
		},
		{
			name: "oversized response",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, strings.Repeat(" ", updateMaxResponseBytes+16))
			},
			want:    updateStateError,
			errText: "too large",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newUpdateTestFixture(t, "v1.2.3", tc.handler)
			status := f.checker.check(context.Background(), false).Status
			if status.State != tc.want {
				t.Fatalf("state = %q, want %q (%+v)", status.State, tc.want, status)
			}
			if tc.errText != "" && !strings.Contains(status.Error, tc.errText) {
				t.Fatalf("error = %q, want contains %q", status.Error, tc.errText)
			}
			if status.Error != "" && strings.Contains(status.Error, "boom") {
				t.Fatalf("upstream body leaked into error: %q", status.Error)
			}
			if status.State == updateStateUpdateAvailable {
				t.Fatalf("failure must not claim an update: %+v", status)
			}
			if status.CheckedAt == "" {
				t.Fatal("attempt should record checkedAt")
			}
			// Failures and no-release results are cached for the automatic window too.
			f.checker.check(context.Background(), false)
			if got := f.requests.Load(); got != 1 {
				t.Fatalf("automatic retry made %d requests, want 1", got)
			}
		})
	}
}

func TestUpdateCheckerManualRefreshIsThrottledAndForces(t *testing.T) {
	f := newUpdateTestFixture(t, "v1.2.3", nil)
	first := f.checker.check(context.Background(), false)
	if first.Status.State != updateStateUpdateAvailable || f.requests.Load() != 1 {
		t.Fatalf("initial = %+v requests=%d", first.Status, f.requests.Load())
	}

	// The first manual refresh is allowed even though the automatic cache is
	// fresh, then repeated manual refreshes are throttled for a minute.
	f.now = f.now.Add(5 * time.Second)
	manual := f.checker.check(context.Background(), true)
	if manual.Throttled || f.requests.Load() != 2 {
		t.Fatalf("first manual refresh = %+v requests=%d", manual, f.requests.Load())
	}
	if manual.Status.State != updateStateUpdateAvailable {
		t.Fatalf("manual status = %+v", manual.Status)
	}

	f.now = f.now.Add(30 * time.Second)
	throttled := f.checker.check(context.Background(), true)
	if !throttled.Throttled || throttled.RetryAfterSeconds != 30 {
		t.Fatalf("manual throttle = %+v", throttled)
	}
	if f.requests.Load() != 2 {
		t.Fatalf("throttled manual check made request: %d", f.requests.Load())
	}
	if throttled.Status.State != updateStateUpdateAvailable {
		t.Fatalf("throttled response should return cached status: %+v", throttled.Status)
	}

	f.now = f.now.Add(31 * time.Second)
	refreshed := f.checker.check(context.Background(), true)
	if refreshed.Throttled || f.requests.Load() != 3 {
		t.Fatalf("second manual refresh = %+v requests=%d", refreshed, f.requests.Load())
	}
	// A manual refresh resets the automatic cache window.
	f.now = f.now.Add(23 * time.Hour)
	auto := f.checker.check(context.Background(), false)
	if auto.Throttled || f.requests.Load() != 3 {
		t.Fatalf("manual-refreshed cache should be fresh: %d", f.requests.Load())
	}
}

func TestUpdateCheckerOptOutMakesNoRequests(t *testing.T) {
	f := newUpdateTestFixture(t, "v1.2.3", nil)
	f.checker.enabled = false
	for _, manual := range []bool{false, true} {
		status := f.checker.check(context.Background(), manual).Status
		if status.Enabled || status.State != updateStateDisabled {
			t.Fatalf("disabled status = %+v", status)
		}
	}
	if f.requests.Load() != 0 {
		t.Fatalf("opt-out made %d requests", f.requests.Load())
	}
}

func TestUpdateCheckerTrustsOnlyCanonicalAPKAssetURL(t *testing.T) {
	cases := []struct {
		name  string
		asset string
		apk   string
	}{
		{
			name:  "matching asset",
			asset: `{"name":"Audio-Share-v1.2.4.apk","browser_download_url":"https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk"}`,
			apk:   "https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk",
		},
		{
			name:  "wrong host",
			asset: `{"name":"Audio-Share-v1.2.4.apk","browser_download_url":"https://evil.example/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk"}`,
			apk:   "",
		},
		{
			name:  "wrong repo",
			asset: `{"name":"Audio-Share-v1.2.4.apk","browser_download_url":"https://github.com/Other/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4.apk"}`,
			apk:   "",
		},
		{
			name:  "wrong asset name",
			asset: `{"name":"Audio-Share-v1.2.4-arm64.apk","browser_download_url":"https://github.com/StDensity/audio-share/releases/download/v1.2.4/Audio-Share-v1.2.4-arm64.apk"}`,
			apk:   "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newUpdateTestFixture(t, "v1.2.3", func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, `{"tag_name":"v1.2.4","assets":[`+tc.asset+`]}`)
			})
			status := f.checker.check(context.Background(), false).Status
			if status.State != updateStateUpdateAvailable {
				t.Fatalf("state = %q", status.State)
			}
			if status.APKURL != tc.apk {
				t.Fatalf("apkUrl = %q, want %q", status.APKURL, tc.apk)
			}
			if tc.apk == "" && status.APKName != "" {
				t.Fatalf("apkName should be omitted without a trusted URL, got %q", status.APKName)
			}
		})
	}
}

func TestUpdateAPIHandlersAuthCSRFAndThrottle(t *testing.T) {
	cfg := testConfig()
	cfg.UpdateCheck = true
	api, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams:  http.NotFoundHandler(),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Version:  "v1.2.3",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(api.Close)

	f := newUpdateTestFixture(t, "v1.2.3", nil)
	api.update = f.checker
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)

	anon := newClient()
	resp := request(t, anon, http.MethodGet, srv.URL+"/api/update", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET status = %d", resp.StatusCode)
	}

	client := newClient()
	login(t, client, srv.URL, cfg.Token)
	resp = request(t, client, http.MethodGet, srv.URL+"/api/update", "", nil)
	var status UpdateStatus
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || status.State != updateStateUpdateAvailable {
		t.Fatalf("GET status=%d payload=%+v", resp.StatusCode, status)
	}
	if f.requests.Load() != 1 {
		t.Fatalf("automatic requests = %d", f.requests.Load())
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/update/check", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("POST without CSRF/origin status = %d, want 403", resp.StatusCode)
	}
	csrf := csrfFor(t, client, srv.URL)
	resp = request(t, client, http.MethodPost, srv.URL+"/api/update/check", "", map[string]string{
		"Origin":       srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("manual refresh status = %d", resp.StatusCode)
	}
	if f.requests.Load() != 2 {
		t.Fatalf("manual requests = %d", f.requests.Load())
	}

	resp = request(t, client, http.MethodPost, srv.URL+"/api/update/check", "", map[string]string{
		"Origin":       srv.URL,
		"X-Control-CSRF": csrf,
	})
	retryAfter := resp.Header.Get("Retry-After")
	var throttleBody struct {
		Error string `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&throttleBody)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests || retryAfter == "" || throttleBody.Error == "" {
		t.Fatalf("throttled status=%d Retry-After=%q body=%+v", resp.StatusCode, retryAfter, throttleBody)
	}
	if n, err := strconv.Atoi(retryAfter); err != nil || n < 1 || n > 60 {
		t.Fatalf("Retry-After = %q", retryAfter)
	}
	if f.requests.Load() != 2 {
		t.Fatalf("throttled request reached upstream: %d", f.requests.Load())
	}
}

func TestUpdateConfigOptOut(t *testing.T) {
	cfg, err := LoadConfig(env(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.UpdateCheck {
		t.Fatal("update checks should be enabled by default")
	}
	v := validEnv()
	v["UPDATE_CHECK_ENABLED"] = "false"
	cfg, err = LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.UpdateCheck {
		t.Fatal("UPDATE_CHECK_ENABLED=false should opt out")
	}
	v["UPDATE_CHECK_ENABLED"] = "sometimes"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "UPDATE_CHECK_ENABLED") {
		t.Fatalf("invalid boolean error = %v", err)
	}
}
