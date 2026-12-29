package control

import (
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func env(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

func validEnv() map[string]string {
	return map[string]string{
		"CONTROL_TOKEN":    "0123456789abcdef",
		"CONTROL_PROVIDER": ProviderMock,
		"AUDIO_SOURCE":     "synthetic",
	}
}

func TestLoadConfigValid(t *testing.T) {
	cfg, err := LoadConfig(env(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HTTPAddr != ":8090" {
		t.Fatalf("addr = %q", cfg.HTTPAddr)
	}
	if cfg.Provider != ProviderMock {
		t.Fatalf("provider = %q", cfg.Provider)
	}
	if cfg.Audio.Source != "synthetic" || cfg.Audio.BitrateKbps != 128 {
		t.Fatalf("audio = %+v", cfg.Audio)
	}
	if cfg.SecureCookies {
		t.Fatal("development cookies should not be Secure by default")
	}
	if cfg.MutationLimit != 120 || cfg.LoginLimit != 5 {
		t.Fatalf("limits = %d/%d", cfg.MutationLimit, cfg.LoginLimit)
	}
	if cfg.ListenerGrace != 5*time.Second || cfg.ListenerRecoveryWindow != 30*time.Second {
		t.Fatalf("listener policy = %s/%s", cfg.ListenerGrace, cfg.ListenerRecoveryWindow)
	}
	if cfg.SSEPositionInterval != 2*time.Second || cfg.SSEKeepalive != 15*time.Second || cfg.SSEQueue != 16 {
		t.Fatalf("sse config = %s/%s/%d", cfg.SSEPositionInterval, cfg.SSEKeepalive, cfg.SSEQueue)
	}
	if cfg.StatePoll != time.Second {
		t.Fatalf("state poll = %s", cfg.StatePoll)
	}
	if cfg.SessionTTL != 30*24*time.Hour {
		t.Fatalf("session ttl = %s, want 30 days", cfg.SessionTTL)
	}
	if cfg.StateFile != "" || cfg.PairGrantTTL != defaultPairGrantTTL || cfg.PairedSessionTTL != defaultPairedSessionTTL {
		t.Fatalf("credential defaults = %q/%s/%s", cfg.StateFile, cfg.PairGrantTTL, cfg.PairedSessionTTL)
	}
	if cfg.PairLimit != 10 || cfg.PairExchangeLimit != 10 {
		t.Fatalf("pair limits = %d/%d", cfg.PairLimit, cfg.PairExchangeLimit)
	}
}

func TestLoadConfigCredentialStateAndPairing(t *testing.T) {
	v := validEnv()
	v["CONTROL_STATE_FILE"] = "/var/lib/audiocontrol/sessions.json"
	v["CONTROL_PAIR_TTL"] = "90s"
	v["CONTROL_PAIRED_TTL"] = "168h"
	v["CONTROL_PAIR_RATE"] = "7"
	v["CONTROL_PAIR_EXCHANGE_RATE"] = "9"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.StateFile != "/var/lib/audiocontrol/sessions.json" ||
		cfg.PairGrantTTL != 90*time.Second ||
		cfg.PairedSessionTTL != 168*time.Hour ||
		cfg.PairLimit != 7 || cfg.PairExchangeLimit != 9 {
		t.Fatalf("credential config = %+v", cfg)
	}
}

func TestLoadConfigSessionTTL(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value string
		want  time.Duration
	}{
		{"shorter explicit", "12h", 12 * time.Hour},
		{"minimum", "1m", time.Minute},
		{"one day", "24h", 24 * time.Hour},
		{"maximum", "8760h", 365 * 24 * time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := validEnv()
			v["SESSION_TTL"] = tc.value
			v["CONTROL_PAIRED_TTL"] = "168h"
			cfg, err := LoadConfig(env(v))
			if err != nil {
				t.Fatal(err)
			}
			if cfg.SessionTTL != tc.want {
				t.Fatalf("SessionTTL = %s, want %s", cfg.SessionTTL, tc.want)
			}
			if cfg.PairedSessionTTL != 168*time.Hour {
				t.Fatalf("PairedSessionTTL = %s, want independent 168h", cfg.PairedSessionTTL)
			}
		})
	}

	for _, value := range []string{"30s", "8761h"} {
		t.Run("reject "+value, func(t *testing.T) {
			v := validEnv()
			v["SESSION_TTL"] = value
			if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "SESSION_TTL") {
				t.Fatalf("SESSION_TTL=%s error = %v, want SESSION_TTL error", value, err)
			}
		})
	}
}

func TestLoadConfigWebRTC(t *testing.T) {
	cfg, err := LoadConfig(env(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.WebRTC.Enabled {
		t.Fatal("WebRTC must be disabled by default")
	}

	// Enabling without explicit addresses attempts safe auto-detection of one
	// tailnet IPv4; when none can be proven it stays disabled with HTTP fallback
	// rather than failing startup or binding a wildcard.
	auto := validEnv()
	auto["WEBRTC_ENABLED"] = "true"
	cfg, err = LoadConfig(env(auto))
	if err != nil {
		t.Fatalf("auto WebRTC config: %v", err)
	}
	if cfg.WebRTC.Enabled && (cfg.WebRTC.BindIP == "" || cfg.WebRTC.UDPPort == 0) {
		t.Fatalf("auto-enabled WebRTC lacks explicit bind/port: %+v", cfg.WebRTC)
	}
	if !cfg.WebRTC.Enabled && cfg.WebRTCSkipReason == "" {
		t.Fatal("auto-skipped WebRTC should record a reason")
	}

	v := validEnv()
	v["WEBRTC_ENABLED"] = "true"
	v["WEBRTC_BIND_IP"] = "100.64.0.10"
	v["WEBRTC_ADVERTISE_IP"] = "100.64.0.10"
	v["WEBRTC_UDP_PORT"] = "7887"
	cfg, err = LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.WebRTC.Enabled || cfg.WebRTC.BindIP != "100.64.0.10" || cfg.WebRTC.AdvertiseIP != "100.64.0.10" ||
		cfg.WebRTC.UDPPort != 7887 || cfg.WebRTC.TestLoopback {
		t.Fatalf("webrtc config = %+v", cfg.WebRTC)
	}

	loop := validEnv()
	loop["WEBRTC_ENABLED"] = "true"
	loop["WEBRTC_TEST_LOOPBACK"] = "true"
	loop["WEBRTC_BIND_IP"] = "127.0.0.1"
	loop["WEBRTC_ADVERTISE_IP"] = "127.0.0.1"
	loop["WEBRTC_UDP_PORT"] = "7887"
	loop["WEBRTC_IDLE_TIMEOUT"] = "5s"
	cfg, err = LoadConfig(env(loop))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.WebRTC.TestLoopback || cfg.WebRTC.IdleTimeout != 5*time.Second {
		t.Fatalf("loopback webrtc config = %+v", cfg.WebRTC)
	}

	cases := []struct {
		name   string
		mutate func(map[string]string)
		want   string
	}{
		{"missing bind", func(v map[string]string) { delete(v, "WEBRTC_BIND_IP") }, "WEBRTC_BIND_IP"},
		{"missing advertise", func(v map[string]string) { delete(v, "WEBRTC_ADVERTISE_IP") }, "WEBRTC_ADVERTISE_IP"},
		{"missing port", func(v map[string]string) { delete(v, "WEBRTC_UDP_PORT") }, "WEBRTC_UDP_PORT"},
		{"public bind", func(v map[string]string) { v["WEBRTC_BIND_IP"] = "203.0.113.9" }, "WEBRTC_BIND_IP"},
		{"public advertise", func(v map[string]string) { v["WEBRTC_ADVERTISE_IP"] = "8.8.8.8" }, "WEBRTC_ADVERTISE_IP"},
		{"loopback without flag", func(v map[string]string) {
			v["WEBRTC_BIND_IP"] = "127.0.0.1"
			v["WEBRTC_ADVERTISE_IP"] = "127.0.0.1"
		}, "WEBRTC_BIND_IP"},
		{"loopback test production", func(v map[string]string) {
			v["APP_ENV"] = "production"
			v["WEBRTC_TEST_LOOPBACK"] = "true"
			v["WEBRTC_BIND_IP"] = "127.0.0.1"
			v["WEBRTC_ADVERTISE_IP"] = "127.0.0.1"
		}, "APP_ENV=development"},
		{"mono channels", func(v map[string]string) { v["AUDIO_CHANNELS"] = "1" }, "AUDIO_CHANNELS"},
		{"idle too short", func(v map[string]string) { v["WEBRTC_IDLE_TIMEOUT"] = "100ms" }, "WEBRTC_IDLE_TIMEOUT"},
		{"idle too long", func(v map[string]string) { v["WEBRTC_IDLE_TIMEOUT"] = "5m" }, "WEBRTC_IDLE_TIMEOUT"},
		{"bad boolean", func(v map[string]string) { v["WEBRTC_ENABLED"] = "maybe" }, "WEBRTC_ENABLED"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			values := map[string]string{}
			for k, val := range v {
				values[k] = val
			}
			tc.mutate(values)
			_, err := LoadConfig(env(values))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("LoadConfig() = %v, want error containing %q", err, tc.want)
			}
		})
	}
}

func stubWebRTCDetection(t *testing.T, tailnetIP, tailnetReason, privateIP, privateReason string) {
	t.Helper()
	oldTailnet, oldPrivate := lookupTailnetIPv4, lookupPrivateIPv4
	lookupTailnetIPv4 = func() (string, string) { return tailnetIP, tailnetReason }
	lookupPrivateIPv4 = func() (string, string) { return privateIP, privateReason }
	t.Cleanup(func() {
		lookupTailnetIPv4, lookupPrivateIPv4 = oldTailnet, oldPrivate
	})
}

func TestLoadConfigWebRTCAuto(t *testing.T) {
	// Auto without a host IP uses a unique visible tailnet IPv4.
	stubWebRTCDetection(t, "100.64.0.10", "", "", "")
	v := validEnv()
	v["WEBRTC_ENABLED"] = "auto"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatalf("auto tailnet config: %v", err)
	}
	if !cfg.WebRTC.Enabled || !cfg.WebRTC.Auto ||
		cfg.WebRTC.BindIP != "100.64.0.10" ||
		cfg.WebRTC.AdvertiseIP != "100.64.0.10" ||
		cfg.WebRTC.UDPPort != 50123 || cfg.WebRTC.TestLoopback {
		t.Fatalf("auto tailnet webrtc config = %+v", cfg.WebRTC)
	}

	// Auto with WEBRTC_HOST_IP binds the discovered private container
	// address and advertises the configured host tailnet IP.
	stubWebRTCDetection(t, "100.64.0.10", "", "172.17.0.2", "")
	v = validEnv()
	v["WEBRTC_ENABLED"] = "auto"
	v["WEBRTC_HOST_IP"] = "100.64.10.20"
	cfg, err = LoadConfig(env(v))
	if err != nil {
		t.Fatalf("auto host-ip config: %v", err)
	}
	if !cfg.WebRTC.Enabled || !cfg.WebRTC.Auto ||
		cfg.WebRTC.BindIP != "172.17.0.2" ||
		cfg.WebRTC.AdvertiseIP != "100.64.10.20" ||
		cfg.WebRTC.UDPPort != 50123 {
		t.Fatalf("auto host-ip webrtc config = %+v", cfg.WebRTC)
	}

	// Missing private container address only skips WebRTC; HTTP startup stays
	// valid and no fixed port or wildcard bind is configured.
	stubWebRTCDetection(t, "", "", "", "no unique private container IPv4 is visible; HTTP transport remains available")
	v = validEnv()
	v["WEBRTC_ENABLED"] = "auto"
	v["WEBRTC_HOST_IP"] = "100.64.10.20"
	cfg, err = LoadConfig(env(v))
	if err != nil {
		t.Fatalf("auto host-ip skip config: %v", err)
	}
	if cfg.WebRTC.Enabled || cfg.WebRTC.BindIP != "" ||
		!strings.Contains(cfg.WebRTCSkipReason, "private container IPv4") {
		t.Fatalf("auto host-ip skip = %+v / %q", cfg.WebRTC, cfg.WebRTCSkipReason)
	}

	// Missing visible tailnet without WEBRTC_HOST_IP also skips cleanly.
	stubWebRTCDetection(t, "", "no unique tailnet IPv4 is visible to this container; HTTP transport remains available", "172.17.0.2", "")
	v = validEnv()
	v["WEBRTC_ENABLED"] = "auto"
	cfg, err = LoadConfig(env(v))
	if err != nil {
		t.Fatalf("auto tailnet skip config: %v", err)
	}
	if cfg.WebRTC.Enabled || !strings.Contains(cfg.WebRTCSkipReason, "tailnet IPv4") {
		t.Fatalf("auto tailnet skip = %+v / %q", cfg.WebRTC, cfg.WebRTCSkipReason)
	}

	// Explicit off stays off even when a host IP is supplied.
	stubWebRTCDetection(t, "100.64.0.10", "", "172.17.0.2", "")
	v = validEnv()
	v["WEBRTC_ENABLED"] = "false"
	v["WEBRTC_HOST_IP"] = "100.64.10.20"
	cfg, err = LoadConfig(env(v))
	if err != nil {
		t.Fatalf("explicit off config: %v", err)
	}
	if cfg.WebRTC.Enabled || cfg.WebRTC.Auto {
		t.Fatalf("explicit off webrtc config = %+v", cfg.WebRTC)
	}

	// Invalid host IPs fail configuration validation instead of publishing or
	// binding an unsafe address.
	for _, host := range []string{"8.8.8.8", "0.0.0.0", "127.0.0.1", "::1", "not-an-ip", "100.64.0"} {
		v = validEnv()
		v["WEBRTC_ENABLED"] = "auto"
		v["WEBRTC_HOST_IP"] = host
		if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "WEBRTC_HOST_IP") {
			t.Fatalf("WEBRTC_HOST_IP=%q error = %v, want WEBRTC_HOST_IP error", host, err)
		}
	}

	// Auto cannot silently mix with explicit network settings.
	v = validEnv()
	v["WEBRTC_ENABLED"] = "auto"
	v["WEBRTC_BIND_IP"] = "100.64.0.10"
	v["WEBRTC_ADVERTISE_IP"] = "100.64.0.10"
	v["WEBRTC_UDP_PORT"] = "7887"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "WEBRTC_ENABLED=auto") {
		t.Fatalf("auto with explicit network settings error = %v", err)
	}

	// Explicit strict config still rejects a private bind address.
	v = validEnv()
	v["WEBRTC_ENABLED"] = "true"
	v["WEBRTC_BIND_IP"] = "172.17.0.2"
	v["WEBRTC_ADVERTISE_IP"] = "100.64.0.10"
	v["WEBRTC_UDP_PORT"] = "50123"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "WEBRTC_BIND_IP") {
		t.Fatalf("strict private bind error = %v", err)
	}
}

