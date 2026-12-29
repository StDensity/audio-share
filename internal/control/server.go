// Package control implements the Now Playing control service. It depends on the
// engine only through a small provider interface and an http.Handler for the
// existing stream service; the streaming engine itself has no dependency on
// this package or on Spotify.
package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io/fs"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"audiostream/frontend"
	"audiostream/internal/capture"
	"audiostream/internal/config"
	"audiostream/internal/provider"
	"audiostream/internal/stream"
	rtc "audiostream/internal/webrtc"
)

// Deps are the collaborators required by the control HTTP server.
type Deps struct {
	Config   *Config
	Provider provider.Provider
	Streams  http.Handler
	// Source is the shared capture source (socket/pulse/file/synthetic) reused
	// by the optional WebRTC transport. When nil, a synthetic source is used
	// only if the configuration selects synthetic audio.
	Source        capture.Source
	Logger        *slog.Logger
	Version       string
	FFmpegVersion string
}

// Server serves the control API and the Now Playing frontend.
type Server struct {
	cfg               *Config
	auth              *authenticator
	player            *player
	streams           http.Handler
	lifecycle         *lifecycleClient
	desktop           desktopAPI
	desktopAuth       *desktopAuthorizer
	desktopMu         sync.Mutex
	bridge            bridgeAPI
	session           *sessionResolver
	rtc               *rtc.Service
	mockPlay          func()
	log               *slog.Logger
	version           string
	ffmpegVersion     string
	started           time.Time
	mutationLimit     *rateLimiter
	loginLimit        *rateLimiter
	discoveryLimit    *rateLimiter
	pairGrantLimit    *rateLimiter
	pairExchangeLimit *rateLimiter
	sessionConns      *sessionConnections
	static            http.Handler
	indexPage         []byte
	loginPage         []byte
	desktopPage       []byte
	setupPage         *template.Template
	setup             *setupManager
	update            *updateChecker
	installStatusPath string

	// One audio listener at a time plus an event-driven state fan-out.
	listeners *Manager
	events    *eventHub
	eventSeq  atomic.Uint64
	ctx       context.Context
	cancel    context.CancelFunc
	wg        sync.WaitGroup
	closeOnce sync.Once
}

