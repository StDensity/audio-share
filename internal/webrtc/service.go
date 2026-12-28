package webrtc

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/rtp"
	pion "github.com/pion/webrtc/v4"

	"audiostream/internal/capture"
	"audiostream/internal/encode"
)

const (
	maxPendingOffers = 2
	negotiationLimit = 5 * time.Second
	disconnectGrace  = 5 * time.Second
	packetQueueSize  = 4

	webrtcSampleRate = 48000
	webrtcChannels   = 2
	// FFmpeg 7.1's WAV demuxer checks for SPDIF-in-WAV on non-seekable PCM
	// pipes by reading 64 KiB before releasing the first packet. Priming the
	// encoder with this much silent PCM lets that probe finish before the live
	// source starts, instead of queueing ~17 live frames and bursting them
	// through the RTP pacer at startup.
	wavOpenProbeBytes = 64 << 10
)

// Options carries the existing capture/encode pipeline reused by WebRTC.
type Options struct {
	Source      capture.Source
	Format      capture.Format
	FFmpegPath  string
	BitrateKbps int
	Logger      *slog.Logger
}

// ListenerHooks connects a session to the control listener lease. Attach is
// called only after a complete non-trickle answer has been gathered; Detach is
// used once media was connected, while DetachWithoutRecovery is used when an
// attachment fails before serving audio.
type ListenerHooks struct {
	Attach                func(abort func()) error
	Detach                func()
	DetachWithoutRecovery func()
}

// Service owns the single UDP socket/mux and the active WebRTC sessions.
type Service struct {
	cfg     Config
	opts    Options
	log     *slog.Logger
	enabled bool

	ctx    context.Context
	cancel context.CancelFunc
	api    *pion.API
	mux    ice.UDPMux
	conn   *net.UDPConn
	pend   chan struct{}

	mu        sync.Mutex
	closed    bool
	sessions  map[*Session]struct{}
	wg        sync.WaitGroup
	closeOnce sync.Once
}

// New creates the service. A disabled service allocates no socket and never
// touches the capture source. An enabled service validates its network policy
// and binds exactly one UDP IPv4 socket.
func New(cfg Config, opts Options) (*Service, error) {
	cfg = cfg.WithDefaults()
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	s := &Service{
		cfg:      cfg,
		opts:     opts,
		log:      opts.Logger,
		enabled:  cfg.Enabled,
		sessions: make(map[*Session]struct{}),
		pend:     make(chan struct{}, maxPendingOffers),
	}
	if !cfg.Enabled {
		return s, nil
	}
	if opts.Source == nil {
		return nil, errors.New("webrtc: capture source is required when enabled")
	}
	if err := opts.Format.Validate(); err != nil {
		return nil, fmt.Errorf("webrtc: capture format: %w", err)
	}
	if opts.Format.SampleRate != 48000 || opts.Format.Channels != 2 {
		return nil, errors.New("webrtc: stereo 48 kHz capture is required")
	}
	if strings.TrimSpace(opts.FFmpegPath) == "" {
		opts.FFmpegPath = "ffmpeg"
	}
	if opts.BitrateKbps == 0 {
		opts.BitrateKbps = 128
	}
	s.opts = opts

	bind, advertise, err := cfg.validateNetwork()
	if err != nil {
		return nil, fmt.Errorf("webrtc: %w", err)
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: bind, Port: cfg.UDPPort})
	if err != nil {
		return nil, &BindError{Addr: net.JoinHostPort(bind.String(), strconv.Itoa(cfg.UDPPort)), Err: err}
	}
	_ = conn.SetReadBuffer(1 << 20)
	_ = conn.SetWriteBuffer(1 << 20)
	mux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: conn})

	var se pion.SettingEngine
	se.SetICEUDPMux(mux)
	se.SetNetworkTypes([]pion.NetworkType{pion.NetworkTypeUDP4})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetIncludeLoopbackCandidate(cfg.TestLoopback)
	se.SetIPFilter(func(ip net.IP) bool {
		v4 := ip.To4()
		return v4 != nil && v4.Equal(bind)
	})
	se.SetRemoteIPFilter(cfg.allowedRemoteIP)
	se.SetICETimeouts(3*time.Second, 8*time.Second, 2*time.Second)
	se.DisableActiveTCP(true)
	if err := se.SetICEAddressRewriteRules(pion.ICEAddressRewriteRule{
		External:        []string{advertise.String()},
		Local:           bind.String(),
		AsCandidateType: pion.ICECandidateTypeHost,
		Mode:            pion.ICEAddressRewriteReplace,
		Networks:        []pion.NetworkType{pion.NetworkTypeUDP4},
	}); err != nil {
		_ = mux.Close()
		return nil, fmt.Errorf("webrtc: ICE address policy: %w", err)
	}

	me := &pion.MediaEngine{}
	if err := me.RegisterCodec(pion.RTPCodecParameters{
		RTPCodecCapability: opusCapability(),
		PayloadType:        111,
	}, pion.RTPCodecTypeAudio); err != nil {
		_ = mux.Close()
		return nil, fmt.Errorf("webrtc: register Opus: %w", err)
	}
	api := pion.NewAPI(pion.WithSettingEngine(se), pion.WithMediaEngine(me))

	s.ctx, s.cancel = context.WithCancel(context.Background())
	s.api = api
	s.mux = mux
	s.conn = conn
	return s, nil
}

