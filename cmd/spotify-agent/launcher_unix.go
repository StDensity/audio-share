//go:build unix

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

// execLauncher starts the real Spotify binary in the inherited session
// environment. Its standard streams are discarded: the agent is not a Spotify
// log collector, and the Spotify profile is never read.
type execLauncher struct {
	bin     string
	homeDir string
}

func newExecLauncher(bin string) Launcher {
	return &execLauncher{bin: bin, homeDir: defaultHomeDir()}
}

func (l *execLauncher) Start() (Process, error) {
	cmd := exec.Command(l.bin)
	cmd.Env = sessionEnv(os.Environ(), l.homeDir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &execProcess{cmd: cmd, pid: cmd.Process.Pid}, nil
}

type execProcess struct {
	cmd *exec.Cmd
	pid int
}

func (p *execProcess) Pid() int { return p.pid }

func (p *execProcess) Wait() error { return p.cmd.Wait() }

func (p *execProcess) SignalGroup(sig Signal) error {
	if p.pid <= 1 {
		return errors.New("invalid pid")
	}
	native, err := nativeSignal(sig)
	if err != nil {
		return err
	}
	err = syscall.Kill(-p.pid, native)
	if errors.Is(err, syscall.ESRCH) {
		// The process group is already gone; that is the desired end state.
		return nil
	}
	return err
}

func nativeSignal(sig Signal) (syscall.Signal, error) {
	switch sig {
	case SignalKILL:
		return syscall.SIGKILL, nil
	case SignalTERM:
		return syscall.SIGTERM, nil
	default:
		return 0, errors.New("unsupported signal")
	}
}
