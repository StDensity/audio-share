package control

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httputil"
	"strings"
	"sync"
	"time"
)

const (
	desktopCookieName = "ra_desktop"
	// The desktop cookie is scoped to the whole control origin so the explicit
	// stop endpoint can prove ownership. It remains HttpOnly and is never read
	// by page JavaScript.
	desktopCookiePath         = "/"
	desktopTokenBytes         = 32
	desktopStartTimeout       = 10 * time.Second
	desktopStopTimeout        = 5 * time.Second
	desktopDefaultTTL         = 10 * time.Minute
	desktopDefaultAttachGrace = 15 * time.Second
)

// desktopAPI is the agent surface used by the temporary desktop viewer. The
// lifecycle client implements it over the existing authenticated Unix socket;
// tests can replace it without opening a VNC or lifecycle port.
type desktopAPI interface {
	StartDesktop(context.Context) (DesktopSession, error)
	StopDesktop(context.Context) error
	DesktopVNCProxy() http.Handler
}

var _ desktopAPI = (*lifecycleClient)(nil)

// desktopAuthEntry binds one short-lived desktop cookie to the control session
// that created it. The cookie is never the VNC password and is never readable by
// page JavaScript.
type desktopAuthEntry struct {
	session  string
	started  time.Time
	expires  time.Time
	timer    *time.Timer
	attached bool
}

type desktopAuthorizer struct {
	mu      sync.Mutex
	entries map[string]*desktopAuthEntry
}

func newDesktopAuthorizer() *desktopAuthorizer {
	return &desktopAuthorizer{entries: make(map[string]*desktopAuthEntry)}
}

func (a *desktopAuthorizer) issue(session string, expires time.Time, onExpire func(string)) (string, error) {
	if session == "" {
		return "", errors.New("control session is required")
	}
	remaining := time.Until(expires)
	if remaining <= 0 {
		return "", errors.New("desktop authorization is already expired")
	}
	raw := make([]byte, desktopTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	entry := &desktopAuthEntry{session: session, started: time.Now(), expires: expires}
	a.mu.Lock()
	a.entries[token] = entry
	a.mu.Unlock()

	timer := time.AfterFunc(remaining, func() { onExpire(token) })
	a.mu.Lock()
	current, ok := a.entries[token]
	if ok {
		current.timer = timer
	}
	a.mu.Unlock()
	if !ok {
		// The authorization was revoked (or expired) while the timer was
		// being created; make sure the callback cannot fire later.
		timer.Stop()
		return "", errors.New("desktop authorization expired")
	}
	return token, nil
}

func (a *desktopAuthorizer) validate(token, session string) bool {
	if token == "" || session == "" {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	entry, ok := a.entries[token]
	if !ok {
		return false
	}
	if entry.session != session {
		// Another authenticated session cannot revoke the owner's
		// authorization just by presenting the stolen cookie.
		return false
	}
	if !time.Now().Before(entry.expires) {
		// Leave the expiry timer armed: its callback removes any remaining
		// authorizations and closes the agent session so a failed proxy probe
		// cannot leave the desktop running.
		return false
	}
	return true
}

func (a *desktopAuthorizer) revoke(token string) bool {
	if token == "" {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	entry, ok := a.entries[token]
	if !ok {
		return false
	}
	delete(a.entries, token)
	if entry.timer != nil {
		entry.timer.Stop()
	}
	return true
}

func (a *desktopAuthorizer) empty() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.entries) == 0
}

// takeStale removes and returns one authorization that never attached its
// WebSocket and is older than grace. An abandoned viewer (closed tab, lost
// network, or a handshake that never completed) must not keep the singleton
// desktop locked until its full TTL. Attached sessions are never taken.
func (a *desktopAuthorizer) takeStale(now time.Time, grace time.Duration) (string, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for token, entry := range a.entries {
		if entry.attached || now.Sub(entry.started) < grace {
			continue
		}
		delete(a.entries, token)
		if entry.timer != nil {
			entry.timer.Stop()
		}
		return token, true
	}
	return "", false
}

// close stops all authorization timers and returns how many sessions were
// still pending. The caller may use that to close the agent session.
func (a *desktopAuthorizer) close() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	count := len(a.entries)
	for token, entry := range a.entries {
		if entry.timer != nil {
			entry.timer.Stop()
		}
		delete(a.entries, token)
	}
	return count
}

