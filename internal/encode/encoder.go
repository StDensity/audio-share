// Package encode wraps an FFmpeg child process that turns PCM on stdin into an
// Ogg/Opus stream on stdout. Exactly one encoder runs per connected listener in
// this release; that keeps stream state isolated and makes slow clients
// harmless to other listeners.
package encode

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"audiostream/internal/procutil"
)

// Options configures the FFmpeg encoder invocation.
type Options struct {
	FFmpegPath  string
	BitrateKbps int
	SampleRate  int
	Channels    int
	// FrameMS is the Opus frame duration in milliseconds.
	FrameMS int
	// PageMS is the target Ogg page duration in milliseconds. Smaller pages
	// reach the browser sooner; 100ms is a good live-streaming compromise.
	PageMS int
	// StreamingWAV feeds stdin as a live PCM WAV pipe instead of headerless
	// s16le. The encoder prepends one canonical 44-byte RIFF header and caps
	// FFmpeg's WAV demux packets at one FrameMS of PCM, so a paced source is
	// emitted one Opus packet per frame rather than in multi-frame bursts.
	// HTTP keeps the default raw s16le input.
	StreamingWAV bool
}

// Default encoded frame and Ogg page durations. The frame duration matches the
// PCM chunk size used by the capture sources.
const (
	DefaultFrameMS = 20
	DefaultPageMS  = 100
)

func (o *Options) applyDefaults() error {
	if o.FFmpegPath == "" {
		o.FFmpegPath = "ffmpeg"
	}
	if o.SampleRate == 0 {
		o.SampleRate = 48000
	}
	if o.Channels == 0 {
		o.Channels = 2
	}
	if o.BitrateKbps == 0 {
		o.BitrateKbps = 128
	}
	if o.FrameMS == 0 {
		o.FrameMS = DefaultFrameMS
	}
	if o.PageMS == 0 {
		o.PageMS = DefaultPageMS
	}
	switch o.FrameMS {
	case 5, 10, 20, 40, 60:
	default:
		return fmt.Errorf("unsupported opus frame duration %dms", o.FrameMS)
	}
	if o.PageMS < 20 || o.PageMS > 2000 {
		return fmt.Errorf("unsupported ogg page duration %dms", o.PageMS)
	}
	return nil
}

// Encoder is a running FFmpeg process.
type Encoder struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr *procutil.TailBuffer

	writeMu    sync.Mutex
	header     []byte
	headerSent bool

	done     chan struct{}
	waitErr  error
	closeOne sync.Once
}

func encoderArgs(opts Options) ([]string, []byte, error) {
	args := []string{
		"-hide_banner", "-nostdin", "-loglevel", "warning",
		// Raw PCM needs no probing. Without these, FFmpeg buffers up to the
		// default 5 MB probe window before writing any output, which would add
		// tens of seconds of latency to a live stream.
		"-probesize", "32",
		"-analyzeduration", "0",
	}
	var header []byte
	if opts.StreamingWAV {
		frameBytes := opts.SampleRate * opts.Channels * 2 * opts.FrameMS / 1000
		if frameBytes < opts.Channels*2 || frameBytes > 1<<22 {
			return nil, nil, fmt.Errorf("invalid streaming WAV frame size %d", frameBytes)
		}
		args = append(args,
			"-f", "wav",
			"-ignore_length", "1",
			"-max_size", strconv.Itoa(frameBytes),
			"-i", "pipe:0",
		)
		header = streamingWAVHeader(opts.SampleRate, opts.Channels)
	} else {
		args = append(args,
			"-f", "s16le",
			"-ar", strconv.Itoa(opts.SampleRate),
			"-ac", strconv.Itoa(opts.Channels),
			"-i", "pipe:0",
		)
	}
	args = append(args,
		"-c:a", "libopus",
		"-b:a", strconv.Itoa(opts.BitrateKbps)+"k",
		"-vbr", "off",
		"-application", "audio",
		"-frame_duration", strconv.Itoa(opts.FrameMS),
		"-page_duration", strconv.Itoa(opts.PageMS*1000),
		"-map_metadata", "-1",
		"-f", "ogg",
		"pipe:1",
	)
	return args, header, nil
}

// Start launches FFmpeg. The process is not tied to a context: callers close
// the input to let FFmpeg flush an end-of-stream page, and use
// CloseInputAndWait or Close to guarantee reaping.
func Start(opts Options) (*Encoder, error) {
	if err := opts.applyDefaults(); err != nil {
		return nil, err
	}
	args, header, err := encoderArgs(opts)
	if err != nil {
		return nil, err
	}

	cmd := exec.Command(opts.FFmpegPath, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("open ffmpeg stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("open ffmpeg stdout: %w", err)
	}
	stderr := &procutil.TailBuffer{Limit: 8192}
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start ffmpeg encoder: %w", err)
	}

	e := &Encoder{cmd: cmd, stdin: stdin, stdout: stdout, stderr: stderr, header: header, done: make(chan struct{})}
	go func() {
		e.waitErr = cmd.Wait()
		close(e.done)
	}()
	return e, nil
}

