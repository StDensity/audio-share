package control

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// Sentinel errors returned by the listener Manager. They are wrapped by the
// HTTP layer into 409 responses; callers should test them with errors.Is.
var (
	// ErrListenerBusy means another listener currently owns the lease and the
	// claim did not ask for a takeover.
	ErrListenerBusy = errors.New("listener is busy")
	// ErrListenerSuperseded means the lease id or generation is not the current
	// one (a claim rotation, takeover or release invalidated it).
	ErrListenerSuperseded = errors.New("listener superseded")
	// ErrStaleIntent means an intent version was not newer than the stored
	// version, or a recovery intent was sent outside its recovery episode.
	ErrStaleIntent = errors.New("stale intent")
	// ErrListenerExpired is available to callers that must distinguish the end
	// of the recovery window. The manager itself reports superseded generations
	// as ErrListenerSuperseded and exposes the expired state in snapshots.
	ErrListenerExpired = errors.New("listener recovery window expired")
)

// ListenerState is the lifecycle of the single listening session.
type ListenerState string

const (
	// ListenerNone means no lease exists.
	ListenerNone ListenerState = "none"
	// ListenerActive means a lease is current; a stream may or may not be
	// attached at this instant.
	ListenerActive ListenerState = "active"
	// ListenerDisconnected means the stream ended but the grace timer has not
	// yet paused the player.
	ListenerDisconnected ListenerState = "disconnected"
	// ListenerInterrupted means the player was paused because the listener
	// disconnected.
	ListenerInterrupted ListenerState = "interrupted"
	// ListenerExpired means the recovery window elapsed without a reattached
	// stream; the client must send an explicit play.
	ListenerExpired ListenerState = "expired"
)

// IntentSource identifies who produced a playback intent.
type IntentSource string

const (
	// IntentNone is the initial source before any client intent arrives.
	IntentNone IntentSource = "none"
	// IntentUser is an explicit client action.
	IntentUser IntentSource = "user"
	// IntentRecovery is the client's automatic recovery path.
	IntentRecovery IntentSource = "recovery"
	// IntentServer is reserved for internal resume bookkeeping.
	IntentServer IntentSource = "server"
)

// Intent is the last explicit play/pause intent. Kind is "play", "pause" or
// "" (no play/pause intent recorded yet).
type Intent struct {
	Kind    string
	Version uint64
	Source  IntentSource
	At      time.Time
}

// ListenerSnapshot is an immutable copy of the manager state, safe to hand to
// HTTP handlers and SSE publishers.
type ListenerSnapshot struct {
	State            ListenerState
	ListenerID       string
	LeaseID          string
	Generation       uint64
	Held             bool // a stream is currently attached
	PausedByRecovery bool
	DisconnectedAt   time.Time
	RecoveryDeadline time.Time
	Grace            time.Duration
	RecoveryWindow   time.Duration
	Intent           Intent
}

// ListenerEvent describes a state transition. Snapshot is the state *after*
// the transition.
type ListenerEvent struct {
	Kind string // claimed, takeover, attached, detached, paused,
	// resumed, expired, released or intent
	Snapshot ListenerSnapshot
	At       time.Time
}

// ManagerConfig configures a Manager. Zero durations fall back to the product
// defaults (5s grace, 30s recovery window). Hooks are optional but the
// auto-pause/auto-resume policy needs them to have any effect; a missing hook
// is treated as a failed hook so the state never claims the player was paused
// or resumed when it was not.
type ManagerConfig struct {
	Grace          time.Duration
	RecoveryWindow time.Duration
	Logger         *slog.Logger
	Now            func() time.Time
	AfterFunc      func(time.Duration, func()) *time.Timer
	// Hooks must be nil-safe and must not be called while Manager locks are held.
	Pause   func(context.Context) error // automatic pause
	Resume  func(context.Context) error // automatic resume
	OnEvent func(ListenerEvent)
	// PlayerPlaying is a live read immediately before an automatic pause. It
	// closes the up-to-one-poll gap between SetPlayerState and the grace timer,
	// so an external or manual pause is never claimed as PausedByRecovery. A
	// nil hook falls back to the cached SetPlayerState value.
	PlayerPlaying func(context.Context) (bool, error)
}

// ClaimRequest is a POST /api/listener/claim body after HTTP validation.
type ClaimRequest struct {
	ListenerID string
	Takeover   bool
	GapMs      int64
	Label      string
}

// ClaimResult is the claim response. On ErrListenerBusy the LeaseID,
// ListenerID, Generation, State, Grace and Window fields describe the current
// owner so the HTTP layer can return a 409 with the listener payload. Resumable
// reports that an interrupted, recovery-paused episode may be resumed by the
// next Attach; Claim itself never calls Resume. RequiresExplicitPlay is true
// while the client must send an explicit play intent (expired state, an
// interrupted episode that is not resumable, or a stored pause intent).
//
// Deprecated: Resumed is retained for wire compatibility and is always false.
// Use Resumable and perform the resume on Attach.
type ClaimResult struct {
	LeaseID              string
	ListenerID           string
	Generation           uint64
	State                ListenerState
	Grace                time.Duration
	Window               time.Duration
	Resumed              bool
	Resumable            bool
	RequiresExplicitPlay bool
}

// Attachment identifies one /stream handler. Attach issues a new token; only a
// Detach carrying the currently held token may end that attachment. This stops
// a replaced handler's deferred Detach from detaching its replacement.
type Attachment uint64

const (
	defaultListenerGrace  = 5 * time.Second
	defaultRecoveryWindow = 30 * time.Second
	// listenerAttachGrace bounds how long after a resumable claim the matching
	// stream attachment may still perform the resume. It absorbs browser retry
	// and network skew without extending the recovery deadline or the
	// client-visible window.
	listenerAttachGrace = 2 * time.Second
)

