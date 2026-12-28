package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// errBridgeUnavailable means the Spicetify bridge or its per-run token is not
// available. The UI falls back to basic playback over MPRIS in that case.
var errBridgeUnavailable = errors.New("discovery bridge unavailable")

type bridgeHTTPError struct {
	Status     int
	RetryAfter string
	Message    string
}

func (e *bridgeHTTPError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("discovery bridge returned HTTP %d", e.Status)
}

type bridgeClient struct {
	socket    string
	tokenFile string
	http      *http.Client
}

// bridgeAPI is the discovery surface used by the HTTP handlers. The real
// implementation talks to the Spicetify socket; the mock one serves fixtures in
// CONTROL_PROVIDER=mock mode.
type bridgeAPI interface {
	call(ctx context.Context, op string, params any, out any) error
	status(ctx context.Context) (bridgeStatus, error)
}

func newBridgeClient(socket, tokenFile string, timeout time.Duration) *bridgeClient {
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socket)
		},
	}
	return &bridgeClient{
		socket:    socket,
		tokenFile: tokenFile,
		http:      &http.Client{Transport: transport, Timeout: timeout},
	}
}

// token is read for each call so a spike restart with a new per-run token is
// picked up without restarting the control container.
func (c *bridgeClient) token() (string, error) {
	if c == nil || c.tokenFile == "" {
		return "", errBridgeUnavailable
	}
	data, err := os.ReadFile(c.tokenFile)
	if err != nil {
		return "", fmt.Errorf("%w: token file: %v", errBridgeUnavailable, err)
	}
	token := strings.TrimSpace(string(data))
	if len(token) < 16 {
		return "", fmt.Errorf("%w: token file is empty or too short", errBridgeUnavailable)
	}
	return token, nil
}

