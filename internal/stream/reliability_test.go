package stream

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"audiostream/internal/capture"
	"audiostream/internal/encode"
)

// generateStreamTestWAV writes a real 48 kHz stereo PCM WAV with FFmpeg's lavfi
// sine generator. requireStreamFFmpeg must have confirmed FFmpeg is available.
func generateStreamTestWAV(t *testing.T, ffmpeg string, seconds int) string {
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

// newFileTestService builds the same pipeline used in production with a
// real-time file source instead of the synthetic one.
func newFileTestService(t *testing.T, wav, ffmpeg string) *Service {
	t.Helper()

	svc, err := New(Config{
		Source: &capture.File{Path: wav, FFmpegPath: ffmpeg},
		Format: capture.Format{SampleRate: 48000, Channels: 2},
		Encoder: encode.Options{
			FFmpegPath:  ffmpeg,
			BitrateKbps: 128,
			SampleRate:  48000,
			Channels:    2,
			FrameMS:     20,
			PageMS:      100,
		},
		WriteTimeout: 5 * time.Second,
		MaxClients:   2,
		Logger:       testLogger(),
	})
	if err != nil {
		t.Fatalf("stream.New() error = %v, want nil", err)
	}
	return svc
}

// TestFileSourceToHTTP drives the full file -> decoder -> encoder -> HTTP path
// and checks that the short source file loops while the output stays paced at
// real time.
func TestFileSourceToHTTP(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	wav := generateStreamTestWAV(t, ffmpeg, 2)
	svc := newFileTestService(t, wav, ffmpeg)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()
	resp := getStreamResponse(t, client, server.URL+"/stream")
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "audio/ogg") {
		t.Errorf("Content-Type = %q, want audio/ogg", ct)
	}

	// The file is only 2 seconds long, so reading for longer proves both
	// looping and real-time pacing.
	data, elapsed := readForDuration(t, resp.Body, 3500*time.Millisecond)
	if len(data) < 16*1024 {
		t.Fatalf("received %d bytes in %s, want at least 16 KB", len(data), elapsed)
	}

	if err := resp.Body.Close(); err != nil {
		t.Fatalf("close stream: %v", err)
	}
	waitFor(t, 10*time.Second, "active clients to return to zero", func() bool {
		return svc.Stats().ActiveClients == 0
	})

	// A client disconnect can cut the final page in half; all preceding pages
	// must still be structurally valid, starting with OpusHead/OpusTags and
	// contiguous sequence numbers.
	trimmed := trimIncompleteTail(data)
	pages := validateOggStream(t, trimmed)
	if len(pages) < 3 {
		t.Errorf("captured %d complete pages, want at least 3", len(pages))
	}

	path := filepath.Join(t.TempDir(), "file-capture.ogg")
	if err := os.WriteFile(path, trimmed, 0o644); err != nil {
		t.Fatalf("write capture: %v", err)
	}
	codec, sampleRate, channels, duration := probeOggFile(t, path)
	if codec != "opus" {
		t.Errorf("ffprobe codec_name = %q, want opus", codec)
	}
	if sampleRate != 48000 {
		t.Errorf("ffprobe sample_rate = %d, want 48000", sampleRate)
	}
	if channels != 2 {
		t.Errorf("ffprobe channels = %d, want 2", channels)
	}
	// ~3.5s were streamed from a 2s file. Anything at or below 2s means the
	// file did not loop; much more means the decoder burst instead of pacing.
	if duration < 2.5 || duration > 4.5 {
		t.Errorf("ffprobe duration = %.3fs, want between 2.5s and 4.5s", duration)
	}
	t.Logf("file stream: %d bytes in %s, ffprobe duration %.3fs", len(data), elapsed.Round(time.Millisecond), duration)
}

// shellQuote quotes s for a POSIX shell.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// writeKillingEncoderWrapper writes an executable that starts the real FFmpeg
// with the arguments the encoder passes, kills it after killAfter, and exits.
func writeKillingEncoderWrapper(t *testing.T, ffmpeg string, killAfter time.Duration) string {
	t.Helper()

	path := filepath.Join(t.TempDir(), "ffmpeg-dies.sh")
	// POSIX shells point an asynchronous command's stdin at /dev/null unless a
	// redirection says otherwise. Duplicate the real stdin first so FFmpeg
	// still receives the PCM pipe instead of silently encoding an empty input.
	script := "#!/bin/sh\n" +
		"exec 3<&0\n" +
		shellQuote(ffmpeg) + ` "$@" <&3 &` + "\n" +
		"pid=$!\n" +
		"exec 3<&-\n" +
		fmt.Sprintf("sleep %.1f\n", killAfter.Seconds()) +
		"kill -KILL \"$pid\" 2>/dev/null\n" +
		"wait \"$pid\" 2>/dev/null\n" +
		"exit 1\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatalf("write encoder wrapper: %v", err)
	}
	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatalf("chmod encoder wrapper: %v", err)
	}
	return path
}

