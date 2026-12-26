package control

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"
)

// fakeClock drives Manager timers without sleeping. AfterFunc returns a stopped
// real timer (the contract fixes that return type); the fake keeps the callback
// and fires it from Advance. Stale callbacks still run, which is exactly what
// the lease/generation/episode keys must tolerate.
type fakeClock struct {
	mu      sync.Mutex
	now     time.Time
	seq     uint64
	pending []*fakeTimer
}

type fakeTimer struct {
	at    time.Time
	seq   uint64
	fn    func()
	fired bool
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, fn func()) *time.Timer {
	if d < 0 {
		d = 0
	}
	c.mu.Lock()
	c.seq++
	ft := &fakeTimer{at: c.now.Add(d), seq: c.seq, fn: fn}
	c.pending = append(c.pending, ft)
	c.mu.Unlock()

	t := time.NewTimer(time.Hour)
	t.Stop()
	return t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()

	for i := 0; i < 1000; i++ {
		c.mu.Lock()
		var next *fakeTimer
		for _, ft := range c.pending {
			if ft.fired || ft.at.After(c.now) {
				continue
			}
			if next == nil || ft.at.Before(next.at) || (ft.at.Equal(next.at) && ft.seq < next.seq) {
				next = ft
			}
		}
		if next != nil {
			next.fired = true
		}
		c.mu.Unlock()
		if next == nil {
			return
		}
		next.fn()
	}
	panic("fakeClock: timer storm")
}

// listenerHooks records hook calls; all fields are mutex protected because
// timer callbacks may run from another goroutine under -race. Gates let a test
// hold a recovery hook open while it lands a competing intent or attachment.
type listenerHooks struct {
	mu        sync.Mutex
	pauseErr  error
	resumeErr error
	pauses    int
	resumes   int
	events    []ListenerEvent

	playerPlayingHook func(context.Context) (bool, error)
	pauseGate         <-chan struct{}
	pauseStarted      chan struct{}
	resumeGate        <-chan struct{}
	resumeStarted     chan struct{}
}

func (h *listenerHooks) Pause(context.Context) error {
	h.mu.Lock()
	h.pauses++
	err := h.pauseErr
	gate := h.pauseGate
	started := h.pauseStarted
	h.mu.Unlock()

	if started != nil {
		select {
		case started <- struct{}{}:
		default:
		}
	}
	if gate != nil {
		<-gate
	}
	return err
}

func (h *listenerHooks) Resume(context.Context) error {
	h.mu.Lock()
	h.resumes++
	err := h.resumeErr
	gate := h.resumeGate
	started := h.resumeStarted
	h.mu.Unlock()

	if started != nil {
		select {
		case started <- struct{}{}:
		default:
		}
	}
	if gate != nil {
		<-gate
	}
	return err
}

func (h *listenerHooks) PlayerPlaying(ctx context.Context) (bool, error) {
	h.mu.Lock()
	fn := h.playerPlayingHook
	h.mu.Unlock()
	if fn == nil {
		return false, nil
	}
	return fn(ctx)
}

func (h *listenerHooks) OnEvent(ev ListenerEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.events = append(h.events, ev)
}

func (h *listenerHooks) counts() (pauses, resumes int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.pauses, h.resumes
}

func (h *listenerHooks) setErrors(pauseErr, resumeErr error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.pauseErr, h.resumeErr = pauseErr, resumeErr
}

func (h *listenerHooks) setLivePlayer(fn func(context.Context) (bool, error)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.playerPlayingHook = fn
}

func (h *listenerHooks) blockPause() (started chan struct{}, release chan struct{}) {
	started = make(chan struct{}, 1)
	release = make(chan struct{})
	h.mu.Lock()
	h.pauseStarted, h.pauseGate = started, release
	h.mu.Unlock()
	return started, release
}

func (h *listenerHooks) blockResume() (started chan struct{}, release chan struct{}) {
	started = make(chan struct{}, 1)
	release = make(chan struct{})
	h.mu.Lock()
	h.resumeStarted, h.resumeGate = started, release
	h.mu.Unlock()
	return started, release
}

func (h *listenerHooks) hasEvent(kind string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, ev := range h.events {
		if ev.Kind == kind {
			return true
		}
	}
	return false
}

func (h *listenerHooks) lastEvent() (ListenerEvent, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.events) == 0 {
		return ListenerEvent{}, false
	}
	return h.events[len(h.events)-1], true
}

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func newListenerManager(t *testing.T, clock *fakeClock, hooks *listenerHooks) *Manager {
	t.Helper()
	return newListenerManagerWithPlayerHook(t, clock, hooks, false)
}

func newListenerManagerWithPlayerHook(t *testing.T, clock *fakeClock, hooks *listenerHooks, live bool) *Manager {
	t.Helper()
	cfg := ManagerConfig{
		Grace:          20 * time.Millisecond,
		RecoveryWindow: 80 * time.Millisecond,
		Logger:         testLogger(),
		Now:            clock.Now,
		AfterFunc:      clock.AfterFunc,
		Pause:          hooks.Pause,
		Resume:         hooks.Resume,
		OnEvent:        hooks.OnEvent,
	}
	if live {
		cfg.PlayerPlaying = hooks.PlayerPlaying
	}
	m := NewManager(cfg)
	t.Cleanup(m.Close)
	return m
}

func mustClaim(t *testing.T, m *Manager, req ClaimRequest) ClaimResult {
	t.Helper()
	res, err := m.Claim(req)
	if err != nil {
		t.Fatalf("Claim(%+v) error = %v", req, err)
	}
	return res
}

func mustAttach(t *testing.T, m *Manager, leaseID string, generation uint64) Attachment {
	t.Helper()
	return mustAttachAbort(t, m, leaseID, generation, nil)
}

func mustAttachAbort(t *testing.T, m *Manager, leaseID string, generation uint64, abort func()) Attachment {
	t.Helper()
	att, err := m.Attach(leaseID, generation, abort)
	if err != nil {
		t.Fatalf("Attach(%q, %d) error = %v", leaseID, generation, err)
	}
	if att == 0 {
		t.Fatalf("Attach(%q, %d) returned a zero token", leaseID, generation)
	}
	return att
}

func mustIntent(t *testing.T, m *Manager, leaseID string, generation uint64, in Intent) {
	t.Helper()
	if err := m.SetIntent(leaseID, generation, in); err != nil {
		t.Fatalf("SetIntent(%q, %d, %+v) error = %v", leaseID, generation, in, err)
	}
}

func wantState(t *testing.T, m *Manager, want ListenerState) ListenerSnapshot {
	t.Helper()
	snap := m.Snapshot()
	if snap.State != want {
		t.Fatalf("state = %q, want %q (snapshot %+v)", snap.State, want, snap)
	}
	return snap
}

// newInterrupted drives a fresh manager into the interrupted state via the
// grace auto-pause path.
func newInterrupted(t *testing.T, clock *fakeClock, hooks *listenerHooks) (*Manager, ClaimResult) {
	t.Helper()
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)
	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)
	clock.Advance(20 * time.Millisecond)

	snap := wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = false in interrupted state: %+v", snap)
	}
	return m, res
}

func TestListenerClaimCreatesLease(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	if res.Generation != 1 || res.ListenerID != "dev-a" || res.State != ListenerActive || res.Resumed || res.RequiresExplicitPlay {
		t.Fatalf("ClaimResult = %+v", res)
	}
	if len(res.LeaseID) != 32 {
		t.Fatalf("lease id %q is not 32 hex chars", res.LeaseID)
	}
	if _, err := hex.DecodeString(res.LeaseID); err != nil {
		t.Fatalf("lease id %q is not hex: %v", res.LeaseID, err)
	}
	if res.Grace != 20*time.Millisecond || res.Window != 80*time.Millisecond {
		t.Fatalf("durations = %s/%s", res.Grace, res.Window)
	}

	snap := wantState(t, m, ListenerActive)
	if snap.Held || snap.PausedByRecovery || snap.Generation != 1 || snap.LeaseID != res.LeaseID {
		t.Fatalf("snapshot = %+v", snap)
	}
	if snap.Intent.Kind != "" || snap.Intent.Version != 0 || snap.Intent.Source != IntentNone {
		t.Fatalf("initial intent = %+v", snap.Intent)
	}
	ev, ok := hooks.lastEvent()
	if !ok || ev.Kind != "claimed" || ev.Snapshot.State != ListenerActive {
		t.Fatalf("last event = %+v, ok=%v", ev, ok)
	}
}

