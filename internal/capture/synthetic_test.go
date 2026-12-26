package capture

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"math"
	"sync/atomic"
	"testing"
	"time"
)

func TestFormatValidate(t *testing.T) {
	t.Parallel()

	valid := []Format{
		{SampleRate: 48000, Channels: 2},
		{SampleRate: 44100, Channels: 1},
		{SampleRate: 8000, Channels: 1},
		{SampleRate: 192000, Channels: 8},
	}
	for _, f := range valid {
		if err := f.Validate(); err != nil {
			t.Errorf("Validate(%+v) = %v, want nil", f, err)
		}
	}

	invalid := []Format{
		{SampleRate: 0, Channels: 2},
		{SampleRate: 7999, Channels: 2},
		{SampleRate: 192001, Channels: 2},
		{SampleRate: 48000, Channels: 0},
		{SampleRate: 48000, Channels: 9},
	}
	for _, f := range invalid {
		if err := f.Validate(); err == nil {
			t.Errorf("Validate(%+v) = nil, want error", f)
		}
	}
}

func TestFormatSizes(t *testing.T) {
	t.Parallel()

	cases := []struct {
		format     Format
		chunkMS    int
		wantFrames int
		wantBytes  int
	}{
		{format: Format{SampleRate: 48000, Channels: 2}, chunkMS: 20, wantFrames: 960, wantBytes: 4},
		{format: Format{SampleRate: 48000, Channels: 1}, chunkMS: 20, wantFrames: 960, wantBytes: 2},
		{format: Format{SampleRate: 44100, Channels: 2}, chunkMS: 10, wantFrames: 441, wantBytes: 4},
		{format: Format{SampleRate: 8000, Channels: 1}, chunkMS: 1000, wantFrames: 8000, wantBytes: 2},
	}

	for _, tc := range cases {
		if got := tc.format.FrameSize(tc.chunkMS); got != tc.wantFrames {
			t.Errorf("FrameSize(%d, %d) = %d, want %d", tc.format.SampleRate, tc.chunkMS, got, tc.wantFrames)
		}
		if got := tc.format.BytesPerFrame(); got != tc.wantBytes {
			t.Errorf("BytesPerFrame(%+v) = %d, want %d", tc.format, got, tc.wantBytes)
		}
	}
}

func TestRenderSyntheticDeterministic(t *testing.T) {
	t.Parallel()

	format := Format{SampleRate: 48000, Channels: 2}
	frames := format.FrameSize(20)
	first := make([]byte, frames*format.BytesPerFrame())
	second := make([]byte, frames*format.BytesPerFrame())

	renderSynthetic(first, format, 1.2)
	renderSynthetic(second, format, 1.2)
	if !bytes.Equal(first, second) {
		t.Error("renderSynthetic() is not deterministic for the same start time")
	}

	other := make([]byte, frames*format.BytesPerFrame())
	renderSynthetic(other, format, 1.3)
	if bytes.Equal(first, other) {
		t.Error("renderSynthetic() produced identical audio for different start times")
	}
}

func TestRenderSyntheticProperties(t *testing.T) {
	t.Parallel()

	format := Format{SampleRate: 48000, Channels: 2}
	frames := format.SampleRate // one second
	buf := make([]byte, frames*format.BytesPerFrame())
	renderSynthetic(buf, format, 0.6)

	if !allSamplesWithinRange(buf) {
		t.Error("renderSynthetic() produced samples outside the int16 safe range")
	}
	if rms := rmsOfS16(buf); rms <= 1000 {
		t.Errorf("stereo RMS = %.0f, want > 1000 (non-silent)", rms)
	}

	// Left and right must not be identical copies: the source pans notes and
	// detunes one channel.
	different := 0
	for i := 0; i < frames; i++ {
		left := int16(binary.LittleEndian.Uint16(buf[i*4:]))
		right := int16(binary.LittleEndian.Uint16(buf[i*4+2:]))
		if left != right {
			different++
		}
	}
	if different < frames/2 {
		t.Errorf("only %d of %d frames differ between channels, want most of them", different, frames)
	}
}

func TestRenderSyntheticMono(t *testing.T) {
	t.Parallel()

	format := Format{SampleRate: 48000, Channels: 1}
	frames := 960
	buf := make([]byte, frames*format.BytesPerFrame())
	if len(buf) != frames*2 {
		t.Fatalf("mono buffer length = %d, want %d", len(buf), frames*2)
	}

	renderSynthetic(buf, format, 0.6) // must not panic or overrun

	if rms := rmsOfS16(buf); rms <= 100 {
		t.Errorf("mono RMS = %.0f, want > 100", rms)
	}
	if !allSamplesWithinRange(buf) {
		t.Error("mono render produced samples outside the int16 safe range")
	}
}

