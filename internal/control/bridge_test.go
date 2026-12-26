package control

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// startBridgeServer serves handler on a real Unix socket inside a temporary
// directory. The socket path is returned so tests can point a bridgeClient at
// it without any production code changes.
func startBridgeServer(t *testing.T, socket string, handler http.Handler) {
	t.Helper()
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatalf("listen on unix socket: %v", err)
	}
	srv := &http.Server{Handler: handler}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		<-done
	})
}

func writeBridgeToken(t *testing.T, path, token string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(token), 0o600); err != nil {
		t.Fatalf("write token file: %v", err)
	}
}

// The bridge token file is re-read for every call so a Spicetify restart with a
// new per-run token is picked up without restarting the control container.
func TestBridgeTokenReloadedPerCall(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "bridge.sock")
	tokenFile := filepath.Join(dir, "bridge-token")

	tokenA := "bridge-token-aaaaaaaaaaaa"
	tokenB := "bridge-token-bbbbbbbbbbbb"

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := os.ReadFile(tokenFile)
		if err != nil {
			http.Error(w, "token read failed", http.StatusInternalServerError)
			return
		}
		current := strings.TrimSpace(string(raw))
		if got, want := r.Header.Get("Authorization"), "Bearer "+current; got != want {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":   true,
			"data": map[string]string{"token": current},
		})
	})
	startBridgeServer(t, socket, handler)

	client := newBridgeClient(socket, tokenFile, 5*time.Second)

	writeBridgeToken(t, tokenFile, tokenA)
	var out struct {
		Token string `json:"token"`
	}
	if err := client.call(t.Context(), "ping", nil, &out); err != nil {
		t.Fatalf("call with token A: %v", err)
	}
	if out.Token != tokenA {
		t.Fatalf("decoded token = %q, want %q", out.Token, tokenA)
	}

	writeBridgeToken(t, tokenFile, tokenB)
	out.Token = ""
	if err := client.call(t.Context(), "ping", nil, &out); err != nil {
		t.Fatalf("call with rotated token B: %v", err)
	}
	if out.Token != tokenB {
		t.Fatalf("decoded token after rotation = %q, want %q", out.Token, tokenB)
	}
}

func TestBridgeTokenErrors(t *testing.T) {
	tests := []struct {
		name  string
		token string
		write bool
	}{
		{name: "missing file", write: false},
		{name: "empty file", token: "", write: true},
		{name: "short token", token: "too-short", write: true},
		{name: "whitespace token", token: "   \n\t  ", write: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			tokenFile := filepath.Join(dir, "bridge-token")
			if tc.write {
				writeBridgeToken(t, tokenFile, tc.token)
			}
			// The token is validated before dialing, so the socket path only has
			// to be non-empty.
			client := newBridgeClient(filepath.Join(dir, "absent.sock"), tokenFile, time.Second)

			err := client.call(t.Context(), "ping", nil, nil)
			if !errors.Is(err, errBridgeUnavailable) {
				t.Fatalf("err = %v, want wrapped errBridgeUnavailable", err)
			}
			if !strings.Contains(err.Error(), "token") {
				t.Fatalf("err = %q, want a token-related message", err)
			}
		})
	}
}

func TestBridgeCallDecodesData(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "bridge.sock")
	tokenFile := filepath.Join(dir, "bridge-token")
	writeBridgeToken(t, tokenFile, "bridge-token-cccccccccccc")

	startBridgeServer(t, socket, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"data":{"uri":"spotify:track:abc","name":"Bridge Song","artists":["Artist One"],"album":"Bridge Album","durationMs":1234}}`))
	}))

	client := newBridgeClient(socket, tokenFile, 5*time.Second)
	var track discoveryTrack
	if err := client.call(t.Context(), "getTrack", map[string]string{"uri": "spotify:track:abc"}, &track); err != nil {
		t.Fatalf("call: %v", err)
	}
	if track.URI != "spotify:track:abc" || track.Name != "Bridge Song" {
		t.Fatalf("track = %+v", track)
	}
	if track.Album != "Bridge Album" || track.DurationMs != 1234 || len(track.Artists) != 1 || track.Artists[0] != "Artist One" {
		t.Fatalf("track = %+v", track)
	}
}

func TestBridgeCallHTTPErrors(t *testing.T) {
	tests := []struct {
		name        string
		status      int
		retryAfter  string
		body        string
		wantStatus  int
		wantRetry   string
		wantMessage string
	}{
		{
			name:       "rate limited exposes retry-after",
			status:     http.StatusTooManyRequests,
			retryAfter: "7",
			body:       "slow down",
			wantStatus: http.StatusTooManyRequests,
			wantRetry:  "7",
		},
		{
			name:        "ok false becomes bad gateway",
			status:      http.StatusOK,
			body:        `{"ok":false,"error":"nope"}`,
			wantStatus:  http.StatusBadGateway,
			wantMessage: "nope",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			socket := filepath.Join(dir, "bridge.sock")
			tokenFile := filepath.Join(dir, "bridge-token")
			writeBridgeToken(t, tokenFile, "bridge-token-dddddddddddd")

			status, retryAfter, body := tc.status, tc.retryAfter, tc.body
			startBridgeServer(t, socket, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if retryAfter != "" {
					w.Header().Set("Retry-After", retryAfter)
				}
				w.WriteHeader(status)
				_, _ = w.Write([]byte(body))
			}))

			client := newBridgeClient(socket, tokenFile, 5*time.Second)
			err := client.call(t.Context(), "op", nil, nil)
			var httpErr *bridgeHTTPError
			if !errors.As(err, &httpErr) {
				t.Fatalf("err = %v, want *bridgeHTTPError", err)
			}
			if httpErr.Status != tc.wantStatus {
				t.Fatalf("status = %d, want %d", httpErr.Status, tc.wantStatus)
			}
			if httpErr.RetryAfter != tc.wantRetry {
				t.Fatalf("retry-after = %q, want %q", httpErr.RetryAfter, tc.wantRetry)
			}
			if tc.wantMessage != "" && !strings.Contains(httpErr.Message, tc.wantMessage) {
				t.Fatalf("message = %q, want it to contain %q", httpErr.Message, tc.wantMessage)
			}
		})
	}
}

func TestBridgeCallInvalidResponse(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "bridge.sock")
	tokenFile := filepath.Join(dir, "bridge-token")
	writeBridgeToken(t, tokenFile, "bridge-token-eeeeeeeeeeee")

	startBridgeServer(t, socket, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("this is not json"))
	}))

	client := newBridgeClient(socket, tokenFile, 5*time.Second)
	err := client.call(t.Context(), "op", nil, nil)
	if !errors.Is(err, errBridgeUnavailable) {
		t.Fatalf("err = %v, want wrapped errBridgeUnavailable", err)
	}
	if !strings.Contains(err.Error(), "invalid response") {
		t.Fatalf("err = %q, want it to mention invalid response", err)
	}
}

func TestBridgeCallContextDeadline(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "bridge.sock")
	tokenFile := filepath.Join(dir, "bridge-token")
	writeBridgeToken(t, tokenFile, "bridge-token-ffffffffffff")

	startBridgeServer(t, socket, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
		_, _ = w.Write([]byte(`{"ok":true,"data":null}`))
	}))

	client := newBridgeClient(socket, tokenFile, 5*time.Second)
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()

	start := time.Now()
	err := client.call(ctx, "slow", nil, nil)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > 1500*time.Millisecond {
		t.Fatalf("call took %s, want a prompt return after the deadline", elapsed)
	}
}
