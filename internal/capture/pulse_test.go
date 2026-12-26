package capture

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// pulseTestStream owns one in-flight Stream call so every test cancels it and
// waits for the capture supervisor to exit, even when a test fails early.
type pulseTestStream struct {
	cancel context.CancelFunc
	errCh  chan error
	out    *counterWriter
	once   sync.Once
	err    error
}

func startPulseTestStream(t *testing.T, p *Pulse, format Format) *pulseTestStream {
	t.Helper()

	ctx, cancel := context.WithCancel(context.Background())
	s := &pulseTestStream{
		cancel: cancel,
		errCh:  make(chan error, 1),
		out:    &counterWriter{},
	}
	go func() {
		s.errCh <- p.Stream(ctx, s.out, format)
	}()
	t.Cleanup(func() {
		if err := s.stop(t); err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("Stream() returned %v after cancellation, want context.Canceled", err)
		}
	})
	return s
}

func (s *pulseTestStream) stop(t *testing.T) error {
	t.Helper()

	s.once.Do(func() {
		s.cancel()
		select {
		case s.err = <-s.errCh:
		case <-time.After(2 * time.Second):
			t.Errorf("Stream() did not return within 2s of context cancellation")
			s.err = errors.New("Stream did not return")
		}
	})
	return s.err
}

// TestPulseStreamFillsSilenceWhileUnavailable simulates a missing PulseAudio
// server. The listener must still receive real-time paced silence rather than
// an empty or failing stream.
func TestPulseStreamFillsSilenceWhileUnavailable(t *testing.T) {
	const bytesPerSecond = 48000 * 2 * 2
	format := Format{SampleRate: 48000, Channels: 2}

	p := NewPulse("remote_audio.monitor", "ffmpeg")
	p.start = func(context.Context, string, Format) (*exec.Cmd, io.ReadCloser, error) {
		return nil, nil, errors.New("pulse: connection refused")
	}

	s := startPulseTestStream(t, p, format)
	time.Sleep(300 * time.Millisecond)

	diag := p.Diagnostics()
	if diag.ActiveStreams != 1 {
		t.Errorf("ActiveStreams = %d, want 1", diag.ActiveStreams)
	}
	if diag.State != "retrying" {
		t.Errorf("State = %q, want %q", diag.State, "retrying")
	}
	if diag.Failures == 0 {
		t.Error("Failures = 0, want at least one failed capture attempt")
	}
	if diag.SilenceChunks < 5 {
		t.Errorf("SilenceChunks = %d, want at least 5", diag.SilenceChunks)
	}

	low := int64(0.2 * bytesPerSecond)
	high := int64(0.7 * bytesPerSecond)
	if got := s.out.Load(); got < low || got > high {
		t.Errorf("wrote %d bytes in 300ms, want between %d and %d (~0.2-0.7s of real-time PCM at %d B/s)",
			got, low, high, bytesPerSecond)
	}

	if err := s.stop(t); !errors.Is(err, context.Canceled) {
		t.Errorf("Stream() error = %v, want context.Canceled", err)
	}

	after := p.Diagnostics()
	if after.ActiveStreams != 0 {
		t.Errorf("ActiveStreams after cancel = %d, want 0", after.ActiveStreams)
	}
	if after.State != "idle" {
		t.Errorf("State after cancel = %q, want %q", after.State, "idle")
	}
}