// TestEncoderTerminationEndsStreamAndRecovers kills the encoder mid-stream and
// verifies the HTTP handler notices, returns, and releases its client slot. A
// new connection to a healthy service must then work.
func TestEncoderTerminationEndsStreamAndRecovers(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)
	if runtime.GOOS == "windows" {
		t.Skip("encoder-kill wrapper requires POSIX shell semantics")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skipf("sh not available: %v", err)
	}

	wrapper := writeKillingEncoderWrapper(t, ffmpeg, 1200*time.Millisecond)

	svc := newTestService(t, wrapper, 2, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()
	resp := getStreamResponse(t, client, server.URL+"/stream")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream status = %d, want 200", resp.StatusCode)
	}

	// The encoder dies ~1.2s in. Read until EOF, but bound the wait: a handler
	// that never notices the dead encoder would otherwise hang this test.
	const streamDeadline = 10 * time.Second
	type readResult struct {
		data []byte
		err  error
	}
	readDone := make(chan readResult, 1)
	start := time.Now()
	go func() {
		data, err := io.ReadAll(resp.Body)
		readDone <- readResult{data: data, err: err}
	}()

	var data []byte
	select {
	case res := <-readDone:
		if res.err != nil {
			t.Fatalf("reading terminated stream after %s: %v", time.Since(start), res.err)
		}
		data = res.data
	case <-time.After(streamDeadline):
		_ = resp.Body.Close()
		t.Fatalf("stream did not end within %s after encoder death (handler hung)", streamDeadline)
	}
	elapsed := time.Since(start)

	if len(data) < 4*1024 {
		t.Errorf("received %d bytes before encoder death, want at least 4 KB", len(data))
	}
	if elapsed >= streamDeadline {
		t.Errorf("stream took %s to end, want less than %s", elapsed, streamDeadline)
	}
	_ = resp.Body.Close()

	waitFor(t, 10*time.Second, "service A active clients to return to zero", func() bool {
		return svc.Stats().ActiveClients == 0
	})
	t.Logf("terminated stream: %d bytes ended after %s", len(data), elapsed.Round(time.Millisecond))

	// Recovery is a fresh client connection to a working service; the broken
	// response is deliberately not spliced back to life.
	healthy := newTestService(t, ffmpeg, 2, 5*time.Second)
	recoveredServer := httptest.NewServer(healthy)
	t.Cleanup(recoveredServer.Close)

	recovered := getStreamResponse(t, client, recoveredServer.URL+"/stream")
	defer recovered.Body.Close()
	if recovered.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream after recovery status = %d, want 200", recovered.StatusCode)
	}
	recoveredData, err := readAtLeast(recovered.Body, 4096, 15*time.Second)
	if err != nil {
		t.Fatalf("reading recovered stream: %v", err)
	}
	if len(recoveredData) < 4096 {
		t.Fatalf("recovered stream received %d bytes, want at least 4096", len(recoveredData))
	}
	if err := recovered.Body.Close(); err != nil {
		t.Fatalf("close recovered stream: %v", err)
	}
	waitFor(t, 10*time.Second, "recovered service active clients to return to zero", func() bool {
		return healthy.Stats().ActiveClients == 0
	})
}

// TestSequentialClientsDoNotLeakGoroutines checks that the per-listener
// source, encoder and handler goroutines all exit after each client leaves.
func TestSequentialClientsDoNotLeakGoroutines(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 2, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()
	t.Cleanup(client.CloseIdleConnections)

	runtime.GC()
	baseline := runtime.NumGoroutine()

	for i := 0; i < 3; i++ {
		resp := getStreamResponse(t, client, server.URL+"/stream")
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			t.Fatalf("client %d: GET /stream status = %d, want 200", i+1, resp.StatusCode)
		}
		if _, elapsed := readForDuration(t, resp.Body, 300*time.Millisecond); elapsed < 200*time.Millisecond {
			t.Errorf("client %d: read for only %s, want about 300ms", i+1, elapsed)
		}
		if err := resp.Body.Close(); err != nil {
			t.Fatalf("client %d: close stream: %v", i+1, err)
		}
		waitFor(t, 5*time.Second, fmt.Sprintf("client %d to disconnect", i+1), func() bool {
			return svc.Stats().ActiveClients == 0
		})
	}

	// Keep-alive connections and test-runtime bookkeeping add a few
	// goroutines; the leak we care about is one pipeline per client.
	const slack = 10
	deadline := time.Now().Add(5 * time.Second)
	var current int
	for {
		current = runtime.NumGoroutine()
		if current <= baseline+slack {
			t.Logf("goroutines: baseline %d, after 3 clients %d", baseline, current)
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("goroutines after 3 sequential clients = %d, want <= baseline+%d (%d); baseline was %d",
				current, slack, baseline+slack, baseline)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestExtendedStreamingMemoryBounded is a coarse leak detector: six seconds of
// streaming must not grow the Go heap significantly, and the received byte
// count must track real-time pacing rather than a burst.
func TestExtendedStreamingMemoryBounded(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 2, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)

	client := newStreamClient()
	resp := getStreamResponse(t, client, server.URL+"/stream")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream status = %d, want 200", resp.StatusCode)
	}

	data, elapsed := readForDuration(t, resp.Body, 6*time.Second)
	if err := resp.Body.Close(); err != nil {
		t.Fatalf("close stream: %v", err)
	}
	waitFor(t, 10*time.Second, "active clients to return to zero", func() bool {
		return svc.Stats().ActiveClients == 0
	})

	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)

	growth := int64(after.HeapInuse) - int64(before.HeapInuse)
	const maxGrowth = 64 << 20 // 64 MiB, deliberately generous
	if growth > maxGrowth {
		t.Errorf("heap in use grew by %d bytes over %s of streaming, want less than %d", growth, elapsed, maxGrowth)
	}

	const bytesPerSecond = 128000 / 8 // 128 kbit/s -> 16000 B/s
	low := int(float64(bytesPerSecond) * elapsed.Seconds() * 0.5)
	high := int(float64(bytesPerSecond) * elapsed.Seconds() * 2.0)
	if len(data) < low || len(data) > high {
		t.Errorf("received %d bytes in %s, want between %d and %d (real-time 128kbps, not a burst)",
			len(data), elapsed, low, high)
	}
	t.Logf("extended stream: %d bytes in %s, heap growth %d bytes", len(data), elapsed.Round(time.Millisecond), growth)
}
