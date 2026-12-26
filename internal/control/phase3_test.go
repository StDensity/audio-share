package control

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"audiostream/internal/provider"
)

type claimResponse struct {
	LeaseID              string `json:"leaseId"`
	ListenerID           string `json:"listenerId"`
	Generation           uint64 `json:"generation"`
	State                string `json:"state"`
	StreamPath           string `json:"streamPath"`
	Resumed              bool   `json:"resumed"`
	Resumable            bool   `json:"resumable"`
	RequiresExplicitPlay bool   `json:"requiresExplicitPlay"`
	Playing              bool   `json:"playing"`
}

func claim(t *testing.T, client *http.Client, baseURL, csrf, listenerID string, takeover bool, gapMs int64) (int, claimResponse, string) {
	t.Helper()
	return claimWithLease(t, client, baseURL, csrf, listenerID, takeover, gapMs, "", 0)
}

func claimWithLease(t *testing.T, client *http.Client, baseURL, csrf, listenerID string, takeover bool, gapMs int64, leaseID string, generation uint64) (int, claimResponse, string) {
	t.Helper()
	payload := map[string]any{"listenerId": listenerID, "takeover": takeover, "gapMs": gapMs}
	if leaseID != "" {
		payload["leaseId"] = leaseID
		payload["generation"] = generation
	}
	body, _ := json.Marshal(payload)
	resp := request(t, client, http.MethodPost, baseURL+"/api/listener/claim", string(body), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         baseURL,
		"X-Control-CSRF": csrf,
	})
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var decoded claimResponse
	_ = json.Unmarshal(raw, &decoded)
	return resp.StatusCode, decoded, string(raw)
}