func opusCapability() pion.RTPCodecCapability {
	return pion.RTPCodecCapability{
		MimeType:    pion.MimeTypeOpus,
		ClockRate:   48000,
		Channels:    2,
		SDPFmtpLine: "minptime=10;useinbandfec=1",
	}
}

// Enabled reports whether the WebRTC transport is configured.
func (s *Service) Enabled() bool {
	return s != nil && s.enabled
}

// Offer negotiates a non-trickle answer for a fully gathered recvonly offer.
// The session takes the listener attachment before returning, so replacing a
// previous HTTP or WebRTC stream aborts that stream immediately.
func (s *Service) Offer(ctx context.Context, offerSDP string, hooks ListenerHooks) (*Session, string, error) {
	if s == nil || !s.enabled {
		return nil, "", ErrDisabled
	}
	if hooks.Attach == nil {
		return nil, "", errors.New("webrtc: attach hook is required")
	}
	select {
	case s.pend <- struct{}{}:
		defer func() { <-s.pend }()
	default:
		return nil, "", ErrBusy
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, "", ErrClosed
	}
	s.mu.Unlock()

	sanitized, err := sanitizeOffer(offerSDP, s.cfg)
	if err != nil {
		return nil, "", err
	}

	pc, err := s.api.NewPeerConnection(pion.Configuration{
		RTCPMuxPolicy: pion.RTCPMuxPolicyRequire,
		BundlePolicy:  pion.BundlePolicyMaxBundle,
	})
	if err != nil {
		return nil, "", fmt.Errorf("webrtc: create peer connection: %w", err)
	}
	track, err := pion.NewTrackLocalStaticRTP(opusCapability(), "audio", "remote-audio")
	if err != nil {
		_ = pc.Close()
		return nil, "", fmt.Errorf("webrtc: create track: %w", err)
	}
	transceiver, err := pc.AddTransceiverFromTrack(track, pion.RTPTransceiverInit{
		Direction: pion.RTPTransceiverDirectionSendonly,
	})
	if err != nil {
		_ = pc.Close()
		return nil, "", fmt.Errorf("webrtc: add audio transceiver: %w", err)
	}
	sessionCtx, cancel := context.WithCancel(s.ctx)
	sess := &Session{
		svc:     s,
		ctx:     sessionCtx,
		cancel:  cancel,
		pc:      pc,
		track:   track,
		sender:  transceiver.Sender(),
		hooks:   hooks,
		log:     s.log.With("component", "webrtc"),
		stateCh: make(chan pion.PeerConnectionState, 16),
	}
	pc.OnConnectionStateChange(sess.onConnectionState)

	fail := func(err error) (*Session, string, error) {
		sess.revoke()
		return nil, "", err
	}
	if err := pc.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeOffer, SDP: sanitized}); err != nil {
		return fail(fmt.Errorf("%w: %v", ErrInvalidOffer, err))
	}
	gatherComplete := pion.GatheringCompletePromise(pc)
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return fail(fmt.Errorf("%w: create answer: %v", ErrInvalidOffer, err))
	}
	if err := pc.SetLocalDescription(answer); err != nil {
		return fail(fmt.Errorf("webrtc: set local description: %w", err))
	}
	gatherTimer := time.NewTimer(negotiationLimit)
	defer gatherTimer.Stop()
	select {
	case <-gatherComplete:
	case <-gatherTimer.C:
		return fail(errors.New("webrtc: ICE gathering timed out"))
	case <-ctx.Done():
		return fail(ctx.Err())
	case <-s.ctx.Done():
		return fail(ErrClosed)
	}
	local := pc.LocalDescription()
	if local == nil {
		return fail(errors.New("webrtc: local description unavailable"))
	}
	if err := validateAnswerSDP(local.SDP, s.cfg); err != nil {
		return fail(fmt.Errorf("webrtc: answer policy: %w", err))
	}

	if err := hooks.Attach(sess.revoke); err != nil {
		sess.revoke()
		return nil, "", fmt.Errorf("attach: %w", err)
	}
	// Manager.Attach reports token,nil even when a late attach grace or a
	// failed resume aborts the callback synchronously. Detect that here so no
	// dead 200 answer is returned and release the temporary attachment without
	// arming a recovery episode.
	if sess.revoked.Load() {
		if hooks.DetachWithoutRecovery != nil {
			hooks.DetachWithoutRecovery()
		}
		return nil, "", ErrAttachRejected
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		sess.revoke()
		if hooks.DetachWithoutRecovery != nil {
			hooks.DetachWithoutRecovery()
		}
		return nil, "", ErrClosed
	}
	s.sessions[sess] = struct{}{}
	s.wg.Add(1)
	s.mu.Unlock()
	go sess.run()
	return sess, local.SDP, nil
}

