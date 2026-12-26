package stream

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"audiostream/internal/capture"
	"audiostream/internal/encode"
)

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// requireStreamFFmpeg skips integration tests unless both ffmpeg and ffprobe
// are installed and the test is not running in -short mode.
func requireStreamFFmpeg(t *testing.T) string {
	t.Helper()
	if testing.Short() {
		t.Skip("stream integration test skipped in -short mode")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not installed: %v", err)
	}
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skipf("ffprobe not installed: %v", err)
	}
	return ffmpeg
}

func newTestService(t *testing.T, ffmpegPath string, maxClients int, writeTimeout time.Duration) *Service {
	t.Helper()
	svc, err := New(Config{
		Source: capture.NewSynthetic(),
		Format: capture.Format{SampleRate: 48000, Channels: 2},
		Encoder: encode.Options{
			FFmpegPath:  ffmpegPath,
			BitrateKbps: 128,
			SampleRate:  48000,
			Channels:    2,
			FrameMS:     20,
			PageMS:      100,
		},
		WriteTimeout: writeTimeout,
		MaxClients:   maxClients,
		Logger:       testLogger(),
	})
	if err != nil {
		t.Fatalf("stream.New() error = %v, want nil", err)
	}
	return svc
}

// A HEAD probe must not consume a listener slot or spawn FFmpeg. The invalid
// encoder path proves that no pipeline was started: a real attempt would fail
// with 500 instead of returning headers only.
func TestServiceHeadRequestDoesNotStartPipeline(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "definitely-not-ffmpeg")
	svc := newTestService(t, missing, 2, 5*time.Second)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodHead, "/stream", nil)
	svc.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD /stream status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "audio/ogg") {
		t.Errorf("Content-Type = %q, want audio/ogg", ct)
	}
	if rec.Body.Len() != 0 {
		t.Errorf("HEAD body length = %d, want 0", rec.Body.Len())
	}
	if stats := svc.Stats(); stats.TotalClients != 0 || stats.ActiveClients != 0 {
		t.Errorf("HEAD started a pipeline: %+v", stats)
	}
}

// smallSendBufferListener shrinks the server-side TCP send buffer of accepted
// connections so a client that never reads blocks the handler quickly.
type smallSendBufferListener struct {
	net.Listener
	size int
}

func (l *smallSendBufferListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetWriteBuffer(l.size)
	}
	return conn, nil
}

func newStreamClient() *http.Client {
	return &http.Client{Timeout: 30 * time.Second}
}

func getStreamResponse(t *testing.T, client *http.Client, url string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatalf("NewRequest(%q): %v", url, err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	return resp
}

// readAtLeast reads until at least want bytes have been received or timeout
// elapses. It never calls t.Fatal so it is safe to use from goroutines.
func readAtLeast(body io.Reader, want int, timeout time.Duration) ([]byte, error) {
	var buf bytes.Buffer
	tmp := make([]byte, 16*1024)
	deadline := time.Now().Add(timeout)
	for buf.Len() < want {
		if time.Now().After(deadline) {
			return buf.Bytes(), fmt.Errorf("timed out after %s with %d/%d bytes", timeout, buf.Len(), want)
		}
		n, err := body.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
		}
		if err != nil {
			return buf.Bytes(), fmt.Errorf("read failed after %d bytes: %w", buf.Len(), err)
		}
	}
	return buf.Bytes(), nil
}

// readForDuration reads a live stream for approximately d, returning the bytes
// and the actual elapsed time.
func readForDuration(t *testing.T, body io.Reader, d time.Duration) ([]byte, time.Duration) {
	t.Helper()
	start := time.Now()
	deadline := start.Add(d)
	var buf bytes.Buffer
	tmp := make([]byte, 16*1024)
	for time.Now().Before(deadline) {
		n, err := body.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
		}
		if err != nil {
			t.Fatalf("stream ended after %s with %d bytes: %v", time.Since(start), buf.Len(), err)
		}
	}
	return buf.Bytes(), time.Since(start)
}

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for %s", timeout, what)
}