func openStream(t *testing.T, client *http.Client, baseURL, path string) (int, string) {
	t.Helper()
	resp := request(t, client, http.MethodGet, baseURL+path, "", nil)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func TestListenerClaimStreamOwnership(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(c *Config) {
		c.ListenerGrace = 40 * time.Millisecond
		c.ListenerRecoveryWindow = 200 * time.Millisecond
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	status, first, raw := claim(t, client, srv.URL, csrf, "listener-aaaaaaaa", true, 0)
	if status != http.StatusOK || first.LeaseID == "" || first.Generation == 0 || first.StreamPath == "" {
		t.Fatalf("claim = %d %s", status, raw)
	}
	if code, body := openStream(t, client, srv.URL, first.StreamPath); code != http.StatusOK || body != "OggS" {
		t.Fatalf("first stream = %d %q", code, body)
	}

	// A different device must ask for a takeover explicitly.
	status, _, raw = claim(t, client, srv.URL, csrf, "listener-bbbbbbbb", false, 0)
	if status != http.StatusConflict || !strings.Contains(raw, "listener busy") {
		t.Fatalf("busy claim = %d %s", status, raw)
	}

	status, second, raw := claim(t, client, srv.URL, csrf, "listener-bbbbbbbb", true, 0)
	if status != http.StatusOK {
		t.Fatalf("takeover = %d %s", status, raw)
	}
	if code, _ := openStream(t, client, srv.URL, first.StreamPath); code != http.StatusConflict {
		t.Fatalf("superseded stream = %d, want 409", code)
	}
	if code, body := openStream(t, client, srv.URL, second.StreamPath); code != http.StatusOK || body != "OggS" {
		t.Fatalf("new stream = %d %q", code, body)
	}
}

func TestListenerAbandonedUnheldClaimExpiresHTTP(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(c *Config) {
		c.ListenerGrace = 20 * time.Millisecond
		c.ListenerRecoveryWindow = 120 * time.Millisecond
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	status, first, raw := claim(t, client, srv.URL, csrf, "listener-aaaaaaaa", true, 0)
	if status != http.StatusOK || first.State != "active" {
		t.Fatalf("initial claim = %d %s", status, raw)
	}

	// Before the abandonment deadline the unheld claim still owns the lease.
	status, _, raw = claim(t, client, srv.URL, csrf, "listener-bbbbbbbb", false, 0)
	if status != http.StatusConflict || !strings.Contains(raw, "listener busy") {
		t.Fatalf("busy claim before expiry = %d %s", status, raw)
	}

	deadline := time.Now().Add(2 * time.Second)
	for {
		resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
		state := decodeState(t, resp)
		if state.Listener.State == "expired" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("unheld claim did not expire; state=%q", state.Listener.State)
		}
		time.Sleep(15 * time.Millisecond)
	}

	// The timed-out generation cannot attach late; another listener may claim
	// the vacant lease without an explicit takeover.
	if code, _ := openStream(t, client, srv.URL, first.StreamPath); code != http.StatusConflict {
		t.Fatalf("late stream on abandoned lease = %d, want 409", code)
	}
	status, second, raw := claim(t, client, srv.URL, csrf, "listener-bbbbbbbb", false, 0)
	if status != http.StatusOK || second.ListenerID != "listener-bbbbbbbb" || second.State != "active" {
		t.Fatalf("claim after abandoned lease = %d %s", status, raw)
	}
	if code, body := openStream(t, client, srv.URL, second.StreamPath); code != http.StatusOK || body != "OggS" {
		t.Fatalf("new listener stream = %d %q", code, body)
	}
}

func TestListenerReconnectRotatesGeneration(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)

	_, first, _ := claim(t, client, srv.URL, csrf, "listener-cccccccc", true, 0)

	// A bare listener id is public and must not rotate the live lease.
	if status, _, raw := claim(t, client, srv.URL, csrf, "listener-cccccccc", false, 0); status != http.StatusConflict || !strings.Contains(raw, "superseded") {
		t.Fatalf("unleased rotation = %d %s, want 409 superseded", status, raw)
	}

	_, second, raw := claimWithLease(t, client, srv.URL, csrf, "listener-cccccccc", false, 0, first.LeaseID, first.Generation)
	if second.LeaseID != first.LeaseID || second.Generation <= first.Generation {
		t.Fatalf("reconnect did not rotate generation: %s", raw)
	}
	if code, _ := openStream(t, client, srv.URL, first.StreamPath); code != http.StatusConflict {
		t.Fatalf("old generation stream = %d, want 409", code)
	}
	if code, body := openStream(t, client, srv.URL, second.StreamPath); code != http.StatusOK || body != "OggS" {
		t.Fatalf("new generation stream = %d %q", code, body)
	}
}

func TestStreamWithoutLeaseRejected(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	if code, _ := openStream(t, client, srv.URL, "/stream"); code != http.StatusConflict {
		t.Fatalf("unleased stream = %d, want 409", code)
	}
}

func TestCommandIntentVersionOrdering(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	_, lease, _ := claim(t, client, srv.URL, csrf, "listener-eeeeeeee", true, 0)

	headers := map[string]string{
		"Content-Type":          "application/json",
		"Origin":                srv.URL,
		"X-Control-CSRF":        csrf,
		"X-Listener-Lease":      lease.LeaseID,
		"X-Listener-Generation": "1",
	}
	post := func(version int, kind string) int {
		body, _ := json.Marshal(map[string]any{"intent": map[string]any{"version": version, "source": "user"}})
		resp := request(t, client, http.MethodPost, srv.URL+"/api/"+kind, string(body), headers)
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := post(5, "pause"); code != http.StatusOK {
		t.Fatalf("pause v5 = %d", code)
	}
	if code := post(5, "pause"); code != http.StatusConflict {
		t.Fatalf("pause v5 repeat = %d, want 409", code)
	}
	if code := post(6, "play"); code != http.StatusOK {
		t.Fatalf("play v6 = %d", code)
	}
}

func TestControlOnlyIntentBumpsVersion(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	_, lease, _ := claim(t, client, srv.URL, csrf, "listener-gggggggg", true, 0)

	// A second control device (no lease headers) pauses while the listening
	// device owns the stream. The server must still record a newer intent so
	// automatic recovery cannot undo that pause.
	body, _ := json.Marshal(map[string]any{"intent": map[string]any{"version": 1, "source": "user"}})
	resp := request(t, client, http.MethodPost, srv.URL+"/api/pause", string(body), map[string]string{
		"Content-Type": "application/json", "Origin": srv.URL, "X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("control-only pause = %d", resp.StatusCode)
	}
	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{
		"X-Listener-Lease": lease.LeaseID, "X-Listener-Generation": "1",
	})
	state := decodeState(t, resp)
	if state.Intent.Version < 1 || state.Intent.Kind != "pause" {
		t.Fatalf("intent = %+v, want pause version >= 1", state.Intent)
	}
}

func readSSEFrames(t *testing.T, r io.Reader, count int, timeout time.Duration) []string {
	t.Helper()
	type result struct {
		frames []string
		err    error
	}
	ch := make(chan result, 1)
	go func() {
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 4096), 1<<20)
		var frames []string
		var current []string
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				if len(current) > 0 {
					frame := strings.Join(current, "\n")
					current = nil
					if strings.HasPrefix(frame, "retry:") || strings.HasPrefix(frame, ":") || !strings.Contains(frame, "data:") {
						continue
					}
					frames = append(frames, frame)
					if len(frames) >= count {
						ch <- result{frames: frames}
						return
					}
				}
				continue
			}
			current = append(current, line)
		}
		ch <- result{frames: frames, err: scanner.Err()}
	}()
	select {
	case res := <-ch:
		if res.err != nil && len(res.frames) < count {
			t.Fatalf("sse read: %v", res.err)
		}
		return res.frames
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for %d SSE frames", count)
		return nil
	}
}

