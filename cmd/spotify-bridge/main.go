// Command spotify-bridge is a local-only proof of concept that lets the
// control plane call a small allowlist of Spotify client operations executed by
// a Spicetify extension inside the official client. It never exposes arbitrary
// URLs, JavaScript, session tokens or raw internal API payloads.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultExtAddr    = "127.0.0.1:8765"
	defaultSocketPath = "/run/audiocontrol/bridge.sock"
	callTimeout       = 15 * time.Second
	extIdleAfter      = 4 * time.Second
	maxRequestBytes   = 8 << 10
	maxResponseBytes  = 256 << 10
	maxEventBytes     = 8 << 10
	// maxPending is a hard backstop on outstanding commands. Callers already
	// time out after callTimeout, but a compromised or buggy control could open
	// many calls at once; without a cap the pending map and the renderer queue
	// would grow with it. It is not an authentication mechanism.
	maxPending = 64
)

var (
	trackURI  = regexp.MustCompile(`^spotify:track:[A-Za-z0-9]+$`)
	artistURI = regexp.MustCompile(`^spotify:artist:[A-Za-z0-9]+$`)
	albumURI  = regexp.MustCompile(`^spotify:album:[A-Za-z0-9]+$`)
)

var allowedOps = map[string]bool{
	"search":         true,
	"play":           true,
	"liked":          true,
	"trackLiked":     true,
	"setTrackLiked":  true,
	"lyrics":         true,
	"playlists":      true,
	"playlistTracks": true,
	"home":           true,
	"artist":         true,
	"album":          true,
	"dailyMixes":     true,
	"recent":         true,
	"history":        true,
	"queueAdd":       true,
	"queueRemove":    true,
	"queueList":      true,
	"getShuffle":     true,
	"setShuffle":     true,
	"playerState":    true,
	"session":        true,
}

type command struct {
	ID       string          `json:"id"`
	Op       string          `json:"op"`
	Params   json.RawMessage `json:"params,omitempty"`
	Deadline time.Time       `json:"-"`
}

type result struct {
	ID         string          `json:"id"`
	OK         bool            `json:"ok"`
	Data       json.RawMessage `json:"data,omitempty"`
	Error      string          `json:"error,omitempty"`
	Status     int             `json:"status,omitempty"`
	RetryAfter string          `json:"retryAfter,omitempty"`
}

type bridge struct {
	extToken    string
	socketToken string
	logger      *slog.Logger

	mu       sync.Mutex
	pending  map[string]chan result
	active   map[string]time.Time
	queue    chan command
	lastPoll time.Time
}

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	extAddr := strings.TrimSpace(envOr("BRIDGE_HTTP_ADDR", defaultExtAddr))
	socketPath := strings.TrimSpace(envOr("BRIDGE_SOCKET", defaultSocketPath))
	extToken := strings.TrimSpace(os.Getenv("BRIDGE_TOKEN"))
	socketToken := strings.TrimSpace(os.Getenv("BRIDGE_SOCKET_TOKEN"))
	if extToken == "" || socketToken == "" {
		logger.Error("BRIDGE_TOKEN and BRIDGE_SOCKET_TOKEN are required")
		os.Exit(2)
	}
	if len(extToken) < 16 || len(socketToken) < 16 {
		logger.Error("BRIDGE_TOKEN and BRIDGE_SOCKET_TOKEN must be at least 16 characters")
		os.Exit(2)
	}
	if !strings.HasPrefix(extAddr, "127.0.0.1:") && !strings.HasPrefix(extAddr, "localhost:") {
		logger.Error("BRIDGE_HTTP_ADDR must bind loopback", "addr", extAddr)
		os.Exit(2)
	}

	b := &bridge{
		extToken:    extToken,
		socketToken: socketToken,
		logger:      logger,
		pending:     make(map[string]chan result),
		active:      make(map[string]time.Time),
		queue:       make(chan command, 8),
	}

	extLn, err := net.Listen("tcp", extAddr)
	if err != nil {
		logger.Error("listen for extension", "error", err)
		os.Exit(1)
	}
	defer extLn.Close()

	socketLn, err := listenUnix(socketPath)
	if err != nil {
		logger.Error("listen on bridge socket", "error", err)
		os.Exit(1)
	}
	defer func() {
		_ = socketLn.Close()
		_ = os.Remove(socketPath)
	}()

	appCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	extSrv := newBridgeServer(b.extHandler())
	unixSrv := newBridgeServer(b.unixHandler())
	go func() { _ = extSrv.Serve(extLn) }()
	go func() { _ = unixSrv.Serve(socketLn) }()

	logger.Info("spotify bridge listening", "extension", extAddr, "socket", socketPath)
	<-appCtx.Done()

	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = extSrv.Shutdown(shutdown)
	_ = unixSrv.Shutdown(shutdown)
	logger.Info("spotify bridge stopped")
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

