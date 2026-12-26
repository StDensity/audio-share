package capture

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"time"
)

// Socket captures raw interleaved s16le PCM from a Unix stream socket. It is
// the capture-only counterpart of the full Pulse source: a sidecar serves one
// parec capture per connection, and this source simply dials it, buffers the
// bytes and paces them to the encoder.
//
// The socket may be absent, restart or stall at any time. A listener's HTTP
// stream must survive all of those, so dialling and reading are retried forever
// while the pacer fills gaps with silence.
type Socket struct {
	Path string

	stats pulseStats
}

// socketReadTimeout bounds a single read. A sidecar that accepts a connection
// but then wedges would otherwise never be retried. Normal capture delivers
// frames continuously (silence when nothing plays), so a quiet socket for this
// long is a failure.
const socketReadTimeout = 8 * time.Second

// NewSocket returns a Socket source that reads PCM from the Unix socket at
// path.
func NewSocket(path string) *Socket { return &Socket{Path: path} }

// Name implements Source.
func (s *Socket) Name() string { return "socket" }

// Stream implements Source.
func (s *Socket) Stream(ctx context.Context, dst io.Writer, format Format) error {
	if err := format.Validate(); err != nil {
		return err
	}
	if s.Path == "" {
		return errors.New("socket capture requires a socket path (for example /run/audio/capture.sock)")
	}

	log := slog.Default().With("component", "capture.socket", "path", s.Path)

	s.stats.active.Add(1)
	defer s.stats.endStream()

	if err := ctx.Err(); err != nil {
		return err
	}

	buf := newPCMBuffer(format, pulseBufferMS, &s.stats.dropped)

	// runCtx stops the supervisor when the pacer exits, including on a write
	// error rather than only context cancellation.
	runCtx, stop := context.WithCancel(ctx)
	defer stop()

	supDone := make(chan struct{})
	go func() {
		defer close(supDone)
		s.supervise(runCtx, buf, log)
	}()

	err := s.pace(ctx, dst, format, buf)

	// Close the connection and reap the supervisor before returning so Stream
	// never leaks a goroutine or socket.
	stop()
	<-supDone
	return err
}

// pace owns output timing. Each tick emits exactly one 20ms chunk, either from
// the jitter buffer or as silence. A ticker is deliberate: if a write blocks
// on a slow encoder, ticks are dropped rather than queued, so the source never
// bursts to catch up.
func (s *Socket) pace(ctx context.Context, dst io.Writer, format Format, buf *pcmBuffer) error {
	chunk := make([]byte, format.FrameSize(DefaultChunkMS)*format.BytesPerFrame())
	interval := time.Duration(DefaultChunkMS) * time.Millisecond
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if !buf.ReadChunk(chunk) {
				// A partial frame would corrupt channel alignment, so the
				// buffer is never drained by less than a whole chunk.
				clear(chunk)
				s.stats.silence.Add(1)
			}
			s.stats.bufferedMS.Store(int64(buf.DepthMS()))
			if _, err := dst.Write(chunk); err != nil {
				return fmt.Errorf("write pcm: %w", err)
			}
		}
	}
}

