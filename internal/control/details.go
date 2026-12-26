package control

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"audiostream/internal/provider"
)

const (
	albumPageDefaultLimit = 50
	albumPageMaxLimit     = 50
	albumPageMaxOffset    = 1000000
	artistTopTrackMax     = 10
	artistAlbumMax        = 16
	artistRelatedMax      = 12
	artistSectionMax      = 4
	artistSectionItemMax  = 12
	artistSectionTitleMax = 160
	albumArtistMax        = 8
	albumCopyrightMax     = 4
)

var (
	artistDetailURI = regexp.MustCompile(`^spotify:artist:[A-Za-z0-9]+$`)
	albumDetailURI  = regexp.MustCompile(`^spotify:album:[A-Za-z0-9]+$`)
	releaseDateRE   = regexp.MustCompile(`^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$`)
)

type bridgeArtistSection struct {
	Title     string              `json:"title"`
	Tracks    []discoveryTrack    `json:"tracks,omitempty"`
	Albums    []discoveryAlbum    `json:"albums,omitempty"`
	Artists   []discoveryArtist   `json:"artists,omitempty"`
	Playlists []discoveryPlaylist `json:"playlists,omitempty"`
}

type artistSection struct {
	Title     string              `json:"title"`
	Tracks    []discoveryTrack    `json:"tracks,omitempty"`
	Albums    []discoveryAlbum    `json:"albums,omitempty"`
	Artists   []discoveryArtist   `json:"artists,omitempty"`
	Playlists []discoveryPlaylist `json:"playlists,omitempty"`
}

type bridgeArtist struct {
	Source            string                `json:"source"`
	URI               string                `json:"uri"`
	Available         bool                  `json:"available"`
	Reason            string                `json:"reason,omitempty"`
	Name              string                `json:"name"`
	Image             string                `json:"image"`
	MonthlyListeners  int64                 `json:"monthlyListeners,omitempty"`
	TopTracks         []discoveryTrack      `json:"topTracks"`
	TopTracksDegraded bool                  `json:"topTracksDegraded,omitempty"`
	Albums            []discoveryAlbum      `json:"albums"`
	RelatedArtists    []discoveryArtist     `json:"relatedArtists"`
	Sections          []bridgeArtistSection `json:"sections,omitempty"`
}

type artistPayload struct {
	Source            string            `json:"source,omitempty"`
	Available         bool              `json:"available"`
	Error             string            `json:"error,omitempty"`
	Reason            string            `json:"reason,omitempty"`
	URI               string            `json:"uri"`
	Name              string            `json:"name,omitempty"`
	Image             string            `json:"image,omitempty"`
	MonthlyListeners  int64             `json:"monthlyListeners,omitempty"`
	TopTracks         []discoveryTrack  `json:"topTracks"`
	TopTracksDegraded bool              `json:"topTracksDegraded,omitempty"`
	Albums            []discoveryAlbum  `json:"albums"`
	RelatedArtists    []discoveryArtist `json:"relatedArtists"`
	Sections          []artistSection   `json:"sections,omitempty"`
}

type albumArtist struct {
	URI   string `json:"uri,omitempty"`
	Name  string `json:"name"`
	Image string `json:"image,omitempty"`
}

type bridgeAlbum struct {
	Source      string              `json:"source"`
	URI         string              `json:"uri"`
	Available   bool                `json:"available"`
	Reason      string              `json:"reason,omitempty"`
	Name        string              `json:"name"`
	Image       string              `json:"image"`
	Artists     []bridgeAlbumArtist `json:"artists"`
	ReleaseDate string              `json:"releaseDate,omitempty"`
	Year        int                 `json:"year,omitempty"`
	AlbumType   string              `json:"albumType,omitempty"`
	Copyrights  []string            `json:"copyrights"`
	Tracks      []discoveryTrack    `json:"tracks"`
	Offset      int                 `json:"offset"`
	Limit       int                 `json:"limit"`
	Total       int                 `json:"total"`
	HasMore     bool                `json:"hasMore"`
}

