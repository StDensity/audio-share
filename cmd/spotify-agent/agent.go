// Command spotify-agent owns the lifecycle of a Spotify process inside the
// disposable Spotify container. It exposes a small authenticated HTTP API on a
// Unix socket in the shared volume so the web-facing control service can
// request start and stop without any Docker socket access.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"
)

// State is the lifecycle state reported by the agent.
type State string

const (
	StateStopped  State = "stopped"
	StateStarting State = "starting"
	StateReady    State = "ready"
	StateStopping State = "stopping"
	StateFailed   State = "failed"
)

const maxErrorLength = 400

// Status is the JSON body returned by /status, /start, /stop and /touch.
type Status struct {
	ProfileStarting bool   `json:"profileStarting,omitempty"`
	State           State  `json:"state"`
	Since           string `json:"since"`
	LastActivity    string `json:"lastActivity,omitempty"`
	IdleTimeoutMs   int64  `json:"idleTimeoutMs"`
	ColdStartMs     int64  `json:"coldStartMs,omitempty"`
	Error           string `json:"error,omitempty"`
	PID             int    `json:"pid,omitempty"`
}

// Options are the Agent's dependencies. Launcher and Probe are required; Clock
// and Logger have production defaults. Proc enables adoption of a Spotify
// process left behind by a previous agent.
type Options struct {
	Config   Config
	Launcher Launcher
	Probe    Probe
	Proc     ProcTable
	LoginQR  *loginQRProvider
	Clock    Clock
	Logger   *slog.Logger
}

// Agent is the concurrency-safe Spotify lifecycle state machine.
type Agent struct {
	desktop  *desktopManager
	cfg      Config
	launcher Launcher
	probe    Probe
	proc     ProcTable
	loginQR  *loginQRProvider
	clock    Clock
	logger   *slog.Logger

	mu           sync.Mutex
	lastLoginQR  time.Time
	state        State
	since        time.Time
	lastActivity time.Time
	errMsg       string
	pid          int
	coldStartMs  int64
	current      *runHandle
	stopDone     chan struct{}
}

// runHandle ties one launched process to its exit watcher. done is closed by the
// watcher after Wait returns; exitErr is written before done is closed.
type runHandle struct {
	proc        Process
	done        chan struct{}
	stopping    bool
	terminating bool
}

