package control

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"audiostream/internal/config"
	"audiostream/internal/webrtc"
)

// Provider names accepted by CONTROL_PROVIDER.
const (
	ProviderMPRIS = "mpris"
	ProviderMock  = "mock"
)

// SourceSocket selects the capture-only Unix PCM sidecar. The shared audio
// config records the supported source names.
const SourceSocket = "socket"

// Config is the control service configuration: the control token, cookies,
// provider, bridge and WebRTC transport are private to this service.
type Config struct {
	Env               string
	LogLevel          string
	HTTPAddr          string
	Token             string
	SessionTTL        time.Duration
	SecureCookies     bool
	AllowedOrigin     string
	AllowedHosts      []string
	Provider          string
	MPRISName         string
	ExpectedUID       uint32
	HasExpectedUID    bool
	RequireUID        bool
	FFmpegPath        string
	ShutdownTimeout   time.Duration
	MaxClients        int
	WriteTimeout      time.Duration
	MutationLimit     int
	LoginLimit        int
	DiscoveryLimit    int
	StaleAfter        time.Duration
	SocketPath        string
	LifecycleSocket   string
	LifecycleToken    string
	BridgeSocket      string
	BridgeTokenFile   string
	BridgeTimeout     time.Duration
	DiscoveryApproved bool
	discoveryDisabled bool // Explicit opt-out takes precedence over saved setup.
	// BridgeEnabled is false only when ENABLE_BRIDGE=0/false (legacy
	// MPRIS-only installations). Fresh installs enable the bridge plumbing and
	// gate access on the runtime setup acknowledgement.
	BridgeEnabled bool

	// ManagedSetup is true when this service generated/persisted its own
	// control token (fresh Docker install). The browser must complete the
	// one-time local setup claim before discovery is enabled.
	ManagedSetup bool
	TokenFile    string
	// LifecycleTokenFile is the shared-volume fallback used by fresh Compose
	// installs to share a generated lifecycle token with the Spotify runtime.
	LifecycleTokenFile string
	// SetupFile persists the first-run claim/discovery acknowledgement in the
	// control service's private state volume.
	SetupFile string

	// Listener-session and event policy. These bound automatic recovery and SSE
	// fan-out; they never affect the standalone streaming server.
	ListenerGrace          time.Duration
	ListenerRecoveryWindow time.Duration
	SSEPositionInterval    time.Duration
	SSEKeepalive           time.Duration
	SSEQueue               int
	StatePoll              time.Duration

	// DesktopTTL caps a temporary noVNC authorization in addition to the
	// agent's own expiry. It is deliberately short-lived.
	DesktopTTL time.Duration
	// DesktopAttachGrace is how long an authorization may stay unattached
	// before a new start may replace it. Zero uses the built-in default.
	DesktopAttachGrace time.Duration

	// Credential state is isolated from Spotify and the shared bridge. When
	// StateFile is empty the service keeps revocable sessions in memory only;
	// production deployments should mount a private writable state volume and
	// point StateFile at a file inside it.
	StateFile         string
	PairGrantTTL      time.Duration
	PairedSessionTTL  time.Duration
	PairLimit         int
	PairExchangeLimit int

	Audio config.Audio

	// Production Compose selects Auto. WebRTC uses a single scoped UDP port
	// and advertises a tailnet IPv4 without STUN/TURN.
	WebRTC webrtc.Config
	// WebRTCSkipReason explains why an auto-configured WebRTC listener was not
	// enabled while HTTP remains available as the fallback.
	WebRTCSkipReason string
}

