// Package provider defines the small, provider-neutral player interface used by
// the control service. This repository ships an MPRIS-backed implementation and
// an in-memory mock for tests. The provider deliberately exposes only controls
// that were validated against the real Spotify client: play, pause, next,
// previous, absolute seek, volume and repeat. Shuffle, stop, rate and relative
// seek are not part of this interface because MPRIS did not apply them
// reliably.
package provider

import (
	"context"
	"errors"
	"time"
)

// Connection states reported in a Snapshot.
const (
	ConnectionConnected    = "connected"
	ConnectionStale        = "stale"
	ConnectionDisconnected = "disconnected"
)

// Repeat modes exposed by the control API.
const (
	RepeatNone    = "none"
	RepeatTrack   = "track"
	RepeatContext = "context"
)

// ErrUnavailable means the provider (for example the Spotify player) has no
// owner or is not running. The control service translates it to HTTP 503.
var ErrUnavailable = errors.New("provider unavailable")

// Track is the metadata subset the Now Playing UI needs. Strings have already
// been length-bounded and stripped of control characters by SanitizeSnapshot.
type Track struct {
	Title      string `json:"title"`
	Artist     string `json:"artist"`
	Album      string `json:"album"`
	ArtworkURL string `json:"artworkUrl"`
	DurationMs int64  `json:"durationMs"`
	TrackID    string `json:"trackId"`
}

// Capabilities describes which controls the provider says are currently
// usable. The UI disables everything that is false.
type Capabilities struct {
	Play     bool `json:"play"`
	Pause    bool `json:"pause"`
	Next     bool `json:"next"`
	Previous bool `json:"previous"`
	Seek     bool `json:"seek"`
	Volume   bool `json:"volume"`
	Repeat   bool `json:"repeat"`
}

// Snapshot is a point-in-time view of the player.
type Snapshot struct {
	Available  bool
	Connection string
	UpdatedAt  time.Time
	Playing    bool
	// Stopped is true only when the provider reports PlaybackStatus=Stopped.
	// A paused non-seekable item is not stopped; the login gate relies on this
	// distinction.
	Stopped      bool
	Track        Track
	PositionMs   int64
	Volume       float64
	Repeat       string
	Capabilities Capabilities
	Warning      string
}

// Provider is a controllable player. Implementations must be safe for
// concurrent Snapshot calls and for one command at a time; the control service
// serialises commands itself.
type Provider interface {
	Name() string
	Snapshot(ctx context.Context) (Snapshot, error)
	Play(ctx context.Context) error
	Pause(ctx context.Context) error
	Next(ctx context.Context) error
	Previous(ctx context.Context) error
	Seek(ctx context.Context, trackID string, positionMs int64) error
	SetVolume(ctx context.Context, volume float64) error
	SetRepeat(ctx context.Context, mode string) error
	Close() error
}

// ValidRepeat reports whether mode is one of the exposed repeat modes.
func ValidRepeat(mode string) bool {
	switch mode {
	case RepeatNone, RepeatTrack, RepeatContext:
		return true
	default:
		return false
	}
}

// TrackKey returns a stable comparison key for a track. Spotify sometimes omits
// mpris:trackid for non-track items (for example ads), so the metadata is used
// as a fallback.
func TrackKey(t Track) string {
	if t.TrackID != "" {
		return t.TrackID
	}
	return t.Title + "\x00" + t.Artist
}
