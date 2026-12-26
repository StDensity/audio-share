package main

// Temporary, authenticated noVNC desktop.
//
// The desktop is a time-boxed recovery path for the one-time Spotify login. It
// is not a long-lived service and it is never reachable from outside the
// container:
//   - x11vnc and websockify are launched with fixed arguments from this file;
//   - both listen only on container loopback;
//   - the RFB password is random per session, written 0600 to a private file,
//     and never placed on a command line;
//   - one session exists at a time, with a hard TTL of at most 15 minutes;
//   - the agent's HTTP API proxies noVNC over its authenticated Unix socket and
//     strips credentials before forwarding anything to websockify.

import (
	"context"
	"crypto/des"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	desktopPasswordPath = "/run/user/1000/spotify-desktop.passwd"
	desktopDisplay      = ":99"

	desktopVNCAddr        = "127.0.0.1:5900"
	desktopWebsockifyAddr = "127.0.0.1:6080"

	desktopX11VNCBin     = "x11vnc"
	desktopWebsockifyBin = "websockify"
	desktopNoVNCDir      = "/usr/share/novnc"

	desktopStartTimeout = 8 * time.Second

	desktopProxyPrefix = "/desktop/vnc"

	desktopPasswordLength = 8
	desktopPasswordChars  = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
)

var (
	errDesktopBusy  = errors.New("desktop is already in use")
	errDesktopStart = errors.New("desktop could not be started")

	// The RFB password file is DES-encrypted with the fixed VNC key. It is the
	// format produced by vncpasswd/x11vnc -storepasswd, but written here so the
	// plaintext password never appears in a process argument.
	// VNC's d3des consumes key bits least-significant first. Reverse each
	// byte of its fixed key for Go's standard DES implementation.
	desktopDESKey = [8]byte{0xe8, 0x4a, 0xd6, 0x60, 0xc4, 0x72, 0x1a, 0xe0}
)

type desktopChild interface {
	Wait() error
	Kill() error
	Done() <-chan struct{}
}

// desktopSession is one live x11vnc + websockify pair.
type desktopSession struct {
	password     string
	expiresAt    time.Time
	passwordPath string
	x11vnc       desktopChild
	websockify   desktopChild
	done         chan struct{}
	closeOnce    sync.Once
}

// desktopManager serializes desktop start/stop and enforces the TTL. A nil
// manager is disabled and every method fails closed.
type desktopManager struct {
	mu     sync.Mutex
	clock  Clock
	logger *slog.Logger
	ttl    time.Duration

	passwordPath string
	vncAddr      string
	webAddr      string

	startChild func(name string, args []string) (desktopChild, error)
	waitPort   func(context.Context, string, desktopChild) error

	session     *desktopSession
	cancelStart context.CancelFunc
	startDone   chan struct{}

	proxyOnce sync.Once
	proxy     http.Handler
}

// newDesktopManager constructs the temporary desktop backend. Configuration is
// bounded in LoadConfig; a direct Config is clamped here as a second line of
// defence.
func newDesktopManager(cfg Config, clock Clock, logger *slog.Logger) *desktopManager {
	if clock == nil {
		clock = SystemClock{}
	}
	if logger == nil {
		logger = slog.Default()
	}
	ttl := cfg.DesktopTTL
	if ttl <= 0 {
		ttl = defaultDesktopTTL
	}
	if ttl > maxDesktopTTL {
		ttl = maxDesktopTTL
	}
	return &desktopManager{
		clock:        clock,
		logger:       logger,
		ttl:          ttl,
		passwordPath: desktopPasswordPath,
		vncAddr:      desktopVNCAddr,
		webAddr:      desktopWebsockifyAddr,
		startChild:   startDesktopChild,
		waitPort:     waitDesktopPort,
	}
}

type desktopStartResponse struct {
	Password  string `json:"password"`
	ExpiresAt string `json:"expiresAt"`
}

