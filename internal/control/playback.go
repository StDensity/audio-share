package control

import (
	"strings"

	"audiostream/internal/provider"
)

// Playback states shown by the Now Playing UI. They combine the on-demand
// lifecycle state with the player's own readiness, because a running Spotify
// process is not the same as an authenticated, playable player: on the login
// screen MPRIS is still owned but CanPlay and CanPause are false.
const (
	PlaybackStopped       = "stopped"
	PlaybackStarting      = "starting"
	PlaybackStopping      = "stopping"
	PlaybackFailed        = "failed"
	PlaybackUnavailable   = "unavailable"
	PlaybackLoginRequired = "login_required"
	PlaybackReady         = "ready"
	PlaybackIdle          = "idle"
	PlaybackPlaying       = "playing"
)

// derivePlayback reconciles the lifecycle agent's process state with the MPRIS
// snapshot and the bridge's view of the Spotify session.
//
// A stopped player with no transport capabilities looks the same on the login
// screen and after a successful sign-in with no current item. The control only
// reports ready only after the bridge confirms the session. A new profile
// after QR display can indicate startup while confirmation is pending.
//
// A playing player is reported as playing even if CanPlay is false, because
// non-seekable items such as ads can still be in progress.
func derivePlayback(snap provider.Snapshot, lifecycle LifecycleStatus, session sessionStatus) string {
	switch lifecycle.State {
	case LifecycleStarting:
		return PlaybackStarting
	case LifecycleStopping:
		return PlaybackStopping
	case LifecycleFailed:
		return PlaybackFailed
	case LifecycleStopped:
		return PlaybackStopped
	}

	if !snap.Available {
		return PlaybackUnavailable
	}
	if snap.Playing {
		return PlaybackPlaying
	}
	if snap.Stopped && !snap.Capabilities.Play && !snap.Capabilities.Pause && session != sessionAuthenticated {
		if lifecycle.ProfileStarting && session == sessionUnknown {
			return PlaybackStarting
		}
		return PlaybackLoginRequired
	}
	if snap.Track.TrackID == "" && strings.TrimSpace(snap.Track.Title) == "" {
		return PlaybackReady
	}
	return PlaybackIdle
}