// streamingWAVHeader returns a canonical 44-byte PCM WAV header with unknown
// streaming sizes. FFmpeg's WAV demuxer reads until EOF when ignore_length=1
// and max_size caps each demux packet at one encoded frame.
func streamingWAVHeader(sampleRate, channels int) []byte {
	const bitsPerSample = 16
	blockAlign := channels * bitsPerSample / 8
	byteRate := sampleRate * blockAlign
	h := make([]byte, 44)
	copy(h[0:4], "RIFF")
	binary.LittleEndian.PutUint32(h[4:8], 0xffffffff)
	copy(h[8:12], "WAVE")
	copy(h[12:16], "fmt ")
	binary.LittleEndian.PutUint32(h[16:20], 16)
	binary.LittleEndian.PutUint16(h[20:22], 1) // PCM
	binary.LittleEndian.PutUint16(h[22:24], uint16(channels))
	binary.LittleEndian.PutUint32(h[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(h[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(h[32:34], uint16(blockAlign))
	binary.LittleEndian.PutUint16(h[34:36], bitsPerSample)
	copy(h[36:40], "data")
	binary.LittleEndian.PutUint32(h[40:44], 0xffffffff)
	return h
}

func writeFull(w io.Writer, p []byte) error {
	for len(p) > 0 {
		n, err := w.Write(p)
		if err != nil {
			return err
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		p = p[n:]
	}
	return nil
}

// WritePCM writes interleaved s16le samples to the encoder. It blocks when
// FFmpeg is busy, which is the intended backpressure mechanism. In
// StreamingWAV mode the RIFF header is prepended once before the first PCM
// bytes; the returned count covers only p.
func (e *Encoder) Write(p []byte) (int, error) {
	if len(e.header) == 0 {
		return e.stdin.Write(p)
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	if !e.headerSent {
		if err := writeFull(e.stdin, e.header); err != nil {
			return 0, err
		}
		e.headerSent = true
	}
	return e.stdin.Write(p)
}

// Read returns encoded bytes from FFmpeg.
func (e *Encoder) Read(p []byte) (int, error) { return e.stdout.Read(p) }

// CloseInput signals end of audio. FFmpeg then muxes the final Ogg page and
// exits.
func (e *Encoder) CloseInput() error {
	return e.stdin.Close()
}

// Stderr returns the most recent FFmpeg diagnostics.
func (e *Encoder) Stderr() string { return e.stderr.String() }

// Exited reports whether the process has already exited.
func (e *Encoder) Exited() bool {
	select {
	case <-e.done:
		return true
	default:
		return false
	}
}

// CloseInputAndWait closes stdin and waits up to timeout for a clean exit
// before killing the process. It leaves stdout open so the remaining encoded
// output can still be drained. It is safe to call multiple times.
func (e *Encoder) CloseInputAndWait(timeout time.Duration) error {
	e.closeOne.Do(func() {
		_ = e.stdin.Close()
		select {
		case <-e.done:
		case <-time.After(timeout):
			_ = e.cmd.Process.Kill()
			<-e.done
		}
	})
	return e.waitErr
}

// Close waits for the encoder to exit and then releases its output pipe. Use
// this after the response is finished; use CloseInputAndWait alone when the
// remaining stdout bytes still need to be read.
func (e *Encoder) Close(timeout time.Duration) error {
	err := e.CloseInputAndWait(timeout)
	_ = e.stdout.Close()
	return err
}

// Preflight verifies that the configured FFmpeg binary exists and can produce
// Ogg/Opus. It runs a tiny encode so a missing libopus build fails at startup
// instead of in the first listener's request.
func Preflight(ctx context.Context, ffmpegPath string) (string, error) {
	if ffmpegPath == "" {
		ffmpegPath = "ffmpeg"
	}

	versionCmd := exec.CommandContext(ctx, ffmpegPath, "-hide_banner", "-version")
	versionOut, err := versionCmd.Output()
	if err != nil {
		return "", fmt.Errorf("FFmpeg is not available at %q: %w", ffmpegPath, err)
	}
	version := "unknown"
	if line, _, ok := strings.Cut(string(versionOut), "\n"); ok {
		version = strings.TrimSpace(line)
	} else {
		version = strings.TrimSpace(string(versionOut))
	}

	probe := exec.CommandContext(ctx, ffmpegPath,
		"-hide_banner", "-nostdin", "-loglevel", "error",
		"-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
		"-t", "0.1",
		"-c:a", "libopus", "-b:a", "96k",
		"-f", "ogg", "pipe:1",
	)
	var out bytes.Buffer
	probe.Stdout = &out
	probe.Stderr = &out
	if err := probe.Run(); err != nil {
		return version, fmt.Errorf("FFmpeg cannot encode Ogg/Opus (is libopus enabled?): %v: %s", err, strings.TrimSpace(out.String()))
	}
	if !bytes.HasPrefix(out.Bytes(), []byte("OggS")) {
		return version, fmt.Errorf("FFmpeg produced unexpected output instead of an Ogg stream")
	}
	return version, nil
}