// New constructs an agent in the stopped state. It does not launch Spotify.
func New(opts Options) (*Agent, error) {
	if opts.Launcher == nil {
		return nil, errors.New("spotify-agent: launcher is required")
	}
	if opts.Probe == nil {
		return nil, errors.New("spotify-agent: probe is required")
	}
	clock := opts.Clock
	if clock == nil {
		clock = SystemClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	cfg := opts.Config.withDefaults()
	return &Agent{
		cfg:      cfg,
		launcher: opts.Launcher,
		probe:    opts.Probe,
		proc:     opts.Proc,
		loginQR:  opts.LoginQR,
		clock:    clock,
		logger:   logger,
		state:    StateStopped,
		since:    clock.Now(),
	}, nil
}

// Status returns a read-only snapshot. It deliberately does not touch
// lastActivity, so background status polling cannot keep Spotify alive.
func (a *Agent) Status() Status {
	a.mu.Lock()
	st, shown := a.statusLocked(), a.lastLoginQR
	a.mu.Unlock()
	// On first sign-in Spotify creates its profile before the extension can
	// answer. Only inspect the directory timestamp, never names or credentials.
	// A pre-existing profile or an expired hint must not hide a login prompt.
	if st.State == StateReady && !shown.IsZero() && a.clock.Now().Sub(shown) < 90*time.Second {
		info, err := os.Stat(a.loginQR.usersDir)
		st.ProfileStarting = err == nil && info.IsDir() && info.ModTime().After(shown)
	}
	return st
}

// Adopt verifies a Spotify process left behind by a previous agent (for example
// after a supervisor restart) and adopts it instead of launching a duplicate.
// It must be called once at startup before the HTTP server begins serving. A
// PID is adopted only when the pidfile record, /proc/UID and executable/cmdline
// all verify it as the Spotify main process; otherwise the stale pidfile is
// removed and the agent stays stopped.
func (a *Agent) Adopt() Status {
	a.mu.Lock()
	if a.proc == nil || strings.TrimSpace(a.cfg.PIDFile) == "" || a.current != nil || a.state != StateStopped {
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	}

	info, source, ok := a.findExistingLocked()
	if !ok {
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	}
	proc := a.proc.Adopt(info)
	if proc == nil {
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	}

	now := a.clock.Now()
	rh := &runHandle{proc: proc, done: make(chan struct{})}
	a.current = rh
	a.pid = proc.Pid()
	a.state = StateStarting
	a.since = now
	a.lastActivity = now
	a.errMsg = ""
	a.coldStartMs = 0
	if err := writePIDFile(a.cfg.PIDFile, info); err != nil {
		a.logger.Warn("could not record adopted spotify pid", "path", a.cfg.PIDFile, "error", err)
	}
	st := a.statusLocked()
	a.mu.Unlock()

	a.logger.Info("adopted existing spotify process", "pid", info.Pid, "source", source, "startTime", info.StartTime)
	go a.watch(rh)
	go a.awaitReady(rh, now)
	return st
}

// findExistingLocked prefers the pidfile and falls back to an exact /proc scan.
// It removes a pidfile that cannot be verified. The caller must hold a.mu.
func (a *Agent) findExistingLocked() (ProcInfo, string, bool) {
	rec, err := readPIDFile(a.cfg.PIDFile)
	switch {
	case err == nil:
		info, lookupErr := a.proc.Lookup(rec.Pid, a.cfg.SpotifyBin)
		switch {
		case lookupErr != nil:
			a.logger.Warn("ignoring unverified spotify pidfile",
				"path", a.cfg.PIDFile, "pid", rec.Pid, "error", lookupErr)
			a.removePIDFileLocked()
		case rec.StartTime > 0 && info.StartTime > 0 && rec.StartTime != info.StartTime:
			a.logger.Warn("ignoring spotify pidfile with a reused pid",
				"path", a.cfg.PIDFile, "pid", rec.Pid)
			a.removePIDFileLocked()
		default:
			return info, "pidfile", true
		}
	case errors.Is(err, os.ErrNotExist):
		// No record; a scan may still find a live process after a crash that
		// happened before the pidfile was written.
	default:
		a.logger.Warn("ignoring unreadable spotify pidfile", "path", a.cfg.PIDFile, "error", err)
		a.removePIDFileLocked()
	}

	info, ok, scanErr := a.proc.Scan(a.cfg.SpotifyBin)
	if scanErr != nil {
		a.logger.Warn("scan for existing spotify process failed", "error", scanErr)
		return ProcInfo{}, "", false
	}
	if !ok {
		return ProcInfo{}, "", false
	}
	return info, "scan", true
}

func (a *Agent) removePIDFileLocked() {
	if err := removePIDFile(a.cfg.PIDFile); err != nil {
		a.logger.Warn("could not remove spotify pidfile", "path", a.cfg.PIDFile, "error", err)
	}
}

func (a *Agent) CaptureLoginQR(ctx context.Context) (loginQR, error) {
	if a.loginQR == nil {
		return loginQR{}, errLoginQRDisabled
	}
	if a.Status().State != StateReady {
		return loginQR{}, errLoginQRNotReady
	}
	required, err := a.probe.LoginRequired()
	if err != nil {
		return loginQR{}, err
	}
	if !required {
		return loginQR{}, errLoginQRNotReady
	}
	qr, err := a.loginQR.Capture(ctx)
	if err != nil {
		return loginQR{}, err
	}
	// Re-check after the capture: authentication may have completed while the
	// screenshot was taken.
	required, err = a.probe.LoginRequired()
	if err != nil {
		return loginQR{}, err
	}
	if !required {
		return loginQR{}, errLoginQRNotReady
	}
	a.mu.Lock()
	a.lastLoginQR = a.clock.Now()
	a.mu.Unlock()
	return qr, nil
}

// Start launches Spotify only from stopped or failed with no owned process. It
// is idempotent while starting, ready or stopping, and returns immediately after
// a successful launch (readiness is polled in the background).
func (a *Agent) Start() Status {
	a.mu.Lock()

	switch a.state {
	case StateStarting, StateReady, StateStopping:
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	case StateFailed:
		if a.current != nil {
			// A process that survived SIGKILL is still owned; never launch a
			// duplicate while it exists.
			st := a.statusLocked()
			a.mu.Unlock()
			return st
		}
	}

	requestedAt := a.clock.Now()
	a.state = StateStarting
	a.since = requestedAt
	a.lastActivity = requestedAt
	a.errMsg = ""
	a.coldStartMs = 0
	a.pid = 0

	proc, err := a.launcher.Start()
	if err != nil {
		a.state = StateFailed
		a.since = a.clock.Now()
		a.errMsg = boundedError(fmt.Errorf("launch spotify: %w", err))
		a.pid = 0
		a.coldStartMs = 0
		a.removePIDFileLocked()
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	}

	rh := &runHandle{proc: proc, done: make(chan struct{})}
	a.current = rh
	a.pid = proc.Pid()
	if strings.TrimSpace(a.cfg.PIDFile) != "" && a.proc != nil {
		info := ProcInfo{Pid: proc.Pid()}
		if snap, snapErr := a.proc.Describe(proc.Pid()); snapErr == nil {
			info = snap
		}
		if err := writePIDFile(a.cfg.PIDFile, info); err != nil {
			a.logger.Warn("could not write spotify pidfile", "path", a.cfg.PIDFile, "error", err)
		}
	}
	st := a.statusLocked()
	a.mu.Unlock()

	go a.watch(rh)
	go a.awaitReady(rh, requestedAt)
	return st
}

// Stop performs an explicit stop and waits for the stop sequence to finish. A
// manual stop is allowed to stop active playback. If the process is already
// stopping, it waits for that stop to complete. The inactivity loop uses the
// same mechanism, but only that loop refuses to stop while MPRIS reports
// playing.
func (a *Agent) Stop() Status {
	a.mu.Lock()

	switch a.state {
	case StateStopped:
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	case StateStopping:
		done := a.stopDone
		a.mu.Unlock()
		if done != nil {
			<-done
		}
		return a.Status()
	case StateFailed:
		if a.current != nil && a.current.terminating {
			// A failed start is already being reaped after its timeout. Wait
			// for that cleanup, then report stopped.
			done := a.stopDone
			a.mu.Unlock()
			if done != nil {
				<-done
			}
			return a.Stop()
		}
		if a.current == nil {
			a.state = StateStopped
			a.since = a.clock.Now()
			a.errMsg = ""
			a.pid = 0
			a.coldStartMs = 0
			st := a.statusLocked()
			a.mu.Unlock()
			return st
		}
	}

	rh := a.current
	if rh == nil {
		// Defensive: starting always has a handle once this lock is released.
		a.state = StateStopped
		a.since = a.clock.Now()
		a.errMsg = ""
		a.pid = 0
		a.coldStartMs = 0
		st := a.statusLocked()
		a.mu.Unlock()
		return st
	}

	a.beginStoppingLocked(rh)
	a.mu.Unlock()

	a.terminate(rh, StateStopped, "")
	return a.Status()
}

// Touch records explicit user activity. It never launches Spotify and changes
// no state other than lastActivity.
func (a *Agent) Touch() Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.lastActivity = a.clock.Now()
	return a.statusLocked()
}

