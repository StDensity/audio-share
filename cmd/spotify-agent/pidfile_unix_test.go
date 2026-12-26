//go:build unix

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPidfileModeIs0600(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spotify-agent.pid")
	if err := writePIDFile(path, ProcInfo{Pid: 1234, StartTime: 5678}); err != nil {
		t.Fatalf("write: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("pidfile mode = %o, want 600", got)
	}
}
