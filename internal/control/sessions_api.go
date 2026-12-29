package control

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type sessionCapabilities struct {
	Playback       bool `json:"playback"`
	Pairing        bool `json:"pairing"`
	Sessions       bool `json:"sessions"`
	Desktop        bool `json:"desktop"`
	LoginQR        bool `json:"loginQr"`
	LifecycleStart bool `json:"lifecycleStart"`
	LifecycleStop  bool `json:"lifecycleStop"`
}

type sessionPayload struct {
	ID                string              `json:"id"`
	Role              string              `json:"role"`
	Label             string              `json:"label"`
	CreatedAt         time.Time           `json:"createdAt"`
	LastUsedAt        time.Time           `json:"lastUsedAt,omitempty"`
	ExpiresAt         time.Time           `json:"expiresAt"`
	RenewAfterSeconds *int64              `json:"renewAfterSeconds,omitempty"`
	Current           bool                `json:"current,omitempty"`
	Capabilities      sessionCapabilities `json:"capabilities"`
}

func sessionCapabilitiesFor(role string) sessionCapabilities {
	if role == sessionRolePrimary {
		return sessionCapabilities{
			Playback:       true,
			Pairing:        true,
			Sessions:       true,
			Desktop:        true,
			LoginQR:        true,
			LifecycleStart: true,
			LifecycleStop:  true,
		}
	}
	// A paired device is deliberately limited to playback, streaming and
	// discovery plus starting Spotify for playback. Desktop, login QR, pairing,
	// session management and process stop remain primary-only.
	return sessionCapabilities{
		Playback:       true,
		LifecycleStart: true,
	}
}

func sessionPayloadFor(record sessionRecord, current bool) sessionPayload {
	return sessionPayload{
		ID:           record.ID,
		Role:         record.Role,
		Label:        record.Label,
		CreatedAt:    record.CreatedAt.UTC(),
		LastUsedAt:   record.LastUsedAt.UTC(),
		ExpiresAt:    record.ExpiresAt.UTC(),
		Current:      current,
		Capabilities: sessionCapabilitiesFor(record.Role),
	}
}

// requireSession accepts either a primary or paired credential.
func (s *Server) requireSession(w http.ResponseWriter, r *http.Request) (authPrincipal, bool) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return authPrincipal{}, false
	}
	return principal, true
}

// requirePrimary rejects paired device credentials for sensitive read/admin
// endpoints with 403 instead of redirecting or silently degrading.
func (s *Server) requirePrimary(w http.ResponseWriter, r *http.Request) (authPrincipal, bool) {
	principal, ok := s.requireSession(w, r)
	if !ok {
		return authPrincipal{}, false
	}
	if principal.Role != sessionRolePrimary {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "primary session required"})
		return authPrincipal{}, false
	}
	return principal, true
}

func (s *Server) revokeSessionArtifacts(sessionID string) {
	if sessionID == "" {
		return
	}
	s.sessionConns.cancelSession(sessionID)
	s.auth.sessions.revokeGrantsByCreator(sessionID)
	s.revokeDesktopForSessionID(sessionID)
}

func (s *Server) sessionTTLForRole(role string) time.Duration {
	if role == sessionRolePaired {
		return s.cfg.PairedSessionTTL
	}
	return s.cfg.SessionTTL
}

func sessionRenewAfterPtr(record sessionRecord, ttl time.Duration, now time.Time) *int64 {
	seconds := sessionRenewAfterSeconds(record, ttl, now)
	return &seconds
}

func (s *Server) handleSessionInfo(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	record, ok := s.auth.sessions.get(principal.SessionID)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	s.auth.ensureCSRFCookie(w, r, principal.CSRF, principal.Expires)
	payload := sessionPayloadFor(record, true)
	payload.RenewAfterSeconds = sessionRenewAfterPtr(record, s.sessionTTLForRole(record.Role), s.auth.now())
	writeJSON(w, http.StatusOK, payload)
}