// New builds the control server.
func New(d Deps) (*Server, error) {
	if d.Config == nil || d.Provider == nil || d.Streams == nil {
		return nil, errors.New("control: config, provider and stream handler are required")
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	indexPage, err := fs.ReadFile(frontend.Files, "control/index.html")
	if err != nil {
		return nil, fmt.Errorf("control: embedded index: %w", err)
	}
	loginPage, err := fs.ReadFile(frontend.Files, "control/login.html")
	if err != nil {
		return nil, fmt.Errorf("control: embedded login page: %w", err)
	}
	desktopPage, err := fs.ReadFile(frontend.Files, "control/desktop.html")
	if err != nil {
		return nil, fmt.Errorf("control: embedded desktop page: %w", err)
	}
	setupPage, err := template.ParseFS(frontend.Files, "control/setup.html")
	if err != nil {
		return nil, fmt.Errorf("control: embedded setup page: %w", err)
	}
	sub, err := fs.Sub(frontend.Files, "control/static")
	if err != nil {
		return nil, fmt.Errorf("control: embedded assets: %w", err)
	}
	fileServer := http.FileServer(http.FS(sub))

	auth, err := newAuthenticator(d.Config.Token, d.Config.SessionTTL, d.Config.SecureCookies)
	if err != nil {
		return nil, err
	}
	if path := strings.TrimSpace(d.Config.StateFile); path != "" {
		store, err := newSessionStore(path, func() time.Time { return auth.now() })
		if err != nil {
			return nil, fmt.Errorf("control: credential state: %w", err)
		}
		auth.sessions = store
	}
	if d.Config.PairGrantTTL <= 0 {
		d.Config.PairGrantTTL = defaultPairGrantTTL
	}
	if d.Config.PairedSessionTTL <= 0 {
		d.Config.PairedSessionTTL = defaultPairedSessionTTL
	}
	if d.Config.PairLimit <= 0 {
		d.Config.PairLimit = 10
	}
	if d.Config.PairExchangeLimit <= 0 {
		d.Config.PairExchangeLimit = 10
	}
	setup, err := newSetupManager(d.Config)
	if err != nil {
		return nil, fmt.Errorf("control: setup state: %w", err)
	}

	var lifecycle *lifecycleClient
	if d.Config.LifecycleSocket != "" {
		lifecycle = newLifecycleClient(d.Config.LifecycleSocket, d.Config.LifecycleToken)
	}
	var bridge bridgeAPI
	switch {
	case d.Config.BridgeSocket != "":
		bridge = newBridgeClient(d.Config.BridgeSocket, d.Config.BridgeTokenFile, d.Config.BridgeTimeout)
	case d.Config.Provider == ProviderMock:
		// The mock provider pairs with deterministic discovery fixtures so the
		// browser suite can exercise Home/Search/Library/Queue without Spotify.
		bridge = newMockBridge()
	}
	var mockPlay func()
	if mb, ok := bridge.(*mockBridge); ok {
		if mp, ok := d.Provider.(*provider.Mock); ok {
			mockPlay = func() {
				t := mb.nowPlaying()
				mp.PlayTrack(provider.Track{
					Title:      t.Name,
					Artist:     strings.Join(t.Artists, ", "),
					Album:      t.Album,
					ArtworkURL: t.Image,
					DurationMs: t.DurationMs,
					TrackID:    t.URI,
				})
			}
		}
	}
	s := &Server{
		cfg:               d.Config,
		auth:              auth,
		player:            newPlayer(d.Provider, d.Config.StaleAfter),
		streams:           d.Streams,
		lifecycle:         lifecycle,
		mockPlay:          mockPlay,
		log:               d.Logger,
		version:           d.Version,
		ffmpegVersion:     d.FFmpegVersion,
		started:           time.Now(),
		mutationLimit:     newRateLimiter(d.Config.MutationLimit, time.Minute),
		loginLimit:        newRateLimiter(d.Config.LoginLimit, time.Minute),
		discoveryLimit:    newRateLimiter(d.Config.DiscoveryLimit, time.Minute),
		pairGrantLimit:    newRateLimiter(d.Config.PairLimit, time.Minute),
		pairExchangeLimit: newRateLimiter(d.Config.PairExchangeLimit, time.Minute),
		sessionConns:      newSessionConnections(),
		indexPage:         indexPage,
		loginPage:         loginPage,
		desktopPage:       desktopPage,
		setupPage:         setupPage,
		setup:             setup,
		update:            newUpdateChecker(d.Version, d.Config.UpdateCheck),
		installStatusPath: installStatusPath,
		static: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			fileServer.ServeHTTP(w, r)
		}),
	}
	if bridge != nil && setup.managed {
		bridge = &gatedBridge{inner: bridge, setup: setup}
	}
	s.bridge = bridge
	s.session = newSessionResolver(bridge)
	if lifecycle != nil {
		// The agent owns the temporary desktop session and exposes it through
		// the same authenticated Unix socket as lifecycle control.
		s.desktop = lifecycle
	}
	if setup.pending() {
		s.log.Warn("first-run setup is required; open the loopback URL and enter this one-time setup code",
			"setupCode", setup.codeHint())
	}
	source := d.Source
	if source == nil && d.Config.Audio.Source == config.SourceSynthetic {
		source = capture.NewSynthetic()
	}
	rtcOpts := rtc.Options{
		Source:      source,
		Format:      capture.Format{SampleRate: d.Config.Audio.SampleRate, Channels: d.Config.Audio.Channels},
		FFmpegPath:  d.Config.FFmpegPath,
		BitrateKbps: d.Config.Audio.BitrateKbps,
		Logger:      d.Logger,
	}
	rtcSvc, err := rtc.New(d.Config.WebRTC, rtcOpts)
	if err != nil {
		if !d.Config.WebRTC.Auto || !rtc.IsBindError(err) {
			return nil, fmt.Errorf("control: %w", err)
		}
		// Auto is best-effort: a busy or unavailable UDP address must never
		// take down the loopback HTTP control service.
		reason := err.Error()
		d.Logger.Warn("WebRTC auto-configuration skipped; HTTP transport remains available", "reason", reason)
		disabled := d.Config.WebRTC
		disabled.Enabled = false
		var fallbackErr error
		rtcSvc, fallbackErr = rtc.New(disabled, rtcOpts)
		if fallbackErr != nil {
			return nil, fmt.Errorf("control: disable WebRTC after auto failure: %w", fallbackErr)
		}
		d.Config.WebRTC.Enabled = false
		d.Config.WebRTCSkipReason = reason
	}
	s.rtc = rtcSvc
	s.desktopAuth = newDesktopAuthorizer()
	s.initPhase3()
	return s, nil
}

