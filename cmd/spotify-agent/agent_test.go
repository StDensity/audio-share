package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestConcurrentStartCollapsesToOneLaunch(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{}
	agent := newTestAgent(t, launcher, probe, clock)

	const callers = 16
	results := make(chan Status, callers)
	var wg sync.WaitGroup
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results <- agent.Start()
		}()
	}
	wg.Wait()
	close(results)

	if got := launcher.startCount(); got != 1 {
		t.Fatalf("launches = %d, want 1", got)
	}
	for st := range results {
		if st.State != StateStarting && st.State != StateReady {
			t.Fatalf("Start state = %s, want starting or ready", st.State)
		}
	}

	proc := launcher.lastProcess()
	proc.exit(nil)
	waitForState(t, agent, StateFailed)
}

func TestStartReachesReadyAndRecordsColdStart(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{}
	agent := newTestAgent(t, launcher, probe, clock)

	st := agent.Start()
	if st.State != StateStarting {
		t.Fatalf("Start state = %s, want starting", st.State)
	}
	if st.PID == 0 {
		t.Fatal("starting status has no pid")
	}

	// Let virtual time pass before the player appears so coldStartMs is
	// non-zero and measured from the /start request.
	clock.Advance(2 * time.Second)
	probe.setReady(true)
	st = advanceUntilState(t, clock, agent, StateReady, 500*time.Millisecond)
	if st.PID == 0 {
		t.Fatal("ready status has no pid")
	}
	if st.ColdStartMs <= 0 {
		t.Fatalf("coldStartMs = %d, want > 0", st.ColdStartMs)
	}
	if st.Error != "" {
		t.Fatalf("error = %q", st.Error)
	}
	if st.Since == "" || st.LastActivity == "" {
		t.Fatalf("missing timestamps: %+v", st)
	}
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d", launcher.startCount())
	}

	launcher.lastProcess().exit(nil)
	waitForState(t, agent, StateFailed)
}

func TestStartTimeoutFailsAndKillsProcess(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{} // never ready
	agent := newTestAgent(t, launcher, probe, clock)

	if st := agent.Start(); st.State != StateStarting {
		t.Fatalf("Start state = %s", st.State)
	}
	st := advanceUntilState(t, clock, agent, StateFailed, time.Second)
	if !strings.Contains(st.Error, "did not become ready") {
		t.Fatalf("error = %q", st.Error)
	}
	proc := launcher.lastProcess()
	// The reported state flips to failed at the start timeout, while the
	// timed-out process is still being reaped. Advance until its pid is gone.
	advanceUntil(t, clock, func() bool {
		return agent.Status().PID == 0 && proc.hasSignal(SignalKILL)
	}, time.Second)
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d, want 1", launcher.startCount())
	}
	if !proc.hasSignal(SignalTERM) || !proc.hasSignal(SignalKILL) {
		t.Fatalf("signals = TERM:%v KILL:%v, want both", proc.hasSignal(SignalTERM), proc.hasSignal(SignalKILL))
	}
}

