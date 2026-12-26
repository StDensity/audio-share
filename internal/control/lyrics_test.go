package control

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"audiostream/internal/provider"
)

func newLyricsTestServer(t *testing.T, bridge bridgeAPI, logWriter io.Writer) (*Server, *httptest.Server, *http.Client) {
	t.Helper()
	if logWriter == nil {
		logWriter = io.Discard
	}
	cfg := testConfig()
	api, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}),
		Logger:  slog.New(slog.NewTextHandler(logWriter, nil)),
		Version: "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	api.bridge = bridge
	api.session = newSessionResolver(bridge)
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)
	t.Cleanup(api.Close)
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	return api, srv, client
}

func decodeJSONMap(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	defer resp.Body.Close()
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	return payload
}

func TestLyricsGet(t *testing.T) {
	const uri = "spotify:track:abc123"
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			if op != "lyrics" || len(params) != 1 || params["uri"] != uri {
				t.Fatalf("unexpected bridge call op=%q params=%v", op, params)
			}
			return map[string]any{
				"uri":       uri,
				"available": true,
				"synced":    true,
				"lines": []map[string]any{
					{"startTimeMs": 0, "text": "Synthetic line one"},
					{"startTimeMs": 4200, "text": "Synthetic line two"},
				},
			}, nil
		},
	}
	_, srv, client := newLyricsTestServer(t, bridge, nil)

	anonymous := newClient()
	resp := request(t, anonymous, http.MethodGet, srv.URL+"/api/lyrics?uri="+uri, "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET = %d, want 401", resp.StatusCode)
	}
	if len(bridge.recordedCalls()) != 0 {
		t.Fatal("unauthenticated request reached the bridge")
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/lyrics?uri="+uri, "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET = %d, want 200", resp.StatusCode)
	}
	payload := decodeJSONMap(t, resp)
	if len(payload) != 4 || payload["uri"] != uri || payload["available"] != true || payload["synced"] != true {
		t.Fatalf("payload = %v, want exact uri/available/synced/lines shape", payload)
	}
	if _, ok := payload["reason"]; ok {
		t.Fatalf("available payload exposed reason: %v", payload)
	}
	lines, ok := payload["lines"].([]any)
	if !ok || len(lines) != 2 {
		t.Fatalf("lines = %#v, want two lines", payload["lines"])
	}
	first := lines[0].(map[string]any)
	second := lines[1].(map[string]any)
	if first["startTimeMs"] != float64(0) || first["text"] != "Synthetic line one" {
		t.Fatalf("first line = %v", first)
	}
	if second["startTimeMs"] != float64(4200) || second["text"] != "Synthetic line two" {
		t.Fatalf("second line = %v", second)
	}
	calls := bridge.recordedCalls()
	if len(calls) != 1 || calls[0].op != "lyrics" || calls[0].params["uri"] != uri {
		t.Fatalf("bridge calls = %+v", calls)
	}
}