// TestPulseRestartsAfterHungCapture simulates FFmpeg wedging without exiting
// (for example after the Pulse socket disappears). The idle watchdog must kill
// and retry it while the pacer continues sending real-time silence.
func TestPulseRestartsAfterHungCapture(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skipf("sh not available: %v", err)
	}
	const bytesPerSecond = 48000 * 2 * 2
	format := Format{SampleRate: 48000, Channels: 2}

	var starts atomic.Int64
	p := NewPulse("remote_audio.monitor", "ffmpeg")
	p.idleTimeout = 150 * time.Millisecond
	p.start = func(context.Context, string, Format) (*exec.Cmd, io.ReadCloser, error) {
		starts.Add(1)
		cmd := exec.Command(sh, "-c", "exec sleep 30")
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return nil, nil, err
		}
		return cmd, stdout, nil
	}

	started := time.Now()
	s := startPulseTestStream(t, p, format)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && p.Diagnostics().Failures < 2 {
		time.Sleep(25 * time.Millisecond)
	}

	diag := p.Diagnostics()
	if diag.Failures < 2 {
		t.Errorf("Failures = %d, want at least 2 killed hung captures", diag.Failures)
	}
	if diag.Restarts < 1 {
		t.Errorf("Restarts = %d, want at least 1 retry", diag.Restarts)
	}
	if got := starts.Load(); got < 2 {
		t.Errorf("capture starts = %d, want at least 2", got)
	}

	elapsed := time.Since(started).Seconds()
	low := int64(0.4 * bytesPerSecond)
	high := int64((elapsed + 0.5) * bytesPerSecond)
	if got := s.out.Load(); got < low || got > high {
		t.Errorf("wrote %d bytes in %.2fs, want between %d and %d", got, elapsed, low, high)
	}

	if err := s.stop(t); !errors.Is(err, context.Canceled) {
		t.Errorf("Stream() error = %v, want context.Canceled", err)
	}
}

// pulseScriptStart returns a start hook whose first attempt emits ~40ms of PCM
// and exits non-zero, while later attempts stream zeros continuously. The
// processes are plain sh scripts so no Pulse server or audio hardware is
// needed.
func pulseScriptStart(sh string, attempts *atomic.Int64) func(context.Context, string, Format) (*exec.Cmd, io.ReadCloser, error) {
	return func(context.Context, string, Format) (*exec.Cmd, io.ReadCloser, error) {
		script := `exec cat /dev/zero`
		if attempts.Add(1) == 1 {
			script = `head -c 7680 /dev/zero; exit 1`
		}
		cmd := exec.Command(sh, "-c", script)
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return nil, nil, err
		}
		return cmd, stdout, nil
	}
}

// TestPulseRestartsAfterFailedCapture proves that one failed child does not
// end the listener stream: a new capture starts after the initial backoff and
// output stays paced once data returns.
func TestPulseRestartsAfterFailedCapture(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skipf("sh not available: %v", err)
	}

	const bytesPerSecond = 192000
	format := Format{SampleRate: 48000, Channels: 2}

	var attempts atomic.Int64
	p := NewPulse("remote_audio.monitor", "ffmpeg")
	p.start = pulseScriptStart(sh, &attempts)

	s := startPulseTestStream(t, p, format)
	time.Sleep(800 * time.Millisecond)

	diag := p.Diagnostics()
	if diag.Restarts == 0 {
		t.Error("Restarts = 0, want at least one retry after the failed capture")
	}
	if diag.Failures == 0 {
		t.Error("Failures = 0, want the first capture failure to be counted")
	}
	if got := attempts.Load(); got < 2 {
		t.Errorf("capture attempts = %d, want at least 2", got)
	}

	written := s.out.Load()
	if min := int64(0.4 * bytesPerSecond); written <= min {
		t.Errorf("wrote %d bytes in 800ms, want more than %d (~0.4s of PCM after restart)", written, min)
	}
	if max := int64(1.2 * bytesPerSecond); written > max {
		t.Errorf("wrote %d bytes in 800ms, want at most %d (no burst)", written, max)
	}

	if err := s.stop(t); !errors.Is(err, context.Canceled) {
		t.Errorf("Stream() error = %v, want context.Canceled", err)
	}
}

// TestPulseBufferIsBoundedUnderFlood feeds several seconds of PCM much faster
// than real time. The jitter buffer must drop old frames, stay at or below
// 500ms, and output must still be paced by the ticker instead of bursting.
func TestPulseBufferIsBoundedUnderFlood(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skipf("sh not available: %v", err)
	}

	const bytesPerSecond = 192000
	format := Format{SampleRate: 48000, Channels: 2}

	p := NewPulse("remote_audio.monitor", "ffmpeg")
	p.start = func(context.Context, string, Format) (*exec.Cmd, io.ReadCloser, error) {
		cmd := exec.Command(sh, "-c", `exec cat /dev/zero`)
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return nil, nil, err
		}
		return cmd, stdout, nil
	}

	s := startPulseTestStream(t, p, format)
	time.Sleep(300 * time.Millisecond)

	diag := p.Diagnostics()
	if diag.DroppedBytes == 0 {
		t.Error("DroppedBytes = 0, want the bounded buffer to discard old frames")
	}
	if diag.BufferedMS > 500 {
		t.Errorf("BufferedMS = %d, want at most 500", diag.BufferedMS)
	}
	if got, max := s.out.Load(), int64(0.7*bytesPerSecond); got > max {
		t.Errorf("wrote %d bytes in 300ms, want at most %d (paced, not a burst)", got, max)
	}

	if err := s.stop(t); !errors.Is(err, context.Canceled) {
		t.Errorf("Stream() error = %v, want context.Canceled", err)
	}
}