// Start creates the singleton desktop session or rejects a competing start.
// A start is never allowed to extend an existing session past its first TTL.
func (m *desktopManager) Start(parent context.Context) (desktopStartResponse, error) {
	if m == nil {
		return desktopStartResponse{}, errDesktopStart
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.cancelStart != nil {
		return desktopStartResponse{}, errDesktopBusy
	}
	ctx, cancel := context.WithTimeout(parent, desktopStartTimeout)
	m.cancelStart = cancel
	m.startDone = make(chan struct{})
	defer func() { cancel(); close(m.startDone); m.cancelStart = nil }()
	if err := ctx.Err(); err != nil {
		return desktopStartResponse{}, err
	}
	now := m.clock.Now()
	if current := m.session; current != nil {
		if now.Before(current.expiresAt) {
			return desktopStartResponse{}, errDesktopBusy
		}
		m.stopSessionLocked(current, "expired before restart")
	}

	password, err := newDesktopPassword()
	if err != nil {
		return desktopStartResponse{}, err
	}
	if err := writeDesktopPasswordFile(m.passwordPath, password); err != nil {
		return desktopStartResponse{}, fmt.Errorf("%w: password file: %v", errDesktopStart, err)
	}

	x11vnc, err := m.startChild(desktopX11VNCBin, []string{
		"-display", desktopDisplay,
		"-localhost",
		"-listen", "127.0.0.1",
		"-noipv6",
		"-rfbport", "5900",
		"-rfbauth", m.passwordPath,
		"-forever",
		"-shared",
		"-noxdamage",
		"-norc",
		"-quiet",
	})
	if err != nil {
		_ = os.Remove(m.passwordPath)
		return desktopStartResponse{}, fmt.Errorf("%w: x11vnc: %v", errDesktopStart, err)
	}
	if err := m.awaitPort(ctx, m.vncAddr, x11vnc); err != nil || childExited(x11vnc) {
		terminateDesktopChildren(x11vnc)
		_ = os.Remove(m.passwordPath)
		if err == nil {
			err = errors.New("x11vnc exited during startup")
		}
		return desktopStartResponse{}, fmt.Errorf("%w: %v", errDesktopStart, err)
	}

	websockify, err := m.startChild(desktopWebsockifyBin, []string{
		"--web=" + desktopNoVNCDir,
		desktopWebsockifyAddr,
		desktopVNCAddr,
	})
	if err != nil {
		terminateDesktopChildren(x11vnc)
		_ = os.Remove(m.passwordPath)
		return desktopStartResponse{}, fmt.Errorf("%w: websockify: %v", errDesktopStart, err)
	}
	if err := m.awaitPort(ctx, m.webAddr, websockify); err != nil ||
		childExited(x11vnc) || childExited(websockify) {
		terminateDesktopChildren(websockify, x11vnc)
		_ = os.Remove(m.passwordPath)
		if err == nil {
			err = errors.New("a desktop child exited during startup")
		}
		return desktopStartResponse{}, fmt.Errorf("%w: %v", errDesktopStart, err)
	}

	session := &desktopSession{
		password:     password,
		expiresAt:    m.clock.Now().Add(m.ttl),
		passwordPath: m.passwordPath,
		x11vnc:       x11vnc,
		websockify:   websockify,
		done:         make(chan struct{}),
	}
	m.session = session

	go m.watchChild(session, x11vnc, "x11vnc")
	go m.watchChild(session, websockify, "websockify")
	go m.expire(session)

	m.logger.Info("temporary desktop started", "expiresAt", session.expiresAt.UTC().Format(time.RFC3339))
	return session.response(), nil
}

// Keep the start reservation while allowing stop and shutdown to cancel
// readiness checks. Both listeners share one deadline shorter than control's.
func (m *desktopManager) awaitPort(ctx context.Context, addr string, child desktopChild) error {
	m.mu.Unlock()
	err := m.waitPort(ctx, addr, child)
	m.mu.Lock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// Stop closes the current desktop session, if any. It is idempotent.
func (m *desktopManager) Stop() {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancelStart != nil {
		m.cancelStart()
		done := m.startDone
		m.mu.Unlock()
		<-done
		m.mu.Lock()
		return
	}
	if m.session != nil {
		m.stopSessionLocked(m.session, "requested")
	}
}

// Shutdown closes the desktop session before the agent exits.
func (m *desktopManager) Shutdown(ctx context.Context) {
	if m == nil {
		return
	}
	done := make(chan struct{})
	go func() {
		m.Stop()
		close(done)
	}()
	if ctx == nil {
		<-done
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
		m.logger.Warn("desktop shutdown did not finish before the deadline")
	}
}

// Active reports whether a non-expired session exists. An expired session is
// cleaned up eagerly so the proxy never outlives the TTL.
func (m *desktopManager) Active() bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	current := m.session
	if current == nil {
		return false
	}
	if !m.clock.Now().Before(current.expiresAt) {
		m.stopSessionLocked(current, "expired")
		return false
	}
	return true
}

// ProxyHandler serves the authenticated noVNC subtree. It only proxies while a
// session is active, strips the /desktop/vnc prefix, and removes credentials
// and forwarding metadata before forwarding to websockify.
func (m *desktopManager) ProxyHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m == nil {
			writeJSON(w, http.StatusServiceUnavailable, errorResponse{Error: "desktop is not configured"})
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSON(w, http.StatusMethodNotAllowed, errorResponse{Error: "method not allowed"})
			return
		}
		if !m.Active() {
			writeJSON(w, http.StatusConflict, errorResponse{Error: "desktop session is not active"})
			return
		}
		m.proxyFor().ServeHTTP(w, r)
	})
}

