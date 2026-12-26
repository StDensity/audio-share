package encode

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// requireFFmpeg skips integration tests when the required tools are absent.
// It returns the resolved ffmpeg and ffprobe paths.
func requireFFmpeg(t *testing.T) (ffmpeg, ffprobe string) {
	t.Helper()
	if testing.Short() {
		t.Skip("encoder integration test skipped in -short mode")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not installed: %v", err)
	}
	ffprobe, err = exec.LookPath("ffprobe")
	if err != nil {
		t.Skipf("ffprobe not installed: %v", err)
	}
	return ffmpeg, ffprobe
}

func TestPreflight(t *testing.T) {
	t.Parallel()

	ffmpeg, _ := requireFFmpeg(t)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	version, err := Preflight(ctx, ffmpeg)
	if err != nil {
		t.Fatalf("Preflight(%q) error = %v, want nil", ffmpeg, err)
	}
	if strings.TrimSpace(version) == "" {
		t.Error("Preflight() returned an empty version string")
	}
	if strings.EqualFold(version, "unknown") {
		t.Errorf("Preflight() version = %q, want a real FFmpeg version banner", version)
	}

	missing := filepath.Join(t.TempDir(), "definitely-not-ffmpeg")
	if _, err := Preflight(ctx, missing); err == nil {
		t.Errorf("Preflight(%q) error = nil, want error", missing)
	} else if !strings.Contains(err.Error(), "FFmpeg") {
		t.Errorf("Preflight(%q) error = %q, want it to mention FFmpeg", missing, err)
	}
}

func TestStartRejectsInvalidOptions(t *testing.T) {
	t.Parallel()

	cases := []Options{
		{FFmpegPath: "ffmpeg", FrameMS: 7},
		{FFmpegPath: "ffmpeg", PageMS: 5},
		{FFmpegPath: "ffmpeg", PageMS: 5000},
	}
	for _, opts := range cases {
		enc, err := Start(opts)
		if err == nil {
			if enc != nil {
				_ = enc.CloseInputAndWait(time.Second)
			}
			t.Errorf("Start(%+v) error = nil, want error", opts)
			continue
		}
		if enc != nil {
			t.Errorf("Start(%+v) returned non-nil Encoder with error", opts)
		}
	}
}

func TestStartMissingBinary(t *testing.T) {
	t.Parallel()

	missing := filepath.Join(t.TempDir(), "no-such-ffmpeg-binary")
	enc, err := Start(Options{
		FFmpegPath:  missing, // overrides the "ffmpeg" default
		BitrateKbps: 128,
		SampleRate:  48000,
		Channels:    2,
	})
	if err == nil {
		if enc != nil {
			_ = enc.CloseInputAndWait(time.Second)
		}
		t.Fatalf("Start(%q) error = nil, want error", missing)
	}
	if enc != nil {
		t.Fatalf("Start(%q) = %v, want nil encoder", missing, enc)
	}
}

