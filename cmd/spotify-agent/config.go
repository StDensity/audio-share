package main

import (
	"fmt"
	"path"
	"strings"
	"time"
)

const (
	defaultSocketPath = "/run/audiocontrol/lifecycle.sock"
	// The pidfile is container-local on purpose: it records a PID in this
	// container's PID namespace. Putting it on the shared volume would let a
	// new container adopt a PID from a different namespace.
	defaultPIDFile            = "/run/user/1000/spotify-agent.pid"
	defaultSpotifyBin         = "spotify"
	defaultIdleTimeout        = 30 * time.Minute
	defaultStartTimeout       = 45 * time.Second
	defaultStopTimeout        = 5 * time.Second
	defaultMPRISName          = "org.mpris.MediaPlayer2.spotify"
	defaultLogLevel           = "info"
	defaultStartProbeInterval = 250 * time.Millisecond
	defaultIdleCheckInterval  = 30 * time.Second

	// defaultDesktopTTL bounds the temporary noVNC session. The hard maximum is
	// enforced by validation: a remote desktop is a privileged, time-boxed
	// fallback, never a long-lived service.
	defaultDesktopTTL = 10 * time.Minute
	maxDesktopTTL     = 15 * time.Minute
)

// Config is the agent configuration. Only the exported environment contract is
// loaded from the process environment; the probe and idle-check intervals are
// internal tuning values that tests may override.
type Config struct {
	Env           string
	SocketPath    string
	Token         string
	SpotifyBin    string
	PIDFile       string
	LoginQRScript string
	IdleTimeout   time.Duration
	StartTimeout  time.Duration
	StopTimeout   time.Duration
	MPRISName     string
	LogLevel      string
	DesktopTTL    time.Duration

	StartProbeInterval time.Duration
	IdleCheckInterval  time.Duration
}

// LoadConfig reads and validates the agent environment. All problems are
// reported together so a misconfigured container fails once with an actionable
// message.
func LoadConfig(lookup func(string) (string, bool)) (Config, error) {
	l := &configLoader{lookup: lookup}
	c := Config{
		Env:                strings.ToLower(strings.TrimSpace(l.str("APP_ENV", "development"))),
		SocketPath:         strings.TrimSpace(l.str("LIFECYCLE_SOCKET", defaultSocketPath)),
		Token:              strings.TrimSpace(l.str("LIFECYCLE_TOKEN", "")),
		SpotifyBin:         strings.TrimSpace(l.str("SPOTIFY_BIN", defaultSpotifyBin)),
		PIDFile:            strings.TrimSpace(l.str("SPOTIFY_PID_FILE", defaultPIDFile)),
		LoginQRScript:      strings.TrimSpace(l.str("LOGIN_QR_SCRIPT", "")),
		IdleTimeout:        l.duration("SPOTIFY_IDLE_TIMEOUT", defaultIdleTimeout),
		StartTimeout:       l.duration("SPOTIFY_START_TIMEOUT", defaultStartTimeout),
		StopTimeout:        l.duration("SPOTIFY_STOP_TIMEOUT", defaultStopTimeout),
		MPRISName:          strings.TrimSpace(l.str("MPRIS_NAME", defaultMPRISName)),
		LogLevel:           strings.ToLower(strings.TrimSpace(l.str("LOG_LEVEL", defaultLogLevel))),
		DesktopTTL:         l.duration("DESKTOP_TTL", defaultDesktopTTL),
		StartProbeInterval: defaultStartProbeInterval,
		IdleCheckInterval:  defaultIdleCheckInterval,
	}

	errs := append(l.errs, c.validate()...)
	if len(errs) > 0 {
		parts := make([]string, 0, len(errs))
		for _, err := range errs {
			parts = append(parts, err.Error())
		}
		return Config{}, fmt.Errorf("invalid spotify-agent configuration:\n  - %s", strings.Join(parts, "\n  - "))
	}
	return c, nil
}

