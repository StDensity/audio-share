package control

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	sessionCookieName = "ra_control_session"
	csrfCookieName    = "ra_control_csrf"
	sessionVersion    = "c3"
	csrfBytes         = 24
)

// authenticator issues the control service's own signed session. The session
// value embeds a random CSRF token and a server-side session id, so the server
// can validate the CSRF header against the authenticated session and revoke a
// session immediately rather than waiting for the cookie to expire.
type authenticator struct {
	tokenHash [sha256.Size]byte
	key       [sha256.Size]byte
	ttl       time.Duration
	secure    bool
	now       func() time.Time
	sessions  *sessionStore
}

type authPrincipal struct {
	SessionID     string
	Role          string
	Label         string
	CSRF          string
	Expires       time.Time
	CookieExpires time.Time
}

func newAuthenticator(token string, ttl time.Duration, secure bool) (*authenticator, error) {
	if len(token) < 16 {
		return nil, fmt.Errorf("control token must be at least 16 characters")
	}
	if ttl <= 0 {
		return nil, fmt.Errorf("session TTL must be positive")
	}
	a := &authenticator{
		tokenHash: sha256.Sum256([]byte(token)),
		key:       sha256.Sum256([]byte("remote-audio/control-session-key\x00" + token)),
		ttl:       ttl,
		secure:    secure,
		now:       time.Now,
	}
	store, err := newSessionStore("", func() time.Time { return a.now() })
	if err != nil {
		return nil, err
	}
	a.sessions = store
	return a, nil
}

func (a *authenticator) tokenValid(candidate string) bool {
	if candidate == "" {
		return false
	}
	sum := sha256.Sum256([]byte(candidate))
	return subtle.ConstantTimeCompare(a.tokenHash[:], sum[:]) == 1
}

// issue returns a signed primary session value, the CSRF token it contains and
// the expiry. It is kept for tests and for callers that need the default TTL.
func (a *authenticator) issue() (session, csrf string, expires time.Time, err error) {
	return a.issueSession(sessionRolePrimary, "", a.ttl)
}

func (a *authenticator) issueSession(role, label string, ttl time.Duration) (session, csrf string, expires time.Time, err error) {
	record, err := a.sessions.createSession(role, label, ttl)
	if err != nil {
		return "", "", time.Time{}, err
	}
	session, csrf, expires, err = a.cookieForRecord(record)
	if err != nil {
		_, _ = a.sessions.revoke(record.ID)
		return "", "", time.Time{}, err
	}
	return session, csrf, expires, nil
}

// cookieForRecord signs a cookie for an already-created session record. It is
// used by pairing exchange, where the session record and grant consumption are
// persisted atomically before the cookie is issued.
func (a *authenticator) cookieForRecord(record sessionRecord) (session, csrf string, expires time.Time, err error) {
	raw := make([]byte, csrfBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", "", time.Time{}, fmt.Errorf("generate session token: %w", err)
	}
	csrf = base64.RawURLEncoding.EncodeToString(raw)
	session, expires = a.cookieForRecordWithCSRF(record, csrf)
	return session, csrf, expires, nil
}

// cookieForRecordWithCSRF re-signs an existing session with a new expiry while
// preserving its per-session CSRF token. Keeping the token stable avoids a race
// where concurrent tabs/requests read the old CSRF cookie just before a renewal
// updates the shared cookie jar; stale signed cookies still cannot renew.
func (a *authenticator) cookieForRecordWithCSRF(record sessionRecord, csrf string) (session string, expires time.Time) {
	expires = record.ExpiresAt
	exp := strconv.FormatInt(expires.Unix(), 10)
	mac := a.mac(record.ID, exp, csrf)
	session = sessionVersion + "." + record.ID + "." + exp + "." + csrf + "." + base64.RawURLEncoding.EncodeToString(mac)
	return session, expires
}

// parse validates the cookie's signature and embedded expiry. It does not check
// server-side revocation; session() does that for HTTP requests.
func (a *authenticator) parse(value string) (csrf string, expires time.Time, ok bool) {
	principal, ok := a.parsePrincipal(value)
	if !ok {
		return "", time.Time{}, false
	}
	return principal.CSRF, principal.Expires, true
}

