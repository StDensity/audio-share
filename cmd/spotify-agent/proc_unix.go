//go:build unix

package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const maxProcCmdline = 64 << 10

type unixProcTable struct{}

func newProcTable() ProcTable { return unixProcTable{} }

func (unixProcTable) Lookup(pid int, spotifyBin string) (ProcInfo, error) {
	return inspectProcess(pid, spotifyBin, uint32(os.Getuid()))
}

func (unixProcTable) Scan(spotifyBin string) (ProcInfo, bool, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return ProcInfo{}, false, err
	}
	uid := uint32(os.Getuid())
	self := os.Getpid()
	var best ProcInfo
	found := false
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 || pid == self {
			continue
		}
		info, err := inspectProcess(pid, spotifyBin, uid)
		if err != nil {
			continue
		}
		// Prefer a process-group leader: that is the shape the agent creates
		// with Setpgid, and signalling it reaches the Chromium helpers too.
		if !found || (info.PGID == info.Pid && best.PGID != best.Pid) {
			best = info
			found = true
		}
	}
	return best, found, nil
}

func (unixProcTable) Describe(pid int) (ProcInfo, error) {
	return describeProcess(pid)
}

func (unixProcTable) Adopt(info ProcInfo) Process {
	return &adoptedProcess{info: info, interval: 200 * time.Millisecond}
}

// adoptedProcess is a Spotify process that was already running when this agent
// started. It is not a child of the agent, so Wait polls /proc and treats a
// zombie as exited (the reaper may be another process, including a container
// PID 1 that does not wait for reparented children).
type adoptedProcess struct {
	info     ProcInfo
	interval time.Duration
}

func (p *adoptedProcess) Pid() int { return p.info.Pid }

func (p *adoptedProcess) Wait() error {
	interval := p.interval
	if interval <= 0 {
		interval = 200 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		alive, err := processIdentityAlive(p.info)
		if err == nil && !alive {
			return nil
		}
		// A transient /proc read failure must not be treated as an exit: that
		// would let Start launch a duplicate while the real process is alive.
		<-ticker.C
	}
}

func (p *adoptedProcess) SignalGroup(sig Signal) error {
	if p.info.Pid <= 1 {
		return errors.New("invalid pid")
	}
	native, err := nativeSignal(sig)
	if err != nil {
		return err
	}
	// Only use a group signal when the verified process is its own group
	// leader. Otherwise the group may contain the agent/supervisor and a group
	// signal would kill the manager along with Spotify.
	if p.info.PGID == p.info.Pid && p.info.PGID > 1 && p.info.PGID != syscall.Getpgrp() {
		err = syscall.Kill(-p.info.PGID, native)
	} else {
		err = syscall.Kill(p.info.Pid, native)
	}
	if errors.Is(err, syscall.ESRCH) {
		// The process (or group) is already gone; that is the desired end state.
		return nil
	}
	return err
}

// processIdentityAlive reports whether the recorded process is still the same
// live (non-zombie) process. It returns errProcNotFound when the process has
// exited, is a zombie, or its PID has been reused.
func processIdentityAlive(info ProcInfo) (bool, error) {
	current, err := describeProcess(info.Pid)
	if err != nil {
		if errors.Is(err, errProcNotFound) {
			return false, nil
		}
		return false, err
	}
	if info.StartTime > 0 && current.StartTime > 0 && info.StartTime != current.StartTime {
		return false, nil
	}
	return true, nil
}

func inspectProcess(pid int, spotifyBin string, wantUID uint32) (ProcInfo, error) {
	info, err := describeProcess(pid)
	if err != nil {
		return ProcInfo{}, err
	}
	uid, err := readProcUID(pid)
	if err != nil {
		return ProcInfo{}, err
	}
	if uid != wantUID {
		return ProcInfo{}, fmt.Errorf("%w: pid %d uid %d", errProcUID, pid, uid)
	}
	exe, err := os.Readlink(procPath(pid, "exe"))
	if err != nil {
		return ProcInfo{}, fmt.Errorf("%w: pid %d executable: %v", errProcIdentity, pid, err)
	}
	args, err := readCmdline(pid)
	if err != nil {
		return ProcInfo{}, fmt.Errorf("%w: pid %d cmdline: %v", errProcIdentity, pid, err)
	}
	if !isSpotifyMain(exe, args, spotifyBin) {
		return ProcInfo{}, fmt.Errorf("%w: pid %d exe %q", errProcIdentity, pid, exe)
	}
	return info, nil
}