// newDesktopVNCProxy builds a reverse proxy to the agent's noVNC route. The
// reverse proxy native Upgrade handling carries websockify through the same
// authenticated Unix socket without publishing a second port.
func newDesktopVNCProxy(transport *http.Transport, token string) http.Handler {
	return &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: 100 * time.Millisecond,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme = "http"
			pr.Out.URL.Host = "unix"
			pr.Out.Host = "unix"
			// The viewer carries no session data in the query string.
			pr.Out.URL.RawQuery = ""
			pr.Out.URL.ForceQuery = false
			pr.Out.Header.Set("Authorization", "Bearer "+token)
			// The control cookies and CSRF header are for this service only.
			for _, header := range []string{
				"Cookie",
				"Origin",
				"Referer",
				"X-Control-CSRF",
				"Forwarded",
				"X-Forwarded-For",
				"X-Forwarded-Host",
				"X-Forwarded-Proto",
			} {
				pr.Out.Header.Del(header)
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			// Preserve the control service's CSP, framing and no-store policy
			// even if an older bundled noVNC tree ships its own headers.
			for _, header := range []string{
				"Set-Cookie",
				"Content-Security-Policy",
				"X-Frame-Options",
				"Referrer-Policy",
				"Permissions-Policy",
				"Cross-Origin-Opener-Policy",
				"Cross-Origin-Resource-Policy",
			} {
				resp.Header.Del(header)
			}
			resp.Header.Set("Cache-Control", "no-store")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, _ error) {
			if r.Context().Err() != nil {
				return
			}
			http.Error(w, "desktop proxy unavailable", http.StatusBadGateway)
		},
	}
}

func (s *Server) desktopMaxTTL() time.Duration {
	if s.cfg == nil || s.cfg.DesktopTTL <= 0 {
		return desktopDefaultTTL
	}
	return s.cfg.DesktopTTL
}

func (s *Server) desktopAttachGrace() time.Duration {
	if s.cfg == nil || s.cfg.DesktopAttachGrace <= 0 {
		return desktopDefaultAttachGrace
	}
	return s.cfg.DesktopAttachGrace
}

func (s *Server) handleDesktopPage(w http.ResponseWriter, r *http.Request) {
	csrf, expires, ok := s.auth.session(r)
	if !ok {
		http.Redirect(w, r, "/login", http.StatusSeeOther)
		return
	}
	principal, _ := s.auth.authenticate(r)
	if principal.Role != sessionRolePrimary {
		http.Error(w, "primary session required", http.StatusForbidden)
		return
	}
	s.auth.ensureCSRFCookie(w, r, csrf, expires)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(s.desktopPage)
}

func (s *Server) handleDesktopStart(w http.ResponseWriter, r *http.Request) {
	ip, ok := s.authorizePrimaryMutation(w, r)
	if !ok {
		return
	}
	if s.desktop == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "desktop is unavailable"})
		return
	}
	session := sessionCookieValue(r)
	if session == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}

	s.desktopMu.Lock()
	defer s.desktopMu.Unlock()
	if _, stale := s.desktopAuth.takeStale(time.Now(), s.desktopAttachGrace()); stale {
		s.log.Info("replacing abandoned desktop session", "remote", ip)
		if err := s.closeDesktopAgent(); err != nil {
			s.log.Warn("abandoned desktop session could not be closed", "error", err, "remote", ip)
		}
	}
	if !s.desktopAuth.empty() {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "desktop session is busy"})
		return
	}
	_, sessionExpiry, _ := s.auth.session(r)
	ctx, cancel := context.WithTimeout(r.Context(), desktopStartTimeout)
	defer cancel()
	desktop, err := s.desktop.StartDesktop(ctx)
	if err != nil {
		// A lost response can leave the agent running without an owner.
		// An explicit rejection (especially 409) never belongs to us.
		var rejected *lifecycleHTTPError
		if !errors.As(err, &rejected) {
			s.closeDesktopAgent()
		}
		s.writeDesktopStartError(w, r, err)
		return
	}
	if ctx.Err() != nil || !validDesktopPassword(desktop.Password) || desktop.ExpiresAt.IsZero() {
		s.closeDesktopAgent()
		s.log.Warn("desktop agent returned an invalid session", "remote", ip)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "desktop request failed"})
		return
	}
	now := time.Now()
	expires := desktop.ExpiresAt
	if max := now.Add(s.desktopMaxTTL()); expires.After(max) {
		expires = max
	}
	if sessionExpiry.Before(expires) {
		expires = sessionExpiry
	}
	if !expires.After(now) {
		s.closeDesktopAgent()
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "desktop request failed"})
		return
	}

	token, err := s.desktopAuth.issue(session, expires, s.expireDesktop)
	if err != nil {
		s.closeDesktopAgent()
		s.log.Warn("could not issue desktop authorization", "error", err, "remote", ip)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "desktop request failed"})
		return
	}
	s.setDesktopCookie(w, token, expires)
	s.log.Info("desktop session started", "expiresAt", expires.UTC().Format(time.RFC3339), "remote", ip)
	writeJSON(w, http.StatusOK, map[string]string{
		"password":  desktop.Password,
		"expiresAt": expires.UTC().Format(time.RFC3339),
	})
}

