package control

import (
	"io"
	"net/http"
	"os"
	"strings"
)

const (
	// installStatusPath is the fixed shared-volume file written by the runtime
	// bootstrap. The control service only maps the bounded enum it contains.
	installStatusPath     = "/run/audiocontrol/install-status"
	installStatusMaxBytes = 64

	installStatusPreparing   = "preparing"
	installStatusSpotify     = "spotify"
	installStatusSpicetify   = "spicetify"
	installStatusMarketplace = "marketplace"
	installStatusConfiguring = "configuring"
	installStatusReady       = "ready"
	installStatusFailed      = "failed"
)

type installStatusMeta struct {
	Label  string
	Detail string
	Step   int
}

var installStatusSteps = []string{
	installStatusPreparing,
	installStatusSpotify,
	installStatusSpicetify,
	installStatusMarketplace,
	installStatusConfiguring,
	installStatusReady,
}

var installStatuses = map[string]installStatusMeta{
	installStatusPreparing: {
		Label:  "Preparing first-run setup",
		Detail: "Preparing the shared runtime and checking required components.",
		Step:   1,
	},
	installStatusSpotify: {
		Label:  "Starting Spotify",
		Detail: "Launching Spotify Desktop inside the container.",
		Step:   2,
	},
	installStatusSpicetify: {
		Label:  "Installing Spicetify",
		Detail: "Preparing the Spicetify theme and runtime.",
		Step:   3,
	},
	installStatusMarketplace: {
		Label:  "Installing Marketplace",
		Detail: "Setting up the Spicetify Marketplace extension.",
		Step:   4,
	},
	installStatusConfiguring: {
		Label:  "Finishing configuration",
		Detail: "Waiting for Spotify and the control service to become ready.",
		Step:   5,
	},
	installStatusReady: {
		Label:  "Ready",
		Detail: "First-run setup is complete.",
		Step:   6,
	},
	installStatusFailed: {
		Label:  "Setup failed",
		Detail: "First-run setup did not complete. Check the container logs, then restart the stack.",
		Step:   0,
	},
}

func installStatusDisplay(state string) (label, detail string, step, total int, ok bool) {
	meta, found := installStatuses[state]
	if !found {
		return "", "", 0, 0, false
	}
	return meta.Label, meta.Detail, meta.Step, len(installStatusSteps), true
}

// readInstallStatus reads the fixed runtime bootstrap status file. Missing,
// oversized, non-regular, symlinked or unrecognised files are treated as
// unknown so older stacks and partial writes never break setup.
func readInstallStatus(path string) string {
	path = strings.TrimSpace(path)
	if path == "" {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil {
		return ""
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() > installStatusMaxBytes {
		return ""
	}
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(f, installStatusMaxBytes+1))
	if err != nil || len(data) > installStatusMaxBytes {
		return ""
	}
	state := strings.TrimSpace(string(data))
	if _, ok := installStatuses[state]; !ok {
		return ""
	}
	return state
}

type setupPageData struct {
	Message       string
	InstallKnown  bool
	InstallState  string
	InstallActive bool
	InstallLabel  string
	InstallDetail string
	InstallStep   int
	InstallTotal  int
}

func (s *Server) newSetupPageData(message string) setupPageData {
	state := readInstallStatus(s.installStatusPath)
	data := setupPageData{Message: message, InstallState: state}
	label, detail, step, total, ok := installStatusDisplay(state)
	if !ok {
		data.InstallState = ""
		return data
	}
	data.InstallKnown = true
	data.InstallLabel = label
	data.InstallDetail = detail
	data.InstallStep = step
	data.InstallTotal = total
	data.InstallActive = state != installStatusReady && state != installStatusFailed
	return data
}

// handleInstallStatus is intentionally public: it exposes only the bounded
// bootstrap enum so the setup page (before authentication) and the main web UI
// (immediately after claiming setup) can show the same first-run progress.
func (s *Server) handleInstallStatus(w http.ResponseWriter, r *http.Request) {
	state := readInstallStatus(s.installStatusPath)
	writeJSON(w, http.StatusOK, map[string]any{
		"state": state,
		"known": state != "",
	})
}
