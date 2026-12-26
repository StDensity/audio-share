package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// SSE event names. The initial snapshot is always published as "state",
// regardless of the name carried by the caller's sseEvent.
const (
	sseEventState    = "state"
	sseEventPosition = "position"
	sseEventDefault  = "message"
)

const (
	sseDefaultQueue     = 16
	sseMaxQueue         = 256
	sseDefaultKeepalive = 15 * time.Second
	sseWriteTimeout     = 15 * time.Second
	sseRetryPrefix      = "retry: 3000\n\n"
	sseKeepaliveComment = ": keepalive\n\n"
)

// sseEvent is one server-sent event. Data must be JSON; it is compacted to a
// single line before it reaches the wire so a payload can never inject SSE
// framing.
type sseEvent struct {
	ID   uint64
	Name string
	Data []byte
}

// sseSubscriber is the hub's per-connection state. The event channel is never
// closed (Publish must never race with a close); done signals termination and
// Serve selects on it. mu serialises delivery so queue edits (state coalescing,
// dropping the oldest event) are race free even with concurrent publishers.
type sseSubscriber struct {
	id        uint64
	ch        chan sseEvent
	done      chan struct{}
	closeOnce sync.Once
	mu        sync.Mutex
	warned    atomic.Bool
}

func (s *sseSubscriber) signal() {
	s.closeOnce.Do(func() { close(s.done) })
}

func (s *sseSubscriber) cancelled() bool {
	select {
	case <-s.done:
		return true
	default:
		return false
	}
}

func (s *sseSubscriber) noteDrop(log *slog.Logger) {
	if !s.warned.CompareAndSwap(false, true) {
		return
	}
	// Never log event data: it can contain track metadata.
	log.Warn("sse subscriber is slow; dropping events", "subscriber", s.id)
}

// eventHub fans events out to SSE subscribers with a bounded per-subscriber
// queue. Publishing never blocks: position events are dropped first, state
// events replace a queued state, and any other event may displace the oldest
// queued event.
type eventHub struct {
	queue     int
	keepalive time.Duration
	log       *slog.Logger

	mu     sync.Mutex
	closed bool
	nextID uint64
	subs   map[*sseSubscriber]struct{}
}

func newEventHub(queue int, keepalive time.Duration, log *slog.Logger) *eventHub {
	if queue <= 0 {
		queue = sseDefaultQueue
	}
	if queue > sseMaxQueue {
		queue = sseMaxQueue
	}
	if keepalive <= 0 {
		keepalive = sseDefaultKeepalive
	}
	if log == nil {
		log = slog.Default()
	}
	return &eventHub{
		queue:     queue,
		keepalive: keepalive,
		log:       log,
		subs:      make(map[*sseSubscriber]struct{}),
	}
}

// Subscribe registers a reader. The returned cancel function is idempotent.
// After Close the channel is never written and cancel is a no-op; Serve (which
// subscribes internally) still returns immediately.
func (h *eventHub) Subscribe() (<-chan sseEvent, func()) {
	sub := h.subscribe()
	return sub.ch, func() { h.unsubscribe(sub) }
}

func (h *eventHub) subscribe() *sseSubscriber {
	sub := &sseSubscriber{
		ch:   make(chan sseEvent, h.queue),
		done: make(chan struct{}),
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		sub.signal()
		return sub
	}
	h.nextID++
	sub.id = h.nextID
	h.subs[sub] = struct{}{}
	count := len(h.subs)
	h.mu.Unlock()

	h.log.Debug("sse subscriber subscribed", "subscriber", sub.id, "subscribers", count)
	return sub
}

func (h *eventHub) unsubscribe(sub *sseSubscriber) {
	h.mu.Lock()
	_, present := h.subs[sub]
	if present {
		delete(h.subs, sub)
	}
	count := len(h.subs)
	h.mu.Unlock()

	// Signal even when Close already removed the subscriber: Serve may still be
	// waiting on done, and sync.Once keeps this idempotent.
	sub.signal()
	if present {
		h.log.Debug("sse subscriber unsubscribed", "subscriber", sub.id, "subscribers", count)
	}
}

