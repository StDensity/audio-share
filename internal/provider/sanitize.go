package provider

import (
	"math"
	"net"
	"net/url"
	"strings"
	"unicode"
)

const (
	maxTitleRunes  = 512
	maxArtistRunes = 512
	maxAlbumRunes  = 512
	maxTrackIDLen  = 256
	maxURLBytes    = 2048
)

// ArtworkCSPHosts is the exact list used by the control service CSP and by
// CleanArtworkURL. Keep them in sync.
var ArtworkCSPHosts = []string{
	"https://i.scdn.co",
	"https://*.scdn.co",
	"https://*.spotifycdn.com",
}

var artworkExactHosts = map[string]bool{
	"i.scdn.co":      true,
	"mosaic.scdn.co": true,
}

// CleanText makes untrusted metadata safe to render: valid UTF-8, no control
// characters, bounded rune count. Newlines and tabs become spaces rather than
// disappearing so words do not get glued together.
func CleanText(s string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 512
	}
	s = strings.ToValidUTF8(s, "\uFFFD")
	s = strings.TrimSpace(s)
	var b strings.Builder
	b.Grow(min(len(s), maxRunes*4))
	written := 0
	for _, r := range s {
		if written >= maxRunes {
			break
		}
		if unicode.IsControl(r) || isUnsafeFormat(r) {
			if r == '\n' || r == '\r' || r == '\t' {
				b.WriteByte(' ')
				written++
			}
			continue
		}
		b.WriteRune(r)
		written++
	}
	return strings.TrimSpace(b.String())
}

// isUnsafeFormat strips zero-width and bidirectional control characters that
// could visually reorder or hide metadata in the UI. Normal formatting runes
// (for example ordinary emoji joiners are uncommon in Spotify metadata) are
// intentionally not preserved here.
func isUnsafeFormat(r rune) bool {
	switch r {
	case '\u200B', '\u200C', '\u200D', '\u200E', '\u200F',
		'\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
		'\u2060', '\u2066', '\u2067', '\u2068', '\u2069',
		'\uFEFF':
		return true
	default:
		return false
	}
}

// CleanArtworkURL returns raw only when it is a plain HTTPS URL on a Spotify
// image host. file:, data:, credentials, private IPs, unusual ports and
// oversized URLs are rejected. An empty result means the UI shows its artwork
// fallback.
func CleanArtworkURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > maxURLBytes {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || u.User != nil {
		return ""
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || net.ParseIP(host) != nil {
		return ""
	}
	if port := u.Port(); port != "" && port != "443" {
		return ""
	}
	if !artworkHostAllowed(host) {
		return ""
	}
	if len(u.RawQuery) > 1024 {
		return ""
	}
	return u.String()
}

func artworkHostAllowed(host string) bool {
	if allowed, ok := artworkExactHosts[host]; ok {
		return allowed
	}
	for _, suffix := range []string{".scdn.co", ".spotifycdn.com"} {
		if strings.HasSuffix(host, suffix) && host != suffix[1:] {
			return true
		}
	}
	return false
}

// SanitizeSnapshot applies the trust boundary to everything a provider returns.
// Providers should call it before returning, and the control service calls it
// again as defence in depth.
func SanitizeSnapshot(s Snapshot) Snapshot {
	s.Track.Title = CleanText(s.Track.Title, maxTitleRunes)
	s.Track.Artist = CleanText(s.Track.Artist, maxArtistRunes)
	s.Track.Album = CleanText(s.Track.Album, maxAlbumRunes)
	s.Track.TrackID = CleanText(s.Track.TrackID, maxTrackIDLen)
	s.Track.ArtworkURL = CleanArtworkURL(s.Track.ArtworkURL)

	if s.Track.DurationMs < 0 {
		s.Track.DurationMs = 0
	}
	if s.PositionMs < 0 {
		s.PositionMs = 0
	}
	if s.Track.DurationMs > 0 && s.PositionMs > s.Track.DurationMs {
		s.PositionMs = s.Track.DurationMs
	}

	if math.IsNaN(s.Volume) || math.IsInf(s.Volume, 0) {
		s.Volume = 0
	}
	if s.Volume < 0 {
		s.Volume = 0
	}
	if s.Volume > 1 {
		s.Volume = 1
	}

	if !ValidRepeat(s.Repeat) {
		s.Repeat = RepeatNone
	}
	if !s.Available {
		s.Playing = false
		s.Track = Track{}
		s.PositionMs = 0
		s.Volume = 0
		s.Repeat = RepeatNone
		s.Capabilities = Capabilities{}
	}
	return s
}
