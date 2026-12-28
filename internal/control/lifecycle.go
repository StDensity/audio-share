package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"audiostream/internal/spotifyurl"
)

// Lifecycle states reported by the in-container agent and the control service.
const (
	LifecycleStopped     = "stopped"
	LifecycleStarting    = "starting"
	LifecycleReady       = "ready"
	LifecycleStopping    = "stopping"
	LifecycleFailed      = "failed"
	LifecycleUnavailable = "unavailable"
)

// LifecycleStatus is the agent's view of the Spotify process.
type LifecycleStatus struct {
	ProfileStarting bool      `json:"profileStarting,omitempty"`
	State           string    `json:"state"`
	Since           time.Time `json:"since,omitempty"`
	LastActivity    time.Time `json:"lastActivity,omitempty"`
	IdleTimeoutMs   int64     `json:"idleTimeoutMs,omitempty"`
	ColdStartMs     int64     `json:"coldStartMs,omitempty"`
	Error           string    `json:"error,omitempty"`
	PID             int       `json:"pid,omitempty"`
}

// lifecycleClient talks to the in-container agent over a Unix socket. It never
// receives a Docker socket; the agent is the only process that starts/stops
// Spotify and serves the temporary desktop bridge.
type lifecycleClient struct {
	socket       string
	token        string
	http         *http.Client
	desktopProxy http.Handler
}

func newLifecycleClient(socket, token string) *lifecycleClient {
	transport := &http.Transport{
		Proxy:                 nil,
		ResponseHeaderTimeout: 15 * time.Second,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socket)
		},
	}
	c := &lifecycleClient{
		socket: socket,
		token:  token,
		http: &http.Client{
			Transport: transport,
			Timeout:   15 * time.Second,
			// Agent responses must never leave the socket through a redirect;
			// callers see the 3xx status and reject it.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	c.desktopProxy = newDesktopVNCProxy(transport, token)
	return c
}

func (c *lifecycleClient) Status(ctx context.Context) (LifecycleStatus, error) {
	return c.do(ctx, http.MethodGet, "/status")
}

func (c *lifecycleClient) Start(ctx context.Context) (LifecycleStatus, error) {
	return c.do(ctx, http.MethodPost, "/start")
}

func (c *lifecycleClient) Stop(ctx context.Context) (LifecycleStatus, error) {
	return c.do(ctx, http.MethodPost, "/stop")
}

func (c *lifecycleClient) Touch(ctx context.Context) (LifecycleStatus, error) {
	return c.do(ctx, http.MethodPost, "/touch")
}

// LoginQR is a short-lived Spotify login QR captured by the agent. The image
// is kept base64-encoded for the authenticated control page only; callers must
// not cache or log it.
type LoginQR struct {
	ImageBase64 string
	LoginURL    string
	CapturedAt  time.Time
}

type lifecycleHTTPError struct {
	Status  int
	Message string
}

func (e *lifecycleHTTPError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("lifecycle agent returned HTTP %d: %s", e.Status, e.Message)
	}
	return fmt.Sprintf("lifecycle agent returned HTTP %d", e.Status)
}

// DesktopSession is a short-lived agent-authorized noVNC session. Password is
// held in browser memory only and must never be logged, cached or placed in a
// URL. ExpiresAt is the agent's absolute RFC3339 expiry.
type DesktopSession struct {
	Password  string
	ExpiresAt time.Time
}

const desktopMaxBody = 8 << 10