// Close aborts every session, stops the media pipelines and closes the UDP
// socket. It is idempotent.
func (s *Service) Close() error {
	if s == nil || !s.enabled {
		return nil
	}
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		sessions := make([]*Session, 0, len(s.sessions))
		for sess := range s.sessions {
			sessions = append(sessions, sess)
		}
		s.mu.Unlock()
		if s.cancel != nil {
			s.cancel()
		}
		for _, sess := range sessions {
			sess.stopResources()
		}
		done := make(chan struct{})
		go func() {
			s.wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			s.log.Warn("webrtc sessions did not stop within timeout")
		}
		if s.mux != nil {
			_ = s.mux.Close()
		}
		if s.conn != nil {
			_ = s.conn.Close()
		}
	})
	return nil
}

func (s *Service) unregister(sess *Session) {
	s.mu.Lock()
	delete(s.sessions, sess)
	s.mu.Unlock()
}

// Session is one negotiated WebRTC listener attachment.
type Session struct {
	svc     *Service
	ctx     context.Context
	cancel  context.CancelFunc
	pc      *pion.PeerConnection
	track   *pion.TrackLocalStaticRTP
	sender  *pion.RTPSender
	hooks   ListenerHooks
	log     *slog.Logger
	stateCh chan pion.PeerConnectionState

	revoked     atomic.Bool
	stopOnce    sync.Once
	mediaMu     sync.Mutex
	mediaCancel context.CancelFunc
	mediaWG     sync.WaitGroup

	pacerSummaryMu sync.RWMutex
	pacerSummary   pacerStats
	mediaDuration  time.Duration
	endReason      string
}

type pacerLogReporter struct {
	log                 *slog.Logger
	pc                  *pion.PeerConnection
	lastSummary         pacerStats
	lastSummaryElapsed  time.Duration
	lastWarningElapsed  time.Duration
	hasWarning          bool
	suppressedAnomalies uint64
}

func (r *pacerLogReporter) observe(report pacerReport) {
	switch report.Kind {
	case pacerReportAnomaly:
		if r.hasWarning && report.Elapsed-r.lastWarningElapsed < pacerStatsInterval {
			r.suppressedAnomalies++
			return
		}
		attrs := []any{
			"elapsed", report.Elapsed.Round(time.Millisecond).String(),
			"suppressedAnomalies", r.suppressedAnomalies,
			"sent", report.Stats.Sent,
			"queueDrops", report.Stats.DroppedQueue,
			"staleDrops", report.Stats.DroppedStale,
			"underruns", report.Stats.Underruns,
			"discontinuities", report.Stats.Discontinuities,
			"sendErrors", report.Stats.SendErrors,
			"queueDepth", report.Stats.QueueDepth,
			"maxQueueDepth", report.Stats.MaxQueueDepth,
		}
		attrs = append(attrs, webRTCNetworkStatsAttrs(r.pc)...)
		r.log.Warn("webrtc media anomaly", attrs...)
		r.hasWarning = true
		r.lastWarningElapsed = report.Elapsed
		r.suppressedAnomalies = 0
	case pacerReportInterval:
		delta := pacerStatsDelta(report.Stats, r.lastSummary)
		attrs := []any{
			"interval", (report.Elapsed - r.lastSummaryElapsed).Round(time.Millisecond).String(),
			"sent", delta.Sent,
			"queueDrops", delta.DroppedQueue,
			"staleDrops", delta.DroppedStale,
			"underruns", delta.Underruns,
			"discontinuities", delta.Discontinuities,
			"sendErrors", delta.SendErrors,
			"totalSent", report.Stats.Sent,
			"totalQueueDrops", report.Stats.DroppedQueue,
			"totalStaleDrops", report.Stats.DroppedStale,
			"totalUnderruns", report.Stats.Underruns,
			"totalDiscontinuities", report.Stats.Discontinuities,
			"queueDepth", report.Stats.QueueDepth,
			"maxQueueDepth", report.Stats.MaxQueueDepth,
		}
		attrs = append(attrs, webRTCNetworkStatsAttrs(r.pc)...)
		r.log.Info("webrtc media stats", attrs...)
		r.lastSummary = report.Stats
		r.lastSummaryElapsed = report.Elapsed
	}
}

