// Package stream ties a real-time PCM source to an Ogg/Opus encoder and an
// HTTP response. Each listener gets its own source and encoder pipeline. For a
// single-listener prototype this is the simplest design that is still correct:
// clients always start at Ogg page zero with valid headers, and a slow or stuck
// client can only block itself.
package stream

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"audiostream/internal/capture"
	"audiostream/internal/encode"
)

// Config describes the pipeline served to every listener.
type Config struct {
	Source       capture.Source
	Format       capture.Format
	Encoder      encode.Options
	WriteTimeout time.Duration
	MaxClients   int
	Logger       *slog.Logger
}

// Service is the /stream HTTP handler.
type Service struct {
	source       capture.Source
	format       capture.Format
	encoder      encode.Options
	writeTimeout time.Duration
	log          *slog.Logger
	sem          chan struct{}
	active       atomic.Int64
	total        atomic.Uint64
	bytes        atomic.Uint64
	started      time.Time
}

// Stats is a snapshot of stream activity for diagnostics.
type Stats struct {
	ActiveClients int       `json:"activeClients"`
	MaxClients    int       `json:"maxClients"`
	TotalClients  uint64    `json:"totalClients"`
	BytesSent     uint64    `json:"bytesSent"`
	StartedAt     time.Time `json:"startedAt"`
	Source        string    `json:"source"`
	// Capture is present only for sources that can fail independently
	// (currently the PulseAudio/PipeWire monitor source or the capture-only
	// Unix PCM socket).
	Capture *capture.Diagnostics `json:"capture,omitempty"`
}

// New validates the configuration and returns a Service.
func New(cfg Config) (*Service, error) {
	if cfg.Source == nil {
		return nil, errors.New("stream: source is required")
	}
	if err := cfg.Format.Validate(); err != nil {
		return nil, fmt.Errorf("stream: %w", err)
	}
	if cfg.MaxClients < 1 {
		return nil, errors.New("stream: max clients must be positive")
	}
	if cfg.WriteTimeout < time.Second {
		return nil, errors.New("stream: write timeout must be at least one second")
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	return &Service{
		source:       cfg.Source,
		format:       cfg.Format,
		encoder:      cfg.Encoder,
		writeTimeout: cfg.WriteTimeout,
		log:          cfg.Logger,
		sem:          make(chan struct{}, cfg.MaxClients),
		started:      time.Now(),
	}, nil
}

// Stats returns a snapshot of stream activity.
func (s *Service) Stats() Stats {
	stats := Stats{
		ActiveClients: int(s.active.Load()),
		MaxClients:    cap(s.sem),
		TotalClients:  s.total.Load(),
		BytesSent:     s.bytes.Load(),
		StartedAt:     s.started,
		Source:        s.source.Name(),
	}
	if d, ok := s.source.(capture.Diagnoser); ok {
		diag := d.Diagnostics()
		stats.Capture = &diag
	}
	return stats
}

// ServeHTTP streams Ogg/Opus until the client goes away or the encoder fails.
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// ServeMux routes HEAD to GET handlers; a HEAD probe must not allocate an
	// encoder, source goroutine or client slot.
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "audio/ogg; codecs=opus")
		w.Header().Set("Cache-Control", "no-store, no-transform")
		w.Header().Set("Accept-Ranges", "none")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		return
	}

	select {
	case s.sem <- struct{}{}:
		defer func() { <-s.sem }()
	default:
		w.Header().Set("Retry-After", "5")
		http.Error(w, "stream capacity reached; try again shortly", http.StatusServiceUnavailable)
		return
	}

	s.active.Add(1)
	s.total.Add(1)
	defer s.active.Add(-1)

	start := time.Now()
	log := s.log.With("remote", r.RemoteAddr)
	rc := http.NewResponseController(w)

	enc, err := encode.Start(s.encoder)
	if err != nil {
		log.Error("encoder failed to start", "error", err)
		http.Error(w, "encoder unavailable", http.StatusInternalServerError)
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// Start producing PCM before waiting for output: FFmpeg's input probe does
	// not finish (and therefore no Ogg headers are written) until it has read
	// from stdin. The source blocks on the stdin pipe, which is the intended
	// backpressure mechanism.
	srcDone := make(chan error, 1)
	go func() {
		err := s.source.Stream(ctx, enc, s.format)
		_ = enc.CloseInput()
		srcDone <- err
	}()

	// Wait for actual encoder output before committing a 200 response. This
	// turns an immediately failing FFmpeg process into an honest 500 instead
	// of an empty audio stream.
	prelude, err := readPrelude(ctx, enc, 8*time.Second)
	if err != nil {
		cancel()
		_ = enc.Close(2 * time.Second)
		select {
		case <-srcDone:
		case <-time.After(2 * time.Second):
		}
		log.Error("encoder produced no output", "error", err, "encoderError", enc.Stderr())
		http.Error(w, "encoder failed to start", http.StatusInternalServerError)
		return
	}
	if !bytes.HasPrefix(prelude, []byte("OggS")) {
		cancel()
		_ = enc.Close(2 * time.Second)
		select {
		case <-srcDone:
		case <-time.After(2 * time.Second):
		}
		log.Error("encoder output is not an Ogg stream", "encoderError", enc.Stderr())
		http.Error(w, "encoder produced invalid output", http.StatusInternalServerError)
		return
	}

	h := w.Header()
	h.Set("Content-Type", "audio/ogg; codecs=opus")
	h.Set("Cache-Control", "no-store, no-transform")
	h.Set("Pragma", "no-cache")
	h.Set("Accept-Ranges", "none")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)

	out := &clientWriter{w: w, rc: rc, timeout: s.writeTimeout, total: &s.bytes}

	preludeWritten, copyErr := out.Write(prelude)
	written := int64(preludeWritten)
	if copyErr == nil {
		var n int64
		n, copyErr = io.CopyBuffer(out, enc, make([]byte, 32*1024))
		written += n
	}

	cancel()
	_ = rc.SetWriteDeadline(time.Time{})
	waitErr := enc.Close(2 * time.Second)
	var srcErr error
	select {
	case srcErr = <-srcDone:
	case <-time.After(2 * time.Second):
		// Defensive: every current source returns promptly after cancellation,
		// but a source that ignores its context must not pin the handler and
		// its listener slot forever.
		log.Warn("audio source did not stop within 2s of cancellation")
	}

	duration := time.Since(start).Round(time.Millisecond)
	if copyErr != nil && !isDisconnect(copyErr) {
		log.Warn("client stream ended with write error", "error", copyErr, "bytes", written, "duration", duration)
	} else if waitErr != nil && enc.Stderr() != "" {
		log.Warn("encoder exited with an error", "error", waitErr, "stderr", enc.Stderr(), "bytes", written)
	} else if srcErr != nil && !isExpectedSourceError(srcErr) {
		log.Warn("audio source stopped", "error", srcErr, "bytes", written)
	} else {
		log.Info("client stream ended", "bytes", written, "duration", duration)
	}
}

