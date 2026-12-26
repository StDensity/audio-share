package control

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"audiostream/internal/provider"
)

type bridgeCall struct {
	op     string
	params map[string]any
}

type fakeLikedBridge struct {
	mu       sync.Mutex
	calls    []bridgeCall
	callFunc func(op string, params map[string]any) (any, error)
}

func (f *fakeLikedBridge) call(ctx context.Context, op string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	fields, _ := params.(map[string]any)
	copied := make(map[string]any, len(fields))
	for key, value := range fields {
		copied[key] = value
	}
	f.mu.Lock()
	f.calls = append(f.calls, bridgeCall{op: op, params: copied})
	f.mu.Unlock()
	if f.callFunc == nil {
		return &bridgeHTTPError{Status: http.StatusServiceUnavailable, Message: "no fake handler"}
	}
	result, err := f.callFunc(op, copied)
	if err != nil {
		return err
	}
	return assign(out, result)
}

func (f *fakeLikedBridge) status(context.Context) (bridgeStatus, error) {
	return bridgeStatus{ExtensionConnected: true}, nil
}

func (f *fakeLikedBridge) recordedCalls() []bridgeCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]bridgeCall(nil), f.calls...)
}

func newTrackLikedTestServer(t *testing.T, bridge bridgeAPI, mutate ...func(*Config)) (*httptest.Server, *http.Client) {
	t.Helper()
	cfg := testConfig()
	for _, fn := range mutate {
		fn(cfg)
	}
	api, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}),
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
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
	return srv, client
}

func decodeTrackLikedPayload(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	defer resp.Body.Close()
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	return payload
}

func TestTrackLikedGet(t *testing.T) {
	const uri = "spotify:track:abc123"
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			if op != "trackLiked" || params["uri"] != uri {
				t.Fatalf("unexpected bridge call op=%q params=%v", op, params)
			}
			return map[string]any{"uri": uri, "liked": true}, nil
		},
	}
	srv, client := newTrackLikedTestServer(t, bridge)

	anonymous := newClient()
	resp := request(t, anonymous, http.MethodGet, srv.URL+"/api/track/liked?uri="+uri, "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET = %d, want 401", resp.StatusCode)
	}
	if len(bridge.recordedCalls()) != 0 {
		t.Fatal("unauthenticated request reached the bridge")
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/track/liked?uri="+uri, "", nil)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("GET = %d, want 200", resp.StatusCode)
	}
	payload := decodeTrackLikedPayload(t, resp)
	if len(payload) != 2 || payload["uri"] != uri || payload["liked"] != true {
		t.Fatalf("payload = %v, want exact uri/liked shape", payload)
	}
	calls := bridge.recordedCalls()
	if len(calls) != 1 || calls[0].op != "trackLiked" || calls[0].params["uri"] != uri {
		t.Fatalf("bridge calls = %+v", calls)
	}
}