func TestServiceStreamsOggOpus(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 2, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()
	resp := getStreamResponse(t, client, server.URL+"/stream")
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "audio/ogg; codecs=opus" {
		t.Errorf("Content-Type = %q, want audio/ogg; codecs=opus", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Errorf("Cache-Control = %q, want it to contain no-store", cc)
	}

	data, elapsed := readForDuration(t, resp.Body, 2500*time.Millisecond)
	if len(data) < 8192 {
		t.Fatalf("received %d bytes in %s, want at least 8192", len(data), elapsed)
	}

	if err := resp.Body.Close(); err != nil {
		t.Fatalf("close stream: %v", err)
	}

	waitFor(t, 10*time.Second, "active clients to return to zero", func() bool {
		return svc.Stats().ActiveClients == 0
	})
	if got := svc.Stats().TotalClients; got < 1 {
		t.Errorf("TotalClients = %d, want at least 1", got)
	}

	trimmed := trimIncompleteTail(data)
	pages := validateOggStream(t, trimmed)
	if len(pages) < 3 {
		t.Errorf("captured %d complete pages, want at least 3", len(pages))
	}

	path := filepath.Join(t.TempDir(), "capture.ogg")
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
	if duration <= 0 {
		t.Errorf("ffprobe duration = %v, want > 0", duration)
	}
}

func TestServiceConcurrentClients(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 2, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	type result struct {
		bytes int
		err   error
	}

	results := make(chan result, 2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			client := newStreamClient()
			resp, err := client.Get(server.URL + "/stream")
			if err != nil {
				results <- result{err: err}
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				results <- result{err: fmt.Errorf("status %d", resp.StatusCode)}
				return
			}
			data, err := readAtLeast(resp.Body, 8192, 15*time.Second)
			results <- result{bytes: len(data), err: err}
		}()
	}
	close(start)
	wg.Wait()
	close(results)

	for res := range results {
		if res.err != nil {
			t.Errorf("concurrent client failed: %v", res.err)
		}
		if res.bytes < 8192 {
			t.Errorf("concurrent client received %d bytes, want at least 8192", res.bytes)
		}
	}

	waitFor(t, 10*time.Second, "both clients to disconnect", func() bool {
		return svc.Stats().ActiveClients == 0
	})
	if got := svc.Stats().TotalClients; got != 2 {
		t.Errorf("TotalClients = %d, want 2", got)
	}
}

func TestServiceCapacity(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 1, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()

	first := getStreamResponse(t, client, server.URL+"/stream")
	defer first.Body.Close()
	if first.StatusCode != http.StatusOK {
		t.Fatalf("first stream status = %d, want 200", first.StatusCode)
	}
	if _, err := readAtLeast(first.Body, 4096, 15*time.Second); err != nil {
		t.Fatalf("reading first stream: %v", err)
	}

	second := getStreamResponse(t, client, server.URL+"/stream")
	defer second.Body.Close()
	if second.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("second stream status = %d, want 503", second.StatusCode)
	}
	if retry := second.Header.Get("Retry-After"); retry == "" {
		t.Error("503 response has no Retry-After header")
	}

	if err := second.Body.Close(); err != nil {
		t.Fatalf("close rejected stream: %v", err)
	}
	if err := first.Body.Close(); err != nil {
		t.Fatalf("close first stream: %v", err)
	}

	waitFor(t, 10*time.Second, "capacity slot to be released", func() bool {
		return svc.Stats().ActiveClients == 0
	})

	// A later request must succeed once the slot is free.
	deadline := time.Now().Add(10 * time.Second)
	for {
		resp := getStreamResponse(t, client, server.URL+"/stream")
		if resp.StatusCode == http.StatusOK {
			data, err := readAtLeast(resp.Body, 8192, 15*time.Second)
			_ = resp.Body.Close()
			if err != nil {
				t.Fatalf("reading third stream: %v", err)
			}
			if len(data) < 8192 {
				t.Fatalf("third stream received %d bytes, want at least 8192", len(data))
			}
			break
		}
		status := resp.StatusCode
		_ = resp.Body.Close()
		if time.Now().After(deadline) {
			t.Fatalf("new stream still rejected with status %d after 10s", status)
		}
		time.Sleep(50 * time.Millisecond)
	}

	waitFor(t, 10*time.Second, "third client to disconnect", func() bool {
		return svc.Stats().ActiveClients == 0
	})
}

func TestServiceEncoderFailure(t *testing.T) {
	t.Parallel()

	missing := filepath.Join(t.TempDir(), "definitely-missing-ffmpeg")
	svc := newTestService(t, missing, 2, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()
	resp := getStreamResponse(t, client, server.URL+"/stream")
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("GET /stream status = %d, want 500", resp.StatusCode)
	}
	_, _ = io.Copy(io.Discard, resp.Body)

	waitFor(t, 5*time.Second, "active clients to return to zero", func() bool {
		return svc.Stats().ActiveClients == 0
	})
	if got := svc.Stats().TotalClients; got != 1 {
		t.Errorf("TotalClients = %d, want 1", got)
	}
}

