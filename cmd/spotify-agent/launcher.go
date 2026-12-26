package main

import (
	"os"
	"strings"
)

// Signal is the small set of process-group signals the agent needs. Keeping it
// abstract avoids leaking syscall details into the state machine and keeps the
// package testable on non-Unix hosts.
type Signal int

const (
	SignalTERM Signal = iota
	SignalKILL
)

func (s Signal) String() string {
	switch s {
	case SignalTERM:
		return "SIGTERM"
	case SignalKILL:
		return "SIGKILL"
	default:
		return "signal"
	}
}

// Process is one launched Spotify instance. Wait must be safe to call once and
// must return after the process (and its reaped children) have exited.
type Process interface {
	Pid() int
	Wait() error
	SignalGroup(Signal) error
}

// Launcher starts a Spotify process. Implementations must return promptly; the
// agent performs readiness polling itself.
type Launcher interface {
	Start() (Process, error)
}

// sessionEnv merges the inherited environment with the variables a headless
// Spotify session needs. Existing non-empty values win; missing or empty values
// are filled in. Credentials for the lifecycle/control plane are deliberately
// removed: the managed Spotify/PCM processes must not inherit the token that
// authorizes their manager.
func sessionEnv(base []string, homeDir string) []string {
	if strings.TrimSpace(homeDir) == "" {
		homeDir = "/home/spotify"
	}
	defaults := []struct{ key, value string }{
		{"HOME", homeDir},
		{"DISPLAY", ":99"},
		{"XDG_RUNTIME_DIR", "/run/user/1000"},
		{"DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"},
	}
	sensitive := map[string]bool{
		"LIFECYCLE_TOKEN":     true,
		"LIFECYCLE_SOCKET":    true,
		"CONTROL_TOKEN":       true,
		"AUTH_TOKEN":          true,
		"BRIDGE_TOKEN":        true,
		"BRIDGE_SOCKET_TOKEN": true,
		"BRIDGE_SOCKET":       true,
		"BRIDGE_TOKEN_FILE":   true,
	}

	values := make(map[string]string, len(defaults))
	for _, def := range defaults {
		values[def.key] = def.value
	}

	out := make([]string, 0, len(base)+len(defaults))
	seen := make(map[string]bool, len(defaults))
	for _, entry := range base {
		key, value, ok := strings.Cut(entry, "=")
		if !ok {
			out = append(out, entry)
			continue
		}
		if sensitive[key] {
			continue
		}
		if def, known := values[key]; known {
			seen[key] = true
			if strings.TrimSpace(value) == "" {
				out = append(out, key+"="+def)
				continue
			}
		}
		out = append(out, entry)
	}
	for _, def := range defaults {
		if !seen[def.key] {
			out = append(out, def.key+"="+def.value)
		}
	}
	return out
}

func defaultHomeDir() string {
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return home
	}
	return "/home/spotify"
}
