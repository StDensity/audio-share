package main

import (
	"strings"
	"testing"
	"time"
)

func envMap(values map[string]string) func(string) (string, bool) {
	return func(key string) (string, bool) {
		v, ok := values[key]
		return v, ok
	}
}

func TestLoadConfigDefaults(t *testing.T) {
	cfg, err := LoadConfig(envMap(map[string]string{
		"LIFECYCLE_TOKEN": "0123456789abcdef",
	}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.SocketPath != defaultSocketPath {
		t.Errorf("SocketPath = %q", cfg.SocketPath)
	}
	if cfg.SpotifyBin != defaultSpotifyBin {
		t.Errorf("SpotifyBin = %q", cfg.SpotifyBin)
	}
	if cfg.PIDFile != defaultPIDFile {
		t.Errorf("PIDFile = %q", cfg.PIDFile)
	}
	if cfg.PIDFile != "/run/user/1000/spotify-agent.pid" {
		t.Errorf("default PIDFile = %q, want container-local /run/user/1000/spotify-agent.pid", cfg.PIDFile)
	}
	if cfg.IdleTimeout != defaultIdleTimeout {
		t.Errorf("IdleTimeout = %s", cfg.IdleTimeout)
	}
	if cfg.StartTimeout != defaultStartTimeout {
		t.Errorf("StartTimeout = %s", cfg.StartTimeout)
	}
	if cfg.StopTimeout != defaultStopTimeout {
		t.Errorf("StopTimeout = %s", cfg.StopTimeout)
	}
	if cfg.MPRISName != defaultMPRISName {
		t.Errorf("MPRISName = %q", cfg.MPRISName)
	}
	if cfg.LogLevel != defaultLogLevel {
		t.Errorf("LogLevel = %q", cfg.LogLevel)
	}
	if cfg.DesktopTTL != defaultDesktopTTL {
		t.Errorf("DesktopTTL = %s, want %s", cfg.DesktopTTL, defaultDesktopTTL)
	}
	if cfg.StartProbeInterval != defaultStartProbeInterval || cfg.IdleCheckInterval != defaultIdleCheckInterval {
		t.Errorf("internal intervals = %s, %s", cfg.StartProbeInterval, cfg.IdleCheckInterval)
	}
}

func TestLoadConfigOverrides(t *testing.T) {
	cfg, err := LoadConfig(envMap(map[string]string{
		"LIFECYCLE_SOCKET":      "/tmp/agent.sock",
		"LIFECYCLE_TOKEN":       "abcdefghijklmnop",
		"SPOTIFY_BIN":           "/opt/spotify/spotify",
		"SPOTIFY_PID_FILE":      "/run/user/1000/test.pid",
		"SPOTIFY_IDLE_TIMEOUT":  "90m",
		"SPOTIFY_START_TIMEOUT": "20s",
		"SPOTIFY_STOP_TIMEOUT":  "2s",
		"MPRIS_NAME":            "org.mpris.MediaPlayer2.test",
		"LOG_LEVEL":             "DEBUG",
	}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.SocketPath != "/tmp/agent.sock" {
		t.Errorf("SocketPath = %q", cfg.SocketPath)
	}
	if cfg.SpotifyBin != "/opt/spotify/spotify" {
		t.Errorf("SpotifyBin = %q", cfg.SpotifyBin)
	}
	if cfg.PIDFile != "/run/user/1000/test.pid" {
		t.Errorf("PIDFile = %q", cfg.PIDFile)
	}
	if cfg.IdleTimeout != 90*time.Minute || cfg.StartTimeout != 20*time.Second || cfg.StopTimeout != 2*time.Second {
		t.Errorf("timeouts = %s %s %s", cfg.IdleTimeout, cfg.StartTimeout, cfg.StopTimeout)
	}
	if cfg.MPRISName != "org.mpris.MediaPlayer2.test" {
		t.Errorf("MPRISName = %q", cfg.MPRISName)
	}
	if cfg.LogLevel != "debug" {
		t.Errorf("LogLevel = %q", cfg.LogLevel)
	}
}

func TestLoadConfigDesktopTTL(t *testing.T) {
	cfg, err := LoadConfig(envMap(map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef"}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.DesktopTTL != defaultDesktopTTL {
		t.Errorf("DesktopTTL = %s, want %s", cfg.DesktopTTL, defaultDesktopTTL)
	}

	cfg, err = LoadConfig(envMap(map[string]string{
		"LIFECYCLE_TOKEN": "0123456789abcdef",
		"DESKTOP_TTL":     "2m",
	}))
	if err != nil {
		t.Fatalf("LoadConfig overrides: %v", err)
	}
	if cfg.DesktopTTL != 2*time.Minute {
		t.Errorf("DesktopTTL = %s, want 2m", cfg.DesktopTTL)
	}
}

func TestLoadConfigRejectsBadValues(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"missing token", map[string]string{}, "LIFECYCLE_TOKEN"},
		{"short token", map[string]string{"LIFECYCLE_TOKEN": "short"}, "at least 16"},
		{"whitespace token", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcde f"}, "whitespace"},
		{"bad idle", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "SPOTIFY_IDLE_TIMEOUT": "sometimes"}, "SPOTIFY_IDLE_TIMEOUT"},
		{"zero idle", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "SPOTIFY_IDLE_TIMEOUT": "0s"}, "greater than zero"},
		{"bad start", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "SPOTIFY_START_TIMEOUT": "nope"}, "SPOTIFY_START_TIMEOUT"},
		{"bad stop", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "SPOTIFY_STOP_TIMEOUT": "nope"}, "SPOTIFY_STOP_TIMEOUT"},
		{"bad level", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "LOG_LEVEL": "loud"}, "LOG_LEVEL"},
		{"empty bin", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "SPOTIFY_BIN": " "}, "SPOTIFY_BIN"},
		{"empty mpris", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "MPRIS_NAME": " "}, "MPRIS_NAME"},
		{"relative qr script", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "LOGIN_QR_SCRIPT": "bin/qr.sh"}, "absolute path"},
		{"relative pidfile", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "SPOTIFY_PID_FILE": "run/spotify.pid"}, "SPOTIFY_PID_FILE"},
		{"bad desktop ttl", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "DESKTOP_TTL": "soon"}, "DESKTOP_TTL"},
		{"zero desktop ttl", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "DESKTOP_TTL": "0s"}, "greater than zero"},
		{"long desktop ttl", map[string]string{"LIFECYCLE_TOKEN": "0123456789abcdef", "DESKTOP_TTL": "16m"}, "must not exceed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadConfig(envMap(tc.env))
			if err == nil {
				t.Fatal("LoadConfig accepted invalid config")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %q, want substring %q", err, tc.want)
			}
		})
	}
}