func TestLoadConfigPulseDefaultDevice(t *testing.T) {
	v := validEnv()
	v["AUDIO_SOURCE"] = "pulse"
	delete(v, "AUDIO_DEVICE")
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Audio.Device != "remote_audio.monitor" {
		t.Fatalf("device = %q", cfg.Audio.Device)
	}
}

func TestLoadConfigRejects(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(map[string]string)
		want   string
	}{
		{"missing token", func(v map[string]string) { delete(v, "CONTROL_TOKEN") }, "CONTROL_TOKEN"},
		{"short token", func(v map[string]string) { v["CONTROL_TOKEN"] = "short" }, "CONTROL_TOKEN"},
		{"same as auth token", func(v map[string]string) {
			v["AUTH_TOKEN"] = v["CONTROL_TOKEN"]
		}, "must differ from AUTH_TOKEN"},
		{"bad provider", func(v map[string]string) { v["CONTROL_PROVIDER"] = "spotify" }, "CONTROL_PROVIDER"},
		{"bad origin path", func(v map[string]string) { v["CONTROL_ORIGIN"] = "https://example.com/control" }, "CONTROL_ORIGIN"},
		{"bad origin scheme", func(v map[string]string) { v["CONTROL_ORIGIN"] = "ftp://example.com" }, "CONTROL_ORIGIN"},
		{"bad uid", func(v map[string]string) { v["MPRIS_EXPECTED_UID"] = "abc" }, "MPRIS_EXPECTED_UID"},
		{"bad bitrate", func(v map[string]string) { v["AUDIO_BITRATE"] = "64" }, "AUDIO_BITRATE"},
		{"bad sample rate", func(v map[string]string) { v["AUDIO_SAMPLE_RATE"] = "44100" }, "AUDIO_SAMPLE_RATE"},
		{"device with synthetic", func(v map[string]string) { v["AUDIO_DEVICE"] = "x" }, "AUDIO_DEVICE"},
		{"file missing", func(v map[string]string) {
			v["AUDIO_SOURCE"] = "file"
			v["AUDIO_FILE"] = "definitely-missing-file.ogg"
		}, "AUDIO_FILE"},
		{"bad stale", func(v map[string]string) { v["CONTROL_STALE_AFTER"] = "1s" }, "CONTROL_STALE_AFTER"},
		{"bad mutation rate", func(v map[string]string) { v["CONTROL_MUTATION_RATE"] = "0" }, "CONTROL_MUTATION_RATE"},
		{"bad login rate", func(v map[string]string) { v["CONTROL_LOGIN_RATE"] = "0" }, "CONTROL_LOGIN_RATE"},
		{"bad listener grace", func(v map[string]string) { v["LISTENER_GRACE"] = "0s" }, "LISTENER_GRACE"},
		{"bad recovery window", func(v map[string]string) { v["LISTENER_RECOVERY_WINDOW"] = "1s" }, "LISTENER_RECOVERY_WINDOW"},
		{"window below grace", func(v map[string]string) {
			v["LISTENER_GRACE"] = "30s"
			v["LISTENER_RECOVERY_WINDOW"] = "10s"
		}, "at least LISTENER_GRACE"},
		{"bad sse interval", func(v map[string]string) { v["SSE_POSITION_INTERVAL"] = "100ms" }, "SSE_POSITION_INTERVAL"},
		{"bad keepalive", func(v map[string]string) { v["SSE_KEEPALIVE"] = "1s" }, "SSE_KEEPALIVE"},
		{"bad queue", func(v map[string]string) { v["SSE_QUEUE"] = "0" }, "SSE_QUEUE"},
		{"bad state poll", func(v map[string]string) { v["CONTROL_STATE_POLL"] = "1ms" }, "CONTROL_STATE_POLL"},
		{"relative state file", func(v map[string]string) { v["CONTROL_STATE_FILE"] = "sessions.json" }, "CONTROL_STATE_FILE"},
		{"pair ttl too short", func(v map[string]string) { v["CONTROL_PAIR_TTL"] = "5s" }, "CONTROL_PAIR_TTL"},
		{"pair ttl too long", func(v map[string]string) { v["CONTROL_PAIR_TTL"] = "1h" }, "CONTROL_PAIR_TTL"},
		{"paired ttl too short", func(v map[string]string) { v["CONTROL_PAIRED_TTL"] = "5m" }, "CONTROL_PAIRED_TTL"},
		{"bad pair rate", func(v map[string]string) { v["CONTROL_PAIR_RATE"] = "0" }, "CONTROL_PAIR_RATE"},
		{"bad pair exchange rate", func(v map[string]string) { v["CONTROL_PAIR_EXCHANGE_RATE"] = "0" }, "CONTROL_PAIR_EXCHANGE_RATE"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			v := validEnv()
			tc.mutate(v)
			_, err := LoadConfig(env(v))
			if err == nil {
				t.Fatal("expected error")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not contain %q", err, tc.want)
			}
		})
	}
}

