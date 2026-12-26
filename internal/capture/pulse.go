package capture

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"audiostream/internal/procutil"
)

// Pulse captures PCM from a PulseAudio or PipeWire-pulse source, typically a
// monitor source such as "remote_audio.monitor". FFmpeg's native pulse input
// handles the protocol; this file only supervises the child, buffers its
// output and paces it to the encoder.
//
// The audio server may be absent, restart, or lose the configured device at
// any time. A listener's HTTP stream must survive all of those, so the capture
// child is retried forever while the pacer fills gaps with silence.
type Pulse struct {
	Device     string
	FFmpegPath string

	// start launches one capture child. It returns an unstarted command so the
	// supervisor owns Start and exactly one Wait. Tests replace it to simulate
	// failures without a Pulse server; production uses startProcess.
	start func(ctx context.Context, device string, format Format) (*exec.Cmd, io.ReadCloser, error)
	// idleTimeout is how long the capture may produce no PCM before it is
	// killed and retried. Pulse servers normally deliver silence continuously;
	// a hung FFmpeg is the one failure that would otherwise never recover.
	idleTimeout time.Duration

	stats pulseStats
}

// defaultPulseIdleTimeout bounds how long a capture may produce no PCM at all.
// Normal monitor capture always delivers frames (silence when nothing plays).
const defaultPulseIdleTimeout = 8 * time.Second

// pulseBufferMS bounds the decoded PCM jitter buffer. Half a second is enough
// to ride out scheduling jitter and short audio-server stalls without adding
// noticeable latency to a live stream.
const pulseBufferMS = 500

// NewPulse returns a Pulse source for device. An empty FFmpeg path falls back
// to "ffmpeg" on PATH.
func NewPulse(device, ffmpegPath string) *Pulse {
	if ffmpegPath == "" {
		ffmpegPath = "ffmpeg"
	}
	return &Pulse{Device: device, FFmpegPath: ffmpegPath, idleTimeout: defaultPulseIdleTimeout}
}

// Name implements Source.
func (p *Pulse) Name() string { return "pulse" }

// Stream implements Source.
func (p *Pulse) Stream(ctx context.Context, dst io.Writer, format Format) error {
	if err := format.Validate(); err != nil {
		return err
	}
	if p.Device == "" {
		return errors.New("pulse capture requires a device (for example remote_audio.monitor)")
	}

	log := slog.Default().With("component", "capture.pulse", "device", p.Device)

	p.stats.active.Add(1)
	defer p.stats.endStream()

	if err := ctx.Err(); err != nil {
		return err
	}

	buf := newPCMBuffer(format, pulseBufferMS, &p.stats.dropped)

	// runCtx stops the supervisor when the pacer exits, including on a write
	// error rather than only context cancellation.
	runCtx, stop := context.WithCancel(ctx)
	defer stop()

	supDone := make(chan struct{})
	go func() {
		defer close(supDone)
		p.supervise(runCtx, p.Device, format, buf, log)
	}()

	err := p.pace(ctx, dst, format, buf)

	// Kill and reap the child before returning so Stream never leaks a process.
	stop()
	<-supDone
	return err
}

// pace owns output timing. Each tick emits exactly one 20ms frame, either from
// the jitter buffer or as silence. Using a ticker instead of an accumulator is
// deliberate: a blocked encoder drops ticks instead of causing a burst of
// catch-up audio later.
func (p *Pulse) pace(ctx context.Context, dst io.Writer, format Format, buf *pcmBuffer) error {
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
				p.stats.silence.Add(1)
			}
			p.stats.bufferedMS.Store(int64(buf.DepthMS()))
			if _, err := dst.Write(chunk); err != nil {
				return fmt.Errorf("write pcm: %w", err)
			}
		}
	}
}