// ---- extension-facing API ---------------------------------------------------

func (b *bridge) extHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ext/next", b.authedExt(b.next))
	mux.HandleFunc("POST /ext/result", b.authedExt(b.finish))
	mux.HandleFunc("POST /ext/event", b.authedExt(b.event))
	return b.cors(mux)
}

func (b *bridge) next(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	b.lastPoll = time.Now()
	b.mu.Unlock()
	for {
		select {
		case cmd := <-b.queue:
			// A command whose caller already timed out must never run later on
			// reconnection. Drop it and its pending entry.
			deadline := cmd.Deadline
			if !deadline.IsZero() && time.Now().After(deadline) {
				b.mu.Lock()
				delete(b.pending, cmd.ID)
				b.mu.Unlock()
				continue
			}
			// Renderer operations time out after 7s. Allow one second for
			// delivery without masking a crashed renderer for the full 15s.
			if until := time.Now().Add(8 * time.Second); deadline.IsZero() || deadline.After(until) {
				deadline = until
			}
			b.mu.Lock()
			if b.active == nil {
				b.active = make(map[string]time.Time)
			}
			b.active[cmd.ID] = deadline
			b.mu.Unlock()
			writeJSON(w, http.StatusOK, cmd)
			return
		default:
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
}

func (b *bridge) finish(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxResponseBytes+1024)
	var res result
	if err := json.NewDecoder(r.Body).Decode(&res); err != nil || res.ID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid result"})
		return
	}
	b.mu.Lock()
	if _, dispatched := b.active[res.ID]; dispatched {
		b.lastPoll = time.Now()
		delete(b.active, res.ID)
	}
	ch, ok := b.pending[res.ID]
	delete(b.pending, res.ID)
	b.mu.Unlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown command"})
		return
	}
	select {
	case ch <- res:
	default:
	}
	w.WriteHeader(http.StatusNoContent)
}

// event treats a renderer heartbeat as liveness only. The body is validated and
// discarded: the bridge deliberately does not retain or return renderer-supplied
// JSON, so there is no unsanitized payload for a caller to store or forward.
func (b *bridge) event(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxEventBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid event"})
		return
	}
	if len(body) == 0 || !json.Valid(body) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid event"})
		return
	}
	b.mu.Lock()
	b.lastPoll = time.Now()
	b.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (b *bridge) authedExt(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !bearerOK(r.Header.Get("Authorization"), b.extToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

// cors allows only the Spotify client renderer origin. The bridge also binds
// to loopback, so this is defense in depth rather than the only control.
func (b *bridge) cors(next http.Handler) http.Handler {
	allowed := map[string]bool{
		"https://xpui.app.spotify.com": true,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			if !allowed[origin] {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "origin not allowed"})
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Cache-Control, Pragma")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ---- control-plane API ------------------------------------------------------

func (b *bridge) unixHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/status", b.authedUnix(b.status))
	mux.HandleFunc("POST /api/call", b.authedUnix(b.call))
	return mux
}

// extensionConnectedLocked reports extension liveness. A recent poll/event/result
// is activity, and an extension executing an already-dispatched command is still
// connected even though it cannot poll again until the command finishes. Failed
// or abandoned commands stop extending liveness at their deadline.
func (b *bridge) extensionConnectedLocked(now time.Time) bool {
	connected := !b.lastPoll.IsZero() && now.Sub(b.lastPoll) < extIdleAfter
	for id, deadline := range b.active {
		if now.Before(deadline) {
			connected = true
		} else {
			delete(b.active, id)
		}
	}
	return connected
}

func (b *bridge) status(w http.ResponseWriter, _ *http.Request) {
	b.mu.Lock()
	connected := b.extensionConnectedLocked(time.Now())
	b.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"extensionConnected": connected,
	})
}

