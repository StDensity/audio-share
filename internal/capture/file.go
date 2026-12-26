package capture

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os/exec"
	"strconv"

	"audiostream/internal/procutil"
)

// File decodes a media file (anything FFmpeg can read) into PCM and loops it.
// FFmpeg's -re input pacing keeps the stream at real time; if the encoder stops
// reading, FFmpeg blocks on the pipe instead of buffering without limit.
type File struct {
	Path       string
	FFmpegPath string
}

// Name implements Source.
func (f *File) Name() string { return "file" }

// Stream implements Source.
func (f *File) Stream(ctx context.Context, dst io.Writer, format Format) error {
	if err := format.Validate(); err != nil {
		return err
	}
	ffmpeg := f.FFmpegPath
	if ffmpeg == "" {
		ffmpeg = "ffmpeg"
	}
	log := slog.Default().With("component", "capture.file", "path", f.Path)

	args := []string{
		"-hide_banner", "-nostdin", "-loglevel", "error",
		"-re",
		"-stream_loop", "-1",
		"-i", f.Path,
		"-vn", "-sn", "-dn",
		"-f", "s16le",
		"-ar", strconv.Itoa(format.SampleRate),
		"-ac", strconv.Itoa(format.Channels),
		"pipe:1",
	}

	cmd := exec.Command(ffmpeg, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("open ffmpeg stdout: %w", err)
	}
	stderr := &procutil.TailBuffer{Limit: 4096}
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start ffmpeg decoder: %w", err)
	}

	// Kill the decoder if the stream is cancelled (client disconnect or
	// shutdown). cmd.Wait is still called exactly once below.
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = cmd.Process.Kill()
		case <-done:
		}
	}()

	written, copyErr := io.Copy(dst, stdout)
	waitErr := cmd.Wait()

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if waitErr != nil {
		msg := stderr.String()
		if msg == "" {
			msg = waitErr.Error()
		}
		return fmt.Errorf("ffmpeg decoder failed: %s", msg)
	}
	if copyErr != nil && !errors.Is(copyErr, io.ErrClosedPipe) {
		return fmt.Errorf("decode audio: %w", copyErr)
	}
	log.Warn("audio file ended unexpectedly", "bytes", written)
	return errors.New("audio file source ended")
}
