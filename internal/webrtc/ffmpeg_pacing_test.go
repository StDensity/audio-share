package webrtc

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"os/exec"
	"sort"
	"testing"
	"time"

	"audiostream/internal/encode"
)

func requireFFmpegBinary(t *testing.T) string {
	t.Helper()
	if testing.Short() {
		t.Skip("FFmpeg integration test skipped in -short mode")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not installed: %v", err)
	}
	return ffmpeg
}

func TestStreamingWAVPacedPCMProducesSteadyPackets(t *testing.T) {
	ffmpeg := requireFFmpegBinary(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	enc, err := encode.Start(encode.Options{
		FFmpegPath:   ffmpeg,
		BitrateKbps:  128,
		SampleRate:   webrtcSampleRate,
		Channels:     webrtcChannels,
		FrameMS:      encode.DefaultFrameMS,
		PageMS:       encode.DefaultFrameMS,
		StreamingWAV: true,
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	defer func() { _ = enc.Close(2 * time.Second) }()

	var ogg bytes.Buffer
	reader := newOggPacketReader(io.TeeReader(enc, &ogg))
	primeFrames, err := primeStreamingWAV(ctx, enc)
	if err != nil {
		t.Fatalf("primeStreamingWAV() error = %v; stderr: %s", err, enc.Stderr())
	}
	frameBytes := webrtcSampleRate * webrtcChannels * 2 * encode.DefaultFrameMS / 1000
	wantPrime := (wavOpenProbeBytes + frameBytes - 1) / frameBytes
	if primeFrames != wantPrime {
		t.Fatalf("primeFrames = %d, want %d", primeFrames, wantPrime)
	}

	const (
		sourceFrames = 60
		livePackets  = 35
	)
	feedDone := make(chan error, 1)
	go func() {
		frame := make([]byte, frameBytes)
		// A 1 kHz tone makes the transition from priming silence measurable.
		for i := 0; i < len(frame); i += 4 {
			sample := int16(12000 * math.Sin(2*math.Pi*1000*float64(i/4)/webrtcSampleRate))
			binary.LittleEndian.PutUint16(frame[i:], uint16(sample))
			binary.LittleEndian.PutUint16(frame[i+2:], uint16(sample))
		}
		ticker := time.NewTicker(encode.DefaultFrameMS * time.Millisecond)
		defer ticker.Stop()
		for i := 0; i < sourceFrames; i++ {
			select {
			case <-ctx.Done():
				feedDone <- ctx.Err()
				return
			case <-ticker.C:
			}
			if _, err := enc.Write(frame); err != nil {
				feedDone <- err
				return
			}
		}
		feedDone <- enc.CloseInput()
	}()

	type readResult struct {
		times []time.Time
		err   error
	}
	resultCh := make(chan readResult, 1)
	go func() {
		times := make([]time.Time, 0, livePackets)
		for i := 0; i < primeFrames+livePackets; i++ {
			pkt, err := reader.Next()
			if err != nil {
				resultCh <- readResult{err: err}
				return
			}
			if len(pkt) == 0 {
				resultCh <- readResult{err: errors.New("empty Opus packet")}
				return
			}
			if i >= primeFrames {
				times = append(times, time.Now())
			}
		}
		resultCh <- readResult{times: times}
	}()

	var res readResult
	select {
	case res = <-resultCh:
	case <-time.After(15 * time.Second):
		cancel()
		_ = enc.Close(2 * time.Second)
		t.Fatal("timed out reading paced FFmpeg packets")
	}
	cancel()
	_ = enc.Close(2 * time.Second)
	select {
	case <-feedDone:
	case <-time.After(2 * time.Second):
	}
	if res.err != nil {
		t.Fatalf("read paced packets: %v; stderr: %s", res.err, enc.Stderr())
	}
	if len(res.times) != livePackets {
		t.Fatalf("live packets = %d, want %d", len(res.times), livePackets)
	}

	// Decode through the first retained packet. Ogg accounts for Opus
	// pre-skip, so inspect the middle of the first frame, away from edges.
	decode := exec.Command(ffmpeg, "-v", "error", "-f", "ogg", "-i", "pipe:0",
		"-ac", "1", "-f", "s16le", "pipe:1")
	decode.Stdin = &ogg
	pcm, err := decode.Output()
	if err != nil {
		t.Fatal(err)
	}
	boundary := primeFrames * rtpFrameSamples
	if len(pcm)/2 < boundary+rtpFrameSamples {
		t.Fatal("decoded audio does not reach the first live frame")
	}
	for _, offset := range []int{-rtpFrameSamples, 0} {
		peak := 0
		for i := rtpFrameSamples / 4; i < rtpFrameSamples/2; i++ {
			s := int16(binary.LittleEndian.Uint16(pcm[2*(boundary+offset+i):]))
			peak = max(peak, int(math.Abs(float64(s))))
		}
		if (offset < 0 && peak > 500) || (offset == 0 && peak < 4000) {
			t.Fatalf("unexpected priming boundary: offset=%d peak=%d", offset, peak)
		}
	}

	intervals := make([]time.Duration, 0, len(res.times)-1)
	for i := 1; i < len(res.times); i++ {
		intervals = append(intervals, res.times[i].Sub(res.times[i-1]))
	}
	sort.Slice(intervals, func(i, j int) bool { return intervals[i] < intervals[j] })
	median := intervals[len(intervals)/2]
	// Raw s16le input emits 4-5 frame bursts (~0.5ms apart); frame-sized WAV
	// packets arrive one per 20ms input tick.
	if median < 12*time.Millisecond || median > 30*time.Millisecond {
		t.Fatalf("median paced packet interval = %v, want ~20ms (intervals=%v)", median, intervals)
	}
}
