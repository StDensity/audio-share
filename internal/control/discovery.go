package control

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"audiostream/internal/provider"
)

const (
	playlistPageDefaultLimit = 50
	playlistPageMaxLimit     = 100
	playlistPageMaxOffset    = 1000000
)

var (
	contextURI   = regexp.MustCompile(`^spotify:(track|episode|album|playlist|artist):[A-Za-z0-9]+$`)
	queueURI     = regexp.MustCompile(`^spotify:(track|episode):[A-Za-z0-9]+$`)
	discoveryURI = regexp.MustCompile(`^spotify:(track|episode|album|playlist|artist|show):[A-Za-z0-9]+$`)
	playlistURI  = regexp.MustCompile(`^spotify:playlist:[A-Za-z0-9]+$`)
)

func (s *Server) handleBridgeStatus(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusOK, map[string]any{"available": false})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	st, err := s.bridge.status(ctx)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"available": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"available":          true,
		"extensionConnected": st.ExtensionConnected,
	})
}

func (s *Server) handleHome(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusOK, homePayload{Available: false, Error: "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	payload := s.fetchHome(ctx)
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) logBridgeFailure(event string, err error) {
	s.log.Warn(event, "category", safeBridgeErrorCategory(err), "status", safeBridgeErrorStatus(err))
}

func safeBridgeStatus(status int) int {
	if status < 100 || status > 599 {
		return 0
	}
	return status
}

func safeBridgeErrorStatus(err error) int {
	var httpErr *bridgeHTTPError
	if errors.As(err, &httpErr) {
		return safeBridgeStatus(httpErr.Status)
	}
	return 0
}

func safeBridgeErrorCategory(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, errBridgeUnavailable):
		return "bridge_unavailable"
	}
	var httpErr *bridgeHTTPError
	if errors.As(err, &httpErr) {
		switch {
		case httpErr.Status == http.StatusUnauthorized || httpErr.Status == http.StatusForbidden:
			return "auth_failed"
		case httpErr.Status == http.StatusTooManyRequests:
			return "rate_limited"
		case httpErr.Status >= 500 && httpErr.Status <= 599:
			return "server_error"
		case httpErr.Status >= 400 && httpErr.Status <= 499:
			return "client_error"
		}
	}
	return "request_failed"
}

func safeHomeUnavailable(res bridgeHome) (string, int) {
	status := safeBridgeStatus(res.Status)
	if res.Unsupported {
		return "unsupported", status
	}
	switch strings.TrimSpace(res.Error) {
	case "graphql_error", "timeout", "auth_failed", "rate_limited", "client_error", "server_error", "request_failed":
		return strings.TrimSpace(res.Error), status
	}
	if strings.TrimSpace(res.Error) != "" || strings.TrimSpace(res.Message) != "" {
		return "failed", status
	}
	return "unavailable", status
}

func (s *Server) logHomeUnavailable(res bridgeHome) {
	category, status := safeHomeUnavailable(res)
	s.log.Warn("home recommendations unavailable", "category", category, "status", status)
}

func (s *Server) fetchHome(ctx context.Context) homePayload {
	var (
		recent    bridgeLibrary
		liked     bridgeLibrary
		playlists bridgePlaylists
	)
	errs := make(chan error, 3)
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		errs <- s.bridge.call(ctx, "recent", map[string]any{"limit": 10}, &recent)
	}()
	go func() {
		defer wg.Done()
		errs <- s.bridge.call(ctx, "liked", map[string]any{"limit": 10}, &liked)
	}()
	go func() {
		defer wg.Done()
		errs <- s.bridge.call(ctx, "playlists", map[string]any{"limit": 6}, &playlists)
	}()
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			s.logBridgeFailure("home discovery failed", err)
			return homePayload{Available: false, Error: "discovery is unavailable"}
		}
	}
	return homePayload{
		Available: true,
		Recent:    cleanTracks(recent.Items, 10),
		Liked:     cleanTracks(liked.Items, 10),
		Playlists: cleanPlaylists(playlists.Items, 6),
	}
}