func TestLoadConfigProductionGates(t *testing.T) {
	v := validEnv()
	v["APP_ENV"] = "production"
	v["CONTROL_PROVIDER"] = ProviderMPRIS
	v["CONTROL_TOKEN"] = "dev-insecure-control-token-change-me"
	v["CONTROL_ALLOWED_HOSTS"] = "example.com:8444"
	v["CONTROL_COOKIE_SECURE"] = "true"

	_, err := LoadConfig(env(v))
	if err == nil || !strings.Contains(err.Error(), "development placeholder") {
		t.Fatalf("dev token in production: %v", err)
	}

	v["CONTROL_TOKEN"] = "0123456789abcdef"
	delete(v, "CONTROL_ALLOWED_HOSTS")
	_, err = LoadConfig(env(v))
	if err == nil || !strings.Contains(err.Error(), "CONTROL_ALLOWED_HOSTS") {
		t.Fatalf("missing production hosts: %v", err)
	}

	v["CONTROL_ALLOWED_HOSTS"] = "example.com:8444"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.SecureCookies {
		t.Fatal("production cookies should be Secure")
	}

	v["CONTROL_PROVIDER"] = ProviderMock
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "development-only") {
		t.Fatalf("mock provider in production: %v", err)
	}
}

func TestLoadConfigRequireUID(t *testing.T) {
	v := validEnv()
	v["CONTROL_PROVIDER"] = ProviderMPRIS
	v["MPRIS_REQUIRE_UID"] = "true"
	_, err := LoadConfig(env(v))
	if err == nil || !strings.Contains(err.Error(), "MPRIS_EXPECTED_UID") {
		t.Fatalf("require uid without expected uid: %v", err)
	}

	v["MPRIS_EXPECTED_UID"] = "1000"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.RequireUID || !cfg.HasExpectedUID || cfg.ExpectedUID != 1000 {
		t.Fatalf("uid config = %+v", cfg)
	}
}