// Handler returns the full middleware and route stack.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealth)
	mux.HandleFunc("GET /setup", s.handleSetupPage)
	mux.HandleFunc("POST /api/setup", s.handleSetupComplete)
	mux.HandleFunc("GET /api/install-status", s.handleInstallStatus)
	mux.HandleFunc("GET /login", s.handleLoginPage)
	mux.HandleFunc("POST /api/session", s.handleLogin)
	mux.HandleFunc("DELETE /api/session", s.handleLogout)
	mux.HandleFunc("GET /api/session", s.handleSessionInfo)
	mux.HandleFunc("POST /api/session/refresh", s.handleSessionRefresh)
	mux.HandleFunc("GET /api/sessions", s.handleSessionsList)
	mux.HandleFunc("POST /api/sessions/revoke", s.handleSessionRevoke)
	mux.HandleFunc("POST /api/pair/grants", s.handlePairGrantCreate)
	mux.HandleFunc("POST /api/pair/grants/revoke", s.handlePairGrantRevoke)
	mux.HandleFunc("GET /api/pair/grants/{id}", s.handlePairGrantStatus)
	mux.HandleFunc("POST /api/pair/exchange", s.handlePairExchange)
	mux.Handle("GET /api/state", http.HandlerFunc(s.handleState))
	mux.HandleFunc("GET /api/events", s.handleEvents)
	mux.HandleFunc("POST /api/listener/claim", s.handleListenerClaim)
	mux.HandleFunc("POST /api/listener/release", s.handleListenerRelease)
	mux.HandleFunc("GET /api/login/qr", s.handleLoginQR)
	mux.HandleFunc("GET /api/bridge", s.handleBridgeStatus)
	mux.HandleFunc("GET /api/home", s.handleHome)
	mux.HandleFunc("GET /api/history", s.handleHistory)
	mux.HandleFunc("GET /api/recommendations", s.handleRecommendations)
	mux.HandleFunc("GET /api/search", s.handleSearch)
	mux.HandleFunc("GET /api/library", s.handleLibrary)
	mux.HandleFunc("GET /api/track/liked", s.handleTrackLiked)
	mux.HandleFunc("POST /api/track/liked", s.handleTrackLikedSet)
	mux.HandleFunc("GET /api/lyrics", s.handleLyrics)
	mux.HandleFunc("GET /api/playlist", s.handlePlaylist)
	mux.HandleFunc("GET /api/artist", s.handleArtist)
	mux.HandleFunc("GET /api/album", s.handleAlbum)
	mux.HandleFunc("GET /api/queue", s.handleQueueList)
	mux.HandleFunc("POST /api/queue", s.handleQueueAdd)
	mux.HandleFunc("DELETE /api/queue", s.handleQueueRemove)
	mux.HandleFunc("POST /api/play-uri", s.handlePlayURI)
	mux.HandleFunc("GET /api/update", s.handleUpdateStatus)
	mux.HandleFunc("POST /api/update/check", s.handleUpdateCheck)
	mux.HandleFunc("GET /api/lifecycle", s.handleLifecycleStatus)
	mux.HandleFunc("POST /api/lifecycle/start", s.handleLifecycleStart)
	mux.HandleFunc("POST /api/lifecycle/stop", s.handleLifecycleStop)
	mux.HandleFunc("POST /api/desktop/start", s.handleDesktopStart)
	mux.HandleFunc("POST /api/desktop/stop", s.handleDesktopStop)
	mux.HandleFunc("GET /api/status", s.handleStatus)
	mux.HandleFunc("GET /api/webrtc/status", s.handleWebRTCStatus)
	mux.HandleFunc("POST /api/webrtc/offer", s.handleWebRTCOffer)
	mux.HandleFunc("POST /api/play", s.handlePlay)
	mux.HandleFunc("POST /api/pause", s.handlePause)
	mux.HandleFunc("POST /api/next", s.handleNext)
	mux.HandleFunc("POST /api/previous", s.handlePrevious)
	mux.HandleFunc("POST /api/seek", s.handleSeek)
	mux.HandleFunc("PUT /api/volume", s.handleVolume)
	mux.HandleFunc("PUT /api/repeat", s.handleRepeat)
	mux.HandleFunc("GET /stream", s.handleStream)
	mux.Handle("GET /static/", http.StripPrefix("/static/", s.static))
	mux.HandleFunc("GET /desktop", s.handleDesktopPage)
	mux.Handle("GET /desktop/vnc/", http.HandlerFunc(s.handleDesktopVNC))
	mux.HandleFunc("GET /{$}", s.handleIndex)
	mux.HandleFunc("/", s.handleNotFound)

	return s.recoverer(s.accessLog(s.securityHeaders(mux)))
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	status := "ok"
	code := http.StatusOK
	ffmpeg := "ok"
	if _, err := exec.LookPath(s.cfg.FFmpegPath); err != nil {
		status, code, ffmpeg = "degraded", http.StatusServiceUnavailable, "unavailable"
		s.log.Warn("health check failed: ffmpeg not available", "error", err, "path", s.cfg.FFmpegPath)
	}
	writeJSON(w, code, map[string]any{
		"status":        status,
		"version":       s.version,
		"uptimeSeconds": roundSeconds(time.Since(s.started)),
		"ffmpeg":        ffmpeg,
	})
}