// Run drives the inactivity check until ctx is cancelled. It never launches
// Spotify at agent boot.
func (a *Agent) Run(ctx context.Context) {
	ticker := a.clock.NewTicker(a.cfg.IdleCheckInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C():
			a.idleCheck()
		}
	}
}

func (a *Agent) watch(rh *runHandle) {
	err := rh.proc.Wait()
	close(rh.done)

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.current != rh || rh.stopping {
		return
	}
	switch a.state {
	case StateStarting, StateReady:
		a.current = nil
		a.pid = 0
		a.coldStartMs = 0
		a.state = StateFailed
		a.since = a.clock.Now()
		a.removePIDFileLocked()
		if err != nil {
			a.errMsg = boundedError(fmt.Errorf("spotify exited unexpectedly: %w", err))
		} else {
			a.errMsg = "spotify exited unexpectedly"
		}
	}
}

func (a *Agent) awaitReady(rh *runHandle, requestedAt time.Time) {
	if a.markReadyIfStarting(rh, requestedAt) {
		return
	}

	remaining := a.cfg.StartTimeout - a.clock.Now().Sub(requestedAt)
	if remaining <= 0 {
		a.failStart(rh, fmt.Errorf("spotify did not become ready within %s", a.cfg.StartTimeout))
		return
	}
	timer := a.clock.NewTimer(remaining)
	defer timer.Stop()
	ticker := a.clock.NewTicker(a.cfg.StartProbeInterval)
	defer ticker.Stop()

	for {
		select {
		case <-rh.done:
			return
		case <-timer.C():
			a.failStart(rh, fmt.Errorf("spotify did not become ready within %s", a.cfg.StartTimeout))
			return
		case <-ticker.C():
			if a.markReadyIfStarting(rh, requestedAt) {
				return
			}
		}
	}
}