func TestLoadConfigSocketSource(t *testing.T) {
	v := validEnv()
	v["AUDIO_SOURCE"] = SourceSocket
	v["AUDIO_SOCKET"] = "/run/audiocontrol/pcm"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.SocketPath != "/run/audiocontrol/pcm" {
		t.Fatalf("socket = %q", cfg.SocketPath)
	}

	delete(v, "AUDIO_SOCKET")
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "AUDIO_SOCKET") {
		t.Fatalf("missing socket: %v", err)
	}
	v["AUDIO_SOCKET"] = "relative.sock"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "absolute") {
		t.Fatalf("relative socket: %v", err)
	}
	v["AUDIO_SOCKET"] = "/run/audiocontrol/pcm"
	v["AUDIO_CHANNELS"] = "1"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "AUDIO_CHANNELS") {
		t.Fatalf("socket with mono: %v", err)
	}
	v["AUDIO_CHANNELS"] = "2"
	v["AUDIO_DEVICE"] = "remote_audio.monitor"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "AUDIO_DEVICE") {
		t.Fatalf("socket with device: %v", err)
	}
}

func TestProductionBridgeConfig(t *testing.T) {
	production := map[string]string{
		"APP_ENV":               "production",
		"CONTROL_TOKEN":         "0123456789abcdef0123456789abcdef",
		"CONTROL_PROVIDER":      ProviderMPRIS,
		"CONTROL_ALLOWED_HOSTS": "audio.example.ts.net:8444",
		"AUDIO_SOURCE":          "synthetic",
		"BRIDGE_SOCKET":         "/run/audiocontrol/bridge.sock",
		"BRIDGE_TOKEN_FILE":     "/run/audiocontrol/bridge.token",
	}

	production["CONTROL_SETUP_FILE"] = "/var/lib/audiocontrol/setup.json"
	cfg, err := LoadConfig(env(production))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.ManagedSetup || cfg.BridgeSocket != production["BRIDGE_SOCKET"] || cfg.BridgeTokenFile != production["BRIDGE_TOKEN_FILE"] {
		t.Fatal("expected managed setup and configured bridge even with an explicit token")
	}

	// The expected UID is the player's, never the control's own uid.
	if uid := os.Getuid(); uid >= 0 {
		production["MPRIS_EXPECTED_UID"] = strconv.Itoa(uid)
		production["MPRIS_REQUIRE_UID"] = "true"
		if _, err := LoadConfig(env(production)); err == nil || !strings.Contains(err.Error(), "player uid") {
			t.Fatalf("self uid as expected player: %v", err)
		}
	}
}

