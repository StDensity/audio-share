package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"time"
)

var trackURI = regexp.MustCompile(`^spotify:track:[A-Za-z0-9]+$`)

type trackLikedPayload struct {
	URI   string `json:"uri"`
	Liked bool   `json:"liked"`
}

type bridgeTrackLiked struct {
	URI   string `json:"uri"`
	Liked *bool  `json:"liked"`
}

func validTrackURI(uri string) bool {
	return len(uri) <= 180 && trackURI.MatchString(uri)
}

func (s *Server) handleTrackLiked(w http.ResponseWriter, r *http.Request) {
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
	var res bridgeTrackLiked
	if err := s.bridge.call(ctx, "trackLiked", map[string]any{"uri": uri}, &res); err != nil {
		s.log.Warn("track liked state failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	liked, ok := confirmedTrackLiked(res, uri)
	if !ok {
		s.log.Warn("track liked state was not confirmed", "uri", uri)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "liked state could not be confirmed"})
		return
	}
	writeJSON(w, http.StatusOK, trackLikedPayload{URI: uri, Liked: liked})
}

func (s *Server) handleTrackLikedSet(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	uri, liked, ok := decodeTrackLikedRequest(w, r)
	if !ok {
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var res bridgeTrackLiked
	if err := s.bridge.call(ctx, "setTrackLiked", map[string]any{"uri": uri, "liked": liked}, &res); err != nil {
		s.log.Warn("track liked update failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	confirmed, ok := confirmedTrackLiked(res, uri)
	if !ok || confirmed != liked {
		s.log.Warn("track liked update was not confirmed", "uri", uri)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "liked state could not be confirmed"})
		return
	}
	s.touchLifecycle()
	writeJSON(w, http.StatusOK, trackLikedPayload{URI: uri, Liked: confirmed})
}

func parseTrackURIQuery(w http.ResponseWriter, r *http.Request) (string, bool) {
	query := r.URL.Query()
	if len(query) != 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "uri must be a spotify:track URI"})
		return "", false
	}
	values, present := query["uri"]
	if !present || len(values) != 1 || !validTrackURI(values[0]) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "uri must be a spotify:track URI"})
		return "", false
	}
	return values[0], true
}

func decodeTrackLikedRequest(w http.ResponseWriter, r *http.Request) (string, bool, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req struct {
		URI   *string `json:"uri"`
		Liked *bool   `json:"liked"`
	}
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return "", false, false
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return "", false, false
	}
	if req.URI == nil || !validTrackURI(*req.URI) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "uri must be a spotify:track URI"})
		return "", false, false
	}
	if req.Liked == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "liked must be a boolean"})
		return "", false, false
	}
	return *req.URI, *req.Liked, true
}

func confirmedTrackLiked(res bridgeTrackLiked, uri string) (bool, bool) {
	if res.URI != uri || res.Liked == nil {
		return false, false
	}
	return *res.Liked, true
}