func (s *Server) handleRecommendations(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusOK, recommendationsPayload{Available: false, Error: "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var res bridgeHome
	if err := s.bridge.call(ctx, "home", map[string]any{"limit": 10}, &res); err != nil {
		s.logBridgeFailure("home recommendations failed", err)
		writeJSON(w, http.StatusOK, recommendationsPayload{Available: false, Error: "recommendations are unavailable"})
		return
	}
	if res.Unsupported || strings.TrimSpace(res.Error) != "" || strings.TrimSpace(res.Message) != "" {
		s.logHomeUnavailable(res)
		writeJSON(w, http.StatusOK, recommendationsPayload{Available: false, Error: "recommendations are unavailable"})
		return
	}
	writeJSON(w, http.StatusOK, recommendationsPayload{
		Available: true,
		Sections:  cleanRecommendationSections(res.Sections),
	})
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "query is required"})
		return
	}
	if len([]rune(q)) > 128 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "query is too long"})
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var res bridgeSearch
	if err := s.bridge.call(ctx, "search", map[string]any{"query": q}, &res); err != nil {
		s.log.Warn("search failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	res.Query = q
	cleanSearch(&res)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLibrary(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusOK, libraryPayload{Available: false, Error: "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var (
		liked     bridgeLibrary
		playlists bridgePlaylists
	)
	errs := make(chan error, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		errs <- s.bridge.call(ctx, "liked", map[string]any{"limit": 50}, &liked)
	}()
	go func() {
		defer wg.Done()
		errs <- s.bridge.call(ctx, "playlists", map[string]any{"limit": 50}, &playlists)
	}()
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			s.log.Warn("library discovery failed", "error", err)
			writeJSON(w, http.StatusOK, libraryPayload{Available: false, Error: "discovery is unavailable"})
			return
		}
	}
	writeJSON(w, http.StatusOK, libraryPayload{
		Available: true,
		Liked:     cleanTracks(liked.Items, 50),
		Playlists: cleanPlaylists(playlists.Items, 50),
	})
}

func (s *Server) handlePlaylist(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	uri := strings.TrimSpace(r.URL.Query().Get("uri"))
	if uri == "" || len(uri) > 180 || !playlistURI.MatchString(uri) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported Spotify URI"})
		return
	}
	offset, limit, ok := parsePlaylistPage(w, r)
	if !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var res bridgePlaylistTracks
	if err := s.bridge.call(ctx, "playlistTracks", map[string]any{
		"uri":    uri,
		"offset": offset,
		"limit":  limit,
	}, &res); err != nil {
		s.log.Warn("playlist tracks failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	res.URI = uri
	res.Offset = offset
	res.Limit = limit
	res.Items = cleanTracks(res.Items, limit)
	if res.Total < 0 {
		res.Total = 0
	}
	res.HasMore = len(res.Items) > 0 && offset+limit < res.Total
	writeJSON(w, http.StatusOK, res)
}

func parsePlaylistPage(w http.ResponseWriter, r *http.Request) (int, int, bool) {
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
	limit := playlistPageDefaultLimit
	if raw := strings.TrimSpace(query.Get("limit")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
			return 0, 0, false
		}
		if value > playlistPageMaxLimit {
			value = playlistPageMaxLimit
		}
		limit = value
	}
	return offset, limit, true
}

