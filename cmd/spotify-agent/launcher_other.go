//go:build !unix

package main

import "errors"

// newExecLauncher is only a stub on non-Unix hosts. The production binary runs
// inside the Linux Spotify container; tests use a fake launcher on every host.
func newExecLauncher(string) Launcher { return unsupportedLauncher{} }

type unsupportedLauncher struct{}

func (unsupportedLauncher) Start() (Process, error) {
	return nil, errors.New("spotify-agent requires a Unix-like platform")
}
