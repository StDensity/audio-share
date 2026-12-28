package control

import (
	"context"
	"sync"
	"time"

	"audiostream/internal/provider"
)

// sessionStatus is the bridge's view of the Spotify account session. Unknown
// is deliberately distinct from unauthenticated: a missing bridge, an old
// extension or a transient failure must not be treated as proof that the user
// signed out.
type sessionStatus int

const (
	sessionUnknown sessionStatus = iota
	sessionAuthenticated
	sessionUnauthenticated
)

const (
	// The session probe is a single allowlisted bridge command. It is cheap
	// compared with screenshots or discovery, but it still crosses the extension
	// poll loop, so state polling caches the result.
	// A cold Spotify renderer can take over a second to service a poll.
	// Leave room within the control state request's 2.5 second deadline.
	sessionProbeTimeout       = 2 * time.Second
	sessionAuthenticatedTTL   = 15 * time.Second
	sessionUnauthenticatedTTL = time.Second
	sessionUnknownTTL         = time.Second
)

// bridgeSessionPayload is the minimal, non-sensitive response returned by the
// extension. It never carries a username, token or profile data.
type bridgeSessionPayload struct {
	Known         bool `json:"known"`
	Authenticated bool `json:"authenticated"`
}

type sessionResolver struct {
	bridge bridgeAPI
	now    func() time.Time

	mu        sync.Mutex
	status    sessionStatus
	checkedAt time.Time
	have      bool
	inflight  chan struct{}
}

func newSessionResolver(bridge bridgeAPI) *sessionResolver {
	return &sessionResolver{bridge: bridge, now: time.Now}
}

// resolve returns the cached session status or probes the bridge when the
// cached value has expired. The probe is only reached while MPRIS
// looks like the login screen, so normal playback polling never calls the
// bridge for session state.
func (r *sessionResolver) resolve(ctx context.Context) sessionStatus {
	if r == nil || r.bridge == nil {
		return sessionUnknown
	}

	r.mu.Lock()
	now := r.now()
	if r.have && now.Sub(r.checkedAt) < r.ttl(r.status) {
		status := r.status
		r.mu.Unlock()
		return status
	}
	if r.inflight != nil {
		// Coalesce concurrent state requests onto one bridge probe. The first
		// caller releases the lock while it waits for the extension.
		wait := r.inflight
		r.mu.Unlock()
		select {
		case <-wait:
			return r.cached()
		case <-ctx.Done():
			return sessionUnknown
		}
	}
	wait := make(chan struct{})
	r.inflight = wait
	r.mu.Unlock()

	probeCtx, cancel := context.WithTimeout(ctx, sessionProbeTimeout)
	var payload bridgeSessionPayload
	err := r.bridge.call(probeCtx, "session", nil, &payload)
	cancel()

	r.mu.Lock()
	switch {
	case err != nil:
		r.status = sessionUnknown
	case !payload.Known:
		r.status = sessionUnknown
	case payload.Authenticated:
		r.status = sessionAuthenticated
	default:
		r.status = sessionUnauthenticated
	}
	r.checkedAt = r.now()
	r.have = true
	r.inflight = nil
	close(wait)
	status := r.status
	r.mu.Unlock()
	return status
}

// cached returns the last observed session status without touching the bridge.
// It is used for mutation responses so a successful command does not trigger an
// extra probe while the next state poll refreshes the cache.
func (r *sessionResolver) cached() sessionStatus {
	if r == nil {
		return sessionUnknown
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.have || r.now().Sub(r.checkedAt) >= r.ttl(r.status) {
		return sessionUnknown
	}
	return r.status
}

func (r *sessionResolver) ttl(status sessionStatus) time.Duration {
	switch status {
	case sessionAuthenticated:
		return sessionAuthenticatedTTL
	case sessionUnauthenticated:
		return sessionUnauthenticatedTTL
	default:
		return sessionUnknownTTL
	}
}

// resolvePlaybackSession only probes the bridge when the MPRIS shape would
// otherwise be reported as login_required. Playback with usable transport, a
// playing item, a stale connection or a stopped lifecycle is never affected.
func (s *Server) resolvePlaybackSession(ctx context.Context, snap provider.Snapshot, lifecycle LifecycleStatus) sessionStatus {
	// The profile hint only changes presentation. Keep probing until Spotify
	// confirms whether the session is authenticated.
	lifecycle.ProfileStarting = false
	if s.session == nil || derivePlayback(snap, lifecycle, sessionUnknown) != PlaybackLoginRequired {
		return sessionUnknown
	}
	return s.session.resolve(ctx)
}

func (s *Server) cachedSession() sessionStatus {
	if s.session == nil {
		return sessionUnknown
	}
	return s.session.cached()
}