func TestPulseDiagnosticsIdle(t *testing.T) {
	p := NewPulse("remote_audio.monitor", "")
	if got := p.Name(); got != "pulse" {
		t.Errorf("Name() = %q, want %q", got, "pulse")
	}

	diag := p.Diagnostics()
	if diag.ActiveStreams != 0 {
		t.Errorf("ActiveStreams = %d, want 0", diag.ActiveStreams)
	}
	if diag.State != "idle" {
		t.Errorf("State = %q, want %q", diag.State, "idle")
	}
}

func TestPulseStreamRejectsEmptyDevice(t *testing.T) {
	p := NewPulse("", "")

	err := p.Stream(context.Background(), &counterWriter{}, Format{SampleRate: 48000, Channels: 2})
	if err == nil {
		t.Fatal("Stream() error = nil, want an empty-device error")
	}
	if diag := p.Diagnostics(); diag.ActiveStreams != 0 {
		t.Errorf("ActiveStreams = %d after rejected stream, want 0", diag.ActiveStreams)
	}
}

// TestPreflightPulseRejectsUnknownDemuxer covers FFmpeg's surprising behaviour
// for a missing demuxer: it prints "Unknown format 'pulse'." and exits 0, so
// the exit code alone is not enough to prove pulse capture support.
func TestPreflightPulseRejectsUnknownDemuxer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell-script ffmpeg stub")
	}
	dir := t.TempDir()
	fake := filepath.Join(dir, "ffmpeg")
	script := "#!/bin/sh\nprintf \"Unknown format 'pulse'.\\n\"\nexit 0\n"
	if err := os.WriteFile(fake, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake ffmpeg: %v", err)
	}
	if err := PreflightPulse(context.Background(), fake); err == nil {
		t.Fatal("PreflightPulse() = nil, want an error for an FFmpeg without the pulse demuxer")
	}
}

// TestPCMBufferKeepsFramesAlignedAndNewest verifies the two properties the
// jitter buffer relies on: incomplete sample frames are never emitted into the
// PCM stream, and overflow drops the oldest whole frames rather than corrupting
// interleaving.
func TestPCMBufferKeepsFramesAlignedAndNewest(t *testing.T) {
	format := Format{SampleRate: 48000, Channels: 2}

	t.Run("partial frame is not emitted", func(t *testing.T) {
		var dropped atomic.Uint64
		b := newPCMBuffer(format, 100, &dropped)
		if _, err := b.Write([]byte{0x01, 0x00, 0x02}); err != nil {
			t.Fatalf("Write: %v", err)
		}
		if b.ReadChunk(make([]byte, 4)) {
			t.Fatal("ReadChunk succeeded with only 3 of 4 frame bytes buffered")
		}
		if _, err := b.Write([]byte{0x00}); err != nil {
			t.Fatalf("Write: %v", err)
		}
		dst := make([]byte, 4)
		if !b.ReadChunk(dst) {
			t.Fatal("ReadChunk failed after the frame became complete")
		}
		if left, right := binary.LittleEndian.Uint16(dst[0:2]), binary.LittleEndian.Uint16(dst[2:4]); left != 1 || right != 2 {
			t.Errorf("frame = (%d,%d), want (1,2)", left, right)
		}
	})

	t.Run("overflow drops oldest whole frames", func(t *testing.T) {
		var dropped atomic.Uint64
		b := newPCMBuffer(format, 1, &dropped) // 48 frames
		const frames = 50
		input := make([]byte, frames*4)
		for i := 0; i < frames; i++ {
			binary.LittleEndian.PutUint16(input[i*4:], uint16(i))
			binary.LittleEndian.PutUint16(input[i*4+2:], uint16(i))
		}
		if _, err := b.Write(input); err != nil {
			t.Fatalf("Write: %v", err)
		}
		if got := dropped.Load(); got != 8 {
			t.Errorf("DroppedBytes = %d, want 8 (two 4-byte frames)", got)
		}
		dst := make([]byte, 4)
		if !b.ReadChunk(dst) {
			t.Fatal("ReadChunk failed after overflow")
		}
		if got := binary.LittleEndian.Uint16(dst[0:2]); got != 2 {
			t.Errorf("first surviving sample = %d, want 2 (frames 0-1 dropped)", got)
		}
	})
}