func TestListenerClaimRotatesGenerationAndAborts(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	aborts := 0
	att := mustAttachAbort(t, m, res.LeaseID, res.Generation, func() { aborts++ })
	if snap := m.Snapshot(); !snap.Held {
		t.Fatalf("Held = false after Attach: %+v", snap)
	}

	res2, err := m.Claim(ClaimRequest{ListenerID: "dev-a"})
	if err != nil {
		t.Fatal(err)
	}
	if res2.LeaseID != res.LeaseID || res2.Generation != 2 {
		t.Fatalf("rotated claim = %+v, first = %+v", res2, res)
	}
	if aborts != 1 {
		t.Fatalf("abort calls = %d, want 1", aborts)
	}
	snap := m.Snapshot()
	if snap.State != ListenerActive || snap.Held || snap.Intent.Version != 1 || snap.Intent.Kind != "play" {
		t.Fatalf("snapshot after rotation = %+v", snap)
	}

	if _, err := m.Attach(res.LeaseID, res.Generation, nil); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("stale Attach error = %v", err)
	}
	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "pause", Version: 2}); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("stale SetIntent error = %v", err)
	}
	if err := m.Release(res.LeaseID, res.Generation, "pause"); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("stale Release error = %v", err)
	}
	m.Detach(res.LeaseID, res.Generation, att)
	if got := m.Snapshot(); got.State != ListenerActive || !got.DisconnectedAt.IsZero() {
		t.Fatalf("stale Detach changed state: %+v", got)
	}
	mustAttach(t, m, res2.LeaseID, res2.Generation)
}

func TestListenerClaimBusyReturnsCurrentOwner(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustAttach(t, m, a.LeaseID, a.Generation)

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-b"})
	if !errors.Is(err, ErrListenerBusy) {
		t.Fatalf("Claim other listener error = %v", err)
	}
	if res.LeaseID != a.LeaseID || res.ListenerID != "dev-a" || res.Generation != a.Generation ||
		res.State != ListenerActive || res.Grace != 20*time.Millisecond || res.Window != 80*time.Millisecond ||
		res.Resumed || res.RequiresExplicitPlay {
		t.Fatalf("busy ClaimResult = %+v", res)
	}

	// The lease still belongs to the old listener, so its stream stays valid.
	if _, err := m.Attach(a.LeaseID, a.Generation, nil); err != nil {
		t.Fatalf("owner Attach after busy claim = %v", err)
	}

	if err := m.Release(a.LeaseID, a.Generation, "pause"); err != nil {
		t.Fatal(err)
	}
	b := mustClaim(t, m, ClaimRequest{ListenerID: "dev-b"})
	if b.ListenerID != "dev-b" || b.Generation != 1 {
		t.Fatalf("claim after release = %+v", b)
	}
}

func TestListenerTakeoverReplacesOwner(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, a.LeaseID, a.Generation, Intent{Kind: "play", Version: 5, Source: IntentUser})
	aborts := 0
	mustAttachAbort(t, m, a.LeaseID, a.Generation, func() { aborts++ })

	b, err := m.Claim(ClaimRequest{ListenerID: "dev-b", Takeover: true})
	if err != nil {
		t.Fatal(err)
	}
	if aborts != 1 {
		t.Fatalf("old abort calls = %d", aborts)
	}
	if b.LeaseID == a.LeaseID || b.Generation != 1 || b.ListenerID != "dev-b" || b.State != ListenerActive || b.Resumed || b.RequiresExplicitPlay {
		t.Fatalf("takeover result = %+v", b)
	}
	snap := m.Snapshot()
	if snap.ListenerID != "dev-b" || snap.Intent.Version != 0 || snap.Intent.Kind != "" || snap.Intent.Source != IntentNone {
		t.Fatalf("takeover snapshot = %+v", snap)
	}
	if !hooks.hasEvent("takeover") {
		t.Fatal("missing takeover event")
	}
	if _, err := m.Attach(a.LeaseID, a.Generation, nil); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("old Attach after takeover = %v", err)
	}
}

func TestListenerTakeoverNeverAutoResumes(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)

	if _, err := m.Claim(ClaimRequest{ListenerID: "dev-b", Takeover: true}); err != nil {
		t.Fatal(err)
	}
	pauses, resumes := hooks.counts()
	if resumes != 0 {
		t.Fatalf("Resume calls after takeover = %d", resumes)
	}
	if pauses != 1 {
		t.Fatalf("Pause calls = %d", pauses)
	}
	wantState(t, m, ListenerActive)

	if _, err := m.Claim(ClaimRequest{ListenerID: "dev-a"}); !errors.Is(err, ErrListenerBusy) {
		t.Fatalf("old listener claim after takeover error = %v", err)
	}
}

func TestListenerGracePausesOnceThenExpires(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	detachedAt := clock.Now()
	m.Detach(res.LeaseID, res.Generation, att)

	snap := wantState(t, m, ListenerDisconnected)
	if !snap.DisconnectedAt.Equal(detachedAt) || !snap.RecoveryDeadline.Equal(detachedAt.Add(80*time.Millisecond)) {
		t.Fatalf("timestamps = %+v", snap)
	}

	clock.Advance(20 * time.Millisecond)
	snap = wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = false: %+v", snap)
	}
	pauses, _ := hooks.counts()
	if pauses != 1 || !hooks.hasEvent("paused") {
		t.Fatalf("pauses = %d, events = %+v", pauses, hooks.events)
	}

	clock.Advance(80 * time.Millisecond)
	snap = wantState(t, m, ListenerExpired)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = true after expiry: %+v", snap)
	}
	if pauses, _ = hooks.counts(); pauses != 1 {
		t.Fatalf("second Pause call = %d", pauses)
	}
	if !hooks.hasEvent("expired") {
		t.Fatal("missing expired event")
	}
}

func TestListenerGraceSkipsManualPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(5 * time.Millisecond)
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "pause", Version: 2, Source: IntentUser})
	snap := wantState(t, m, ListenerActive)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = true after manual pause: %+v", snap)
	}

	clock.Advance(40 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("Pause calls = %d, want 0", pauses)
	}
	wantState(t, m, ListenerActive)
}

func TestListenerGraceSkipsPausedPlayer(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(30 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("Pause calls with paused player = %d", pauses)
	}
	wantState(t, m, ListenerDisconnected)
}

func TestListenerGraceAllowsEmptyIntent(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(20 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 1 {
		t.Fatalf("Pause calls = %d, want 1", pauses)
	}
	snap := wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = false: %+v", snap)
	}
}

func TestListenerReattachWithinGraceCancelsPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(10 * time.Millisecond)
	mustAttach(t, m, res.LeaseID, res.Generation)
	snap := wantState(t, m, ListenerActive)
	if !snap.Held || snap.PausedByRecovery || !snap.RecoveryDeadline.IsZero() {
		t.Fatalf("snapshot after reattach = %+v", snap)
	}

	clock.Advance(40 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("stale grace timer paused: %d", pauses)
	}
	wantState(t, m, ListenerActive)
}

func TestListenerRecoveryDeadlineExpires(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(20 * time.Millisecond)
	wantState(t, m, ListenerDisconnected)
	clock.Advance(60 * time.Millisecond)
	snap := wantState(t, m, ListenerExpired)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery after deadline = true: %+v", snap)
	}
	if !hooks.hasEvent("expired") {
		t.Fatal("missing expired event")
	}
}