func (c Config) withDefaults() Config {
	if strings.TrimSpace(c.SocketPath) == "" {
		c.SocketPath = defaultSocketPath
	}
	if strings.TrimSpace(c.SpotifyBin) == "" {
		c.SpotifyBin = defaultSpotifyBin
	}
	if strings.TrimSpace(c.MPRISName) == "" {
		c.MPRISName = defaultMPRISName
	}
	if c.IdleTimeout <= 0 {
		c.IdleTimeout = defaultIdleTimeout
	}
	if c.StartTimeout <= 0 {
		c.StartTimeout = defaultStartTimeout
	}
	if c.StopTimeout <= 0 {
		c.StopTimeout = defaultStopTimeout
	}
	if c.StartProbeInterval <= 0 {
		c.StartProbeInterval = defaultStartProbeInterval
	}
	if c.IdleCheckInterval <= 0 {
		c.IdleCheckInterval = defaultIdleCheckInterval
	}
	if strings.TrimSpace(c.LogLevel) == "" {
		c.LogLevel = defaultLogLevel
	}
	if c.DesktopTTL <= 0 {
		c.DesktopTTL = defaultDesktopTTL
	}
	if c.DesktopTTL > maxDesktopTTL {
		c.DesktopTTL = maxDesktopTTL
	}
	return c
}

func (c Config) validate() []error {
	var errs []error
	add := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }

	if c.SocketPath == "" {
		add("LIFECYCLE_SOCKET must not be empty")
	}
	if c.SpotifyBin == "" {
		add("SPOTIFY_BIN must not be empty")
	}
	if c.MPRISName == "" {
		add("MPRIS_NAME must not be empty")
	}
	if c.LoginQRScript != "" && !path.IsAbs(c.LoginQRScript) {
		add("LOGIN_QR_SCRIPT must be an absolute path, got %q", c.LoginQRScript)
	}
	if c.PIDFile != "" && !path.IsAbs(c.PIDFile) {
		add("SPOTIFY_PID_FILE must be an absolute path, got %q", c.PIDFile)
	}
	if len(c.Token) < 16 {
		add("LIFECYCLE_TOKEN must be set to at least 16 characters (generate one with: openssl rand -hex 32)")
	} else if strings.ContainsAny(c.Token, " \t\r\n") {
		add("LIFECYCLE_TOKEN must not contain whitespace")
	} else if c.Env == "production" && isDevelopmentToken(c.Token) {
		add("LIFECYCLE_TOKEN must not be a development placeholder in production")
	}
	if c.IdleTimeout <= 0 {
		add("SPOTIFY_IDLE_TIMEOUT must be greater than zero, got %s", c.IdleTimeout)
	}
	if c.StartTimeout <= 0 {
		add("SPOTIFY_START_TIMEOUT must be greater than zero, got %s", c.StartTimeout)
	}
	if c.StopTimeout <= 0 {
		add("SPOTIFY_STOP_TIMEOUT must be greater than zero, got %s", c.StopTimeout)
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		add("LOG_LEVEL must be one of debug, info, warn, error; got %q", c.LogLevel)
	}
	if c.DesktopTTL <= 0 {
		add("DESKTOP_TTL must be greater than zero, got %s", c.DesktopTTL)
	} else if c.DesktopTTL > maxDesktopTTL {
		add("DESKTOP_TTL must not exceed %s, got %s", maxDesktopTTL, c.DesktopTTL)
	}
	return errs
}

func isDevelopmentToken(token string) bool {
	switch token {
	case "dev-insecure-lifecycle-token-change-me",
		"dev-insecure-control-token-change-me",
		"dev-insecure-token-change-me":
		return true
	}
	return strings.HasPrefix(token, "dev-") && strings.Contains(token, "insecure")
}

type configLoader struct {
	lookup func(string) (string, bool)
	errs   []error
}

func (l *configLoader) str(key, def string) string {
	if v, ok := l.lookup(key); ok && v != "" {
		return v
	}
	return def
}

func (l *configLoader) duration(key string, def time.Duration) time.Duration {
	raw, ok := l.lookup(key)
	if !ok {
		return def
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return def
	}
	v, err := time.ParseDuration(raw)
	if err != nil {
		l.errs = append(l.errs, fmt.Errorf("%s: %q is not a duration (examples: 30s, 5m, 1h)", key, raw))
		return def
	}
	return v
}