func (a *Agent) markReadyIfStarting(rh *runHandle, requestedAt time.Time) bool {
	select {
	case <-rh.done:
		return false
	default:
	}
	ready, err := a.probe.Ready()
	if err != nil || !ready {
		return false
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.current != rh || a.state != StateStarting {
		return false
	}
	now := a.clock.Now()
	a.state = StateReady
	a.lastLoginQR = time.Time{}
	a.since = now
	a.errMsg = ""
	a.coldStartMs = now.Sub(requestedAt).Milliseconds()
	return true
}

func (a *Agent) failStart(rh *runHandle, cause error) {
	reason := boundedError(cause)
	a.mu.Lock()
	if a.current != rh || a.state != StateStarting {
		a.mu.Unlock()
		return
	}
	// Report failed immediately. The failed process is still owned and visible
	// by pid until the termination below reaps it, but it is marked terminating
	// so a concurrent /stop can wait rather than signal it twice.
	rh.stopping = true
	rh.terminating = true
	a.state = StateFailed
	a.since = a.clock.Now()
	a.errMsg = reason
	a.coldStartMs = 0
	if a.stopDone == nil {
		a.stopDone = make(chan struct{})
	}
	a.mu.Unlock()

	a.logger.Warn("spotify start failed", "error", reason)
	a.terminate(rh, StateFailed, reason)
}

// beginStoppingLocked moves to stopping and prevents the exit watcher from
// classifying the process exit as a failure. The caller must release the mutex
// before terminating.
func (a *Agent) beginStoppingLocked(rh *runHandle) {
	rh.stopping = true
	rh.terminating = true
	a.state = StateStopping
	a.since = a.clock.Now()
	a.errMsg = ""
	a.coldStartMs = 0
	if a.stopDone == nil {
		a.stopDone = make(chan struct{})
	}
}

// terminate escalates SIGTERM to SIGKILL after the stop timeout, then finalizes
// the state. Spotify ignores SIGTERM in the measured build, so the escalation is
// required for every stop, including after a failed start.
func (a *Agent) terminate(rh *runHandle, final State, errMsg string) {
	_ = rh.proc.SignalGroup(SignalTERM)
	if !a.waitForExit(rh, a.cfg.StopTimeout) {
		_ = rh.proc.SignalGroup(SignalKILL)
		if !a.waitForExit(rh, a.cfg.StopTimeout) {
			a.finalizeStop(rh, StateFailed, boundedError(errors.New("spotify did not exit after SIGKILL")))
			return
		}
	}
	a.finalizeStop(rh, final, errMsg)
}

func (a *Agent) waitForExit(rh *runHandle, timeout time.Duration) bool {
	timer := a.clock.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-rh.done:
		return true
	case <-timer.C():
		return false
	}
}

func (a *Agent) finalizeStop(rh *runHandle, final State, errMsg string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.current != rh {
		return
	}
	a.current = nil
	a.pid = 0
	a.coldStartMs = 0
	a.state = final
	a.since = a.clock.Now()
	a.errMsg = errMsg
	a.removePIDFileLocked()
	if a.stopDone != nil {
		close(a.stopDone)
		a.stopDone = nil
	}
}

func (a *Agent) idleCheck() {
	if a.desktop.Active() {
		a.Touch()
		return
	}
	a.mu.Lock()
	if a.state != StateReady || a.current == nil {
		a.mu.Unlock()
		return
	}
	rh := a.current
	observed := a.lastActivity
	timeout := a.cfg.IdleTimeout
	a.mu.Unlock()

	playing, err := a.probe.Playing()
	now := a.clock.Now()
	if err != nil {
		// Unreadable status is not evidence of inactivity. Never stop on it.
		a.logger.Warn("playback status unavailable; skipping inactivity check", "error", err)
		return
	}
	if playing {
		// Active playback keeps Spotify alive.
		a.mu.Lock()
		if a.state == StateReady && a.current == rh {
			a.lastActivity = now
		}
		a.mu.Unlock()
		return
	}
	if now.Sub(observed) < timeout {
		return
	}

	a.mu.Lock()
	if a.state != StateReady || a.current != rh || !a.lastActivity.Equal(observed) {
		// A user touched the session while we were probing; the new activity
		// gets a fresh timeout.
		a.mu.Unlock()
		return
	}
	a.beginStoppingLocked(rh)
	a.mu.Unlock()

	a.desktop.Stop()
	a.logger.Info("stopping spotify after inactivity", "idleTimeout", timeout)
	a.terminate(rh, StateStopped, "")
}

func (a *Agent) statusLocked() Status {
	st := Status{
		State:         a.state,
		IdleTimeoutMs: a.cfg.IdleTimeout.Milliseconds(),
	}
	if !a.since.IsZero() {
		st.Since = a.since.UTC().Format(time.RFC3339Nano)
	}
	if !a.lastActivity.IsZero() {
		st.LastActivity = a.lastActivity.UTC().Format(time.RFC3339Nano)
	}
	if a.coldStartMs > 0 {
		st.ColdStartMs = a.coldStartMs
	}
	if a.errMsg != "" {
		st.Error = a.errMsg
	}
	if a.pid > 0 {
		st.PID = a.pid
	}
	return st
}

// boundedError makes an error safe to expose in status JSON and logs: no
// newlines, a fixed maximum length, and no unbounded process output.
func boundedError(err error) string {
	if err == nil {
		return ""
	}
	s := strings.Join(strings.Fields(err.Error()), " ")
	runes := []rune(s)
	if len(runes) > maxErrorLength {
		s = string(runes[:maxErrorLength-3]) + "..."
	}
	return s
}