func TestTrackLikedGetValidation(t *testing.T) {
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			return map[string]any{"uri": params["uri"], "liked": false}, nil
		},
	}
	srv, client := newTrackLikedTestServer(t, bridge)
	valid := "spotify:track:abc123"
	paths := []string{
		"/api/track/liked",
		"/api/track/liked?uri=",
		"/api/track/liked?uri=spotify:album:abc123",
		"/api/track/liked?uri=https://evil.example/track",
		"/api/track/liked?uri=spotify:track:bad!id",
		"/api/track/liked?uri=spotify:track:" + strings.Repeat("a", 171),
		"/api/track/liked?uri=" + valid + "&uri=" + valid,
		"/api/track/liked?uri=" + valid + "&extra=1",
		"/api/track/liked?other=" + valid,
	}
	for _, path := range paths {
		resp := request(t, client, http.MethodGet, srv.URL+path, "", nil)
		body := decodeTrackLikedPayload(t, resp)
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

func TestTrackLikedGetDoesNotFakeConfirmation(t *testing.T) {
	const uri = "spotify:track:abc123"
	tests := []struct {
		name       string
		result     any
		err        error
		wantStatus int
		wantRetry  string
	}{
		{name: "missing liked", result: map[string]any{"uri": uri}, wantStatus: http.StatusBadGateway},
		{name: "wrong uri", result: map[string]any{"uri": "spotify:track:other", "liked": true}, wantStatus: http.StatusBadGateway},
		{name: "null liked", result: map[string]any{"uri": uri, "liked": nil}, wantStatus: http.StatusBadGateway},
		{name: "bridge unavailable", err: errBridgeUnavailable, wantStatus: http.StatusServiceUnavailable},
		{name: "rate limited", err: &bridgeHTTPError{Status: http.StatusTooManyRequests, RetryAfter: "7"}, wantStatus: http.StatusTooManyRequests, wantRetry: "7"},
		{name: "bridge timeout", err: context.DeadlineExceeded, wantStatus: http.StatusGatewayTimeout},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result, callErr := tc.result, tc.err
			bridge := &fakeLikedBridge{
				callFunc: func(op string, params map[string]any) (any, error) {
					return result, callErr
				},
			}
			srv, client := newTrackLikedTestServer(t, bridge)
			resp := request(t, client, http.MethodGet, srv.URL+"/api/track/liked?uri="+uri, "", nil)
			body := decodeTrackLikedPayload(t, resp)
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d body=%v", resp.StatusCode, tc.wantStatus, body)
			}
			if tc.wantRetry != "" && resp.Header.Get("Retry-After") != tc.wantRetry {
				t.Fatalf("Retry-After = %q, want %q", resp.Header.Get("Retry-After"), tc.wantRetry)
			}
			if _, ok := body["liked"]; ok {
				t.Fatalf("error response exposed liked: %v", body)
			}
		})
	}
}

func TestTrackLikedSet(t *testing.T) {
	const uri = "spotify:track:abc123"
	state := false
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			if op != "setTrackLiked" || params["uri"] != uri {
				t.Fatalf("unexpected bridge call op=%q params=%v", op, params)
			}
			liked, ok := params["liked"].(bool)
			if !ok {
				t.Fatalf("liked param = %#v, want bool", params["liked"])
			}
			state = liked
			return map[string]any{"uri": uri, "liked": state}, nil
		},
	}
	srv, client := newTrackLikedTestServer(t, bridge)
	csrf := csrfFor(t, client, srv.URL)
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}

	anonymous := newClient()
	resp := request(t, anonymous, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":true}`,
		map[string]string{"Content-Type": "application/json", "Origin": srv.URL, "X-Control-CSRF": "x"})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST = %d, want 401", resp.StatusCode)
	}

	missingCSRF := request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":true}`,
		map[string]string{"Content-Type": "application/json", "Origin": srv.URL})
	missingCSRF.Body.Close()
	if missingCSRF.StatusCode != http.StatusForbidden {
		t.Fatalf("POST without CSRF = %d, want 403", missingCSRF.StatusCode)
	}

	crossOrigin := request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":true}`,
		map[string]string{"Content-Type": "application/json", "Origin": "https://evil.example", "X-Control-CSRF": csrf})
	crossOrigin.Body.Close()
	if crossOrigin.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin POST = %d, want 403", crossOrigin.StatusCode)
	}

	noOrigin := request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":true}`,
		map[string]string{"Content-Type": "application/json", "X-Control-CSRF": csrf})
	noOrigin.Body.Close()
	if noOrigin.StatusCode != http.StatusForbidden {
		t.Fatalf("POST without Origin/Sec-Fetch-Site = %d, want 403", noOrigin.StatusCode)
	}
	if len(bridge.recordedCalls()) != 0 {
		t.Fatal("rejected POST reached the bridge")
	}

	for _, target := range []bool{true, true, false, false} {
		body := `{"uri":"` + uri + `","liked":` + map[bool]string{true: "true", false: "false"}[target] + `}`
		resp := request(t, client, http.MethodPost, srv.URL+"/api/track/liked", body, headers)
		payload := decodeTrackLikedPayload(t, resp)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST liked=%v = %d, want 200 body=%v", target, resp.StatusCode, payload)
		}
		if len(payload) != 2 || payload["uri"] != uri || payload["liked"] != target {
			t.Fatalf("POST liked=%v payload=%v, want exact confirmed state", target, payload)
		}
	}
	calls := bridge.recordedCalls()
	if len(calls) != 4 {
		t.Fatalf("bridge calls = %d, want 4 explicit state calls", len(calls))
	}
	wantStates := []bool{true, true, false, false}
	for i, call := range calls {
		if call.op != "setTrackLiked" || call.params["uri"] != uri || call.params["liked"] != wantStates[i] {
			t.Fatalf("call %d = %+v, want explicit liked=%v", i, call, wantStates[i])
		}
	}
}