// timerKey identifies one timer episode. The lease id and generation match the
// contract; the episode counter additionally invalidates an older timer for the
// same lease generation after a detach/reattach cycle. Stop is best effort at
// the Go runtime level, so every callback must also revalidate this key.
type timerKey struct {
	leaseID    string
	generation uint64
	episode    uint64
}

// Manager owns the single-listener lease, its intent and the recovery timers.
//
// All state transitions happen under mu. Hooks (Pause, Resume, OnEvent) are
// always copied out and invoked after unlocking: they may block on the player
// or publish to SSE, and calling them under the lock would serialise unrelated
// readers and risk deadlocks.
type Manager struct {
	mu    sync.Mutex
	cfg   ManagerConfig
	now   func() time.Time
	after func(time.Duration, func()) *time.Timer
	log   *slog.Logger

	leaseID          string
	listenerID       string
	generation       uint64
	state            ListenerState
	held             bool
	abort            func()
	attachment       Attachment
	attachmentSeq    uint64
	pausedByRecovery bool
	disconnectedAt   time.Time
	recoveryDeadline time.Time
	intent           Intent
	playerPlaying    bool
	claimGapMs       int64

	graceTimer    *time.Timer
	deadlineTimer *time.Timer
	unheldTimer   *time.Timer
	graceKey      timerKey
	deadlineKey   timerKey
	unheldKey     timerKey
	timerSeq      uint64
	leaseSeq      uint64
	closed        bool

	// A stream that attaches during a disconnect episode suspends that episode
	// (Attach promotes to active, as a successful stream should). If the stream
	// then reports that it never started, DetachWithoutRecovery restores these
	// timestamps so reconnection retries cannot defeat the auto-pause policy.
	episodeAt        time.Time
	episodeDeadline  time.Time
	episodeSuspended bool
	// episodeResumed marks a suspended episode that Attach already resumed. If
	// the stream then reports that it never started, DetachWithoutRecovery
	// re-pauses the player and restores the interrupted episode.
	episodeResumed bool

	// A resumable Claim grants the matching generation a short attach grace so
	// browser retry/network skew does not discard a legitimate recovery.
	resumeEligibleUntil time.Time
	resumeEligibleGen   uint64
}