func (s *Server) handleQueueList(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var res bridgeQueue
	if err := s.bridge.call(ctx, "queueList", nil, &res); err != nil {
		s.log.Warn("queue list failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	if res.Current != nil {
		*res.Current = cleanTrack(*res.Current)
	}
	res.Queue = cleanTracks(res.Queue, 100)
	res.NextUp = cleanTracks(res.NextUp, 100)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleQueueAdd(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	uri, ok := decodeSpotifyURI(w, r, queueURI)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := s.bridge.call(ctx, "queueAdd", map[string]any{"uri": uri}, nil); err != nil {
		s.log.Warn("queue add failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	s.touchLifecycle()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uri": uri})
}

func (s *Server) handleQueueRemove(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	uri, queueUID, ok := decodeQueueRemoveRequest(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	params := map[string]any{"uri": uri}
	if queueUID != "" {
		params["uid"] = queueUID
	}
	if err := s.bridge.call(ctx, "queueRemove", params, nil); err != nil {
		s.log.Warn("queue remove failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	s.touchLifecycle()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uri": uri})
}

func decodeQueueRemoveRequest(w http.ResponseWriter, r *http.Request) (uri string, queueUID string, ok bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var body struct {
		URI      string `json:"uri"`
		QueueUID string `json:"queueUid"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return "", "", false
	}
	uri = strings.TrimSpace(body.URI)
	if !queueURI.MatchString(uri) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported Spotify URI"})
		return "", "", false
	}
	queueUID = body.QueueUID
	if queueUID != "" && !validQueueUID(queueUID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid queue item id"})
		return "", "", false
	}
	return uri, queueUID, true
}

func validQueueUID(queueUID string) bool {
	return len(queueUID) <= 256 &&
		strings.TrimSpace(queueUID) == queueUID &&
		strings.IndexFunc(queueUID, unicode.IsControl) < 0
}

func (s *Server) handlePlayURI(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	uri, ok := decodeSpotifyURI(w, r, contextURI)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	if err := s.bridge.call(ctx, "play", map[string]any{"uri": uri}, nil); err != nil {
		s.log.Warn("play uri failed", "error", err)
		s.writeBridgeError(w, err)
		return
	}
	if s.mockPlay != nil {
		if mb, ok := s.bridge.(*mockBridge); ok {
			s.mockPlay(mb.nowPlaying())
		}
	}
	// Playing a discovery item is an explicit play intent: clear a prior manual
	// pause so a later disconnect can pause/resume consistently. This also lets
	// a control-only device resume the listener's intent.
	if _, err := s.listeners.SetExternalIntent("play"); err != nil {
		s.log.Warn("play uri intent failed", "error", err)
	}
	s.touchLifecycle()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uri": uri})
}

func decodeSpotifyURI(w http.ResponseWriter, r *http.Request, pattern *regexp.Regexp) (string, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var body struct {
		URI string `json:"uri"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return "", false
	}
	uri := strings.TrimSpace(body.URI)
	if !pattern.MatchString(uri) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported Spotify URI"})
		return "", false
	}
	return uri, true
}

func (s *Server) touchLifecycle() {
	if s.lifecycle == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, _ = s.lifecycle.Touch(ctx)
}

func (s *Server) allowDiscovery(w http.ResponseWriter, r *http.Request) bool {
	if s.discoveryLimit == nil || s.discoveryLimit.allow(clientIP(r)) {
		return true
	}
	w.Header().Set("Retry-After", "2")
	writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too many discovery requests"})
	return false
}

func (s *Server) writeBridgeError(w http.ResponseWriter, err error) {
	if errors.Is(err, context.Canceled) {
		// The browser navigated away or aborted the request; there is no client
		// left to write to and this is not a server failure.
		return
	}
	if errors.Is(err, context.DeadlineExceeded) {
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "discovery timed out"})
		return
	}
	if errors.Is(err, errBridgeUnavailable) {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery is unavailable"})
		return
	}
	var httpErr *bridgeHTTPError
	if errors.As(err, &httpErr) {
		switch httpErr.Status {
		case http.StatusTooManyRequests:
			retry := strings.TrimSpace(httpErr.RetryAfter)
			if retry == "" {
				retry = "1"
			}
			w.Header().Set("Retry-After", retry)
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "discovery is rate limited"})
			return
		case http.StatusConflict:
			writeJSON(w, http.StatusConflict, map[string]string{"error": "the player rejected the request"})
			return
		case http.StatusGatewayTimeout:
			writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "discovery timed out"})
			return
		case http.StatusServiceUnavailable:
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery is unavailable"})
			return
		case http.StatusUnauthorized, http.StatusForbidden:
			// A stale per-run token is indistinguishable from an absent bridge
			// for the client; degrade instead of asserting the player failed.
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery is unavailable"})
			return
		}
	}
	s.log.Warn("discovery operation failed", "error", err)
	writeJSON(w, http.StatusBadGateway, map[string]string{"error": "discovery operation failed"})
}

func cleanSearch(res *bridgeSearch) {
	res.Query = provider.CleanText(res.Query, 128)
	res.Tracks = cleanTracks(res.Tracks, 50)
	res.Artists = cleanArtists(res.Artists, 20)
	res.Albums = cleanAlbums(res.Albums, 20)
	res.Playlists = cleanPlaylists(res.Playlists, 50)
}