func describeProcess(pid int) (ProcInfo, error) {
	if pid <= 1 {
		return ProcInfo{}, fmt.Errorf("%w: invalid pid %d", errProcNotFound, pid)
	}
	raw, err := os.ReadFile(procPath(pid, "stat"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ProcInfo{}, fmt.Errorf("%w: pid %d", errProcNotFound, pid)
		}
		return ProcInfo{}, err
	}
	stat, err := parseProcStat(string(raw))
	if err != nil {
		return ProcInfo{}, err
	}
	switch stat.State {
	case 'Z', 'X', 'x':
		return ProcInfo{}, fmt.Errorf("%w: pid %d is a zombie", errProcNotFound, pid)
	}
	return ProcInfo{Pid: pid, PGID: stat.PGID, StartTime: stat.StartTime}, nil
}

type procStat struct {
	State     byte
	PGID      int
	StartTime uint64
}

func parseProcStat(raw string) (procStat, error) {
	// The comm field is parenthesised and may itself contain spaces or
	// parentheses, so split after the last ')'.
	closeIdx := strings.LastIndexByte(raw, ')')
	if closeIdx < 0 || closeIdx+1 >= len(raw) {
		return procStat{}, fmt.Errorf("malformed /proc stat %q", raw)
	}
	fields := strings.Fields(raw[closeIdx+1:])
	if len(fields) < 20 || len(fields[0]) == 0 {
		return procStat{}, fmt.Errorf("malformed /proc stat fields")
	}
	pgid, err := strconv.Atoi(fields[2])
	if err != nil {
		return procStat{}, fmt.Errorf("malformed /proc stat pgrp: %w", err)
	}
	start, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil {
		return procStat{}, fmt.Errorf("malformed /proc stat starttime: %w", err)
	}
	return procStat{State: fields[0][0], PGID: pgid, StartTime: start}, nil
}

func readProcUID(pid int) (uint32, error) {
	raw, err := os.ReadFile(procPath(pid, "status"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, fmt.Errorf("%w: pid %d", errProcNotFound, pid)
		}
		return 0, err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "Uid:") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			break
		}
		uid, err := strconv.ParseUint(fields[1], 10, 32)
		if err != nil {
			return 0, fmt.Errorf("malformed /proc/%d/status Uid: %w", pid, err)
		}
		return uint32(uid), nil
	}
	return 0, fmt.Errorf("%w: pid %d has no Uid line", errProcIdentity, pid)
}

func readCmdline(pid int) ([]string, error) {
	f, err := os.Open(procPath(pid, "cmdline"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("%w: pid %d", errProcNotFound, pid)
		}
		return nil, err
	}
	defer func() { _ = f.Close() }()
	raw, err := io.ReadAll(io.LimitReader(f, maxProcCmdline))
	if err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: pid %d has an empty cmdline", errProcNotFound, pid)
	}
	raw = bytes.TrimRight(raw, "\x00")
	parts := bytes.Split(raw, []byte{0})
	args := make([]string, 0, len(parts))
	for _, part := range parts {
		args = append(args, string(part))
	}
	return args, nil
}

// isSpotifyMain accepts only the top-level client process. Spotify embeds
// Chromium, so renderer/GPU/utility/zygote helpers share the executable but
// carry a --type= switch; adopting one would make the agent report ready while
// the real client is gone, and stopping it would leave the client running.
func isSpotifyMain(exePath string, argv []string, spotifyBin string) bool {
	if len(argv) == 0 || strings.TrimSpace(spotifyBin) == "" {
		return false
	}
	for _, arg := range argv[1:] {
		if strings.HasPrefix(arg, "--type=") {
			return false
		}
		if strings.Contains(arg, "crashpad") {
			return false
		}
	}
	exe := cleanProcExe(exePath)
	if exe == "" {
		return false
	}
	for _, expected := range expectedExecutables(spotifyBin) {
		if exe == expected {
			return true
		}
	}
	// The packaged /usr/bin/spotify is a wrapper that execs the real client at
	// /usr/share/spotify/spotify; both basenames are exactly "spotify".
	return filepath.Base(exe) == "spotify" && filepath.Base(spotifyBin) == "spotify"
}

func cleanProcExe(exe string) string {
	if exe == "" {
		return ""
	}
	return strings.TrimSuffix(filepath.Clean(exe), " (deleted)")
}

func expectedExecutables(spotifyBin string) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(p string) {
		if p == "" {
			return
		}
		abs, err := filepath.Abs(p)
		if err != nil {
			return
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			abs = resolved
		}
		if !seen[abs] {
			seen[abs] = true
			out = append(out, abs)
		}
	}
	if filepath.IsAbs(spotifyBin) {
		add(spotifyBin)
	} else if p, err := exec.LookPath(spotifyBin); err == nil {
		add(p)
	}
	return out
}

func procPath(pid int, name string) string {
	return filepath.Join("/proc", strconv.Itoa(pid), name)
}