func (s *Server) revokeSessionDesktop(w http.ResponseWriter, r *http.Request) {
	s.desktopMu.Lock()
	defer s.desktopMu.Unlock()
	session := sessionCookieValue(r)
	if session == "" {
		return
	}
	s.desktopAuth.mu.Lock()
	var token string
	for key, entry := range s.desktopAuth.entries {
		if entry.session == session {
			token = key
			break
		}
	}
	s.desktopAuth.mu.Unlock()
	if s.desktopAuth.revoke(token) {
		s.closeDesktopAgent()
	}
	s.clearDesktopCookie(w)
}

// revokeDesktopForSessionID removes any temporary desktop authorization owned
// by a revoked session and closes the agent when no other owner remains.
func (s *Server) revokeDesktopForSessionID(sessionID string) {
	if sessionID == "" {
		return
	}
	s.desktopMu.Lock()
	defer s.desktopMu.Unlock()
	s.desktopAuth.mu.Lock()
	var token string
	for key, entry := range s.desktopAuth.entries {
		if s.auth.sessionIDFromCookie(entry.session) == sessionID {
			token = key
			break
		}
	}
	s.desktopAuth.mu.Unlock()
	if token == "" {
		return
	}
	if s.desktopAuth.revoke(token) && s.desktop != nil && s.desktopAuth.empty() {
		if err := s.closeDesktopAgent(); err != nil {
			s.log.Warn("revoked session desktop cleanup failed", "error", err)
		}
	}
}

func (s *Server) handleDesktopStop(w http.ResponseWriter, r *http.Request) {
	ip, ok := s.authorizePrimaryMutation(w, r)
	if !ok {
		return
	}
	s.desktopMu.Lock()
	defer s.desktopMu.Unlock()
	session := sessionCookieValue(r)
	cookie, cookieErr := r.Cookie(desktopCookieName)
	owned := cookieErr == nil && s.desktopAuth.validate(cookie.Value, session)
	if owned {
		s.desktopAuth.revoke(cookie.Value)
	}
	s.clearDesktopCookie(w)
	w.Header().Set("Cache-Control", "no-store")
	if s.desktop == nil || !owned {
		// Nothing this session owns has to be closed. The expiry timer (or the
		// agent) still owns cleanup for another session's authorization.
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err := s.closeDesktopAgent(); err != nil {
		s.log.Warn("desktop stop failed", "error", err, "remote", ip)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "desktop close failed"})
		return
	}
	s.log.Info("desktop session stopped", "remote", ip)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDesktopVNC(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		http.Error(w, "authentication required", http.StatusUnauthorized)
		return
	}
	if principal.Role != sessionRolePrimary {
		http.Error(w, "primary session required", http.StatusForbidden)
		return
	}
	session := sessionCookieValue(r)
	if session == "" {
		http.Error(w, "authentication required", http.StatusUnauthorized)
		return
	}
	if s.desktop == nil {
		http.Error(w, "desktop is unavailable", http.StatusServiceUnavailable)
		return
	}
	cookie, err := r.Cookie(desktopCookieName)
	if err != nil || !s.desktopAuth.validate(cookie.Value, session) {
		http.Error(w, "desktop authorization required", http.StatusUnauthorized)
		return
	}
	if isWebSocketUpgrade(r) && !s.desktopWebSocketOrigin(r) {
		http.Error(w, "cross-origin websocket rejected", http.StatusForbidden)
		return
	}
	path := strings.TrimPrefix(r.URL.Path, "/desktop/vnc/")
	if isWebSocketUpgrade(r) {
		if path != "websockify" {
			http.NotFound(w, r)
			return
		}
		s.desktopAuth.mu.Lock()
		entry := s.desktopAuth.entries[cookie.Value]
		allowed := entry != nil && !entry.attached && time.Now().Before(entry.expires)
		if allowed {
			entry.attached = true
		}
		s.desktopAuth.mu.Unlock()
		if !allowed {
			http.Error(w, "desktop already attached", http.StatusConflict)
			return
		}
		defer s.expireDesktop(cookie.Value)
	} else if r.Header.Get("Upgrade") != "" || !strings.HasSuffix(path, ".js") ||
		(!strings.HasPrefix(path, "core/") && !strings.HasPrefix(path, "vendor/")) || strings.Contains(path, "..") {
		http.NotFound(w, r)
		return
	}
	proxy := s.desktop.DesktopVNCProxy()
	if proxy == nil {
		http.Error(w, "desktop is unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	proxy.ServeHTTP(w, r)
}

// Caller holds desktopMu. Retry before releasing it so a delayed cleanup
// cannot terminate a later viewer. Authorization stays revoked throughout.
func (s *Server) closeDesktopAgent() error {
	if s.desktop == nil {
		return nil
	}
	var err error
	for attempt := 0; attempt < 2; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), desktopStopTimeout/2)
		err = s.desktop.StopDesktop(ctx)
		cancel()
		if err == nil {
			return nil
		}
	}
	s.log.Warn("desktop cleanup failed after retry", "error", err)
	return err
}

