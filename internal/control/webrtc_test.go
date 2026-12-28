package control

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/rtp"
	pion "github.com/pion/webrtc/v4"

	"audiostream/internal/provider"
	rtc "audiostream/internal/webrtc"
)

func freeUDPPort(t *testing.T) int {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("reserve UDP port: %v", err)
	}
	port := conn.LocalAddr().(*net.UDPAddr).Port
	_ = conn.Close()
	return port
}

func newWebRTCServer(t *testing.T, mutate func(*Config), streams http.Handler) (*httptest.Server, *provider.Mock, *Config, *Server) {
	t.Helper()
	cfg := testConfig()
	cfg.Env = "development"
	cfg.FFmpegPath = "ffmpeg"
	cfg.ListenerGrace = 5 * time.Second
	cfg.ListenerRecoveryWindow = 30 * time.Second
	cfg.WebRTC = rtc.Config{
		Enabled:      true,
		BindIP:       "127.0.0.1",
		AdvertiseIP:  "127.0.0.1",
		UDPPort:      freeUDPPort(t),
		TestLoopback: true,
		IdleTimeout:  2 * time.Second,
	}
	if mutate != nil {
		mutate(cfg)
	}
	mock := provider.NewMock()
	if streams == nil {
		streams = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "audio/ogg; codecs=opus")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("OggS"))
		})
	}
	api, err := New(Deps{
		Config:   cfg,
		Provider: mock,
		Streams:  streams,
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Version:  "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)
	t.Cleanup(api.Close)
	return srv, mock, cfg, api
}

func webrtcLoginClaim(t *testing.T, srv *httptest.Server) (*http.Client, string, claimResponse) {
	t.Helper()
	client := newClient()
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	status, claimed, raw := claim(t, client, srv.URL, csrf, "listener-webrtc-0001", true, 0)
	if status != http.StatusOK || claimed.LeaseID == "" || claimed.Generation == 0 {
		t.Fatalf("claim = %d %s", status, raw)
	}
	return client, csrf, claimed
}

func postOffer(t *testing.T, client *http.Client, baseURL, csrf, lease string, generation uint64, sdp string, mutateHeaders func(map[string]string)) (int, []byte) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"type": "offer", "sdp": sdp})
	headers := map[string]string{
		"Content-Type":          "application/json",
		"Origin":                baseURL,
		"X-Control-CSRF":        csrf,
		"X-Listener-Lease":      lease,
		"X-Listener-Generation": "0",
	}
	if generation > 0 {
		headers["X-Listener-Generation"] = jsonNumber(generation)
	}
	if mutateHeaders != nil {
		mutateHeaders(headers)
	}
	resp := request(t, client, http.MethodPost, baseURL+"/api/webrtc/offer", string(body), headers)
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func jsonNumber(v uint64) string {
	return strconv.FormatUint(v, 10)
}

func decodeAnswer(t *testing.T, raw []byte) string {
	t.Helper()
	var ans struct {
		Type string `json:"type"`
		SDP  string `json:"sdp"`
	}
	if err := json.Unmarshal(raw, &ans); err != nil || ans.Type != "answer" || ans.SDP == "" {
		t.Fatalf("answer = %s (%v)", raw, err)
	}
	return ans.SDP
}

func listenerSnapshot(t *testing.T, client *http.Client, baseURL string) apiState {
	t.Helper()
	resp := request(t, client, http.MethodGet, baseURL+"/api/state", "", nil)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("GET /api/state = %d", resp.StatusCode)
	}
	return decodeState(t, resp)
}

func waitForCondition(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for %s", timeout, what)
}

type loopbackPeer struct {
	pc       *pion.PeerConnection
	offer    string
	trackCh  chan *pion.TrackRemote
	stateCh  chan pion.PeerConnectionState
	closeOne sync.Once
}