func TestLyricsGetPlainAndUnavailableStates(t *testing.T) {
	const uri = "spotify:track:plain123"
	tests := []struct {
		name       string
		bridgeData any
		want       lyricsPayload
	}{
		{
			name: "unsynced plain text preserves blank lines and drops timing",
			bridgeData: map[string]any{
				"uri":       uri,
				"available": true,
				"synced":    false,
				"lines": []map[string]any{
					{"startTimeMs": 1234, "text": "Synthetic verse one"},
					{"startTimeMs": 0, "text": ""},
					{"startTimeMs": 0, "text": "Synthetic verse two"},
				},
			},
			want: lyricsPayload{
				URI:       uri,
				Available: true,
				Synced:    false,
				Lines: []lyricsLine{
					{StartTimeMs: 0, Text: "Synthetic verse one"},
					{StartTimeMs: 0, Text: ""},
					{StartTimeMs: 0, Text: "Synthetic verse two"},
				},
			},
		},
		{
			name: "no lyrics",
			bridgeData: map[string]any{
				"uri": uri, "available": false, "synced": false, "lines": []any{}, "reason": "no_lyrics",
			},
			want: lyricsPayload{URI: uri, Available: false, Synced: false, Lines: []lyricsLine{}, Reason: "no_lyrics"},
		},
		{
			name: "instrumental",
			bridgeData: map[string]any{
				"uri": uri, "available": false, "synced": false, "lines": []any{}, "reason": "instrumental",
			},
			want: lyricsPayload{URI: uri, Available: false, Synced: false, Lines: []lyricsLine{}, Reason: "instrumental"},
		},
		{
			name: "unsupported sync type",
			bridgeData: map[string]any{
				"uri": uri, "available": false, "synced": false, "lines": []any{}, "reason": "unsupported",
			},
			want: lyricsPayload{URI: uri, Available: false, Synced: false, Lines: []lyricsLine{}, Reason: "unsupported"},
		},
		{
			name: "unknown reason is not forwarded verbatim",
			bridgeData: map[string]any{
				"uri": uri, "available": false, "synced": false, "lines": []any{}, "reason": "provider said: secret lyric text",
			},
			want: lyricsPayload{URI: uri, Available: false, Synced: false, Lines: []lyricsLine{}, Reason: "unavailable"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			bridge := &fakeLikedBridge{
				callFunc: func(op string, params map[string]any) (any, error) {
					return tc.bridgeData, nil
				},
			}
			_, srv, client := newLyricsTestServer(t, bridge, nil)
			resp := request(t, client, http.MethodGet, srv.URL+"/api/lyrics?uri="+uri, "", nil)
			if resp.StatusCode != http.StatusOK {
				body := decodeJSONMap(t, resp)
				t.Fatalf("GET = %d, want 200 body=%v", resp.StatusCode, body)
			}
			var got lyricsPayload
			if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
				resp.Body.Close()
				t.Fatalf("decode response: %v", err)
			}
			resp.Body.Close()
			assertLyricsPayload(t, got, tc.want)
			// An unavailable or plain result must never serialize a null lines array.
			if got.Lines == nil {
				t.Fatal("lines serialized as null, want an array")
			}
		})
	}
}

func assertLyricsPayload(t *testing.T, got, want lyricsPayload) {
	t.Helper()
	if got.URI != want.URI || got.Available != want.Available || got.Synced != want.Synced || got.Reason != want.Reason {
		t.Fatalf("payload = %+v, want %+v", got, want)
	}
	if len(got.Lines) != len(want.Lines) {
		t.Fatalf("lines = %+v, want %+v", got.Lines, want.Lines)
	}
	for index := range want.Lines {
		if got.Lines[index] != want.Lines[index] {
			t.Fatalf("line %d = %+v, want %+v", index, got.Lines[index], want.Lines[index])
		}
	}
}

func TestLyricsGetValidation(t *testing.T) {
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			return map[string]any{"uri": params["uri"], "available": false, "synced": false, "lines": []any{}, "reason": "no_lyrics"}, nil
		},
	}
	_, srv, client := newLyricsTestServer(t, bridge, nil)
	valid := "spotify:track:abc123"
	paths := []string{
		"/api/lyrics",
		"/api/lyrics?uri=",
		"/api/lyrics?uri=spotify:album:abc123",
		"/api/lyrics?uri=https://evil.example/track",
		"/api/lyrics?uri=spotify:track:bad!id",
		"/api/lyrics?uri=spotify:track:" + strings.Repeat("a", 171),
		"/api/lyrics?uri=" + valid + "&uri=" + valid,
		"/api/lyrics?uri=" + valid + "&extra=1",
		"/api/lyrics?other=" + valid,
	}
	for _, path := range paths {
		resp := request(t, client, http.MethodGet, srv.URL+path, "", nil)
		body := decodeJSONMap(t, resp)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("GET %s = %d, want 400", path, resp.StatusCode)
		}
		if strings.TrimSpace(body["error"].(string)) == "" {
			t.Fatalf("GET %s error body = %v", path, body)
		}
	}
	if len(bridge.recordedCalls()) != 0 {
		t.Fatalf("invalid query reached bridge: %+v", bridge.recordedCalls())
	}
}

