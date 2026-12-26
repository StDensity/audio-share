//go:build !linux

package main

import (
	"os"
	"os/exec"
)

// Desktop processes are only launched in the Linux Spotify container. This stub
// keeps the package buildable and testable on other hosts.
func configureDesktopChild(*exec.Cmd) {}

func killDesktopProcess(proc *os.Process) error {
	if proc == nil {
		return nil
	}
	return proc.Kill()
}