// handleSessionRefresh slides a session on explicit, user-initiated activity.
// Passive polling, streaming, SSE and background work never call this route.
// The response is idempotent: a request before the daily (or half-TTL) renewal
// window, or with a signed cookie from before an earlier renewal, returns the
// current schedule without extending the session or issuing a new cookie.
func (s *Server) handleSessionRefresh(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.sameOrigin(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin request rejected"})
		return
	}
	if !s.auth.csrfMatches(principal.CSRF, r.Header.Get("X-Control-CSRF")) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf validation failed"})
		return
	}
	ttl := s.sessionTTLForRole(principal.Role)
	var (
		session string
		csrf    string
		expires time.Time
	)
	record, renewed, err := s.auth.sessions.renew(principal.SessionID, principal.CookieExpires, ttl, func(next sessionRecord) error {
		csrf = principal.CSRF
		session, expires = s.auth.cookieForRecordWithCSRF(next, csrf)
		return nil
	})
	if errors.Is(err, errSessionInactive) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if err != nil {
		s.log.Warn("could not renew session", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "session renewal could not be saved; retry the request"})
		return
	}
	if renewed {
		s.auth.setCookies(w, session, csrf, expires)
	}
	payload := map[string]any{
		"renewed":           renewed,
		"renewAfterSeconds": sessionRenewAfterSeconds(record, ttl, s.auth.now()),
	}
	if renewed {
		payload["expiresAt"] = record.ExpiresAt.UTC()
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleSessionsList(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.requirePrimary(w, r)
	if !ok {
		return
	}
	records := s.auth.sessions.list()
	payload := make([]sessionPayload, 0, len(records))
	for _, record := range records {
		payload = append(payload, sessionPayloadFor(record, record.ID == principal.SessionID))
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": payload})
}

func (s *Server) handleSessionRevoke(w http.ResponseWriter, r *http.Request) {
	_, principal, ok := s.authorizeMutationWithRole(w, r, true)
	if !ok {
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	id := strings.TrimSpace(req.ID)
	if !validSessionID(id) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "a valid session id is required"})
		return
	}
	if _, exists := s.auth.sessions.get(id); !exists {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "session not found"})
		return
	}
	revoked, err := s.auth.sessions.revoke(id)
	if err != nil {
		s.log.Warn("could not persist session revocation", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "session revocation could not be saved; retry the request"})
		return
	}
	if !revoked {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "session not found"})
		return
	}
	s.revokeSessionArtifacts(id)
	current := id == principal.SessionID
	if current {
		s.auth.clearCookies(w)
	}
	s.log.Info("session revoked", "remote", clientIP(r), "current", current)
	writeJSON(w, http.StatusOK, map[string]any{"revoked": true, "current": current})
}

// requestOrigin determines the public origin to embed in the local QR payload.
// In production CONTROL_ORIGIN is authoritative; development can still show
// the actual request origin, which the Android client will reject unless it is
// HTTPS.
func (s *Server) requestOrigin(r *http.Request) string {
	if s.cfg.AllowedOrigin != "" {
		return s.cfg.AllowedOrigin
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && origin != "null" {
		if normalized, err := normalizeOrigin(origin); err == nil {
			return normalized
		}
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if normalized, err := normalizeOrigin(scheme + "://" + r.Host); err == nil {
		return normalized
	}
	return ""
}

func (s *Server) handlePairGrantCreate(w http.ResponseWriter, r *http.Request) {
	ip, principal, ok := s.authorizeMutationWithRole(w, r, true)
	if !ok {
		return
	}
	if !s.pairGrantLimit.allow(ip) {
		w.Header().Set("Retry-After", "1")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "pairing request rate limit exceeded"})
		return
	}
	origin := s.requestOrigin(r)
	parsedOrigin, err := url.Parse(origin)
	if err != nil || !strings.EqualFold(parsedOrigin.Scheme, "https") || parsedOrigin.Host == "" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "pairing requires an HTTPS origin"})
		return
	}
	id, grant, expires, err := s.auth.sessions.createGrant(principal.SessionID, s.cfg.PairGrantTTL)
	if err != nil {
		if errors.Is(err, errPairGrantBusy) {
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too many pending pairing codes"})
			return
		}
		s.log.Warn("could not create pairing grant", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not create pairing code"})
		return
	}
	payload := encodePairingPayload(origin, grant)
	writeJSON(w, http.StatusOK, map[string]any{
		"id":         id,
		"grant":      grant,
		"origin":     origin,
		"payload":    payload,
		"expiresAt":  expires.UTC().Format(time.RFC3339),
		"ttlSeconds": int(s.cfg.PairGrantTTL.Seconds()),
	})
}

