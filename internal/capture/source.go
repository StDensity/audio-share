// Package capture contains interchangeable audio sources. Every source emits
// interleaved little-endian signed 16-bit PCM at the configured format rate,
// paced in real time.
package capture

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"time"
)

// Format is the PCM format handed to the encoder.
type Format struct {
	SampleRate int
	Channels   int
}

// BytesPerFrame is the size of one sample frame (all channels) in bytes.
func (f Format) BytesPerFrame() int { return f.Channels * 2 }

// FrameSize returns the number of frames in a chunk of the given duration.
func (f Format) FrameSize(chunkMS int) int { return f.SampleRate * chunkMS / 1000 }

// Validate rejects formats the rest of the pipeline cannot handle.
func (f Format) Validate() error {
	if f.SampleRate < 8000 || f.SampleRate > 192000 {
		return fmt.Errorf("unsupported sample rate %d", f.SampleRate)
	}
	if f.Channels < 1 || f.Channels > 8 {
		return fmt.Errorf("unsupported channel count %d", f.Channels)
	}
	return nil
}

// Source produces PCM in real time.
//
// Stream must not emit audio faster than real time: the encoder reads its
// stdin pipe, and a blocked or slow consumer may delay writes, but the source
// must never try to catch up by bursting. Stream returns ctx.Err() when the
// context is cancelled, or an error when the source ends unexpectedly.
type Source interface {
	Name() string
	Stream(ctx context.Context, dst io.Writer, format Format) error
}

// Diagnostics is a point-in-time snapshot of a source's capture health. It is
// optional: sources that cannot fail independently (synthetic) need not
// implement Diagnoser.
type Diagnostics struct {
	// State is "idle" when no listener is reading, "starting" while the first
	// capture attempt has produced neither PCM nor an error, "streaming" when
	// capture data is flowing, and "retrying" when the last attempt failed and
	// no data has arrived since.
	State string `json:"state"`
	// ActiveStreams is the number of listeners currently capturing.
	ActiveStreams int `json:"activeStreams"`
	// Restarts counts capture process restarts after a failure.
	Restarts uint64 `json:"restarts"`
	// Failures counts capture attempts that ended in an error.
	Failures uint64 `json:"failures"`
	// SilenceChunks counts 20 ms PCM chunks that had to be filled with silence
	// because the capture buffer underran.
	SilenceChunks uint64 `json:"silenceChunks"`
	// DroppedBytes counts PCM bytes discarded because the jitter buffer was full.
	DroppedBytes uint64 `json:"droppedBytes"`
	// BufferedMS is the amount of PCM currently queued, in milliseconds.
	BufferedMS int `json:"bufferedMs"`
	// LastError is the most recent capture failure, if any.
	LastError   string     `json:"lastError,omitempty"`
	LastErrorAt *time.Time `json:"lastErrorAt,omitempty"`
	// LastDataAt is the most recent time capture data arrived. It lets a
	// diagnostics client align a stream's sample clock with wall time.
	LastDataAt *time.Time `json:"lastDataAt,omitempty"`
}

// Diagnoser is implemented by sources that expose capture health.
type Diagnoser interface {
	Diagnostics() Diagnostics
}

// DefaultChunkMS is the PCM block duration used by every real-time source.
// Twenty milliseconds matches the default Opus frame duration, which keeps
// encoder latency low and the pipeline buffer small.
const DefaultChunkMS = 20

// RunPaced feeds fill() one chunk of PCM to dst per chunk duration using a
// ticker. A ticker is deliberately used instead of a deadline accumulator: if
// a write blocks (slow encoder), ticks are dropped, which produces a gap but
// never a burst of catch-up audio and never an unbounded queue.
func RunPaced(ctx context.Context, dst io.Writer, format Format, chunkMS int, fill func(dst []byte) error) error {
	if err := format.Validate(); err != nil {
		return err
	}
	if chunkMS <= 0 || chunkMS > 1000 {
		return fmt.Errorf("invalid chunk duration %dms", chunkMS)
	}
	frames := format.FrameSize(chunkMS)
	if frames <= 0 {
		return fmt.Errorf("chunk duration %dms is too short for sample rate %d", chunkMS, format.SampleRate)
	}

	buf := make([]byte, frames*format.BytesPerFrame())
	interval := time.Duration(chunkMS) * time.Millisecond
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	log := slog.Default().With("component", "pacer")
	start := time.Now()
	chunks := 0

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case tick := <-ticker.C:
			chunks++
			if chunks%50 == 0 {
				if lag := tick.Sub(start) - time.Duration(chunks)*interval; lag > 3*interval {
					log.Warn("audio pacing is behind real time", "lag", lag.Round(time.Millisecond).String(), "chunks", chunks)
				}
			}
			if err := fill(buf); err != nil {
				return err
			}
			if _, err := dst.Write(buf); err != nil {
				return fmt.Errorf("write pcm: %w", err)
			}
		}
	}
}