// LoadConfig reads and validates the control service environment. Every
// problem is reported together so a misconfigured container fails with one
// actionable message.
func LoadConfig(getenv func(string) string) (*Config, error) {
	l := &loader{getenv: getenv}

	source := strings.ToLower(strings.TrimSpace(l.str("AUDIO_SOURCE", config.SourcePulse)))
	device := strings.TrimSpace(l.str("AUDIO_DEVICE", ""))
	if source == config.SourcePulse && device == "" {
		device = "remote_audio.monitor"
	}
	webRTCEnabled, webRTCForceAuto, webRTCErr := parseWebRTCEnabled(getenv("WEBRTC_ENABLED"))
	if webRTCErr != nil {
		l.errf("%v", webRTCErr)
		webRTCEnabled = false
	}

	c := &Config{
		Env:                strings.ToLower(strings.TrimSpace(l.str("APP_ENV", config.EnvDevelopment))),
		LogLevel:           strings.ToLower(strings.TrimSpace(l.str("LOG_LEVEL", "info"))),
		Token:              strings.TrimSpace(l.str("CONTROL_TOKEN", "")),
		SessionTTL:         l.duration("SESSION_TTL", 12*time.Hour),
		ShutdownTimeout:    l.duration("SHUTDOWN_TIMEOUT", 10*time.Second),
		MaxClients:         l.int("MAX_CLIENTS", 4),
		WriteTimeout:       l.duration("WRITE_TIMEOUT", 10*time.Second),
		Provider:           strings.ToLower(strings.TrimSpace(l.str("CONTROL_PROVIDER", ProviderMPRIS))),
		MPRISName:          strings.TrimSpace(l.str("MPRIS_NAME", "org.mpris.MediaPlayer2.spotify")),
		FFmpegPath:         strings.TrimSpace(l.str("FFMPEG_PATH", "ffmpeg")),
		MutationLimit:      l.int("CONTROL_MUTATION_RATE", 120),
		LoginLimit:         l.int("CONTROL_LOGIN_RATE", 5),
		DiscoveryLimit:     l.int("CONTROL_DISCOVERY_RATE", 120),
		StaleAfter:         l.duration("CONTROL_STALE_AFTER", 12*time.Second),
		SocketPath:         strings.TrimSpace(l.str("AUDIO_SOCKET", "")),
		LifecycleSocket:    strings.TrimSpace(l.str("LIFECYCLE_SOCKET", "")),
		LifecycleToken:     strings.TrimSpace(l.str("LIFECYCLE_TOKEN", "")),
		LifecycleTokenFile: strings.TrimSpace(l.str("LIFECYCLE_TOKEN_FILE", "")),
		TokenFile:          strings.TrimSpace(l.str("CONTROL_TOKEN_FILE", "")),
		SetupFile:          strings.TrimSpace(l.str("CONTROL_SETUP_FILE", "")),
		BridgeSocket:       strings.TrimSpace(l.str("BRIDGE_SOCKET", "")),
		BridgeTokenFile:    strings.TrimSpace(l.str("BRIDGE_TOKEN_FILE", "")),
		BridgeTimeout:      l.duration("BRIDGE_TIMEOUT", 20*time.Second),

		ListenerGrace:          l.duration("LISTENER_GRACE", 5*time.Second),
		ListenerRecoveryWindow: l.duration("LISTENER_RECOVERY_WINDOW", 30*time.Second),
		SSEPositionInterval:    l.duration("SSE_POSITION_INTERVAL", 2*time.Second),
		SSEKeepalive:           l.duration("SSE_KEEPALIVE", 15*time.Second),
		SSEQueue:               l.int("SSE_QUEUE", 16),
		StatePoll:              l.duration("CONTROL_STATE_POLL", time.Second),
		DesktopTTL:             l.duration("DESKTOP_SESSION_TTL", desktopDefaultTTL),
		StateFile:              strings.TrimSpace(l.str("CONTROL_STATE_FILE", "")),
		PairGrantTTL:           l.duration("CONTROL_PAIR_TTL", defaultPairGrantTTL),
		PairedSessionTTL:       l.duration("CONTROL_PAIRED_TTL", defaultPairedSessionTTL),
		PairLimit:              l.int("CONTROL_PAIR_RATE", 10),
		PairExchangeLimit:      l.int("CONTROL_PAIR_EXCHANGE_RATE", 10),

		// Defaults are filled after origin parsing so Secure cookies can follow an
		// explicit HTTPS origin while a fresh loopback install works over HTTP.
		WebRTC: webrtc.Config{
			Enabled:      webRTCEnabled,
			BindIP:       strings.TrimSpace(l.str("WEBRTC_BIND_IP", "")),
			AdvertiseIP:  strings.TrimSpace(l.str("WEBRTC_ADVERTISE_IP", "")),
			UDPPort:      l.int("WEBRTC_UDP_PORT", 0),
			TestLoopback: l.boolean("WEBRTC_TEST_LOOPBACK", false),
			IdleTimeout:  l.duration("WEBRTC_IDLE_TIMEOUT", webrtc.DefaultIdleTimeout),
		},

		Audio: config.Audio{
			Source:      source,
			FilePath:    strings.TrimSpace(l.str("AUDIO_FILE", "")),
			Device:      device,
			BitrateKbps: l.int("AUDIO_BITRATE", 128),
			SampleRate:  l.int("AUDIO_SAMPLE_RATE", 48000),
			Channels:    l.int("AUDIO_CHANNELS", 2),
		},
	}

	if addr := strings.TrimSpace(l.str("CONTROL_ADDR", "")); addr != "" {
		c.HTTPAddr = addr
	} else {
		c.HTTPAddr = ":" + strings.TrimSpace(l.str("CONTROL_PORT", "8090"))
	}

	// Fresh Docker installs have no operator-supplied control token. Generate
	// and persist a distinct secret in the private state volume on first start.
	// Explicit legacy/CLI .env tokens keep taking precedence.
	if c.Token == "" && c.TokenFile != "" {
		token, _, err := loadOrCreateSecret(c.TokenFile)
		if err != nil {
			l.errf("CONTROL_TOKEN_FILE: %v", err)
		} else {
			c.Token = token
			c.ManagedSetup = true
		}
	}
	// The fresh Compose stack shares a generated lifecycle token through the
	// shared volume; legacy .env values still take precedence.
	if c.LifecycleToken == "" && c.LifecycleTokenFile != "" {
		token, err := readSharedTokenFile(c.LifecycleTokenFile)
		if err != nil {
			l.errf("LIFECYCLE_TOKEN_FILE: %v", err)
		} else if token != "" {
			c.LifecycleToken = token
		}
	}

	if v := strings.TrimSpace(getenv("CONTROL_COOKIE_SECURE")); v != "" {
		secure, err := strconv.ParseBool(v)
		if err != nil {
			l.errf("CONTROL_COOKIE_SECURE: %q is not a boolean", v)
		}
		c.SecureCookies = secure
	}

	rawDiscoveryApproved := strings.TrimSpace(getenv("DISCOVERY_APPROVED"))
	if rawDiscoveryApproved != "" {
		approved, err := strconv.ParseBool(rawDiscoveryApproved)
		if err != nil {
			l.errf("DISCOVERY_APPROVED: %q is not a boolean", rawDiscoveryApproved)
		}
		c.DiscoveryApproved = approved
	} else if c.Env == config.EnvProduction && c.ManagedSetup {
		// Fresh Docker installs leave this unset; discovery stays gated until
		// the one-time browser setup acknowledgement is persisted.
		c.DiscoveryApproved = false
	}
	c.BridgeEnabled = l.boolean("ENABLE_BRIDGE", true)
	c.discoveryDisabled = !c.BridgeEnabled || (rawDiscoveryApproved != "" && !c.DiscoveryApproved)
	if !c.BridgeEnabled {
		c.BridgeSocket = ""
		c.BridgeTokenFile = ""
	}
	rawHostIP := strings.TrimSpace(getenv("WEBRTC_HOST_IP"))
	hostIP, hostIPErr := parseTailnetIPv4("WEBRTC_HOST_IP", rawHostIP)
	if hostIPErr != nil {
		l.errf("%v", hostIPErr)
	}
	explicitNetwork := c.WebRTC.BindIP != "" || c.WebRTC.AdvertiseIP != "" || c.WebRTC.UDPPort != 0
	if webRTCErr == nil {
		switch {
		case !c.WebRTC.Enabled:
			// Off stays off. WEBRTC_HOST_IP is still syntax-checked above so a
			// bad Compose publish value fails loudly instead of being ignored.
		case c.WebRTC.TestLoopback || explicitNetwork:
			if webRTCForceAuto {
				l.errf("WEBRTC_ENABLED=auto cannot be combined with WEBRTC_BIND_IP, WEBRTC_ADVERTISE_IP, or WEBRTC_UDP_PORT; remove the explicit values or set WEBRTC_ENABLED=true")
			} else if hostIP != "" {
				l.errf("WEBRTC_HOST_IP is only used with WebRTC Auto; remove it when explicit WEBRTC network settings are set")
			}
		default:
			c.WebRTC.Auto = true
			if hostIP != "" {
				// Ordinary bridge container: publish the host tailnet IP via
				// Compose and bind only the discovered private container
				// address, rewriting candidates to the host tailnet IP.
				if ip, reason := lookupPrivateIPv4(); ip != "" {
					c.WebRTC.BindIP = ip
					c.WebRTC.AdvertiseIP = hostIP
					c.WebRTC.UDPPort = defaultWebRTCUDPPort
				} else {
					c.WebRTC.Enabled = false
					c.WebRTCSkipReason = reason
				}
			} else if ip, reason := lookupTailnetIPv4(); ip != "" {
				c.WebRTC.BindIP = ip
				c.WebRTC.AdvertiseIP = ip
				c.WebRTC.UDPPort = defaultWebRTCUDPPort
			} else {
				c.WebRTC.Enabled = false
				c.WebRTCSkipReason = reason
			}
		}
	}

	if v := strings.TrimSpace(getenv("MPRIS_EXPECTED_UID")); v != "" {
		uid, err := strconv.ParseUint(v, 10, 32)
		if err != nil {
			l.errf("MPRIS_EXPECTED_UID: %q is not a numeric uid", v)
		} else {
			c.ExpectedUID = uint32(uid)
			c.HasExpectedUID = true
		}
	}

	if v := strings.TrimSpace(getenv("MPRIS_REQUIRE_UID")); v != "" {
		require, err := strconv.ParseBool(v)
		if err != nil {
			l.errf("MPRIS_REQUIRE_UID: %q is not a boolean", v)
		}
		c.RequireUID = require
	}

	if v := strings.TrimSpace(getenv("CONTROL_ORIGIN")); v != "" {
		normalized, err := normalizeOrigin(v)
		if err != nil {
			l.errf("CONTROL_ORIGIN: %v", err)
		} else {
			c.AllowedOrigin = normalized
		}
	}
	if v := strings.TrimSpace(getenv("CONTROL_COOKIE_SECURE")); v == "" {
		// Production defaults to Secure cookies, except for an explicitly
		// configured loopback HTTP origin used by fresh browser setup.
		c.SecureCookies = c.Env == config.EnvProduction && !strings.HasPrefix(c.AllowedOrigin, "http://")
	}

	if v := strings.TrimSpace(getenv("CONTROL_ALLOWED_HOSTS")); v != "" {
		for _, part := range strings.Split(v, ",") {
			host := strings.ToLower(strings.TrimSpace(part))
			if host != "" {
				c.AllowedHosts = append(c.AllowedHosts, host)
			}
		}
	}

	if authToken := strings.TrimSpace(getenv("AUTH_TOKEN")); authToken != "" && authToken == c.Token {
		l.errf("CONTROL_TOKEN must differ from AUTH_TOKEN")
	}

	errs := l.errs
	errs = append(errs, c.validate()...)
	if len(errs) > 0 {
		return nil, fmt.Errorf("invalid control configuration:\n  - %s", joinErrors(errs))
	}
	return c, nil
}