func (s *Server) handlePairGrantRevoke(w http.ResponseWriter, r *http.Request) {
	_, principal, ok := s.authorizeMutationWithRole(w, r, true)
	if !ok {
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	id := strings.TrimSpace(req.ID)
	if !validGrantID(id) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "a valid pairing code id is required"})
		return
	}
	if !s.auth.sessions.revokeGrant(id, principal.SessionID) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "pairing code not found"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handlePairGrantStatus(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requirePrimary(w, r); !ok {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if !validGrantID(id) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "pairing code not found"})
		return
	}
	state, expires, sessionID, ok := s.auth.sessions.grantStatus(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "pairing code not found"})
		return
	}
	payload := map[string]any{
		"id":        id,
		"state":     state,
		"expiresAt": expires.UTC().Format(time.RFC3339),
	}
	if state == "exchanged" && sessionID != "" {
		if session, found := s.auth.sessions.get(sessionID); found {
			payload["pairedSession"] = map[string]any{
				"id":        session.ID,
				"label":     session.Label,
				"createdAt": session.CreatedAt.UTC().Format(time.RFC3339),
			}
		}
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handlePairExchange(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		s.log.Warn("rejected cross-origin pairing exchange", "origin", r.Header.Get("Origin"), "host", r.Host)
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin pairing rejected"})
		return
	}
	ip := clientIP(r)
	if !s.pairExchangeLimit.allow(ip) {
		w.Header().Set("Retry-After", "1")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "pairing attempt rate limit exceeded"})
		return
	}
	var req struct {
		Grant string `json:"grant"`
		Label string `json:"label"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.Grant) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "pairing code is required"})
		return
	}
	label := sanitizeSessionLabel(req.Label, sessionRolePaired)
	if strings.TrimSpace(req.Label) == "" {
		label = "Android device"
	}
	record, _, err := s.auth.sessions.redeemGrant(req.Grant, label, s.cfg.PairedSessionTTL)
	if err != nil {
		switch {
		case errors.Is(err, errGrantInvalid):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "pairing code is invalid"})
		case errors.Is(err, errGrantExpired):
			writeJSON(w, http.StatusGone, map[string]string{"error": "pairing code expired"})
		case errors.Is(err, errGrantUsed):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "pairing code was already used"})
		case errors.Is(err, errTooManyPaired):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "too many paired devices"})
		case errors.Is(err, errPairGrantBusy):
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too many pending pairing codes"})
		default:
			s.log.Warn("pairing exchange failed", "error", err, "remote", ip)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "pairing failed"})
		}
		return
	}
	session, csrf, expires, err := s.auth.cookieForRecord(record)
	if err != nil {
		_, _ = s.auth.sessions.revoke(record.ID)
		s.log.Warn("could not sign paired session", "error", err, "remote", ip)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "pairing failed"})
		return
	}
	s.auth.setCookies(w, session, csrf, expires)
	s.log.Info("paired device credential issued", "remote", ip, "expiresAt", expires.UTC().Format(time.RFC3339))
	payload := sessionPayloadFor(record, true)
	payload.RenewAfterSeconds = sessionRenewAfterPtr(record, s.cfg.PairedSessionTTL, s.auth.now())
	writeJSON(w, http.StatusOK, payload)
}