func TestListenerResumeGapEligibility(t *testing.T) {
	tests := []struct {
		name          string
		advance       time.Duration
		gapMs         int64
		wantResumable bool
		wantState     ListenerState
	}{
		{name: "immediate", gapMs: 0, wantResumable: true, wantState: ListenerInterrupted},
		{name: "gap at window", gapMs: 80, wantResumable: true, wantState: ListenerInterrupted},
		{name: "gap beyond window", gapMs: 81, wantResumable: false, wantState: ListenerInterrupted},
		{name: "unknown within window", advance: 30 * time.Millisecond, gapMs: -1, wantResumable: true, wantState: ListenerInterrupted},
		{name: "unknown after window", advance: 60 * time.Millisecond, gapMs: -1, wantResumable: false, wantState: ListenerExpired},
		{name: "zero after window", advance: 60 * time.Millisecond, gapMs: 0, wantResumable: false, wantState: ListenerExpired},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			clock := newFakeClock()
			hooks := &listenerHooks{}
			m, first := newInterrupted(t, clock, hooks)
			if tc.advance > 0 {
				clock.Advance(tc.advance)
			}

			res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: tc.gapMs})
			if err != nil {
				t.Fatal(err)
			}
			// Claim must never call Resume; it only reports eligibility.
			if res.Resumed {
				t.Fatalf("Claim reported Resumed: %+v", res)
			}
			if _, resumes := hooks.counts(); resumes != 0 {
				t.Fatalf("Claim called Resume %d times", resumes)
			}
			if res.Resumable != tc.wantResumable {
				t.Fatalf("Resumable = %v, want %v (result %+v)", res.Resumable, tc.wantResumable, res)
			}
			if res.State != tc.wantState {
				t.Fatalf("state = %q, want %q (result %+v)", res.State, tc.wantState, res)
			}

			if tc.wantState == ListenerExpired {
				if res.LeaseID == first.LeaseID || res.Generation != 1 || !res.RequiresExplicitPlay {
					t.Fatalf("expired claim did not issue a fresh expired lease: %+v", res)
				}
				wantState(t, m, ListenerExpired)
				return
			}

			snap := wantState(t, m, ListenerInterrupted)
			if !snap.PausedByRecovery {
				t.Fatalf("interrupted claim lost PausedByRecovery: %+v", snap)
			}
			if res.RequiresExplicitPlay == tc.wantResumable {
				t.Fatalf("RequiresExplicitPlay = %v, want %v", res.RequiresExplicitPlay, !tc.wantResumable)
			}

			// Attach is the only place that may resume.
			att := mustAttach(t, m, res.LeaseID, res.Generation)
			pauses, resumes := hooks.counts()
			if tc.wantResumable {
				if resumes != 1 || pauses != 1 {
					t.Fatalf("resumable attach hooks pauses=%d resumes=%d", pauses, resumes)
				}
				snap = wantState(t, m, ListenerActive)
				if snap.PausedByRecovery || !hooks.hasEvent("resumed") {
					t.Fatalf("snapshot after attach resume = %+v, resumedEvent=%v", snap, hooks.hasEvent("resumed"))
				}
				m.Detach(res.LeaseID, res.Generation, att)
				return
			}
			if resumes != 0 {
				t.Fatalf("non-resumable attach called Resume %d times", resumes)
			}
			wantState(t, m, ListenerInterrupted)
		})
	}
}

func TestListenerAttachResumeFailureAborts(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resumable || res.Resumed {
		t.Fatalf("claim before attach = %+v", res)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Claim called Resume %d times", resumes)
	}

	hooks.setErrors(nil, errors.New("spotify unavailable"))
	aborts := 0
	mustAttachAbort(t, m, res.LeaseID, res.Generation, func() { aborts++ })

	if aborts != 1 {
		t.Fatalf("abort calls = %d, want 1", aborts)
	}
	pauses, resumes := hooks.counts()
	if resumes != 1 || pauses != 2 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=2 resumes=1", pauses, resumes)
	}
	snap := wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery || !snap.Held || res.Generation != 2 {
		t.Fatalf("snapshot after failed attach resume = %+v (result %+v)", snap, res)
	}

	// The deadline must still bound the retry.
	clock.Advance(80 * time.Millisecond)
	wantState(t, m, ListenerExpired)

	hooks.setErrors(nil, nil)
	// An expired claim is a fresh lease, stays expired and never resumes.
	res2, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if res2.Resumed || res2.Resumable || res2.State != ListenerExpired || !res2.RequiresExplicitPlay {
		t.Fatalf("claim after expiry = %+v", res2)
	}
	if _, resumes := hooks.counts(); resumes != 1 {
		t.Fatalf("Resume after expiry = %d", resumes)
	}
}

func TestListenerManualPauseDuringInterruptedPreventsResume(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, first := newInterrupted(t, clock, hooks)

	mustIntent(t, m, first.LeaseID, first.Generation, Intent{Kind: "pause", Version: 2, Source: IntentUser})
	snap := wantState(t, m, ListenerActive)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery after manual pause = true: %+v", snap)
	}

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if res.Resumed || res.Resumable || !res.RequiresExplicitPlay {
		t.Fatalf("manual pause claim = %+v", res)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Resume calls = %d", resumes)
	}
	mustAttach(t, m, res.LeaseID, res.Generation)
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Attach resumed a manual pause: %d", resumes)
	}
}

func TestListenerClaimExpiredStartsFreshLease(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, first := newInterrupted(t, clock, hooks)
	clock.Advance(60 * time.Millisecond)
	wantState(t, m, ListenerExpired)

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if res.LeaseID == first.LeaseID || res.Generation != 1 || res.State != ListenerExpired ||
		res.Resumed || res.Resumable || !res.RequiresExplicitPlay {
		t.Fatalf("expired claim result = %+v", res)
	}
	snap := wantState(t, m, ListenerExpired)
	if snap.PausedByRecovery || snap.Intent.Kind != "play" || snap.Intent.Version != 1 {
		t.Fatalf("expired claim snapshot = %+v", snap)
	}

	// The explicit play intent is what moves the session back to active.
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 2, Source: IntentUser})
	snap = wantState(t, m, ListenerActive)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery after explicit play = true: %+v", snap)
	}
}

func TestListenerStaleDetachAfterTakeoverIgnored(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	att := mustAttach(t, m, a.LeaseID, a.Generation)
	b, err := m.Claim(ClaimRequest{ListenerID: "dev-b", Takeover: true})
	if err != nil {
		t.Fatal(err)
	}

	m.Detach(a.LeaseID, a.Generation, att)
	snap := m.Snapshot()
	if snap.LeaseID != b.LeaseID || snap.ListenerID != "dev-b" || snap.State != ListenerActive ||
		snap.Held || !snap.DisconnectedAt.IsZero() {
		t.Fatalf("stale detach changed takeover state: %+v", snap)
	}
}

func TestListenerStaleGraceAfterTakeoverIgnored(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, a.LeaseID, a.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, a.LeaseID, a.Generation)
	m.Detach(a.LeaseID, a.Generation, att)

	b, err := m.Claim(ClaimRequest{ListenerID: "dev-b", Takeover: true})
	if err != nil {
		t.Fatal(err)
	}
	// B attaches so it is a genuinely held listener; the stale grace timer from
	// A's superseded episode must not pause it.
	mustAttach(t, m, b.LeaseID, b.Generation)
	clock.Advance(100 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("stale grace timer paused: %d", pauses)
	}
	snap := wantState(t, m, ListenerActive)
	if !snap.Held {
		t.Fatalf("held listener lost after stale grace window: %+v", snap)
	}
}

func TestListenerStaleDetachAfterReleaseIgnored(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	att := mustAttach(t, m, a.LeaseID, a.Generation)
	if err := m.Release(a.LeaseID, a.Generation, "pause"); err != nil {
		t.Fatal(err)
	}

	m.Detach(a.LeaseID, a.Generation, att)
	snap := wantState(t, m, ListenerNone)
	if snap.Held || snap.LeaseID != "" || snap.Generation != 0 {
		t.Fatalf("stale detach after release = %+v", snap)
	}
}

func TestListenerIntentVersions(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 2, Source: IntentUser})

	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "play", Version: 2}); !errors.Is(err, ErrStaleIntent) {
		t.Fatalf("same version error = %v", err)
	}
	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "pause", Version: 1}); !errors.Is(err, ErrStaleIntent) {
		t.Fatalf("older version error = %v", err)
	}
	if err := m.SetIntent("nope", res.Generation, Intent{Kind: "play", Version: 3}); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("wrong lease error = %v", err)
	}

	// An empty kind is version bookkeeping only and preserves the intent kind.
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Version: 3})
	snap := m.Snapshot()
	if snap.Intent.Kind != "play" || snap.Intent.Version != 3 {
		t.Fatalf("version-only intent = %+v", snap.Intent)
	}
}