func TestEncoderArgsInputModes(t *testing.T) {
	rawOpts := Options{FFmpegPath: "ffmpeg"}
	if err := rawOpts.applyDefaults(); err != nil {
		t.Fatalf("applyDefaults() error = %v", err)
	}
	rawArgs, rawHeader, err := encoderArgs(rawOpts)
	if err != nil {
		t.Fatalf("encoderArgs(raw) error = %v", err)
	}
	if rawHeader != nil {
		t.Fatalf("raw input header = %x, want nil", rawHeader)
	}
	rawJoined := " " + strings.Join(rawArgs, " ") + " "
	if !strings.Contains(rawJoined, " -f s16le -ar 48000 -ac 2 -i pipe:0 ") {
		t.Fatalf("raw input args = %q, want headerless s16le input", rawJoined)
	}
	if strings.Contains(rawJoined, "-f wav") || strings.Contains(rawJoined, "-max_size") {
		t.Fatalf("raw input args = %q, must not use WAV options", rawJoined)
	}

	wavOpts := rawOpts
	wavOpts.StreamingWAV = true
	wavArgs, wavHeader, err := encoderArgs(wavOpts)
	if err != nil {
		t.Fatalf("encoderArgs(wav) error = %v", err)
	}
	wavJoined := " " + strings.Join(wavArgs, " ") + " "
	if !strings.Contains(wavJoined, " -f wav -ignore_length 1 -max_size 3840 -i pipe:0 ") {
		t.Fatalf("WAV input args = %q, want frame-sized WAV input", wavJoined)
	}
	if strings.Contains(wavJoined, "-f s16le") {
		t.Fatalf("WAV input args = %q, must not use raw s16le input", wavJoined)
	}

	// The canonical 44-byte stereo 48 kHz 16-bit PCM RIFF header with unknown
	// streaming sizes.
	want := make([]byte, 44)
	copy(want[0:4], "RIFF")
	binary.LittleEndian.PutUint32(want[4:8], 0xffffffff)
	copy(want[8:12], "WAVE")
	copy(want[12:16], "fmt ")
	binary.LittleEndian.PutUint32(want[16:20], 16)
	binary.LittleEndian.PutUint16(want[20:22], 1)
	binary.LittleEndian.PutUint16(want[22:24], 2)
	binary.LittleEndian.PutUint32(want[24:28], 48000)
	binary.LittleEndian.PutUint32(want[28:32], 192000)
	binary.LittleEndian.PutUint16(want[32:34], 4)
	binary.LittleEndian.PutUint16(want[34:36], 16)
	copy(want[36:40], "data")
	binary.LittleEndian.PutUint32(want[40:44], 0xffffffff)
	if !bytes.Equal(wavHeader, want) {
		t.Fatalf("streaming WAV header = %x, want %x", wavHeader, want)
	}
}

type recordingWriteCloser struct {
	buf      bytes.Buffer
	writeErr error
}

func (w *recordingWriteCloser) Write(p []byte) (int, error) {
	if w.writeErr != nil {
		return 0, w.writeErr
	}
	return w.buf.Write(p)
}

func (w *recordingWriteCloser) Close() error { return nil }

func TestStreamingWAVHeaderInjectedOnce(t *testing.T) {
	header := streamingWAVHeader(48000, 2)
	sink := &recordingWriteCloser{}
	enc := &Encoder{stdin: sink, header: header}

	p1 := []byte{0x01, 0x02, 0x03}
	p2 := []byte{0x04, 0x05}
	n, err := enc.Write(p1)
	if err != nil || n != len(p1) {
		t.Fatalf("first Write() = (%d, %v), want (%d, nil)", n, err, len(p1))
	}
	n, err = enc.Write(p2)
	if err != nil || n != len(p2) {
		t.Fatalf("second Write() = (%d, %v), want (%d, nil)", n, err, len(p2))
	}
	want := append(append(append([]byte{}, header...), p1...), p2...)
	if got := sink.buf.Bytes(); !bytes.Equal(got, want) {
		t.Fatalf("stdin bytes = %x, want header once followed by PCM %x", got, want)
	}
	if got := bytes.Count(sink.buf.Bytes(), []byte("RIFF")); got != 1 {
		t.Fatalf("RIFF marker count = %d, want 1", got)
	}

	writeErr := errors.New("header write failed")
	failing := &Encoder{stdin: &recordingWriteCloser{writeErr: writeErr}, header: header}
	if n, err := failing.Write(p1); !errors.Is(err, writeErr) || n != 0 {
		t.Fatalf("Write() with failing header = (%d, %v), want (0, %v)", n, err, writeErr)
	}
}

