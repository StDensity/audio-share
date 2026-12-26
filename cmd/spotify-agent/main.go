package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const (
	httpShutdownTimeout    = 10 * time.Second
	desktopShutdownTimeout = 5 * time.Second
	// agentStopSlack covers scheduling between the two SPOTIFY_STOP_TIMEOUT
	// waits inside Agent.Stop. The outer budget only keeps the process from
	// blocking forever; Stop still owns the actual SIGTERM/SIGKILL deadlines.
	agentStopSlack = 2 * time.Second
)

func main() {
	if err := run(); err != nil {
		slog.Error("fatal", "error", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := LoadConfig(os.LookupEnv)
	if err != nil {
		return err
	}

	logger := newLogger(cfg.LogLevel)
	slog.SetDefault(logger)

	// Only one agent may own lifecycle state for this container. Take the lock
	// before New/Adopt so a duplicate process fails fast instead of racing for
	// the pidfile or replacing the lifecycle socket. The lock lives next to the
	// container-local pidfile; start.sh removes it when the PID namespace is
	// replaced, so a new container never inherits a stale adoption record.
	// Even with the pidfile disabled, the default lock path still serializes
	// agents.
	lockPath := defaultPIDFile + ".lock"
	if strings.TrimSpace(cfg.PIDFile) != "" {
		lockPath = cfg.PIDFile + ".lock"
	}
	lock, err := acquireAgentLock(lockPath)
	if err != nil {
		return fmt.Errorf("another spotify-agent is already running (lock %s): %w", lockPath, err)
	}
	defer func() {
		if relErr := lock.Release(); relErr != nil {
			logger.Warn("could not release agent lock", "error", relErr)
		}
	}()

	probe := newMPRISProbe(cfg.MPRISName)
	defer func() { _ = probe.Close() }()

	agent, err := New(Options{
		Config:   cfg,
		Launcher: newExecLauncher(cfg.SpotifyBin),
		Probe:    probe,
		Proc:     newProcTable(),
		LoginQR:  newLoginQRProvider(cfg.LoginQRScript),
		Clock:    SystemClock{},
		Logger:   logger,
	})
	if err != nil {
		return err
	}

	// Adopt a Spotify process left behind by a previous agent before serving
	// requests, so a supervisor restart cannot launch a duplicate client.
	_ = agent.Adopt()

	// The temporary desktop is created on demand by POST /desktop/start. It is
	// always available here; a missing x11vnc/websockify fails that request
	// closed instead of preventing the agent from serving lifecycle calls.
	// A forced agent exit can leave the previous private RFB file behind.
	if err := os.Remove(desktopPasswordPath); err != nil && !os.IsNotExist(err) {
		logger.Warn("could not clean up stale desktop credentials", "error", err)
	}
	desktop := newDesktopManager(cfg, SystemClock{}, logger)
	agent.desktop = desktop

	appCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	ln, err := listenUnix(cfg.SocketPath)
	if err != nil {
		return fmt.Errorf("listen on unix socket %s: %w", cfg.SocketPath, err)
	}
	defer func() {
		_ = ln.Close()
		_ = os.Remove(cfg.SocketPath)
	}()

	logger.Info("spotify lifecycle agent listening",
		"socket", cfg.SocketPath,
		"spotifyBin", cfg.SpotifyBin,
		"mprisName", cfg.MPRISName,
		"idleTimeout", cfg.IdleTimeout,
		"startTimeout", cfg.StartTimeout,
		"stopTimeout", cfg.StopTimeout,
		"loginQR", cfg.LoginQRScript != "",
	)

	go agent.Run(appCtx)

	srv := newHTTPServer(NewHandlerWithDesktop(agent, desktop, cfg.Token, logger), logger)
	serveErr := make(chan error, 1)
	serveDone := make(chan struct{})
	go func() {
		serveErr <- srv.Serve(ln)
		close(serveDone)
	}()

	var runErr error
	select {
	case <-appCtx.Done():
		logger.Info("shutdown requested")
	case err := <-serveErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			runErr = fmt.Errorf("http server: %w", err)
		}
	}

	// Stop the inactivity loop before the explicit stop below. A concurrent idle
	// check collapses into the same state machine and cannot double-signal.
	stop()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), httpShutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logger.Warn("graceful HTTP shutdown incomplete; closing remaining connections", "error", err)
		_ = srv.Close()
	}
	<-serveDone

	// Close the temporary desktop before Spotify itself stops. The TTL would
	// eventually do this, but shutdown must not leave x11vnc, websockify or the
	// private password file behind.
	desktopShutdownCtx, cancelDesktop := context.WithTimeout(context.Background(), desktopShutdownTimeout)
	defer cancelDesktop()
	desktop.Shutdown(desktopShutdownCtx)

	// The container signal is the last chance to stop Spotify cleanly. This is
	// bounded by SPOTIFY_STOP_TIMEOUT; a SIGKILLed agent leaves the pidfile in
	// place so the next agent can adopt the player instead.
	stopAgentBounded(agent, cfg.StopTimeout, logger)

	logger.Info("stopped")
	return runErr
}

// stopAgentBounded stops Spotify before the process exits without waiting
// forever. Agent.Stop uses SPOTIFY_STOP_TIMEOUT for SIGTERM and then again
// after SIGKILL, so the outer budget is twice that plus a small slack.
func stopAgentBounded(agent *Agent, stopTimeout time.Duration, logger *slog.Logger) {
	if agent == nil {
		return
	}
	before := agent.Status()
	if before.PID == 0 {
		logger.Info("no spotify process was running at exit", "state", before.State)
		return
	}
	budget := 2*stopTimeout + agentStopSlack
	if budget <= 0 {
		budget = httpShutdownTimeout
	}
	done := make(chan Status, 1)
	go func() { done <- agent.Stop() }()
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case st := <-done:
		switch st.State {
		case StateStopped:
			logger.Info("spotify stopped before exit")
		case StateFailed:
			logger.Warn("spotify did not stop cleanly before exit", "state", st.State, "error", st.Error)
		default:
			logger.Warn("spotify state at exit is not stopped", "state", st.State)
		}
	case <-timer.C:
		logger.Warn("spotify stop exceeded the shutdown budget; exiting anyway", "budget", budget)
	}
}

func newLogger(level string) *slog.Logger {
	var lvl slog.Level
	if err := lvl.UnmarshalText([]byte(level)); err != nil {
		lvl = slog.LevelInfo
	}
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl}))
}
