package main

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// NewHandler returns the agent HTTP API. Every endpoint except /healthz
// requires "Authorization: Bearer <LIFECYCLE_TOKEN>".
func NewHandler(agent *Agent, token string, logger *slog.Logger) http.Handler {
	return NewHandlerWithDesktop(agent, nil, token, logger)
}

// NewHandlerWithDesktop is NewHandler plus the temporary noVNC backend. A nil
// manager keeps the desktop endpoints authenticated but unavailable.
func NewHandlerWithDesktop(agent *Agent, desktop *desktopManager, token string, logger *slog.Logger) http.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	api := &api{agent: agent, desktop: desktop, token: token, logger: logger}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", api.healthz)
	mux.Handle("GET /status", api.authed(api.status))
	mux.Handle("POST /start", api.authed(api.start))
	mux.Handle("POST /stop", api.authed(api.stop))
	mux.Handle("POST /touch", api.authed(api.touch))
	mux.Handle("GET /login/qr", api.authed(api.loginQR))
	mux.Handle("POST /desktop/start", api.authed(api.desktopStart))
	mux.Handle("POST /desktop/stop", api.authed(api.desktopStop))
	mux.Handle("GET /desktop/vnc/{path...}", api.authed(api.desktopProxy))
	return mux
}

type api struct {
	agent   *Agent
	desktop *desktopManager
	token   string
	logger  *slog.Logger
}

func (a *api) authed(next http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !bearerOK(r.Header.Get("Authorization"), a.token) {
			a.logger.Debug("rejected unauthenticated request", "method", r.Method, "path", r.URL.Path)
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeJSON(w, http.StatusUnauthorized, errorResponse{Error: "unauthorized"})
			return
		}
		next(w, r)
	})
}

func (a *api) healthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, healthResponse{State: a.agent.Status().State})
}

func (a *api) status(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, a.agent.Status())
}

func (a *api) start(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, a.agent.Start())
}

func (a *api) stop(w http.ResponseWriter, _ *http.Request) {
	// An explicit Spotify stop also closes the temporary desktop. A recovery
	// session must never outlive the client it was opened to control.
	if a.desktop != nil {
		a.desktop.Stop()
	}
	writeJSON(w, http.StatusOK, a.agent.Stop())
}

func (a *api) touch(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, a.agent.Touch())
}

// loginQR returns the current login QR and its official pairing URL. The image
// must never be cached: the pairing code and image are short-lived and
// sensitive.
func (a *api) loginQR(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	qr, err := a.agent.CaptureLoginQR(ctx)
	switch {
	case err == nil:
	case errors.Is(err, errLoginQRNotReady):
		writeJSON(w, http.StatusConflict, errorResponse{Error: err.Error()})
		return
	case errors.Is(err, errLoginQRTooSoon):
		w.Header().Set("Retry-After", "1")
		writeJSON(w, http.StatusTooManyRequests, errorResponse{Error: "login QR requested too often"})
		return
	case errors.Is(err, errLoginQRDisabled):
		writeJSON(w, http.StatusServiceUnavailable, errorResponse{Error: "login QR capture is not configured"})
		return
	default:
		a.logger.Warn("login QR capture failed", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, errorResponse{Error: "login QR capture failed"})
		return
	}

	w.Header().Set("Referrer-Policy", "no-referrer")
	writeJSON(w, http.StatusOK, loginQRResponse{
		Image:      base64.StdEncoding.EncodeToString(qr.Image),
		LoginURL:   qr.LoginURL,
		CapturedAt: qr.CapturedAt.UTC().Format(time.RFC3339Nano),
	})
}

type loginQRResponse struct {
	Image      string `json:"image"`
	LoginURL   string `json:"loginUrl,omitempty"`
	CapturedAt string `json:"capturedAt"`
}

type healthResponse struct {
	State State `json:"state"`
}

// desktopStart returns the random RFB password and the session's RFC3339
// expiry. The password is intentionally returned only to the authenticated
// control caller; it is never logged or stored outside the private RFB file.
func (a *api) desktopStart(w http.ResponseWriter, r *http.Request) {
	if a.desktop == nil {
		writeJSON(w, http.StatusServiceUnavailable, errorResponse{Error: "desktop is not configured"})
		return
	}
	resp, err := a.desktop.Start(r.Context())
	if errors.Is(err, errDesktopBusy) {
		writeJSON(w, http.StatusConflict, errorResponse{Error: "desktop is already in use"})
		return
	}
	if err != nil {
		a.logger.Warn("temporary desktop start failed", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, errorResponse{Error: "desktop could not be started"})
		return
	}
	a.agent.Touch()
	writeJSON(w, http.StatusOK, resp)
}

func (a *api) desktopStop(w http.ResponseWriter, _ *http.Request) {
	if a.desktop != nil {
		a.desktop.Stop()
	}
	writeJSON(w, http.StatusOK, desktopStopResponse{Stopped: true})
}

func (a *api) desktopProxy(w http.ResponseWriter, r *http.Request) {
	if a.desktop == nil {
		writeJSON(w, http.StatusServiceUnavailable, errorResponse{Error: "desktop is not configured"})
		return
	}
	a.desktop.ProxyHandler().ServeHTTP(w, r)
}

type desktopStopResponse struct {
	Stopped bool `json:"stopped"`
}

type errorResponse struct {
	Error string `json:"error"`
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

// bearerOK compares the Authorization header in constant time. The scheme is
// matched case-insensitively, as required by HTTP.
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

// listenUnix removes a stale socket path, listens on a Unix socket and makes it
// group-readable/writable. No TCP listener is ever created.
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

func newHTTPServer(handler http.Handler, logger *slog.Logger) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
}
