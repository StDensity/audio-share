//go:build !unix

package main

import "os"

// agentLock is a best-effort placeholder on non-Unix hosts. The production agent
// runs in the Linux Spotify container; this exists so the package still builds
// and unit tests compile elsewhere. It does not provide mutual exclusion.
type agentLock struct {
	file *os.File
}

func acquireAgentLock(path string) (*agentLock, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	return &agentLock{file: f}, nil
}

func (l *agentLock) Release() error {
	if l == nil || l.file == nil {
		return nil
	}
	f := l.file
	l.file = nil
	return f.Close()
}