type clientWriter struct {
	w       io.Writer
	rc      *http.ResponseController
	timeout time.Duration
	total   *atomic.Uint64
}

func (c *clientWriter) Write(p []byte) (int, error) {
	if err := c.rc.SetWriteDeadline(time.Now().Add(c.timeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return 0, fmt.Errorf("set write deadline: %w", err)
	}
	n, err := c.w.Write(p)
	if n > 0 {
		c.total.Add(uint64(n))
	}
	if err == nil {
		if ferr := c.rc.Flush(); ferr != nil && !errors.Is(ferr, http.ErrNotSupported) {
			return n, fmt.Errorf("flush: %w", ferr)
		}
	}
	return n, err
}

func readPrelude(ctx context.Context, r io.Reader, timeout time.Duration) ([]byte, error) {
	type result struct {
		data []byte
		err  error
	}
	ch := make(chan result, 1)
	go func() {
		buf := make([]byte, 8192)
		n, err := r.Read(buf)
		ch <- result{data: buf[:n], err: err}
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case res := <-ch:
		if res.err != nil {
			return nil, res.err
		}
		return res.data, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, errors.New("timed out waiting for encoder output")
	}
}

func isDisconnect(err error) bool {
	return errors.Is(err, context.Canceled) ||
		errors.Is(err, io.ErrClosedPipe) ||
		errors.Is(err, net.ErrClosed) ||
		errors.Is(err, os.ErrDeadlineExceeded)
}

func isExpectedSourceError(err error) bool {
	return err == nil ||
		errors.Is(err, context.Canceled) ||
		errors.Is(err, io.ErrClosedPipe) ||
		errors.Is(err, net.ErrClosed)
}