// NewManager builds a listener manager. It does not start any timers until a
// stream is detached.
func NewManager(cfg ManagerConfig) *Manager {
	if cfg.Grace <= 0 {
		cfg.Grace = defaultListenerGrace
	}
	if cfg.RecoveryWindow <= 0 {
		cfg.RecoveryWindow = defaultRecoveryWindow
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	after := cfg.AfterFunc
	if after == nil {
		after = time.AfterFunc
	}
	return &Manager{
		cfg:    cfg,
		now:    now,
		after:  after,
		log:    cfg.Logger,
		state:  ListenerNone,
		intent: Intent{Source: IntentNone},
	}
}

// Claim creates, rotates or takes over the listening lease.
//
// A claim from the current listener always issues a new generation and aborts
// the previous stream; the new stream is not attached until Attach. A claim
// from another listener without Takeover returns ErrListenerBusy together with
// the current owner's ClaimResult. Takeover resets the intent and never
// auto-resumes.
func (m *Manager) Claim(req ClaimRequest) (ClaimResult, error) {
	m.mu.Lock()

	// A different listener may only claim an expired lease without an explicit
	// takeover: expiry means automatic recovery is over and no audio is expected
	// to be playing, so ownership is effectively vacant. An active,
	// disconnected or interrupted lease always requires takeover.
	if m.leaseID != "" && m.listenerID != req.ListenerID && !req.Takeover && m.state != ListenerExpired {
		res := m.claimResultLocked()
		m.mu.Unlock()
		return res, ErrListenerBusy
	}

	now := m.now()
	oldAbort := m.abort
	eventKind := "claimed"
	m.clearResumeEligibilityLocked()

	sameListener := m.leaseID != "" && m.listenerID == req.ListenerID
	fromExpired := sameListener && m.state == ListenerExpired
	switch {
	case m.leaseID != "" && sameListener && m.state != ListenerExpired:
		// Reconnection or an explicit re-claim by the owner: rotate the
		// generation so callbacks and streams from the old generation die.
		m.stopTimersLocked()
		m.clearSuspendedEpisodeLocked()
		m.abort = nil
		m.attachment = 0
		m.held = false
		m.generation++
		m.claimGapMs = req.GapMs

		switch m.state {
		case ListenerDisconnected:
			// A claim is only an intent to attach. Until Attach actually holds
			// a stream, the disconnect episode continues: keep its state and
			// timestamps and re-arm both timers for the new generation without
			// extending either deadline. This is what makes 1-2 s claim retries
			// while /stream is unavailable still reach the auto-pause.
			remainingGrace := m.disconnectedAt.Add(m.cfg.Grace).Sub(now)
			if remainingGrace < time.Millisecond {
				remainingGrace = time.Millisecond
			}
			m.armGraceLocked(m.leaseID, m.generation, remainingGrace)
			remainingDeadline := m.recoveryDeadline.Sub(now)
			if remainingDeadline < time.Millisecond {
				remainingDeadline = time.Millisecond
			}
			m.armDeadlineLocked(m.leaseID, m.generation, remainingDeadline)

		case ListenerInterrupted:
			// Never resume here: a resume without an attached stream leaves
			// Spotify playing with no listener while /stream is still failing.
			// Keep the interrupted episode (and PausedByRecovery) and report
			// eligibility; Attach performs the resume.
			if !m.recoveryDeadline.IsZero() && now.After(m.recoveryDeadline) {
				m.state = ListenerExpired
				m.pausedByRecovery = false
				eventKind = "expired"
			} else {
				remainingDeadline := m.recoveryDeadline.Sub(now)
				if remainingDeadline < time.Millisecond {
					remainingDeadline = time.Millisecond
				}
				m.armDeadlineLocked(m.leaseID, m.generation, remainingDeadline)
				if m.resumableLocked(now) {
					// The claim legitimately arrived inside the window. Grant the
					// following Attach a short, non-extending grace to perform the
					// resume even if the deadline tick lands first.
					m.resumeEligibleUntil = now.Add(listenerAttachGrace)
					m.resumeEligibleGen = m.generation
				}
			}

		default:
			m.state = ListenerActive
			m.pausedByRecovery = false
			m.disconnectedAt = time.Time{}
			m.recoveryDeadline = time.Time{}
		}
	default:
		// No lease, an expired lease, or a takeover by another listener.
		// Every new lease starts at generation 1; generations only rotate on a
		// re-claim by the same listener.
		takeover := m.leaseID != "" && !sameListener && req.Takeover && m.state != ListenerExpired
		m.stopTimersLocked()
		m.clearSuspendedEpisodeLocked()
		m.leaseID = m.newLeaseIDLocked()
		m.listenerID = req.ListenerID
		m.generation = 1
		m.claimGapMs = req.GapMs
		m.state = ListenerActive
		m.held = false
		m.abort = nil
		m.attachment = 0
		m.pausedByRecovery = false
		m.disconnectedAt = time.Time{}
		m.recoveryDeadline = time.Time{}
		if !sameListener {
			// A different listener never inherits play/pause intent.
			m.intent = Intent{Source: IntentNone}
		}
		if fromExpired {
			// F5: a fresh lease is issued, but the session stays expired until
			// an explicit play intent arrives. Do not silently report active
			// while Spotify is still paused.
			m.state = ListenerExpired
		}
		if takeover {
			eventKind = "takeover"
		}
	}
	// A claim is only a lease intent: if no stream attaches, the active
	// unheld lease expires after the recovery window instead of blocking
	// other listeners forever.
	m.armUnheldIfNeededLocked()
	m.mu.Unlock()

	// Cancelling the previous stream can block on the network; never do it
	// while holding the state lock.
	if oldAbort != nil {
		oldAbort()
	}

	m.mu.Lock()
	res := m.claimResultLocked()
	ev := m.eventLocked(eventKind)
	m.mu.Unlock()
	m.emit(ev)
	return res, nil
}

// Attach records the stream abort function for the current lease generation,
// marks the stream held and returns the attachment token for this handler.
// Reattaching during the grace period is a short blip and returns to active
// without a pause. For an interrupted, recovery-paused episode that the claim
// reported as resumable, Attach performs the Resume hook now: only a real
// stream attachment may restart playback. If Resume fails or a manual pause
// lands meanwhile, the attachment is aborted rather than serving silence.
// Replacing an existing attachment invalidates the previous token, so the old
// handler's Detach is a no-op.
func (m *Manager) Attach(leaseID string, generation uint64, abort func()) (Attachment, error) {
	m.mu.Lock()
	if m.closed || leaseID == "" || leaseID != m.leaseID || generation != m.generation {
		m.mu.Unlock()
		return 0, ErrListenerSuperseded
	}
	now := m.now()
	// A resumable claim may have landed just before the recovery deadline; the
	// attachment that follows can legitimately arrive after it. The grace is
	// single-use and never moves RecoveryDeadline.
	hadGrace := !m.resumeEligibleUntil.IsZero() && m.resumeEligibleGen == generation
	// An expired lease requires a fresh Claim (and, for attachers, an explicit
	// play intent). Never let a delayed/unheld-generation stream attach to an
	// expired lease without the short resume grace.
	if m.state == ListenerExpired && !hadGrace {
		m.mu.Unlock()
		return 0, ErrListenerSuperseded
	}

	m.stopUnheldLocked()
	oldAbort := m.abort
	m.attachmentSeq++
	token := Attachment(m.attachmentSeq)
	m.attachment = token
	m.abort = abort
	m.held = true

	graceValid := hadGrace &&
		!now.After(m.resumeEligibleUntil) &&
		m.intent.Kind == "play" &&
		(m.state == ListenerInterrupted || m.state == ListenerExpired)
	m.clearResumeEligibilityLocked()

	resume := false
	late := false
	switch m.state {
	case ListenerDisconnected:
		// A real stream is attaching: promote to active and cancel the grace
		// timer. Remember the episode so a "stream never started" detach can
		// restore it instead of silently defeating the auto-pause policy.
		m.episodeAt = m.disconnectedAt
		m.episodeDeadline = m.recoveryDeadline
		m.episodeSuspended = true
		m.episodeResumed = false
		m.stopTimersLocked()
		m.state = ListenerActive
		m.pausedByRecovery = false
		m.disconnectedAt = time.Time{}
		m.recoveryDeadline = time.Time{}
		m.claimGapMs = 0
	case ListenerInterrupted:
		switch {
		case graceValid:
			// Stop the deadline while the hook runs so it cannot expire the
			// episode mid-resume; it is re-armed if the resume fails.
			m.stopTimersLocked()
			resume = true
		case !m.pausedByRecovery:
			m.stopTimersLocked()
			m.state = ListenerActive
			m.disconnectedAt = time.Time{}
			m.recoveryDeadline = time.Time{}
			m.claimGapMs = 0
		case hadGrace:
			// The claim-time grace has been used up. The client must claim again
			// and receive an explicit-play path. Do not serve silence.
			late = true
		}
	case ListenerExpired:
		switch {
		case graceValid:
			m.stopTimersLocked()
			resume = true
		case hadGrace:
			late = true
		}
	}
	var ev ListenerEvent
	if !resume {
		ev = m.eventLocked("attached")
	}
	m.mu.Unlock()

	if oldAbort != nil {
		oldAbort()
	}

	if late {
		// The attachment is refused without a resume attempt; aborting it lets
		// the handler return so the browser can take the explicit-play path.
		if abort != nil {
			abort()
		}
		m.emit(ev)
		return token, nil
	}

	if !resume {
		m.emit(ev)
		return token, nil
	}

	err := m.callResume()

	m.mu.Lock()
	if m.closed || m.leaseID != leaseID || m.generation != generation || m.attachment != token || !m.held {
		// A claim, takeover or detach superseded this attachment while Resume
		// was in flight. It owns the next transition; do not clobber it.
		m.mu.Unlock()
		return token, nil
	}

	if err == nil && m.intent.Kind == "play" {
		// Resume succeeded with a live attachment. Remember the episode until a
		// normal Detach confirms the stream actually ran: a "never started"
		// detach must undo this resume rather than leave Spotify playing alone.
		m.episodeAt = m.disconnectedAt
		m.episodeDeadline = m.recoveryDeadline
		m.episodeSuspended = true
		m.episodeResumed = true
		m.state = ListenerActive
		m.pausedByRecovery = false
		m.disconnectedAt = time.Time{}
		m.recoveryDeadline = time.Time{}
		m.stopTimersLocked()
		m.claimGapMs = 0
		ev = m.eventLocked("resumed")
		m.mu.Unlock()
		m.emit(ev)
		return token, nil
	}

	// Resume failed, or a manual pause landed during it. Keep the interrupted
	// episode (with its remaining deadline) unless the explicit pause already
	// chose active. The attached handler is aborted below so it cannot serve
	// silence.
	eventKind := "attached"
	if m.state == ListenerInterrupted {
		remaining := m.recoveryDeadline.Sub(m.now())
		if remaining < time.Millisecond {
			remaining = time.Millisecond
		}
		m.armDeadlineLocked(leaseID, generation, remaining)
		eventKind = "paused"
	}
	ev = m.eventLocked(eventKind)
	m.mu.Unlock()

	if cerr := m.callPause(); cerr != nil {
		m.log.Warn("listener attach resume compensation pause failed",
			"lease", leaseID, "generation", generation, "error", cerr)
	}
	if abort != nil {
		abort()
	}
	m.emit(ev)
	return token, nil
}

// Detach records the end of the attached stream. It ignores stale leases,
// generations and attachment tokens as well as duplicate detaches, then starts
// the grace and recovery timers. A detach under an already recovery-paused
// stream keeps the interrupted state and the deadline of that recovery episode.
func (m *Manager) Detach(leaseID string, generation uint64, attachment Attachment) {
	m.mu.Lock()
	if m.closed || leaseID == "" || leaseID != m.leaseID || generation != m.generation ||
		!m.held || attachment == 0 || attachment != m.attachment {
		m.mu.Unlock()
		return
	}

	m.held = false
	m.abort = nil
	m.attachment = 0
	m.stopTimersLocked()
	m.clearSuspendedEpisodeLocked()
	m.clearResumeEligibilityLocked()
	now := m.now()
	m.disconnectedAt = now

	switch {
	case m.state == ListenerExpired:
		// An expired lease cannot become active again just because its stream
		// finally ended. Keep the deadline that produced the expiry.
	case m.pausedByRecovery:
		// F14: this is the same recovery episode. Never extend its deadline,
		// otherwise attach/detach cycles could keep the window open forever.
		m.state = ListenerInterrupted
		if m.recoveryDeadline.IsZero() {
			m.recoveryDeadline = now.Add(m.cfg.RecoveryWindow)
		}
	default:
		m.state = ListenerDisconnected
		m.recoveryDeadline = now.Add(m.cfg.RecoveryWindow)
		m.armGraceLocked(leaseID, generation, m.cfg.Grace)
	}

	if m.state == ListenerDisconnected || m.state == ListenerInterrupted {
		remaining := m.recoveryDeadline.Sub(now)
		if remaining < 0 {
			remaining = 0
		}
		m.armDeadlineLocked(leaseID, generation, remaining)
	}

	ev := m.eventLocked("detached")
	m.mu.Unlock()
	m.emit(ev)
}

// DetachWithoutRecovery releases the attachment without treating it as a new
// disconnection. It is used when the stream handler failed before any audio
// started (for example a 409, 500 or HEAD request). Normally it is a no-op for
// state and timers: the lease stays active and no event is emitted. When the
// attachment suspended a disconnect episode it restores that episode with its
// original deadlines (never extended). If the attachment had already resumed an
// interrupted episode, the resume is undone: the player is paused again and the
// interrupted state is restored, because the stream never actually started.
func (m *Manager) DetachWithoutRecovery(leaseID string, generation uint64, attachment Attachment) {
	m.mu.Lock()
	if m.closed || leaseID == "" || leaseID != m.leaseID || generation != m.generation ||
		!m.held || attachment == 0 || attachment != m.attachment {
		m.mu.Unlock()
		return
	}
	m.held = false
	m.abort = nil
	m.attachment = 0
	m.clearResumeEligibilityLocked()

	if !m.episodeSuspended {
		if m.state == ListenerActive && !m.held {
			// The active lease lost its only stream before it could serve; bound
			// the unheld lease like a fresh claim instead of leaving it active
			// forever.
			m.armUnheldIfNeededLocked()
		}
		m.mu.Unlock()
		return
	}
	m.episodeSuspended = false
	episodeAt, episodeDeadline := m.episodeAt, m.episodeDeadline
	resumed := m.episodeResumed
	m.episodeAt, m.episodeDeadline = time.Time{}, time.Time{}
	m.episodeResumed = false

	// If another transition replaced the episode while the stream was attached,
	// do not revive it.
	if m.state != ListenerActive || m.pausedByRecovery {
		m.mu.Unlock()
		return
	}
	now := m.now()
	m.disconnectedAt = episodeAt
	m.recoveryDeadline = episodeDeadline
	if !episodeDeadline.IsZero() && now.After(episodeDeadline) {
		// The episode died while the failed stream was pretending to hold it.
		m.state = ListenerExpired
		m.pausedByRecovery = false
		m.stopTimersLocked()
		m.mu.Unlock()
		if resumed {
			m.compensateResumeUndo(leaseID, generation)
		}
		return
	}

	if resumed {
		// The attach-time Resume is undone because the stream never started.
		m.state = ListenerInterrupted
		m.pausedByRecovery = true
		m.stopTimersLocked()
		remainingDeadline := episodeDeadline.Sub(now)
		if remainingDeadline < time.Millisecond {
			remainingDeadline = time.Millisecond
		}
		m.armDeadlineLocked(leaseID, generation, remainingDeadline)
		m.mu.Unlock()
		m.compensateResumeUndo(leaseID, generation)
		return
	}

	m.state = ListenerDisconnected
	remainingGrace := episodeAt.Add(m.cfg.Grace).Sub(now)
	if remainingGrace < time.Millisecond {
		remainingGrace = time.Millisecond
	}
	m.armGraceLocked(leaseID, generation, remainingGrace)
	remainingDeadline := episodeDeadline.Sub(now)
	if remainingDeadline < time.Millisecond {
		remainingDeadline = time.Millisecond
	}
	m.armDeadlineLocked(leaseID, generation, remainingDeadline)
	m.mu.Unlock()
}

func (m *Manager) compensateResumeUndo(leaseID string, generation uint64) {
	if err := m.callPause(); err != nil {
		m.log.Warn("listener failed-stream pause compensation failed",
			"lease", leaseID, "generation", generation, "error", err)
	}
}

// SetIntent records a newer playback intent.
//
// A pause clears any pending recovery. An explicit user play clears
// interrupted/expired state. A recovery play is accepted only while the manager
// is paused by recovery and the stored intent is still play; the stored client
// version is preserved (the recovery path does not invent a new version).
func (m *Manager) SetIntent(leaseID string, generation uint64, in Intent) error {
	m.mu.Lock()
	if m.closed || leaseID == "" || leaseID != m.leaseID || generation != m.generation {
		m.mu.Unlock()
		return ErrListenerSuperseded
	}
	if in.Version <= m.intent.Version {
		m.mu.Unlock()
		return ErrStaleIntent
	}

	now := m.now()
	in.At = now

	switch in.Kind {
	case "pause":
		if in.Source == "" || in.Source == IntentNone {
			in.Source = IntentUser
		}
		m.intent = in
		m.pausedByRecovery = false
		m.state = ListenerActive
		m.stopTimersLocked()
		m.clearSuspendedEpisodeLocked()
		m.clearResumeEligibilityLocked()
		m.disconnectedAt = time.Time{}
		m.recoveryDeadline = time.Time{}
		m.armUnheldIfNeededLocked()

	case "play":
		if in.Source == IntentRecovery {
			if !m.pausedByRecovery || m.intent.Kind != "play" {
				m.mu.Unlock()
				return ErrStaleIntent
			}
			m.intent = in
			m.pausedByRecovery = false
			m.state = ListenerActive
			m.stopTimersLocked()
			m.clearSuspendedEpisodeLocked()
			m.clearResumeEligibilityLocked()
			m.disconnectedAt = time.Time{}
			m.recoveryDeadline = time.Time{}
			m.armUnheldIfNeededLocked()
			ev := m.eventLocked("resumed")
			m.mu.Unlock()
			m.emit(ev)
			return nil
		}
		if in.Source == "" || in.Source == IntentNone {
			in.Source = IntentUser
		}
		m.intent = in
		m.pausedByRecovery = false
		m.state = ListenerActive
		m.stopTimersLocked()
		m.clearSuspendedEpisodeLocked()
		m.clearResumeEligibilityLocked()
		m.disconnectedAt = time.Time{}
		m.recoveryDeadline = time.Time{}
		m.armUnheldIfNeededLocked()

	default:
		// Empty and unknown kinds are version ordering only (for example a
		// next/seek command carrying the current intent). They must not change
		// play/pause intent or clear an interruption.
		m.intent.Version = in.Version
		m.intent.At = now
		if in.Source != "" {
			m.intent.Source = in.Source
		}
	}

	ev := m.eventLocked("intent")
	m.mu.Unlock()
	m.emit(ev)
	return nil
}

// SetExternalIntent records an explicit play/pause from an authenticated
// control device that does not own a lease. With no lease it is a no-op returning
// the zero Intent. With a lease it behaves like an explicit user intent and
// bumps the stored version to version+1 (at least 1), so a later client command
// with an older version is rejected as stale. kind must be "play" or "pause".
func (m *Manager) SetExternalIntent(kind string) (Intent, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return Intent{}, ErrListenerSuperseded
	}
	if m.leaseID == "" {
		m.mu.Unlock()
		return Intent{}, nil
	}
	if kind != "play" && kind != "pause" {
		m.mu.Unlock()
		return Intent{}, fmt.Errorf("control: invalid external intent kind %q", kind)
	}

	version := m.intent.Version
	if version < ^uint64(0) {
		version++
	}
	if version == 0 {
		version = 1
	}
	in := Intent{Kind: kind, Version: version, Source: IntentUser, At: m.now()}
	m.intent = in
	m.pausedByRecovery = false
	m.state = ListenerActive
	m.stopTimersLocked()
	m.clearSuspendedEpisodeLocked()
	m.clearResumeEligibilityLocked()
	m.disconnectedAt = time.Time{}
	m.recoveryDeadline = time.Time{}
	m.armUnheldIfNeededLocked()

	ev := m.eventLocked("intent")
	m.mu.Unlock()
	m.emit(ev)
	return in, nil
}