func TestLaunchFailureTransitionsToFailedAndCanRetry(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.setErr(errors.New("exec: spotify not found"))
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	st := agent.Start()
	if st.State != StateFailed {
		t.Fatalf("state = %s, want failed", st.State)
	}
	if !strings.Contains(st.Error, "launch spotify") {
		t.Fatalf("error = %q", st.Error)
	}
	if st.PID != 0 {
		t.Fatalf("pid = %d", st.PID)
	}

	launcher.setErr(nil)
	st = agent.Start()
	if st.State != StateStarting {
		t.Fatalf("retry state = %s, want starting", st.State)
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 2 {
		t.Fatalf("launches = %d, want 2", launcher.startCount())
	}
	launcher.lastProcess().exit(nil)
	waitForState(t, agent, StateFailed)
}

func TestUnexpectedExitBecomesFailed(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	startReady(t, agent, probe)
	proc := launcher.lastProcess()
	proc.exit(errors.New("crashed"))

	st := waitForState(t, agent, StateFailed)
	if !strings.Contains(st.Error, "exited unexpectedly") {
		t.Fatalf("error = %q", st.Error)
	}
	if st.PID != 0 {
		t.Fatalf("pid = %d", st.PID)
	}

	// A failed agent with no owned process may start a fresh instance.
	if st := agent.Start(); st.State != StateStarting {
		t.Fatalf("restart state = %s", st.State)
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 2 {
		t.Fatalf("launches = %d, want 2", launcher.startCount())
	}
	launcher.lastProcess().exit(nil)
}

func TestStopEscalatesToSIGKILLAndStops(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher() // Spotify-like: ignores SIGTERM
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	startReady(t, agent, probe)
	proc := launcher.lastProcess()

	done := make(chan Status, 1)
	go func() { done <- agent.Stop() }()

	waitFor(t, "SIGTERM", func() bool { return proc.hasSignal(SignalTERM) })
	if st := agent.Status(); st.State != StateStopping {
		t.Fatalf("state during stop = %s, want stopping", st.State)
	}
	if st := agent.Start(); st.State != StateStopping {
		t.Fatalf("start during stopping = %s, want stopping", st.State)
	}
	if launcher.startCount() != 1 {
		t.Fatal("start during stopping launched a duplicate")
	}

	// Advance past SPOTIFY_STOP_TIMEOUT so the agent escalates to SIGKILL.
	advanceUntilSignal(t, clock, proc, SignalKILL, time.Second)

	var st Status
	select {
	case st = <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Stop did not return")
	}
	if st.State != StateStopped {
		t.Fatalf("state = %s, want stopped", st.State)
	}
	if st.PID != 0 {
		t.Fatalf("pid = %d, want 0", st.PID)
	}
	if !proc.hasSignal(SignalTERM) || !proc.hasSignal(SignalKILL) {
		t.Fatal("expected SIGTERM followed by SIGKILL")
	}

	if st := agent.Start(); st.State != StateStarting {
		t.Fatalf("restart state = %s", st.State)
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 2 {
		t.Fatalf("launches = %d, want 2", launcher.startCount())
	}
	launcher.lastProcess().exit(nil)
}

func advanceUntilSignal(t *testing.T, clock *fakeClock, proc *fakeProcess, want Signal, step time.Duration) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if proc.hasSignal(want) {
			return
		}
		clock.Advance(step)
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", want)
}

func TestStopWhenAlreadyStoppedOrFailed(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{}
	agent := newTestAgent(t, launcher, probe, clock)

	if st := agent.Stop(); st.State != StateStopped {
		t.Fatalf("state = %s, want stopped", st.State)
	}
	if launcher.startCount() != 0 {
		t.Fatal("Stop launched a process")
	}

	launcher.setErr(errors.New("launch failed"))
	if st := agent.Start(); st.State != StateFailed {
		t.Fatalf("state = %s, want failed", st.State)
	}
	st := agent.Stop()
	if st.State != StateStopped {
		t.Fatalf("state = %s, want stopped", st.State)
	}
	if st.Error != "" {
		t.Fatalf("error = %q, want cleared", st.Error)
	}
}

func TestTouchNeverLaunchesAndResetsActivity(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	st := agent.Touch()
	if st.State != StateStopped {
		t.Fatalf("state = %s, want stopped", st.State)
	}
	if st.LastActivity == "" {
		t.Fatal("touch did not set lastActivity")
	}
	if launcher.startCount() != 0 {
		t.Fatal("touch launched Spotify")
	}

	ready := startReady(t, agent, probe)
	first := ready.LastActivity
	clock.Advance(3 * time.Second)
	st = agent.Touch()
	if st.State != StateReady {
		t.Fatalf("state = %s", st.State)
	}
	if st.LastActivity == first {
		t.Fatal("touch did not advance lastActivity")
	}
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d", launcher.startCount())
	}
	launcher.lastProcess().exit(nil)
}

func TestStatusDoesNotTouchActivity(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	startReady(t, agent, probe)
	before := agent.Status()
	clock.Advance(20 * time.Second)
	after := agent.Status()
	if after.LastActivity != before.LastActivity {
		t.Fatalf("status changed lastActivity: %q -> %q", before.LastActivity, after.LastActivity)
	}
	launcher.lastProcess().exit(nil)
}

func TestInactivityStopsWhenNotPlaying(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.termExits = true
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go agent.Run(ctx)

	startReady(t, agent, probe)
	probe.setPlaying(false)

	st := advanceUntilState(t, clock, agent, StateStopped, time.Second)
	if st.PID != 0 {
		t.Fatalf("pid = %d", st.PID)
	}
	proc := launcher.lastProcess()
	if !proc.hasSignal(SignalTERM) {
		t.Fatal("inactivity stop did not signal the process group")
	}
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d", launcher.startCount())
	}
}

func TestInactivityNeverStopsDuringPlayback(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.termExits = true
	probe := &fakeProbe{ready: true, playing: true}
	agent := newTestAgent(t, launcher, probe, clock)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go agent.Run(ctx)

	startReady(t, agent, probe)
	for i := 0; i < 30; i++ {
		clock.Advance(time.Second)
		time.Sleep(time.Millisecond)
	}

	st := agent.Status()
	if st.State != StateReady {
		t.Fatalf("state = %s, want ready", st.State)
	}
	proc := launcher.lastProcess()
	if proc.hasSignal(SignalTERM) || proc.hasSignal(SignalKILL) {
		t.Fatal("playing session was stopped by inactivity")
	}
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d", launcher.startCount())
	}
	proc.exit(nil)
}

func TestInactivityFailsSafeWhenStatusUnreadable(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.termExits = true
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go agent.Run(ctx)

	startReady(t, agent, probe)
	probe.setPlayingErr(errors.New("session bus unavailable"))

	for i := 0; i < 30; i++ {
		clock.Advance(time.Second)
		time.Sleep(time.Millisecond)
	}

	if st := agent.Status(); st.State != StateReady {
		t.Fatalf("state = %s, want ready", st.State)
	}
	proc := launcher.lastProcess()
	if proc.hasSignal(SignalTERM) || proc.hasSignal(SignalKILL) {
		t.Fatal("unreadable MPRIS status caused a stop")
	}
	proc.exit(nil)
}