func TestServiceSlowClientIsolation(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 2, 2*time.Second)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen(): %v", err)
	}
	// The kernel's default send buffer is large enough to absorb minutes of a
	// 16 KB/s stream. Shrink it so the stalled client's write deadline fires
	// promptly instead of depending on host buffer sizes.
	server := httptest.NewUnstartedServer(svc)
	server.Listener = &smallSendBufferListener{Listener: ln, size: 2048}
	server.Start()
	t.Cleanup(server.Close)

	addr := server.Listener.Addr().String()
	slow, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		t.Fatalf("dial slow client: %v", err)
	}
	t.Cleanup(func() { _ = slow.Close() })
	if tcp, ok := slow.(*net.TCPConn); ok {
		if err := tcp.SetReadBuffer(1024); err != nil {
			t.Logf("SetReadBuffer: %v", err)
		}
	}
	request := "GET /stream HTTP/1.1\r\nHost: " + addr + "\r\nConnection: keep-alive\r\n\r\n"
	if _, err := slow.Write([]byte(request)); err != nil {
		t.Fatalf("write slow request: %v", err)
	}
	// Deliberately never read from slow: its socket buffer fills and the
	// server's per-write deadline eventually tears the handler down.

	client := newStreamClient()
	fast := getStreamResponse(t, client, server.URL+"/stream")
	defer fast.Body.Close()
	if fast.StatusCode != http.StatusOK {
		t.Fatalf("fast stream status = %d, want 200", fast.StatusCode)
	}
	data, err := readAtLeast(fast.Body, 8192, 6*time.Second)
	if err != nil {
		t.Fatalf("fast client could not read 8KB while slow client was stuck: %v", err)
	}
	if len(data) < 8192 {
		t.Fatalf("fast client received %d bytes, want at least 8192", len(data))
	}

	if err := fast.Body.Close(); err != nil {
		t.Fatalf("close fast stream: %v", err)
	}

	waitFor(t, 20*time.Second, "both active clients to be cleaned up", func() bool {
		return svc.Stats().ActiveClients == 0
	})
}

func TestServiceBoundedPipeline(t *testing.T) {
	ffmpeg := requireStreamFFmpeg(t)

	svc := newTestService(t, ffmpeg, 1, 5*time.Second)
	server := httptest.NewServer(svc)
	t.Cleanup(server.Close)

	client := newStreamClient()
	resp := getStreamResponse(t, client, server.URL+"/stream")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream status = %d, want 200", resp.StatusCode)
	}

	data, elapsed := readForDuration(t, resp.Body, 3*time.Second)

	const bytesPerSecond = 128000 / 8 // 128 kbit/s -> 16000 B/s
	low := int(float64(bytesPerSecond) * elapsed.Seconds() * 0.5)
	high := int(float64(bytesPerSecond) * elapsed.Seconds() * 2.0)
	if len(data) < low || len(data) > high {
		t.Errorf("received %d bytes in %s, want between %d and %d (real-time 128kbps, not a burst)", len(data), elapsed, low, high)
	}
}

type oggProbeResult struct {
	Streams []struct {
		CodecName  string `json:"codec_name"`
		SampleRate string `json:"sample_rate"`
		Channels   int    `json:"channels"`
		Duration   string `json:"duration"`
	} `json:"streams"`
	Format struct {
		Duration string `json:"duration"`
	} `json:"format"`
}

func probeOggFile(t *testing.T, file string) (codec string, sampleRate, channels int, duration float64) {
	t.Helper()

	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skipf("ffprobe not installed: %v", err)
	}
	cmd := exec.Command(ffprobe,
		"-v", "error",
		"-show_entries", "stream=codec_name,sample_rate,channels,duration:format=duration",
		"-of", "json",
		file,
	)
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			t.Fatalf("ffprobe failed: %v: %s", err, strings.TrimSpace(string(ee.Stderr)))
		}
		t.Fatalf("ffprobe failed: %v", err)
	}

	var res oggProbeResult
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("decode ffprobe output: %v (raw: %s)", err, out)
	}
	if len(res.Streams) == 0 {
		t.Fatalf("ffprobe reported no streams (raw: %s)", out)
	}
	stream := res.Streams[0]
	sampleRate, err = strconv.Atoi(stream.SampleRate)
	if err != nil {
		t.Fatalf("parse ffprobe sample_rate %q: %v", stream.SampleRate, err)
	}
	durationText := res.Format.Duration
	if durationText == "" || durationText == "N/A" {
		durationText = stream.Duration
	}
	if durationText != "" && durationText != "N/A" {
		duration, err = strconv.ParseFloat(durationText, 64)
		if err != nil {
			t.Fatalf("parse ffprobe duration %q: %v", durationText, err)
		}
	}
	return stream.CodecName, sampleRate, stream.Channels, duration
}