func TestTrackLikedSetValidation(t *testing.T) {
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			return map[string]any{"uri": params["uri"], "liked": params["liked"]}, nil
		},
	}
	srv, client := newTrackLikedTestServer(t, bridge)
	csrf := csrfFor(t, client, srv.URL)
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}
	uri := "spotify:track:abc123"
	bodies := []string{
		``,
		`{"uri":"` + uri + `"}`,
		`{"uri":"` + uri + `","liked":null}`,
		`{"uri":"` + uri + `","liked":"true"}`,
		`{"uri":"` + uri + `","liked":1}`,
		`{"liked":true}`,
		`{"uri":"spotify:album:abc123","liked":true}`,
		`{"uri":"https://evil.example/track","liked":true}`,
		`{"uri":"spotify:track:bad!id","liked":true}`,
		`{"uri":"spotify:track:` + strings.Repeat("a", 171) + `","liked":true}`,
		`{"uri":"` + uri + `","liked":true,"extra":1}`,
		`{"uri":"` + uri + `","liked":true} {"extra":1}`,
		`{"uri":"` + uri + `","liked":true`,
		`[]`,
	}
	for _, body := range bodies {
		resp := request(t, client, http.MethodPost, srv.URL+"/api/track/liked", body, headers)
		payload := decodeTrackLikedPayload(t, resp)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST %q = %d, want 400 body=%v", body, resp.StatusCode, payload)
		}
	}
	if len(bridge.recordedCalls()) != 0 {
		t.Fatalf("invalid body reached bridge: %+v", bridge.recordedCalls())
	}
}

func TestTrackLikedSetDoesNotFakeConfirmation(t *testing.T) {
	const uri = "spotify:track:abc123"
	tests := []struct {
		name       string
		result     any
		err        error
		wantStatus int
	}{
		{name: "unliked instead of liked", result: map[string]any{"uri": uri, "liked": false}, wantStatus: http.StatusBadGateway},
		{name: "liked instead of unliked", result: map[string]any{"uri": uri, "liked": true}, wantStatus: http.StatusBadGateway},
		{name: "missing liked", result: map[string]any{"uri": uri}, wantStatus: http.StatusBadGateway},
		{name: "wrong uri", result: map[string]any{"uri": "spotify:track:other", "liked": true}, wantStatus: http.StatusBadGateway},
		{name: "bridge conflict", err: &bridgeHTTPError{Status: http.StatusConflict}, wantStatus: http.StatusConflict},
		{name: "bridge unavailable", err: errBridgeUnavailable, wantStatus: http.StatusServiceUnavailable},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result, callErr := tc.result, tc.err
			desired := tc.name != "liked instead of unliked"
			bridge := &fakeLikedBridge{
				callFunc: func(op string, params map[string]any) (any, error) {
					return result, callErr
				},
			}
			srv, client := newTrackLikedTestServer(t, bridge)
			csrf := csrfFor(t, client, srv.URL)
			body := `{"uri":"` + uri + `","liked":` + map[bool]string{true: "true", false: "false"}[desired] + `}`
			resp := request(t, client, http.MethodPost, srv.URL+"/api/track/liked", body, map[string]string{
				"Content-Type":   "application/json",
				"Origin":         srv.URL,
				"X-Control-CSRF": csrf,
			})
			payload := decodeTrackLikedPayload(t, resp)
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d body=%v", resp.StatusCode, tc.wantStatus, payload)
			}
			if _, ok := payload["liked"]; ok {
				t.Fatalf("error response exposed liked: %v", payload)
			}
		})
	}
}

