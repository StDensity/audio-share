//go:build unix

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// agentLock is an exclusive advisory lock held for the whole process lifetime.
// flock is attached to the open file description, so a second agent opening the
// same path gets its own description and is rejected while this one is held.
type agentLock struct {
	file *os.File
}

// acquireAgentLock takes a non-blocking exclusive flock on path. The caller must
// keep the returned lock until exit; closing the file (or process exit) releases
// it.
func acquireAgentLock(path string) (*agentLock, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("lock %s: %w", path, err)
	}
	return &agentLock{file: f}, nil
}

// Release unlocks and closes the lock file. It is safe to call more than once.
func (l *agentLock) Release() error {
	if l == nil || l.file == nil {
		return nil
	}
	f := l.file
	l.file = nil
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return f.Close()
}