func (m *desktopManager) proxyFor() http.Handler {
	m.proxyOnce.Do(func() {
		target, err := url.Parse("http://" + m.webAddr)
		if err != nil {
			m.proxy = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, http.StatusBadGateway, errorResponse{Error: "desktop proxy is unavailable"})
			})
			return
		}
		proxy := httputil.NewSingleHostReverseProxy(target)
		// NewSingleHostReverseProxy installs a Director; Rewrite and Director
		// are mutually exclusive. Rewrite is used so X-Forwarded-For is only
		// added when explicitly requested (it is not).
		proxy.Director = nil
		proxy.Rewrite = func(req *httputil.ProxyRequest) {
			req.SetURL(target)
			path := strings.TrimPrefix(req.In.URL.Path, desktopProxyPrefix)
			if path == "" {
				path = "/"
			}
			if !strings.HasPrefix(path, "/") {
				path = "/" + path
			}
			req.Out.URL.Path = path
			req.Out.URL.RawPath = ""
			req.Out.Host = target.Host
			stripDesktopHeaders(req.Out.Header)
		}
		proxy.FlushInterval = -1
		proxy.ModifyResponse = func(resp *http.Response) error {
			resp.Header.Del("Set-Cookie")
			return nil
		}
		proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, err error) {
			m.logger.Debug("desktop proxy failed", "error", err)
			writeJSON(w, http.StatusBadGateway, errorResponse{Error: "desktop proxy failed"})
		}
		m.proxy = proxy
	})
	if m.proxy == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeJSON(w, http.StatusBadGateway, errorResponse{Error: "desktop proxy is unavailable"})
		})
	}
	return m.proxy
}

