package control

import (
	"testing"

	"audiostream/internal/provider"
)

func connectedSnapshot(playing bool, caps provider.Capabilities, track provider.Track) provider.Snapshot {
	return provider.Snapshot{
		Available:    true,
		Connection:   provider.ConnectionConnected,
		Playing:      playing,
		Stopped:      !playing,
		Capabilities: caps,
		Track:        track,
	}
}

func TestProfileStartupIsNotAuthentication(t *testing.T) {
	snap := connectedSnapshot(false, provider.Capabilities{}, provider.Track{})
	lifecycle := LifecycleStatus{State: LifecycleReady, ProfileStarting: true}
	for session, want := range map[sessionStatus]string{
		sessionUnknown:         PlaybackStarting,
		sessionAuthenticated:   PlaybackReady,
		sessionUnauthenticated: PlaybackLoginRequired,
	} {
		if got := derivePlayback(snap, lifecycle, session); got != want {
			t.Errorf("session %v got %q want %q", session, got, want)
		}
	}
}

func TestDerivePlayback(t *testing.T) {
	caps := provider.Capabilities{Play: true, Pause: true, Next: true, Previous: true, Seek: true, Volume: true, Repeat: true}
	noCaps := provider.Capabilities{}
	track := provider.Track{Title: "Track", TrackID: "/track/1"}

	tests := []struct {
		name      string
		snap      provider.Snapshot
		lifecycle string
		session   sessionStatus
		want      string
	}{
		{name: "stopped", snap: provider.Snapshot{}, lifecycle: LifecycleStopped, want: PlaybackStopped},
		{name: "starting", snap: provider.Snapshot{}, lifecycle: LifecycleStarting, want: PlaybackStarting},
		{name: "stopping", snap: connectedSnapshot(true, caps, track), lifecycle: LifecycleStopping, want: PlaybackStopping},
		{name: "failed", snap: provider.Snapshot{}, lifecycle: LifecycleFailed, want: PlaybackFailed},
		{name: "unavailable", snap: provider.Snapshot{}, lifecycle: LifecycleReady, want: PlaybackUnavailable},
		{name: "stale connection keeps the last known state", snap: provider.Snapshot{Available: true, Connection: provider.ConnectionStale, Capabilities: caps, Track: track}, lifecycle: LifecycleReady, want: PlaybackIdle},
		{name: "login required", snap: connectedSnapshot(false, noCaps, track), lifecycle: LifecycleReady, want: PlaybackLoginRequired},
		{name: "paused non-seekable item is idle, not login", snap: provider.Snapshot{Available: true, Connection: provider.ConnectionConnected, Stopped: false, Capabilities: noCaps, Track: track}, lifecycle: LifecycleReady, want: PlaybackIdle},
		{name: "login required with stale metadata", snap: connectedSnapshot(false, noCaps, track), lifecycle: LifecycleUnavailable, want: PlaybackLoginRequired},
		{name: "authenticated session without a track is ready", snap: connectedSnapshot(false, noCaps, provider.Track{}), lifecycle: LifecycleReady, session: sessionAuthenticated, want: PlaybackReady},
		{name: "authenticated session with stale metadata is idle", snap: connectedSnapshot(false, noCaps, track), lifecycle: LifecycleReady, session: sessionAuthenticated, want: PlaybackIdle},
		{name: "unauthenticated session stays login required", snap: connectedSnapshot(false, noCaps, provider.Track{}), lifecycle: LifecycleReady, session: sessionUnauthenticated, want: PlaybackLoginRequired},
		{name: "unknown session stays login required", snap: connectedSnapshot(false, noCaps, provider.Track{}), lifecycle: LifecycleReady, session: sessionUnknown, want: PlaybackLoginRequired},
		{name: "authenticated session does not override playing", snap: connectedSnapshot(true, noCaps, provider.Track{}), lifecycle: LifecycleReady, session: sessionAuthenticated, want: PlaybackPlaying},
		{name: "playing wins over missing caps", snap: connectedSnapshot(true, noCaps, track), lifecycle: LifecycleReady, want: PlaybackPlaying},
		{name: "playing", snap: connectedSnapshot(true, caps, track), lifecycle: LifecycleReady, want: PlaybackPlaying},
		{name: "ready without a track", snap: connectedSnapshot(false, caps, provider.Track{}), lifecycle: LifecycleReady, want: PlaybackReady},
		{name: "idle with a paused track", snap: connectedSnapshot(false, caps, track), lifecycle: LifecycleReady, want: PlaybackIdle},
		{name: "no lifecycle agent", snap: connectedSnapshot(false, caps, track), lifecycle: LifecycleUnavailable, want: PlaybackIdle},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := derivePlayback(tc.snap, LifecycleStatus{State: tc.lifecycle}, tc.session)
			if got != tc.want {
				t.Fatalf("derivePlayback() = %q, want %q", got, tc.want)
			}
		})
	}
}