func (s *Server) handleLoginPage(w http.ResponseWriter, r *http.Request) {
	if s.setup.pending() {
		http.Redirect(w, r, "/setup", http.StatusSeeOther)
		return
	}
	if _, _, ok := s.auth.session(r); ok {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	page := s.loginPage
	if code := r.URL.Query().Get("error"); code != "" {
		msg := "Invalid control token. Try again."
		switch code {
		case "rate":
			msg = "Too many failed attempts. Wait a minute and try again."
		case "format":
			msg = "The sign-in form could not be read. Try again."
		}
		notice := []byte(`<p class="message error" role="alert">` + msg + `</p>`)
		page = bytes.Replace(page, []byte("<!--LOGIN_ERROR-->"), notice, 1)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(page)
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); ok {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	if !s.sameOrigin(r) {
		s.log.Warn("rejected cross-origin control login", "origin", r.Header.Get("Origin"), "host", r.Host)
		http.Error(w, "cross-origin login rejected", http.StatusForbidden)
		return
	}

	ip := clientIP(r)
	if !s.loginLimit.allowed(ip) {
		s.log.Warn("control login rate limited", "remote", ip)
		http.Redirect(w, r, "/login?error=rate", http.StatusSeeOther)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if err := r.ParseForm(); err != nil {
		http.Redirect(w, r, "/login?error=format", http.StatusSeeOther)
		return
	}
	if !s.auth.tokenValid(r.PostFormValue("token")) {
		s.loginLimit.fail(ip)
		s.log.Warn("failed control login", "remote", ip)
		http.Redirect(w, r, "/login?error=token", http.StatusSeeOther)
		return
	}
	s.loginLimit.reset(ip)

	label := strings.TrimSpace(r.PostFormValue("device"))
	if label == "" {
		label = strings.TrimSpace(r.Header.Get("X-Control-Device"))
	}
	if label == "" {
		label = "Web browser"
	}
	session, csrf, expires, err := s.auth.issueSession(sessionRolePrimary, sanitizeSessionLabel(label, sessionRolePrimary), s.auth.ttl)
	if err != nil {
		s.log.Error("could not issue control session", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.revokeSessionDesktop(w, r)
	s.auth.setCookies(w, session, csrf, expires)
	s.log.Info("control session created", "remote", ip)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		http.Error(w, "cross-origin logout rejected", http.StatusForbidden)
		return
	}
	csrf, _, ok := s.auth.session(r)
	if ok && !s.auth.csrfMatches(csrf, r.Header.Get("X-Control-CSRF")) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf validation failed"})
		return
	}
	if ok {
		principal, _ := s.auth.authenticate(r)
		if _, err := s.auth.sessions.revoke(principal.SessionID); err != nil {
			s.log.Warn("could not persist session revocation", "error", err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "session revocation could not be saved; retry logout"})
			return
		}
		s.revokeSessionDesktop(w, r)
		s.revokeSessionArtifacts(principal.SessionID)
	}
	s.auth.clearCookies(w)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if s.setup.pending() {
		http.Redirect(w, r, "/setup", http.StatusSeeOther)
		return
	}
	csrf, expires, ok := s.auth.session(r)
	if !ok {
		http.Redirect(w, r, "/login", http.StatusSeeOther)
		return
	}
	s.auth.ensureCSRFCookie(w, r, csrf, expires)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(s.indexPage)
}

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	record, ok := s.auth.sessions.get(principal.SessionID)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	s.auth.ensureCSRFCookie(w, r, principal.CSRF, principal.Expires)

	ctx, cancel := context.WithTimeout(r.Context(), 2500*time.Millisecond)
	defer cancel()
	payload, err := s.stateForRequest(ctx, r)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "state timeout"})
		return
	}
	// Schedule hints only; merely reading state never slides the session.
	payload.SessionRenewAfterSeconds = sessionRenewAfterPtr(record, s.sessionTTLForRole(record.Role), s.auth.now())
	writeState(w, http.StatusOK, payload)
}

// handleLoginQR proxies the short-lived login QR from the agent. It is only
// available while the player reports the login screen; the response is never
// cached and the pairing URL is not logged.
func (s *Server) handleLoginQR(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requirePrimary(w, r); !ok {
		return
	}
	if s.lifecycle == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "lifecycle agent is not configured"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	snap, err := s.player.State(ctx)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "state timeout"})
		return
	}
	lifecycle := s.lifecycleStatus(ctx)
	session := s.resolvePlaybackSession(ctx, snap, lifecycle)
	if derivePlayback(snap, lifecycle, session) != PlaybackLoginRequired {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "Spotify is not showing a login screen"})
		return
	}

	qr, err := s.lifecycle.LoginQR(ctx)
	if err != nil {
		var agentErr *lifecycleHTTPError
		if errors.As(err, &agentErr) {
			switch agentErr.Status {
			case http.StatusConflict:
				writeJSON(w, http.StatusConflict, map[string]string{"error": "Spotify is not showing a login screen"})
				return
			case http.StatusTooManyRequests:
				w.Header().Set("Retry-After", "1")
				writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "login QR requested too often"})
				return
			}
		}
		s.log.Warn("login QR request failed", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "login QR is not available"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"image":      qr.ImageBase64,
		"loginUrl":   qr.LoginURL,
		"capturedAt": qr.CapturedAt.UTC().Format(time.RFC3339Nano),
	})
}

