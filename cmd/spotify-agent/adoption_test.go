package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newAgentWithProc(t *testing.T, launcher *fakeLauncher, probe *fakeProbe, clock *fakeClock, proc ProcTable, pidFile string) *Agent {
	t.Helper()
	cfg := testConfig()
	cfg.PIDFile = pidFile
	agent, err := New(Options{
		Config:   cfg,
		Launcher: launcher,
		Probe:    probe,
		Proc:     proc,
		Clock:    clock,
		Logger:   discardLogger(),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return agent
}

func writeTestPIDFile(t *testing.T, path string, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write pidfile: %v", err)
	}
}

func assertPIDFileGone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pidfile still exists (err=%v)", err)
	}
}

func TestAdoptLivePidfileProcessAndStop(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	proc := newFakeProcTable()
	info := ProcInfo{Pid: 4321, PGID: 4321, StartTime: 99}
	proc.setLive(info)
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "4321 99\n")

	agent := newAgentWithProc(t, launcher, probe, clock, proc, pidFile)
	st := agent.Adopt()
	if st.State != StateStarting {
		t.Fatalf("adopt state = %s, want starting", st.State)
	}
	if st.PID != 4321 {
		t.Fatalf("adopt pid = %d, want 4321", st.PID)
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 0 {
		t.Fatalf("launches = %d, want 0", launcher.startCount())
	}

	// A /start after adoption must not launch a second client.
	st = agent.Start()
	if st.State != StateReady && st.State != StateStarting {
		t.Fatalf("start after adoption = %s", st.State)
	}
	if launcher.startCount() != 0 {
		t.Fatalf("launches after /start = %d, want 0", launcher.startCount())
	}

	st = agent.Stop()
	if st.State != StateStopped {
		t.Fatalf("stop state = %s, want stopped", st.State)
	}
	if st.PID != 0 {
		t.Fatalf("stop pid = %d, want 0", st.PID)
	}
	adopted := proc.adoptedProcess(4321)
	if adopted == nil {
		t.Fatal("adopted process was not created")
	}
	if !adopted.hasSignal(SignalTERM) {
		t.Fatal("adopted process did not receive SIGTERM")
	}
	assertPIDFileGone(t, pidFile)
}

func TestAdoptStalePidfileIsRemoved(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	proc := newFakeProcTable() // nothing live, nothing to scan
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "999999 1\n")

	agent := newAgentWithProc(t, launcher, probe, clock, proc, pidFile)
	if st := agent.Adopt(); st.State != StateStopped {
		t.Fatalf("adopt state = %s, want stopped", st.State)
	}
	assertPIDFileGone(t, pidFile)
	if launcher.startCount() != 0 {
		t.Fatalf("launches = %d, want 0", launcher.startCount())
	}
}

func TestAdoptMalformedPidfileIsRemoved(t *testing.T) {
	clock := newFakeClock()
	proc := newFakeProcTable()
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "not-a-pid\n")

	agent := newAgentWithProc(t, newFakeLauncher(), &fakeProbe{}, clock, proc, pidFile)
	if st := agent.Adopt(); st.State != StateStopped {
		t.Fatalf("adopt state = %s, want stopped", st.State)
	}
	assertPIDFileGone(t, pidFile)
}

func TestAdoptFallsBackToScanAndRewritesPidfile(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	proc := newFakeProcTable()
	proc.setScan(ProcInfo{Pid: 2222, PGID: 2222, StartTime: 7})
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "111 2\n")

	agent := newAgentWithProc(t, launcher, probe, clock, proc, pidFile)
	st := agent.Adopt()
	if st.PID != 2222 {
		t.Fatalf("adopted pid = %d, want scan result 2222", st.PID)
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 0 {
		t.Fatalf("launches = %d, want 0", launcher.startCount())
	}
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("read rewritten pidfile: %v", err)
	}
	if got := strings.TrimSpace(string(data)); got != "2222 7" {
		t.Fatalf("pidfile = %q, want %q", got, "2222 7")
	}
	agent.Stop()
}

func TestAdoptRejectsWrongIdentity(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	proc := newFakeProcTable()
	proc.setLookupErr(4321, errProcUID)
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "4321 99\n")

	agent := newAgentWithProc(t, launcher, &fakeProbe{ready: true}, clock, proc, pidFile)
	if st := agent.Adopt(); st.State != StateStopped || st.PID != 0 {
		t.Fatalf("adopt = %+v, want stopped with no pid", st)
	}
	assertPIDFileGone(t, pidFile)
	if launcher.startCount() != 0 {
		t.Fatalf("launches = %d, want 0", launcher.startCount())
	}
}

