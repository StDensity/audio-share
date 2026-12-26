package control

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	historyPageDefaultLimit = 20
	// The bridge fetches the full history then slices locally. Growing prefix
	// requests stay bounded while covering the available history, so Show more
	// can grow in 20-item steps.
	historyPageMaxLimit = 500
)

type bridgeHistory struct {
	Source  string           `json:"source"`
	Items   []discoveryTrack `json:"items"`
	Offset  int              `json:"offset"`
	Limit   int              `json:"limit"`
	Total   int              `json:"total"`
	HasMore bool             `json:"hasMore"`
}

type historyPayload struct {
	Source    string           `json:"source"`
	Available bool             `json:"available"`
	Items     []discoveryTrack `json:"items"`
	Offset    int              `json:"offset"`
	Limit     int              `json:"limit"`
	Total     int              `json:"total"`
	HasMore   bool             `json:"hasMore"`
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	offset, limit, ok := parseHistoryPage(w, r)
	if !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var res bridgeHistory
	if err := s.bridge.call(ctx, "history", map[string]any{
		"offset": offset,
		"limit":  limit,
	}, &res); err != nil {
		s.log.Warn("history failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	res.Offset = offset
	res.Limit = limit
	items := cleanTracks(res.Items, limit)
	total := res.Total
	if total < 0 {
		total = 0
	}
	// Keep paging available even when a page contains no valid tracks (for
	// example entries filtered out by normalization); the client grows its
	// prefix from offset 0 instead of advancing a drifting offset.
	hasMore := offset+limit < total
	writeJSON(w, http.StatusOK, historyPayload{
		Source:    res.Source,
		Available: true,
		Items:     items,
		Offset:    offset,
		Limit:     limit,
		Total:     total,
		HasMore:   hasMore,
	})
}

func parseHistoryPage(w http.ResponseWriter, r *http.Request) (int, int, bool) {
	query := r.URL.Query()
	offset := 0
	if raw := strings.TrimSpace(query.Get("offset")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 || value > playlistPageMaxOffset {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid offset"})
			return 0, 0, false
		}
		offset = value
	}
	limit := historyPageDefaultLimit
	if raw := strings.TrimSpace(query.Get("limit")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
			return 0, 0, false
		}
		if value > historyPageMaxLimit {
			value = historyPageMaxLimit
		}
		limit = value
	}
	return offset, limit, true
}