func (c *Config) validate() []error {
	var errs []error
	add := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }

	switch c.Env {
	case config.EnvDevelopment, config.EnvProduction:
	default:
		add("APP_ENV must be %q or %q, got %q", config.EnvDevelopment, config.EnvProduction, c.Env)
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		add("LOG_LEVEL must be one of debug, info, warn, error; got %q", c.LogLevel)
	}

	if _, port, err := net.SplitHostPort(c.HTTPAddr); err != nil {
		add("CONTROL_ADDR/CONTROL_PORT must form a valid host:port address (%q): %v", c.HTTPAddr, err)
	} else if p, err := strconv.Atoi(port); err != nil || p < 1 || p > 65535 {
		add("CONTROL_PORT/CONTROL_ADDR must specify a numeric TCP port between 1 and 65535, got %q", port)
	}

	if len(c.Token) < 16 {
		if c.Token == "" && c.TokenFile != "" {
			// The file error is reported above.
		} else {
			add("CONTROL_TOKEN must be set to at least 16 characters (generate one with: openssl rand -hex 32), or set CONTROL_TOKEN_FILE for first-start generation")
		}
	} else if strings.ContainsAny(c.Token, " \t\r\n") {
		add("CONTROL_TOKEN must not contain whitespace")
	}

	switch c.Provider {
	case ProviderMPRIS:
		if strings.TrimSpace(c.MPRISName) == "" {
			add("MPRIS_NAME must not be empty when CONTROL_PROVIDER=mpris")
		}
		if c.RequireUID && !c.HasExpectedUID {
			add("MPRIS_REQUIRE_UID=true requires MPRIS_EXPECTED_UID")
		}
		if c.Env == config.EnvProduction && c.HasExpectedUID && c.ExpectedUID == uint32(os.Getuid()) {
			add("MPRIS_EXPECTED_UID must be the player uid, not the control's own uid %d", os.Getuid())
		}
	case ProviderMock:
	default:
		add("CONTROL_PROVIDER must be %q or %q, got %q", ProviderMPRIS, ProviderMock, c.Provider)
	}

	if c.Env == config.EnvProduction {
		if c.Provider == ProviderMock {
			add("CONTROL_PROVIDER=mock is development-only")
		}
		if len(c.AllowedHosts) == 0 {
			add("CONTROL_ALLOWED_HOSTS must be set in production")
		}
		if isDevelopmentToken(c.Token) {
			add("CONTROL_TOKEN must not be a development placeholder in production")
		}
		if isDevelopmentToken(c.LifecycleToken) {
			add("LIFECYCLE_TOKEN must not be a development placeholder in production")
		}
	}

	if c.LifecycleSocket != "" {
		if !isUnixAbs(c.LifecycleSocket) {
			add("LIFECYCLE_SOCKET must be an absolute Unix socket path, got %q", c.LifecycleSocket)
		}
		if len(c.LifecycleToken) < 16 {
			add("LIFECYCLE_SOCKET requires LIFECYCLE_TOKEN of at least 16 characters")
		} else if strings.ContainsAny(c.LifecycleToken, " \t\r\n") {
			add("LIFECYCLE_TOKEN must not contain whitespace")
		}
	} else if c.LifecycleToken != "" {
		add("LIFECYCLE_TOKEN is set but LIFECYCLE_SOCKET is empty")
	}
	if c.LifecycleToken != "" && c.LifecycleToken == c.Token {
		add("LIFECYCLE_TOKEN must differ from CONTROL_TOKEN")
	}

	if c.BridgeSocket == "" && c.BridgeTokenFile == "" {
		// Discovery is optional; MPRIS-only mode still works.
	} else if c.BridgeSocket == "" || c.BridgeTokenFile == "" {
		add("BRIDGE_SOCKET and BRIDGE_TOKEN_FILE must be set together")
	} else {
		if !isUnixAbs(c.BridgeSocket) {
			add("BRIDGE_SOCKET must be an absolute Unix socket path, got %q", c.BridgeSocket)
		}
		if !isUnixAbs(c.BridgeTokenFile) {
			add("BRIDGE_TOKEN_FILE must be an absolute path, got %q", c.BridgeTokenFile)
		}
	}
	if c.BridgeTimeout < 2*time.Second || c.BridgeTimeout > 30*time.Second {
		add("BRIDGE_TIMEOUT must be between 2s and 30s, got %s", c.BridgeTimeout)
	}
	if c.TokenFile != "" && !isUnixAbs(c.TokenFile) {
		add("CONTROL_TOKEN_FILE must be an absolute path, got %q", c.TokenFile)
	}
	if c.LifecycleTokenFile != "" && !isUnixAbs(c.LifecycleTokenFile) {
		add("LIFECYCLE_TOKEN_FILE must be an absolute path, got %q", c.LifecycleTokenFile)
	}
	if c.SetupFile != "" && !isUnixAbs(c.SetupFile) {
		add("CONTROL_SETUP_FILE must be an absolute path, got %q", c.SetupFile)
	}

	if c.SessionTTL < time.Minute || c.SessionTTL > 7*24*time.Hour {
		add("SESSION_TTL must be between 1m and 168h, got %s", c.SessionTTL)
	}
	if c.ShutdownTimeout < time.Second || c.ShutdownTimeout > time.Minute {
		add("SHUTDOWN_TIMEOUT must be between 1s and 1m, got %s", c.ShutdownTimeout)
	}
	if c.WriteTimeout < time.Second || c.WriteTimeout > 2*time.Minute {
		add("WRITE_TIMEOUT must be between 1s and 2m, got %s", c.WriteTimeout)
	}
	if c.MaxClients < 1 || c.MaxClients > 64 {
		add("MAX_CLIENTS must be between 1 and 64, got %d", c.MaxClients)
	}
	if c.StaleAfter < 2*time.Second || c.StaleAfter > 5*time.Minute {
		add("CONTROL_STALE_AFTER must be between 2s and 5m, got %s", c.StaleAfter)
	}
	if c.ListenerGrace < time.Second || c.ListenerGrace > time.Minute {
		add("LISTENER_GRACE must be between 1s and 1m, got %s", c.ListenerGrace)
	}
	if c.ListenerRecoveryWindow < 5*time.Second || c.ListenerRecoveryWindow > 10*time.Minute {
		add("LISTENER_RECOVERY_WINDOW must be between 5s and 10m, got %s", c.ListenerRecoveryWindow)
	}
	if c.ListenerRecoveryWindow < c.ListenerGrace {
		add("LISTENER_RECOVERY_WINDOW must be at least LISTENER_GRACE, got window %s and grace %s", c.ListenerRecoveryWindow, c.ListenerGrace)
	}
	if c.SSEPositionInterval < 500*time.Millisecond || c.SSEPositionInterval > 30*time.Second {
		add("SSE_POSITION_INTERVAL must be between 500ms and 30s, got %s", c.SSEPositionInterval)
	}
	if c.SSEKeepalive < 2*time.Second || c.SSEKeepalive > time.Minute {
		add("SSE_KEEPALIVE must be between 2s and 1m, got %s", c.SSEKeepalive)
	}
	if c.SSEQueue < 1 || c.SSEQueue > 256 {
		add("SSE_QUEUE must be between 1 and 256, got %d", c.SSEQueue)
	}
	if c.StatePoll < 250*time.Millisecond || c.StatePoll > 10*time.Second {
		add("CONTROL_STATE_POLL must be between 250ms and 10s, got %s", c.StatePoll)
	}
	if c.DesktopTTL < 10*time.Second || c.DesktopTTL > time.Hour {
		add("DESKTOP_SESSION_TTL must be between 10s and 1h, got %s", c.DesktopTTL)
	}
	if c.StateFile != "" && !filepath.IsAbs(c.StateFile) {
		add("CONTROL_STATE_FILE must be an absolute path, got %q", c.StateFile)
	}
	if c.PairGrantTTL < 30*time.Second || c.PairGrantTTL > 10*time.Minute {
		add("CONTROL_PAIR_TTL must be between 30s and 10m, got %s", c.PairGrantTTL)
	}
	if c.PairedSessionTTL < time.Hour || c.PairedSessionTTL > 365*24*time.Hour {
		add("CONTROL_PAIRED_TTL must be between 1h and 8760h, got %s", c.PairedSessionTTL)
	}
	if c.PairLimit < 1 || c.PairLimit > 120 {
		add("CONTROL_PAIR_RATE must be between 1 and 120 per minute, got %d", c.PairLimit)
	}
	if c.PairExchangeLimit < 1 || c.PairExchangeLimit > 120 {
		add("CONTROL_PAIR_EXCHANGE_RATE must be between 1 and 120 per minute, got %d", c.PairExchangeLimit)
	}
	if c.MutationLimit < 1 || c.MutationLimit > 6000 {
		add("CONTROL_MUTATION_RATE must be between 1 and 6000 per minute, got %d", c.MutationLimit)
	}
	if c.LoginLimit < 1 || c.LoginLimit > 60 {
		add("CONTROL_LOGIN_RATE must be between 1 and 60 per minute, got %d", c.LoginLimit)
	}
	if c.DiscoveryLimit < 1 || c.DiscoveryLimit > 10000 {
		add("CONTROL_DISCOVERY_RATE must be between 1 and 10000 per minute, got %d", c.DiscoveryLimit)
	}

	if c.Audio.SampleRate != 48000 {
		add("AUDIO_SAMPLE_RATE must be 48000 in this release, got %d", c.Audio.SampleRate)
	}
	if c.Audio.Channels < 1 || c.Audio.Channels > 2 {
		add("AUDIO_CHANNELS must be 1 or 2, got %d", c.Audio.Channels)
	}
	if !containsInt(config.SupportedBitrates, c.Audio.BitrateKbps) {
		add("AUDIO_BITRATE must be one of %v, got %d", config.SupportedBitrates, c.Audio.BitrateKbps)
	}

	switch c.Audio.Source {
	case config.SourceSynthetic:
		if c.Audio.FilePath != "" {
			add("AUDIO_FILE is set but AUDIO_SOURCE is synthetic; remove AUDIO_FILE or select AUDIO_SOURCE=file")
		}
		if c.Audio.Device != "" {
			add("AUDIO_DEVICE is only used with AUDIO_SOURCE=pulse; remove it or select AUDIO_SOURCE=pulse")
		}
		if c.SocketPath != "" {
			add("AUDIO_SOCKET is only used with AUDIO_SOURCE=socket")
		}
	case config.SourceFile:
		if c.Audio.FilePath == "" {
			add("AUDIO_SOURCE=file requires AUDIO_FILE to point at a readable media file")
		} else if st, err := os.Stat(c.Audio.FilePath); err != nil {
			add("AUDIO_FILE %q is not accessible: %v", c.Audio.FilePath, err)
		} else if st.IsDir() {
			add("AUDIO_FILE %q is a directory, not a media file", c.Audio.FilePath)
		}
		if c.Audio.Device != "" {
			add("AUDIO_DEVICE is only used with AUDIO_SOURCE=pulse; remove it or select AUDIO_SOURCE=pulse")
		}
		if c.SocketPath != "" {
			add("AUDIO_SOCKET is only used with AUDIO_SOURCE=socket")
		}
	case config.SourcePulse:
		if c.Audio.Device == "" {
			add("AUDIO_SOURCE=pulse requires AUDIO_DEVICE, for example remote_audio.monitor")
		}
		if c.Audio.FilePath != "" {
			add("AUDIO_FILE is set but AUDIO_SOURCE is pulse; remove AUDIO_FILE or select AUDIO_SOURCE=file")
		}
		if c.SocketPath != "" {
			add("AUDIO_SOCKET is only used with AUDIO_SOURCE=socket")
		}
	case SourceSocket:
		if c.SocketPath == "" {
			add("AUDIO_SOURCE=socket requires AUDIO_SOCKET, for example /run/audiocontrol/pcm")
		} else if !isUnixAbs(c.SocketPath) {
			add("AUDIO_SOCKET must be an absolute Unix socket path, got %q", c.SocketPath)
		}
		if c.Audio.Channels != 2 {
			add("AUDIO_CHANNELS must be 2 with AUDIO_SOURCE=socket; the fixed sidecar is stereo")
		}
		if c.Audio.Device != "" {
			add("AUDIO_DEVICE is not used with AUDIO_SOURCE=socket; the sidecar fixes the monitor device")
		}
		if c.Audio.FilePath != "" {
			add("AUDIO_FILE is not used with AUDIO_SOURCE=socket")
		}
	default:
		add("AUDIO_SOURCE must be one of synthetic, file, pulse, socket; got %q", c.Audio.Source)
	}

	if err := c.WebRTC.Validate(c.Env); err != nil {
		add("%v", err)
	}
	if c.WebRTC.Enabled {
		if c.WebRTC.IdleTimeout < time.Second || c.WebRTC.IdleTimeout > 2*time.Minute {
			add("WEBRTC_IDLE_TIMEOUT must be between 1s and 2m, got %s", c.WebRTC.IdleTimeout)
		}
		if c.Audio.Channels != 2 {
			add("AUDIO_CHANNELS must be 2 when WEBRTC_ENABLED=true (WebRTC sends stereo Opus)")
		}
	}

	return errs
}

