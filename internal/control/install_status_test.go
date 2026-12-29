package control

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"audiostream/internal/provider"
)

func TestReadInstallStatusAcceptsOnlyBoundedEnum(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "install-status")
	for state := range installStatuses {
		if err := os.WriteFile(path, []byte(state+"\n"), 0o640); err != nil {
			t.Fatal(err)
		}
		if got := readInstallStatus(path); got != state {
			t.Fatalf("state %q read as %q", state, got)
		}
	}
	for _, content := range []string{
		"",
		"unknown",
		"preparing\nspotify",
		"preparing;rm -rf /",
		strings.Repeat(" ", installStatusMaxBytes+2),
	} {
		if err := os.WriteFile(path, []byte(content), 0o640); err != nil {
			t.Fatal(err)
		}
		if got := readInstallStatus(path); got != "" {
			t.Fatalf("invalid content %q returned %q", content, got)
		}
	}
	if got := readInstallStatus(filepath.Join(dir, "missing")); got != "" {
		t.Fatalf("missing file returned %q", got)
	}
	if got := readInstallStatus(dir); got != "" {
		t.Fatalf("directory returned %q", got)
	}

	// Symlinks are rejected even when their target contains a valid state.
	target := filepath.Join(dir, "target")
	if err := os.WriteFile(target, []byte("ready"), 0o640); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(target, link); err == nil {
		if got := readInstallStatus(link); got != "" {
			t.Fatalf("symlink returned %q", got)
		}
	}
}

func TestInstallStatusEndpointAndSetupPage(t *testing.T) {
	cfg := managedTestConfig(t)
	api, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams:  http.NotFoundHandler(),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(api.Close)
	statusPath := filepath.Join(t.TempDir(), "install-status")
	api.installStatusPath = statusPath

	// Missing file (older stack or runtime not started) is a safe unknown.
	rec := httptest.NewRecorder()
	api.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/api/install-status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status endpoint code = %d", rec.Code)
	}
	var payload struct {
		State string `json:"state"`
		Known bool   `json:"known"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.Known || payload.State != "" {
		t.Fatalf("missing file payload = %+v", payload)
	}

	rec = httptest.NewRecorder()
	api.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/setup", nil))
	body := rec.Body.String()
	if !strings.Contains(body, `id="install-progress"`) {
		t.Fatal("setup page should include the install progress region")
	}
	if !strings.Contains(body, `id="setup-progress.js"`) && !strings.Contains(body, "setup-progress.js") {
		t.Fatal("setup page should load the progress script")
	}
	if strings.Contains(body, "Preparing first-run setup") {
		t.Fatal("missing status file must not render a guessed progress state")
	}

	if err := os.WriteFile(statusPath, []byte("spotify\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	api.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/api/install-status", nil))
	payload = struct {
		State string `json:"state"`
		Known bool   `json:"known"`
	}{}
	if err := json.NewDecoder(rec.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if !payload.Known || payload.State != "spotify" {
		t.Fatalf("known file payload = %+v", payload)
	}

	rec = httptest.NewRecorder()
	api.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/setup", nil))
	body = rec.Body.String()
	if !strings.Contains(body, "Starting Spotify") || !strings.Contains(body, `data-state="spotify"`) {
		t.Fatalf("setup page missing progress markup: %s", body)
	}
	if !strings.Contains(body, `data-active="true"`) {
		t.Fatal("active setup state should be marked active for polling")
	}

	// Invalid content is never echoed through the public endpoint.
	if err := os.WriteFile(statusPath, []byte("<script>alert(1)</script>"), 0o640); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	api.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/api/install-status", nil))
	raw := rec.Body.String()
	if strings.Contains(raw, "script") || strings.Contains(raw, "alert") {
		t.Fatalf("invalid status content leaked: %s", raw)
	}
}
