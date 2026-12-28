package control

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	setupStateVersion    = 1
	setupCodeBytes       = 8
	setupStateMaxBytes   = 64 << 10
	controlTokenBytes    = 32
	secretFilePermission = 0o600
)

// setupState is persisted in the control service's private state volume. A
// fresh Docker install starts without an operator-supplied token, so the first
// browser session must claim setup with the one-time code printed to the
// local container logs. Claiming records the explicit discovery acknowledgement.
type setupState struct {
	Version           int       `json:"version"`
	ClaimedAt         time.Time `json:"claimedAt,omitempty"`
	DiscoveryApproved bool      `json:"discoveryApproved,omitempty"`
}

type setupManager struct {
	mu                sync.Mutex
	path              string
	managed           bool
	discoveryDisabled bool
	state             setupState
	code              string
}

func newSetupManager(cfg *Config) (*setupManager, error) {
	m := &setupManager{
		path:              strings.TrimSpace(cfg.SetupFile),
		managed:           cfg.ManagedSetup,
		discoveryDisabled: cfg.discoveryDisabled,
	}
	if m.managed && m.path == "" && strings.TrimSpace(cfg.StateFile) != "" {
		m.path = filepath.Join(filepath.Dir(cfg.StateFile), "setup.json")
	}
	if !m.managed {
		return m, nil
	}
	if m.path != "" {
		if err := m.loadLocked(); err != nil {
			return nil, err
		}
	}
	if !m.state.ClaimedAt.IsZero() {
		return m, nil
	}
	code, err := generateSetupCode()
	if err != nil {
		return nil, err
	}
	m.code = code
	return m, nil
}

func (m *setupManager) loadLocked() error {
	data, err := os.ReadFile(m.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read setup state %q: %w", m.path, err)
	}
	if len(data) > setupStateMaxBytes {
		return fmt.Errorf("setup state %q is too large", m.path)
	}
	var state setupState
	if err := json.Unmarshal(data, &state); err != nil {
		return fmt.Errorf("decode setup state %q: %w", m.path, err)
	}
	if state.Version != setupStateVersion {
		return fmt.Errorf("setup state %q has unsupported version %d", m.path, state.Version)
	}
	m.state = state
	return nil
}

func (m *setupManager) pending() bool {
	if m == nil || !m.managed {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state.ClaimedAt.IsZero()
}

func (m *setupManager) discoveryApproved() bool {
	if m == nil || !m.managed {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.discoveryDisabled && !m.state.ClaimedAt.IsZero() && m.state.DiscoveryApproved
}

func (m *setupManager) codeHint() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.code
}

func (m *setupManager) claim(code string) (bool, bool, error) {
	// Returns (claimedNow, alreadyClaimed, err).
	if m == nil || !m.managed {
		return false, true, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.state.ClaimedAt.IsZero() {
		return false, true, nil
	}
	if !setupCodeMatches(m.code, code) {
		return false, false, nil
	}
	next := setupState{
		Version:           setupStateVersion,
		ClaimedAt:         time.Now().UTC(),
		DiscoveryApproved: !m.discoveryDisabled,
	}
	if err := m.persistLocked(next); err != nil {
		return false, false, err
	}
	m.state = next
	m.code = ""
	return true, false, nil
}

func (m *setupManager) persistLocked(state setupState) error {
	if m.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.path), credentialDirPermissions); err != nil {
		return fmt.Errorf("create setup state directory: %w", err)
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode setup state: %w", err)
	}
	data = append(data, '\n')
	return writePrivateFile(m.path, data)
}

func generateSetupCode() (string, error) {
	raw := make([]byte, setupCodeBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("generate setup code: %w", err)
	}
	return formatSetupCode(hex.EncodeToString(raw)), nil
}

func formatSetupCode(raw string) string {
	var parts []string
	for i := 0; i < len(raw); i += 4 {
		end := i + 4
		if end > len(raw) {
			end = len(raw)
		}
		parts = append(parts, raw[i:end])
	}
	return strings.Join(parts, "-")
}

func normalizeSetupCode(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		switch {
		case r >= '0' && r <= '9', r >= 'a' && r <= 'f':
			b.WriteRune(r)
		case r == '-', r == ' ', r == '\t', r == '\r', r == '\n':
			continue
		}
	}
	return b.String()
}