func TestListenerRecoveryIntentRequiresPausedByRecovery(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "play", Version: 2, Source: IntentRecovery}); !errors.Is(err, ErrStaleIntent) {
		t.Fatalf("recovery play without pause error = %v", err)
	}

	m.SetPlayerState(true)
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 3, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)
	clock.Advance(20 * time.Millisecond)
	wantState(t, m, ListenerInterrupted)

	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 4, Source: IntentRecovery})
	snap := wantState(t, m, ListenerActive)
	if snap.PausedByRecovery || snap.Intent.Version != 4 || snap.Intent.Source != IntentRecovery {
		t.Fatalf("after recovery intent = %+v", snap)
	}
	if !hooks.hasEvent("resumed") {
		t.Fatal("missing resumed event")
	}
}

func TestListenerReleaseClearsOwnership(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	aborts := 0
	mustAttachAbort(t, m, res.LeaseID, res.Generation, func() { aborts++ })
	if err := m.Release(res.LeaseID, res.Generation, "pagehide"); err != nil {
		t.Fatal(err)
	}
	if aborts != 1 {
		t.Fatalf("abort calls = %d", aborts)
	}
	snap := wantState(t, m, ListenerNone)
	if snap.Held || snap.LeaseID != "" || snap.ListenerID != "" || snap.Generation != 0 ||
		snap.Intent.Version != 0 || snap.Intent.Source != IntentNone || snap.PausedByRecovery {
		t.Fatalf("snapshot after release = %+v", snap)
	}
	if !hooks.hasEvent("released") {
		t.Fatal("missing released event")
	}
	if _, err := m.Attach(res.LeaseID, res.Generation, nil); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("stale attach after release = %v", err)
	}
	if err := m.Release(res.LeaseID, res.Generation, "pause"); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("double release error = %v", err)
	}
}

// Closing the tab (pagehide beacon) or signing out must not leave Spotify
// playing with no listener. A release with a playing session pauses once; a
// deliberate pause intent never causes another Pause.
func TestListenerReleasePausesPlayingSession(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustAttachAbort(t, m, res.LeaseID, res.Generation, func() {})
	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser}); err != nil {
		t.Fatal(err)
	}
	m.SetPlayerState(true)
	if err := m.Release(res.LeaseID, res.Generation, "pagehide"); err != nil {
		t.Fatal(err)
	}
	if got := (func() int { p, _ := hooks.counts(); return p })(); got != 1 {
		t.Fatalf("release pauses = %d, want 1", got)
	}

	// A second device with an explicit pause intent must not be paused again.
	res = mustClaim(t, m, ClaimRequest{ListenerID: "dev-b", Takeover: true})
	mustAttachAbort(t, m, res.LeaseID, res.Generation, func() {})
	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "pause", Version: 1, Source: IntentUser}); err != nil {
		t.Fatal(err)
	}
	m.SetPlayerState(true)
	if err := m.Release(res.LeaseID, res.Generation, "pagehide"); err != nil {
		t.Fatal(err)
	}
	if got := (func() int { p, _ := hooks.counts(); return p })(); got != 1 {
		t.Fatalf("explicit-pause release paused again: %d", got)
	}
}

// N3: a release pause that races a new owner must not resume when the new
// owner has already issued an explicit pause.
func TestListenerReleasePauseDoesNotOverrideNewPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustAttachAbort(t, m, res.LeaseID, res.Generation, func() {})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	m.SetPlayerState(true)

	started, release := hooks.blockPause()
	releaseDone := make(chan error, 1)
	go func() { releaseDone <- m.Release(res.LeaseID, res.Generation, "pagehide") }()
	<-started

	next, err := m.Claim(ClaimRequest{ListenerID: "dev-b", Takeover: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := m.SetIntent(next.LeaseID, next.Generation, Intent{Kind: "pause", Version: 1, Source: IntentUser}); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-releaseDone; err != nil {
		t.Fatal(err)
	}

	pauses, resumes := hooks.counts()
	if pauses != 1 || resumes != 0 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=1 resumes=0", pauses, resumes)
	}
	final := m.Snapshot()
	if final.ListenerID != "dev-b" || final.Intent.Kind != "pause" {
		t.Fatalf("final snapshot = %+v", final)
	}
}

func TestListenerCloseStopsTimers(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := NewManager(ManagerConfig{
		Grace:          20 * time.Millisecond,
		RecoveryWindow: 80 * time.Millisecond,
		Logger:         testLogger(),
		Now:            clock.Now,
		AfterFunc:      clock.AfterFunc,
		Pause:          hooks.Pause,
		Resume:         hooks.Resume,
		OnEvent:        hooks.OnEvent,
	})

	m.SetPlayerState(true)
	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	m.Close()
	m.Close()
	clock.Advance(100 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("Pause after Close = %d", pauses)
	}
	if snap := m.Snapshot(); snap.State != ListenerDisconnected || snap.Held {
		t.Fatalf("snapshot after Close = %+v", snap)
	}
	if _, err := m.Attach(res.LeaseID, res.Generation, nil); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("Attach after Close = %v", err)
	}
}

func TestListenerDeadlineBeforeGraceWins(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := NewManager(ManagerConfig{
		Grace:          100 * time.Millisecond,
		RecoveryWindow: 30 * time.Millisecond,
		Logger:         testLogger(),
		Now:            clock.Now,
		AfterFunc:      clock.AfterFunc,
		Pause:          hooks.Pause,
		Resume:         hooks.Resume,
		OnEvent:        hooks.OnEvent,
	})
	t.Cleanup(m.Close)

	m.SetPlayerState(true)
	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(30 * time.Millisecond)
	snap := wantState(t, m, ListenerExpired)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery after deadline = true: %+v", snap)
	}
	clock.Advance(70 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("grace paused after expiry: %d", pauses)
	}
	wantState(t, m, ListenerExpired)
}

func TestListenerConcurrentAccess(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)
	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				_ = m.Snapshot()
				m.SetPlayerState(j%2 == 0)
				claim, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: int64(j % 100)})
				if err != nil {
					continue
				}
				snap := m.Snapshot()
				att, aerr := m.Attach(snap.LeaseID, snap.Generation, func() {})
				if aerr != nil {
					continue
				}
				_ = m.SetIntent(snap.LeaseID, snap.Generation, Intent{
					Kind:    "play",
					Version: uint64(worker*1000 + j + 2),
					Source:  IntentUser,
				})
				m.Detach(snap.LeaseID, snap.Generation, att)
				_ = m.Release(claim.LeaseID, claim.Generation, "concurrent")
			}
		}(i)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 400; i++ {
			clock.Advance(time.Millisecond)
		}
	}()
	wg.Wait()

	// Whatever the interleaving, the manager must still return a coherent
	// snapshot and accept a new claim.
	_ = m.Snapshot()
	if _, err := m.Claim(ClaimRequest{ListenerID: "dev-race"}); err != nil && !errors.Is(err, ErrListenerBusy) {
		t.Fatalf("final Claim error = %v", err)
	}
}

// F1: only the newest attachment token may detach the held stream.
func TestListenerAttachmentIdentity(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})

	aborts := 0
	att1 := mustAttachAbort(t, m, res.LeaseID, res.Generation, func() { aborts++ })
	att2, err := m.Attach(res.LeaseID, res.Generation, func() {})
	if err != nil {
		t.Fatal(err)
	}
	if att1 == att2 || att1 == 0 || att2 == 0 {
		t.Fatalf("tokens = %d, %d", att1, att2)
	}
	if aborts != 1 {
		t.Fatalf("replaced attachment abort calls = %d", aborts)
	}
	snap := m.Snapshot()
	if snap.State != ListenerActive || !snap.Held {
		t.Fatalf("snapshot after replace = %+v", snap)
	}

	// The replaced handler must not be able to detach its replacement.
	m.Detach(res.LeaseID, res.Generation, att1)
	snap = m.Snapshot()
	if snap.State != ListenerActive || !snap.Held || !snap.DisconnectedAt.IsZero() {
		t.Fatalf("stale token detached live stream: %+v", snap)
	}
	clock.Advance(40 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("stale token armed grace: %d", pauses)
	}

	// The current token still works.
	m.Detach(res.LeaseID, res.Generation, att2)
	snap = wantState(t, m, ListenerDisconnected)
	if snap.Held {
		t.Fatalf("current token did not detach: %+v", snap)
	}
	clock.Advance(20 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 1 {
		t.Fatalf("grace after current detach = %d", pauses)
	}
	wantState(t, m, ListenerInterrupted)
}