// StartDesktop asks the agent to open a temporary, password-protected VNC
// session. The agent owns the password and its expiry; the control service only
// receives them over the authenticated Unix socket.
func (c *lifecycleClient) StartDesktop(ctx context.Context) (DesktopSession, error) {
	if c == nil || c.socket == "" {
		return DesktopSession{}, errors.New("desktop agent is not configured")
	}
	reqCtx, cancel := context.WithTimeout(ctx, desktopStartTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://unix/desktop/start", bytes.NewReader(nil))
	if err != nil {
		return DesktopSession{}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return DesktopSession{}, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, desktopMaxBody+1))
	if err != nil {
		return DesktopSession{}, err
	}
	if len(data) > desktopMaxBody {
		return DesktopSession{}, errors.New("desktop start response is too large")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DesktopSession{}, &lifecycleHTTPError{Status: resp.StatusCode}
	}

	var payload struct {
		Password  string `json:"password"`
		ExpiresAt string `json:"expiresAt"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return DesktopSession{}, fmt.Errorf("decode desktop start response: %w", err)
	}
	if !validDesktopPassword(payload.Password) {
		return DesktopSession{}, errors.New("desktop agent returned an invalid password")
	}
	expires, err := time.Parse(time.RFC3339, payload.ExpiresAt)
	if err != nil || expires.IsZero() || !expires.After(time.Now()) {
		return DesktopSession{}, errors.New("desktop agent returned an invalid expiry")
	}
	return DesktopSession{Password: payload.Password, ExpiresAt: expires}, nil
}

// StopDesktop asks the agent to close and invalidate its desktop session now.
func (c *lifecycleClient) StopDesktop(ctx context.Context) error {
	if c == nil || c.socket == "" {
		return errors.New("desktop agent is not configured")
	}
	reqCtx, cancel := context.WithTimeout(ctx, desktopStopTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://unix/desktop/stop", bytes.NewReader(nil))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, desktopMaxBody))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &lifecycleHTTPError{Status: resp.StatusCode}
	}
	return nil
}

// DesktopVNCProxy returns the same-origin proxy for the agent's noVNC assets
// and websockify endpoint. The caller must authorize every request first.
func (c *lifecycleClient) DesktopVNCProxy() http.Handler {
	if c == nil {
		return nil
	}
	return c.desktopProxy
}

func validDesktopPassword(password string) bool {
	if len(password) == 0 || len(password) > 128 {
		return false
	}
	for _, r := range password {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

var loginQRPNGMagic = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}

// LoginQR fetches the current login QR from the agent. A 409 means Spotify is
// no longer on the login screen; a 429 means the capture is rate limited.
func (c *lifecycleClient) LoginQR(ctx context.Context) (LoginQR, error) {
	if c == nil || c.socket == "" {
		return LoginQR{}, errors.New("lifecycle agent is not configured")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/login/qr", bytes.NewReader(nil))
	if err != nil {
		return LoginQR{}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return LoginQR{}, err
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if readErr != nil {
		return LoginQR{}, readErr
	}
	if resp.StatusCode != http.StatusOK {
		return LoginQR{}, &lifecycleHTTPError{Status: resp.StatusCode}
	}

	var payload struct {
		Image      string `json:"image"`
		LoginURL   string `json:"loginUrl"`
		CapturedAt string `json:"capturedAt"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return LoginQR{}, fmt.Errorf("decode login QR response: %w", err)
	}
	image, err := base64.StdEncoding.DecodeString(payload.Image)
	if err != nil {
		return LoginQR{}, errors.New("login QR image is not valid base64")
	}
	if len(image) == 0 || len(image) > 2<<20 || !bytes.HasPrefix(image, loginQRPNGMagic) {
		return LoginQR{}, errors.New("login QR image is not a valid PNG")
	}
	capturedAt, _ := time.Parse(time.RFC3339Nano, payload.CapturedAt)
	return LoginQR{
		ImageBase64: payload.Image,
		LoginURL:    spotifyurl.SanitizeLogin(payload.LoginURL),
		CapturedAt:  capturedAt,
	}, nil
}

func (c *lifecycleClient) do(ctx context.Context, method, path string) (LifecycleStatus, error) {
	if c == nil || c.socket == "" {
		return LifecycleStatus{State: LifecycleUnavailable}, errors.New("lifecycle agent is not configured")
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://unix"+path, bytes.NewReader(nil))
	if err != nil {
		return LifecycleStatus{State: LifecycleUnavailable}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return LifecycleStatus{State: LifecycleUnavailable}, err
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 32<<10))
	if readErr != nil {
		return LifecycleStatus{State: LifecycleUnavailable}, readErr
	}
	var status LifecycleStatus
	if len(body) > 0 {
		if err := json.Unmarshal(body, &status); err != nil {
			return LifecycleStatus{State: LifecycleUnavailable}, fmt.Errorf("decode lifecycle response: %w", err)
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if status.Error == "" {
			status.Error = strings.TrimSpace(string(body))
		}
		if len(status.Error) > 240 {
			status.Error = status.Error[:240]
		}
		return status, fmt.Errorf("lifecycle agent returned %s", resp.Status)
	}
	if status.State == "" {
		status.State = LifecycleUnavailable
	}
	return status, nil
}
