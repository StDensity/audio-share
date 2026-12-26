package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBusyGraceExpiresAndPrunesDuringPolling(t *testing.T) {
	b := newTestBridge()
	now := time.Now()
	b.lastPoll = now
	b.active["lost"] = now
	b.active["running"] = now.Add(8 * time.Second)
	if !b.extensionConnectedLocked(now) || len(b.active) != 1 {
		t.Fatal("recent polls must still prune abandoned work")
	}
	if !b.extensionConnectedLocked(now.Add(5 * time.Second)) {
		t.Fatal("busy renderer marked offline")
	}
	if b.extensionConnectedLocked(now.Add(8*time.Second)) || len(b.active) != 0 {
		t.Fatal("crashed renderer remained connected")
	}
}

func newTestBridge() *bridge {
	b := &bridge{
		extToken:    "extension-token",
		socketToken: "socket-token",
		pending:     make(map[string]chan result),
		active:      make(map[string]time.Time),
		queue:       make(chan command, 8),
	}
	b.logger = discardBridgeLogger()
	return b
}

func discardBridgeLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestBridgeRejectsUnknownOperations(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	body := bytes.NewBufferString(`{"op":"raw.graphql","params":{}}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", body)
	req.Header.Set("Authorization", "Bearer socket-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unknown op = %d, want 400", resp.StatusCode)
	}
}

func TestBridgeAllowlistsPlaylistTracks(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	body := bytes.NewBufferString(`{"op":"playlistTracks","params":{"uri":"spotify:playlist:abc123","offset":0,"limit":50}}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", body)
	req.Header.Set("Authorization", "Bearer socket-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	// The operation is allowlisted, so it reaches the extension connection check.
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("playlistTracks without extension = %d, want 503", resp.StatusCode)
	}
}

func TestBridgeAllowlistsArtistAndAlbum(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	for _, body := range []string{
		`{"op":"artist","params":{"uri":"spotify:artist:abc123"}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123"}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123","offset":0,"limit":50}}`,
	} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer socket-token")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("allowlisted call %s = %d, want 503 without extension", body, resp.StatusCode)
		}
	}
}

func TestBridgeValidatesArtistAndAlbumParams(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	for _, body := range []string{
		`{"op":"artist"}`,
		`{"op":"artist","params":{}}`,
		`{"op":"artist","params":{"uri":"spotify:album:abc123"}}`,
		`{"op":"artist","params":{"uri":"https://evil.example/artist"}}`,
		`{"op":"artist","params":{"uri":"spotify:artist:abc123","extra":true}}`,
		`{"op":"album"}`,
		`{"op":"album","params":{"uri":"spotify:artist:abc123"}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123","offset":-1}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123","offset":1000001}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123","limit":0}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123","limit":51}}`,
		`{"op":"album","params":{"uri":"spotify:album:abc123","offset":0,"limit":50,"extra":true}}`,
	} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer socket-token")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("invalid call %s = %d, want 400", body, resp.StatusCode)
		}
	}
}