// F1/F12: a stream that never started can be released without arming recovery.
func TestListenerDetachWithoutRecovery(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)

	// A wrong token is ignored.
	m.DetachWithoutRecovery(res.LeaseID, res.Generation, att+1)
	if snap := m.Snapshot(); !snap.Held {
		t.Fatalf("wrong token released attachment: %+v", snap)
	}

	m.DetachWithoutRecovery(res.LeaseID, res.Generation, att)
	snap := wantState(t, m, ListenerActive)
	if snap.Held || hooks.hasEvent("detached") {
		t.Fatalf("snapshot/events after skipped detach = %+v, detached=%v", snap, hooks.hasEvent("detached"))
	}
	// Past the grace period but still inside the recovery window: a failed
	// stream must not arm grace auto-pause, but the active unheld lease is
	// bounded by the abandonment deadline.
	clock.Advance(40 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("skipped detach armed grace: %d", pauses)
	}
	wantState(t, m, ListenerActive)

	// A token from a replaced attachment is still stale.
	newAtt := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)
	if snap := m.Snapshot(); !snap.Held {
		t.Fatalf("stale token detached after reattach: %+v", snap)
	}
	m.Detach(res.LeaseID, res.Generation, newAtt)
	wantState(t, m, ListenerDisconnected)
}

// A resumable claim just before the deadline grants a short attach grace: an
// Attach after the deadline tick must still resume.
func TestListenerAttachGraceResumesAfterDeadlineTick(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)

	clock.Advance(50 * time.Millisecond) // 10ms before the 80ms deadline
	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resumable || res.Resumed {
		t.Fatalf("claim before deadline = %+v", res)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Claim called Resume %d times", resumes)
	}

	clock.Advance(15 * time.Millisecond) // past the deadline tick
	wantState(t, m, ListenerExpired)

	mustAttach(t, m, res.LeaseID, res.Generation)
	pauses, resumes := hooks.counts()
	if resumes != 1 || pauses != 1 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=1 resumes=1", pauses, resumes)
	}
	snap := wantState(t, m, ListenerActive)
	if !snap.Held || snap.PausedByRecovery || !snap.RecoveryDeadline.IsZero() {
		t.Fatalf("snapshot after late attach resume = %+v", snap)
	}
	if !hooks.hasEvent("resumed") {
		t.Fatal("missing resumed event")
	}
}

// The attach grace is bounded: after 2s the attachment is refused and aborted
// rather than resuming or serving silence.
func TestListenerAttachGraceExpires(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)

	clock.Advance(50 * time.Millisecond)
	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resumable {
		t.Fatalf("claim not resumable: %+v", res)
	}

	clock.Advance(15 * time.Millisecond)   // deadline tick (still inside the attach grace)
	clock.Advance(2100 * time.Millisecond) // beyond the 2s attach grace
	wantState(t, m, ListenerExpired)

	aborts := 0
	mustAttachAbort(t, m, res.LeaseID, res.Generation, func() { aborts++ })
	if aborts != 1 {
		t.Fatalf("abort calls = %d, want 1", aborts)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Resume calls after attach grace = %d", resumes)
	}
	wantState(t, m, ListenerExpired)
}

// The attach grace widens only the Attach moment; it must never move the
// client-visible recovery deadline.
func TestListenerAttachGraceDoesNotExtendDeadline(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)
	deadline := m.Snapshot().RecoveryDeadline
	if deadline.IsZero() {
		t.Fatal("episode has no deadline")
	}

	clock.Advance(50 * time.Millisecond)
	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if snap := m.Snapshot(); !snap.RecoveryDeadline.Equal(deadline) {
		t.Fatalf("claim moved deadline: %s -> %s", deadline, snap.RecoveryDeadline)
	}

	// A failed resume keeps the episode and must keep the same deadline.
	hooks.setErrors(nil, errors.New("resume unavailable"))
	mustAttach(t, m, res.LeaseID, res.Generation)
	snap := wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery || !snap.RecoveryDeadline.Equal(deadline) {
		t.Fatalf("attach changed episode deadline: %+v", snap)
	}
}

// Claim only reports resumability; Attach performs the actual resume.
func TestListenerAttachResumesAndPromotes(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resumable || res.Resumed || res.State != ListenerInterrupted || res.RequiresExplicitPlay {
		t.Fatalf("claim before attach = %+v", res)
	}

	att := mustAttach(t, m, res.LeaseID, res.Generation)
	pauses, resumes := hooks.counts()
	if resumes != 1 || pauses != 1 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=1 resumes=1", pauses, resumes)
	}
	snap := wantState(t, m, ListenerActive)
	if !snap.Held || snap.PausedByRecovery || !snap.RecoveryDeadline.IsZero() {
		t.Fatalf("snapshot after attach resume = %+v", snap)
	}
	if !hooks.hasEvent("resumed") {
		t.Fatal("missing resumed event")
	}

	// A normal detach after a successful resume starts a fresh disconnect
	// episode; the old recovery deadline must not leak into it.
	m.Detach(res.LeaseID, res.Generation, att)
	wantState(t, m, ListenerDisconnected)
}

// Claim must not resume by itself while /stream is still failing.
func TestListenerClaimDoesNotResumeBeforeAttach(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)
	episodeDeadline := m.Snapshot().RecoveryDeadline

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resumable || res.Resumed || res.State != ListenerInterrupted {
		t.Fatalf("claim before attach = %+v", res)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Claim called Resume %d times", resumes)
	}
	if snap := m.Snapshot(); !snap.RecoveryDeadline.Equal(episodeDeadline) {
		t.Fatalf("claim moved deadline: %s -> %s", episodeDeadline, snap.RecoveryDeadline)
	}

	// Attach resumes, but the stream then reports that it never started.
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	if _, resumes := hooks.counts(); resumes != 1 {
		t.Fatalf("Attach Resume calls = %d", resumes)
	}
	m.DetachWithoutRecovery(res.LeaseID, res.Generation, att)

	snap := wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery || !snap.RecoveryDeadline.Equal(episodeDeadline) {
		t.Fatalf("failed attach did not restore the episode: %+v", snap)
	}
	if pauses, resumes := hooks.counts(); pauses != 2 || resumes != 1 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=2 resumes=1", pauses, resumes)
	}
}

// A claim on an episode that Attach must not resume has to say so explicitly.
func TestListenerClaimNotResumableRequiresExplicitPlay(t *testing.T) {
	t.Run("gap beyond window", func(t *testing.T) {
		clock := newFakeClock()
		hooks := &listenerHooks{}
		m, _ := newInterrupted(t, clock, hooks)
		res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 81})
		if err != nil {
			t.Fatal(err)
		}
		if res.Resumable || !res.RequiresExplicitPlay || res.State != ListenerInterrupted {
			t.Fatalf("gap-beyond claim = %+v", res)
		}
		if _, resumes := hooks.counts(); resumes != 0 {
			t.Fatalf("Resume calls = %d", resumes)
		}
	})

	t.Run("manual pause", func(t *testing.T) {
		clock := newFakeClock()
		hooks := &listenerHooks{}
		m, first := newInterrupted(t, clock, hooks)
		mustIntent(t, m, first.LeaseID, first.Generation, Intent{Kind: "pause", Version: 2, Source: IntentUser})

		res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
		if err != nil {
			t.Fatal(err)
		}
		if res.Resumable || !res.RequiresExplicitPlay {
			t.Fatalf("manual-pause claim = %+v", res)
		}
		mustAttach(t, m, res.LeaseID, res.Generation)
		if _, resumes := hooks.counts(); resumes != 0 {
			t.Fatalf("Attach resumed a manual pause: %d", resumes)
		}
	})
}