// SetPlayerState records the last observed player playing flag. The poller may
// call it concurrently at any frequency; the grace timer reads the latest value.
func (m *Manager) SetPlayerState(playing bool) {
	m.mu.Lock()
	m.playerPlaying = playing
	m.mu.Unlock()
}

// Release ends ownership: it aborts the stream, clears the lease and intent and
// cancels all timers. If Spotify was playing under this listener and the last
// intent was not an explicit pause, it issues one best-effort Pause so closing
// the tab does not leave audio playing to nobody. A stale lease returns
// ErrListenerSuperseded.
func (m *Manager) Release(leaseID string, generation uint64, reason string) error {
	m.mu.Lock()
	if m.closed || leaseID == "" || leaseID != m.leaseID || generation != m.generation {
		m.mu.Unlock()
		return ErrListenerSuperseded
	}

	oldAbort := m.abort
	needPause := m.playerPlaying && m.intent.Kind != "pause"
	m.stopTimersLocked()
	m.clearSuspendedEpisodeLocked()
	m.clearResumeEligibilityLocked()
	m.leaseID = ""
	m.listenerID = ""
	m.generation = 0
	m.state = ListenerNone
	m.held = false
	m.abort = nil
	m.attachment = 0
	m.pausedByRecovery = false
	m.disconnectedAt = time.Time{}
	m.recoveryDeadline = time.Time{}
	m.intent = Intent{Source: IntentNone}
	ev := m.eventLocked("released")
	m.mu.Unlock()

	if oldAbort != nil {
		oldAbort()
	}
	if needPause {
		m.mu.Lock()
		stillVacant := m.leaseID == ""
		m.mu.Unlock()
		if !stillVacant {
			needPause = false
		}
	}
	if needPause {
		if m.cfg.PlayerPlaying != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			playing, err := m.cfg.PlayerPlaying(ctx)
			cancel()
			if err == nil {
				needPause = playing
			}
		}
	}
	if needPause {
		err := m.callPause()
		if err != nil {
			m.log.Warn("listener release pause failed", "reason", reason, "error", err)
		} else {
			// A new device may have claimed and started playing while the pause
			// hook was in flight; never let a release of the old session stop it.
			// Never resume against the new owner's explicit pause or a vacant
			// expired lease.
			m.mu.Lock()
			claimedAgain := m.leaseID != "" && m.intent.Kind != "pause" && m.state != ListenerExpired
			m.mu.Unlock()
			if claimedAgain {
				if rerr := m.callResume(); rerr != nil {
					m.log.Warn("listener release compensation resume failed", "reason", reason, "error", rerr)
				}
			}
		}
	}
	m.log.Info("listener released", "reason", reason)
	m.emit(ev)
	return nil
}

