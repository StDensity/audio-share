package control

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type sseTestFrame struct {
	ID      string
	Event   string
	Data    string
	Comment string
	Retry   string
}

func newSSETestHub(t *testing.T, queue int, keepalive time.Duration) *eventHub {
	t.Helper()
	hub := newEventHub(queue, keepalive, slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(hub.Close)
	return hub
}

func newSSETestServer(t *testing.T, hub *eventHub) *httptest.Server {
	t.Helper()
	initial := sseEvent{ID: 1, Name: "state", Data: []byte(`{"ready":true}`)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub.Serve(r.Context(), w, r, initial)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func openSSETestStream(t *testing.T, srv *httptest.Server) (*http.Response, *bufio.Reader, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		cancel()
		t.Fatalf("new request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("open sse stream: %v", err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp, bufio.NewReader(resp.Body), cancel
}

// nextSSEFrame reads one frame, bounded by a timeout so a broken hub fails the
// test instead of hanging it.
func nextSSEFrame(t *testing.T, r *bufio.Reader) sseTestFrame {
	t.Helper()
	type result struct {
		frame sseTestFrame
		err   error
	}
	ch := make(chan result, 1)
	go func() {
		frame, err := readSSEFrame(r)
		ch <- result{frame: frame, err: err}
	}()
	select {
	case got := <-ch:
		if got.err != nil {
			t.Fatalf("read sse frame: %v", got.err)
		}
		return got.frame
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for an sse frame")
		return sseTestFrame{}
	}
}

func readSSEFrame(r *bufio.Reader) (sseTestFrame, error) {
	var frame sseTestFrame
	seen := false
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			if line == "" {
				return frame, err
			}
			return frame, err
		}
		line = strings.TrimSuffix(line, "\n")
		line = strings.TrimSuffix(line, "\r")
		if line == "" {
			if seen {
				return frame, nil
			}
			continue
		}
		seen = true
		switch {
		case strings.HasPrefix(line, ":"):
			frame.Comment = strings.TrimSpace(strings.TrimPrefix(line, ":"))
		case strings.HasPrefix(line, "id:"):
			frame.ID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		case strings.HasPrefix(line, "event:"):
			frame.Event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			value := strings.TrimPrefix(strings.TrimPrefix(line, "data:"), " ")
			if frame.Data != "" {
				frame.Data += "\n"
			}
			frame.Data += value
		case strings.HasPrefix(line, "retry:"):
			frame.Retry = strings.TrimSpace(strings.TrimPrefix(line, "retry:"))
		}
	}
}

func waitForSSESubscribers(t *testing.T, hub *eventHub, want int, d time.Duration) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if hub.Subscribers() == want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("subscribers = %d, want %d", hub.Subscribers(), want)
}

func waitForSSEStreamEnd(t *testing.T, r *bufio.Reader, d time.Duration) {
	t.Helper()
	errCh := make(chan error, 1)
	go func() {
		for {
			if _, err := r.ReadString('\n'); err != nil {
				errCh <- err
				return
			}
		}
	}()
	select {
	case <-errCh:
	case <-time.After(d):
		t.Fatal("sse stream did not end")
	}
}

func TestSSEInitialStateFraming(t *testing.T) {
	hub := newSSETestHub(t, 4, 0)
	srv := newSSETestServer(t, hub)

	resp, reader, cancel := openSSETestStream(t, srv)
	defer cancel()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	for name, want := range map[string]string{
		"Content-Type":           "text/event-stream; charset=utf-8",
		"Cache-Control":          "no-store",
		"X-Accel-Buffering":      "no",
		"X-Content-Type-Options": "nosniff",
	} {
		if got := resp.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}

	if retry := nextSSEFrame(t, reader); retry.Retry != "3000" || retry.Comment != "" {
		t.Fatalf("first frame = %#v, want retry: 3000", retry)
	}
	state := nextSSEFrame(t, reader)
	if state.ID != "1" {
		t.Errorf("initial state id = %q, want 1", state.ID)
	}
	if state.Event != "state" {
		t.Errorf("initial event name = %q, want state", state.Event)
	}
	if state.Data != `{"ready":true}` {
		t.Errorf("initial data = %q, want compact JSON", state.Data)
	}
	if strings.ContainsAny(state.Data, "\r\n") {
		t.Errorf("initial data is not a single line: %q", state.Data)
	}

	waitForSSESubscribers(t, hub, 1, time.Second)
	cancel()
	waitForSSESubscribers(t, hub, 0, time.Second)
}

// The response recorder gives access to headers the HTTP client may normalise
// away, and lets the test end Serve with Close instead of a client disconnect.
func TestSSEServeHeadersAndInitialFrame(t *testing.T) {
	hub := newEventHub(4, 0, slog.New(slog.NewTextHandler(io.Discard, nil)))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	initial := sseEvent{ID: 7, Name: "position", Data: []byte("{\n  \"ready\": true\n}")}

	done := make(chan struct{})
	go func() {
		defer close(done)
		hub.Serve(req.Context(), rec, req, initial)
	}()

	waitForSSESubscribers(t, hub, 1, time.Second)
	hub.Close()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Serve did not return after Close")
	}

	header := rec.Header()
	for name, want := range map[string]string{
		"Content-Type":           "text/event-stream; charset=utf-8",
		"Cache-Control":          "no-store",
		"Connection":             "keep-alive",
		"X-Accel-Buffering":      "no",
		"X-Content-Type-Options": "nosniff",
	} {
		if got := header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
	want := "retry: 3000\n\nid: 7\nevent: state\ndata: {\"ready\":true}\n\n"
	if got := rec.Body.String(); got != want {
		t.Fatalf("body = %q, want %q", got, want)
	}
}

func TestSSEEventOrder(t *testing.T) {
	hub := newSSETestHub(t, 16, 0)
	srv := newSSETestServer(t, hub)

	_, reader, cancel := openSSETestStream(t, srv)
	defer cancel()

	nextSSEFrame(t, reader) // retry
	nextSSEFrame(t, reader) // initial state
	waitForSSESubscribers(t, hub, 1, time.Second)

	events := []sseEvent{
		{ID: 2, Name: "listener", Data: []byte(`{"kind":"claimed"}`)},
		{ID: 3, Name: "position", Data: []byte(`{"positionMs":1000}`)},
		{ID: 4, Name: "state", Data: []byte(`{"playing":true}`)},
		{ID: 5, Name: "listener", Data: []byte(`{"kind":"detached"}`)},
	}
	for _, ev := range events {
		hub.Publish(ev)
		frame := nextSSEFrame(t, reader)
		if frame.ID != fmt.Sprint(ev.ID) || frame.Event != ev.Name || frame.Data != string(ev.Data) {
			t.Fatalf("frame = %#v, want id %d name %q data %q", frame, ev.ID, ev.Name, ev.Data)
		}
	}
}

func TestSSEKeepalive(t *testing.T) {
	hub := newSSETestHub(t, 4, 20*time.Millisecond)
	srv := newSSETestServer(t, hub)

	_, reader, cancel := openSSETestStream(t, srv)
	defer cancel()

	nextSSEFrame(t, reader) // retry
	nextSSEFrame(t, reader) // initial state

	deadline := time.Now().Add(2 * time.Second)
	for {
		if frame := nextSSEFrame(t, reader); frame.Comment == "keepalive" {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("no keepalive comment received")
		}
	}
}

func TestSSEQueueBoundedNonBlocking(t *testing.T) {
	const queue = 4
	hub := newSSETestHub(t, queue, 0)

	// No subscriber at all: publishing must still be instant.
	start := time.Now()
	for i := 1; i <= 1000; i++ {
		hub.Publish(sseEvent{ID: uint64(i), Name: "position", Data: []byte(`{"p":1}`)})
	}
	if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
		t.Fatalf("Publish with no subscribers took %v", elapsed)
	}

	events, cancel := hub.Subscribe()
	defer cancel()

	start = time.Now()
	for i := 1; i <= 500; i++ {
		hub.Publish(sseEvent{ID: uint64(i), Name: "position", Data: []byte(fmt.Sprintf(`{"seq":%d}`, i))})
	}
	hub.Publish(sseEvent{ID: 501, Name: "state", Data: []byte(`{"snapshot":"final"}`)})
	if elapsed := time.Since(start); elapsed > 1*time.Second {
		t.Fatalf("Publish of 501 events blocked for %v", elapsed)
	}

	var frames []sseEvent
drain:
	for {
		select {
		case ev := <-events:
			frames = append(frames, ev)
		default:
			break drain
		}
	}
	if len(frames) > queue {
		t.Fatalf("bounded queue delivered %d events, want <= %d", len(frames), queue)
	}
	for _, ev := range frames {
		if ev.Name == "state" {
			t.Fatalf("overflow must resync by reconnecting, not preserve a stale queue: %#v", frames)
		}
	}
	if got := hub.Subscribers(); got != 0 {
		t.Fatalf("overflow left %d subscribers; want the slow subscriber closed for resync", got)
	}
}