type loader struct {
	getenv func(string) string
	errs   []error
}

func (l *loader) str(key, def string) string {
	if v := l.getenv(key); v != "" {
		return v
	}
	return def
}

func (l *loader) int(key string, def int) int {
	raw := strings.TrimSpace(l.getenv(key))
	if raw == "" {
		return def
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		l.errf("%s: %q is not an integer", key, raw)
		return def
	}
	return v
}

func (l *loader) duration(key string, def time.Duration) time.Duration {
	raw := strings.TrimSpace(l.getenv(key))
	if raw == "" {
		return def
	}
	v, err := time.ParseDuration(raw)
	if err != nil {
		l.errf("%s: %q is not a duration (examples: 10s, 5m, 1h)", key, raw)
		return def
	}
	return v
}

func (l *loader) boolean(key string, def bool) bool {
	raw := strings.TrimSpace(l.getenv(key))
	if raw == "" {
		return def
	}
	v, err := strconv.ParseBool(raw)
	if err != nil {
		l.errf("%s: %q is not a boolean", key, raw)
		return def
	}
	return v
}

func (l *loader) errf(format string, args ...any) {
	l.errs = append(l.errs, fmt.Errorf(format, args...))
}

func isDevelopmentToken(token string) bool {
	switch token {
	case "dev-insecure-control-token-change-me",
		"dev-insecure-token-change-me":
		return true
	}
	return strings.HasPrefix(token, "dev-") && strings.Contains(token, "insecure")
}

