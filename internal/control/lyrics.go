package control

import (
	"context"
	"net/http"
	"time"

	"audiostream/internal/provider"
)

const (
	maxLyricsLines     = 500
	maxLyricsTextRunes = 300
	maxLyricsTimeMs    = 86_400_000
)

var lyricsReasons = map[string]bool{
	"no_lyrics":    true,
	"instrumental": true,
	"unsupported":  true,
	"unavailable":  true,
}

// lyricsLine is the normalized line returned to clients. Synced responses use
// non-decreasing startTimeMs values; unsynced lines always carry 0.
type lyricsLine struct {
	StartTimeMs int64  `json:"startTimeMs"`
	Text        string `json:"text"`
}

type lyricsPayload struct {
	URI       string       `json:"uri"`
	Available bool         `json:"available"`
	Synced    bool         `json:"synced"`
	Lines     []lyricsLine `json:"lines"`
	Reason    string       `json:"reason,omitempty"`
}

type bridgeLyrics struct {
	URI       string             `json:"uri"`
	Available *bool              `json:"available"`
	Synced    *bool              `json:"synced"`
	Lines     []bridgeLyricsLine `json:"lines"`
	Reason    string             `json:"reason"`
}

type bridgeLyricsLine struct {
	StartTimeMs *int64  `json:"startTimeMs"`
	Text        *string `json:"text"`
}

// handleLyrics returns the current track's Spotify-provided lyrics. The bridge
// only forwards normalized fields; this handler validates the response shape,
// bounds and ordering again and never logs or stores lyric text.
func (s *Server) handleLyrics(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	uri, ok := parseTrackURIQuery(w, r)
	if !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var res bridgeLyrics
	if err := s.bridge.call(ctx, "lyrics", map[string]any{"uri": uri}, &res); err != nil {
		s.log.Warn("lyrics fetch failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	payload, ok := confirmedLyrics(res, uri)
	if !ok {
		s.log.Warn("lyrics response was not valid", "uri", uri)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "lyrics response could not be confirmed"})
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func confirmedLyrics(res bridgeLyrics, uri string) (lyricsPayload, bool) {
	if res.URI != uri || res.Available == nil || res.Synced == nil {
		return lyricsPayload{}, false
	}
	if !*res.Available {
		if *res.Synced || len(res.Lines) != 0 {
			return lyricsPayload{}, false
		}
		reason := res.Reason
		if !lyricsReasons[reason] {
			reason = "unavailable"
		}
		return lyricsPayload{
			URI:       uri,
			Available: false,
			Synced:    false,
			Lines:     []lyricsLine{},
			Reason:    reason,
		}, true
	}
	if len(res.Lines) == 0 || len(res.Lines) > maxLyricsLines {
		return lyricsPayload{}, false
	}

	synced := *res.Synced
	lines := make([]lyricsLine, 0, len(res.Lines))
	hasText := false
	var last int64 = -1
	for _, raw := range res.Lines {
		if raw.StartTimeMs == nil || raw.Text == nil {
			return lyricsPayload{}, false
		}
		start := *raw.StartTimeMs
		if start < 0 || start > maxLyricsTimeMs {
			return lyricsPayload{}, false
		}
		text := provider.CleanText(*raw.Text, maxLyricsTextRunes)
		if synced {
			if start < last {
				return lyricsPayload{}, false
			}
			last = start
			if text == "" {
				continue
			}
		} else {
			// Unsynced lyrics carry no timing even if an upstream bridge did.
			start = 0
		}
		if text != "" {
			hasText = true
		}
		lines = append(lines, lyricsLine{StartTimeMs: start, Text: text})
	}
	if !hasText || len(lines) == 0 || len(lines) > maxLyricsLines {
		return lyricsPayload{}, false
	}
	return lyricsPayload{
		URI:       uri,
		Available: true,
		Synced:    synced,
		Lines:     lines,
	}, true
}