func TestLoadConfigBridge(t *testing.T) {
	v := validEnv()
	v["BRIDGE_SOCKET"] = "/run/audiocontrol/bridge.sock"
	v["BRIDGE_TOKEN_FILE"] = "/run/audiocontrol/bridge.token"
	v["BRIDGE_TIMEOUT"] = "18s"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BridgeSocket == "" || cfg.BridgeTokenFile == "" || cfg.BridgeTimeout != 18*time.Second {
		t.Fatalf("bridge config = %+v", cfg)
	}

	delete(v, "BRIDGE_TOKEN_FILE")
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "BRIDGE_TOKEN_FILE") {
		t.Fatalf("socket without token file: %v", err)
	}
	v["BRIDGE_TOKEN_FILE"] = "relative.token"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "absolute") {
		t.Fatalf("relative token file: %v", err)
	}
	v["BRIDGE_TOKEN_FILE"] = "/run/audiocontrol/bridge.token"
	v["BRIDGE_SOCKET"] = "relative.sock"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "absolute") {
		t.Fatalf("relative socket: %v", err)
	}
	v["BRIDGE_SOCKET"] = "/run/audiocontrol/bridge.sock"
	v["BRIDGE_TIMEOUT"] = "1s"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "BRIDGE_TIMEOUT") {
		t.Fatalf("short bridge timeout: %v", err)
	}
}