func setupCodeMatches(expected, candidate string) bool {
	want := normalizeSetupCode(expected)
	got := normalizeSetupCode(candidate)
	if len(want) != setupCodeBytes*2 || len(got) != len(want) {
		return false
	}
	wantHash := sha256.Sum256([]byte(want))
	gotHash := sha256.Sum256([]byte(got))
	return subtle.ConstantTimeCompare(wantHash[:], gotHash[:]) == 1
}

// loadOrCreateSecret returns the trimmed contents of path, creating a random
// 256-bit hex secret with private permissions on first start. Existing files
// are never overwritten.
func loadOrCreateSecret(path string) (string, bool, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", false, errors.New("secret file path is empty")
	}
	if !filepath.IsAbs(path) {
		return "", false, fmt.Errorf("secret file path %q must be absolute", path)
	}
	info, err := os.Lstat(path)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", false, fmt.Errorf("secret file %q must not be a symlink", path)
		}
		if !info.Mode().IsRegular() {
			return "", false, fmt.Errorf("secret file %q is not a regular file", path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return "", false, fmt.Errorf("read secret file %q: %w", path, err)
		}
		value := strings.TrimSpace(string(data))
		if len(value) < 16 {
			return "", false, fmt.Errorf("secret file %q is empty or too short", path)
		}
		if strings.ContainsAny(value, " \t\r\n") {
			return "", false, fmt.Errorf("secret file %q contains whitespace", path)
		}
		return value, false, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", false, fmt.Errorf("stat secret file %q: %w", path, err)
	}
	raw := make([]byte, controlTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", false, fmt.Errorf("generate secret: %w", err)
	}
	value := hex.EncodeToString(raw)
	if err := os.MkdirAll(filepath.Dir(path), credentialDirPermissions); err != nil {
		return "", false, fmt.Errorf("create secret directory: %w", err)
	}
	if err := writePrivateFileExclusive(path, []byte(value)); err != nil {
		if errors.Is(err, os.ErrExist) {
			// Another process created it first; read that value.
			return loadOrCreateSecret(path)
		}
		return "", false, err
	}
	return value, true, nil
}

func writePrivateFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".ra-secret-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp secret file: %w", err)
	}
	name := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(name)
		}
	}()
	if err := tmp.Chmod(secretFilePermission); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("secure temp secret file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp secret file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp secret file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp secret file: %w", err)
	}
	if err := os.Rename(name, path); err != nil {
		return fmt.Errorf("install secret file: %w", err)
	}
	cleanup = false
	return nil
}

func writePrivateFileExclusive(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".ra-secret-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp secret file: %w", err)
	}
	name := tmp.Name()
	defer func() { _ = os.Remove(name) }()
	if err := tmp.Chmod(secretFilePermission); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("secure temp secret file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp secret file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp secret file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp secret file: %w", err)
	}
	// Link is atomic and fails with EEXIST if another process won the race.
	if err := os.Link(name, path); err != nil {
		if errors.Is(err, os.ErrExist) {
			return os.ErrExist
		}
		return fmt.Errorf("install secret file: %w", err)
	}
	return nil
}

func readSharedTokenFile(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", nil
	}
	if !filepath.IsAbs(path) {
		return "", fmt.Errorf("token file path %q must be absolute", path)
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("read token file %q: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("token file %q must not be a symlink", path)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("token file %q is not a regular file", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read token file %q: %w", path, err)
	}
	value := strings.TrimSpace(string(data))
	if value == "" {
		return "", fmt.Errorf("token file %q is empty", path)
	}
	return value, nil
}

// gatedBridge makes discovery unavailable until the setup acknowledgement or
// explicit legacy configuration enables it. It keeps the safe MPRIS fallback
// active while the bridge is unclaimed or disabled.
type gatedBridge struct {
	inner    bridgeAPI
	approved func() bool
}

func (g *gatedBridge) call(ctx context.Context, op string, params any, out any) error {
	if g == nil || !g.approved() {
		return errBridgeUnavailable
	}
	return g.inner.call(ctx, op, params, out)
}

func (g *gatedBridge) status(ctx context.Context) (bridgeStatus, error) {
	if g == nil || !g.approved() {
		return bridgeStatus{}, errBridgeUnavailable
	}
	return g.inner.status(ctx)
}
