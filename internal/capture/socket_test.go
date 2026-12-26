package capture

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"path/filepath"
	"testing"
	"time"
)

// socketTestFormat matches the sidecar capture: 48kHz stereo s16le.
var socketTestFormat = Format{SampleRate: 48000, Channels: 2}

// socketTestFrame returns 10ms of non-zero 48kHz stereo s16le PCM.
func socketTestFrame() []byte {
	frame := make([]byte, socketTestFormat.SampleRate/100*socketTestFormat.BytesPerFrame())
	for i := 0; i+1 < len(frame); i += 2 {
		binary.LittleEndian.PutUint16(frame[i:], 0x1234)
	}
	return frame
}

// serveSocketTestPCM accepts connections and writes a short burst of PCM, then
// keeps producing at roughly real time. It is a deterministic stand-in for the
// capture sidecar; no Pulse server is involved.
func serveSocketTestPCM(ctx context.Context, ln net.Listener, frame []byte, burst int) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go func(conn net.Conn) {
			defer conn.Close()
			// Prime the jitter buffer so the first pacer ticks have data.
			if burst > 0 {
				if _, err := conn.Write(bytes.Repeat(frame, burst)); err != nil {
					return
				}
			}
			ticker := time.NewTicker(10 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if _, err := conn.Write(frame); err != nil {
						return
					}
				}
			}
		}(conn)
	}
}

func socketOutputAllZero(p []byte) bool {
	for _, b := range p {
		if b != 0 {
			return false
		}
	}
	return true
}

// TestSocketStreamEmitsPacedPCM proves the source dials a Unix stream socket,
// buffers the raw PCM and emits whole 20ms chunks containing non-zero samples.
func TestSocketStreamEmitsPacedPCM(t *testing.T) {
	path := filepath.Join(t.TempDir(), "capture.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}

	serverCtx, serverCancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		serverCancel()
		_ = ln.Close()
	})
	go serveSocketTestPCM(serverCtx, ln, socketTestFrame(), 10)

	sock := NewSocket(path)
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()

	var out bytes.Buffer
	err = sock.Stream(ctx, &out, socketTestFormat)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Stream() error = %v, want context.DeadlineExceeded", err)
	}

	chunkBytes := socketTestFormat.FrameSize(DefaultChunkMS) * socketTestFormat.BytesPerFrame()
	if out.Len() == 0 {
		t.Fatal("wrote no PCM, want at least one 20ms chunk")
	}
	if out.Len()%chunkBytes != 0 {
		t.Errorf("wrote %d bytes, want a multiple of the %d-byte chunk size", out.Len(), chunkBytes)
	}
	if socketOutputAllZero(out.Bytes()) {
		t.Error("output is all zero, want the server's non-zero samples")
	}
	if diag := sock.Diagnostics(); diag.Failures != 0 {
		t.Errorf("Failures = %d after a normal cancellation, want 0", diag.Failures)
	}
}

// TestSocketStreamFillsSilenceWhileUnavailable covers both an absent socket and
// a socket that was closed before the listener connected. The stream must stay
// alive, emitting real-time silence until the context ends.
func TestSocketStreamFillsSilenceWhileUnavailable(t *testing.T) {
	t.Run("absent", func(t *testing.T) {
		runSocketSilenceTest(t, filepath.Join(t.TempDir(), "missing.sock"))
	})

	t.Run("closed server", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "closed.sock")
		ln, err := net.Listen("unix", path)
		if err != nil {
			t.Fatalf("listen unix: %v", err)
		}
		if err := ln.Close(); err != nil {
			t.Fatalf("close listener: %v", err)
		}
		runSocketSilenceTest(t, path)
	})
}

func runSocketSilenceTest(t *testing.T, path string) {
	t.Helper()

	sock := NewSocket(path)
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()

	var out bytes.Buffer
	err := sock.Stream(ctx, &out, socketTestFormat)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Stream() error = %v, want context.DeadlineExceeded", err)
	}

	chunkBytes := socketTestFormat.FrameSize(DefaultChunkMS) * socketTestFormat.BytesPerFrame()
	if out.Len() == 0 {
		t.Fatal("wrote no bytes, want paced silence chunks")
	}
	if out.Len()%chunkBytes != 0 {
		t.Errorf("wrote %d bytes, want a multiple of the %d-byte chunk size", out.Len(), chunkBytes)
	}
	if !socketOutputAllZero(out.Bytes()) {
		t.Error("output contains non-zero samples, want silence while no server is reachable")
	}

	if diag := sock.Diagnostics(); diag.SilenceChunks == 0 {
		t.Error("SilenceChunks = 0, want the underruns to be counted")
	}
}

func TestSocketStreamRejectsEmptyPath(t *testing.T) {
	sock := NewSocket("")

	err := sock.Stream(context.Background(), io.Discard, socketTestFormat)
	if err == nil {
		t.Fatal("Stream() error = nil, want an empty-path error")
	}
	if diag := sock.Diagnostics(); diag.ActiveStreams != 0 || diag.State != "idle" {
		t.Errorf("diagnostics after rejected stream = %+v, want active 0 and idle", diag)
	}
}

// TestSocketDiagnosticsAfterFailedAttempt verifies the socket source reports a
// failed dial as retrying while still active, and returns to idle afterwards.
func TestSocketDiagnosticsAfterFailedAttempt(t *testing.T) {
	sock := NewSocket(filepath.Join(t.TempDir(), "missing.sock"))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() {
		errCh <- sock.Stream(ctx, io.Discard, socketTestFormat)
	}()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && sock.Diagnostics().Failures == 0 {
		time.Sleep(10 * time.Millisecond)
	}

	diag := sock.Diagnostics()
	if diag.ActiveStreams != 1 {
		t.Errorf("ActiveStreams = %d, want 1", diag.ActiveStreams)
	}
	if diag.Failures == 0 {
		t.Fatal("Failures = 0, want at least one failed dial")
	}
	if diag.State != "retrying" {
		t.Errorf("State = %q, want %q", diag.State, "retrying")
	}
	if diag.LastError == "" {
		t.Error("LastError is empty, want the dial failure")
	}
	if diag.LastErrorAt == nil {
		t.Error("LastErrorAt = nil, want the failure time")
	}

	cancel()
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("Stream() error = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Stream() did not return within 2s of cancellation")
	}

	after := sock.Diagnostics()
	if after.ActiveStreams != 0 {
		t.Errorf("ActiveStreams after cancel = %d, want 0", after.ActiveStreams)
	}
	if after.State != "idle" {
		t.Errorf("State after cancel = %q, want %q", after.State, "idle")
	}
}