func (b *bridge) call(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
	var req struct {
		Op     string          `json:"op"`
		Params json.RawMessage `json:"params,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if !allowedOps[req.Op] {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "operation not allowed"})
		return
	}
	if err := validateCallParams(req.Op, req.Params); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	b.mu.Lock()
	connected := b.extensionConnectedLocked(time.Now())
	b.mu.Unlock()
	if !connected {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Spotify extension is not connected"})
		return
	}

	id, err := randomID()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not create command"})
		return
	}
	ch := make(chan result, 1)
	b.mu.Lock()
	if len(b.pending) >= maxPending {
		b.mu.Unlock()
		// Hard backstop, never an auth boundary: refuse instead of growing the
		// pending map. The caller may retry after in-flight commands settle.
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "bridge has too many pending commands"})
		return
	}
	b.pending[id] = ch
	b.mu.Unlock()

	cmd := command{ID: id, Op: req.Op, Params: req.Params, Deadline: time.Now().Add(callTimeout)}
	select {
	case b.queue <- cmd:
	default:
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "bridge queue is full"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), callTimeout)
	defer cancel()
	select {
	case res := <-ch:
		if !res.OK {
			// Forward the upstream status for cases the UI can act on. A 429
			// keeps Spotify's Retry-After so the control layer can surface it
			// instead of hammering the API.
			switch res.Status {
			case http.StatusTooManyRequests:
				retry := strings.TrimSpace(res.RetryAfter)
				if retry == "" {
					retry = "1"
				}
				w.Header().Set("Retry-After", retry)
				writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": res.Error})
			case http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound,
				http.StatusConflict, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
				writeJSON(w, res.Status, map[string]string{"error": res.Error})
			default:
				writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": res.Error})
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "data": res.Data})
	case <-ctx.Done():
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "Spotify extension timed out"})
	}
}

func (b *bridge) authedUnix(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !bearerOK(r.Header.Get("Authorization"), b.socketToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

// ---- helpers ----------------------------------------------------------------

func validateCallParams(op string, raw json.RawMessage) error {
	switch op {
	case "trackLiked", "lyrics":
		var params struct {
			URI *string `json:"uri"`
		}
		if err := decodeStrictParams(raw, &params); err != nil {
			return errors.New("invalid params")
		}
		if params.URI == nil || !validTrackURI(*params.URI) {
			return errors.New("invalid uri")
		}
	case "setTrackLiked":
		var params struct {
			URI   *string `json:"uri"`
			Liked *bool   `json:"liked"`
		}
		if err := decodeStrictParams(raw, &params); err != nil {
			return errors.New("invalid params")
		}
		if params.URI == nil || !validTrackURI(*params.URI) {
			return errors.New("invalid uri")
		}
		if params.Liked == nil {
			return errors.New("liked must be boolean")
		}
	case "artist":
		var params struct {
			URI *string `json:"uri"`
		}
		if err := decodeStrictParams(raw, &params); err != nil {
			return errors.New("invalid params")
		}
		if params.URI == nil || !validSpotifyURI(*params.URI, artistURI) {
			return errors.New("invalid uri")
		}
	case "album":
		var params struct {
			URI    *string `json:"uri"`
			Offset *int    `json:"offset"`
			Limit  *int    `json:"limit"`
		}
		if err := decodeStrictParams(raw, &params); err != nil {
			return errors.New("invalid params")
		}
		if params.URI == nil || !validSpotifyURI(*params.URI, albumURI) {
			return errors.New("invalid uri")
		}
		if params.Offset != nil && (*params.Offset < 0 || *params.Offset > 1000000) {
			return errors.New("invalid offset")
		}
		if params.Limit != nil && (*params.Limit < 1 || *params.Limit > 50) {
			return errors.New("invalid limit")
		}
	}
	return nil
}

func decodeStrictParams(raw json.RawMessage, dst any) error {
	if len(raw) == 0 {
		return errors.New("missing params")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("trailing JSON")
	}
	return nil
}

func validTrackURI(uri string) bool {
	return validSpotifyURI(uri, trackURI)
}

func validSpotifyURI(uri string, pattern *regexp.Regexp) bool {
	return len(uri) <= 180 && pattern.MatchString(uri)
}

func bearerOK(header, token string) bool {
	const prefix = "bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return false
	}
	got := strings.TrimSpace(header[len(prefix):])
	if got == "" || token == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1
}

func randomID() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}

func listenUnix(path string) (net.Listener, error) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o660); err != nil {
		_ = ln.Close()
		_ = os.Remove(path)
		return nil, err
	}
	return ln, nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func newBridgeServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
}