func TestLoadConfigLifecycle(t *testing.T) {
	v := validEnv()
	v["LIFECYCLE_SOCKET"] = "/run/audiocontrol/lifecycle.sock"
	v["LIFECYCLE_TOKEN"] = "fedcba9876543210"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LifecycleSocket == "" || cfg.LifecycleToken == "" {
		t.Fatalf("lifecycle config = %+v", cfg)
	}

	v["LIFECYCLE_TOKEN"] = "short"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "LIFECYCLE_TOKEN") {
		t.Fatalf("short lifecycle token: %v", err)
	}
	v["LIFECYCLE_TOKEN"] = ""
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "LIFECYCLE_TOKEN") {
		t.Fatalf("missing lifecycle token: %v", err)
	}
	delete(v, "LIFECYCLE_SOCKET")
	v["LIFECYCLE_TOKEN"] = "fedcba9876543210"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "LIFECYCLE_SOCKET") {
		t.Fatalf("token without socket: %v", err)
	}
	v["LIFECYCLE_SOCKET"] = "/run/audiocontrol/lifecycle.sock"
	v["LIFECYCLE_TOKEN"] = v["CONTROL_TOKEN"]
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "must differ") {
		t.Fatalf("same lifecycle/control token: %v", err)
	}
}

func TestLoadConfigOriginAndHosts(t *testing.T) {
	v := validEnv()
	v["CONTROL_ORIGIN"] = "https://control.example.ts.net:8444/"
	v["CONTROL_ALLOWED_HOSTS"] = " control.example.ts.net:8444, 127.0.0.1:8090 "
	v["MPRIS_EXPECTED_UID"] = "1000"
	v["CONTROL_COOKIE_SECURE"] = "true"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AllowedOrigin != "https://control.example.ts.net:8444" {
		t.Fatalf("origin = %q", cfg.AllowedOrigin)
	}
	if len(cfg.AllowedHosts) != 2 || cfg.AllowedHosts[0] != "control.example.ts.net:8444" {
		t.Fatalf("hosts = %v", cfg.AllowedHosts)
	}
	if !cfg.HasExpectedUID || cfg.ExpectedUID != 1000 {
		t.Fatalf("uid = %d/%v", cfg.ExpectedUID, cfg.HasExpectedUID)
	}
	if !cfg.SecureCookies {
		t.Fatal("expected SecureCookies")
	}
}

func TestLoadConfigDiscoveryLimit(t *testing.T) {
	v := validEnv()
	v["CONTROL_DISCOVERY_RATE"] = "0"
	if _, err := LoadConfig(env(v)); err == nil || !strings.Contains(err.Error(), "CONTROL_DISCOVERY_RATE") {
		t.Fatalf("zero discovery rate: %v", err)
	}
	v["CONTROL_DISCOVERY_RATE"] = "200"
	cfg, err := LoadConfig(env(v))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DiscoveryLimit != 200 {
		t.Fatalf("DiscoveryLimit = %d, want 200", cfg.DiscoveryLimit)
	}
}