func newLoopbackPeer(t *testing.T) *loopbackPeer {
	t.Helper()
	var se pion.SettingEngine
	se.SetNetworkTypes([]pion.NetworkType{pion.NetworkTypeUDP4})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetIncludeLoopbackCandidate(true)
	se.SetIPFilter(func(ip net.IP) bool {
		v4 := ip.To4()
		return v4 != nil && v4[0] == 127
	})
	api := pion.NewAPI(pion.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	p := &loopbackPeer{
		pc:      pc,
		trackCh: make(chan *pion.TrackRemote, 1),
		stateCh: make(chan pion.PeerConnectionState, 16),
	}
	pc.OnTrack(func(track *pion.TrackRemote, _ *pion.RTPReceiver) {
		select {
		case p.trackCh <- track:
		default:
		}
	})
	pc.OnConnectionStateChange(func(state pion.PeerConnectionState) {
		select {
		case p.stateCh <- state:
		default:
		}
	})
	if _, err := pc.AddTransceiverFromKind(pion.RTPCodecTypeAudio, pion.RTPTransceiverInit{
		Direction: pion.RTPTransceiverDirectionRecvonly,
	}); err != nil {
		t.Fatal(err)
	}
	gather := pion.GatheringCompletePromise(pc)
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gather:
	case <-time.After(5 * time.Second):
		t.Fatal("client ICE gathering timed out")
	}
	p.offer = pc.LocalDescription().SDP
	if !strings.Contains(p.offer, "127.0.0.1") {
		t.Fatalf("client offer has no loopback candidate:\n%s", p.offer)
	}
	t.Cleanup(p.close)
	return p
}

func (p *loopbackPeer) close() {
	p.closeOne.Do(func() { _ = p.pc.Close() })
}

func (p *loopbackPeer) applyAnswer(t *testing.T, sdp string) {
	t.Helper()
	if err := p.pc.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: sdp}); err != nil {
		t.Fatalf("SetRemoteDescription(answer): %v", err)
	}
}

func (p *loopbackPeer) waitConnected(t *testing.T, timeout time.Duration) {
	t.Helper()
	deadline := time.After(timeout)
	for {
		if p.pc.ConnectionState() == pion.PeerConnectionStateConnected {
			return
		}
		select {
		case state := <-p.stateCh:
			if state == pion.PeerConnectionStateConnected {
				return
			}
		case <-deadline:
			t.Fatalf("client did not connect; state=%s", p.pc.ConnectionState())
		}
	}
}

func occupyUDPPort(t *testing.T) int {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("occupy UDP port: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn.LocalAddr().(*net.UDPAddr).Port
}

func TestWebRTCAutoBindBusyKeepsHTTP(t *testing.T) {
	port := occupyUDPPort(t)
	cfg := testConfig()
	cfg.Env = "development"
	cfg.FFmpegPath = "ffmpeg"
	cfg.WebRTC = rtc.Config{
		Enabled:      true,
		Auto:         true,
		BindIP:       "127.0.0.1",
		AdvertiseIP:  "127.0.0.1",
		UDPPort:      port,
		TestLoopback: true,
		IdleTimeout:  time.Second,
	}
	mock := provider.NewMock()
	api, err := New(Deps{
		Config:   cfg,
		Provider: mock,
		Streams:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Auto WebRTC bind failure must not fail server startup: %v", err)
	}
	t.Cleanup(api.Close)
	if api.rtc.Enabled() {
		t.Fatal("Auto WebRTC should be disabled after UDP bind failure")
	}
	if cfg.WebRTC.Enabled || cfg.WebRTCSkipReason == "" {
		t.Fatalf("Auto fallback config = %+v / %q", cfg.WebRTC, cfg.WebRTCSkipReason)
	}
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(srv.Close)
	resp, err := http.Get(srv.URL + "/login")
	if err != nil {
		t.Fatalf("HTTP fallback request: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HTTP fallback status = %d, want 200", resp.StatusCode)
	}
}

func TestWebRTCStrictBindBusyFailsStartup(t *testing.T) {
	port := occupyUDPPort(t)
	cfg := testConfig()
	cfg.Env = "development"
	cfg.FFmpegPath = "ffmpeg"
	cfg.WebRTC = rtc.Config{
		Enabled:      true,
		BindIP:       "127.0.0.1",
		AdvertiseIP:  "127.0.0.1",
		UDPPort:      port,
		TestLoopback: true,
		IdleTimeout:  time.Second,
	}
	_, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Version:  "test",
	})
	if err == nil || !rtc.IsBindError(err) || !strings.Contains(err.Error(), "bind UDP") {
		t.Fatalf("strict WebRTC bind error = %v, want bind failure", err)
	}
}