func (m *desktopManager) expire(session *desktopSession) {
	timer := m.clock.NewTimer(m.ttl)
	defer timer.Stop()
	select {
	case <-session.done:
		return
	case <-timer.C():
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.session == session {
		m.stopSessionLocked(session, "ttl expired")
	}
}

func (m *desktopManager) watchChild(session *desktopSession, child desktopChild, name string) {
	err := child.Wait()
	select {
	case <-session.done:
		return
	default:
	}
	m.logger.Warn("desktop child exited; closing session", "child", name, "error", err)

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.session == session {
		m.stopSessionLocked(session, name+" exited")
	}
}

// stopSessionLocked closes the session barrier, kills both children and removes
// the private password file. The caller must hold m.mu.
func (m *desktopManager) stopSessionLocked(session *desktopSession, reason string) {
	if session == nil {
		return
	}
	session.closeOnce.Do(func() { close(session.done) })
	terminateDesktopChildren(session.websockify, session.x11vnc)
	if session.passwordPath != "" {
		if err := os.Remove(session.passwordPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			m.logger.Warn("could not remove temporary desktop password", "error", err)
		}
	}
	if m.session == session {
		m.session = nil
	}
	m.logger.Info("temporary desktop stopped", "reason", reason)
}

func (s *desktopSession) response() desktopStartResponse {
	return desktopStartResponse{
		Password:  s.password,
		ExpiresAt: s.expiresAt.UTC().Format(time.RFC3339),
	}
}

func newDesktopPassword() (string, error) {
	out := make([]byte, desktopPasswordLength)
	max := big.NewInt(int64(len(desktopPasswordChars)))
	for i := range out {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		out[i] = desktopPasswordChars[n.Int64()]
	}
	return string(out), nil
}

// writeDesktopPasswordFile writes the RFB password file atomically with mode
// 0600. The containing runtime directory must already exist.
func writeDesktopPasswordFile(path, password string) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".spotify-desktop-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(desktopPasswordCipher(password)); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func desktopPasswordCipher(password string) []byte {
	var plain [8]byte
	copy(plain[:], password)
	block, err := des.NewCipher(desktopDESKey[:])
	if err != nil {
		return nil
	}
	out := make([]byte, 8)
	block.Encrypt(out, plain[:])
	return out
}

func childExited(child desktopChild) bool {
	if child == nil {
		return true
	}
	select {
	case <-child.Done():
		return true
	default:
		return false
	}
}

func stripDesktopHeaders(headers http.Header) {
	for _, name := range []string{
		"Authorization",
		"Proxy-Authorization",
		"Cookie",
		"X-Api-Key",
		"X-Auth-Token",
		"X-Forwarded-For",
		"X-Forwarded-Host",
		"X-Forwarded-Proto",
		"X-Real-Ip",
		"Forwarded",
		"Origin",
	} {
		headers.Del(name)
	}
}

func terminateDesktopChildren(children ...desktopChild) {
	for _, child := range children {
		_ = child.Kill()
	}
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	for _, child := range children {
		select {
		case <-child.Done():
		case <-timer.C:
			return
		}
	}
}

func waitDesktopPort(ctx context.Context, addr string, child desktopChild) error {
	dialer := net.Dialer{Timeout: 250 * time.Millisecond}
	for {
		if childExited(child) {
			return errors.New("desktop child exited before its port opened")
		}
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-child.Done():
			return errors.New("desktop child exited during startup")
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// execDesktopChild wraps one fixed desktop process. Wait is consumed by a
// watcher goroutine; Kill is safe before or after exit.
type execDesktopChild struct {
	cmd  *exec.Cmd
	done chan struct{}
	err  error
}

func startDesktopChild(name string, args []string) (desktopChild, error) {
	cmd := exec.Command(name, args...)
	cmd.Env = sessionEnv(os.Environ(), defaultHomeDir())
	configureDesktopChild(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	child := &execDesktopChild{cmd: cmd, done: make(chan struct{})}
	go func() {
		child.err = cmd.Wait()
		close(child.done)
	}()
	return child, nil
}

func (c *execDesktopChild) Wait() error {
	<-c.done
	return c.err
}

func (c *execDesktopChild) Kill() error {
	if c == nil || c.cmd == nil || c.cmd.Process == nil {
		return nil
	}
	// Wait has already reaped the process. Do not signal its PID after that:
	// the PID could belong to an unrelated process by now.
	select {
	case <-c.done:
		return nil
	default:
	}
	return killDesktopProcess(c.cmd.Process)
}

func (c *execDesktopChild) Done() <-chan struct{} { return c.done }
