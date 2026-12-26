package control

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"audiostream/internal/provider"
)

var (
	// ErrUnsupported means the provider currently reports the control as
	// unavailable (for example seeking an ad or pausing a live item).
	ErrUnsupported = errors.New("control is not supported")
	// ErrStale means the last provider read failed recently; mutations are
	// refused until the state reconciles.
	ErrStale = errors.New("player state is stale")
)

// player adds caching, staleness handling, command serialisation and readback
// reconciliation around a provider.Providers can return success while silently
// ignoring a command, so every mutation is followed by a state readback.
type player struct {
	provider   provider.Provider
	cmdMu      sync.Mutex
	stateMu    sync.Mutex
	last       provider.Snapshot
	lastGood   time.Time
	staleAfter time.Duration
	now        func() time.Time

	readTimeout      time.Duration
	commandTimeout   time.Duration
	reconcileTimeout time.Duration
	reconcileStep    time.Duration
	seekSlackMs      int64
}

func newPlayer(p provider.Provider, staleAfter time.Duration) *player {
	return &player{
		provider:         p,
		staleAfter:       staleAfter,
		now:              time.Now,
		readTimeout:      2 * time.Second,
		commandTimeout:   2 * time.Second,
		reconcileTimeout: 3 * time.Second,
		reconcileStep:    150 * time.Millisecond,
		seekSlackMs:      1500,
	}
}

// State returns the latest snapshot. Provider failures degrade to stale or
// disconnected states instead of HTTP errors, so the UI can always explain
// what is happening.
func (p *player) State(ctx context.Context) (provider.Snapshot, error) {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.stateLocked(ctx)
}

func (p *player) stateLocked(ctx context.Context) (provider.Snapshot, error) {
	readCtx, cancel := context.WithTimeout(ctx, p.readTimeout)
	snap, err := p.provider.Snapshot(readCtx)
	cancel()

	if err == nil {
		snap = provider.SanitizeSnapshot(snap)
		snap.Available = true
		snap.Connection = provider.ConnectionConnected
		snap.UpdatedAt = p.now().UTC()
		snap.Warning = ""
		p.last = snap
		p.lastGood = p.now()
		return snap, nil
	}
	if ctx.Err() != nil {
		return provider.Snapshot{}, ctx.Err()
	}
	if errors.Is(err, provider.ErrUnavailable) {
		p.last = unavailableSnapshot(p.now(), "Spotify is not available")
		p.lastGood = time.Time{}
		return p.last, nil
	}

	if !p.lastGood.IsZero() && p.now().Sub(p.lastGood) <= p.staleAfter {
		stale := p.last
		stale.Available = true
		stale.Connection = provider.ConnectionStale
		stale.UpdatedAt = p.lastGood.UTC()
		stale.Warning = "State may be stale: " + warningText(err)
		return stale, nil
	}

	p.last = unavailableSnapshot(p.now(), "Spotify state is unavailable: "+warningText(err))
	p.lastGood = time.Time{}
	return p.last, nil
}

// Play sends Play and waits for PlaybackStatus to report playing.
func (p *player) Play(ctx context.Context) (provider.Snapshot, bool, error) {
	return p.run(ctx,
		func(s provider.Snapshot) bool { return s.Capabilities.Play },
		func(c context.Context, _ provider.Snapshot) error { return p.provider.Play(c) },
		func(_, snap provider.Snapshot) bool { return snap.Playing },
	)
}

// Pause sends Pause and waits for the status to report paused.
func (p *player) Pause(ctx context.Context) (provider.Snapshot, bool, error) {
	return p.run(ctx,
		func(s provider.Snapshot) bool { return s.Capabilities.Pause },
		func(c context.Context, _ provider.Snapshot) error { return p.provider.Pause(c) },
		func(_, snap provider.Snapshot) bool { return !snap.Playing },
	)
}

// Next advances and waits for the track key or position to change.
func (p *player) Next(ctx context.Context) (provider.Snapshot, bool, error) {
	return p.run(ctx,
		func(s provider.Snapshot) bool { return s.Capabilities.Next },
		func(c context.Context, _ provider.Snapshot) error { return p.provider.Next(c) },
		trackMoved,
	)
}

// Previous rewinds and waits for the track key or position to change.
func (p *player) Previous(ctx context.Context) (provider.Snapshot, bool, error) {
	return p.run(ctx,
		func(s provider.Snapshot) bool { return s.Capabilities.Previous },
		func(c context.Context, _ provider.Snapshot) error { return p.provider.Previous(c) },
		trackMoved,
	)
}