func TestWebRTCAutoBindSuccess(t *testing.T) {
	cfg := testConfig()
	cfg.Env = "development"
	cfg.FFmpegPath = "ffmpeg"
	cfg.WebRTC = rtc.Config{
		Enabled:      true,
		Auto:         true,
		BindIP:       "127.0.0.1",
		AdvertiseIP:  "127.0.0.1",
		UDPPort:      freeUDPPort(t),
		TestLoopback: true,
		IdleTimeout:  time.Second,
	}
	api, err := New(Deps{
		Config:   cfg,
		Provider: provider.NewMock(),
		Streams:  http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }),
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Auto WebRTC bind: %v", err)
	}
	t.Cleanup(api.Close)
	if !api.rtc.Enabled() {
		t.Fatalf("Auto WebRTC did not enable: %q", cfg.WebRTCSkipReason)
	}
}

func TestWebRTCAutoBridgeAnswerAdvertisesOnlyHost(t *testing.T) {
	bind, reason := detectUniquePrivateIPv4()
	if bind == "" {
		t.Skip(reason)
	}
	const host = "100.64.10.20"
	srv, _, cfg, _ := newWebRTCServer(t, func(c *Config) {
		c.WebRTC.Auto = true
		c.WebRTC.TestLoopback = false
		c.WebRTC.BindIP = bind
		c.WebRTC.AdvertiseIP = host
	}, nil)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)
	defer peer.close()
	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, mdnsOnlyOffer(peer.offer), nil)
	if code != http.StatusOK {
		t.Fatalf("bridge offer = %d %s", code, raw)
	}
	answer := decodeAnswer(t, raw)
	if strings.Contains(answer, bind) || !strings.Contains(answer, " "+host+" "+strconv.Itoa(cfg.WebRTC.UDPPort)+" typ host") {
		t.Fatal("expected only the advertised host address and UDP port in the ICE answer")
	}
}

func TestWebRTCStatusAndDisabledOffer(t *testing.T) {
	srv, _, _ := newTestServer(t)
	client := newClient()

	resp := request(t, client, http.MethodGet, srv.URL+"/api/webrtc/status", "", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", resp.StatusCode)
	}

	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	resp = request(t, client, http.MethodGet, srv.URL+"/api/webrtc/status", "", nil)
	var st struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || st.Enabled {
		t.Fatalf("disabled status = %d %+v, want enabled=false", resp.StatusCode, st)
	}

	_, claimed, _ := claim(t, client, srv.URL, csrf, "listener-webrtc-0001", true, 0)
	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, "not-sdp", nil)
	if code != http.StatusServiceUnavailable || !strings.Contains(string(raw), "webrtc disabled") {
		t.Fatalf("disabled offer = %d %s, want 503", code, raw)
	}
}

