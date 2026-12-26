package provider

import (
	"context"
	"fmt"
	"math"
	"sync"
	"time"
)

// Mock is an in-memory Provider for tests and for running the UI without a
// Spotify session. It intentionally mirrors the real provider's observable
// behaviour, including silent command failures via Ignore.
type Mock struct {
	mu          sync.Mutex
	available   bool
	playing     bool
	stopped     *bool
	tracks      []Track
	index       int
	override    *Track
	positionMs  int64
	volume      float64
	repeat      string
	caps        Capabilities
	ignore      map[string]bool
	snapshotErr error
	closed      bool
	now         func() time.Time
}

// NewMock returns a mock player with three synthetic tracks and every
// capability enabled.
func NewMock() *Mock {
	return &Mock{
		available: true,
		playing:   false,
		tracks: []Track{
			{Title: "Mock Track One", Artist: "Mock Artist", Album: "Mock Album", DurationMs: 200_000, TrackID: "mock:track:1"},
			{Title: "Mock Track Two", Artist: "Mock Artist", Album: "Mock Album Two", DurationMs: 180_000, TrackID: "mock:track:2"},
			{Title: "Mock Track Three", Artist: "Mock Artist", Album: "Mock Album Three", DurationMs: 220_000, TrackID: "mock:track:3"},
		},
		volume: 0.8,
		repeat: RepeatNone,
		caps: Capabilities{
			Play: true, Pause: true, Next: true, Previous: true,
			Seek: true, Volume: true, Repeat: true,
		},
		ignore: make(map[string]bool),
		now:    time.Now,
	}
}

// SetAvailable controls whether Snapshot returns ErrUnavailable.
func (m *Mock) SetAvailable(v bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.available = v
}

// SetSnapshotError makes Snapshot fail with err on every call. Pass nil to
// clear it. This simulates a provider that is present but unreadable.
func (m *Mock) SetSnapshotError(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.snapshotErr = err
}

// Ignore makes the named command return success without changing state. Valid
// names are play, pause, next, previous, seek, volume and repeat.
func (m *Mock) Ignore(command string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ignore[command] = true
}

// SetPlaying changes the playback state directly.
func (m *Mock) SetPlaying(v bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.playing = v
}

// SetStopped distinguishes a stopped player from a paused one. Without it the
// mock reports Stopped whenever it is not playing, matching the common login
// screen fixture.
func (m *Mock) SetStopped(v bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopped = &v
}

// SetPosition changes the position directly.
func (m *Mock) SetPosition(ms int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.positionMs = m.clampPosition(ms)
}

// SetVolume changes the volume directly.
func (m *Mock) SetVolumeValue(v float64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.volume = clamp01(v)
}

// SetRepeatValue changes the repeat mode directly.
func (m *Mock) SetRepeatValue(mode string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if ValidRepeat(mode) {
		m.repeat = mode
	}
}

// SetCapabilities replaces the advertised capabilities.
func (m *Mock) SetCapabilities(c Capabilities) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.caps = c
}

// SetTrack replaces the track at index i. It is used by tests that need
// artwork metadata or unusual durations.
func (m *Mock) SetTrack(i int, t Track) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if i >= 0 && i < len(m.tracks) {
		m.tracks[i] = t
	}
}

// PlayTrack makes t the current item and starts playback. The mock discovery
// bridge uses it so a bridge "play" is visible in /api/state during browser
// tests, matching what a real MPRIS provider reports. The fixture list stays
// immutable; Next/Previous consume the override so tests can always return to
// Mock Track One.
func (m *Mock) PlayTrack(t Track) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	m.available = true
	m.playing = true
	m.stopped = nil
	m.positionMs = 0
	m.override = &t
}

// Name implements Provider.
func (m *Mock) Name() string { return "mock" }

// Snapshot implements Provider.
func (m *Mock) Snapshot(ctx context.Context) (Snapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return Snapshot{}, ErrUnavailable
	}
	if err := ctx.Err(); err != nil {
		return Snapshot{}, err
	}
	if !m.available {
		return Snapshot{}, ErrUnavailable
	}
	if m.snapshotErr != nil {
		return Snapshot{}, m.snapshotErr
	}
	stopped := !m.playing
	if m.stopped != nil {
		stopped = *m.stopped
	}
	track := m.tracks[m.index]
	if m.override != nil {
		track = *m.override
	}
	snap := Snapshot{
		Available:    true,
		Connection:   ConnectionConnected,
		UpdatedAt:    m.now().UTC(),
		Playing:      m.playing,
		Stopped:      stopped,
		Track:        track,
		PositionMs:   m.positionMs,
		Volume:       m.volume,
		Repeat:       m.repeat,
		Capabilities: m.caps,
	}
	return SanitizeSnapshot(snap), nil
}

// Play implements Provider.
func (m *Mock) Play(ctx context.Context) error {
	return m.mutate(ctx, "play", func() { m.playing = true })
}

// Pause implements Provider.
func (m *Mock) Pause(ctx context.Context) error {
	return m.mutate(ctx, "pause", func() { m.playing = false })
}

// Next implements Provider.
func (m *Mock) Next(ctx context.Context) error {
	return m.mutate(ctx, "next", func() {
		if m.override != nil {
			m.override = nil
		} else {
			m.index = (m.index + 1) % len(m.tracks)
		}
		m.positionMs = 0
	})
}

// Previous implements Provider.
func (m *Mock) Previous(ctx context.Context) error {
	return m.mutate(ctx, "previous", func() {
		if m.override != nil {
			m.override = nil
		} else {
			m.index = (m.index - 1 + len(m.tracks)) % len(m.tracks)
		}
		m.positionMs = 0
	})
}

// Seek implements Provider.
func (m *Mock) Seek(ctx context.Context, trackID string, positionMs int64) error {
	return m.mutate(ctx, "seek", func() {
		current := m.tracks[m.index]
		if m.override != nil {
			current = *m.override
		}
		if trackID != "" && trackID != current.TrackID {
			return
		}
		m.positionMs = m.clampPosition(positionMs)
	})
}

// SetVolume implements Provider.
func (m *Mock) SetVolume(ctx context.Context, volume float64) error {
	return m.mutate(ctx, "volume", func() { m.volume = clamp01(volume) })
}

// SetRepeat implements Provider.
func (m *Mock) SetRepeat(ctx context.Context, mode string) error {
	if !ValidRepeat(mode) {
		return fmt.Errorf("invalid repeat mode %q", mode)
	}
	return m.mutate(ctx, "repeat", func() { m.repeat = mode })
}

// Close implements Provider.
func (m *Mock) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = true
	return nil
}

func (m *Mock) mutate(ctx context.Context, name string, fn func()) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if !m.available {
		return ErrUnavailable
	}
	if m.ignore[name] {
		return nil
	}
	fn()
	return nil
}

func (m *Mock) clampPosition(ms int64) int64 {
	if ms < 0 {
		return 0
	}
	d := m.tracks[m.index].DurationMs
	if d > 0 && ms > d {
		return d
	}
	return ms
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