func TestEncoderProducesOggOpus(t *testing.T) {
	t.Parallel()

	ffmpeg, ffprobe := requireFFmpeg(t)
	for _, tc := range []struct {
		name         string
		streamingWAV bool
	}{
		{name: "raw", streamingWAV: false},
		{name: "streaming_wav", streamingWAV: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			enc, err := Start(Options{
				FFmpegPath:   ffmpeg,
				BitrateKbps:  128,
				SampleRate:   48000,
				Channels:     2,
				FrameMS:      20,
				PageMS:       100,
				StreamingWAV: tc.streamingWAV,
			})
			if err != nil {
				t.Fatalf("Start() error = %v, want nil", err)
			}
			t.Cleanup(func() { _ = enc.CloseInputAndWait(time.Second) })

			var out bytes.Buffer
			copyDone := make(chan error, 1)
			go func() {
				_, err := io.Copy(&out, enc)
				copyDone <- err
			}()

			// Exactly one second of silence, written in 20ms chunks as fast as
			// the encoder accepts it (not real-time paced).
			const (
				sampleRate = 48000
				channels   = 2
				frameMS    = 20
				frames     = sampleRate * frameMS / 1000
				chunks     = 1000 / frameMS
			)
			silence := make([]byte, frames*channels*2)
			for i := 0; i < chunks; i++ {
				if _, err := enc.Write(silence); err != nil {
					_ = enc.CloseInputAndWait(5 * time.Second)
					t.Fatalf("Write(chunk %d) error = %v; stderr: %s", i, err, enc.Stderr())
				}
			}

			if err := enc.CloseInput(); err != nil {
				t.Fatalf("CloseInput() error = %v", err)
			}

			select {
			case err := <-copyDone:
				if err != nil {
					t.Fatalf("reading encoder output: %v; stderr: %s", err, enc.Stderr())
				}
			case <-time.After(20 * time.Second):
				_ = enc.CloseInputAndWait(2 * time.Second)
				t.Fatal("timed out reading encoder output")
			}

			if err := enc.CloseInputAndWait(5 * time.Second); err != nil {
				t.Fatalf("CloseInputAndWait() error = %v; stderr: %s", err, enc.Stderr())
			}
			if !enc.Exited() {
				t.Error("Exited() = false after CloseInputAndWait, want true")
			}

			data := out.Bytes()
			if !bytes.HasPrefix(data, []byte("OggS")) {
				t.Fatalf("encoded output does not start with OggS: % x", firstBytes(data, 8))
			}
			if !bytes.Contains(firstBytes(data, 256), []byte("OpusHead")) {
				t.Error("encoded output does not contain an OpusHead packet near the start")
			}

			// 128 kbit/s for one second is ~16000 bytes; allow +/-50% for
			// container overhead and VBR bounds.
			if len(data) < 8000 || len(data) > 24000 {
				t.Errorf("encoded output size = %d bytes, want between 8000 and 24000 for 1s at 128kbps", len(data))
			}

			path := filepath.Join(t.TempDir(), "silence.ogg")
			if err := os.WriteFile(path, data, 0o644); err != nil {
				t.Fatalf("write capture: %v", err)
			}

			codec, rate, channelsOut, duration := probeOgg(t, ffprobe, path)
			if codec != "opus" {
				t.Errorf("ffprobe codec_name = %q, want opus", codec)
			}
			if rate != 48000 {
				t.Errorf("ffprobe sample_rate = %d, want 48000", rate)
			}
			if channelsOut != 2 {
				t.Errorf("ffprobe channels = %d, want 2", channelsOut)
			}
			if duration < 0.7 || duration > 1.5 {
				t.Errorf("ffprobe duration = %.3fs, want between 0.7s and 1.5s", duration)
			}
		})
	}
}

func firstBytes(b []byte, n int) []byte {
	if len(b) < n {
		return b
	}
	return b[:n]
}

type ffprobeResult struct {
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

func probeOgg(t *testing.T, ffprobePath, file string) (codec string, sampleRate, channels int, duration float64) {
	t.Helper()

	cmd := exec.Command(ffprobePath,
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

	var res ffprobeResult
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