// Snapshot returns the current state. It is safe to call after Close and from
// the state poller.
func (m *Manager) Snapshot() ListenerSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snapshotLocked()
}

// Close stops all timers and makes later timer callbacks no-ops. It is
// idempotent and does not abort the current stream: the HTTP server is shutting
// down and its request contexts end the stream.
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	m.closed = true
	m.stopTimersLocked()
	m.clearResumeEligibilityLocked()
}

func (m *Manager) onGrace(key timerKey) {
	m.mu.Lock()
	if m.closed || m.graceKey != key || m.leaseID != key.leaseID || m.generation != key.generation {
		m.mu.Unlock()
		return
	}
	// Decision: the empty intent is treated as playback (pausing is safer than
	// leaving Spotify playing into a dead stream for a legacy client that never
	// sent an intent). An explicit pause always wins, and a stream that is
	// attached again is not disconnected. Without a live player hook the cached
	// poller value is the fallback.
	if m.state != ListenerDisconnected || m.held || m.pausedByRecovery || m.intent.Kind == "pause" ||
		(m.cfg.PlayerPlaying == nil && !m.playerPlaying) {
		m.mu.Unlock()
		return
	}
	m.graceTimer = nil
	m.graceKey = timerKey{}
	version := m.intent.Version
	m.mu.Unlock()

	// F4: re-read the player immediately before pausing. The poller cache can be
	// up to one interval stale, and Pause succeeds on an already-paused player;
	// without this check an external pause would be recorded as ours and later
	// auto-resumed.
	if m.cfg.PlayerPlaying != nil {
		playing, perr := m.cfg.PlayerPlaying(context.Background())
		if perr != nil {
			m.log.Warn("could not re-read player state; skipping automatic pause",
				"lease", key.leaseID, "generation", key.generation, "error", perr)
			return
		}
		if !playing {
			m.log.Info("player is already paused; skipping automatic pause",
				"lease", key.leaseID, "generation", key.generation)
			return
		}
		// A manual pause or reattach may have landed during the live read.
		m.mu.Lock()
		stale := m.closed || m.leaseID != key.leaseID || m.generation != key.generation ||
			m.state != ListenerDisconnected || m.held || m.pausedByRecovery || m.intent.Version != version
		m.mu.Unlock()
		if stale {
			return
		}
	}

	// Pause can block on MPRIS. The intent version captured above is the guard
	// that notices a manual pause racing with this callback.
	err := m.callPause()

	m.mu.Lock()
	if m.closed || m.leaseID != key.leaseID || m.generation != key.generation {
		m.mu.Unlock()
		return
	}
	// F2: the Pause happened, but the episode it was meant for has gone. If a
	// play intent or a new attachment arrived after the pause, undo the side
	// effect with one best-effort Resume. Never loop: the newer caller owns the
	// next move.
	if err == nil && m.intent.Kind != "pause" &&
		(m.held || (m.intent.Kind == "play" && m.intent.Version != version)) {
		m.mu.Unlock()
		if rerr := m.callResume(); rerr != nil {
			m.log.Warn("listener pause compensation resume failed",
				"lease", key.leaseID, "generation", key.generation, "error", rerr)
		}
		return
	}
	if m.state != ListenerDisconnected || m.held || m.pausedByRecovery || m.intent.Version != version {
		m.mu.Unlock()
		return
	}
	m.state = ListenerInterrupted
	if err != nil {
		// The player may or may not be paused; do not claim the pause was ours,
		// so no automatic resume is attempted.
		m.log.Warn("automatic listener pause failed",
			"lease", key.leaseID, "generation", key.generation, "error", err)
		m.mu.Unlock()
		return
	}
	m.pausedByRecovery = true
	ev := m.eventLocked("paused")
	m.mu.Unlock()
	m.emit(ev)
}

