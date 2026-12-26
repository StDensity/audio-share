package control

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAuthenticatorToken(t *testing.T) {
	a, err := newAuthenticator("0123456789abcdef", time.Hour, false)
	if err != nil {
		t.Fatal(err)
	}
	if !a.tokenValid("0123456789abcdef") {
		t.Fatal("valid token rejected")
	}
	if a.tokenValid("0123456789abcdeF") {
		t.Fatal("wrong token accepted")
	}
	if a.tokenValid("") {
		t.Fatal("empty token accepted")
	}
}

func TestAuthenticatorSessionRoundTrip(t *testing.T) {
	a, err := newAuthenticator("0123456789abcdef", time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	session, csrf, expires, err := a.issue()
	if err != nil {
		t.Fatal(err)
	}
	if len(csrf) < 16 {
		t.Fatalf("csrf too short: %q", csrf)
	}
	gotCSRF, gotExpires, ok := a.parse(session)
	if !ok {
		t.Fatal("issued session did not parse")
	}
	if gotCSRF != csrf {
		t.Fatal("csrf mismatch")
	}
	if !gotExpires.Equal(expires.Truncate(time.Second)) {
		t.Fatalf("expiry = %v, want %v", gotExpires, expires.Truncate(time.Second))
	}
}

func TestAuthenticatorRejectsTampering(t *testing.T) {
	a, _ := newAuthenticator("0123456789abcdef", time.Hour, false)
	session, csrf, _, _ := a.issue()

	if _, _, ok := a.parse(session + "x"); ok {
		t.Fatal("accepted trailing garbage")
	}
	// Change the embedded CSRF component. Flipping the final base64 character
	// of the MAC can be a no-op because of unused padding bits.
	parts := strings.Split(session, ".")
	if len(parts) != 5 {
		t.Fatalf("session parts = %d", len(parts))
	}
	parts[3] = strings.Repeat("a", len(parts[3]))
	if _, _, ok := a.parse(strings.Join(parts, ".")); ok {
		t.Fatal("accepted tampered session")
	}
	// Tampering with the session id must also invalidate the signature.
	parts = strings.Split(session, ".")
	parts[1] = strings.Repeat("a", len(parts[1]))
	if _, _, ok := a.parse(strings.Join(parts, ".")); ok {
		t.Fatal("accepted tampered session id")
	}
	if !a.csrfMatches(csrf, csrf) {
		t.Fatal("matching csrf rejected")
	}
	if a.csrfMatches(csrf, "") || a.csrfMatches(csrf, csrf+"x") {
		t.Fatal("non-matching csrf accepted")
	}
}

func TestAuthenticatorExpiry(t *testing.T) {
	a, _ := newAuthenticator("0123456789abcdef", time.Second, false)
	a.now = func() time.Time { return time.Unix(1000, 0) }
	session, _, _, _ := a.issue()
	if _, _, ok := a.parse(session); !ok {
		t.Fatal("unexpired session rejected")
	}
	a.now = func() time.Time { return time.Unix(1001, 0) }
	if _, _, ok := a.parse(session); ok {
		t.Fatal("expired session accepted")
	}
}

func TestAuthenticatorCookies(t *testing.T) {
	a, _ := newAuthenticator("0123456789abcdef", time.Hour, true)
	session, csrf, expires, _ := a.issue()
	rec := httptest.NewRecorder()
	a.setCookies(rec, session, csrf, expires)
	resp := rec.Result()
	if len(resp.Cookies()) != 2 {
		t.Fatalf("cookies = %d", len(resp.Cookies()))
	}
	for _, c := range resp.Cookies() {
		if !c.Secure {
			t.Errorf("cookie %s is not Secure", c.Name)
		}
		if c.SameSite != http.SameSiteStrictMode {
			t.Errorf("cookie %s is not SameSite=Strict", c.Name)
		}
		if c.Name == sessionCookieName && !c.HttpOnly {
			t.Error("session cookie is not HttpOnly")
		}
		if c.Name == csrfCookieName && c.HttpOnly {
			t.Error("csrf cookie is HttpOnly")
		}
	}
}

func TestAuthenticatorShortToken(t *testing.T) {
	if _, err := newAuthenticator("short", time.Hour, false); err == nil {
		t.Fatal("short token accepted")
	}
}