func TestSSEStateCoalescing(t *testing.T) {
	hub := newSSETestHub(t, 8, 0)
	events, cancel := hub.Subscribe()
	defer cancel()

	hub.Publish(sseEvent{ID: 1, Name: "state", Data: []byte(`{"v":1}`)})
	hub.Publish(sseEvent{ID: 2, Name: "state", Data: []byte(`{"v":2}`)})

	if got := len(events); got != 1 {
		t.Fatalf("queued %d state events, want 1", got)
	}
	ev := <-events
	if ev.ID != 2 || string(ev.Data) != `{"v":2}` {
		t.Fatalf("queued state = %#v, want the newer snapshot", ev)
	}
	select {
	case extra := <-events:
		t.Fatalf("unexpected extra event %#v", extra)
	default:
	}
}

func TestSSEMultipleSubscribers(t *testing.T) {
	hub := newSSETestHub(t, 8, 0)
	first, cancelFirst := hub.Subscribe()
	second, cancelSecond := hub.Subscribe()
	defer cancelSecond()

	if got := hub.Subscribers(); got != 2 {
		t.Fatalf("Subscribers = %d, want 2", got)
	}

	hub.Publish(sseEvent{ID: 1, Name: "listener", Data: []byte(`{"n":1}`)})
	for i, ch := range []<-chan sseEvent{first, second} {
		select {
		case ev := <-ch:
			if ev.ID != 1 || ev.Name != "listener" {
				t.Fatalf("subscriber %d got %#v", i, ev)
			}
		case <-time.After(time.Second):
			t.Fatalf("subscriber %d received nothing", i)
		}
	}

	cancelFirst()
	if got := hub.Subscribers(); got != 1 {
		t.Fatalf("Subscribers after cancel = %d, want 1", got)
	}

	hub.Publish(sseEvent{ID: 2, Name: "listener", Data: []byte(`{"n":2}`)})
	select {
	case ev := <-second:
		if ev.ID != 2 {
			t.Fatalf("surviving subscriber got %#v, want id 2", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("surviving subscriber received nothing")
	}
	select {
	case ev := <-first:
		t.Fatalf("cancelled subscriber still received %#v", ev)
	default:
	}
}

func TestSSECloseEndsServe(t *testing.T) {
	hub := newSSETestHub(t, 8, 0)
	srv := newSSETestServer(t, hub)

	resp, reader, cancel := openSSETestStream(t, srv)
	defer cancel()
	defer func() { _ = resp.Body.Close() }()

	nextSSEFrame(t, reader) // retry
	nextSSEFrame(t, reader) // initial state
	waitForSSESubscribers(t, hub, 1, time.Second)

	hub.Close()
	waitForSSEStreamEnd(t, reader, 2*time.Second)
	if got := hub.Subscribers(); got != 0 {
		t.Fatalf("Subscribers after Close = %d, want 0", got)
	}

	// Serve after Close must still return promptly (it writes the snapshot then
	// notices the closed subscription).
	rec := httptest.NewRecorder()
	lateReq := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	done := make(chan struct{})
	go func() {
		defer close(done)
		hub.Serve(lateReq.Context(), rec, lateReq, sseEvent{ID: 9, Data: []byte(`{}`)})
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Serve after Close did not return")
	}

	// Subscribe after Close is safe and yields no events.
	events, cancelLate := hub.Subscribe()
	cancelLate()
	select {
	case ev, ok := <-events:
		t.Fatalf("Subscribe after Close delivered %#v (open=%v)", ev, ok)
	default:
	}
}

func TestSSEPublishCloseRace(t *testing.T) {
	hub := newSSETestHub(t, 8, 5*time.Millisecond)

	var wg sync.WaitGroup
	start := make(chan struct{})

	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for n := 0; n < 500; n++ {
				name := "position"
				switch n % 5 {
				case 0:
					name = "state"
				case 1:
					name = "listener"
				}
				hub.Publish(sseEvent{ID: uint64(n), Name: name, Data: []byte(`{"x":1}`)})
			}
		}()
	}

	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for n := 0; n < 500; n++ {
				ch, cancel := hub.Subscribe()
				select {
				case <-ch:
				default:
				}
				cancel()
			}
		}()
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		time.Sleep(time.Millisecond)
		hub.Close()
	}()

	close(start)
	wg.Wait()

	if got := hub.Subscribers(); got != 0 {
		t.Fatalf("Subscribers after race = %d, want 0", got)
	}
	// Publishing after Close must not panic or block.
	hub.Publish(sseEvent{ID: 1, Name: "state", Data: []byte(`{"x":1}`)})
}