func (c *bridgeClient) call(ctx context.Context, op string, params any, out any) error {
	if c == nil || c.socket == "" {
		return errBridgeUnavailable
	}
	token, err := c.token()
	if err != nil {
		return err
	}
	body := struct {
		Op     string `json:"op"`
		Params any    `json:"params,omitempty"`
	}{Op: op, Params: params}
	encoded, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix/api/call", bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("%w: %v", errBridgeUnavailable, err)
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if readErr != nil {
		return fmt.Errorf("%w: %v", errBridgeUnavailable, readErr)
	}
	if resp.StatusCode != http.StatusOK {
		message := strings.TrimSpace(string(raw))
		if len(message) > 200 {
			message = message[:200]
		}
		return &bridgeHTTPError{
			Status:     resp.StatusCode,
			RetryAfter: resp.Header.Get("Retry-After"),
			Message:    message,
		}
	}
	var payload struct {
		OK    bool            `json:"ok"`
		Data  json.RawMessage `json:"data"`
		Error string          `json:"error"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("%w: invalid response: %v", errBridgeUnavailable, err)
	}
	if !payload.OK {
		message := strings.TrimSpace(payload.Error)
		if message == "" {
			message = "discovery operation failed"
		}
		return &bridgeHTTPError{Status: http.StatusBadGateway, Message: message}
	}
	if out != nil && len(payload.Data) > 0 && string(payload.Data) != "null" {
		if err := json.Unmarshal(payload.Data, out); err != nil {
			return fmt.Errorf("%w: invalid data: %v", errBridgeUnavailable, err)
		}
	}
	return nil
}

type bridgeStatus struct {
	ExtensionConnected bool `json:"extensionConnected"`
}

func (c *bridgeClient) status(ctx context.Context) (bridgeStatus, error) {
	token, err := c.token()
	if err != nil {
		return bridgeStatus{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/api/status", nil)
	if err != nil {
		return bridgeStatus{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.http.Do(req)
	if err != nil {
		return bridgeStatus{}, fmt.Errorf("%w: %v", errBridgeUnavailable, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return bridgeStatus{}, &bridgeHTTPError{Status: resp.StatusCode}
	}
	var st bridgeStatus
	if err := json.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(&st); err != nil {
		return bridgeStatus{}, fmt.Errorf("%w: invalid status: %v", errBridgeUnavailable, err)
	}
	return st, nil
}

// ---- normalized discovery payloads ----------------------------------------

type discoveryTrack struct {
	URI        string   `json:"uri"`
	QueueUID   string   `json:"queueUid,omitempty"`
	Name       string   `json:"name"`
	Artists    []string `json:"artists"`
	Album      string   `json:"album"`
	DurationMs int64    `json:"durationMs"`
	Image      string   `json:"image"`
	Playable   *bool    `json:"playable,omitempty"`
}

type discoveryArtist struct {
	URI   string `json:"uri"`
	Name  string `json:"name"`
	Image string `json:"image"`
}

type discoveryAlbum struct {
	URI       string   `json:"uri"`
	Name      string   `json:"name"`
	Artists   []string `json:"artists"`
	Image     string   `json:"image"`
	Year      int      `json:"year,omitempty"`
	AlbumType string   `json:"albumType,omitempty"`
}

type discoveryPlaylist struct {
	URI    string `json:"uri"`
	Name   string `json:"name"`
	Owner  string `json:"owner"`
	Tracks int    `json:"tracks"`
	Image  string `json:"image"`
}

type bridgeSearch struct {
	Source    string              `json:"source"`
	Query     string              `json:"query"`
	Tracks    []discoveryTrack    `json:"tracks"`
	Artists   []discoveryArtist   `json:"artists"`
	Albums    []discoveryAlbum    `json:"albums"`
	Playlists []discoveryPlaylist `json:"playlists"`
}

type bridgeLibrary struct {
	Source string           `json:"source"`
	Items  []discoveryTrack `json:"items"`
}

type bridgePlaylists struct {
	Source string              `json:"source"`
	Items  []discoveryPlaylist `json:"items"`
}

type bridgePlaylistTracks struct {
	Source  string           `json:"source"`
	URI     string           `json:"uri"`
	Items   []discoveryTrack `json:"items"`
	Offset  int              `json:"offset"`
	Limit   int              `json:"limit"`
	Total   int              `json:"total"`
	HasMore bool             `json:"hasMore"`
}

type bridgeQueue struct {
	Source  string           `json:"source"`
	Current *discoveryTrack  `json:"current"`
	Queue   []discoveryTrack `json:"queue"`
	NextUp  []discoveryTrack `json:"nextUp"`
}

type homePayload struct {
	Available bool                `json:"available"`
	Error     string              `json:"error,omitempty"`
	Recent    []discoveryTrack    `json:"recent,omitempty"`
	Liked     []discoveryTrack    `json:"liked,omitempty"`
	Playlists []discoveryPlaylist `json:"playlists,omitempty"`
}

type recommendationItem struct {
	Kind       string   `json:"kind"`
	URI        string   `json:"uri"`
	Name       string   `json:"name"`
	Artists    []string `json:"artists,omitempty"`
	Album      string   `json:"album,omitempty"`
	Owner      string   `json:"owner,omitempty"`
	Tracks     int      `json:"tracks,omitempty"`
	DurationMs int64    `json:"durationMs,omitempty"`
	Image      string   `json:"image,omitempty"`
}

type recommendationSection struct {
	Title string               `json:"title"`
	Items []recommendationItem `json:"items"`
}

type bridgeHome struct {
	Source      string                  `json:"source"`
	Sections    []recommendationSection `json:"sections,omitempty"`
	Unsupported bool                    `json:"unsupported,omitempty"`
	Error       string                  `json:"error,omitempty"`
	Message     string                  `json:"message,omitempty"`
	Status      int                     `json:"status,omitempty"`
}

type recommendationsPayload struct {
	Available bool                    `json:"available"`
	Error     string                  `json:"error,omitempty"`
	Sections  []recommendationSection `json:"sections,omitempty"`
}

type libraryPayload struct {
	Available bool                `json:"available"`
	Error     string              `json:"error,omitempty"`
	Liked     []discoveryTrack    `json:"liked,omitempty"`
	Playlists []discoveryPlaylist `json:"playlists,omitempty"`
}
