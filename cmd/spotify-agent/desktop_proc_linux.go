//go:build linux

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

// configureDesktopChild puts the temporary desktop process in its own process
// group and asks the kernel to kill it if the agent dies. A crashed agent must
// not leave an unauthenticated-for-another-session desktop behind.
func configureDesktopChild(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:   true,
		Pdeathsig: syscall.SIGKILL,
	}
}

func killDesktopProcess(proc *os.Process) error {
	if proc == nil {
		return nil
	}
	err := syscall.Kill(-proc.Pid, syscall.SIGKILL)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}