func (s *Server) expireDesktop(token string) {
	s.desktopMu.Lock()
	defer s.desktopMu.Unlock()
	if !s.desktopAuth.revoke(token) {
		return
	}
	if s.desktop == nil || !s.desktopAuth.empty() {
		return
	}
	if err := s.closeDesktopAgent(); err != nil {
		s.log.Warn("expired desktop session could not be closed", "error", err)
		return
	}
	s.log.Info("desktop session expired")
}

func (s *Server) writeDesktopStartError(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		return
	}
	status := http.StatusBadGateway
	message := "desktop request failed"
	var agentErr *lifecycleHTTPError
	if errors.As(err, &agentErr) {
		switch agentErr.Status {
		case http.StatusNotFound, http.StatusServiceUnavailable:
			status, message = http.StatusServiceUnavailable, "desktop is unavailable"
		case http.StatusConflict:
			status, message = http.StatusConflict, "desktop session is busy"
		case http.StatusTooManyRequests:
			status, message = http.StatusTooManyRequests, "desktop session is rate limited"
			w.Header().Set("Retry-After", "1")
		}
	} else if errors.Is(err, context.DeadlineExceeded) {
		status, message = http.StatusGatewayTimeout, "desktop request timed out"
	}
	s.log.Warn("desktop start failed", "status", status, "error", err, "remote", clientIP(r))
	writeJSON(w, status, map[string]string{"error": message})
}

func isWebSocketUpgrade(r *http.Request) bool {
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") &&
		headerHasToken(r.Header.Get("Connection"), "upgrade")
}

func headerHasToken(value, token string) bool {
	for _, part := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

// desktopWebSocketOrigin requires a real same-origin Origin header. Unlike
// ordinary mutations it never accepts Sec-Fetch-Site alone, because a
// successful cross-origin websocket would give full desktop control.
func (s *Server) desktopWebSocketOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" || origin == "null" {
		return false
	}
	return s.sameOrigin(r)
}

func sessionCookieValue(r *http.Request) string {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		return ""
	}
	return cookie.Value
}

func (s *Server) setDesktopCookie(w http.ResponseWriter, token string, expires time.Time) {
	maxAge := int(time.Until(expires).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     desktopCookieName,
		Value:    token,
		Path:     desktopCookiePath,
		Expires:  expires,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   s.cfg.SecureCookies,
		SameSite: http.SameSiteStrictMode,
	})
}

func (s *Server) clearDesktopCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     desktopCookieName,
		Value:    "",
		Path:     desktopCookiePath,
		MaxAge:   -1,
		Expires:  time.Unix(1, 0),
		HttpOnly: true,
		Secure:   s.cfg.SecureCookies,
		SameSite: http.SameSiteStrictMode,
	})
}