func (a *authenticator) parsePrincipal(value string) (authPrincipal, bool) {
	parts := strings.Split(value, ".")
	if len(parts) != 5 || parts[0] != sessionVersion {
		return authPrincipal{}, false
	}
	id := parts[1]
	if !validSessionID(id) {
		return authPrincipal{}, false
	}
	exp, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil || a.now().Unix() >= exp {
		return authPrincipal{}, false
	}
	csrf := parts[3]
	if len(csrf) < 16 {
		return authPrincipal{}, false
	}
	mac, err := base64.RawURLEncoding.DecodeString(parts[4])
	if err != nil {
		return authPrincipal{}, false
	}
	if !hmac.Equal(mac, a.mac(id, parts[2], csrf)) {
		return authPrincipal{}, false
	}
	return authPrincipal{
		SessionID: id,
		CSRF:      csrf,
		Expires:   time.Unix(exp, 0),
	}, true
}

// authenticate verifies the signed cookie and that its server-side session is
// still active (not expired or revoked).
func (a *authenticator) authenticate(r *http.Request) (authPrincipal, bool) {
	c, err := r.Cookie(sessionCookieName)
	if err != nil {
		return authPrincipal{}, false
	}
	principal, ok := a.parsePrincipal(c.Value)
	if !ok {
		return authPrincipal{}, false
	}
	principal.CookieExpires = principal.Expires
	record, ok := a.sessions.validate(principal.SessionID, a.now())
	if !ok {
		return authPrincipal{}, false
	}
	principal.Role = record.Role
	principal.Label = record.Label
	principal.Expires = record.ExpiresAt
	return principal, true
}

func (a *authenticator) session(r *http.Request) (csrf string, expires time.Time, ok bool) {
	principal, ok := a.authenticate(r)
	if !ok {
		return "", time.Time{}, false
	}
	return principal.CSRF, principal.Expires, true
}

func (a *authenticator) csrfMatches(sessionCSRF, header string) bool {
	if len(sessionCSRF) < 16 || len(header) != len(sessionCSRF) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(sessionCSRF), []byte(header)) == 1
}

func (a *authenticator) setCookies(w http.ResponseWriter, session, csrf string, expires time.Time) {
	maxAge := int(expires.Sub(a.now()).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    session,
		Path:     "/",
		Expires:  expires,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   a.secure,
		SameSite: http.SameSiteStrictMode,
	})
	a.setCSRFCookie(w, csrf, expires)
}

func (a *authenticator) ensureCSRFCookie(w http.ResponseWriter, r *http.Request, csrf string, expires time.Time) {
	if c, err := r.Cookie(csrfCookieName); err == nil && c.Value == csrf {
		return
	}
	a.setCSRFCookie(w, csrf, expires)
}

func (a *authenticator) setCSRFCookie(w http.ResponseWriter, csrf string, expires time.Time) {
	maxAge := int(expires.Sub(a.now()).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     csrfCookieName,
		Value:    csrf,
		Path:     "/",
		Expires:  expires,
		MaxAge:   maxAge,
		HttpOnly: false,
		Secure:   a.secure,
		SameSite: http.SameSiteStrictMode,
	})
}

func (a *authenticator) clearCookies(w http.ResponseWriter) {
	for _, name := range []string{sessionCookieName, csrfCookieName} {
		http.SetCookie(w, &http.Cookie{
			Name:     name,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			Expires:  time.Unix(1, 0),
			HttpOnly: name == sessionCookieName,
			Secure:   a.secure,
			SameSite: http.SameSiteStrictMode,
		})
	}
}

func (a *authenticator) sessionIDFromCookie(value string) string {
	principal, ok := a.parsePrincipal(value)
	if !ok {
		return ""
	}
	return principal.SessionID
}

func (a *authenticator) mac(id, exp, csrf string) []byte {
	m := hmac.New(sha256.New, a.key[:])
	m.Write([]byte(sessionVersion + "|" + id + "|" + exp + "|" + csrf))
	return m.Sum(nil)[:16]
}