func TestBridgeAllowlistsHistory(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	body := bytes.NewBufferString(`{"op":"history","params":{"offset":20,"limit":20}}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", body)
	req.Header.Set("Authorization", "Bearer socket-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	// The operation is allowlisted, so it reaches the extension connection check.
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("history without extension = %d, want 503", resp.StatusCode)
	}
}

func TestBridgeRequiresExtensionConnection(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	body := bytes.NewBufferString(`{"op":"play","params":{"uri":"spotify:track:0000000000000000000001"}}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", body)
	req.Header.Set("Authorization", "Bearer socket-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("offline extension = %d, want 503", resp.StatusCode)
	}
}

func TestBridgeRoundTrip(t *testing.T) {
	b := newTestBridge()
	ext := httptest.NewServer(b.extHandler())
	defer ext.Close()
	unix := httptest.NewServer(b.unixHandler())
	defer unix.Close()

	// Mark the extension as connected (the poll endpoint sets lastPoll).
	req, _ := http.NewRequest(http.MethodGet, ext.URL+"/ext/next", nil)
	req.Header.Set("Authorization", "Bearer extension-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("empty next = %d, want 204", resp.StatusCode)
	}

	callDone := make(chan map[string]any, 1)
	go func() {
		body := bytes.NewBufferString(`{"op":"getShuffle"}`)
		req, _ := http.NewRequest(http.MethodPost, unix.URL+"/api/call", body)
		req.Header.Set("Authorization", "Bearer socket-token")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			callDone <- map[string]any{"transport": err.Error()}
			return
		}
		defer resp.Body.Close()
		var payload map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&payload)
		payload["status"] = resp.StatusCode
		callDone <- payload
	}()

	var cmd command
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		req, _ := http.NewRequest(http.MethodGet, ext.URL+"/ext/next", nil)
		req.Header.Set("Authorization", "Bearer extension-token")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode == http.StatusOK {
			_ = json.NewDecoder(resp.Body).Decode(&cmd)
			resp.Body.Close()
			break
		}
		resp.Body.Close()
		time.Sleep(10 * time.Millisecond)
	}
	if cmd.ID == "" || cmd.Op != "getShuffle" {
		t.Fatalf("command = %+v", cmd)
	}

	resultBody, _ := json.Marshal(result{ID: cmd.ID, OK: true, Data: json.RawMessage(`{"shuffle":true}`)})
	req, _ = http.NewRequest(http.MethodPost, ext.URL+"/ext/result", bytes.NewReader(resultBody))
	req.Header.Set("Authorization", "Bearer extension-token")
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("result = %d", resp.StatusCode)
	}

	select {
	case payload := <-callDone:
		if status, _ := payload["status"].(int); status != http.StatusOK {
			t.Fatalf("call status = %v payload=%v", payload["status"], payload)
		}
		if ok, _ := payload["ok"].(bool); !ok {
			t.Fatalf("call not ok: %v", payload)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("call did not complete")
	}
}

func TestBridgeTokenComparison(t *testing.T) {
	if !bearerOK("Bearer abc", "abc") {
		t.Fatal("valid bearer rejected")
	}
	if bearerOK("Bearer abd", "abc") || bearerOK("basic abc", "abc") || bearerOK("", "abc") {
		t.Fatal("invalid bearer accepted")
	}
}

func TestExtensionCORSAllowsCacheHeaders(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.extHandler())
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodOptions, srv.URL+"/ext/next", nil)
	req.Header.Set("Origin", "https://xpui.app.spotify.com")
	req.Header.Set("Access-Control-Request-Method", "GET")
	req.Header.Set("Access-Control-Request-Headers", "authorization,cache-control,pragma")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("preflight = %d, want 204", resp.StatusCode)
	}
	allow := resp.Header.Get("Access-Control-Allow-Headers")
	for _, header := range []string{"Authorization", "Content-Type", "Cache-Control", "Pragma"} {
		if !strings.Contains(strings.ToLower(allow), strings.ToLower(header)) {
			t.Fatalf("allow-headers %q missing %q", allow, header)
		}
	}
}

func TestBridgeDropsExpiredCommands(t *testing.T) {
	b := newTestBridge()
	b.queue <- command{ID: "old", Op: "play", Deadline: time.Now().Add(-time.Second)}
	b.pending["old"] = make(chan result, 1)
	srv := httptest.NewServer(b.extHandler())
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/ext/next", nil)
	req.Header.Set("Authorization", "Bearer extension-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("expired poll = %d, want 204", resp.StatusCode)
	}
	b.mu.Lock()
	_, stillPending := b.pending["old"]
	b.mu.Unlock()
	if stillPending {
		t.Fatal("expired command kept its pending entry")
	}

	b.queue <- command{ID: "new", Op: "play", Deadline: time.Now().Add(time.Minute)}
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/ext/next", nil)
	req.Header.Set("Authorization", "Bearer extension-token")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("fresh poll = %d, want 200", resp.StatusCode)
	}
	var got command
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if got.ID != "new" {
		t.Fatalf("command = %q, want new", got.ID)
	}
}