func TestLoadConfigRejectsDevTokenInProduction(t *testing.T) {
	_, err := LoadConfig(envMap(map[string]string{
		"LIFECYCLE_TOKEN": "dev-insecure-lifecycle-token-change-me",
		"APP_ENV":         "production",
	}))
	if err == nil || !strings.Contains(err.Error(), "development placeholder") {
		t.Fatalf("production dev token: %v", err)
	}
}

func TestSessionEnvFillsMissingValues(t *testing.T) {
	got := sessionEnv(nil, "/home/spike")
	want := map[string]string{
		"HOME":                     "/home/spike",
		"DISPLAY":                  ":99",
		"XDG_RUNTIME_DIR":          "/run/user/1000",
		"DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
	}
	for _, entry := range got {
		key, value, _ := strings.Cut(entry, "=")
		if expected, ok := want[key]; ok {
			if value != expected {
				t.Errorf("%s = %q, want %q", key, value, expected)
			}
			delete(want, key)
		}
	}
	if len(want) != 0 {
		t.Fatalf("missing env vars: %v", want)
	}
}

func TestSessionEnvStripsControlSecrets(t *testing.T) {
	base := []string{
		"LIFECYCLE_TOKEN=lifecycle-secret",
		"LIFECYCLE_SOCKET=/run/audiocontrol/lifecycle.sock",
		"CONTROL_TOKEN=control-secret",
		"AUTH_TOKEN=stream-secret",
		"BRIDGE_TOKEN=extension-secret",
		"BRIDGE_SOCKET_TOKEN=socket-secret",
		"BRIDGE_SOCKET=/run/audiocontrol/bridge.sock",
		"BRIDGE_TOKEN_FILE=/run/audiocontrol/bridge.token",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/real/bus",
	}
	got := sessionEnv(base, "/home/spike")
	joined := strings.Join(got, "\n")
	for _, key := range []string{
		"LIFECYCLE_TOKEN=", "LIFECYCLE_SOCKET=", "CONTROL_TOKEN=", "AUTH_TOKEN=",
		"BRIDGE_TOKEN=", "BRIDGE_SOCKET_TOKEN=", "BRIDGE_SOCKET=", "BRIDGE_TOKEN_FILE=",
	} {
		if strings.Contains(joined, key) {
			t.Errorf("sensitive key %s leaked into child env:\n%s", key, joined)
		}
	}
	if !strings.Contains(joined, "DBUS_SESSION_BUS_ADDRESS=unix:path=/real/bus") {
		t.Errorf("real session bus was not preserved:\n%s", joined)
	}
}

func TestSessionEnvPreservesAndReplaces(t *testing.T) {
	base := []string{
		"HOME=",
		"DISPLAY=:42",
		"XDG_RUNTIME_DIR=/custom/runtime",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/custom/bus",
		"PATH=/usr/bin",
		"ODD_ENTRY",
	}
	got := sessionEnv(base, "/home/spike")
	joined := strings.Join(got, "\n")

	for _, want := range []string{
		"HOME=/home/spike",
		"DISPLAY=:42",
		"XDG_RUNTIME_DIR=/custom/runtime",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/custom/bus",
		"PATH=/usr/bin",
		"ODD_ENTRY",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
	if strings.Count(joined, "DISPLAY=") != 1 {
		t.Errorf("duplicate DISPLAY entries:\n%s", joined)
	}
	if strings.Contains(joined, "DISPLAY=:99") {
		t.Errorf("existing DISPLAY was overridden:\n%s", joined)
	}
}