func (m *Manager) onRecoveryDeadline(key timerKey) {
	m.mu.Lock()
	if m.closed || m.deadlineKey != key || m.leaseID != key.leaseID || m.generation != key.generation {
		m.mu.Unlock()
		return
	}
	if m.state != ListenerDisconnected && m.state != ListenerInterrupted {
		m.mu.Unlock()
		return
	}
	m.deadlineTimer = nil
	m.deadlineKey = timerKey{}
	m.stopGraceLocked()
	m.stopUnheldLocked()
	m.clearSuspendedEpisodeLocked()
	m.state = ListenerExpired
	m.pausedByRecovery = false
	if now := m.now(); m.resumeEligibleUntil.IsZero() || now.After(m.resumeEligibleUntil) {
		m.clearResumeEligibilityLocked()
	}
	ev := m.eventLocked("expired")
	m.mu.Unlock()
	m.emit(ev)
}

// onUnheldDeadline abandons an active lease whose claimed stream never
// attached (or whose only stream failed before serving). It expires the lease
// so another listener may claim the vacant session, while leaving genuinely
// held streams alone and never overriding an explicit pause intent.
func (m *Manager) onUnheldDeadline(key timerKey) {
	m.mu.Lock()
	if m.closed || m.unheldKey != key || m.leaseID != key.leaseID || m.generation != key.generation {
		m.mu.Unlock()
		return
	}
	if m.state != ListenerActive || m.held {
		m.unheldTimer = nil
		m.unheldKey = timerKey{}
		m.mu.Unlock()
		return
	}
	m.unheldTimer = nil
	m.unheldKey = timerKey{}
	needPause := m.intent.Kind != "pause" && (m.cfg.PlayerPlaying != nil || m.playerPlaying)
	version := m.intent.Version
	m.state = ListenerExpired
	m.pausedByRecovery = false
	m.clearSuspendedEpisodeLocked()
	m.clearResumeEligibilityLocked()
	m.disconnectedAt = time.Time{}
	m.recoveryDeadline = time.Time{}
	ev := m.eventLocked("expired")
	m.mu.Unlock()
	m.emit(ev)

	if needPause {
		if m.cfg.PlayerPlaying != nil {
			playing, perr := m.cfg.PlayerPlaying(context.Background())
			if perr != nil {
				m.log.Warn("could not re-read player state; skipping abandoned-claim pause",
					"lease", key.leaseID, "generation", key.generation, "error", perr)
				needPause = false
			} else if !playing {
				needPause = false
			}
		}
	}
	if needPause {
		// Only pause while this lease is still the vacant expired owner. A newer
		// claim owns playback decisions from here (including explicit pause).
		m.mu.Lock()
		ours := m.leaseID == key.leaseID && m.generation == key.generation && m.state == ListenerExpired
		m.mu.Unlock()
		if ours {
			err := m.callPause()
			if err != nil {
				m.log.Warn("automatic pause for abandoned listener claim failed",
					"lease", key.leaseID, "generation", key.generation, "error", err)
			} else {
				// A new listener may have claimed and started playing while the
				// pause hook was in flight; never let the abandoned claim stop it.
				m.mu.Lock()
				claimedAgain := m.leaseID != "" && m.intent.Kind == "play" && m.state != ListenerExpired &&
					(m.held || m.intent.Version != version)
				m.mu.Unlock()
				if claimedAgain {
					if rerr := m.callResume(); rerr != nil {
						m.log.Warn("abandoned-claim pause compensation resume failed",
							"lease", key.leaseID, "generation", key.generation, "error", rerr)
					}
				}
			}
		}
	}
}