// A manual pause landing during Attach's Resume must be compensated with Pause
// and the just-attached stream aborted (it would otherwise serve silence).
func TestListenerAttachResumePauseCompensation(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resumable {
		t.Fatalf("claim not resumable: %+v", res)
	}
	started, release := hooks.blockResume()

	aborts := 0
	done := make(chan struct{})
	go func() {
		_, _ = m.Attach(res.LeaseID, res.Generation, func() { aborts++ })
		close(done)
	}()

	<-started
	snap := m.Snapshot()
	if snap.State != ListenerInterrupted || !snap.Held {
		t.Fatalf("snapshot during attach resume = %+v", snap)
	}
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "pause", Version: 2, Source: IntentUser})
	close(release)
	<-done

	if aborts != 1 {
		t.Fatalf("abort calls = %d, want 1", aborts)
	}
	pauses, resumes := hooks.counts()
	if resumes != 1 || pauses != 2 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=2 resumes=1", pauses, resumes)
	}
	final := m.Snapshot()
	if final.State != ListenerActive || final.Intent.Kind != "pause" || final.Intent.Version != 2 || final.PausedByRecovery {
		t.Fatalf("final snapshot = %+v", final)
	}
}

// F2: a new attachment landing during the slow Pause must be compensated with
// Resume; the listener must not be left paused under an active stream.
func TestListenerResumeCompensationOnAttachDuringPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	started, release := hooks.blockPause()
	advanceDone := make(chan struct{})
	go func() {
		clock.Advance(20 * time.Millisecond)
		close(advanceDone)
	}()
	<-started

	newAtt, err := m.Attach(res.LeaseID, res.Generation, nil)
	if err != nil {
		t.Fatal(err)
	}
	snap := m.Snapshot()
	if snap.State != ListenerActive || !snap.Held {
		t.Fatalf("snapshot during slow pause = %+v", snap)
	}
	close(release)
	<-advanceDone

	pauses, resumes := hooks.counts()
	if pauses != 1 || resumes != 1 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=1 resumes=1", pauses, resumes)
	}
	final := m.Snapshot()
	if final.State != ListenerActive || !final.Held || final.PausedByRecovery || hooks.hasEvent("paused") {
		t.Fatalf("final snapshot/event = %+v, pausedEvent=%v", final, hooks.hasEvent("paused"))
	}
	m.Detach(res.LeaseID, res.Generation, newAtt)
}

// N2: an explicit pause that lands during the slow automatic Pause must not be
// overridden by the compensation Resume, even if a stream reattached meanwhile.
func TestListenerManualPauseDuringPauseHookWins(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	started, release := hooks.blockPause()
	advanceDone := make(chan struct{})
	go func() {
		clock.Advance(20 * time.Millisecond)
		close(advanceDone)
	}()
	<-started

	if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "pause", Version: 2, Source: IntentUser}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Attach(res.LeaseID, res.Generation, nil); err != nil {
		t.Fatal(err)
	}
	close(release)
	<-advanceDone

	pauses, resumes := hooks.counts()
	if pauses != 1 || resumes != 0 {
		t.Fatalf("hooks pauses=%d resumes=%d, want pauses=1 resumes=0", pauses, resumes)
	}
	final := m.Snapshot()
	if final.Intent.Kind != "pause" || final.Intent.Version != 2 || final.PausedByRecovery {
		t.Fatalf("final snapshot = %+v", final)
	}
}

// F4: a live read that reports paused aborts the automatic pause even when the
// cached poller value says playing.
func TestListenerLivePlayerStateSkipsPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	hooks.setLivePlayer(func(context.Context) (bool, error) { return false, nil })
	m := newListenerManagerWithPlayerHook(t, clock, hooks, true)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(20 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("Pause calls with live paused state = %d", pauses)
	}
	snap := wantState(t, m, ListenerDisconnected)
	if snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = true after skipped pause: %+v", snap)
	}
}

// F4: the live read is authoritative and enables the pause even when the cached
// poller value is stale (false).
func TestListenerLivePlayerStateConfirmsPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	hooks.setLivePlayer(func(context.Context) (bool, error) { return true, nil })
	m := newListenerManagerWithPlayerHook(t, clock, hooks, true)
	m.SetPlayerState(false)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(20 * time.Millisecond)
	if pauses, _ := hooks.counts(); pauses != 1 {
		t.Fatalf("Pause calls with live playing state = %d", pauses)
	}
	snap := wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = false after confirmed pause: %+v", snap)
	}
}

// F15: expiry does not transfer ownership; a different listener still needs
// takeover.
func TestListenerExpiredLeaseClaimableByOthers(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, first := newInterrupted(t, clock, hooks)
	clock.Advance(60 * time.Millisecond)
	wantState(t, m, ListenerExpired)

	same, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if same.LeaseID == first.LeaseID || same.State != ListenerExpired || !same.RequiresExplicitPlay || same.Resumed {
		t.Fatalf("expired same-listener claim = %+v", same)
	}

	res, err := m.Claim(ClaimRequest{ListenerID: "dev-b"})
	if err != nil {
		t.Fatalf("other listener claim on expired lease: %v", err)
	}
	if res.ListenerID != "dev-b" || res.State != ListenerActive || res.RequiresExplicitPlay || res.Resumed {
		t.Fatalf("expired lease claim result = %+v", res)
	}
	if res.LeaseID == same.LeaseID {
		t.Fatal("expired lease was not replaced")
	}

	b, err := m.Claim(ClaimRequest{ListenerID: "dev-c", Takeover: true})
	if err != nil {
		t.Fatal(err)
	}
	if b.ListenerID != "dev-c" || b.State != ListenerActive || b.RequiresExplicitPlay {
		t.Fatalf("takeover after expiry = %+v", b)
	}
}

// Claim during the grace period is only an intent to attach: it must keep the
// disconnect episode alive so the original 5 s grace still pauses the player.
func TestListenerClaimDuringGraceKeepsPauseTimer(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	detachedAt := clock.Now()
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(5 * time.Millisecond)
	claim, err := m.Claim(ClaimRequest{ListenerID: "dev-a"})
	if err != nil {
		t.Fatal(err)
	}
	if claim.Generation != res.Generation+1 || claim.State != ListenerDisconnected {
		t.Fatalf("claim during grace = %+v", claim)
	}
	snap := wantState(t, m, ListenerDisconnected)
	if !snap.DisconnectedAt.Equal(detachedAt) || !snap.RecoveryDeadline.Equal(detachedAt.Add(80*time.Millisecond)) {
		t.Fatalf("episode timestamps moved: %+v", snap)
	}

	clock.Advance(15 * time.Millisecond) // the original detachedAt+Grace
	pauses, _ := hooks.counts()
	if pauses != 1 {
		t.Fatalf("Pause calls = %d, want 1", pauses)
	}
	snap = wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = false: %+v", snap)
	}
}

// A failed /stream (Attach then DetachWithoutRecovery) must not drop the
// episode; the original grace timer still has to pause the player.
func TestListenerClaimAndFailedAttachStillPauses(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	detachedAt := clock.Now()
	m.Detach(res.LeaseID, res.Generation, att)

	clock.Advance(5 * time.Millisecond)
	claim, err := m.Claim(ClaimRequest{ListenerID: "dev-a"})
	if err != nil {
		t.Fatal(err)
	}
	failedAtt := mustAttach(t, m, claim.LeaseID, claim.Generation)
	if snap := m.Snapshot(); snap.State != ListenerActive || !snap.Held {
		t.Fatalf("attach during grace did not promote: %+v", snap)
	}
	m.DetachWithoutRecovery(claim.LeaseID, claim.Generation, failedAtt)

	snap := wantState(t, m, ListenerDisconnected)
	if !snap.DisconnectedAt.Equal(detachedAt) || !snap.RecoveryDeadline.Equal(detachedAt.Add(80*time.Millisecond)) {
		t.Fatalf("failed attach restored the wrong episode: %+v", snap)
	}
	clock.Advance(15 * time.Millisecond)
	pauses, _ := hooks.counts()
	if pauses != 1 {
		t.Fatalf("Pause calls = %d, want 1", pauses)
	}
	snap = wantState(t, m, ListenerInterrupted)
	if !snap.PausedByRecovery {
		t.Fatalf("PausedByRecovery = false: %+v", snap)
	}
}