func webRTCNetworkStatsAttrs(pc *pion.PeerConnection) []any {
	if pc == nil {
		return nil
	}

	report := pc.GetStats()
	var (
		remoteInbound  *pion.RemoteInboundRTPStreamStats
		selectedPairID string
		candidatePairs = make(map[string]pion.ICECandidatePairStats)
	)
	for _, stat := range report {
		switch value := stat.(type) {
		case pion.RemoteInboundRTPStreamStats:
			if remoteInbound == nil {
				copy := value
				remoteInbound = &copy
			}
		case pion.TransportStats:
			if value.SelectedCandidatePairID != "" {
				selectedPairID = value.SelectedCandidatePairID
			}
		case pion.ICECandidatePairStats:
			candidatePairs[value.ID] = value
		}
	}

	attrs := []any{"rtcpStatsAvailable", remoteInbound != nil}
	if remoteInbound != nil {
		attrs = append(attrs,
			"remotePacketsReceived", remoteInbound.PacketsReceived,
			"remotePacketsLost", remoteInbound.PacketsLost,
			"remotePacketsDiscarded", remoteInbound.PacketsDiscarded,
			"remoteFractionLost", remoteInbound.FractionLost,
			"remoteJitterMs", remoteInbound.Jitter*1000,
			"remoteRttMs", remoteInbound.RoundTripTime*1000,
		)
	}
	if pair, ok := candidatePairs[selectedPairID]; ok {
		attrs = append(attrs,
			"icePairState", string(pair.State),
			"iceRttMs", pair.CurrentRoundTripTime*1000,
			"icePacketsDiscardedOnSend", pair.PacketsDiscardedOnSend,
			"iceCircuitBreakerTriggers", pair.CircuitBreakerTriggerCount,
		)
	}
	return attrs
}

func pacerStatsDelta(current, previous pacerStats) pacerStats {
	return pacerStats{
		Sent:            current.Sent - previous.Sent,
		DroppedQueue:    current.DroppedQueue - previous.DroppedQueue,
		DroppedStale:    current.DroppedStale - previous.DroppedStale,
		Underruns:       current.Underruns - previous.Underruns,
		Discontinuities: current.Discontinuities - previous.Discontinuities,
		SendErrors:      current.SendErrors - previous.SendErrors,
		QueueDepth:      current.QueueDepth,
		MaxQueueDepth:   current.MaxQueueDepth,
	}
}

// Close asks the session to stop; a connected session reports a normal
// disconnection, while an unconnected offer is detached without recovery.
func (s *Session) Close() {
	if s != nil {
		s.stopResources()
	}
}

func (s *Session) revoke() {
	s.revoked.Store(true)
	s.stopResources()
}

func (s *Session) stopResources() {
	s.stopOnce.Do(func() {
		s.cancel()
		s.mediaMu.Lock()
		cancel := s.mediaCancel
		s.mediaMu.Unlock()
		if cancel != nil {
			cancel()
		}
		if s.pc != nil {
			_ = s.pc.Close()
		}
	})
}

func (s *Session) onConnectionState(state pion.PeerConnectionState) {
	select {
	case s.stateCh <- state:
	default:
	}
}