func (s *Server) handleLifecycleStatus(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	writeJSON(w, http.StatusOK, s.lifecycleStatus(ctx))
}

func (s *Server) handleLifecycleStart(w http.ResponseWriter, r *http.Request) {
	s.handleLifecycleMutation(w, r, "start")
}

func (s *Server) handleLifecycleStop(w http.ResponseWriter, r *http.Request) {
	s.handleLifecycleMutation(w, r, "stop")
}

func (s *Server) handleLifecycleMutation(w http.ResponseWriter, r *http.Request, action string) {
	var ok bool
	if action == "stop" {
		_, ok = s.authorizePrimaryMutation(w, r)
	} else {
		_, ok = s.authorizeMutation(w, r)
	}
	if !ok {
		return
	}
	if s.lifecycle == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "lifecycle agent is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var (
		status LifecycleStatus
		err    error
	)
	if action == "start" {
		status, err = s.lifecycle.Start(ctx)
	} else {
		status, err = s.lifecycle.Stop(ctx)
	}
	if err != nil {
		if status.State == "" {
			status.State = LifecycleUnavailable
		}
		if status.Error == "" {
			status.Error = "lifecycle request failed"
		}
		s.log.Warn("lifecycle request failed", "action", action, "error", err, "remote", clientIP(r))
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error":     "lifecycle agent unavailable",
			"lifecycle": status,
		})
		return
	}
	s.log.Info("lifecycle request accepted", "action", action, "state", status.State, "remote", clientIP(r))
	writeJSON(w, http.StatusOK, status)
}

// handleStatus is an authenticated diagnostics endpoint used by the performance
// investigation. It exposes stream/capture counters without touching the
// lifecycle inactivity timer.
func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requirePrimary(w, r); !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	payload := map[string]any{
		"lifecycle": s.lifecycleStatus(ctx),
	}
	if statsProvider, ok := s.streams.(interface{ Stats() stream.Stats }); ok {
		payload["stream"] = statsProvider.Stats()
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) lifecycleStatus(ctx context.Context) LifecycleStatus {
	if s.lifecycle == nil {
		return LifecycleStatus{State: LifecycleUnavailable}
	}
	lctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	status, err := s.lifecycle.Status(lctx)
	if err != nil {
		if status.State == "" {
			status.State = LifecycleUnavailable
		}
		if status.Error == "" {
			status.Error = provider.CleanText(err.Error(), 200)
		}
		return status
	}
	return status
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		http.Error(w, "authentication required", http.StatusUnauthorized)
		return
	}
	// A HEAD probe must not claim or attach a listening session.
	if r.Method == http.MethodHead {
		h := w.Header()
		h.Set("Content-Type", "audio/ogg; codecs=opus")
		h.Set("Cache-Control", "no-store, no-transform")
		h.Set("Accept-Ranges", "none")
		h.Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		return
	}

	lease := strings.TrimSpace(r.URL.Query().Get("lease"))
	generationRaw := strings.TrimSpace(r.URL.Query().Get("generation"))
	generation, err := strconv.ParseUint(generationRaw, 10, 64)
	if err != nil || lease == "" || generation == 0 {
		// The control server always requires a lease; the standalone streaming server keeps
		// its own unauthenticated-by-design stream handler.
		writeJSON(w, http.StatusConflict, map[string]string{"error": "listener required"})
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	connID := s.sessionConns.add(principal.SessionID, cancel)
	defer func() {
		cancel()
		s.sessionConns.remove(principal.SessionID, connID)
	}()

	out := &abortableWriter{ResponseWriter: w}
	attachment, err := s.listeners.Attach(lease, generation, func() {
		cancel()
		out.abort()
	})
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "listener superseded"})
		return
	}
	defer func() {
		// A capacity rejection or encoder failure is not a disconnection; it
		// must not arm the grace/auto-pause timers.
		if out.status.Load() != http.StatusOK || !out.wrote.Load() {
			s.listeners.DetachWithoutRecovery(lease, generation, attachment)
			return
		}
		s.listeners.Detach(lease, generation, attachment)
	}()

	s.streams.ServeHTTP(out, r.WithContext(ctx))
}

func (s *Server) handlePlay(w http.ResponseWriter, r *http.Request) {
	s.mutateIntent(w, r, "play", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.Play(ctx)
	})
}

func (s *Server) handlePause(w http.ResponseWriter, r *http.Request) {
	s.mutateIntent(w, r, "pause", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.Pause(ctx)
	})
}

func (s *Server) handleNext(w http.ResponseWriter, r *http.Request) {
	s.mutate(w, r, "next", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.Next(ctx)
	})
}