func TestSSEIndentedJSONCompacted(t *testing.T) {
	hub := newSSETestHub(t, 4, 0)
	events, cancel := hub.Subscribe()
	defer cancel()

	indented := []byte("{\n  \"track\": \"a b\",\n  \"nested\": [\n    1,\n    2\n  ]\n}")
	hub.Publish(sseEvent{ID: 3, Name: "state", Data: indented})

	ev := <-events
	const want = `{"track":"a b","nested":[1,2]}`
	if string(ev.Data) != want {
		t.Fatalf("data = %q, want %q", ev.Data, want)
	}
	if strings.ContainsAny(string(ev.Data), "\r\n") {
		t.Fatalf("data is not single line: %q", ev.Data)
	}

	frame := string(sseFrame(ev, ev.Name))
	lines := strings.Split(strings.TrimSuffix(frame, "\n\n"), "\n")
	if len(lines) != 3 {
		t.Fatalf("frame has %d lines, want 3: %q", len(lines), frame)
	}

	// Non-JSON input is encoded as a JSON string so raw newlines never reach
	// the data field.
	fallback := compactSSEData([]byte("plain\ntext"))
	if !json.Valid(fallback) || strings.ContainsAny(string(fallback), "\r\n") {
		t.Fatalf("fallback data is not safe JSON on one line: %q", fallback)
	}
}
