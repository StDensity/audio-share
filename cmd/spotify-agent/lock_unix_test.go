//go:build unix

package main

import (
	"path/filepath"
	"testing"
)

func TestAgentLockExcludesSecondAcquisition(t *testing.T) {
	lockPath := filepath.Join(t.TempDir(), "spotify-agent.pid.lock")

	first, err := acquireAgentLock(lockPath)
	if err != nil {
		t.Fatalf("first acquisition: %v", err)
	}

	if second, err := acquireAgentLock(lockPath); err == nil {
		_ = second.Release()
		_ = first.Release()
		t.Fatal("second acquisition succeeded while the first lock was held")
	}

	if err := first.Release(); err != nil {
		t.Fatalf("release: %v", err)
	}

	third, err := acquireAgentLock(lockPath)
	if err != nil {
		t.Fatalf("reacquisition after release: %v", err)
	}
	if err := third.Release(); err != nil {
		t.Fatalf("release after reacquisition: %v", err)
	}
}