func (s *Server) handlePrevious(w http.ResponseWriter, r *http.Request) {
	s.mutate(w, r, "previous", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.Previous(ctx)
	})
}

func (s *Server) handleSeek(w http.ResponseWriter, r *http.Request) {
	var req struct {
		PositionMs *int64 `json:"positionMs"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.PositionMs == nil || *req.PositionMs < 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "positionMs must be a non-negative integer"})
		return
	}
	s.mutate(w, r, "seek", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.Seek(ctx, *req.PositionMs)
	})
}

func (s *Server) handleVolume(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Volume *float64 `json:"volume"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Volume == nil || math.IsNaN(*req.Volume) || math.IsInf(*req.Volume, 0) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "volume must be a number between 0 and 1"})
		return
	}
	s.mutate(w, r, "volume", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.SetVolume(ctx, *req.Volume)
	})
}

func (s *Server) handleRepeat(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Mode string `json:"mode"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if !provider.ValidRepeat(req.Mode) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "mode must be none, track or context"})
		return
	}
	s.mutate(w, r, "repeat", func(ctx context.Context) (provider.Snapshot, bool, error) {
		return s.player.SetRepeat(ctx, req.Mode)
	})
}

// authorizeMutation centralises authentication, CSRF, same-origin, rate
// limiting and error translation for every state-changing endpoint.
func (s *Server) authorizeMutation(w http.ResponseWriter, r *http.Request) (string, bool) {
	ip, _, ok := s.authorizeMutationWithRole(w, r, false)
	return ip, ok
}

// authorizePrimaryMutation additionally requires the full control-token role.
// Paired credentials cannot mint pairing grants, manage sessions, open the
// temporary desktop viewer, or stop the Spotify lifecycle.
func (s *Server) authorizePrimaryMutation(w http.ResponseWriter, r *http.Request) (string, bool) {
	ip, _, ok := s.authorizeMutationWithRole(w, r, true)
	return ip, ok
}

func (s *Server) authorizeMutationWithRole(w http.ResponseWriter, r *http.Request, requirePrimary bool) (string, authPrincipal, bool) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return "", authPrincipal{}, false
	}
	if requirePrimary && principal.Role != sessionRolePrimary {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "primary session required"})
		return "", authPrincipal{}, false
	}
	if !s.sameOrigin(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin request rejected"})
		return "", authPrincipal{}, false
	}
	if !s.auth.csrfMatches(principal.CSRF, r.Header.Get("X-Control-CSRF")) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf validation failed"})
		return "", authPrincipal{}, false
	}
	ip := clientIP(r)
	if !s.mutationLimit.allow(ip) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limit exceeded"})
		return "", authPrincipal{}, false
	}
	s.auth.ensureCSRFCookie(w, r, principal.CSRF, principal.Expires)
	return ip, principal, true
}

func (s *Server) mutate(w http.ResponseWriter, r *http.Request, name string, fn func(context.Context) (provider.Snapshot, bool, error)) {
	ip, ok := s.authorizeMutation(w, r)
	if !ok {
		return
	}
	s.mutateAuthorized(w, r, ip, name, fn)
}

// mutateIntent handles the only two commands that carry playback intent. The
// body is read before authorisation (it is bounded), but the intent is only
// applied after the request is authenticated, authorised and rate limited.
func (s *Server) mutateIntent(w http.ResponseWriter, r *http.Request, name string, fn func(context.Context) (provider.Snapshot, bool, error)) {
	intent, err := decodeIntent(w, r)
	hasIntent := true
	if errors.Is(err, errNoIntent) {
		hasIntent = false
	} else if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	ip, ok := s.authorizeMutation(w, r)
	if !ok {
		return
	}
	if !s.applyIntentFor(w, r, name, intent, hasIntent) {
		return
	}
	s.mutateAuthorized(w, r, ip, name, fn)
}

func (s *Server) mutateAuthorized(w http.ResponseWriter, r *http.Request, ip, name string, fn func(context.Context) (provider.Snapshot, bool, error)) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	snap, reconciled, err := fn(ctx)
	if err != nil {
		if errors.Is(err, context.Canceled) && r.Context().Err() != nil {
			return
		}
		status := http.StatusBadGateway
		switch {
		case errors.Is(err, ErrUnsupported):
			status = http.StatusConflict
		case errors.Is(err, provider.ErrUnavailable), errors.Is(err, ErrStale):
			status = http.StatusServiceUnavailable
		case errors.Is(err, context.DeadlineExceeded):
			status = http.StatusGatewayTimeout
		}
		s.log.Warn("control command failed", "command", name, "status", status, "error", err, "remote", ip)
		lease, generation := leaseFromRequest(r)
		writeJSON(w, status, map[string]any{
			"error": http.StatusText(status),
			"state": s.buildState(snap, false, s.lifecycleStatus(r.Context()), s.cachedSession(), lease, generation),
		})
		return
	}
	if reconciled && s.lifecycle != nil {
		// Explicit playback/control actions keep the player alive; background
		// state polling never reaches this path.
		touchCtx, cancelTouch := context.WithTimeout(context.Background(), time.Second)
		_, _ = s.lifecycle.Touch(touchCtx)
		cancelTouch()
	}
	if reconciled {
		s.log.Info("control command applied", "command", name, "remote", ip)
	} else {
		s.log.Warn("control command not reconciled", "command", name, "remote", ip)
	}
	lease, generation := leaseFromRequest(r)
	writeState(w, http.StatusOK, s.buildState(snap, reconciled, s.lifecycleStatus(r.Context()), s.cachedSession(), lease, generation))
}

func (s *Server) handleNotFound(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	http.Error(w, "not found", http.StatusNotFound)
}

// hostIsAllowed reports whether a request Host is covered by the configured
// allowlist. An empty allowlist keeps development behavior. The CSP uses this
// to avoid deriving a WebSocket source from an unconfigured Host header.
func (s *Server) hostIsAllowed(host string) bool {
	if len(s.cfg.AllowedHosts) == 0 {
		return true
	}
	for _, candidate := range s.cfg.AllowedHosts {
		if strings.EqualFold(host, candidate) {
			return true
		}
	}
	return false
}

// sameOrigin requires a demonstrably same-origin request for mutations and
// login. Non-browser callers must send Origin or Sec-Fetch-Site explicitly.
func (s *Server) sameOrigin(r *http.Request) bool {
	if len(s.cfg.AllowedHosts) > 0 {
		host := strings.ToLower(r.Host)
		allowed := false
		for _, candidate := range s.cfg.AllowedHosts {
			if host == candidate {
				allowed = true
				break
			}
		}
		if !allowed {
			return false
		}
	}

	origin := r.Header.Get("Origin")
	if origin != "" && origin != "null" {
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" {
			return false
		}
		normalized := strings.ToLower(u.Scheme + "://" + u.Host)
		if s.cfg.AllowedOrigin != "" {
			// In production CONTROL_ORIGIN is authoritative for scheme and
			// host. The control sits behind a TLS terminator, so the request's
			// own scheme cannot establish the public origin; comparing only
			// the host would accept an http Origin for an https deployment.
			if normalized == s.cfg.AllowedOrigin {
				return true
			}
			// Only permit the loopback alias when explicitly allowlisted and
			// the browser is posting to its own host on the configured port.
			return len(s.cfg.AllowedHosts) > 0 && u.Scheme == "http" &&
				u.Hostname() == "localhost" && strings.EqualFold(u.Host, r.Host) &&
				s.cfg.AllowedOrigin == "http://127.0.0.1:"+u.Port()
		}
		// Development (no configured public origin): a same-host Origin is
		// accepted, matching the browser's own document origin.
		return strings.EqualFold(u.Host, r.Host)
	}

	site := r.Header.Get("Sec-Fetch-Site")
	return site == "same-origin" || site == "none"
}

// isTokenHost keeps a request Host header safe to insert into a CSP source
// list. net/http has already rejected malformed hosts; this is defense in depth.
func isTokenHost(host string) bool {
	if host == "" || len(host) > 255 {
		return false
	}
	for _, r := range host {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= 'A' && r <= 'Z':
		case r >= '0' && r <= '9':
		case r == '.', r == '-', r == ':', r == '[', r == ']', r == '%':
		default:
			return false
		}
	}
	return true
}

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	imgHosts := strings.Join(provider.ArtworkCSPHosts, " ")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The temporary desktop viewer uses a same-origin WebSocket. CSP
		// 'self' coverage for ws/wss is inconsistent across browsers, so add
		// this page's own origin only; never a wildcard and never on other
		// pages.
		connect := "'self'"
		if r.URL.Path == "/desktop" {
			if s.cfg.AllowedOrigin != "" {
				if u, err := url.Parse(s.cfg.AllowedOrigin); err == nil && u.Host != "" {
					scheme := "ws"
					if strings.EqualFold(u.Scheme, "https") {
						scheme = "wss"
					}
					connect += " " + scheme + "://" + u.Host
				}
			} else if r.Host != "" && isTokenHost(r.Host) && s.hostIsAllowed(r.Host) {
				connect += " ws://" + r.Host + " wss://" + r.Host
			}
		}
		csp := "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: " + imgHosts +
			"; media-src 'self'; connect-src " + connect + "; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Robots-Tag", "noindex")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) accessLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &recordingWriter{ResponseWriter: w}
		next.ServeHTTP(rec, r)
		level := slog.LevelInfo
		if r.URL.Path == "/healthz" {
			level = slog.LevelDebug
		}
		s.log.Log(r.Context(), level, "control request",
			"method", r.Method,
			"path", r.URL.Path,
			"status", rec.statusCode(),
			"bytes", rec.bytes,
			"duration", time.Since(start).Round(time.Millisecond).String(),
			"remote", clientIP(r),
		)
	})
}

func (s *Server) recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tracked := &trackingWriter{ResponseWriter: w}
		defer func() {
			if v := recover(); v != nil {
				s.log.Error("panic serving control request", "panic", v, "path", r.URL.Path)
				if !tracked.wroteHeader {
					http.Error(tracked, "internal server error", http.StatusInternalServerError)
					return
				}
				panic(http.ErrAbortHandler)
			}
		}()
		next.ServeHTTP(tracked, r)
	})
}

type trackingWriter struct {
	http.ResponseWriter
	wroteHeader bool
}

func (t *trackingWriter) WriteHeader(code int) {
	if !t.wroteHeader {
		t.wroteHeader = true
	}
	t.ResponseWriter.WriteHeader(code)
}

func (t *trackingWriter) Write(p []byte) (int, error) {
	if !t.wroteHeader {
		t.wroteHeader = true
	}
	return t.ResponseWriter.Write(p)
}

func (t *trackingWriter) FlushError() error {
	t.wroteHeader = true
	return http.NewResponseController(t.ResponseWriter).Flush()
}

func (t *trackingWriter) Flush() {
	t.wroteHeader = true
	if f, ok := t.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (t *trackingWriter) Unwrap() http.ResponseWriter { return t.ResponseWriter }

type recordingWriter struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (r *recordingWriter) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *recordingWriter) Write(p []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	n, err := r.ResponseWriter.Write(p)
	r.bytes += int64(n)
	return n, err
}

func (r *recordingWriter) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func (r *recordingWriter) statusCode() int {
	if r.status == 0 {
		return http.StatusOK
	}
	return r.status
}

type streamInfo struct {
	Container   string `json:"container"`
	Codec       string `json:"codec"`
	BitrateKbps int    `json:"bitrateKbps"`
	SampleRate  int    `json:"sampleRate"`
	Channels    int    `json:"channels"`
}

type statePayload struct {
	Available    bool                  `json:"available"`
	Connection   string                `json:"connection"`
	UpdatedAt    time.Time             `json:"updatedAt"`
	ServerTime   time.Time             `json:"serverTime"`
	Playing      bool                  `json:"playing"`
	Stopped      bool                  `json:"stopped"`
	Playback     string                `json:"playback"`
	Track        provider.Track        `json:"track"`
	PositionMs   int64                 `json:"positionMs"`
	Volume       float64               `json:"volume"`
	Repeat       string                `json:"repeat"`
	Capabilities provider.Capabilities `json:"capabilities"`
	Stream       streamInfo            `json:"stream"`
	Lifecycle    LifecycleStatus       `json:"lifecycle"`
	Reconciled   bool                  `json:"reconciled"`
	Warning      string                `json:"warning,omitempty"`

	// SessionRenewAfterSeconds tells the web/Android client when the next
	// explicit, user-initiated renewal may be attempted. It is only attached
	// to GET /api/state and never triggers renewal by itself.
	SessionRenewAfterSeconds *int64 `json:"sessionRenewAfterSeconds,omitempty"`

	// Listening ownership, explicit intent and audio transport hints.
	Listener      listenerPayload `json:"listener"`
	Intent        intentPayload   `json:"intent"`
	IntentVersion uint64          `json:"intentVersion"`
	Audio         audioPayload    `json:"audio"`

	// SessionAuthenticated lets the browser fallback (used with older payloads
	// and fixtures) apply the same positive-session override without exposing
	// any account details.
	SessionAuthenticated bool `json:"sessionAuthenticated,omitempty"`
}

func (s *Server) statePayload(snap provider.Snapshot, reconciled bool, lifecycle LifecycleStatus, session sessionStatus) statePayload {
	return statePayload{
		Available:            snap.Available,
		Connection:           snap.Connection,
		UpdatedAt:            snap.UpdatedAt,
		Playing:              snap.Playing,
		Stopped:              snap.Stopped,
		Playback:             derivePlayback(snap, lifecycle, session),
		Track:                snap.Track,
		PositionMs:           snap.PositionMs,
		Volume:               snap.Volume,
		Repeat:               snap.Repeat,
		Capabilities:         snap.Capabilities,
		SessionAuthenticated: session == sessionAuthenticated,
		Stream: streamInfo{
			Container:   "ogg",
			Codec:       "opus",
			BitrateKbps: s.cfg.Audio.BitrateKbps,
			SampleRate:  s.cfg.Audio.SampleRate,
			Channels:    s.cfg.Audio.Channels,
		},
		Lifecycle:  lifecycle,
		Reconciled: reconciled,
		Warning:    snap.Warning,
	}
}

func writeState(w http.ResponseWriter, status int, payload statePayload) {
	writeJSON(w, status, payload)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func roundSeconds(d time.Duration) float64 {
	return math.Round(d.Seconds()*10) / 10
}