// supervise keeps one capture child alive for the lifetime of a listener. It
// never gives up: the stream stays alive with silence while the audio server,
// device or FFmpeg is unavailable.
func (p *Pulse) supervise(ctx context.Context, device string, format Format, buf *pcmBuffer, log *slog.Logger) {
	const (
		initialBackoff = 250 * time.Millisecond
		maxBackoff     = 5 * time.Second
		// A capture must run this long before it counts as healthy. A server
		// that accepts and immediately fails must keep growing the backoff
		// instead of being retried every 250ms forever.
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
			p.stats.restarts.Add(1)
		}

		attemptStart := time.Now()
		produced, err := p.captureOnce(ctx, device, format, buf)
		if ctx.Err() != nil {
			// Cancellation kills the child; that is a normal shutdown, not a
			// capture failure worth logging or retrying.
			return
		}
		if err == nil {
			err = errors.New("capture ended unexpectedly")
		}

		healthy := produced > 0 && time.Since(attemptStart) >= healthyAfter
		if healthy {
			backoff = initialBackoff
			consecutiveFailures = 0
		}
		consecutiveFailures++

		msg := boundedPulseError(err)
		p.stats.recordFailure(msg)

		// Warn on the first failure and periodically after that; a permanently
		// unavailable server must not fill the log for every listener.
		if consecutiveFailures == 1 || consecutiveFailures%10 == 0 {
			log.Warn("pulse capture failed",
				"error", msg,
				"produced_bytes", produced,
				"consecutive_failures", consecutiveFailures,
				"retry_in", backoff.String(),
			)
		} else {
			log.Debug("pulse capture failed",
				"error", msg,
				"produced_bytes", produced,
				"consecutive_failures", consecutiveFailures,
				"retry_in", backoff.String(),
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

// captureOnce runs one child until it exits or the context is cancelled. It
// always calls Wait exactly once after all stdout reads finish.
func (p *Pulse) captureOnce(ctx context.Context, device string, format Format, buf *pcmBuffer) (int64, error) {
	start := p.start
	if start == nil {
		start = p.startProcess
	}
	cmd, stdout, err := start(ctx, device, format)
	if err != nil {
		return 0, fmt.Errorf("start pulse capture: %w", err)
	}
	if stdout == nil {
		return 0, errors.New("start pulse capture: no stdout pipe")
	}

	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		return 0, fmt.Errorf("start ffmpeg pulse capture: %w", err)
	}

	// Kill promptly on cancellation. Closing stdout as well unblocks the read
	// even if a child process inherited the write end. Wait is still called
	// exactly once below.
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = cmd.Process.Kill()
			_ = stdout.Close()
		case <-done:
		}
	}()
	defer close(done)

	// If FFmpeg wedges without exiting (for example after the Pulse socket
	// disappears), it would never be retried. Kill it after a period with no
	// PCM at all; the pacer keeps sending silence meanwhile.
	idleTimeout := p.idleTimeout
	if idleTimeout <= 0 {
		idleTimeout = defaultPulseIdleTimeout
	}
	var lastData atomic.Int64
	lastData.Store(time.Now().UnixNano())
	var idleKilled atomic.Bool

	watchInterval := idleTimeout / 4
	if watchInterval < 50*time.Millisecond {
		watchInterval = 50 * time.Millisecond
	}
	if watchInterval > time.Second {
		watchInterval = time.Second
	}
	watchDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(watchInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-watchDone:
				return
			case <-ticker.C:
				if time.Since(time.Unix(0, lastData.Load())) >= idleTimeout {
					idleKilled.Store(true)
					_ = cmd.Process.Kill()
					_ = stdout.Close()
					return
				}
			}
		}
	}()
	defer close(watchDone)

	tmp := make([]byte, 32*1024)
	var produced int64
	var readErr error
	for {
		n, err := stdout.Read(tmp)
		if n > 0 {
			_, _ = buf.Write(tmp[:n])
			produced += int64(n)
			lastData.Store(time.Now().UnixNano())
			p.stats.dataArrived()
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, os.ErrClosed) {
				readErr = err
			}
			break
		}
	}
	waitErr := cmd.Wait()

	if ctx.Err() != nil {
		return produced, ctx.Err()
	}
	if idleKilled.Load() {
		return produced, fmt.Errorf("ffmpeg pulse capture produced no PCM for %s", idleTimeout)
	}

	stderr := pulseStderr(cmd)
	switch {
	case stderr != "" && waitErr != nil:
		return produced, fmt.Errorf("ffmpeg pulse capture failed (%v): %s", waitErr, stderr)
	case stderr != "":
		return produced, fmt.Errorf("ffmpeg pulse capture failed: %s", stderr)
	case waitErr != nil:
		return produced, fmt.Errorf("ffmpeg pulse capture failed: %w", waitErr)
	case readErr != nil:
		return produced, fmt.Errorf("read pulse capture: %w", readErr)
	default:
		return produced, errors.New("ffmpeg pulse capture ended unexpectedly")
	}
}