func TestAdoptRejectsReusedPIDStartTime(t *testing.T) {
	clock := newFakeClock()
	proc := newFakeProcTable()
	// The pidfile records a different kernel start time than the live PID.
	proc.setLive(ProcInfo{Pid: 4321, PGID: 4321, StartTime: 200})
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "4321 100\n")

	agent := newAgentWithProc(t, newFakeLauncher(), &fakeProbe{ready: true}, clock, proc, pidFile)
	if st := agent.Adopt(); st.State != StateStopped {
		t.Fatalf("adopt state = %s, want stopped", st.State)
	}
	assertPIDFileGone(t, pidFile)
}

func TestAdoptDoesNotLaunchDuplicateWhileStarting(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{} // not ready yet
	proc := newFakeProcTable()
	proc.setLive(ProcInfo{Pid: 4321, PGID: 4321, StartTime: 99})
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "4321 99\n")

	agent := newAgentWithProc(t, launcher, probe, clock, proc, pidFile)
	if st := agent.Adopt(); st.State != StateStarting {
		t.Fatalf("adopt state = %s, want starting", st.State)
	}

	for i := 0; i < 5; i++ {
		if st := agent.Start(); st.State != StateStarting {
			t.Fatalf("start during adoption = %s, want starting", st.State)
		}
	}
	if launcher.startCount() != 0 {
		t.Fatalf("launches = %d, want 0", launcher.startCount())
	}

	probe.setReady(true)
	advanceUntilState(t, clock, agent, StateReady, time.Second)
	agent.Stop()
}

func TestAdoptedUnexpectedExitFailsAndAllowsRestart(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	probe := &fakeProbe{ready: true}
	proc := newFakeProcTable()
	proc.setLive(ProcInfo{Pid: 4321, PGID: 4321, StartTime: 99})
	proc.setDescribed(ProcInfo{Pid: 1001, PGID: 1001, StartTime: 5})
	launcher.termExits = true
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")
	writeTestPIDFile(t, pidFile, "4321 99\n")

	agent := newAgentWithProc(t, launcher, probe, clock, proc, pidFile)
	agent.Adopt()
	waitForState(t, agent, StateReady)

	proc.adoptedProcess(4321).exit(errors.New("crashed"))
	st := waitForState(t, agent, StateFailed)
	if st.PID != 0 {
		t.Fatalf("failed pid = %d, want 0", st.PID)
	}
	assertPIDFileGone(t, pidFile)

	if st := agent.Start(); st.State != StateStarting {
		t.Fatalf("restart state = %s, want starting", st.State)
	}
	waitForState(t, agent, StateReady)
	if launcher.startCount() != 1 {
		t.Fatalf("launches = %d, want 1", launcher.startCount())
	}
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("read pidfile after launch: %v", err)
	}
	if got := strings.TrimSpace(string(data)); got != "1001 5" {
		t.Fatalf("pidfile = %q, want %q", got, "1001 5")
	}
	agent.Stop()
	assertPIDFileGone(t, pidFile)
}

func TestPidfileWrittenOnLaunchAndRemovedOnStop(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.termExits = true
	probe := &fakeProbe{ready: true}
	proc := newFakeProcTable()
	proc.setDescribed(ProcInfo{Pid: 1001, PGID: 1001, StartTime: 42})
	pidFile := filepath.Join(t.TempDir(), "spotify.pid")

	agent := newAgentWithProc(t, launcher, probe, clock, proc, pidFile)
	if st := agent.Start(); st.State != StateStarting {
		t.Fatalf("start state = %s", st.State)
	}
	waitForState(t, agent, StateReady)

	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("pidfile not written: %v", err)
	}
	if got := strings.TrimSpace(string(data)); got != "1001 42" {
		t.Fatalf("pidfile = %q, want %q", got, "1001 42")
	}

	agent.Stop()
	assertPIDFileGone(t, pidFile)
}

func TestPidfileRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "spotify.pid")
	if err := writePIDFile(path, ProcInfo{Pid: 1234, StartTime: 5678}); err != nil {
		t.Fatalf("write: %v", err)
	}
	rec, err := readPIDFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if rec.Pid != 1234 || rec.StartTime != 5678 {
		t.Fatalf("record = %+v", rec)
	}
	if err := removePIDFile(path); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if _, err := readPIDFile(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read after remove = %v", err)
	}
}