func TestBridgePendingLimitReturns429(t *testing.T) {
	b := newTestBridge()
	// A recent poll marks the extension as connected, so the call reaches the
	// pending-cap check instead of the 503 offline check.
	b.mu.Lock()
	b.lastPoll = time.Now()
	for i := 0; i < maxPending; i++ {
		b.pending[fmt.Sprintf("preloaded-%d", i)] = make(chan result, 1)
	}
	b.mu.Unlock()

	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	body := bytes.NewBufferString(`{"op":"getShuffle"}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", body)
	req.Header.Set("Authorization", "Bearer socket-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("full pending map = %d, want 429", resp.StatusCode)
	}
	var payload map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode 429 body: %v", err)
	}
	if !strings.Contains(payload["error"], "pending") {
		t.Fatalf("429 error = %q, want it to mention pending commands", payload["error"])
	}

	b.mu.Lock()
	pending := len(b.pending)
	b.mu.Unlock()
	if pending != maxPending {
		t.Fatalf("pending entries = %d after rejection, want %d (no leak)", pending, maxPending)
	}
	if queued := len(b.queue); queued != 0 {
		t.Fatalf("queue length = %d after rejection, want 0", queued)
	}
}

func TestBridgeStatusOmitsRendererEventPayload(t *testing.T) {
	b := newTestBridge()
	ext := httptest.NewServer(b.extHandler())
	defer ext.Close()
	unix := httptest.NewServer(b.unixHandler())
	defer unix.Close()

	// A valid event updates liveness only; its payload must not be retained or
	// returned by /api/status (the control never consumed lastEvent).
	req, _ := http.NewRequest(http.MethodPost, ext.URL+"/ext/event",
		bytes.NewBufferString(`{"kind":"renderer","secret":"should-not-be-echoed"}`))
	req.Header.Set("Authorization", "Bearer extension-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("valid event = %d, want 204", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodGet, unix.URL+"/api/status", nil)
	req.Header.Set("Authorization", "Bearer socket-token")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "lastEvent") || strings.Contains(string(raw), "should-not-be-echoed") {
		t.Fatalf("status leaked the renderer event: %s", raw)
	}
	var status map[string]any
	if err := json.Unmarshal(raw, &status); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if connected, _ := status["extensionConnected"].(bool); !connected {
		t.Fatalf("extensionConnected = %v after an event, want true", status["extensionConnected"])
	}
}

func TestBridgeRejectsInvalidRendererEvent(t *testing.T) {
	b := newTestBridge()
	ext := httptest.NewServer(b.extHandler())
	defer ext.Close()

	req, _ := http.NewRequest(http.MethodPost, ext.URL+"/ext/event",
		bytes.NewBufferString(`{"kind":`))
	req.Header.Set("Authorization", "Bearer extension-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid event = %d, want 400", resp.StatusCode)
	}
}

func TestBridgeAllowlistsAndValidatesTrackLiked(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	const uri = "spotify:track:abc123"
	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{
			name:       "read valid track",
			body:       `{"op":"trackLiked","params":{"uri":"` + uri + `"}}`,
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name:       "set liked true",
			body:       `{"op":"setTrackLiked","params":{"uri":"` + uri + `","liked":true}}`,
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name:       "set liked false",
			body:       `{"op":"setTrackLiked","params":{"uri":"` + uri + `","liked":false}}`,
			wantStatus: http.StatusServiceUnavailable,
		},
		{name: "read missing params", body: `{"op":"trackLiked"}`, wantStatus: http.StatusBadRequest},
		{name: "read null params", body: `{"op":"trackLiked","params":null}`, wantStatus: http.StatusBadRequest},
		{name: "read missing uri", body: `{"op":"trackLiked","params":{}}`, wantStatus: http.StatusBadRequest},
		{name: "read wrong uri type", body: `{"op":"trackLiked","params":{"uri":123}}`, wantStatus: http.StatusBadRequest},
		{name: "read unknown field", body: `{"op":"trackLiked","params":{"uri":"` + uri + `","extra":1}}`, wantStatus: http.StatusBadRequest},
		{name: "read album uri", body: `{"op":"trackLiked","params":{"uri":"spotify:album:abc123"}}`, wantStatus: http.StatusBadRequest},
		{name: "read bad track uri", body: `{"op":"trackLiked","params":{"uri":"spotify:track:bad!id"}}`, wantStatus: http.StatusBadRequest},
		{name: "read overlong uri", body: `{"op":"trackLiked","params":{"uri":"spotify:track:` + strings.Repeat("a", 171) + `"}}`, wantStatus: http.StatusBadRequest},
		{name: "set missing liked", body: `{"op":"setTrackLiked","params":{"uri":"` + uri + `"}}`, wantStatus: http.StatusBadRequest},
		{name: "set string liked", body: `{"op":"setTrackLiked","params":{"uri":"` + uri + `","liked":"true"}}`, wantStatus: http.StatusBadRequest},
		{name: "set null liked", body: `{"op":"setTrackLiked","params":{"uri":"` + uri + `","liked":null}}`, wantStatus: http.StatusBadRequest},
		{name: "set unknown field", body: `{"op":"setTrackLiked","params":{"uri":"` + uri + `","liked":true,"extra":1}}`, wantStatus: http.StatusBadRequest},
		{name: "set invalid uri", body: `{"op":"setTrackLiked","params":{"uri":"https://evil.example/track","liked":true}}`, wantStatus: http.StatusBadRequest},
		{name: "malformed params", body: `{"op":"setTrackLiked","params":{"uri":"` + uri + `","liked":true`, wantStatus: http.StatusBadRequest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer socket-token")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.wantStatus)
			}
		})
	}

	if err := validateCallParams("trackLiked", json.RawMessage(`{"uri":"`+uri+`"} {}`)); err == nil {
		t.Fatal("trailing JSON in params was accepted")
	}
}

func TestBridgeAllowlistsAndValidatesLyrics(t *testing.T) {
	b := newTestBridge()
	srv := httptest.NewServer(b.unixHandler())
	defer srv.Close()

	const uri = "spotify:track:abc123"
	tests := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{
			name:       "read valid lyrics",
			body:       `{"op":"lyrics","params":{"uri":"` + uri + `"}}`,
			wantStatus: http.StatusServiceUnavailable,
		},
		{name: "missing params", body: `{"op":"lyrics"}`, wantStatus: http.StatusBadRequest},
		{name: "null params", body: `{"op":"lyrics","params":null}`, wantStatus: http.StatusBadRequest},
		{name: "missing uri", body: `{"op":"lyrics","params":{}}`, wantStatus: http.StatusBadRequest},
		{name: "empty uri", body: `{"op":"lyrics","params":{"uri":""}}`, wantStatus: http.StatusBadRequest},
		{name: "wrong uri type", body: `{"op":"lyrics","params":{"uri":123}}`, wantStatus: http.StatusBadRequest},
		{name: "unknown field", body: `{"op":"lyrics","params":{"uri":"` + uri + `","extra":1}}`, wantStatus: http.StatusBadRequest},
		{name: "album uri", body: `{"op":"lyrics","params":{"uri":"spotify:album:abc123"}}`, wantStatus: http.StatusBadRequest},
		{name: "bad track uri", body: `{"op":"lyrics","params":{"uri":"spotify:track:bad!id"}}`, wantStatus: http.StatusBadRequest},
		{name: "url instead of uri", body: `{"op":"lyrics","params":{"uri":"https://spclient.wg.spotify.com/color-lyrics/v2/track/abc"}}`, wantStatus: http.StatusBadRequest},
		{name: "overlong uri", body: `{"op":"lyrics","params":{"uri":"spotify:track:` + strings.Repeat("a", 171) + `"}}`, wantStatus: http.StatusBadRequest},
		{name: "malformed params", body: `{"op":"lyrics","params":{"uri":"` + uri + `"`, wantStatus: http.StatusBadRequest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/call", strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer socket-token")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.wantStatus)
			}
		})
	}

	if err := validateCallParams("lyrics", json.RawMessage(`{"uri":"`+uri+`"} {}`)); err == nil {
		t.Fatal("trailing JSON in params was accepted")
	}
}

func TestBridgeLongRunningCommandKeepsExtensionConnected(t *testing.T) {
	b := newTestBridge()
	ext := httptest.NewServer(b.extHandler())
	defer ext.Close()
	unix := httptest.NewServer(b.unixHandler())
	defer unix.Close()

	extRequest := func(method, path string, body io.Reader) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, ext.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer extension-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	unixRequest := func(method, path string, body io.Reader) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, unix.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer socket-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	type callOutcome struct {
		status  int
		payload map[string]any
	}
	startCall := func(body string) <-chan callOutcome {
		done := make(chan callOutcome, 1)
		go func() {
			resp := unixRequest(http.MethodPost, "/api/call", strings.NewReader(body))
			defer resp.Body.Close()
			var payload map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&payload)
			done <- callOutcome{status: resp.StatusCode, payload: payload}
		}()
		return done
	}
	awaitCall := func(done <-chan callOutcome, timeout time.Duration) callOutcome {
		t.Helper()
		select {
		case outcome := <-done:
			return outcome
		case <-time.After(timeout):
			t.Fatal("call did not complete")
			return callOutcome{}
		}
	}
	postResult := func(id string) {
		t.Helper()
		body, err := json.Marshal(result{ID: id, OK: true, Data: json.RawMessage(`{"ok":true}`)})
		if err != nil {
			t.Fatal(err)
		}
		resp := extRequest(http.MethodPost, "/ext/result", bytes.NewReader(body))
		resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("result status = %d, want 204", resp.StatusCode)
		}
	}

	// Initial poll establishes liveness; the extension then takes a long command.
	resp := extRequest(http.MethodGet, "/ext/next", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("initial next = %d, want 204", resp.StatusCode)
	}
	firstDone := startCall(`{"op":"search","params":{"query":"slow search"}}`)
	var firstCmd command
	pollDeadline := time.Now().Add(2 * time.Second)
	for firstCmd.ID == "" && time.Now().Before(pollDeadline) {
		resp = extRequest(http.MethodGet, "/ext/next", nil)
		if resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(&firstCmd); err != nil {
				resp.Body.Close()
				t.Fatal(err)
			}
		}
		resp.Body.Close()
		if firstCmd.ID == "" {
			time.Sleep(5 * time.Millisecond)
		}
	}
	if firstCmd.Op != "search" {
		t.Fatalf("first command = %+v, want search", firstCmd)
	}

	// Simulate a long-running command with no extension poll for longer than
	// extIdleAfter. The dispatched command lease keeps liveness alive.
	b.mu.Lock()
	b.lastPoll = time.Now().Add(-extIdleAfter - time.Second)
	b.mu.Unlock()

	resp = unixRequest(http.MethodGet, "/api/status", nil)
	var status map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if connected, _ := status["extensionConnected"].(bool); !connected {
		t.Fatalf("extensionConnected = %v during active command, want true", status["extensionConnected"])
	}

	// The immediately following artist request must queue, not fail with 503.
	secondDone := startCall(`{"op":"artist","params":{"uri":"spotify:artist:abc123"}}`)
	queueDeadline := time.Now().Add(2 * time.Second)
	for {
		select {
		case outcome := <-secondDone:
			t.Fatalf("follow-up call completed before long command finished: status=%d payload=%v",
				outcome.status, outcome.payload)
		default:
		}
		b.mu.Lock()
		queued := len(b.queue)
		b.mu.Unlock()
		if queued > 0 {
			break
		}
		if time.Now().After(queueDeadline) {
			t.Fatal("follow-up call was not queued")
		}
		time.Sleep(5 * time.Millisecond)
	}

	postResult(firstCmd.ID)
	firstOutcome := awaitCall(firstDone, 2*time.Second)
	if firstOutcome.status != http.StatusOK || firstOutcome.payload["ok"] != true {
		t.Fatalf("first call = status %d payload %v, want 200 ok", firstOutcome.status, firstOutcome.payload)
	}

	// Receiving the result refreshes liveness, so there is no 503 gap before the
	// extension's next poll.
	resp = unixRequest(http.MethodGet, "/api/status", nil)
	status = nil
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if connected, _ := status["extensionConnected"].(bool); !connected {
		t.Fatalf("extensionConnected = %v right after result, want true", status["extensionConnected"])
	}

	var secondCmd command
	resp = extRequest(http.MethodGet, "/ext/next", nil)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("second next = %d, want 200", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&secondCmd); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if secondCmd.Op != "artist" {
		t.Fatalf("second command = %+v, want artist", secondCmd)
	}
	postResult(secondCmd.ID)
	secondOutcome := awaitCall(secondDone, 2*time.Second)
	if secondOutcome.status != http.StatusOK || secondOutcome.payload["ok"] != true {
		t.Fatalf("second call = status %d payload %v, want 200 ok",
			secondOutcome.status, secondOutcome.payload)
	}

	// Once no command is active and the extension is idle, stale liveness and
	// expired command leases still report disconnected and reject calls.
	b.mu.Lock()
	b.lastPoll = time.Now().Add(-extIdleAfter - time.Second)
	b.active["expired"] = time.Now().Add(-time.Second)
	b.mu.Unlock()
	resp = unixRequest(http.MethodGet, "/api/status", nil)
	status = nil
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if connected, _ := status["extensionConnected"].(bool); connected {
		t.Fatalf("extensionConnected = %v after idle/expired lease, want false", status["extensionConnected"])
	}
	resp = unixRequest(http.MethodPost, "/api/call", strings.NewReader(`{"op":"getShuffle"}`))
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("offline call = %d, want 503", resp.StatusCode)
	}
}