// Seek performs an absolute seek on the current track. Relative seek is not
// exposed because the real Spotify client ignored some relative requests while
// returning success.
func (p *player) Seek(ctx context.Context, positionMs int64) (provider.Snapshot, bool, error) {
	target := positionMs
	return p.run(ctx,
		func(s provider.Snapshot) bool {
			return s.Capabilities.Seek && s.Track.DurationMs > 0 && s.Track.TrackID != ""
		},
		func(c context.Context, base provider.Snapshot) error {
			if target > base.Track.DurationMs {
				target = base.Track.DurationMs
			}
			if target < 0 {
				target = 0
			}
			return p.provider.Seek(c, base.Track.TrackID, target)
		},
		func(base, snap provider.Snapshot) bool {
			clamped := target
			if clamped > base.Track.DurationMs {
				clamped = base.Track.DurationMs
			}
			if clamped < 0 {
				clamped = 0
			}
			return provider.TrackKey(base.Track) == provider.TrackKey(snap.Track) && abs64(snap.PositionMs-clamped) <= p.seekSlackMs
		},
	)
}

// SetVolume sets the player volume and waits for the value to take effect.
func (p *player) SetVolume(ctx context.Context, volume float64) (provider.Snapshot, bool, error) {
	target := clamp01(volume)
	return p.run(ctx,
		func(s provider.Snapshot) bool { return s.Capabilities.Volume },
		func(c context.Context, _ provider.Snapshot) error { return p.provider.SetVolume(c, target) },
		func(_, snap provider.Snapshot) bool { return math.Abs(snap.Volume-target) <= 0.02 },
	)
}

// SetRepeat sets LoopStatus and waits for the reported mode to match.
func (p *player) SetRepeat(ctx context.Context, mode string) (provider.Snapshot, bool, error) {
	if !provider.ValidRepeat(mode) {
		return provider.Snapshot{}, false, fmt.Errorf("%w: invalid repeat mode", ErrUnsupported)
	}
	return p.run(ctx,
		func(s provider.Snapshot) bool { return s.Capabilities.Repeat },
		func(c context.Context, _ provider.Snapshot) error { return p.provider.SetRepeat(c, mode) },
		func(_, snap provider.Snapshot) bool { return snap.Repeat == mode },
	)
}

func (p *player) run(
	ctx context.Context,
	allow func(provider.Snapshot) bool,
	cmd func(context.Context, provider.Snapshot) error,
	done func(base, snap provider.Snapshot) bool,
) (provider.Snapshot, bool, error) {
	p.cmdMu.Lock()
	defer p.cmdMu.Unlock()

	base, err := p.State(ctx)
	if err != nil {
		return base, false, err
	}
	if !base.Available {
		return base, false, provider.ErrUnavailable
	}
	if base.Connection != provider.ConnectionConnected {
		return base, false, ErrStale
	}
	if !allow(base) {
		return base, false, ErrUnsupported
	}

	cmdCtx, cancel := context.WithTimeout(ctx, p.commandTimeout)
	err = cmd(cmdCtx, base)
	cancel()
	if err != nil {
		return base, false, err
	}

	deadline := p.now().Add(p.reconcileTimeout)
	last := base
	for {
		remain := deadline.Sub(p.now())
		if remain <= 0 {
			break
		}
		step := p.reconcileStep
		if remain < step {
			step = remain
		}
		timer := time.NewTimer(step)
		select {
		case <-ctx.Done():
			timer.Stop()
			return last, false, ctx.Err()
		case <-timer.C:
		}

		snap, err := p.State(ctx)
		if err != nil {
			return last, false, err
		}
		last = snap
		if snap.Available && snap.Connection == provider.ConnectionConnected && done(base, snap) {
			return snap, true, nil
		}
	}

	last.Warning = "Spotify returned success but the requested state was not observed; the command may have been ignored."
	return last, false, nil
}

func unavailableSnapshot(now time.Time, warning string) provider.Snapshot {
	return provider.Snapshot{
		Available:  false,
		Connection: provider.ConnectionDisconnected,
		UpdatedAt:  now.UTC(),
		Repeat:     provider.RepeatNone,
		Warning:    warning,
	}
}

func warningText(err error) string {
	msg := provider.CleanText(err.Error(), 240)
	if msg == "" {
		return "unknown provider error"
	}
	return msg
}

func trackMoved(base, snap provider.Snapshot) bool {
	if provider.TrackKey(base.Track) != provider.TrackKey(snap.Track) {
		return true
	}
	// Some items (notably ads) omit mpris:trackid. A large backwards jump is
	// still evidence that next/previous was applied.
	return base.PositionMs-snap.PositionMs > 2000
}

func abs64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