func TestTrackLikedRateLimits(t *testing.T) {
	const uri = "spotify:track:abc123"
	bridge := &fakeLikedBridge{
		callFunc: func(op string, params map[string]any) (any, error) {
			if op == "setTrackLiked" {
				return map[string]any{"uri": uri, "liked": params["liked"]}, nil
			}
			return map[string]any{"uri": uri, "liked": true}, nil
		},
	}
	srv, client := newTrackLikedTestServer(t, bridge, func(cfg *Config) {
		cfg.DiscoveryLimit = 1
		cfg.MutationLimit = 1
	})

	resp := request(t, client, http.MethodGet, srv.URL+"/api/track/liked?uri="+uri, "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first GET = %d, want 200", resp.StatusCode)
	}
	resp = request(t, client, http.MethodGet, srv.URL+"/api/track/liked?uri="+uri, "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") != "2" {
		t.Fatalf("second GET = %d Retry-After=%q, want 429/2", resp.StatusCode, resp.Header.Get("Retry-After"))
	}

	csrf := csrfFor(t, client, srv.URL)
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}
	resp = request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":true}`, headers)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first POST = %d, want 200", resp.StatusCode)
	}
	resp = request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":false}`, headers)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second POST = %d, want 429", resp.StatusCode)
	}
	if calls := bridge.recordedCalls(); len(calls) != 2 {
		t.Fatalf("bridge calls = %d, want only the two allowed requests", len(calls))
	}
}

func TestTrackLikedWithoutBridge(t *testing.T) {
	srv, _, _ := newTestServerWith(t, func(cfg *Config) {
		cfg.Provider = ProviderMPRIS
	})
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	const uri = "spotify:track:abc123"

	resp := request(t, client, http.MethodGet, srv.URL+"/api/track/liked?uri="+uri, "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("GET without bridge = %d, want 503", resp.StatusCode)
	}
	resp = request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"`+uri+`","liked":true}`,
		map[string]string{
			"Content-Type":   "application/json",
			"Origin":         srv.URL,
			"X-Control-CSRF": csrf,
		})
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("POST without bridge = %d, want 503", resp.StatusCode)
	}
}

func TestTrackLikedMockBridgeRoundTrip(t *testing.T) {
	srv, client := newDiscoveryServer(t)
	csrf := csrfFor(t, client, srv.URL)
	const uri = "spotify:track:0000000000000000000001"
	headers := map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	}

	var state trackLikedPayload
	resp := getDiscoveryJSON(t, client, srv.URL+"/api/track/liked?uri="+uri, &state)
	if resp.StatusCode != http.StatusOK || state.URI != uri || !state.Liked {
		t.Fatalf("initial GET = %d state=%+v, want liked true", resp.StatusCode, state)
	}

	for _, target := range []bool{false, false, true} {
		body := `{"uri":"` + uri + `","liked":` + map[bool]string{true: "true", false: "false"}[target] + `}`
		resp := request(t, client, http.MethodPost, srv.URL+"/api/track/liked", body, headers)
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			t.Fatalf("POST liked=%v = %d, want 200", target, resp.StatusCode)
		}
		payload := decodeTrackLikedPayload(t, resp)
		if payload["uri"] != uri || payload["liked"] != target {
			t.Fatalf("POST liked=%v payload=%v", target, payload)
		}
		var got trackLikedPayload
		resp = getDiscoveryJSON(t, client, srv.URL+"/api/track/liked?uri="+uri, &got)
		if resp.StatusCode != http.StatusOK || got.URI != uri || got.Liked != target {
			t.Fatalf("GET after liked=%v = %d state=%+v", target, resp.StatusCode, got)
		}
	}

	resp = request(t, client, http.MethodGet, srv.URL+"/api/track/liked?uri=spotify:track:missing", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("GET unknown track = %d, want 409", resp.StatusCode)
	}
	resp = request(t, client, http.MethodPost, srv.URL+"/api/track/liked",
		`{"uri":"spotify:track:missing","liked":true}`, headers)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("POST unknown track = %d, want 409", resp.StatusCode)
	}
}
