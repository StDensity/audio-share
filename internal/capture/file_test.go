package capture

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// requireCaptureFFmpeg skips integration tests unless ffmpeg is installed and
// the test is not running in -short mode.
func requireCaptureFFmpeg(t *testing.T) string {
	t.Helper()
	if testing.Short() {
		t.Skip("capture integration test skipped in -short mode")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not installed: %v", err)
	}
	return ffmpeg
}

// generateSineWAV writes a real 48 kHz stereo PCM WAV using FFmpeg's lavfi
// sine generator. The file lives in t.TempDir(), which the test framework
// removes automatically.
func generateSineWAV(t *testing.T, ffmpeg string, seconds int) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sine.wav")
	cmd := exec.Command(ffmpeg,
		"-hide_banner", "-nostdin", "-loglevel", "error", "-y",
		"-f", "lavfi",
		"-i", fmt.Sprintf("sine=frequency=440:duration=%d", seconds),
		"-ar", "48000",
		"-ac", "2",
		"-c:a", "pcm_s16le",
		path,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generate test WAV: %v (ffmpeg output: %s)", err, strings.TrimSpace(string(out)))
	}
	return path
}

func TestFileStreamPacesRealTimeAndLoops(t *testing.T) {
	ffmpeg := requireCaptureFFmpeg(t)

	// A 2-second file looped indefinitely must still be paced in real time by
	// FFmpeg's -re input flag. 48 kHz stereo s16le is 48000*2*2 = 192000 B/s.
	const (
		fileSeconds      = 2
		sampleRate       = 48000
		channels         = 2
		bytesPerSecond   = sampleRate * channels * 2
		streamFor        = 2500 * time.Millisecond
		cancelReturnWait = 5 * time.Second
	)
	path := generateSineWAV(t, ffmpeg, fileSeconds)

	file := &File{Path: path, FFmpegPath: ffmpeg}
	counter := &counterWriter{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	start := time.Now()
	errCh := make(chan error, 1)
	go func() {
		errCh <- file.Stream(ctx, counter, Format{SampleRate: sampleRate, Channels: channels})
	}()

	time.Sleep(streamFor)
	cancel()

	var err error
	select {
	case err = <-errCh:
	case <-time.After(cancelReturnWait):
		t.Fatalf("Stream() did not return within %s of context cancellation", cancelReturnWait)
	}
	elapsed := time.Since(start)

	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Stream() error = %v, want context.Canceled", err)
	}

	// The byte count is a proxy for decoded audio duration. Allow a generous
	// window: process start-up and pipe buffering perturb exact pacing, but a
	// burst (much more than real time) or a stall (much less) must fail.
	written := counter.Load()
	low := int64(float64(bytesPerSecond) * 1.5)
	high := int64(float64(bytesPerSecond) * 3.5)
	if written < low || written > high {
		t.Errorf("Stream() wrote %d bytes in %s, want between %d and %d (~1.5-3.5s of real-time PCM at %d B/s)",
			written, elapsed, low, high, bytesPerSecond)
	}

	// The input file is only 2 seconds long; decoding more than that proves
	// -stream_loop -1 is looping the file rather than ending after one pass.
	fileBytes := int64(fileSeconds * bytesPerSecond)
	if written <= fileBytes {
		t.Errorf("Stream() wrote %d bytes, want more than one %d-byte pass over the %ds file (looping)",
			written, fileBytes, fileSeconds)
	}
}

func TestFileStreamInvalidMedia(t *testing.T) {
	ffmpeg := requireCaptureFFmpeg(t)

	path := filepath.Join(t.TempDir(), "garbage.bin")
	if err := os.WriteFile(path, []byte("this is definitely not an audio or video file\n"), 0o644); err != nil {
		t.Fatalf("write garbage file: %v", err)
	}

	file := &File{Path: path, FFmpegPath: ffmpeg}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	err := file.Stream(ctx, &counterWriter{}, Format{SampleRate: 48000, Channels: 2})
	if err == nil {
		t.Fatal("Stream() error = nil, want a decoder error for invalid media")
	}
	if errors.Is(err, context.Canceled) {
		t.Fatalf("Stream() error = %v, want a decoder error, not context.Canceled", err)
	}
	// FFmpeg's exact wording is version dependent, so only require that the
	// error is attributed to the FFmpeg decoder.
	if msg := strings.ToLower(err.Error()); !strings.Contains(msg, "ffmpeg") {
		t.Errorf("Stream() error = %q, want it to mention ffmpeg (decoder failure or stderr)", err)
	}
}

func TestFileSourceName(t *testing.T) {
	t.Parallel()

	if got := (&File{Path: "unused"}).Name(); got != "file" {
		t.Errorf("File.Name() = %q, want %q", got, "file")
	}
}