func (m *Manager) callPause() error {
	if m.cfg.Pause == nil {
		return errors.New("control: listener pause hook is not configured")
	}
	return m.cfg.Pause(context.Background())
}

func (m *Manager) callResume() error {
	if m.cfg.Resume == nil {
		return errors.New("control: listener resume hook is not configured")
	}
	return m.cfg.Resume(context.Background())
}

// gapEligibleLocked decides whether the client-reported audio gap still allows
// an automatic resume. The server deadline always bounds eligibility; gapMs can
// only narrow it. gapMs == 0 means "immediately", positive values must fit the
// recovery window, and negative values mean "unknown" so the deadline alone
// decides.
func (m *Manager) gapEligibleLocked(gapMs int64, now time.Time) bool {
	if !m.recoveryDeadline.IsZero() && now.After(m.recoveryDeadline) {
		return false
	}
	if gapMs <= 0 {
		return true
	}
	windowMs := int64(m.cfg.RecoveryWindow / time.Millisecond)
	return gapMs <= windowMs
}

func (m *Manager) claimResultLocked() ClaimResult {
	now := m.now()
	resumable := m.resumableLocked(now)
	requiresExplicit := m.state == ListenerExpired ||
		(m.state == ListenerInterrupted && !resumable) ||
		m.intent.Kind == "pause"
	return ClaimResult{
		LeaseID:              m.leaseID,
		ListenerID:           m.listenerID,
		Generation:           m.generation,
		State:                m.state,
		Grace:                m.cfg.Grace,
		Window:               m.cfg.RecoveryWindow,
		Resumable:            resumable,
		RequiresExplicitPlay: requiresExplicit,
	}
}