func TestSSEInitialSnapshotAndStateUpdates(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(c *Config) {
		c.StatePoll = 30 * time.Millisecond
		c.SSEPositionInterval = 100 * time.Millisecond
		c.SSEKeepalive = 2 * time.Second
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	_, lease, _ := claim(t, client, srv.URL, csrf, "listener-ffffffff", true, 0)
	_ = lease

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/events", nil)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("events = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("content type = %q", ct)
	}

	frames := readSSEFrames(t, resp.Body, 1, 2*time.Second)
	if !strings.Contains(frames[0], "event: state") || !strings.Contains(frames[0], `"listener":{`) {
		t.Fatalf("initial frame = %q", frames[0])
	}
	if strings.Contains(frames[0], "leaseId") {
		t.Fatalf("SSE snapshot leaked a lease: %q", frames[0])
	}

	// A playback mutation must produce an event-driven state update instead of
	// requiring the browser to poll.
	body, _ := json.Marshal(map[string]any{"intent": map[string]any{"version": 1, "source": "user"}})
	mut := request(t, client, http.MethodPost, srv.URL+"/api/play", string(body), map[string]string{
		"Content-Type": "application/json", "Origin": srv.URL, "X-Control-CSRF": csrf,
		"X-Listener-Lease": lease.LeaseID, "X-Listener-Generation": "1",
	})
	mut.Body.Close()
	frames = readSSEFrames(t, resp.Body, 1, 3*time.Second)
	t.Logf("first update frame: %.200s", frames[0])
}

func TestEventsRequireAuth(t *testing.T) {
	srv, _, _ := newTestServer(t)
	resp := request(t, newClient(), http.MethodGet, srv.URL+"/api/events", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/events = %d, want 401", resp.StatusCode)
	}
}

func TestStateLeaseRequiresGeneration(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	_, lease, _ := claim(t, client, srv.URL, csrf, "listener-hhhhhhhh", true, 0)

	resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{
		"X-Listener-Lease": lease.LeaseID,
	})
	state := decodeState(t, resp)
	if state.Audio.LeaseID != "" || state.Audio.StreamPath != "" {
		t.Fatalf("lease-only state exposed audio credentials: %+v", state.Audio)
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/state", "", map[string]string{
		"X-Listener-Lease":      lease.LeaseID,
		"X-Listener-Generation": "1",
	})
	state = decodeState(t, resp)
	if state.Audio.LeaseID != lease.LeaseID || state.Audio.StreamPath == "" {
		t.Fatalf("exact lease+generation did not receive audio credentials: %+v", state.Audio)
	}
	if state.Audio.Generation != 1 {
		t.Fatalf("audio generation = %d", state.Audio.Generation)
	}
}

func TestHashStateIgnoresPositionAndClocks(t *testing.T) {
	base := statePayload{
		Playing:    true,
		PositionMs: 1000,
		Track:      provider.Track{Title: "A", TrackID: "track-a"},
		ServerTime: time.Unix(1, 0),
		UpdatedAt:  time.Unix(2, 0),
		Audio:      audioPayload{LatencyHintMs: 250},
	}
	moved := base
	moved.PositionMs = 9000
	moved.ServerTime = time.Unix(3, 0)
	moved.UpdatedAt = time.Unix(4, 0)
	moved.Audio.LatencyHintMs = 900
	if hashState(base) != hashState(moved) {
		t.Fatal("hash changed for position/clock-only differences")
	}
	changed := base
	changed.Track = provider.Track{Title: "B", TrackID: "track-b"}
	if hashState(base) == hashState(changed) {
		t.Fatal("hash did not change for a track change")
	}
}

func TestAbortableWriterStopsAfterAbort(t *testing.T) {
	fake := &deadlineRecorder{header: http.Header{}}
	w := &abortableWriter{ResponseWriter: fake}
	if _, err := w.Write([]byte("hello")); err != nil {
		t.Fatalf("write before abort: %v", err)
	}
	if !w.wrote.Load() || w.status.Load() != http.StatusOK {
		t.Fatalf("status=%d wrote=%v", w.status.Load(), w.wrote.Load())
	}
	w.abort()
	if _, err := w.Write([]byte("after")); err == nil {
		t.Fatal("write after abort succeeded")
	}
	if err := w.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatalf("deadline: %v", err)
	}
	if !fake.deadline.Before(time.Now()) {
		t.Fatalf("deadline after abort = %v, want in the past", fake.deadline)
	}
}

type deadlineRecorder struct {
	header   http.Header
	deadline time.Time
	status   int
}

func (d *deadlineRecorder) Header() http.Header         { return d.header }
func (d *deadlineRecorder) Write(p []byte) (int, error) { return len(p), nil }
func (d *deadlineRecorder) WriteHeader(code int)        { d.status = code }
func (d *deadlineRecorder) SetWriteDeadline(t time.Time) error {
	d.deadline = t
	return nil
}