type bridgeAlbumArtist struct {
	URI   string `json:"uri"`
	Name  string `json:"name"`
	Image string `json:"image"`
}

type albumPayload struct {
	Source      string           `json:"source,omitempty"`
	Available   bool             `json:"available"`
	Error       string           `json:"error,omitempty"`
	Reason      string           `json:"reason,omitempty"`
	URI         string           `json:"uri"`
	Name        string           `json:"name,omitempty"`
	Image       string           `json:"image,omitempty"`
	Artists     []albumArtist    `json:"artists"`
	ReleaseDate string           `json:"releaseDate,omitempty"`
	Year        int              `json:"year,omitempty"`
	AlbumType   string           `json:"albumType,omitempty"`
	Copyrights  []string         `json:"copyrights"`
	Tracks      []discoveryTrack `json:"tracks"`
	Offset      int              `json:"offset"`
	Limit       int              `json:"limit"`
	Total       int              `json:"total"`
	HasMore     bool             `json:"hasMore"`
}

func (s *Server) handleArtist(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	uri := strings.TrimSpace(r.URL.Query().Get("uri"))
	if uri == "" || len(uri) > 180 || !artistDetailURI.MatchString(uri) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported Spotify URI"})
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var res bridgeArtist
	if err := s.bridge.call(ctx, "artist", map[string]any{"uri": uri}, &res); err != nil {
		s.logBridgeFailure("artist details failed", err)
		s.writeBridgeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cleanArtist(res, uri))
}

func (s *Server) handleAlbum(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.allowDiscovery(w, r) {
		return
	}
	uri := strings.TrimSpace(r.URL.Query().Get("uri"))
	if uri == "" || len(uri) > 180 || !albumDetailURI.MatchString(uri) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported Spotify URI"})
		return
	}
	offset, limit, ok := parseAlbumPage(w, r)
	if !ok {
		return
	}
	if s.bridge == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "discovery bridge is not configured"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var res bridgeAlbum
	if err := s.bridge.call(ctx, "album", map[string]any{
		"uri":    uri,
		"offset": offset,
		"limit":  limit,
	}, &res); err != nil {
		s.logBridgeFailure("album details failed", err)
		s.writeBridgeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cleanAlbum(res, uri, offset, limit))
}

func parseAlbumPage(w http.ResponseWriter, r *http.Request) (int, int, bool) {
	query := r.URL.Query()
	offset := 0
	if raw := strings.TrimSpace(query.Get("offset")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 || value > albumPageMaxOffset {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid offset"})
			return 0, 0, false
		}
		offset = value
	}
	limit := albumPageDefaultLimit
	if raw := strings.TrimSpace(query.Get("limit")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
			return 0, 0, false
		}
		if value > albumPageMaxLimit {
			value = albumPageMaxLimit
		}
		limit = value
	}
	return offset, limit, true
}

func cleanDetailReason(reason string) string {
	switch strings.TrimSpace(reason) {
	case "unsupported", "not_found", "unavailable":
		return strings.TrimSpace(reason)
	default:
		return "unavailable"
	}
}

func detailUnavailableMessage(kind, reason string) string {
	label := "Artist"
	if kind == "album" {
		label = "Album"
	}
	switch cleanDetailReason(reason) {
	case "not_found":
		return "This " + strings.ToLower(label) + " is not available on Spotify."
	case "unsupported":
		return label + " details are unavailable on this Spotify client."
	default:
		return label + " details are unavailable."
	}
}

func detailSource(value string) string {
	switch strings.TrimSpace(value) {
	case "client", "mock":
		return strings.TrimSpace(value)
	default:
		return ""
	}
}