func TestWebRTCOfferAuthCSRFOriginAndLease(t *testing.T) {
	srv, _, _, _ := newWebRTCServer(t, nil, nil)
	client := newClient()
	peer := newLoopbackPeer(t)

	code, _ := postOffer(t, client, srv.URL, "", "", 0, peer.offer, nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("unauth offer = %d, want 401", code)
	}
	login(t, client, srv.URL, "test-control-token-123456")
	csrf := csrfFor(t, client, srv.URL)
	resp := request(t, client, http.MethodGet, srv.URL+"/api/webrtc/status", "", nil)
	var enabledStatus struct {
		Enabled bool `json:"enabled"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&enabledStatus)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !enabledStatus.Enabled {
		t.Fatalf("enabled status = %d %+v, want enabled=true", resp.StatusCode, enabledStatus)
	}

	code, _ = postOffer(t, client, srv.URL, "wrong-csrf", "", 0, peer.offer, nil)
	if code != http.StatusForbidden {
		t.Fatalf("bad csrf offer = %d, want 403", code)
	}
	code, _ = postOffer(t, client, srv.URL, csrf, "", 0, peer.offer, func(h map[string]string) {
		h["Origin"] = "https://evil.example"
	})
	if code != http.StatusForbidden {
		t.Fatalf("bad origin offer = %d, want 403", code)
	}
	code, raw := postOffer(t, client, srv.URL, csrf, "", 0, peer.offer, nil)
	if code != http.StatusConflict || !strings.Contains(string(raw), "listener required") {
		t.Fatalf("missing lease offer = %d %s, want 409", code, raw)
	}

	_, claimed, _ := claim(t, client, srv.URL, csrf, "listener-webrtc-0001", true, 0)
	code, raw = postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation+99, "not-sdp", nil)
	if code != http.StatusConflict || !strings.Contains(string(raw), "listener superseded") {
		t.Fatalf("stale lease offer = %d %s, want 409", code, raw)
	}
	if state := listenerSnapshot(t, client, srv.URL); state.Listener.Held {
		t.Fatal("stale offer attached the listener")
	}

	// A malicious SDP pointing at a public address is rejected before ICE and
	// never attaches the lease.
	bad := strings.ReplaceAll(peer.offer, "127.0.0.1", "8.8.8.8")
	code, raw = postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, bad, nil)
	if code != http.StatusBadRequest || !strings.Contains(string(raw), "invalid offer") {
		t.Fatalf("disallowed candidate offer = %d %s, want 400", code, raw)
	}
	if state := listenerSnapshot(t, client, srv.URL); state.Listener.Held {
		t.Fatal("rejected offer attached the listener")
	}
}

func TestWebRTCOfferRejectsTrailingJSON(t *testing.T) {
	srv, _, _, _ := newWebRTCServer(t, nil, nil)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)
	body, _ := json.Marshal(map[string]string{"type": "offer", "sdp": peer.offer})
	body = append(body, []byte(`{"extra":true}`)...)
	resp := request(t, client, http.MethodPost, srv.URL+"/api/webrtc/offer", string(body), map[string]string{
		"Content-Type":          "application/json",
		"Origin":                srv.URL,
		"X-Control-CSRF":        csrf,
		"X-Listener-Lease":      claimed.LeaseID,
		"X-Listener-Generation": jsonNumber(claimed.Generation),
	})
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(raw), "invalid JSON body") {
		t.Fatalf("trailing JSON offer = %d %s, want 400", resp.StatusCode, raw)
	}
	if state := listenerSnapshot(t, client, srv.URL); state.Listener.Held {
		t.Fatal("trailing JSON offer attached the listener")
	}
}

func webRTCPrepareInterrupted(t *testing.T, srv *httptest.Server, client *http.Client, csrf string, claimed claimResponse, mock *provider.Mock) {
	t.Helper()
	playBody := `{"intent":{"version":1,"source":"user"}}`
	resp := request(t, client, http.MethodPost, srv.URL+"/api/play", playBody, map[string]string{
		"Content-Type":          "application/json",
		"Origin":                srv.URL,
		"X-Control-CSRF":        csrf,
		"X-Listener-Lease":      claimed.LeaseID,
		"X-Listener-Generation": jsonNumber(claimed.Generation),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("play intent = %d, want 200", resp.StatusCode)
	}
	streamResp, err := client.Get(srv.URL + claimed.StreamPath)
	if err != nil {
		t.Fatalf("GET stream: %v", err)
	}
	_, _ = io.Copy(io.Discard, streamResp.Body)
	streamResp.Body.Close()
	if streamResp.StatusCode != http.StatusOK {
		t.Fatalf("GET stream = %d, want 200", streamResp.StatusCode)
	}
	waitForCondition(t, 2*time.Second, "interrupted listener state", func() bool {
		state := listenerSnapshot(t, client, srv.URL)
		return state.Listener.State == "interrupted" && state.Listener.PausedByRecovery && !state.Listener.Held
	})
	_ = mock
}

func TestWebRTCAttachSyncRevokeReturnsConflictAndDetachesWithoutRecovery(t *testing.T) {
	t.Run("failed resume", func(t *testing.T) {
		srv, mock, _, _ := newWebRTCServer(t, func(c *Config) {
			c.ListenerGrace = 50 * time.Millisecond
			c.ListenerRecoveryWindow = 5 * time.Second
			c.WebRTC.IdleTimeout = 2 * time.Second
		}, nil)
		client, csrf, claimed := webrtcLoginClaim(t, srv)
		webRTCPrepareInterrupted(t, srv, client, csrf, claimed, mock)

		status, resumable, raw := claimWithLease(t, client, srv.URL, csrf, "listener-webrtc-0001", false, 0, claimed.LeaseID, claimed.Generation)
		if status != http.StatusOK || !resumable.Resumable || resumable.LeaseID == "" {
			t.Fatalf("resumable claim = %d %s", status, raw)
		}
		// The resume hook reports an error (Play is ignored by the mock, so
		// reconciliation never sees Playing=true). Manager.Attach aborts the
		// callback synchronously and still returns token,nil.
		mock.Ignore("play")
		peer := newLoopbackPeer(t)
		code, body := postOffer(t, client, srv.URL, csrf, resumable.LeaseID, resumable.Generation, peer.offer, nil)
		if code != http.StatusConflict || !strings.Contains(string(body), "listener superseded") {
			t.Fatalf("failed-resume offer = %d %s, want 409 listener superseded", code, body)
		}
		state := listenerSnapshot(t, client, srv.URL)
		if state.Listener.Held || state.Listener.State != "interrupted" || !state.Listener.PausedByRecovery {
			t.Fatalf("state after failed-resume attach = %+v", state.Listener)
		}
	})

	t.Run("late attach grace", func(t *testing.T) {
		srv, mock, _, _ := newWebRTCServer(t, func(c *Config) {
			c.ListenerGrace = 50 * time.Millisecond
			c.ListenerRecoveryWindow = 5 * time.Second
			c.WebRTC.IdleTimeout = 2 * time.Second
		}, nil)
		client, csrf, claimed := webrtcLoginClaim(t, srv)
		webRTCPrepareInterrupted(t, srv, client, csrf, claimed, mock)

		status, resumable, raw := claimWithLease(t, client, srv.URL, csrf, "listener-webrtc-0001", false, 0, claimed.LeaseID, claimed.Generation)
		if status != http.StatusOK || !resumable.Resumable || resumable.LeaseID == "" {
			t.Fatalf("resumable claim = %d %s", status, raw)
		}
		time.Sleep(2200 * time.Millisecond)
		peer := newLoopbackPeer(t)
		code, body := postOffer(t, client, srv.URL, csrf, resumable.LeaseID, resumable.Generation, peer.offer, nil)
		if code != http.StatusConflict || !strings.Contains(string(body), "listener superseded") {
			t.Fatalf("late-grace offer = %d %s, want 409 listener superseded", code, body)
		}
		state := listenerSnapshot(t, client, srv.URL)
		if state.Listener.Held || state.Listener.State != "interrupted" || !state.Listener.PausedByRecovery {
			t.Fatalf("state after late-grace attach = %+v", state.Listener)
		}
	})
}

func TestWebRTCReplacesHTTPAndIdleCleanup(t *testing.T) {
	streamStarted := make(chan struct{}, 1)
	streamEnded := make(chan struct{}, 1)
	streams := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/ogg; codecs=opus")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OggS"))
		if r.URL.Query().Get("mode") == "fast" {
			return
		}
		select {
		case streamStarted <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case streamEnded <- struct{}{}:
		default:
		}
	})
	srv, _, _, _ := newWebRTCServer(t, func(c *Config) {
		c.WebRTC.IdleTimeout = 250 * time.Millisecond
	}, streams)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)

	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, peer.offer, nil)
	if code != http.StatusOK {
		t.Fatalf("offer = %d %s", code, raw)
	}
	answer := decodeAnswer(t, raw)
	if !strings.Contains(answer, "a=sendonly") || !strings.Contains(answer, "a=candidate:") || !strings.Contains(answer, "127.0.0.1") {
		t.Fatalf("unexpected answer SDP:\n%s", answer)
	}
	if state := listenerSnapshot(t, client, srv.URL); !state.Listener.Held {
		t.Fatal("accepted offer did not hold the listener")
	}

	// HTTP fallback with the same lease/generation immediately replaces the
	// WebRTC attachment.
	streamCtx, streamCancel := context.WithCancel(context.Background())
	defer streamCancel()
	streamReq, err := http.NewRequestWithContext(streamCtx, http.MethodGet, srv.URL+claimed.StreamPath+"&mode=hold", nil)
	if err != nil {
		t.Fatal(err)
	}
	streamDone := make(chan error, 1)
	go func() {
		resp, err := client.Do(streamReq)
		if err == nil {
			resp.Body.Close()
		}
		streamDone <- err
	}()
	select {
	case <-streamStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("HTTP fallback stream did not start")
	}
	if state := listenerSnapshot(t, client, srv.URL); !state.Listener.Held {
		t.Fatal("HTTP fallback did not hold the listener")
	}

	// A new offer with the same lease replaces the HTTP stream and aborts it.
	peer2 := newLoopbackPeer(t)
	code, raw = postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, peer2.offer, nil)
	if code != http.StatusOK {
		t.Fatalf("second offer = %d %s", code, raw)
	}
	select {
	case <-streamEnded:
	case <-time.After(2 * time.Second):
		t.Fatal("HTTP stream was not aborted when WebRTC attached")
	}
	streamCancel()
	select {
	case <-streamDone:
	case <-time.After(2 * time.Second):
		t.Fatal("HTTP fallback request did not return")
	}

	// The second offer was never connected; idle cleanup must release the
	// attachment without arming a disconnect recovery episode.
	waitForCondition(t, 3*time.Second, "idle WebRTC cleanup", func() bool {
		return !listenerSnapshot(t, client, srv.URL).Listener.Held
	})
	state := listenerSnapshot(t, client, srv.URL)
	if state.Listener.State != "active" {
		t.Fatalf("idle cleanup state = %q, want active (no recovery episode)", state.Listener.State)
	}

	// HTTP fallback still works with the same lease after WebRTC is idle.
	resp, err := client.Get(srv.URL + claimed.StreamPath + "&mode=fast")
	if err != nil {
		t.Fatalf("HTTP fallback GET: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "OggS" {
		t.Fatalf("HTTP fallback = %d %q", resp.StatusCode, body)
	}
}

func TestWebRTCLoopbackMediaPacingAndRelease(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	srv, _, _, _ := newWebRTCServer(t, func(c *Config) {
		c.WebRTC.IdleTimeout = 5 * time.Second
		c.ListenerGrace = 2 * time.Second
		c.ListenerRecoveryWindow = 10 * time.Second
	}, nil)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)

	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, peer.offer, nil)
	if code != http.StatusOK {
		t.Fatalf("offer = %d %s", code, raw)
	}
	peer.applyAnswer(t, decodeAnswer(t, raw))
	peer.waitConnected(t, 6*time.Second)

	var track *pion.TrackRemote
	select {
	case track = <-peer.trackCh:
	case <-time.After(5 * time.Second):
		t.Fatal("client did not receive remote audio track")
	}
	type packetStamp struct {
		pkt *rtp.Packet
		at  time.Time
	}
	pktCh := make(chan packetStamp, 64)
	go func() {
		for {
			pkt, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			select {
			case pktCh <- packetStamp{pkt: pkt, at: time.Now()}:
			default:
			}
		}
	}()

	const wantPackets = 20
	got := make([]packetStamp, 0, wantPackets)
	timeout := time.After(5 * time.Second)
	for len(got) < wantPackets {
		select {
		case ps := <-pktCh:
			if len(ps.pkt.Payload) == 0 {
				t.Fatal("received empty Opus RTP payload")
			}
			got = append(got, ps)
		case <-timeout:
			t.Fatalf("received %d/%d RTP packets", len(got), wantPackets)
		}
	}
	if !got[0].pkt.Marker {
		t.Fatal("first RTP packet did not set the marker bit")
	}
	same20ms := 0
	validTimestamp := true
	seqConsecutive := true
	for i := 1; i < len(got); i++ {
		delta := got[i].pkt.Timestamp - got[i-1].pkt.Timestamp
		if delta == 960 {
			same20ms++
		} else if delta == 0 || delta%960 != 0 {
			validTimestamp = false
		}
		if uint16(got[i-1].pkt.SequenceNumber+1) != got[i].pkt.SequenceNumber {
			seqConsecutive = false
		}
	}
	if !validTimestamp {
		t.Fatal("RTP timestamps are not 960-sample aligned")
	}
	if !seqConsecutive {
		t.Fatal("RTP sequence numbers were not consecutive on loopback")
	}
	if same20ms < wantPackets-3 {
		t.Fatalf("only %d/%d consecutive packets were 20 ms apart", same20ms, wantPackets-1)
	}
	span := got[len(got)-1].at.Sub(got[0].at)
	if span < 280*time.Millisecond || span > 1000*time.Millisecond {
		t.Fatalf("20 packets arrived over %s, want ~380ms (not HTTP batching)", span)
	}
	rtpSpan := time.Duration(uint64(uint32(got[len(got)-1].pkt.Timestamp-got[0].pkt.Timestamp))) * time.Second / 48000
	if diff := rtpSpan - span; diff < -250*time.Millisecond || diff > 250*time.Millisecond {
		t.Fatalf("RTP timestamp span %s drifted from arrival span %s", rtpSpan, span)
	}

	// Releasing the listener immediately revokes the active peer; RTP stops.
	releaseBody, _ := json.Marshal(map[string]any{
		"leaseId": claimed.LeaseID, "generation": claimed.Generation, "reason": "test",
	})
	resp := request(t, client, http.MethodPost, srv.URL+"/api/listener/release", string(releaseBody), map[string]string{
		"Content-Type":   "application/json",
		"Origin":         srv.URL,
		"X-Control-CSRF": csrf,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("release = %d, want 204", resp.StatusCode)
	}
	waitForCondition(t, 2*time.Second, "listener release cleanup", func() bool {
		resp := request(t, client, http.MethodGet, srv.URL+"/api/state", "", nil)
		state := decodeState(t, resp)
		return state.Listener.State == "none" && !state.Listener.Held
	})
	// Drain packets that were already in flight, then require silence.
	deadline := time.After(300 * time.Millisecond)
drain:
	for {
		select {
		case <-pktCh:
		case <-deadline:
			break drain
		}
	}
	select {
	case <-pktCh:
		t.Fatal("RTP continued after listener release")
	case <-time.After(250 * time.Millisecond):
	}
}

func TestWebRTCLoopbackMDNSOfferUsesPeerReflexive(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	srv, _, _, _ := newWebRTCServer(t, func(c *Config) {
		c.WebRTC.IdleTimeout = 5 * time.Second
	}, nil)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)
	offer := mdnsOnlyOffer(peer.offer)
	if strings.Contains(offer, "127.0.0.1") && strings.Contains(offer, "a=candidate:") &&
		strings.Contains(offer, "127.0.0.1 5") {
		// Ensure candidate lines were rewritten (listener port lines may contain 127.0.0.1).
		for _, line := range strings.Split(offer, "\r\n") {
			if strings.HasPrefix(line, "a=candidate:") && strings.Contains(line, "127.0.0.1") {
				t.Fatalf("mDNS offer still has a literal candidate: %s", line)
			}
		}
	}

	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, offer, nil)
	if code != http.StatusOK {
		t.Fatalf("mDNS offer = %d %s", code, raw)
	}
	peer.applyAnswer(t, decodeAnswer(t, raw))
	peer.waitConnected(t, 6*time.Second)
	select {
	case track := <-peer.trackCh:
		_ = track.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, _, err := track.ReadRTP(); err != nil {
			t.Fatalf("no RTP after peer-reflexive connection: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("mDNS/peer-reflexive offer did not deliver a remote track")
	}
}

func mdnsOnlyOffer(sdp string) string {
	lines := strings.Split(sdp, "\r\n")
	for i, line := range lines {
		if !strings.HasPrefix(line, "a=candidate:") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 8 {
			fields[4] = "client-test.local"
			lines[i] = strings.Join(fields, " ")
		}
	}
	return strings.Join(lines, "\r\n")
}

func TestWebRTCClientCloseCleanup(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	srv, _, _, _ := newWebRTCServer(t, func(c *Config) {
		c.WebRTC.IdleTimeout = 5 * time.Second
		c.ListenerGrace = 3 * time.Second
		c.ListenerRecoveryWindow = 10 * time.Second
	}, nil)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)
	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, peer.offer, nil)
	if code != http.StatusOK {
		t.Fatalf("offer = %d %s", code, raw)
	}
	peer.applyAnswer(t, decodeAnswer(t, raw))
	peer.waitConnected(t, 6*time.Second)

	peer.close()
	waitForCondition(t, 8*time.Second, "server cleanup after client close", func() bool {
		state := listenerSnapshot(t, client, srv.URL)
		return !state.Listener.Held && state.Listener.State != "active" && state.Listener.State != "none"
	})
	state := listenerSnapshot(t, client, srv.URL)
	if state.Listener.Generation != claimed.Generation {
		t.Fatalf("generation changed unexpectedly: %+v", state.Listener)
	}
}

func TestWebRTCTamperedFingerprintNeverConnects(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	srv, _, _, _ := newWebRTCServer(t, func(c *Config) {
		c.WebRTC.IdleTimeout = 1500 * time.Millisecond
	}, nil)
	client, csrf, claimed := webrtcLoginClaim(t, srv)
	peer := newLoopbackPeer(t)

	tampered := tamperFingerprint(peer.offer)
	if tampered == peer.offer {
		t.Fatal("could not tamper offer fingerprint")
	}
	code, raw := postOffer(t, client, srv.URL, csrf, claimed.LeaseID, claimed.Generation, tampered, nil)
	if code != http.StatusOK {
		t.Fatalf("offer = %d %s", code, raw)
	}
	peer.applyAnswer(t, decodeAnswer(t, raw))
	waitForCondition(t, 5*time.Second, "tampered fingerprint cleanup", func() bool {
		state := listenerSnapshot(t, client, srv.URL)
		return !state.Listener.Held
	})
	select {
	case <-peer.trackCh:
		t.Fatal("media track was delivered despite mismatched DTLS fingerprint")
	default:
	}
}

func tamperFingerprint(sdp string) string {
	lines := strings.Split(sdp, "\r\n")
	for i, line := range lines {
		if !strings.HasPrefix(line, "a=fingerprint:") {
			continue
		}
		idx := strings.LastIndex(line, ":")
		if idx < 0 || idx == len(line)-1 {
			continue
		}
		last := line[len(line)-1]
		repl := byte('0')
		if last == '0' {
			repl = '1'
		}
		lines[i] = line[:len(line)-1] + string(repl)
		return strings.Join(lines, "\r\n")
	}
	return sdp
}