// supervise keeps one socket connection alive for the lifetime of a listener.
// It never gives up: the stream stays alive with silence while the sidecar is
// unavailable or restarting.
func (s *Socket) supervise(ctx context.Context, buf *pcmBuffer, log *slog.Logger) {
	const (
		initialBackoff = 250 * time.Millisecond
		maxBackoff     = 5 * time.Second
		// A connection must run this long before it counts as healthy. A
		// sidecar that accepts and immediately closes must keep growing the
		// backoff instead of being retried every 250ms forever.
		healthyAfter = time.Second
	)
	backoff := initialBackoff
	consecutiveFailures := 0
	retry := false

	for {
		if ctx.Err() != nil {
			return
		}
		if retry {
			s.stats.restarts.Add(1)
		}

		attemptStart := time.Now()
		produced, err := s.captureOnce(ctx, buf)
		if ctx.Err() != nil {
			// Cancellation closes the connection; that is a normal shutdown,
			// not a capture failure worth logging or retrying.
			return
		}
		if err == nil {
			err = errors.New("capture connection ended unexpectedly")
		}

		healthy := produced > 0 && time.Since(attemptStart) >= healthyAfter
		if healthy {
			backoff = initialBackoff
			consecutiveFailures = 0
		}
		consecutiveFailures++

		msg := boundedPulseError(err)
		s.stats.recordFailure(msg)

		// Warn on the first failure and periodically after that; a
		// permanently unavailable sidecar must not fill the log for every
		// listener.
		if consecutiveFailures == 1 || consecutiveFailures%10 == 0 {
			log.Warn("socket capture failed",
				"error", msg,
				"produced", produced,
				"consecutive", consecutiveFailures,
				"retry", backoff.String(),
			)
		} else {
			log.Debug("socket capture failed",
				"error", msg,
				"produced", produced,
				"consecutive", consecutiveFailures,
				"retry", backoff.String(),
			)
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		retry = true
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

// captureOnce dials the sidecar and reads PCM into buf until the connection
// fails, stalls, or the context is cancelled.
func (s *Socket) captureOnce(ctx context.Context, buf *pcmBuffer) (int64, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", s.Path)
	if err != nil {
		return 0, fmt.Errorf("dial capture socket: %w", err)
	}
	defer conn.Close()

	// Closing the connection unblocks a pending Read on cancellation. The
	// deferred Close covers the same goroutine at every other exit.
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()

	tmp := make([]byte, 64*1024)
	var produced int64
	for {
		// Reset the deadline for every read: a sidecar that stops delivering
		// frames is retried, and each successful read grants a fresh window.
		_ = conn.SetReadDeadline(time.Now().Add(socketReadTimeout))
		n, readErr := conn.Read(tmp)
		if n > 0 {
			_, _ = buf.Write(tmp[:n])
			produced += int64(n)
			s.stats.dataArrived()
		}
		if readErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return produced, ctxErr
			}
			if errors.Is(readErr, io.EOF) {
				return produced, errors.New("capture socket closed by peer")
			}
			return produced, fmt.Errorf("read capture socket: %w", readErr)
		}
	}
}

// Diagnostics implements Diagnoser. Values are aggregated across every active
// Stream; BufferedMS is the last depth sampled by whichever pacer ran most
// recently.
func (s *Socket) Diagnostics() Diagnostics {
	return diagnosticsFromStats(&s.stats)
}

// diagnosticsFromStats builds the shared capture-health snapshot used by the
// socket source. It mirrors Pulse.Diagnostics so control endpoints see the
// same state names and counters for every real capture source.
func diagnosticsFromStats(stats *pulseStats) Diagnostics {
	active := int(stats.active.Load())

	lastErrorNS := stats.lastErrorNS.Load()
	lastDataNS := stats.lastDataNS.Load()

	diag := Diagnostics{
		ActiveStreams: active,
		Restarts:      stats.restarts.Load(),
		Failures:      stats.failures.Load(),
		SilenceChunks: stats.silence.Load(),
		DroppedBytes:  stats.dropped.Load(),
		BufferedMS:    int(stats.bufferedMS.Load()),
	}
	stats.mu.Lock()
	diag.LastError = stats.lastError
	lastErrorAt := stats.lastErrorAt
	stats.mu.Unlock()
	if !lastErrorAt.IsZero() {
		diag.LastErrorAt = &lastErrorAt
	}
	if lastDataNS != 0 {
		lastDataAt := time.Unix(0, lastDataNS)
		diag.LastDataAt = &lastDataAt
	}

	switch {
	case active == 0:
		diag.State = "idle"
	case lastDataNS == 0 && lastErrorNS == 0:
		// A capture is starting and has neither delivered PCM nor failed yet.
		diag.State = "starting"
	case lastDataNS > lastErrorNS:
		diag.State = "streaming"
	default:
		diag.State = "retrying"
	}
	return diag
}
