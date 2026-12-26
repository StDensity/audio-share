package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// pidRecord is the parsed content of the Spotify pidfile. The optional start
// time guards against PID reuse across agent restarts; legacy single-value
// pidfiles are still accepted when the process identity can be verified.
type pidRecord struct {
	Pid       int
	StartTime uint64
}

func readPIDFile(path string) (pidRecord, error) {
	if strings.TrimSpace(path) == "" {
		return pidRecord{}, os.ErrNotExist
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return pidRecord{}, err
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return pidRecord{}, fmt.Errorf("pidfile %s is empty", path)
	}
	pid, err := strconv.Atoi(fields[0])
	if err != nil || pid <= 1 {
		return pidRecord{}, fmt.Errorf("pidfile %s has an invalid pid %q", path, fields[0])
	}
	rec := pidRecord{Pid: pid}
	if len(fields) > 1 {
		if start, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
			rec.StartTime = start
		}
	}
	return rec, nil
}

// writePIDFile writes the PID and, when known, the kernel start time
// atomically so a crash mid-write cannot leave a truncated record.
func writePIDFile(path string, info ProcInfo) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	if info.Pid <= 1 {
		return fmt.Errorf("refusing to write invalid pid %d", info.Pid)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	content := fmt.Sprintf("%d\n", info.Pid)
	if info.StartTime > 0 {
		content = fmt.Sprintf("%d %d\n", info.Pid, info.StartTime)
	}
	tmp, err := os.CreateTemp(dir, ".spotify.pid.*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func removePIDFile(path string) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