func (s *Session) run() {
	everConnected := false
	s.endReason = "context_canceled"
	defer func() {
		s.cleanup(everConnected)
		s.svc.wg.Done()
	}()

	// Drain RTCP so Pion interceptors and feedback keep working.
	if s.sender != nil {
		go func() {
			buf := make([]byte, 1500)
			for {
				if _, _, err := s.sender.Read(buf); err != nil {
					return
				}
			}
		}()
	}
	defer s.svc.unregister(s)

	idle := time.NewTimer(s.svc.cfg.IdleTimeout)
	defer idle.Stop()
	var disconnectTimer *time.Timer
	var disconnectC <-chan time.Time
	stopDisconnect := func() {
		if disconnectTimer != nil {
			disconnectTimer.Stop()
			disconnectTimer = nil
			disconnectC = nil
		}
	}
	defer stopDisconnect()

	for {
		select {
		case <-s.ctx.Done():
			return
		case state := <-s.stateCh:
			switch state {
			case pion.PeerConnectionStateConnected:
				stopDisconnect()
				if !everConnected {
					everConnected = true
					idle.Stop()
					s.startMedia()
				}
			case pion.PeerConnectionStateDisconnected:
				if everConnected && disconnectTimer == nil {
					disconnectTimer = time.NewTimer(disconnectGrace)
					disconnectC = disconnectTimer.C
				}
			case pion.PeerConnectionStateFailed, pion.PeerConnectionStateClosed:
				if state == pion.PeerConnectionStateFailed {
					s.endReason = "peer_connection_failed"
				} else {
					s.endReason = "peer_connection_closed"
				}
				return
			}
		case <-idle.C:
			if !everConnected {
				s.endReason = "idle_timeout"
				return
			}
		case <-disconnectC:
			s.endReason = "disconnect_timeout"
			return
		}
	}
}

func (s *Session) startMedia() {
	mediaCtx, cancel := context.WithCancel(s.ctx)
	s.mediaMu.Lock()
	s.mediaCancel = cancel
	s.mediaMu.Unlock()
	s.mediaWG.Add(1)
	go func() {
		defer s.mediaWG.Done()
		err := s.mediaLoop(mediaCtx)
		if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, io.EOF) {
			s.log.Warn("webrtc media pipeline ended", "error", err)
		}
		s.cancel()
	}()
}

func (s *Session) cleanup(everConnected bool) {
	s.stopResources()
	wait := make(chan struct{})
	go func() {
		s.mediaWG.Wait()
		close(wait)
	}()
	select {
	case <-wait:
	case <-time.After(4 * time.Second):
		s.log.Warn("webrtc media pipeline did not stop within timeout")
	}
	s.svc.unregister(s)
	if s.revoked.Load() {
		return
	}
	if everConnected {
		if s.hooks.Detach != nil {
			s.hooks.Detach()
		}
	} else if s.hooks.DetachWithoutRecovery != nil {
		s.hooks.DetachWithoutRecovery()
	}
	s.pacerSummaryMu.RLock()
	stats := s.pacerSummary
	mediaDuration := s.mediaDuration
	s.pacerSummaryMu.RUnlock()
	s.log.Info("webrtc session ended",
		"connected", everConnected,
		"reason", s.endReason,
		"mediaDuration", mediaDuration.Round(time.Millisecond).String(),
		"sent", stats.Sent,
		"queueDrops", stats.DroppedQueue,
		"staleDrops", stats.DroppedStale,
		"underruns", stats.Underruns,
		"discontinuities", stats.Discontinuities,
		"sendErrors", stats.SendErrors,
		"maxQueueDepth", stats.MaxQueueDepth,
	)
}

func (s *Session) setPacerSummary(stats pacerStats, duration time.Duration) {
	s.pacerSummaryMu.Lock()
	s.pacerSummary = stats
	s.mediaDuration = duration
	s.pacerSummaryMu.Unlock()
}

