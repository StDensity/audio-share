package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"audiostream/internal/provider"
	"audiostream/internal/spotifyurl"
)

const (
	maxLoginQRBytes = 2 << 20
	loginQRTimeout  = 6 * time.Second
	loginQRMinGap   = time.Second
)

var (
	errLoginQRDisabled = errors.New("login QR capture is not configured")
	errLoginQRTooSoon  = errors.New("login QR requested too often")
	errLoginQRNotReady = errors.New("Spotify is not showing a login screen")
	errLoginQRNoCode   = errors.New("login QR did not include an official pairing URL")
)

var pngMagic = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}

// loginQRProvider captures the current Spotify login QR from the X display via
// a configured script. The script writes a PNG to the path given as its first
// argument and prints the decoded official login URL (or nothing) on stdout.
// The image is read from a tmpfs file and removed immediately; no QR data is
// cached by this type.
type loginQRProvider struct {
	usersDir    string
	script      string
	tmpDir      string
	minInterval time.Duration
	now         func() time.Time

	mu   sync.Mutex
	last time.Time
	busy bool
}

type loginQR struct {
	Image      []byte
	LoginURL   string
	CapturedAt time.Time
}

type limitedBuffer struct {
	bytes.Buffer
	max       int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if b.Len() >= b.max {
		b.truncated = true
		return n, nil
	}
	room := b.max - b.Len()
	if len(p) > room {
		b.truncated = true
		p = p[:room]
	}
	_, _ = b.Buffer.Write(p)
	return n, nil
}

func newLoginQRProvider(script string) *loginQRProvider {
	return &loginQRProvider{
		usersDir:    "/home/spike/.config/spotify/Users",
		script:      strings.TrimSpace(script),
		tmpDir:      loginQRTempDir(),
		minInterval: loginQRMinGap,
		now:         time.Now,
	}
}

// Capture runs the configured script and returns the PNG plus the validated
// login URL. Calls are rate limited so a misbehaving client cannot turn the
// endpoint into a continuous screen recorder.
func (p *loginQRProvider) Capture(ctx context.Context) (loginQR, error) {
	if p == nil || p.script == "" {
		return loginQR{}, errLoginQRDisabled
	}

	p.mu.Lock()
	if p.busy {
		p.mu.Unlock()
		return loginQR{}, errLoginQRTooSoon
	}
	if !p.last.IsZero() && p.now().Sub(p.last) < p.minInterval {
		p.mu.Unlock()
		return loginQR{}, errLoginQRTooSoon
	}
	p.last = p.now()
	p.busy = true
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		p.busy = false
		p.mu.Unlock()
	}()

	file, err := os.CreateTemp(p.tmpDir, "spotify-login-*.png")
	if err != nil {
		return loginQR{}, fmt.Errorf("create login QR temp file: %w", err)
	}
	path := file.Name()
	_ = file.Close()
	defer func() { _ = os.Remove(path) }()

	runCtx, cancel := context.WithTimeout(ctx, loginQRTimeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, p.script, path)
	// The screenshot tools only need the display. Never hand them the lifecycle,
	// control or bridge tokens that may be present in the agent environment.
	display := strings.TrimSpace(os.Getenv("DISPLAY"))
	if display == "" {
		display = ":99"
	}
	xa := strings.TrimSpace(os.Getenv("XAUTHORITY"))
	if xa == "" {
		xa = "/home/spike/.Xauthority"
	}
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"DISPLAY=" + display,
		"XAUTHORITY=" + xa,
	}
	var stdout limitedBuffer
	stdout.max = 4096
	cmd.Stdout = &stdout
	cmd.Stderr = io.Discard
	runErr := cmd.Run()
	if stdout.truncated {
		return loginQR{}, errors.New("login QR script output exceeded the limit")
	}
	output := stdout.String()
	if runErr != nil {
		// The script's stdout may contain the pairing URL. Never include it in
		// an error or log line.
		return loginQR{}, fmt.Errorf("capture login QR: %w", runErr)
	}

	st, err := os.Stat(path)
	if err != nil {
		return loginQR{}, fmt.Errorf("stat login QR: %w", err)
	}
	if st.Size() <= 0 || st.Size() > maxLoginQRBytes {
		return loginQR{}, errors.New("login QR capture produced an invalid size")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return loginQR{}, fmt.Errorf("read login QR: %w", err)
	}
	if len(data) == 0 || len(data) > maxLoginQRBytes || !bytes.HasPrefix(data, pngMagic) {
		return loginQR{}, errors.New("login QR capture did not produce a valid PNG")
	}
	loginURL := spotifyurl.SanitizeLogin(string(output))
	if loginURL == "" {
		// Fail closed: a valid QR must decode to an official pairing URL.
		return loginQR{}, errLoginQRNoCode
	}

	return loginQR{
		Image:      data,
		LoginURL:   loginURL,
		CapturedAt: p.now().UTC(),
	}, nil
}

func loginQRTempDir() string {
	if st, err := os.Stat("/dev/shm"); err == nil && st.IsDir() {
		return "/dev/shm"
	}
	return os.TempDir()
}

// LoginRequired reports whether the player is showing the login screen: MPRIS
// is owned, nothing is playing, and the player cannot start or pause playback.
// A probe failure is returned so the caller can avoid capturing the screen.
func (p *mprisProbe) LoginRequired() (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), p.timeout)
	defer cancel()
	snap, err := p.player.Snapshot(ctx)
	if err != nil {
		if errors.Is(err, provider.ErrUnavailable) {
			return false, nil
		}
		return false, err
	}
	if !snap.Available || snap.Playing || !snap.Stopped {
		return false, nil
	}
	if snap.Capabilities.Play || snap.Capabilities.Pause {
		return false, nil
	}
	return true, nil
}