// resumableLocked reports the claim-time eligibility of an interrupted,
// recovery-paused episode. The attach grace is deliberately not part of this:
// it only widens the moment Attach may act, never the client-visible window.
func (m *Manager) resumableLocked(now time.Time) bool {
	return m.state == ListenerInterrupted && m.pausedByRecovery && m.intent.Kind == "play" &&
		!m.recoveryDeadline.IsZero() && m.gapEligibleLocked(m.claimGapMs, now)
}

func (m *Manager) clearResumeEligibilityLocked() {
	m.resumeEligibleUntil = time.Time{}
	m.resumeEligibleGen = 0
}

func (m *Manager) snapshotLocked() ListenerSnapshot {
	state := m.state
	if m.leaseID == "" {
		state = ListenerNone
	}
	return ListenerSnapshot{
		State:            state,
		ListenerID:       m.listenerID,
		LeaseID:          m.leaseID,
		Generation:       m.generation,
		Held:             m.held,
		PausedByRecovery: m.pausedByRecovery,
		DisconnectedAt:   m.disconnectedAt,
		RecoveryDeadline: m.recoveryDeadline,
		Grace:            m.cfg.Grace,
		RecoveryWindow:   m.cfg.RecoveryWindow,
		Intent:           m.intent,
	}
}

func (m *Manager) eventLocked(kind string) ListenerEvent {
	return ListenerEvent{Kind: kind, Snapshot: m.snapshotLocked(), At: m.now()}
}

func (m *Manager) emit(ev ListenerEvent) {
	if m.cfg.OnEvent != nil {
		m.cfg.OnEvent(ev)
	}
}

func (m *Manager) armGraceLocked(leaseID string, generation uint64, d time.Duration) {
	m.stopGraceLocked()
	m.timerSeq++
	key := timerKey{leaseID: leaseID, generation: generation, episode: m.timerSeq}
	m.graceKey = key
	m.graceTimer = m.after(d, func() { m.onGrace(key) })
}

func (m *Manager) armDeadlineLocked(leaseID string, generation uint64, d time.Duration) {
	m.stopDeadlineLocked()
	m.timerSeq++
	key := timerKey{leaseID: leaseID, generation: generation, episode: m.timerSeq}
	m.deadlineKey = key
	m.deadlineTimer = m.after(d, func() { m.onRecoveryDeadline(key) })
}

func (m *Manager) stopGraceLocked() {
	if m.graceTimer != nil {
		m.graceTimer.Stop()
		m.graceTimer = nil
	}
	m.graceKey = timerKey{}
}

func (m *Manager) stopDeadlineLocked() {
	if m.deadlineTimer != nil {
		m.deadlineTimer.Stop()
		m.deadlineTimer = nil
	}
	m.deadlineKey = timerKey{}
}

func (m *Manager) armUnheldLocked(leaseID string, generation uint64, d time.Duration) {
	m.stopUnheldLocked()
	m.timerSeq++
	key := timerKey{leaseID: leaseID, generation: generation, episode: m.timerSeq}
	m.unheldKey = key
	m.unheldTimer = m.after(d, func() { m.onUnheldDeadline(key) })
}

// armUnheldIfNeededLocked bounds every active lease that has no attached
// stream. Held leases are untouched; disconnected/interrupted/expired states
// keep their own recovery timers.
func (m *Manager) armUnheldIfNeededLocked() {
	if m.leaseID == "" || m.state != ListenerActive || m.held {
		m.stopUnheldLocked()
		return
	}
	m.armUnheldLocked(m.leaseID, m.generation, m.cfg.RecoveryWindow)
}

func (m *Manager) stopUnheldLocked() {
	if m.unheldTimer != nil {
		m.unheldTimer.Stop()
		m.unheldTimer = nil
	}
	m.unheldKey = timerKey{}
}

func (m *Manager) stopTimersLocked() {
	m.stopGraceLocked()
	m.stopDeadlineLocked()
	m.stopUnheldLocked()
}

func (m *Manager) clearSuspendedEpisodeLocked() {
	m.episodeAt = time.Time{}
	m.episodeDeadline = time.Time{}
	m.episodeSuspended = false
	m.episodeResumed = false
}

// newLeaseIDLocked returns 16 random bytes as 32 lowercase hex characters. The
// fallback only exists so a failing kernel entropy source degrades to a unique
// id rather than a server that cannot issue leases.
func (m *Manager) newLeaseIDLocked() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	m.leaseSeq++
	return fmt.Sprintf("%016x%016x", uint64(m.now().UnixNano()), m.leaseSeq)
}