// startProcess builds the production FFmpeg invocation. Options for the pulse
// input must precede -i; the output side resamples to the pipeline format.
func (p *Pulse) startProcess(_ context.Context, device string, format Format) (*exec.Cmd, io.ReadCloser, error) {
	ffmpeg := p.FFmpegPath
	if ffmpeg == "" {
		ffmpeg = "ffmpeg"
	}
	args := []string{
		"-hide_banner", "-nostdin", "-loglevel", "warning",
		"-f", "pulse",
		"-sample_rate", strconv.Itoa(format.SampleRate),
		"-channels", strconv.Itoa(format.Channels),
		"-i", device,
		"-f", "s16le",
		"-ar", strconv.Itoa(format.SampleRate),
		"-ac", strconv.Itoa(format.Channels),
		"pipe:1",
	}

	cmd := exec.Command(ffmpeg, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, fmt.Errorf("open ffmpeg stdout: %w", err)
	}
	cmd.Stderr = &procutil.TailBuffer{Limit: 4096}
	return cmd, stdout, nil
}

// pulseStderr returns the retained stderr of a capture child, if it was
// configured with a procutil.TailBuffer.
func pulseStderr(cmd *exec.Cmd) string {
	if tail, ok := cmd.Stderr.(*procutil.TailBuffer); ok {
		return tail.String()
	}
	return ""
}

// maxPulseErrorBytes keeps diagnostics and logs bounded even if FFmpeg emits a
// long refusal; the final line is normally the useful one.
const maxPulseErrorBytes = 500

func boundedPulseError(err error) string {
	if err == nil {
		return ""
	}
	msg := strings.TrimSpace(err.Error())
	if i := strings.LastIndexByte(msg, '\n'); i >= 0 {
		msg = strings.TrimSpace(msg[i+1:])
	}
	if len(msg) > maxPulseErrorBytes {
		msg = msg[len(msg)-maxPulseErrorBytes:]
	}
	return msg
}

// PreflightPulse checks that the configured FFmpeg was built with the pulse
// input. It deliberately does not connect to an audio server: the service must
// start before PipeWire, and a missing server is a retryable stream condition,
// not a configuration error.
func PreflightPulse(ctx context.Context, ffmpegPath string) error {
	if ffmpegPath == "" {
		ffmpegPath = "ffmpeg"
	}

	cmd := exec.CommandContext(ctx, ffmpegPath, "-hide_banner", "-h", "demuxer=pulse")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("FFmpeg at %q cannot report the pulse input (is it built with libpulse?): %v: %s",
			ffmpegPath, err, conciseOutput(out.String()))
	}
	// ffmpeg exits 0 for an unknown demuxer and prints "Unknown format 'pulse'."
	// so the output, not just the exit code, must prove the demuxer exists.
	if !strings.Contains(strings.ToLower(out.String()), "demuxer pulse") {
		return fmt.Errorf("FFmpeg at %q does not provide the pulse input demuxer: %s",
			ffmpegPath, conciseOutput(out.String()))
	}
	return nil
}

func conciseOutput(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > maxPulseErrorBytes {
		s = strings.TrimSpace(s[:maxPulseErrorBytes]) + "..."
	}
	return s
}