func cleanArtist(res bridgeArtist, uri string) artistPayload {
	payload := artistPayload{
		Source:         detailSource(res.Source),
		URI:            uri,
		TopTracks:      []discoveryTrack{},
		Albums:         []discoveryAlbum{},
		RelatedArtists: []discoveryArtist{},
	}
	if !res.Available {
		payload.Reason = cleanDetailReason(res.Reason)
		payload.Error = detailUnavailableMessage("artist", payload.Reason)
		return payload
	}
	name := provider.CleanText(res.Name, 256)
	if name == "" {
		payload.Reason = "unavailable"
		payload.Error = detailUnavailableMessage("artist", payload.Reason)
		return payload
	}
	payload.Available = true
	payload.Name = name
	payload.Image = provider.CleanArtworkURL(res.Image)
	if res.MonthlyListeners > 0 && res.MonthlyListeners <= 1_000_000_000 {
		payload.MonthlyListeners = res.MonthlyListeners
	}
	payload.TopTracks = cleanDetailTracks(res.TopTracks, artistTopTrackMax)
	payload.TopTracksDegraded = res.TopTracksDegraded
	payload.Albums = cleanDetailAlbums(res.Albums, artistAlbumMax)
	payload.RelatedArtists = cleanDetailRelatedArtists(res.RelatedArtists, artistRelatedMax)
	payload.Sections = cleanArtistSections(res.Sections, artistSectionMax, artistSectionItemMax)
	return payload
}

func cleanArtistSections(in []bridgeArtistSection, maxSections, maxItems int) []artistSection {
	if maxSections < 0 || maxItems < 0 {
		return nil
	}
	out := make([]artistSection, 0, len(in))
	for _, raw := range in {
		if len(out) >= maxSections {
			break
		}
		title := provider.CleanText(raw.Title, artistSectionTitleMax)
		if title == "" {
			continue
		}
		section := artistSection{
			Title:     title,
			Tracks:    cleanDetailTracks(raw.Tracks, maxItems),
			Albums:    cleanDetailAlbums(raw.Albums, maxItems),
			Artists:   cleanDetailRelatedArtists(raw.Artists, maxItems),
			Playlists: cleanArtistPlaylists(raw.Playlists, maxItems),
		}
		if len(section.Tracks) == 0 && len(section.Albums) == 0 &&
			len(section.Artists) == 0 && len(section.Playlists) == 0 {
			continue
		}
		out = append(out, section)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func cleanArtistPlaylists(in []discoveryPlaylist, max int) []discoveryPlaylist {
	if max < 0 {
		max = 0
	}
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryPlaylist, 0, len(in))
	for _, playlist := range in {
		playlist.URI = strings.TrimSpace(playlist.URI)
		if !discoveryURI.MatchString(playlist.URI) {
			continue
		}
		playlist.Name = provider.CleanText(playlist.Name, 512)
		if playlist.Name == "" {
			continue
		}
		playlist.Owner = provider.CleanText(playlist.Owner, 256)
		playlist.Image = provider.CleanArtworkURL(playlist.Image)
		if playlist.Tracks < 0 || playlist.Tracks > 100000 {
			playlist.Tracks = 0
		}
		out = append(out, playlist)
	}
	return out
}

func cleanAlbum(res bridgeAlbum, uri string, offset, limit int) albumPayload {
	payload := albumPayload{
		Source:     detailSource(res.Source),
		URI:        uri,
		Artists:    []albumArtist{},
		Copyrights: []string{},
		Tracks:     []discoveryTrack{},
		Offset:     offset,
		Limit:      limit,
	}
	if !res.Available {
		payload.Reason = cleanDetailReason(res.Reason)
		payload.Error = detailUnavailableMessage("album", payload.Reason)
		return payload
	}
	name := provider.CleanText(res.Name, 512)
	if name == "" {
		payload.Reason = "unavailable"
		payload.Error = detailUnavailableMessage("album", payload.Reason)
		return payload
	}
	payload.Available = true
	payload.Name = name
	payload.Image = provider.CleanArtworkURL(res.Image)
	payload.Artists = cleanAlbumArtists(res.Artists, albumArtistMax)
	payload.ReleaseDate = cleanReleaseDate(res.ReleaseDate)
	payload.Year = cleanReleaseYear(res.Year, payload.ReleaseDate)
	payload.AlbumType = cleanAlbumType(res.AlbumType)
	payload.Copyrights = cleanCopyrights(res.Copyrights, albumCopyrightMax)
	payload.Tracks = cleanDetailTracks(res.Tracks, limit)
	total := res.Total
	if total < 0 || total > 100000 {
		total = 0
	}
	if total > 0 && total < len(payload.Tracks) {
		total = len(payload.Tracks)
	}
	if total == 0 && len(payload.Tracks) > 0 && !res.HasMore {
		total = offset + len(payload.Tracks)
	}
	payload.Total = total
	payload.HasMore = len(payload.Tracks) > 0 &&
		(res.HasMore || (total > 0 && offset+limit < total))
	return payload
}

func cleanDetailTracks(in []discoveryTrack, max int) []discoveryTrack {
	if max < 0 {
		max = 0
	}
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryTrack, 0, len(in))
	for _, t := range in {
		t.URI = strings.TrimSpace(t.URI)
		if !validTrackURI(t.URI) {
			continue
		}
		out = append(out, cleanTrack(t))
	}
	return out
}

