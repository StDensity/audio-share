package main

import "errors"

// ProcInfo is a verified snapshot of an existing Spotify process. StartTime is
// the kernel start time from /proc/<pid>/stat (field 22), used to detect PID
// reuse; zero means unknown.
type ProcInfo struct {
	Pid       int
	PGID      int
	StartTime uint64
}

// ProcTable verifies candidate processes and creates handles for adopted ones.
// Lookup and Scan must never return a process they cannot positively identify
// as the Spotify main process owned by the current UID.
type ProcTable interface {
	// Lookup verifies one PID against the Spotify executable and UID.
	Lookup(pid int, spotifyBin string) (ProcInfo, error)
	// Scan searches the process table for a single verified Spotify main
	// process. It must not return Spotify/Chromium helper processes.
	Scan(spotifyBin string) (ProcInfo, bool, error)
	// Describe reads the PID/PGID/start-time of a live process without
	// asserting its identity. It is used to record a freshly launched PID.
	Describe(pid int) (ProcInfo, error)
	// Adopt wraps a verified process. Wait on the result must poll the process
	// table rather than calling wait(2), because an adopted process is not a
	// child of the current agent.
	Adopt(info ProcInfo) Process
}

var (
	errProcNotFound = errors.New("process not found or already exited")
	errProcIdentity = errors.New("process is not a verified spotify main process")
	errProcUID      = errors.New("process is owned by a different uid")
)