func (s *Session) mediaLoop(ctx context.Context) error {
	enc, err := encode.Start(encode.Options{
		FFmpegPath:   s.svc.opts.FFmpegPath,
		BitrateKbps:  s.svc.opts.BitrateKbps,
		SampleRate:   webrtcSampleRate,
		Channels:     webrtcChannels,
		FrameMS:      encode.DefaultFrameMS,
		PageMS:       encode.DefaultFrameMS,
		StreamingWAV: true,
	})
	if err != nil {
		return fmt.Errorf("start ffmpeg encoder: %w", err)
	}
	// Keep one Ogg reader across the startup prime and the live packets so its
	// OpusHead/OpusTags state carries over.
	reader := newOggPacketReader(enc)
	primeFrames, err := primeStreamingWAV(ctx, enc)
	if err != nil {
		_ = enc.Close(2 * time.Second)
		return err
	}

	srcCtx, cancelSrc := context.WithCancel(ctx)
	defer cancelSrc()
	srcDone := make(chan error, 1)
	go func() {
		err := s.svc.opts.Source.Stream(srcCtx, enc, s.svc.opts.Format)
		_ = enc.CloseInput()
		srcDone <- err
	}()

	queue := newPacketQueue(packetQueueSize)
	readDone := make(chan error, 1)
	go func() {
		readDone <- readOggPacketsFrom(ctx, reader, queue, primeFrames)
	}()

	seq, ts := randomRTPBase()
	mediaStartedAt := time.Now()
	reporter := &pacerLogReporter{log: s.log, pc: s.pc}
	stats, paceErr := paceRTPObserved(ctx, queue, seq, ts, rtpPrebuffer, func(payload []byte, seq uint16, ts uint32, marker bool) error {
		return s.track.WriteRTP(&rtp.Packet{
			Header: rtp.Header{
				Version:        2,
				Marker:         marker,
				SequenceNumber: seq,
				Timestamp:      ts,
			},
			Payload: payload,
		})
	}, realPacerClock(), reporter.observe)
	s.setPacerSummary(stats, time.Since(mediaStartedAt))

	cancelSrc()
	closeErr := enc.Close(2 * time.Second)
	srcErr := waitResult(srcDone, time.Second)
	readErr := waitResult(readDone, time.Second)

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if paceErr != nil && !errors.Is(paceErr, io.EOF) {
		return paceErr
	}
	if srcErr != nil && !isExpectedSourceError(srcErr) {
		return fmt.Errorf("audio source stopped: %w", srcErr)
	}
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return fmt.Errorf("read encoder output: %w", readErr)
	}
	if closeErr != nil && enc.Stderr() != "" {
		return fmt.Errorf("ffmpeg encoder: %w: %s", closeErr, strings.TrimSpace(enc.Stderr()))
	}
	return io.EOF
}

// primeStreamingWAV feeds one frame-aligned block of silence (at least the
// WAV demuxer's 64 KiB probe read) before the live source starts and returns
// the number of resulting Opus packets the reader must discard. FFmpeg holds
// at most the last priming frame in its pipeline, so the priming packets stay
// ahead of live audio in output order; discarding them keeps startup audio
// live and avoids a startup burst overflowing the small RTP queue.
func primeStreamingWAV(ctx context.Context, enc *encode.Encoder) (int, error) {
	frameBytes := webrtcSampleRate * webrtcChannels * 2 * encode.DefaultFrameMS / 1000
	frames := (wavOpenProbeBytes + frameBytes - 1) / frameBytes
	if frames < 1 {
		frames = 1
	}
	prime := make([]byte, frames*frameBytes)
	done := make(chan error, 1)
	go func() {
		n, err := enc.Write(prime)
		if err != nil {
			done <- fmt.Errorf("prime encoder: %w", err)
			return
		}
		if n != len(prime) {
			done <- fmt.Errorf("prime encoder: short write %d/%d", n, len(prime))
			return
		}
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			return 0, err
		}
		return frames, nil
	case <-ctx.Done():
		// Unblock a stuck pipe write and reap the child.
		_ = enc.Close(2 * time.Second)
		<-done
		return 0, ctx.Err()
	}
}

func readOggPackets(ctx context.Context, r io.Reader, queue *packetQueue) error {
	return readOggPacketsFrom(ctx, newOggPacketReader(r), queue, 0)
}

func readOggPacketsFrom(ctx context.Context, reader *oggPacketReader, queue *packetQueue, skip int) error {
	defer queue.Close()
	for i := 0; i < skip; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := reader.Next(); err != nil {
			return err
		}
	}
	var seq uint64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		pkt, err := reader.Next()
		if err != nil {
			return err
		}
		queue.Push(audioPacket{seq: seq, data: pkt})
		seq++
	}
}

func waitResult(ch <-chan error, timeout time.Duration) error {
	select {
	case err := <-ch:
		return err
	case <-time.After(timeout):
		return nil
	}
}

func isExpectedSourceError(err error) bool {
	return err == nil ||
		errors.Is(err, context.Canceled) ||
		errors.Is(err, io.ErrClosedPipe) ||
		errors.Is(err, net.ErrClosed)
}

func randomRTPBase() (uint16, uint32) {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		now := uint64(time.Now().UnixNano())
		return uint16(now), uint32(now >> 16)
	}
	return binary.BigEndian.Uint16(b[:2]), binary.BigEndian.Uint32(b[2:])
}