func isUnixAbs(path string) bool {
	return strings.HasPrefix(path, "/")
}

func normalizeOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("scheme must be http or https")
	}
	if u.Host == "" {
		return "", fmt.Errorf("host is required")
	}
	if u.Path != "" && u.Path != "/" {
		return "", fmt.Errorf("origin must not contain a path")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("origin must not contain a query or fragment")
	}
	return strings.ToLower(u.Scheme + "://" + u.Host), nil
}

func containsInt(values []int, v int) bool {
	for _, candidate := range values {
		if candidate == v {
			return true
		}
	}
	return false
}

func joinErrors(errs []error) string {
	parts := make([]string, 0, len(errs))
	for _, err := range errs {
		parts = append(parts, err.Error())
	}
	return strings.Join(parts, "\n  - ")
}

const defaultWebRTCUDPPort = 50123

// Detection hooks are variables so tests can exercise deterministic Auto
// decisions without depending on the host/container network interfaces.
var (
	lookupTailnetIPv4 = detectUniqueTailnetIPv4
	lookupPrivateIPv4 = detectUniquePrivateIPv4
)

func parseWebRTCEnabled(raw string) (enabled bool, auto bool, err error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return false, false, nil
	}
	if strings.EqualFold(raw, "auto") {
		return true, true, nil
	}
	v, err := strconv.ParseBool(raw)
	if err != nil {
		return false, false, fmt.Errorf("WEBRTC_ENABLED: %q must be true, false, or auto", raw)
	}
	return v, false, nil
}