func TestRunPacedRejectsBadArguments(t *testing.T) {
	t.Parallel()

	counter := &atomic.Int64{}
	writer := writerFunc(func(p []byte) (int, error) {
		counter.Add(int64(len(p)))
		return len(p), nil
	})
	ctx := context.Background()

	if err := RunPaced(ctx, writer, Format{SampleRate: 0, Channels: 2}, 20, func([]byte) error { return nil }); err == nil {
		t.Error("RunPaced(invalid format) = nil, want error")
	}
	if err := RunPaced(ctx, writer, Format{SampleRate: 48000, Channels: 2}, 0, func([]byte) error { return nil }); err == nil {
		t.Error("RunPaced(chunk 0) = nil, want error")
	}
	if err := RunPaced(ctx, writer, Format{SampleRate: 48000, Channels: 2}, 1001, func([]byte) error { return nil }); err == nil {
		t.Error("RunPaced(chunk > 1s) = nil, want error")
	}
	if counter.Load() != 0 {
		t.Errorf("RunPaced wrote %d bytes for invalid arguments, want 0", counter.Load())
	}

	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if err := RunPaced(cancelled, writer, Format{SampleRate: 48000, Channels: 2}, 20, func([]byte) error { return nil }); !errors.Is(err, context.Canceled) {
		t.Errorf("RunPaced(cancelled ctx) = %v, want context.Canceled", err)
	}
	if counter.Load() != 0 {
		t.Errorf("RunPaced wrote %d bytes with a cancelled context, want 0", counter.Load())
	}
}

func TestSyntheticRealTimePacing(t *testing.T) {
	if testing.Short() {
		t.Skip("timing-sensitive pacing test skipped in -short mode")
	}
	t.Parallel()

	const (
		sampleRate = 48000
		channels   = 2
		duration   = 250 * time.Millisecond
	)
	format := Format{SampleRate: sampleRate, Channels: channels}
	counter := &counterWriter{}
	ctx, cancel := context.WithTimeout(context.Background(), duration)
	defer cancel()

	start := time.Now()
	err := NewSynthetic().Stream(ctx, counter, format)
	elapsed := time.Since(start)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Stream() error = %v, want context.DeadlineExceeded", err)
	}

	expected := float64(sampleRate*channels*2) * duration.Seconds() // ~48000 bytes
	low := int64(expected * 0.5)
	high := int64(expected * 1.4)
	got := counter.Load()
	if got < low || got > high {
		t.Errorf("Stream() wrote %d bytes in %s, want between %d and %d (real-time pacing)", got, elapsed, low, high)
	}
	if got > int64(sampleRate*channels*2) {
		t.Errorf("Stream() wrote %d bytes in %s, more than one second of audio", got, elapsed)
	}
	if elapsed < duration/2 || elapsed > 2*time.Second {
		t.Errorf("Stream() returned after %s, want roughly %s", elapsed, duration)
	}
}

func TestBlockedWriterDoesNotBurst(t *testing.T) {
	if testing.Short() {
		t.Skip("timing-sensitive pacing test skipped in -short mode")
	}
	t.Parallel()

	const (
		sampleRate = 48000
		channels   = 2
		chunkMS    = DefaultChunkMS
	)
	format := Format{SampleRate: sampleRate, Channels: channels}
	writer := &slowWriter{delay: 100 * time.Millisecond}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()

	start := time.Now()
	err := NewSynthetic().Stream(ctx, writer, format)
	elapsed := time.Since(start)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Stream() error = %v, want context.DeadlineExceeded", err)
	}

	chunkBytes := int64(format.FrameSize(chunkMS) * format.BytesPerFrame())
	// The writer sleeps 100ms per 20ms chunk, so at most a handful of chunks
	// can have been written in ~300ms. Anything near a full stream (1s of
	// audio is 192000 bytes) would mean the pacer is bursting.
	maxChunks := int64(20)
	if got := writer.Load(); got > maxChunks*chunkBytes {
		t.Errorf("slow writer received %d bytes in %s, want at most %d (no burst)", got, elapsed, maxChunks*chunkBytes)
	}
	if writer.Load() == 0 {
		t.Error("slow writer received no bytes, want at least one chunk")
	}
	if elapsed > 2*time.Second {
		t.Errorf("Stream() blocked for %s with a 300ms deadline", elapsed)
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

type counterWriter struct {
	n atomic.Int64
}

func (c *counterWriter) Write(p []byte) (int, error) {
	c.n.Add(int64(len(p)))
	return len(p), nil
}

func (c *counterWriter) Load() int64 { return c.n.Load() }

type slowWriter struct {
	n     atomic.Int64
	delay time.Duration
}

func (w *slowWriter) Write(p []byte) (int, error) {
	time.Sleep(w.delay)
	w.n.Add(int64(len(p)))
	return len(p), nil
}

func (w *slowWriter) Load() int64 { return w.n.Load() }

func rmsOfS16(buf []byte) float64 {
	samples := len(buf) / 2
	if samples == 0 {
		return 0
	}
	var sum float64
	for i := 0; i < samples; i++ {
		v := float64(int16(binary.LittleEndian.Uint16(buf[i*2:])))
		sum += v * v
	}
	return math.Sqrt(sum / float64(samples))
}

func allSamplesWithinRange(buf []byte) bool {
	for i := 0; i+1 < len(buf); i += 2 {
		v := int(int16(binary.LittleEndian.Uint16(buf[i:])))
		if v < -32767 || v > 32767 {
			return false
		}
	}
	return true
}