func cleanDetailAlbums(in []discoveryAlbum, max int) []discoveryAlbum {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryAlbum, 0, len(in))
	for _, a := range in {
		a.URI = strings.TrimSpace(a.URI)
		if !albumDetailURI.MatchString(a.URI) {
			continue
		}
		a = cleanAlbumCard(a)
		if a.Name == "" {
			continue
		}
		out = append(out, a)
	}
	return out
}

func cleanAlbumCard(a discoveryAlbum) discoveryAlbum {
	a.Name = provider.CleanText(a.Name, 512)
	a.Image = provider.CleanArtworkURL(a.Image)
	a.AlbumType = cleanAlbumType(a.AlbumType)
	if a.Year < 1000 || a.Year > 2999 {
		a.Year = 0
	}
	artists := make([]string, 0, len(a.Artists))
	for _, artist := range a.Artists {
		if len(artists) >= 8 {
			break
		}
		if cleaned := provider.CleanText(artist, 256); cleaned != "" {
			artists = append(artists, cleaned)
		}
	}
	a.Artists = artists
	return a
}

func cleanDetailRelatedArtists(in []discoveryArtist, max int) []discoveryArtist {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]discoveryArtist, 0, len(in))
	for _, a := range in {
		a.URI = strings.TrimSpace(a.URI)
		if !artistDetailURI.MatchString(a.URI) {
			continue
		}
		a.Name = provider.CleanText(a.Name, 256)
		if a.Name == "" {
			continue
		}
		a.Image = provider.CleanArtworkURL(a.Image)
		out = append(out, a)
	}
	return out
}

func cleanAlbumArtists(in []bridgeAlbumArtist, max int) []albumArtist {
	if len(in) > max {
		in = in[:max]
	}
	out := make([]albumArtist, 0, len(in))
	for _, a := range in {
		name := provider.CleanText(a.Name, 256)
		if name == "" {
			continue
		}
		item := albumArtist{Name: name, Image: provider.CleanArtworkURL(a.Image)}
		uri := strings.TrimSpace(a.URI)
		if artistDetailURI.MatchString(uri) {
			item.URI = uri
		}
		out = append(out, item)
	}
	return out
}

func cleanReleaseDate(value string) string {
	value = strings.TrimSpace(value)
	if len(value) > 10 || !releaseDateRE.MatchString(value) {
		return ""
	}
	return value
}

func cleanReleaseYear(year int, releaseDate string) int {
	if year >= 1000 && year <= 2999 {
		return year
	}
	if len(releaseDate) < 4 {
		return 0
	}
	parsed, err := strconv.Atoi(releaseDate[:4])
	if err != nil || parsed < 1000 || parsed > 2999 {
		return 0
	}
	return parsed
}

func cleanAlbumType(value string) string {
	value = strings.ToUpper(strings.TrimSpace(value))
	switch value {
	case "ALBUM", "EP", "SINGLE", "COMPILATION", "AUDIOBOOK":
		return value
	default:
		return ""
	}
}

func cleanCopyrights(in []string, max int) []string {
	out := make([]string, 0, max)
	for _, raw := range in {
		if len(out) >= max {
			break
		}
		text := provider.CleanText(raw, 512)
		if text != "" {
			out = append(out, text)
		}
	}
	return out
}