// TestPulseConcurrentStreamsShareDiagnostics exercises two independent capture
// children feeding two listeners, with aggregate counters returning to idle.
func TestPulseConcurrentStreamsShareDiagnostics(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skipf("sh not available: %v", err)
	}
	format := Format{SampleRate: 48000, Channels: 2}
	p := NewPulse("remote_audio.monitor", "ffmpeg")
	p.start = func(context.Context, string, Format) (*exec.Cmd, io.ReadCloser, error) {
		cmd := exec.Command(sh, "-c", "exec cat /dev/zero")
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return nil, nil, err
		}
		return cmd, stdout, nil
	}

	first := startPulseTestStream(t, p, format)
	second := startPulseTestStream(t, p, format)
	time.Sleep(250 * time.Millisecond)

	diag := p.Diagnostics()
	if diag.ActiveStreams != 2 {
		t.Errorf("ActiveStreams = %d, want 2", diag.ActiveStreams)
	}
	if first.out.Load() == 0 || second.out.Load() == 0 {
		t.Errorf("bytes written: first=%d second=%d, want both non-zero", first.out.Load(), second.out.Load())
	}

	if err := first.stop(t); !errors.Is(err, context.Canceled) {
		t.Errorf("first Stream() error = %v, want context.Canceled", err)
	}
	if err := second.stop(t); !errors.Is(err, context.Canceled) {
		t.Errorf("second Stream() error = %v, want context.Canceled", err)
	}
	if after := p.Diagnostics(); after.ActiveStreams != 0 {
		t.Errorf("ActiveStreams after cancel = %d, want 0", after.ActiveStreams)
	}
}

func TestPreflightPulse(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not installed: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Debian's FFmpeg is built with libpulse, so the demuxer capability check
	// must pass without any running audio server.
	if err := PreflightPulse(ctx, ffmpeg); err != nil {
		t.Fatalf("PreflightPulse(%q) = %v, want nil", ffmpeg, err)
	}

	missing := filepath.Join(t.TempDir(), "definitely-not-ffmpeg")
	if err := PreflightPulse(ctx, missing); err == nil {
		t.Errorf("PreflightPulse(%q) = nil, want an error for a missing binary", missing)
	}
}

func TestPulseDiagnosticsStartingAndReset(t *testing.T) {
	p := NewPulse("remote_audio.monitor", "ffmpeg")

	p.stats.active.Store(1)
	if got := p.Diagnostics().State; got != "starting" {
		t.Errorf("state with no data or error = %q, want starting", got)
	}

	p.stats.lastDataNS.Store(1)
	p.stats.lastErrorNS.Store(2)
	if got := p.Diagnostics().State; got != "retrying" {
		t.Errorf("state after error without newer data = %q, want retrying", got)
	}

	p.stats.endStream()
	if got := p.Diagnostics().State; got != "idle" {
		t.Errorf("state with no active streams = %q, want idle", got)
	}
	if p.stats.lastDataNS.Load() != 0 || p.stats.lastErrorNS.Load() != 0 {
		t.Error("attempt timestamps were not reset when the last stream ended")
	}

	p.stats.active.Store(1)
	if got := p.Diagnostics().State; got != "starting" {
		t.Errorf("state of a new stream after a previous one = %q, want starting", got)
	}
	p.stats.endStream()
}
