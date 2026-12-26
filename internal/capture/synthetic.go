package capture

import (
	"context"
	"encoding/binary"
	"io"
	"math"
)

// Synthetic is a generated, licence-free stereo test signal: a slow
// pentatonic arpeggio with a bass drone, panned alternately left and right.
// It exists so the whole pipeline can be exercised without any audio hardware,
// media files or third-party content.
type Synthetic struct{}

// NewSynthetic returns a synthetic source.
func NewSynthetic() *Synthetic { return &Synthetic{} }

// Name implements Source.
func (s *Synthetic) Name() string { return "synthetic" }

var syntheticNotes = []float64{
	261.63, // C4
	293.66, // D4
	329.63, // E4
	392.00, // G4
	440.00, // A4
	392.00, // G4
	329.63, // E4
	293.66, // D4
}

const (
	syntheticNoteSeconds = 0.5
	syntheticGain        = 0.20
	syntheticFifthGain   = 0.05
	syntheticBassGain    = 0.07
	syntheticBassHz      = 130.81 // C3
)

// Stream implements Source.
func (s *Synthetic) Stream(ctx context.Context, dst io.Writer, format Format) error {
	var elapsed float64
	return RunPaced(ctx, dst, format, DefaultChunkMS, func(buf []byte) error {
		frames := len(buf) / format.BytesPerFrame()
		renderSynthetic(buf, format, elapsed)
		elapsed += float64(frames) / float64(format.SampleRate)
		return nil
	})
}

func renderSynthetic(dst []byte, format Format, startSeconds float64) {
	frames := len(dst) / format.BytesPerFrame()
	loop := syntheticNoteSeconds * float64(len(syntheticNotes))
	step := format.BytesPerFrame()

	for i := 0; i < frames; i++ {
		t := startSeconds + float64(i)/float64(format.SampleRate)
		pos := math.Mod(t, loop)
		idx := int(pos / syntheticNoteSeconds)
		if idx >= len(syntheticNotes) {
			idx = len(syntheticNotes) - 1
		}
		noteT := pos - float64(idx)*syntheticNoteSeconds
		env := noteEnvelope(noteT, syntheticNoteSeconds)

		freq := syntheticNotes[idx]
		tone := math.Sin(2*math.Pi*freq*t)*env*syntheticGain +
			math.Sin(2*math.Pi*freq*1.5*t+0.4)*env*syntheticFifthGain
		// A little detune in one channel widens the stereo image.
		toneRight := math.Sin(2*math.Pi*freq*1.002*t)*env*syntheticGain +
			math.Sin(2*math.Pi*freq*1.5*t+0.4)*env*syntheticFifthGain
		bass := math.Sin(2*math.Pi*syntheticBassHz*t) * syntheticBassGain

		pan := -0.55
		if idx%2 == 1 {
			pan = 0.55
		}
		lg := math.Sqrt((1 - pan) / 2)
		rg := math.Sqrt((1 + pan) / 2)

		left := tone*lg + toneRight*(1-lg) + bass
		right := toneRight*rg + tone*(1-rg) + bass

		if t < 0.05 {
			fade := t / 0.05
			left *= fade
			right *= fade
		}

		off := i * step
		if format.Channels == 1 {
			writeS16(dst[off:], (left+right)/2)
			continue
		}
		writeS16(dst[off:], left)
		writeS16(dst[off+2:], right)
	}
}

// noteEnvelope applies a short attack and release so notes do not click.
func noteEnvelope(t, duration float64) float64 {
	const attack, release = 0.015, 0.06
	if t < attack {
		return t / attack
	}
	if t > duration-release {
		return math.Max(0, (duration-t)/release)
	}
	return 1
}

func writeS16(dst []byte, v float64) {
	if v > 1 {
		v = 1
	} else if v < -1 {
		v = -1
	}
	binary.LittleEndian.PutUint16(dst[:2], uint16(int16(math.Round(v*32767))))
}
