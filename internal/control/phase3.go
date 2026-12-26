package control

// Listener-session integration: single-listener ownership, automatic recovery
// policy, SSE fan-out and the poller that feeds both. The HTTP surface and the
// event contract are documented by the state machine and hub in listener.go and
// events.go.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"audiostream/internal/provider"
	"audiostream/internal/stream"
)

const (
	defaultLatencyAllowanceMs = 250
	maxLatencyHintMs          = 5000
)

var listenerIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,40}$`)

// listenerPayload is the public, non-secret view of the listening session. The
// lease id is deliberately absent: it is only returned to the client that owns
// the lease, never broadcast to other control devices.
type listenerPayload struct {
	State                string     `json:"state"`
	ListenerID           string     `json:"listenerId,omitempty"`
	Generation           uint64     `json:"generation"`
	Held                 bool       `json:"held"`
	PausedByRecovery     bool       `json:"pausedByRecovery"`
	RequiresExplicitPlay bool       `json:"requiresExplicitPlay"`
	RecoveryDeadline     *time.Time `json:"recoveryDeadline,omitempty"`
	GraceMs              int64      `json:"graceMs"`
	WindowMs             int64      `json:"windowMs"`
}

type intentPayload struct {
	Kind    string     `json:"kind"`
	Version uint64     `json:"version"`
	Source  string     `json:"source"`
	At      *time.Time `json:"at,omitempty"`
}

type audioPayload struct {
	LeaseID       string `json:"leaseId,omitempty"`
	Generation    uint64 `json:"generation"`
	StreamPath    string `json:"streamPath,omitempty"`
	LatencyHintMs int    `json:"latencyHintMs"`
}

type positionPayload struct {
	PositionMs    int64     `json:"positionMs"`
	TrackKey      string    `json:"trackKey"`
	Playing       bool      `json:"playing"`
	ServerTime    time.Time `json:"serverTime"`
	LatencyHintMs int       `json:"latencyHintMs"`
}

type listenerEventPayload struct {
	Listener      listenerPayload `json:"listener"`
	Intent        intentPayload   `json:"intent"`
	IntentVersion uint64          `json:"intentVersion"`
	Kind          string          `json:"kind"`
	At            time.Time       `json:"at"`
}

type claimRequest struct {
	ListenerID string `json:"listenerId"`
	Takeover   bool   `json:"takeover"`
	GapMs      int64  `json:"gapMs"`
	Label      string `json:"label"`
	LeaseID    string `json:"leaseId"`
	Generation uint64 `json:"generation"`
}

type releaseRequest struct {
	LeaseID    string `json:"leaseId"`
	Generation uint64 `json:"generation"`
	Reason     string `json:"reason"`
	CSRF       string `json:"csrf"`
}

func listenerPayloadFrom(snap ListenerSnapshot) (listenerPayload, intentPayload, uint64) {
	intent := intentPayload{Kind: snap.Intent.Kind, Version: snap.Intent.Version, Source: string(snap.Intent.Source)}
	if !snap.Intent.At.IsZero() {
		at := snap.Intent.At.UTC()
		intent.At = &at
	}
	return listenerPayload{
		State:                string(snap.State),
		ListenerID:           snap.ListenerID,
		Generation:           snap.Generation,
		Held:                 snap.Held,
		PausedByRecovery:     snap.PausedByRecovery,
		RequiresExplicitPlay: snap.State == ListenerExpired,
		RecoveryDeadline:     recoveryDeadlineFor(snap),
		GraceMs:              snap.Grace.Milliseconds(),
		WindowMs:             snap.RecoveryWindow.Milliseconds(),
	}, intent, snap.Intent.Version
}

func recoveryDeadlineFor(snap ListenerSnapshot) *time.Time {
	if snap.RecoveryDeadline.IsZero() {
		return nil
	}
	if snap.State != ListenerDisconnected && snap.State != ListenerInterrupted {
		return nil
	}
	deadline := snap.RecoveryDeadline.UTC()
	return &deadline
}

// listenerSnapshotPayload converts the manager snapshot for the wire.
func (s *Server) listenerSnapshotPayload() (listenerPayload, intentPayload, uint64) {
	return listenerPayloadFrom(s.listeners.Snapshot())
}

// buildState assembles a state payload. requesterLease/requesterGeneration are
// the credentials the caller presented, if any; only an exact lease+generation
// match receives the lease id and stream path. Other devices see the listening
// state but cannot hijack the stream.
func (s *Server) buildState(snap provider.Snapshot, reconciled bool, lifecycle LifecycleStatus, session sessionStatus, requesterLease string, requesterGeneration uint64) statePayload {
	payload := s.statePayload(snap, reconciled, lifecycle, session)
	payload.ServerTime = time.Now().UTC()
	// One snapshot is used for both the public listener payload and the audio
	// credentials so a concurrent claim cannot mix two generations.
	current := s.listeners.Snapshot()
	payload.Listener, payload.Intent, payload.IntentVersion = listenerPayloadFrom(current)
	payload.Audio = audioPayload{
		Generation:    current.Generation,
		LatencyHintMs: s.latencyHintMs(),
	}
	if requesterLease != "" && requesterLease == current.LeaseID &&
		requesterGeneration == current.Generation && current.Generation > 0 {
		payload.Audio.LeaseID = requesterLease
		payload.Audio.StreamPath = streamPath(requesterLease, current.Generation)
	}
	return payload
}

func streamPath(lease string, generation uint64) string {
	return "/stream?lease=" + lease + "&generation=" + strconv.FormatUint(generation, 10)
}

// latencyHintMs estimates server-side audio buffering. It includes the capture
// jitter buffer (when the source exposes diagnostics) and a fixed allowance for
// the encoder and HTTP path. The browser adds its own measured startup latency;
// this is a hint, never a claim of audible synchronization.
func (s *Server) latencyHintMs() int {
	hint := defaultLatencyAllowanceMs
	if statsProvider, ok := s.streams.(interface{ Stats() stream.Stats }); ok {
		stats := statsProvider.Stats()
		if stats.Capture != nil && stats.Capture.BufferedMS > 0 {
			hint += stats.Capture.BufferedMS
		}
	}
	if hint > maxLatencyHintMs {
		hint = maxLatencyHintMs
	}
	if hint < 0 {
		hint = 0
	}
	return hint
}

func (s *Server) nextEventID() uint64 { return s.eventSeq.Add(1) }

func (s *Server) publishState(payload statePayload) {
	data, err := json.Marshal(payload)
	if err != nil {
		s.log.Warn("could not encode SSE state", "error", err)
		return
	}
	s.events.Publish(sseEvent{ID: s.nextEventID(), Name: "state", Data: data})
}

func (s *Server) publishPosition(snap provider.Snapshot) {
	if !snap.Playing {
		return
	}
	data, err := json.Marshal(positionPayload{
		PositionMs:    snap.PositionMs,
		TrackKey:      provider.TrackKey(snap.Track),
		Playing:       snap.Playing,
		ServerTime:    time.Now().UTC(),
		LatencyHintMs: s.latencyHintMs(),
	})
	if err != nil {
		return
	}
	s.events.Publish(sseEvent{ID: s.nextEventID(), Name: "position", Data: data})
}

func (s *Server) publishListener(ev ListenerEvent) {
	listener, intent, version := s.listenerSnapshotPayload()
	data, err := json.Marshal(listenerEventPayload{
		Listener:      listener,
		Intent:        intent,
		IntentVersion: version,
		Kind:          ev.Kind,
		At:            time.Now().UTC(),
	})
	if err != nil {
		return
	}
	s.events.Publish(sseEvent{ID: s.nextEventID(), Name: "listener", Data: data})
}

// onListenerEvent is the manager hook. It must never block the manager: Publish
// is non-blocking and the payload is small.
func (s *Server) onListenerEvent(ev ListenerEvent) {
	s.log.Info("listener state changed",
		"event", ev.Kind,
		"state", ev.Snapshot.State,
		"listener", ev.Snapshot.ListenerID,
		"generation", ev.Snapshot.Generation,
		"held", ev.Snapshot.Held,
		"pausedByRecovery", ev.Snapshot.PausedByRecovery,
	)
	s.publishListener(ev)
}

// autoPause is the manager's automatic pause hook. It is only called after the
// grace period while the listening session is still disconnected.
func (s *Server) autoPause(ctx context.Context) error {
	pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, reconciled, err := s.player.Pause(pctx)
	if err != nil {
		s.log.Warn("automatic pause failed", "error", err)
		return err
	}
	if !reconciled {
		return errors.New("automatic pause was not confirmed by the player")
	}
	// Deliberately no lifecycle Touch: this pause happens because nobody is
	// listening, so keeping Spotify alive would defeat idle shutdown.
	s.log.Info("automatic pause applied after listener disconnect")
	return nil
}

// autoResume is the manager's recovery hook. It is only called for a recognised
// interruption with an explicit play intent, never for a manual pause.
func (s *Server) autoResume(ctx context.Context) error {
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, reconciled, err := s.player.Play(rctx)
	if err != nil {
		s.log.Warn("automatic resume failed", "error", err)
		return err
	}
	if !reconciled {
		return errors.New("automatic resume was not confirmed by the player")
	}
	s.touchLifecycle()
	s.log.Info("automatic resume applied after listener recovery")
	return nil
}

// touchLifecycle keeps the idle shutdown timer alive for deliberate playback
// actions. State polling and SSE never call this.

// pollLoop is the single server-side state sampler. It replaces per-browser
// 1 s polling as the primary update source and feeds the listener policy. It
// never touches the lifecycle idle timer and never creates a listener lease.
func (s *Server) pollLoop() {
	defer s.wg.Done()
	ticker := time.NewTicker(s.cfg.StatePoll)
	defer ticker.Stop()
	positionTicker := time.NewTicker(s.cfg.SSEPositionInterval)
	defer positionTicker.Stop()

	lastHash := ""
	lastSnap := provider.Snapshot{}
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(s.ctx, 2500*time.Millisecond)
			snap, err := s.player.State(ctx)
			if err != nil {
				cancel()
				continue
			}
			lifecycle := s.lifecycleStatus(ctx)
			session := s.resolvePlaybackSession(ctx, snap, lifecycle)
			cancel()

			s.listeners.SetPlayerState(snap.Playing)
			payload := s.buildState(snap, true, lifecycle, session, "", 0)
			hash := hashState(payload)
			if hash != lastHash {
				lastHash = hash
				lastSnap = snap
				s.publishState(payload)
			} else {
				lastSnap = snap
			}
		case <-positionTicker.C:
			if lastSnap.Playing {
				s.publishPosition(lastSnap)
			}
		}
	}
}

// hashState ignores the fields that change on every read so only meaningful
// playback, track, lifecycle or listener changes produce an SSE state event.
func hashState(payload statePayload) string {
	payload.ServerTime = time.Time{}
	payload.UpdatedAt = time.Time{}
	payload.Audio.LatencyHintMs = 0
	payload.Listener.RecoveryDeadline = nil
	// Position is delivered by the position event; including it would publish a
	// full state event on every poll while playing.
	payload.PositionMs = 0
	data, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// handleEvents serves the authenticated SSE stream. An SSE connection is not a
// listener, does not reset the idle timer and never calls Touch.
func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	principal, ok := s.auth.authenticate(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	s.auth.ensureCSRFCookie(w, r, principal.CSRF, principal.Expires)
	connCtx, cancelConn := context.WithCancel(r.Context())
	connID := s.sessionConns.add(principal.SessionID, cancelConn)
	defer func() {
		cancelConn()
		s.sessionConns.remove(principal.SessionID, connID)
	}()

	ctx, cancel := context.WithTimeout(connCtx, 2500*time.Millisecond)
	snap, err := s.player.State(ctx)
	if err != nil && r.Context().Err() != nil {
		cancel()
		return
	}
	lifecycle := s.lifecycleStatus(ctx)
	session := s.resolvePlaybackSession(ctx, snap, lifecycle)
	cancel()
	if err != nil {
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "state timeout"})
		return
	}

	payload := s.buildState(snap, snap.Connection == provider.ConnectionConnected, lifecycle, session, "", 0)
	data, err := json.Marshal(payload)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "state encoding failed"})
		return
	}
	initial := sseEvent{ID: s.nextEventID(), Name: "state", Data: data}
	s.events.Serve(connCtx, w, r, initial)
}

func (s *Server) handleListenerClaim(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	var req claimRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	req.ListenerID = strings.TrimSpace(req.ListenerID)
	if !listenerIDPattern.MatchString(req.ListenerID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "listenerId must be 16-40 characters of A-Z, a-z, 0-9, _ or -",
		})
		return
	}
	if req.GapMs < 0 {
		req.GapMs = 0
	}
	if req.GapMs > 600000 {
		req.GapMs = 600000
	}
	if len(req.Label) > 80 {
		req.Label = req.Label[:80]
	}

	// Rotating a live lease needs its secret lease+generation. listenerId is
	// public in state/SSE, so a bare listenerId is not proof of ownership; an
	// authenticated client that lacks the lease must take over explicitly.
	current := s.listeners.Snapshot()
	if !req.Takeover && current.LeaseID != "" && current.ListenerID == req.ListenerID &&
		current.State != ListenerExpired &&
		(req.LeaseID != current.LeaseID || req.Generation != current.Generation) {
		listener, _, _ := s.listenerSnapshotPayload()
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":    "listener superseded",
			"listener": listener,
		})
		return
	}

	result, err := s.listeners.Claim(ClaimRequest{
		ListenerID: req.ListenerID,
		Takeover:   req.Takeover,
		GapMs:      req.GapMs,
		Label:      req.Label,
	})
	if err != nil {
		switch {
		case errors.Is(err, ErrListenerBusy):
			listener, _, _ := s.listenerSnapshotPayload()
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":    "listener busy",
				"listener": listener,
			})
		case errors.Is(err, ErrListenerSuperseded), errors.Is(err, ErrStaleIntent):
			listener, _, _ := s.listenerSnapshotPayload()
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":    "listener superseded",
				"listener": listener,
			})
		default:
			s.log.Warn("listener claim failed", "error", err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "listener claim failed"})
		}
		return
	}

	s.publishListener(ListenerEvent{Kind: "claimed", Snapshot: s.listeners.Snapshot()})
	stateCtx, stateCancel := context.WithTimeout(r.Context(), 2*time.Second)
	snap, _ := s.player.State(stateCtx)
	stateCancel()
	listener, _, _ := s.listenerSnapshotPayload()
	writeJSON(w, http.StatusOK, map[string]any{
		"leaseId":              result.LeaseID,
		"listenerId":           result.ListenerID,
		"generation":           result.Generation,
		"state":                string(result.State),
		"streamPath":           streamPath(result.LeaseID, result.Generation),
		"resumed":              result.Resumed,
		"resumable":            result.Resumable,
		"requiresExplicitPlay": result.RequiresExplicitPlay,
		"playing":              snap.Playing,
		"listener":             listener,
		"recovery": map[string]any{
			"graceMs":    result.Grace.Milliseconds(),
			"windowMs":   result.Window.Milliseconds(),
			"autoResume": result.Resumable,
		},
	})
}

// handleListenerRelease accepts both an ordinary CSRF-protected mutation and a
// navigator.sendBeacon POST (text/plain) that carries the CSRF token in its JSON
// body. The beacon is best effort: stream-close detection is authoritative.
func (s *Server) handleListenerRelease(w http.ResponseWriter, r *http.Request) {
	csrf, _, ok := s.auth.session(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if !s.sameOrigin(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin request rejected"})
		return
	}
	beacon := strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "text/plain")
	if !beacon && !s.auth.csrfMatches(csrf, r.Header.Get("X-Control-CSRF")) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf validation failed"})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
		return
	}
	var req releaseRequest
	if len(body) > 0 {
		dec := json.NewDecoder(strings.NewReader(string(body)))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
	}
	if beacon && !s.auth.csrfMatches(csrf, req.CSRF) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "csrf validation failed"})
		return
	}
	if req.LeaseID == "" || req.Generation == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "leaseId and generation are required"})
		return
	}
	if err := s.listeners.Release(req.LeaseID, req.Generation, req.Reason); err != nil {
		if errors.Is(err, ErrListenerSuperseded) {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "listener superseded"})
			return
		}
		writeJSON(w, http.StatusConflict, map[string]string{"error": "listener release failed"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// leaseFromRequest returns the lease headers a browser attaches to commands.
func leaseFromRequest(r *http.Request) (string, uint64) {
	lease := strings.TrimSpace(r.Header.Get("X-Listener-Lease"))
	if lease == "" {
		return "", 0
	}
	generation, err := strconv.ParseUint(strings.TrimSpace(r.Header.Get("X-Listener-Generation")), 10, 64)
	if err != nil {
		return lease, 0
	}
	return lease, generation
}

var errNoIntent = errors.New("no intent")

// decodeIntent reads an optional {"intent":{"version":N,"source":"user"}}
// body. An absent or empty body is valid and returns errNoIntent.
func decodeIntent(w http.ResponseWriter, r *http.Request) (Intent, error) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return Intent{}, fmt.Errorf("read body: %w", err)
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return Intent{}, errNoIntent
	}
	var req struct {
		Intent *struct {
			Version uint64 `json:"version"`
			Source  string `json:"source"`
		} `json:"intent"`
	}
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		return Intent{}, fmt.Errorf("invalid JSON body")
	}
	if req.Intent == nil {
		return Intent{}, errNoIntent
	}
	if req.Intent.Version == 0 {
		return Intent{}, errors.New("intent.version must be positive")
	}
	switch IntentSource(req.Intent.Source) {
	case IntentUser, IntentRecovery:
	default:
		return Intent{}, errors.New("intent.source must be user or recovery")
	}
	return Intent{Version: req.Intent.Version, Source: IntentSource(req.Intent.Source)}, nil
}

// applyIntentFor versions an explicit play/pause against the current lease. It
// runs after authentication so a rejected request never mutates intent. A
// command without lease headers is a control-only device: it still updates the
// server-ordered intent so automatic recovery cannot override that action.
func (s *Server) applyIntentFor(w http.ResponseWriter, r *http.Request, kind string, intent Intent, hasIntent bool) bool {
	intent.Kind = kind
	lease, generation := leaseFromRequest(r)
	if hasIntent {
		intent.At = time.Now().UTC()
		if lease != "" {
			if err := s.listeners.SetIntent(lease, generation, intent); err != nil {
				return s.writeIntentError(w, err)
			}
			return true
		}
	}
	if lease == "" {
		// No listening session owns this command. Bump the server intent so a
		// later stale automatic recovery (or a superseded device) cannot undo it.
		if _, err := s.listeners.SetExternalIntent(kind); err != nil {
			return s.writeIntentError(w, err)
		}
	}
	return true
}

func (s *Server) writeIntentError(w http.ResponseWriter, err error) bool {
	switch {
	case errors.Is(err, ErrStaleIntent):
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":         "stale intent",
			"intentVersion": s.listeners.Snapshot().Intent.Version,
		})
	case errors.Is(err, ErrListenerSuperseded):
		writeJSON(w, http.StatusConflict, map[string]string{"error": "listener superseded"})
	default:
		writeJSON(w, http.StatusConflict, map[string]string{"error": "intent rejected"})
	}
	return false
}

// handleSSEState is the shared initial/authoritative state for tests and the
// HTTP fallback. It is kept separate so the SSE path can be reasoned about.
func (s *Server) stateForRequest(ctx context.Context, r *http.Request) (statePayload, error) {
	snap, err := s.player.State(ctx)
	if err != nil {
		return statePayload{}, err
	}
	lifecycle := s.lifecycleStatus(ctx)
	session := s.resolvePlaybackSession(ctx, snap, lifecycle)
	lease, generation := leaseFromRequest(r)
	return s.buildState(snap, snap.Connection == provider.ConnectionConnected, lifecycle, session, lease, generation), nil
}

// eventSequence is stored on the server to keep SSE ids monotonic across state,
// position and listener events.
func (s *Server) initPhase3() {
	// Directly constructed Config values (tests, embedders) may omit listener-session
	// fields; use the documented defaults rather than a zero-duration ticker.
	if s.cfg.ListenerGrace <= 0 {
		s.cfg.ListenerGrace = 5 * time.Second
	}
	if s.cfg.ListenerRecoveryWindow <= 0 {
		s.cfg.ListenerRecoveryWindow = 30 * time.Second
	}
	if s.cfg.ListenerRecoveryWindow < s.cfg.ListenerGrace {
		s.cfg.ListenerRecoveryWindow = s.cfg.ListenerGrace
	}
	if s.cfg.SSEPositionInterval <= 0 {
		s.cfg.SSEPositionInterval = 2 * time.Second
	}
	if s.cfg.SSEKeepalive <= 0 {
		s.cfg.SSEKeepalive = 15 * time.Second
	}
	if s.cfg.SSEQueue <= 0 {
		s.cfg.SSEQueue = 16
	}
	if s.cfg.StatePoll <= 0 {
		s.cfg.StatePoll = time.Second
	}

	s.events = newEventHub(s.cfg.SSEQueue, s.cfg.SSEKeepalive, s.log)
	s.ctx, s.cancel = context.WithCancel(context.Background())
	s.listeners = NewManager(ManagerConfig{
		Grace:          s.cfg.ListenerGrace,
		RecoveryWindow: s.cfg.ListenerRecoveryWindow,
		Logger:         s.log,
		Pause:          s.autoPause,
		Resume:         s.autoResume,
		PlayerPlaying: func(ctx context.Context) (bool, error) {
			snap, err := s.player.State(ctx)
			if err != nil {
				return false, err
			}
			return snap.Available && snap.Playing, nil
		},
		OnEvent: s.onListenerEvent,
	})
	s.wg.Add(1)
	go s.pollLoop()
}

// Close stops the poller and SSE hub. It is safe to call more than once.
func (s *Server) Close() {
	s.closeOnce.Do(func() {
		if s.cancel != nil {
			s.cancel()
		}
		s.wg.Wait()
		if s.rtc != nil {
			_ = s.rtc.Close()
		}
		if s.events != nil {
			s.events.Close()
		}
		if s.listeners != nil {
			s.listeners.Close()
		}
		if s.desktopAuth != nil && s.desktopAuth.close() > 0 && s.desktop != nil {
			ctx, cancel := context.WithTimeout(context.Background(), desktopStopTimeout)
			defer cancel()
			_ = s.desktop.StopDesktop(ctx)
		}
	})
}

// abortableWriter makes takeover deterministic. The stream service re-arms the
// write deadline before every write, so merely setting a past deadline once is
// not enough: after abort every later deadline is also forced into the past and
// every Write fails immediately. An in-flight write is unblocked by the
// underlying connection deadline.
type abortableWriter struct {
	http.ResponseWriter
	aborted atomic.Bool
	status  atomic.Int32
	wrote   atomic.Bool
}

func (a *abortableWriter) WriteHeader(code int) {
	a.status.CompareAndSwap(0, int32(code))
	a.ResponseWriter.WriteHeader(code)
}

func (a *abortableWriter) Write(p []byte) (int, error) {
	if a.aborted.Load() {
		return 0, os.ErrDeadlineExceeded
	}
	if a.status.Load() == 0 {
		a.status.Store(http.StatusOK)
	}
	a.wrote.Store(true)
	return a.ResponseWriter.Write(p)
}

func (a *abortableWriter) Unwrap() http.ResponseWriter { return a.ResponseWriter }

func (a *abortableWriter) SetWriteDeadline(t time.Time) error {
	if a.aborted.Load() {
		t = time.Now().Add(-time.Second)
	}
	return http.NewResponseController(a.ResponseWriter).SetWriteDeadline(t)
}

func (a *abortableWriter) Flush() {
	if f, ok := a.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (a *abortableWriter) abort() {
	a.aborted.Store(true)
	_ = http.NewResponseController(a.ResponseWriter).SetWriteDeadline(time.Now().Add(-time.Second))
}
