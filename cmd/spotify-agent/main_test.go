package main

import (
	"testing"
	"time"
)

func TestStopAgentBoundedStopsSpotify(t *testing.T) {
	clock := newFakeClock()
	launcher := newFakeLauncher()
	launcher.termExits = true
	probe := &fakeProbe{ready: true}
	agent := newTestAgent(t, launcher, probe, clock)
	startReady(t, agent, probe)

	stopAgentBounded(agent, time.Second, discardLogger())

	if st := agent.Status(); st.State != StateStopped {
		t.Fatalf("state after shutdown = %s, want stopped", st.State)
	}
	if st := agent.Status(); st.PID != 0 {
		t.Fatalf("pid after shutdown = %d, want 0", st.PID)
	}
}