func parseTailnetIPv4(name, raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	ip := net.ParseIP(raw)
	if ip == nil || ip.To4() == nil {
		return "", fmt.Errorf("%s must be an IPv4 address in 100.64.0.0/10", name)
	}
	v4 := ip.To4()
	if v4[0] != 100 || v4[1] < 64 || v4[1] > 127 {
		return "", fmt.Errorf("%s must be an explicit tailnet IPv4 in 100.64.0.0/10", name)
	}
	return v4.String(), nil
}

func detectUniqueTailnetIPv4() (string, string) {
	ip, multiple, inspectErr := detectUniqueIPv4(func(v4 net.IP) bool {
		return v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127
	})
	if ip != "" {
		return ip, ""
	}
	switch {
	case inspectErr:
		return "", "could not inspect network interfaces; HTTP transport remains available"
	case multiple:
		return "", "multiple tailnet IPv4 addresses are visible; set WEBRTC_BIND_IP explicitly to enable WebRTC or keep HTTP"
	default:
		return "", "no unique tailnet IPv4 is visible to this container; HTTP transport remains available"
	}
}

func detectUniquePrivateIPv4() (string, string) {
	ip, multiple, inspectErr := detectUniqueIPv4(func(v4 net.IP) bool {
		return v4.IsPrivate()
	})
	if ip != "" {
		return ip, ""
	}
	switch {
	case inspectErr:
		return "", "could not inspect network interfaces; HTTP transport remains available"
	case multiple:
		return "", "multiple private container IPv4 addresses are visible; HTTP transport remains available"
	default:
		return "", "no unique private container IPv4 is visible; HTTP transport remains available"
	}
}

// detectUniqueIPv4 finds matching non-loopback IPv4 addresses on active
// interfaces. It returns the unique address, or flags multiple matches or an
// interface inspection failure.
func detectUniqueIPv4(match func(net.IP) bool) (string, bool, bool) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "", false, true
	}
	seen := map[string]bool{}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			v4 := ip.To4()
			if v4 == nil || v4.IsLoopback() || v4.IsUnspecified() || v4.IsMulticast() {
				continue
			}
			if match(v4) {
				seen[v4.String()] = true
			}
		}
	}
	if len(seen) == 1 {
		for ip := range seen {
			return ip, false, false
		}
	}
	return "", len(seen) > 1, false
}