func TestLyricsDoesNotFakeOrLeakInvalidResponse(t *testing.T) {
	const uri = "spotify:track:abc123"
	tests := []struct {
		name       string
		result     any
		err        error
		wantStatus int
		wantRetry  string
	}{
		{
			name:       "missing available",
			result:     map[string]any{"uri": uri, "synced": true, "lines": []any{map[string]any{"startTimeMs": 0, "text": "x"}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "missing synced",
			result:     map[string]any{"uri": uri, "available": true, "lines": []any{map[string]any{"startTimeMs": 0, "text": "x"}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "wrong uri",
			result:     map[string]any{"uri": "spotify:track:other", "available": false, "synced": false, "lines": []any{}, "reason": "no_lyrics"},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "available without lines",
			result:     map[string]any{"uri": uri, "available": true, "synced": true},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "available empty lines",
			result:     map[string]any{"uri": uri, "available": true, "synced": false, "lines": []any{}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "too many lines",
			result: map[string]any{"uri": uri, "available": true, "synced": false, "lines": func() []any {
				lines := make([]any, maxLyricsLines+1)
				for index := range lines {
					lines[index] = map[string]any{"startTimeMs": 0, "text": "x"}
				}
				return lines
			}()},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "missing timestamp",
			result:     map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{map[string]any{"text": "x"}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "missing text",
			result:     map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{map[string]any{"startTimeMs": 0}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "null text",
			result:     map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{map[string]any{"startTimeMs": 0, "text": nil}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "negative timestamp",
			result:     map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{map[string]any{"startTimeMs": -1, "text": "x"}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "timestamp out of range",
			result:     map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{map[string]any{"startTimeMs": maxLyricsTimeMs + 1, "text": "x"}}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "timestamps go backwards",
			result: map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{
				map[string]any{"startTimeMs": 100, "text": "first"},
				map[string]any{"startTimeMs": 50, "text": "second"},
			}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "unavailable but marked synced",
			result:     map[string]any{"uri": uri, "available": false, "synced": true, "lines": []any{}, "reason": "no_lyrics"},
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "unavailable with lines",
			result:     map[string]any{"uri": uri, "available": false, "synced": false, "lines": []any{map[string]any{"startTimeMs": 0, "text": "secret marker"}}, "reason": "no_lyrics"},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "synced all blank",
			result: map[string]any{"uri": uri, "available": true, "synced": true, "lines": []any{
				map[string]any{"startTimeMs": 0, "text": " \u200b "},
			}},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "unsynced all blank",
			result: map[string]any{"uri": uri, "available": true, "synced": false, "lines": []any{
				map[string]any{"startTimeMs": 0, "text": ""},
			}},
			wantStatus: http.StatusBadGateway,
		},
		{name: "bridge unavailable", err: errBridgeUnavailable, wantStatus: http.StatusServiceUnavailable},
		{name: "rate limited", err: &bridgeHTTPError{Status: http.StatusTooManyRequests, RetryAfter: "7"}, wantStatus: http.StatusTooManyRequests, wantRetry: "7"},
		{name: "bridge timeout", err: context.DeadlineExceeded, wantStatus: http.StatusGatewayTimeout},
		{name: "upstream failure", err: &bridgeHTTPError{Status: http.StatusInternalServerError, Message: "secret marker"}, wantStatus: http.StatusBadGateway},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result, callErr := tc.result, tc.err
			bridge := &fakeLikedBridge{
				callFunc: func(op string, params map[string]any) (any, error) {
					return result, callErr
				},
			}
			_, srv, client := newLyricsTestServer(t, bridge, nil)
			resp := request(t, client, http.MethodGet, srv.URL+"/api/lyrics?uri="+uri, "", nil)
			body := decodeJSONMap(t, resp)
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d body=%v", resp.StatusCode, tc.wantStatus, body)
			}
			if tc.wantRetry != "" && resp.Header.Get("Retry-After") != tc.wantRetry {
				t.Fatalf("Retry-After = %q, want %q", resp.Header.Get("Retry-After"), tc.wantRetry)
			}
			for _, key := range []string{"lines", "synced", "reason", "text"} {
				if _, ok := body[key]; ok {
					t.Fatalf("error response exposed %q: %v", key, body)
				}
			}
		})
	}
}

func TestLyricsHandlerDoesNotLogOrStoreLyricText(t *testing.T) {
	const uri = "spotify:track:abc123"
	const marker = "SYNTHETIC_PRIVATE_LYRIC_MARKER"
	for _, test := range []struct {
		name   string
		result any
	}{
		{
			name: "success",
			result: map[string]any{
				"uri": uri, "available": true, "synced": true,
				"lines": []any{map[string]any{"startTimeMs": 0, "text": marker}},
			},
		},
		{
			name: "invalid response with text",
			result: map[string]any{
				"uri": uri, "available": false, "synced": false,
				"lines": []any{map[string]any{"startTimeMs": 0, "text": marker}}, "reason": "no_lyrics",
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			var logs bytes.Buffer
			result := test.result
			bridge := &fakeLikedBridge{
				callFunc: func(op string, params map[string]any) (any, error) {
					return result, nil
				},
			}
			_, srv, client := newLyricsTestServer(t, bridge, &logs)
			resp := request(t, client, http.MethodGet, srv.URL+"/api/lyrics?uri="+uri, "", nil)
			raw, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil {
				t.Fatal(err)
			}
			if test.name == "success" && (!strings.Contains(string(raw), marker)) {
				t.Fatalf("success response did not include normalized text: %s", raw)
			}
			if strings.Contains(logs.String(), marker) {
				t.Fatalf("logs contained lyric text: %s", logs.String())
			}
			if strings.Contains(logs.String(), uri) && test.name == "success" {
				t.Fatalf("success logs contained track uri noise: %s", logs.String())
			}
		})
	}
}

func TestLyricsMissingBridgeAndMockFixtures(t *testing.T) {
	api, srv, client := newLyricsTestServer(t, nil, nil)
	api.bridge = nil
	resp := request(t, client, http.MethodGet, srv.URL+"/api/lyrics?uri=spotify:track:abc123", "", nil)
	body := decodeJSONMap(t, resp)
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("missing bridge GET = %d, want 503 body=%v", resp.StatusCode, body)
	}

	mock := newMockBridge()
	var synced lyricsPayload
	if err := mock.call(context.Background(), "lyrics", map[string]any{"uri": "spotify:track:0000000000000000000001"}, &synced); err != nil {
		t.Fatal(err)
	}
	if !synced.Available || !synced.Synced || len(synced.Lines) < 2 || synced.Lines[0].StartTimeMs != 0 {
		t.Fatalf("mock synced fixture = %+v", synced)
	}
	var plain lyricsPayload
	if err := mock.call(context.Background(), "lyrics", map[string]any{"uri": "spotify:track:0000000000000000000002"}, &plain); err != nil {
		t.Fatal(err)
	}
	if !plain.Available || plain.Synced || len(plain.Lines) != 3 {
		t.Fatalf("mock plain fixture = %+v", plain)
	}
	var instrumental lyricsPayload
	if err := mock.call(context.Background(), "lyrics", map[string]any{"uri": "spotify:track:0000000000000000000003"}, &instrumental); err != nil {
		t.Fatal(err)
	}
	if instrumental.Available || instrumental.Reason != "instrumental" || instrumental.Lines == nil || len(instrumental.Lines) != 0 {
		t.Fatalf("mock unavailable fixture = %+v", instrumental)
	}
}