func TestListenerClaimDuringGraceDoesNotExtendDeadline(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, res.LeaseID, res.Generation)
	m.Detach(res.LeaseID, res.Generation, att)
	deadline := m.Snapshot().RecoveryDeadline

	for i, advance := range []time.Duration{time.Millisecond, time.Millisecond} {
		clock.Advance(advance)
		claim, err := m.Claim(ClaimRequest{ListenerID: "dev-a"})
		if err != nil {
			t.Fatal(err)
		}
		if claim.State != ListenerDisconnected {
			t.Fatalf("claim %d state = %q", i, claim.State)
		}
		snap := wantState(t, m, ListenerDisconnected)
		if !snap.RecoveryDeadline.Equal(deadline) {
			t.Fatalf("claim %d moved deadline: %s -> %s", i, deadline, snap.RecoveryDeadline)
		}
	}

	clock.Advance(78 * time.Millisecond) // reach the original detachedAt+window
	wantState(t, m, ListenerExpired)
	if pauses, _ := hooks.counts(); pauses != 0 {
		t.Fatalf("Pause calls = %d with a paused player", pauses)
	}
}

func TestListenerClaimDuringInterruptedReArmsDeadline(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)
	deadline := m.Snapshot().RecoveryDeadline

	clock.Advance(10 * time.Millisecond)
	claim, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 81})
	if err != nil {
		t.Fatal(err)
	}
	if claim.State != ListenerInterrupted || claim.Resumed || claim.Resumable || !claim.RequiresExplicitPlay {
		t.Fatalf("non-resumable interrupted claim = %+v", claim)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Resume calls = %d", resumes)
	}
	snap := m.Snapshot()
	if !snap.PausedByRecovery || !snap.RecoveryDeadline.Equal(deadline) {
		t.Fatalf("interrupted claim changed episode: %+v", snap)
	}

	clock.Advance(50 * time.Millisecond) // reach the original deadline
	wantState(t, m, ListenerExpired)
}

// F14: attach/detach cycles during a recovery pause must not extend the
// original deadline. The episode is made non-resumable so Attach does not end
// it by resuming.
func TestListenerRecoveryDeadlineNotExtended(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m, _ := newInterrupted(t, clock, hooks)
	episodeDeadline := m.Snapshot().RecoveryDeadline
	if episodeDeadline.IsZero() {
		t.Fatal("interrupted episode has no deadline")
	}

	claim, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 81})
	if err != nil {
		t.Fatal(err)
	}
	if claim.Resumable || claim.State != ListenerInterrupted {
		t.Fatalf("claim for non-resumable episode = %+v", claim)
	}
	if snap := m.Snapshot(); !snap.RecoveryDeadline.Equal(episodeDeadline) {
		t.Fatalf("claim changed deadline: %s -> %s", episodeDeadline, snap.RecoveryDeadline)
	}

	for i := 0; i < 2; i++ {
		att := mustAttach(t, m, claim.LeaseID, claim.Generation)
		snap := wantState(t, m, ListenerInterrupted)
		if !snap.RecoveryDeadline.Equal(episodeDeadline) {
			t.Fatalf("attach %d changed deadline: %s -> %s", i, episodeDeadline, snap.RecoveryDeadline)
		}
		m.Detach(claim.LeaseID, claim.Generation, att)
		snap = wantState(t, m, ListenerInterrupted)
		if !snap.RecoveryDeadline.Equal(episodeDeadline) {
			t.Fatalf("detach %d changed deadline: %s -> %s", i, episodeDeadline, snap.RecoveryDeadline)
		}
		clock.Advance(10 * time.Millisecond)
	}

	clock.Advance(50 * time.Millisecond)
	wantState(t, m, ListenerExpired)
}

// F6: authenticated control devices without a lease can order intents.
func TestListenerExternalIntent(t *testing.T) {
	t.Run("no lease is a no-op", func(t *testing.T) {
		clock := newFakeClock()
		hooks := &listenerHooks{}
		m := newListenerManager(t, clock, hooks)
		in, err := m.SetExternalIntent("pause")
		if err != nil || in != (Intent{}) {
			t.Fatalf("SetExternalIntent without lease = %+v, %v", in, err)
		}
		wantState(t, m, ListenerNone)
	})

	t.Run("bumps version and orders clients", func(t *testing.T) {
		clock := newFakeClock()
		hooks := &listenerHooks{}
		m := newListenerManager(t, clock, hooks)
		res := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
		mustIntent(t, m, res.LeaseID, res.Generation, Intent{Kind: "play", Version: 5, Source: IntentUser})

		in, err := m.SetExternalIntent("pause")
		if err != nil {
			t.Fatal(err)
		}
		if in.Version != 6 || in.Kind != "pause" || in.Source != IntentUser {
			t.Fatalf("external pause intent = %+v", in)
		}
		if snap := m.Snapshot(); snap.State != ListenerActive || snap.Intent.Version != 6 {
			t.Fatalf("snapshot after external pause = %+v", snap)
		}
		if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "play", Version: 6}); !errors.Is(err, ErrStaleIntent) {
			t.Fatalf("client version 6 error = %v", err)
		}
		if err := m.SetIntent(res.LeaseID, res.Generation, Intent{Kind: "play", Version: 5}); !errors.Is(err, ErrStaleIntent) {
			t.Fatalf("client version 5 error = %v", err)
		}

		next, err := m.SetExternalIntent("play")
		if err != nil {
			t.Fatal(err)
		}
		if next.Version != 7 || next.Kind != "play" || next.Source != IntentUser {
			t.Fatalf("external play intent = %+v", next)
		}
		if _, err := m.SetExternalIntent("seek"); err == nil {
			t.Fatal("invalid external intent kind was accepted")
		}
	})

	t.Run("pause cancels recovery", func(t *testing.T) {
		clock := newFakeClock()
		hooks := &listenerHooks{}
		m, first := newInterrupted(t, clock, hooks)

		in, err := m.SetExternalIntent("pause")
		if err != nil {
			t.Fatal(err)
		}
		if in.Version != 2 || in.Kind != "pause" {
			t.Fatalf("external pause during recovery = %+v", in)
		}
		snap := wantState(t, m, ListenerActive)
		if snap.PausedByRecovery {
			t.Fatalf("PausedByRecovery after external pause = true: %+v", snap)
		}
		res, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
		if err != nil {
			t.Fatal(err)
		}
		if res.Resumed {
			t.Fatalf("external pause resumed: %+v", res)
		}
		if _, resumes := hooks.counts(); resumes != 0 {
			t.Fatalf("Resume calls = %d", resumes)
		}
		_ = first
	})

	t.Run("play clears expiry", func(t *testing.T) {
		clock := newFakeClock()
		hooks := &listenerHooks{}
		m, _ := newInterrupted(t, clock, hooks)
		clock.Advance(60 * time.Millisecond)
		wantState(t, m, ListenerExpired)

		in, err := m.SetExternalIntent("play")
		if err != nil {
			t.Fatal(err)
		}
		if in.Kind != "play" {
			t.Fatalf("external play intent = %+v", in)
		}
		snap := wantState(t, m, ListenerActive)
		if snap.PausedByRecovery {
			t.Fatalf("PausedByRecovery after external play = true: %+v", snap)
		}
	})
}

