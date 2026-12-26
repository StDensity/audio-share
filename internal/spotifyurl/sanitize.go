// Package spotifyurl validates the official Spotify login pairing link that the
// client encodes in its login QR. It is deliberately strict: only the
// spotify.com/pair endpoint with a pairing code is accepted.
package spotifyurl

import (
	"net/url"
	"strings"
)

// SanitizeLogin returns the normalized official pairing URL, or "" when raw is
// not an https spotify.com/pair link with a non-empty code query.
func SanitizeLogin(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Host == "" {
		return ""
	}
	if u.Port() != "" && u.Port() != "443" {
		return ""
	}
	switch strings.ToLower(u.Host) {
	case "spotify.com", "www.spotify.com":
	default:
		return ""
	}
	if strings.TrimSuffix(u.Path, "/") != "/pair" {
		return ""
	}
	if strings.TrimSpace(u.Query().Get("code")) == "" {
		return ""
	}
	return u.String()
}