func cleanTrack(t discoveryTrack) discoveryTrack {
	t.URI = strings.TrimSpace(t.URI)
	if t.QueueUID != "" && !validQueueUID(t.QueueUID) {
		t.QueueUID = ""
	}
	t.Name = provider.CleanText(t.Name, 512)
	t.Album = provider.CleanText(t.Album, 512)
	for i := range t.Artists {
		t.Artists[i] = provider.CleanText(t.Artists[i], 256)
	}
	t.Image = provider.CleanArtworkURL(t.Image)
	if t.Playable != nil && *t.Playable {
		t.Playable = nil
	}
	return t
}

func cleanTracks(in []discoveryTrack, max int) []discoveryTrack {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryTrack, 0, len(in))
	for _, t := range in {
		if !discoveryURI.MatchString(strings.TrimSpace(t.URI)) {
			continue
		}
		out = append(out, cleanTrack(t))
	}
	return out
}

func cleanArtists(in []discoveryArtist, max int) []discoveryArtist {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryArtist, 0, len(in))
	for _, a := range in {
		a.URI = strings.TrimSpace(a.URI)
		if !discoveryURI.MatchString(a.URI) {
			continue
		}
		a.Name = provider.CleanText(a.Name, 256)
		a.Image = provider.CleanArtworkURL(a.Image)
		out = append(out, a)
	}
	return out
}

func cleanAlbums(in []discoveryAlbum, max int) []discoveryAlbum {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryAlbum, 0, len(in))
	for _, a := range in {
		if !discoveryURI.MatchString(strings.TrimSpace(a.URI)) {
			continue
		}
		a.URI = strings.TrimSpace(a.URI)
		a = cleanAlbumCard(a)
		out = append(out, a)
	}
	return out
}

const (
	recommendationMaxSections = 12
	recommendationMaxItems    = 12
)

func validRecommendationKind(kind string) bool {
	switch kind {
	case "track", "episode", "album", "playlist", "artist":
		return true
	default:
		return false
	}
}

func cleanRecommendationSections(in []recommendationSection) []recommendationSection {
	out := make([]recommendationSection, 0, len(in))
	for _, section := range in {
		if len(out) >= recommendationMaxSections {
			break
		}
		title := provider.CleanText(section.Title, 160)
		if title == "" {
			continue
		}
		items := make([]recommendationItem, 0, len(section.Items))
		seen := make(map[string]bool, len(section.Items))
		for _, raw := range section.Items {
			if len(items) >= recommendationMaxItems {
				break
			}
			kind := strings.ToLower(strings.TrimSpace(raw.Kind))
			if !validRecommendationKind(kind) {
				continue
			}
			uri := strings.TrimSpace(raw.URI)
			if len(uri) > 180 || !strings.HasPrefix(uri, "spotify:"+kind+":") || !discoveryURI.MatchString(uri) {
				continue
			}
			name := provider.CleanText(raw.Name, 512)
			if name == "" {
				continue
			}
			key := kind + ":" + uri
			if seen[key] {
				continue
			}
			seen[key] = true
			item := recommendationItem{
				Kind:  kind,
				URI:   uri,
				Name:  name,
				Album: provider.CleanText(raw.Album, 512),
				Owner: provider.CleanText(raw.Owner, 256),
				Image: provider.CleanArtworkURL(raw.Image),
			}
			for _, artist := range raw.Artists {
				if len(item.Artists) >= 8 {
					break
				}
				if cleaned := provider.CleanText(artist, 256); cleaned != "" {
					item.Artists = append(item.Artists, cleaned)
				}
			}
			if raw.Tracks > 0 && raw.Tracks <= 100000 {
				item.Tracks = raw.Tracks
			}
			if raw.DurationMs > 0 && raw.DurationMs <= 86_400_000 {
				item.DurationMs = raw.DurationMs
			}
			items = append(items, item)
		}
		if len(items) == 0 {
			continue
		}
		out = append(out, recommendationSection{Title: title, Items: items})
	}
	return out
}

func cleanPlaylists(in []discoveryPlaylist, max int) []discoveryPlaylist {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryPlaylist, 0, len(in))
	for _, p := range in {
		p.URI = strings.TrimSpace(p.URI)
		if !discoveryURI.MatchString(p.URI) {
			continue
		}
		p.Name = provider.CleanText(p.Name, 512)
		p.Owner = provider.CleanText(p.Owner, 256)
		p.Image = provider.CleanArtworkURL(p.Image)
		out = append(out, p)
	}
	return out
}