// A claim that never attaches a stream is an abandoned unheld lease. It must
// expire after the recovery window so another listener can claim instead of
// receiving 409 listener busy forever. Genuinely held streams and all explicit
// takeover protections are unchanged.
func TestListenerUnheldClaimExpiresAndAllowsOtherListener(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	first := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	if snap := m.Snapshot(); snap.State != ListenerActive || snap.Held {
		t.Fatalf("fresh claim snapshot = %+v", snap)
	}
	if _, err := m.Claim(ClaimRequest{ListenerID: "dev-b"}); !errors.Is(err, ErrListenerBusy) {
		t.Fatalf("other listener claim before deadline error = %v, want busy", err)
	}

	clock.Advance(80 * time.Millisecond)
	snap := wantState(t, m, ListenerExpired)
	if snap.Held || snap.PausedByRecovery || snap.Intent.Kind != "" {
		t.Fatalf("expired unheld snapshot = %+v", snap)
	}
	if !hooks.hasEvent("expired") {
		t.Fatal("missing expired event for abandoned claim")
	}
	if pauses, resumes := hooks.counts(); pauses != 0 || resumes != 0 {
		t.Fatalf("unexpected hooks pauses=%d resumes=%d", pauses, resumes)
	}

	// Generation proof still applies: the timed-out lease cannot attach late.
	if _, err := m.Attach(first.LeaseID, first.Generation, nil); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("late Attach after unheld expiry error = %v, want superseded", err)
	}

	second, err := m.Claim(ClaimRequest{ListenerID: "dev-b"})
	if err != nil {
		t.Fatalf("other listener claim after unheld expiry: %v", err)
	}
	if second.ListenerID != "dev-b" || second.LeaseID == first.LeaseID ||
		second.Generation != 1 || second.State != ListenerActive {
		t.Fatalf("claim after abandoned lease = %+v (first %+v)", second, first)
	}
}

func TestListenerHeldClaimDoesNotExpireAndRequiresTakeover(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	aborts := 0
	mustAttachAbort(t, m, a.LeaseID, a.Generation, func() { aborts++ })

	// Far beyond the claim/recovery window: a held stream stays owned.
	clock.Advance(10 * 80 * time.Millisecond)
	snap := wantState(t, m, ListenerActive)
	if !snap.Held || snap.LeaseID != a.LeaseID || snap.Generation != a.Generation {
		t.Fatalf("held listener expired or changed: %+v", snap)
	}
	res, err := m.Claim(ClaimRequest{ListenerID: "dev-b"})
	if !errors.Is(err, ErrListenerBusy) || res.ListenerID != "dev-a" || res.State != ListenerActive {
		t.Fatalf("busy claim against held listener = %+v, %v", res, err)
	}
	if aborts != 0 {
		t.Fatalf("busy claim aborted held listener %d times", aborts)
	}

	b, err := m.Claim(ClaimRequest{ListenerID: "dev-b", Takeover: true})
	if err != nil {
		t.Fatalf("explicit takeover: %v", err)
	}
	if aborts != 1 || b.ListenerID != "dev-b" || b.State != ListenerActive {
		t.Fatalf("takeover result = %+v, aborts=%d", b, aborts)
	}
	if _, err := m.Attach(a.LeaseID, a.Generation, nil); !errors.Is(err, ErrListenerSuperseded) {
		t.Fatalf("old Attach after takeover = %v", err)
	}
}

// A pause intent that lands after the stream detached (or before a stream ever
// attached) must not leave an active unheld lease forever. The pause intent is
// preserved, no automatic resume occurs, and the lease still expires.
func TestListenerUnheldPauseIntentExpiresWithoutAutoResume(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, a.LeaseID, a.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, a.LeaseID, a.Generation)
	m.Detach(a.LeaseID, a.Generation, att)
	mustIntent(t, m, a.LeaseID, a.Generation, Intent{Kind: "pause", Version: 2, Source: IntentUser})
	snap := wantState(t, m, ListenerActive)
	if snap.Held || snap.PausedByRecovery {
		t.Fatalf("paused unheld snapshot = %+v", snap)
	}

	clock.Advance(80 * time.Millisecond)
	snap = wantState(t, m, ListenerExpired)
	if snap.Intent.Kind != "pause" || snap.Intent.Version != 2 {
		t.Fatalf("pause intent was lost on unheld expiry: %+v", snap.Intent)
	}
	pauses, resumes := hooks.counts()
	if pauses != 0 || resumes != 0 {
		t.Fatalf("hooks pauses=%d resumes=%d, want no pause or resume after manual pause", pauses, resumes)
	}

	// Same-listener recovery keeps requiresExplicitPlay and never resumes.
	same, err := m.Claim(ClaimRequest{ListenerID: "dev-a", GapMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if !same.RequiresExplicitPlay || same.Resumable || same.State != ListenerExpired {
		t.Fatalf("same-listener claim after pause expiry = %+v", same)
	}
	if _, resumes := hooks.counts(); resumes != 0 {
		t.Fatalf("Resume calls after pause expiry = %d", resumes)
	}

	// A different listener may take the vacant expired lease without takeover.
	b, err := m.Claim(ClaimRequest{ListenerID: "dev-b"})
	if err != nil {
		t.Fatalf("other listener claim after pause expiry: %v", err)
	}
	if b.ListenerID != "dev-b" || b.State != ListenerActive || b.RequiresExplicitPlay {
		t.Fatalf("new listener after pause expiry = %+v", b)
	}
}

// A successful /api/play followed by a stream that never attaches (failed start)
// must not keep playback playing to nobody or block other listeners forever.
// Expiring the unheld claim issues one best-effort pause unless intent is pause.
func TestListenerUnheldPlayClaimExpiresWithPause(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)
	m.SetPlayerState(true)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, a.LeaseID, a.Generation, Intent{Kind: "play", Version: 1, Source: IntentUser})
	clock.Advance(80 * time.Millisecond)

	snap := wantState(t, m, ListenerExpired)
	if snap.PausedByRecovery || snap.Intent.Kind != "play" || snap.Intent.Version != 1 {
		t.Fatalf("expired failed-start snapshot = %+v", snap)
	}
	pauses, resumes := hooks.counts()
	if pauses != 1 || resumes != 0 {
		t.Fatalf("failed-start hooks pauses=%d resumes=%d, want pauses=1 resumes=0", pauses, resumes)
	}
	if !hooks.hasEvent("expired") {
		t.Fatal("missing expired event")
	}
}

// An active lease whose stream fails before reaching HTTP 200 (for example a
// capacity rejection) is unheld again; it must be bounded by the abandonment
// deadline rather than remaining active forever.
func TestListenerFailedAttachOnActiveLeaseExpires(t *testing.T) {
	clock := newFakeClock()
	hooks := &listenerHooks{}
	m := newListenerManager(t, clock, hooks)

	a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
	mustIntent(t, m, a.LeaseID, a.Generation, Intent{Kind: "pause", Version: 1, Source: IntentUser})
	att := mustAttach(t, m, a.LeaseID, a.Generation)
	m.DetachWithoutRecovery(a.LeaseID, a.Generation, att)
	snap := wantState(t, m, ListenerActive)
	if snap.Held {
		t.Fatalf("failed attach left lease held: %+v", snap)
	}
	clock.Advance(80 * time.Millisecond)
	wantState(t, m, ListenerExpired)
	if _, err := m.Claim(ClaimRequest{ListenerID: "dev-b"}); err != nil {
		t.Fatalf("other listener claim after failed attach expiry: %v", err)
	}
}

// A control-only intent (no lease headers) must not turn an unheld lease into
// an immortal active one either; both pause and play paths keep the deadline.
func TestListenerUnheldExternalIntentExpires(t *testing.T) {
	for _, kind := range []string{"pause", "play"} {
		t.Run(kind, func(t *testing.T) {
			clock := newFakeClock()
			hooks := &listenerHooks{}
			m := newListenerManager(t, clock, hooks)

			a := mustClaim(t, m, ClaimRequest{ListenerID: "dev-a"})
			in, err := m.SetExternalIntent(kind)
			if err != nil {
				t.Fatal(err)
			}
			if in.Kind != kind || in.Version != 1 {
				t.Fatalf("external intent = %+v", in)
			}
			clock.Advance(80 * time.Millisecond)
			snap := wantState(t, m, ListenerExpired)
			if snap.Intent.Kind != kind || snap.Intent.Version != 1 {
				t.Fatalf("intent lost after expiry: %+v", snap.Intent)
			}
			if _, err := m.Claim(ClaimRequest{ListenerID: "dev-b"}); err != nil {
				t.Fatalf("other listener claim after external %s expiry: %v", kind, err)
			}
			_ = a
		})
	}
}