// pcmBuffer is a bounded, thread-safe PCM jitter buffer. Data is only ever
// added or removed in whole sample frames so the interleaved channels stay
// aligned. On overflow the oldest frames are discarded, which keeps latency
// bounded and preserves the newest audio after a stall.
type pcmBuffer struct {
	mu             sync.Mutex
	data           []byte
	partial        []byte // trailing bytes of an incomplete sample frame
	frameSize      int
	maxBytes       int
	bytesPerSecond int
	dropped        *atomic.Uint64
}

func newPCMBuffer(format Format, bufferMS int, dropped *atomic.Uint64) *pcmBuffer {
	frameSize := format.BytesPerFrame()
	return &pcmBuffer{
		frameSize:      frameSize,
		maxBytes:       format.FrameSize(bufferMS) * frameSize,
		bytesPerSecond: format.SampleRate * frameSize,
		dropped:        dropped,
	}
}

// Write implements io.Writer and never blocks the capture child on a full
// buffer: it discards the oldest complete frames instead.
func (b *pcmBuffer) Write(p []byte) (int, error) {
	written := len(p)
	if written == 0 {
		return 0, nil
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	if len(b.partial) > 0 {
		need := b.frameSize - len(b.partial)
		if need > len(p) {
			need = len(p)
		}
		b.partial = append(b.partial, p[:need]...)
		p = p[need:]
		if len(b.partial) == b.frameSize {
			b.data = append(b.data, b.partial...)
			b.partial = b.partial[:0]
		}
	}

	frames := len(p) - len(p)%b.frameSize
	if frames > 0 {
		b.data = append(b.data, p[:frames]...)
		p = p[frames:]
	}
	if len(p) > 0 {
		b.partial = append(b.partial, p...)
	}

	if len(b.data) > b.maxBytes {
		drop := len(b.data) - b.maxBytes
		drop -= drop % b.frameSize
		b.data = b.data[drop:]
		if b.dropped != nil {
			b.dropped.Add(uint64(drop))
		}
	}
	return written, nil
}

// ReadChunk fills dst with one complete chunk and removes it from the buffer.
// It reports false, without consuming a partial chunk, when less than a full
// chunk is available so the pacer can emit silence instead.
func (b *pcmBuffer) ReadChunk(dst []byte) bool {
	if len(dst) == 0 {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.data) < len(dst) {
		return false
	}
	copy(dst, b.data[:len(dst)])
	b.data = b.data[len(dst):]
	return true
}

func (b *pcmBuffer) DepthMS() int {
	if b.bytesPerSecond <= 0 {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.data) * 1000 / b.bytesPerSecond
}

// Diagnostics implements Diagnoser. Values are aggregated across every active
// Stream; BufferedMS is the last depth sampled by whichever pacer ran most
// recently.
func (p *Pulse) Diagnostics() Diagnostics {
	stats := &p.stats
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

type pulseStats struct {
	active     atomic.Int64
	restarts   atomic.Uint64
	failures   atomic.Uint64
	silence    atomic.Uint64
	dropped    atomic.Uint64
	bufferedMS atomic.Int64
	lastDataNS atomic.Int64

	mu          sync.Mutex
	lastError   string
	lastErrorAt time.Time
	lastErrorNS atomic.Int64
}

func (s *pulseStats) dataArrived() {
	s.lastDataNS.Store(time.Now().UnixNano())
}

func (s *pulseStats) recordFailure(msg string) {
	now := time.Now()
	s.failures.Add(1)
	s.lastErrorNS.Store(now.UnixNano())
	s.mu.Lock()
	s.lastError = msg
	s.lastErrorAt = now
	s.mu.Unlock()
}

func (s *pulseStats) endStream() {
	if s.active.Add(-1) == 0 {
		s.bufferedMS.Store(0)
		// Reset the attempt timestamps so a later listener starts in the
		// "starting" state instead of inheriting the previous stream's health.
		// The last error text is kept for diagnostics.
		s.lastDataNS.Store(0)
		s.lastErrorNS.Store(0)
	}
}