// Publish delivers ev to every live subscriber without blocking. It is safe to
// call concurrently and after Close.
func (h *eventHub) Publish(ev sseEvent) {
	ev.Data = compactSSEData(ev.Data)
	if ev.Name == "" {
		ev.Name = sseEventDefault
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	subs := make([]*sseSubscriber, 0, len(h.subs))
	for sub := range h.subs {
		subs = append(subs, sub)
	}
	h.mu.Unlock()

	for _, sub := range subs {
		h.deliver(sub, ev)
	}
}

func (h *eventHub) deliver(sub *sseSubscriber, ev sseEvent) {
	if sub.cancelled() {
		return
	}

	sub.mu.Lock()
	defer sub.mu.Unlock()
	if sub.cancelled() {
		return
	}

	if ev.Name == sseEventPosition {
		// Position events are the least valuable: drop them when the subscriber
		// is behind rather than displacing anything else.
		select {
		case sub.ch <- ev:
		default:
			sub.noteDrop(h.log)
		}
		return
	}

	if ev.Name == sseEventState && sub.replaceQueuedState(ev) {
		return
	}

	select {
	case sub.ch <- ev:
		return
	default:
	}

	// The queue is full and this event matters. Closing the subscriber is the
	// resync mechanism: EventSource reconnects and Serve writes a fresh
	// authoritative state snapshot. Evicting the oldest event could silently
	// drop the only state update and leave the client permanently stale.
	sub.noteDrop(h.log)
	h.unsubscribe(sub)
}

// replaceQueuedState swaps the newest state event into the slot of an already
// queued state event, preserving order. It reports whether a swap happened.
// The caller must hold sub.mu.
func (s *sseSubscriber) replaceQueuedState(ev sseEvent) bool {
	if len(s.ch) == 0 {
		return false
	}
	buffered := make([]sseEvent, 0, len(s.ch))
drain:
	for len(buffered) < cap(s.ch) {
		select {
		case queued := <-s.ch:
			buffered = append(buffered, queued)
		default:
			break drain
		}
	}
	if len(buffered) == 0 {
		return false
	}
	replaced := false
	for i := range buffered {
		if buffered[i].Name == sseEventState {
			buffered[i] = ev
			replaced = true
			break
		}
	}
	for _, queued := range buffered {
		select {
		case s.ch <- queued:
		default:
			// Unreachable while holding sub.mu: the queue cannot grow here.
		}
	}
	return replaced
}

// Serve streams events for one connection. The initial authoritative snapshot
// is written directly (it is always named "state"), then published events and
// keepalive comments follow until the request or hub ends.
func (h *eventHub) Serve(ctx context.Context, w http.ResponseWriter, r *http.Request, initial sseEvent) {
	if ctx == nil {
		ctx = context.Background()
	}

	sub := h.subscribe()
	defer h.unsubscribe(sub)

	header := w.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-store")
	header.Set("Connection", "keep-alive")
	header.Set("X-Accel-Buffering", "no")
	header.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)

	rc := http.NewResponseController(w)
	if err := h.writeChunk(rc, w, []byte(sseRetryPrefix)); err != nil {
		h.log.Debug("sse stream ended during preamble", "subscriber", sub.id, "error", err)
		return
	}
	if err := h.writeChunk(rc, w, sseFrame(initial, sseEventState)); err != nil {
		h.log.Debug("sse stream ended during initial state", "subscriber", sub.id, "error", err)
		return
	}

	var requestDone <-chan struct{}
	if r != nil {
		requestDone = r.Context().Done()
	}

	ticker := time.NewTicker(h.keepalive)
	defer ticker.Stop()

	for {
		select {
		case <-sub.done:
			return
		case <-ctx.Done():
			return
		case <-requestDone:
			return
		case <-ticker.C:
			if err := h.writeChunk(rc, w, []byte(sseKeepaliveComment)); err != nil {
				h.log.Debug("sse stream ended during keepalive", "subscriber", sub.id, "error", err)
				return
			}
		case ev := <-sub.ch:
			if err := h.writeChunk(rc, w, sseFrame(ev, ev.Name)); err != nil {
				h.log.Debug("sse stream ended while writing event", "subscriber", sub.id, "error", err)
				return
			}
		}
	}
}

// writeChunk bounds every write by a deadline, writes, and flushes. A missing
// deadline/flush capability (httptest) is tolerated; any other failure ends the
// stream.
func (h *eventHub) writeChunk(rc *http.ResponseController, w http.ResponseWriter, chunk []byte) error {
	if err := rc.SetWriteDeadline(time.Now().Add(sseWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return err
	}
	if _, err := w.Write(chunk); err != nil {
		return err
	}
	if err := rc.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return err
	}
	return nil
}

// Close terminates every current Serve call. It is idempotent; publishes after
// Close are dropped.
func (h *eventHub) Close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	subs := make([]*sseSubscriber, 0, len(h.subs))
	for sub := range h.subs {
		subs = append(subs, sub)
	}
	clear(h.subs)
	h.mu.Unlock()

	for _, sub := range subs {
		sub.signal()
	}
	h.log.Debug("sse hub closed", "subscribers", len(subs))
}

// Subscribers reports the number of live subscriptions.
func (h *eventHub) Subscribers() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs)
}

// sseFrame renders one SSE event. The name is sanitised so it cannot break the
// frame, and the data is compacted JSON.
func sseFrame(ev sseEvent, name string) []byte {
	name = sanitizeSSEName(name)
	data := compactSSEData(ev.Data)

	buf := make([]byte, 0, len(data)+len(name)+32)
	buf = append(buf, "id: "...)
	buf = strconv.AppendUint(buf, ev.ID, 10)
	buf = append(buf, '\n')
	buf = append(buf, "event: "...)
	buf = append(buf, name...)
	buf = append(buf, '\n')
	buf = append(buf, "data: "...)
	buf = append(buf, data...)
	buf = append(buf, '\n', '\n')
	return buf
}

func sanitizeSSEName(name string) string {
	if name == "" {
		return sseEventDefault
	}
	if strings.ContainsAny(name, "\r\n") {
		name = strings.NewReplacer("\r", "", "\n", "").Replace(name)
	}
	if name == "" {
		return sseEventDefault
	}
	return name
}

// compactSSEData guarantees single-line JSON. Valid JSON is compacted; invalid
// input is JSON-encoded as a string so raw text (and any newline it contains)
// never reaches the SSE data field.
func compactSSEData(data []byte) []byte {
	if len(data) == 0 {
		return data
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, data); err == nil {
		return buf.Bytes()
	}
	encoded, err := json.Marshal(string(data))
	if err != nil {
		return []byte("null")
	}
	return encoded
}
