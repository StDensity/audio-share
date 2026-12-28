// Command audiocontrol is the Now Playing control service. It exposes a small
// authenticated HTTP API and a mobile-friendly UI for a filtered MPRIS player,
// and serves the shared Ogg/Opus live stream from the same process.
//
// The control service never receives the Spotify profile and runs with a
// dedicated identity; the optional discovery bridge is disabled by default.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"audiostream/internal/capture"
	"audiostream/internal/config"
	"audiostream/internal/control"
	"audiostream/internal/encode"
	"audiostream/internal/provider"
	"audiostream/internal/provider/mpris"
	"audiostream/internal/stream"
)

// version is overridden at build time with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(runHealthcheck())
	}
	if err := run(); err != nil {
		slog.Error("fatal", "error", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := control.LoadConfig(os.Getenv)
	if err != nil {
		return err
	}

	logger := newLogger(cfg.LogLevel)
	slog.SetDefault(logger)
	// The control token and lifecycle token are held in the config and client
	// objects. Remove them from the process environment so encoder/capture
	// children cannot inherit them.
	_ = os.Unsetenv("CONTROL_TOKEN")
	_ = os.Unsetenv("LIFECYCLE_TOKEN")
	_ = os.Unsetenv("AUTH_TOKEN")
	logger.Info("starting audio control",
		"version", version,
		"env", cfg.Env,
		"provider", cfg.Provider,
		"source", cfg.Audio.Source,
		"device", cfg.Audio.Device,
		"socket", cfg.SocketPath,
		"lifecycleSocket", cfg.LifecycleSocket,
		"bitrateKbps", cfg.Audio.BitrateKbps,
		"sampleRate", cfg.Audio.SampleRate,
		"channels", cfg.Audio.Channels,
		"addr", cfg.HTTPAddr,
	)
	if cfg.Env == config.EnvProduction && !cfg.SecureCookies {
		logger.Warn("CONTROL_COOKIE_SECURE=false in production: control cookies will be sent over plain HTTP")
	}
	if cfg.WebRTCSkipReason != "" {
		logger.Warn("WebRTC auto-configuration skipped; HTTP transport remains available", "reason", cfg.WebRTCSkipReason)
	}
	if cfg.StateFile == "" {
		logger.Warn("CONTROL_STATE_FILE is not set: revocable sessions and paired credentials are in-memory only")
	}

	var prov provider.Provider
	switch cfg.Provider {
	case control.ProviderMock:
		prov = provider.NewMock()
	case control.ProviderMPRIS:
		if strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) == "" {
			return errors.New("DBUS_SESSION_BUS_ADDRESS must point at the filtered MPRIS proxy")
		}
		prov = mpris.New(mpris.Config{
			Name:           cfg.MPRISName,
			ExpectedUID:    cfg.ExpectedUID,
			HasExpectedUID: cfg.HasExpectedUID,
			RequireUID:     cfg.RequireUID,
		})
	default:
		return fmt.Errorf("unsupported CONTROL_PROVIDER %q", cfg.Provider)
	}
	defer prov.Close()

	appCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	preflightCtx, cancelPreflight := context.WithTimeout(appCtx, 20*time.Second)
	ffmpegVersion, err := encode.Preflight(preflightCtx, cfg.FFmpegPath)
	cancelPreflight()
	if err != nil {
		return err
	}
	logger.Info("ffmpeg ready", "version", ffmpegVersion, "path", cfg.FFmpegPath)

	if cfg.Audio.Source == config.SourcePulse {
		pulseCtx, cancelPulse := context.WithTimeout(appCtx, 20*time.Second)
		err := capture.PreflightPulse(pulseCtx, cfg.FFmpegPath)
		cancelPulse()
		if err != nil {
			return err
		}
		logger.Info("ffmpeg pulse input ready", "device", cfg.Audio.Device)
	}

	source, err := newSource(cfg)
	if err != nil {
		return err
	}

	format := capture.Format{SampleRate: cfg.Audio.SampleRate, Channels: cfg.Audio.Channels}
	streams, err := stream.New(stream.Config{
		Source: source,
		Format: format,
		Encoder: encode.Options{
			FFmpegPath:  cfg.FFmpegPath,
			BitrateKbps: cfg.Audio.BitrateKbps,
			SampleRate:  format.SampleRate,
			Channels:    format.Channels,
			FrameMS:     encode.DefaultFrameMS,
			PageMS:      encode.DefaultPageMS,
		},
		WriteTimeout: cfg.WriteTimeout,
		MaxClients:   cfg.MaxClients,
		Logger:       logger,
	})
	if err != nil {
		return err
	}

	api, err := control.New(control.Deps{
		Config:        cfg,
		Provider:      prov,
		Streams:       streams,
		Source:        source,
		Logger:        logger,
		Version:       version,
		FFmpegVersion: ffmpegVersion,
	})
	if err != nil {
		return err
	}

	defer api.Close()

	srv := &http.Server{Handler: api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
		WriteTimeout:      0,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
		BaseContext:       func(net.Listener) context.Context { return appCtx },
	}

	ln, err := net.Listen("tcp", cfg.HTTPAddr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", cfg.HTTPAddr, err)
	}
	logger.Info("control server listening", "addr", ln.Addr().String())

	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()

	select {
	case <-appCtx.Done():
		logger.Info("shutdown requested")
		// End SSE subscribers and the state poller before waiting for HTTP
		// handlers; Shutdown otherwise waits for long-lived event streams.
		api.Close()
	case err := <-serveErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("http server: %w", err)
		}
		return nil
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logger.Warn("graceful shutdown incomplete; closing remaining connections", "error", err)
		_ = srv.Close()
	}
	<-serveErr
	logger.Info("stopped")
	return nil
}

func newSource(cfg *control.Config) (capture.Source, error) {
	switch cfg.Audio.Source {
	case config.SourceSynthetic:
		return capture.NewSynthetic(), nil
	case config.SourceFile:
		return &capture.File{Path: cfg.Audio.FilePath, FFmpegPath: cfg.FFmpegPath}, nil
	case config.SourcePulse:
		return capture.NewPulse(cfg.Audio.Device, cfg.FFmpegPath), nil
	case control.SourceSocket:
		return capture.NewSocket(cfg.SocketPath), nil
	default:
		return nil, fmt.Errorf("unsupported AUDIO_SOURCE %q", cfg.Audio.Source)
	}
}

func newLogger(level string) *slog.Logger {
	var lvl slog.Level
	if err := lvl.UnmarshalText([]byte(level)); err != nil {
		lvl = slog.LevelInfo
	}
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl}))
}

func runHealthcheck() int {
	addr := os.Getenv("CONTROL_ADDR")
	if addr == "" {
		addr = ":" + envOr("CONTROL_PORT", "8090")
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "healthcheck: bad CONTROL_ADDR %q: %v\n", addr, err)
		return 1
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}

	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		fmt.Fprintf(os.Stderr, "healthcheck: %v\n", err)
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		fmt.Fprintf(os.Stderr, "healthcheck: status %d\n", resp.StatusCode)
		return 1
	}
	return 0
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}
