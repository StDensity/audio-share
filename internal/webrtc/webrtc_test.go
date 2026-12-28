package webrtc

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

func tailnetConfig() Config {
	return Config{
		Enabled:     true,
		BindIP:      "100.64.0.1",
		AdvertiseIP: "100.64.0.1",
		UDPPort:     7887,
	}
}

func TestConfigValidate(t *testing.T) {
	if err := (Config{}).Validate("production"); err != nil {
		t.Fatalf("disabled config should validate: %v", err)
	}
	if err := tailnetConfig().Validate("production"); err != nil {
		t.Fatalf("tailnet config: %v", err)
	}
	loop := Config{Enabled: true, BindIP: "127.0.0.1", AdvertiseIP: "127.0.0.1", UDPPort: 7887, TestLoopback: true}
	if err := loop.Validate("development"); err != nil {
		t.Fatalf("loopback development config: %v", err)
	}
	if err := loop.Validate("production"); err == nil || !strings.Contains(err.Error(), "APP_ENV=development") {
		t.Fatalf("loopback production error = %v", err)
	}

	cases := []struct {
		name string
		cfg  Config
		want string
	}{
		{"missing bind", Config{Enabled: true, AdvertiseIP: "100.64.0.1", UDPPort: 7887}, "WEBRTC_BIND_IP"},
		{"missing advertise", Config{Enabled: true, BindIP: "100.64.0.1", UDPPort: 7887}, "WEBRTC_ADVERTISE_IP"},
		{"missing port", Config{Enabled: true, BindIP: "100.64.0.1", AdvertiseIP: "100.64.0.1"}, "WEBRTC_UDP_PORT"},
		{"bad port", Config{Enabled: true, BindIP: "100.64.0.1", AdvertiseIP: "100.64.0.1", UDPPort: 70000}, "WEBRTC_UDP_PORT"},
		{"public bind", Config{Enabled: true, BindIP: "203.0.113.5", AdvertiseIP: "100.64.0.1", UDPPort: 7887}, "WEBRTC_BIND_IP"},
		{"loopback without test flag", Config{Enabled: true, BindIP: "127.0.0.1", AdvertiseIP: "127.0.0.1", UDPPort: 7887}, "WEBRTC_BIND_IP"},
		{"loopback test with tailnet", Config{Enabled: true, BindIP: "127.0.0.1", AdvertiseIP: "100.64.0.1", UDPPort: 7887, TestLoopback: true}, "127.0.0.0/8"},
		{"ipv6 advertise", Config{Enabled: true, BindIP: "100.64.0.1", AdvertiseIP: "::1", UDPPort: 7887}, "IPv4"},
		{"wildcard bind", Config{Enabled: true, BindIP: "0.0.0.0", AdvertiseIP: "100.64.0.1", UDPPort: 7887}, "unicast"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.cfg.Validate("development")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Validate() = %v, want error containing %q", err, tc.want)
			}
		})
	}

	if !tailnetConfig().allowedRemoteIP(net.ParseIP("100.64.5.6")) || tailnetConfig().allowedRemoteIP(net.ParseIP("192.168.1.5")) {
		t.Fatal("tailnet remote IP policy is wrong")
	}
	if !loop.allowedRemoteIP(net.ParseIP("127.0.0.1")) || loop.allowedRemoteIP(net.ParseIP("100.64.5.6")) {
		t.Fatal("loopback remote IP policy is wrong")
	}
}

func TestConfigValidateAuto(t *testing.T) {
	auto := Config{
		Enabled:     true,
		Auto:        true,
		BindIP:      "172.17.0.2",
		AdvertiseIP: "100.64.10.20",
		UDPPort:     50123,
	}
	if err := auto.Validate("production"); err != nil {
		t.Fatalf("auto private bind config: %v", err)
	}
	// Binding the private container address never widens remote ICE sources.
	if auto.allowedRemoteIP(net.ParseIP("172.17.0.2")) || !auto.allowedRemoteIP(net.ParseIP("100.64.10.21")) {
		t.Fatal("auto remote IP policy must stay tailnet-only")
	}

	bad := []struct {
		name string
		cfg  Config
		want string
	}{
		{"public bind", Config{Enabled: true, Auto: true, BindIP: "203.0.113.5", AdvertiseIP: "100.64.10.20", UDPPort: 50123}, "WEBRTC_BIND_IP"},
		{"wildcard bind", Config{Enabled: true, Auto: true, BindIP: "0.0.0.0", AdvertiseIP: "100.64.10.20", UDPPort: 50123}, "unicast"},
		{"loopback bind", Config{Enabled: true, Auto: true, BindIP: "127.0.0.1", AdvertiseIP: "100.64.10.20", UDPPort: 50123}, "WEBRTC_BIND_IP"},
		{"public advertise", Config{Enabled: true, Auto: true, BindIP: "172.17.0.2", AdvertiseIP: "8.8.8.8", UDPPort: 50123}, "WEBRTC_ADVERTISE_IP"},
		{"wildcard advertise", Config{Enabled: true, Auto: true, BindIP: "172.17.0.2", AdvertiseIP: "0.0.0.0", UDPPort: 50123}, "unicast"},
		{"missing port", Config{Enabled: true, Auto: true, BindIP: "172.17.0.2", AdvertiseIP: "100.64.10.20"}, "WEBRTC_UDP_PORT"},
		{"prod loopback", Config{Enabled: true, Auto: true, BindIP: "127.0.0.1", AdvertiseIP: "127.0.0.1", UDPPort: 50123, TestLoopback: true}, "APP_ENV=development"},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.cfg.Validate("production"); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Validate() = %v, want error containing %q", err, tc.want)
			}
		})
	}

	// Explicit strict config still does not accept a private bind address.
	strict := Config{Enabled: true, BindIP: "172.17.0.2", AdvertiseIP: "100.64.10.20", UDPPort: 50123}
	if err := strict.Validate("production"); err == nil || !strings.Contains(err.Error(), "WEBRTC_BIND_IP") {
		t.Fatalf("strict private bind error = %v", err)
	}
}

const validOffer = "v=0\r\n" +
	"o=- 1 1 IN IP4 127.0.0.1\r\n" +
	"s=-\r\n" +
	"t=0 0\r\n" +
	"a=group:BUNDLE 0\r\n" +
	"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
	"c=IN IP4 0.0.0.0\r\n" +
	"a=mid:0\r\n" +
	"a=recvonly\r\n" +
	"a=ice-ufrag:abcd\r\n" +
	"a=ice-pwd:abcdefghijklmnopqrstuvwxyz\r\n" +
	"a=fingerprint:sha-256 AA:BB:CC\r\n" +
	"a=setup:actpass\r\n" +
	"a=rtcp-mux\r\n" +
	"a=rtpmap:111 opus/48000/2\r\n" +
	"a=candidate:1 1 udp 2122260223 100.64.0.5 50000 typ host generation 0\r\n" +
	"a=candidate:2 1 udp 2122260223 8.8.8.8 1234 typ host\r\n" +
	"a=candidate:3 1 udp 2122260223 100.64.0.6 5555 typ srflx raddr 100.64.0.6 rport 5555\r\n" +
	"a=candidate:4 1 tcp 1518280447 100.64.0.7 9 typ host tcptype active\r\n" +
	"a=candidate:5 1 udp 2122260223 abcd.local 5000 typ host\r\n" +
	"a=candidate:6 1 udp 2122260223 100.64.0.8 6000 typ host\r\n" +
	"a=end-of-candidates\r\n"

func TestSanitizeOfferFiltersCandidates(t *testing.T) {
	out, err := sanitizeOffer(validOffer, tailnetConfig())
	if err != nil {
		t.Fatalf("sanitizeOffer: %v", err)
	}
	if !strings.Contains(out, "100.64.0.5 50000 typ host") || !strings.Contains(out, "100.64.0.8 6000 typ host") {
		t.Fatalf("approved candidates dropped:\n%s", out)
	}
	for _, bad := range []string{"8.8.8.8", "100.64.0.6", "tcptype", "abcd.local", "typ srflx"} {
		if strings.Contains(out, bad) {
			t.Fatalf("sanitized offer still contains %q:\n%s", bad, out)
		}
	}
	// Loopback test mode accepts only loopback candidates.
	loopOffer := strings.ReplaceAll(validOffer, "100.64.0.5", "127.0.0.1")
	loopCfg := Config{Enabled: true, BindIP: "127.0.0.1", AdvertiseIP: "127.0.0.1", UDPPort: 7887, TestLoopback: true}
	out, err = sanitizeOffer(loopOffer, loopCfg)
	if err != nil {
		t.Fatalf("loopback sanitizeOffer: %v", err)
	}
	if !strings.Contains(out, "127.0.0.1 50000 typ host") || strings.Contains(out, "100.64.0.8") {
		t.Fatalf("loopback filtering wrong:\n%s", out)
	}
}

func TestSanitizeOfferAllowsMDNSForPeerReflexive(t *testing.T) {
	// A browser may obfuscate its only host candidate as *.local. The server
	// drops it without resolving mDNS and relies on client-originated checks.
	mdns := validOffer
	mdns = strings.Replace(mdns, "a=candidate:1 1 udp 2122260223 100.64.0.5 50000 typ host generation 0\r\n",
		"a=candidate:1 1 udp 2122260223 client-test.local 50000 typ host generation 0\r\n", 1)
	mdns = strings.Replace(mdns, "a=candidate:6 1 udp 2122260223 100.64.0.8 6000 typ host\r\n", "", 1)
	mdns = strings.Replace(mdns, "c=IN IP4 0.0.0.0", "c=IN IP4 100.64.0.99", 1)
	mdns = strings.Replace(mdns, "m=audio 9 ", "m=audio 5000 ", 1)
	out, err := sanitizeOffer(mdns, tailnetConfig())
	if err != nil {
		t.Fatalf("mDNS-only offer rejected: %v", err)
	}
	if strings.Contains(out, "a=candidate:") {
		t.Fatalf("mDNS candidate was not removed:\n%s", out)
	}
	if strings.Contains(out, "100.64.0.99") || !strings.Contains(out, "c=IN IP4 0.0.0.0") {
		t.Fatalf("SDP connection address was not neutralized:\n%s", out)
	}
	if !strings.Contains(out, "m=audio 9 ") {
		t.Fatalf("mDNS-only offer m-line port was not neutralized to 9:\n%s", out)
	}
}

func TestSanitizeOfferRejectsBadShape(t *testing.T) {
	cases := []struct {
		name string
		sdp  string
	}{
		{"empty", ""},
		{"no media", "v=0\r\ns=-\r\n"},
		{"sendrecv", strings.Replace(validOffer, "a=recvonly", "a=sendrecv", 1)},
		{"video", strings.Replace(validOffer, "m=audio 9", "m=video 9", 1)},
		{"two media", validOffer + "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n"},
		{"missing fingerprint", strings.Replace(validOffer, "a=fingerprint:sha-256 AA:BB:CC\r\n", "", 1)},
		{"missing opus", strings.Replace(validOffer, "a=rtpmap:111 opus/48000/2\r\n", "", 1)},
		{"no approved candidate", strings.ReplaceAll(strings.Replace(validOffer, "a=candidate:5 1 udp 2122260223 abcd.local 5000 typ host\r\n", "", 1), "100.64.0", "8.8.8")},
		{"mono opus", strings.Replace(validOffer, "opus/48000/2", "opus/48000", 1)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := sanitizeOffer(tc.sdp, tailnetConfig())
			if !errors.Is(err, ErrInvalidOffer) {
				t.Fatalf("sanitizeOffer() error = %v, want ErrInvalidOffer", err)
			}
		})
	}
}

func TestValidateAnswerSDP(t *testing.T) {
	valid := "v=0\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
		"a=sendonly\r\n" +
		"a=rtpmap:111 opus/48000/2\r\n" +
		"a=candidate:1 1 udp 2122260223 100.64.0.1 7887 typ host\r\n" +
		"a=candidate:1 2 udp 2122260223 100.64.0.1 7887 typ host\r\n" +
		"a=end-of-candidates\r\n"
	if err := validateAnswerSDP(valid, tailnetConfig()); err != nil {
		t.Fatalf("valid answer rejected: %v", err)
	}
	bad := []string{
		strings.Replace(valid, "a=sendonly", "a=sendrecv", 1),
		strings.Replace(valid, "100.64.0.1", "100.64.0.2", 1),
		strings.Replace(valid, "7887", "7888", 1),
		strings.Replace(valid, "opus/48000/2", "opus/48000/1", 1),
		strings.ReplaceAll(valid, "a=candidate:1 1 udp 2122260223 100.64.0.1 7887 typ host\r\n", ""),
		strings.Replace(valid, "a=candidate:1 2 udp 2122260223 100.64.0.1 7887", "a=candidate:1 2 tcp 2122260223 100.64.0.1 7887", 1),
	}
	for i, sdp := range bad {
		if err := validateAnswerSDP(sdp, tailnetConfig()); err == nil {
			t.Fatalf("case %d: invalid answer accepted", i)
		}
	}
}

func buildTestOggPage(segments, payload []byte) []byte {
	buf := make([]byte, oggHeaderSize+len(segments)+len(payload))
	copy(buf[0:4], "OggS")
	buf[4] = 0
	binary.LittleEndian.PutUint64(buf[6:14], 960)
	buf[26] = byte(len(segments))
	copy(buf[oggHeaderSize:], segments)
	copy(buf[oggHeaderSize+len(segments):], payload)
	return buf
}

func pageWithPackets(packets ...[]byte) []byte {
	var segs, payload []byte
	for _, pkt := range packets {
		remaining := pkt
		for len(remaining) >= 255 {
			segs = append(segs, 255)
			remaining = remaining[255:]
		}
		segs = append(segs, byte(len(remaining)))
		payload = append(payload, pkt...)
	}
	return buildTestOggPage(segs, payload)
}

func TestOggPacketReaderExtracts20msPackets(t *testing.T) {
	head := buildTestOggPage([]byte{8}, []byte("OpusHead"))
	tags := buildTestOggPage([]byte{8}, []byte("OpusTags"))
	p1 := []byte{0xf8, 0xff, 0xfe, 1, 2, 3}
	p2 := bytes.Repeat([]byte{0xab}, 300) // 255 + 45, one packet
	p3 := []byte{0xfc, 9, 9}
	var data []byte
	data = append(data, head...)
	data = append(data, tags...)
	data = append(data, pageWithPackets(p1, p2, p3)...)

	r := newOggPacketReader(bytes.NewReader(data))
	got1, err := r.Next()
	if err != nil || !bytes.Equal(got1, p1) {
		t.Fatalf("packet 1 = %x, %v", got1, err)
	}
	got2, err := r.Next()
	if err != nil || !bytes.Equal(got2, p2) {
		t.Fatalf("packet 2 len=%d err=%v", len(got2), err)
	}
	got3, err := r.Next()
	if err != nil || !bytes.Equal(got3, p3) {
		t.Fatalf("packet 3 = %x, %v", got3, err)
	}
	if _, err := r.Next(); !errors.Is(err, io.EOF) {
		t.Fatalf("end error = %v, want EOF", err)
	}
}

func TestOggPacketReaderSpansPagesAndRejectsBadHeaders(t *testing.T) {
	head := buildTestOggPage([]byte{8}, []byte("OpusHead"))
	tags := buildTestOggPage([]byte{8}, []byte("OpusTags"))
	big := bytes.Repeat([]byte{0x55}, 300)
	// A packet starts with 255 bytes on page 1 (continuation) and finishes on page 2.
	page1 := buildTestOggPage([]byte{255}, big[:255])
	page2 := buildTestOggPage([]byte{45}, big[255:])
	var data []byte
	data = append(data, head...)
	data = append(data, tags...)
	data = append(data, page1...)
	data = append(data, page2...)
	r := newOggPacketReader(bytes.NewReader(data))
	got, err := r.Next()
	if err != nil || !bytes.Equal(got, big) {
		t.Fatalf("spanning packet len=%d err=%v", len(got), err)
	}

	bad := newOggPacketReader(bytes.NewReader(buildTestOggPage([]byte{4}, []byte("NOPE"))))
	if _, err := bad.Next(); err == nil {
		t.Fatal("non-OpusHead first packet accepted")
	}
	badMagic := newOggPacketReader(bytes.NewReader([]byte("XggS")))
	if _, err := badMagic.Next(); err == nil {
		t.Fatal("bad OggS accepted")
	}
}

type sentPacket struct {
	payload string
	seq     uint16
	ts      uint32
	marker  bool
}

type pacerTestClock struct {
	mu            sync.Mutex
	now           time.Time
	ticks         chan time.Time
	tickDone      chan struct{}
	tickerCreated chan struct{}
	tickerCalls   int
}

func newPacerTestClock() *pacerTestClock {
	return &pacerTestClock{
		now:           time.Unix(0, 0),
		ticks:         make(chan time.Time, 8),
		tickDone:      make(chan struct{}, 8),
		tickerCreated: make(chan struct{}, 1),
	}
}

func (c *pacerTestClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *pacerTestClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func (c *pacerTestClock) clock() pacerClock {
	return pacerClock{
		Now: c.Now,
		NewTicker: func() (<-chan time.Time, func()) {
			c.mu.Lock()
			c.tickerCalls++
			c.mu.Unlock()
			select {
			case c.tickerCreated <- struct{}{}:
			default:
			}
			return c.ticks, func() {}
		},
		TickDone: func() {
			select {
			case c.tickDone <- struct{}{}:
			default:
			}
		},
	}
}

func (c *pacerTestClock) calls() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.tickerCalls
}

func (c *pacerTestClock) waitTicker(t *testing.T) {
	t.Helper()
	select {
	case <-c.tickerCreated:
	case <-time.After(time.Second):
		t.Fatal("ticker was not started")
	}
}

func (c *pacerTestClock) sendTick(t *testing.T) {
	t.Helper()
	select {
	case c.ticks <- time.Unix(0, 0):
	case <-time.After(time.Second):
		t.Fatal("timed out sending tick")
	}
}

func (c *pacerTestClock) waitTickDone(t *testing.T) {
	t.Helper()
	select {
	case <-c.tickDone:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for tick processing")
	}
}

type pacerResult struct {
	stats pacerStats
	err   error
}

type pacerRun struct {
	cancel   context.CancelFunc
	q        *packetQueue
	clock    *pacerTestClock
	out      chan sentPacket
	finished chan struct{}
	mu       sync.Mutex
	result   pacerResult
}

func (r *pacerRun) waitFinished(t *testing.T) pacerResult {
	t.Helper()
	select {
	case <-r.finished:
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.result
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for pacer")
		return pacerResult{}
	}
}

func startPacer(t *testing.T, q *packetQueue, initialSeq uint16, initialTS uint32, prebuffer int, send sendRTPFunc) *pacerRun {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	clock := newPacerTestClock()
	run := &pacerRun{
		cancel:   cancel,
		q:        q,
		clock:    clock,
		out:      make(chan sentPacket, 32),
		finished: make(chan struct{}),
	}
	if send == nil {
		send = func(payload []byte, seq uint16, ts uint32, marker bool) error {
			run.out <- sentPacket{payload: string(payload), seq: seq, ts: ts, marker: marker}
			return nil
		}
	}
	go func() {
		stats, err := paceRTP(ctx, q, initialSeq, initialTS, prebuffer, send, clock.clock())
		run.mu.Lock()
		run.result = pacerResult{stats: stats, err: err}
		run.mu.Unlock()
		close(run.finished)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-run.finished:
		case <-time.After(2 * time.Second):
		}
	})
	return run
}

func (r *pacerRun) next(t *testing.T) sentPacket {
	t.Helper()
	select {
	case pkt := <-r.out:
		return pkt
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for paced packet")
		return sentPacket{}
	}
}

func (r *pacerRun) expectNoPacket(t *testing.T) {
	t.Helper()
	select {
	case pkt := <-r.out:
		t.Fatalf("unexpected paced packet: %+v", pkt)
	default:
	}
}

func (r *pacerRun) stop(t *testing.T) pacerStats {
	t.Helper()
	r.cancel()
	res := r.waitFinished(t)
	if !errors.Is(res.err, context.Canceled) {
		t.Fatalf("paceRTP exit = %v, want context.Canceled", res.err)
	}
	return res.stats
}

func pushSeq(q *packetQueue, seqs ...uint64) {
	for _, seq := range seqs {
		q.Push(audioPacket{seq: seq, data: []byte{byte(seq)}})
	}
}

func TestPacketQueueDropsOldestAndKeepsFresh(t *testing.T) {
	q := newPacketQueue(3)
	pushSeq(q, 0, 1, 2, 3, 4)
	if got := q.Dropped(); got != 2 {
		t.Fatalf("dropped = %d, want 2", got)
	}
	if got := q.MaxDepth(); got != 3 {
		t.Fatalf("max depth = %d, want 3", got)
	}
	for _, want := range []uint64{2, 3, 4} {
		pkt, ok := q.Pop()
		if !ok || pkt.seq != want {
			t.Fatalf("Pop() = seq %d ok=%v, want seq %d", pkt.seq, ok, want)
		}
	}
	if _, ok := q.Pop(); ok {
		t.Fatal("queue not empty after pop")
	}
}

func TestPaceRTPObservedReportsAnomalyAndInterval(t *testing.T) {
	q := newPacketQueue(4)
	pushSeq(q, 0)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	clock := newPacerTestClock()
	reports := make(chan pacerReport, 4)
	finished := make(chan pacerResult, 1)
	go func() {
		stats, err := paceRTPObserved(ctx, q, 10, 1000, 1, func([]byte, uint16, uint32, bool) error {
			return nil
		}, clock.clock(), func(report pacerReport) {
			reports <- report
		})
		finished <- pacerResult{stats: stats, err: err}
	}()
	clock.waitTicker(t)

	// Empty pacing tick: one underrun should be reported immediately.
	clock.Advance(rtpFrameDuration)
	clock.sendTick(t)
	clock.waitTickDone(t)
	select {
	case report := <-reports:
		if report.Kind != pacerReportAnomaly || report.Stats.Underruns != 1 {
			t.Fatalf("anomaly report = %+v, want one underrun", report)
		}
		if report.Stats.MaxQueueDepth != 1 {
			t.Fatalf("anomaly max queue depth = %d, want 1", report.Stats.MaxQueueDepth)
		}
	case <-time.After(time.Second):
		t.Fatal("underrun was not reported")
	}

	// The next tick reaches the 30-second heartbeat, with interval counts.
	clock.Advance(pacerStatsInterval - rtpFrameDuration)
	clock.sendTick(t)
	clock.waitTickDone(t)
	select {
	case report := <-reports:
		if report.Kind != pacerReportInterval || report.Elapsed != pacerStatsInterval {
			t.Fatalf("interval report = %+v, want a 30-second report", report)
		}
		if report.Stats.Sent != 1 || report.Stats.Underruns != 1 {
			t.Fatalf("interval stats = %+v, want sent=1 underruns=1", report.Stats)
		}
	case <-time.After(time.Second):
		t.Fatal("30-second stats were not reported")
	}

	cancel()
	select {
	case result := <-finished:
		if !errors.Is(result.err, context.Canceled) {
			t.Fatalf("paceRTPObserved error = %v, want context.Canceled", result.err)
		}
	case <-time.After(time.Second):
		t.Fatal("observed pacer did not stop")
	}
}

func TestPacerLogReporterRateLimitsWarnings(t *testing.T) {
	var logs bytes.Buffer
	reporter := pacerLogReporter{
		log: slog.New(slog.NewTextHandler(&logs, nil)),
	}
	report := pacerReport{
		Kind: pacerReportAnomaly,
		Stats: pacerStats{
			Underruns: 1,
		},
	}
	reporter.observe(report)
	report.Elapsed = 10 * time.Second
	report.Stats.Underruns++
	reporter.observe(report) // suppressed inside the 30-second window
	report.Elapsed = 30 * time.Second
	report.Stats.Underruns++
	reporter.observe(report)

	output := logs.String()
	if got := strings.Count(output, "webrtc media anomaly"); got != 2 {
		t.Fatalf("warning count = %d, want 2:\n%s", got, output)
	}
	if !strings.Contains(output, "suppressedAnomalies=1") {
		t.Fatalf("rate-limited warning did not report suppressed anomalies:\n%s", output)
	}
}

func TestPaceRTPQueueDropSignalsTimestampJump(t *testing.T) {
	q := newPacketQueue(3)
	r := startPacer(t, q, 10, 1000, 2, nil)
	pushSeq(q, 0, 1)
	first := r.next(t)
	if first.payload != "\x00" || first.seq != 10 || first.ts != 1000 || !first.marker {
		t.Fatalf("first = %+v", first)
	}
	r.clock.waitTicker(t)

	// Queue currently has seq1; pushing 2,3,4 evicts seq1 (drop-oldest).
	pushSeq(q, 2, 3, 4)
	if q.Dropped() != 1 {
		t.Fatalf("queue dropped = %d, want 1", q.Dropped())
	}
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	second := r.next(t)
	r.clock.waitTickDone(t)
	if second.seq != 11 || second.ts != 1000+2*rtpFrameSamples || second.payload != "\x02" || !second.marker {
		t.Fatalf("after queue drop = %+v", second)
	}
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	third := r.next(t)
	r.clock.waitTickDone(t)
	if third.seq != 12 || third.ts != second.ts+rtpFrameSamples || third.payload != "\x03" || third.marker {
		t.Fatalf("third = %+v", third)
	}
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	fourth := r.next(t)
	r.clock.waitTickDone(t)
	if fourth.payload != "\x04" || fourth.ts != third.ts+rtpFrameSamples || fourth.marker {
		t.Fatalf("fourth = %+v", fourth)
	}
	stats := r.stop(t)
	if stats.Sent != 4 || stats.DroppedQueue != 1 || stats.Discontinuities != 1 {
		t.Fatalf("stats = %+v", stats)
	}
}

func TestPaceRTPBackpressureDropsStaleAndIgnoresBurstTick(t *testing.T) {
	q := newPacketQueue(4)
	started := make(chan struct{})
	release := make(chan struct{})
	out := make(chan sentPacket, 16)
	r := startPacer(t, q, 10, 1000, 2, func(payload []byte, seq uint16, ts uint32, marker bool) error {
		pkt := sentPacket{payload: string(payload), seq: seq, ts: ts, marker: marker}
		if len(payload) == 1 && payload[0] == 1 {
			close(started)
			<-release
		}
		out <- pkt
		return nil
	})
	read := func() sentPacket {
		t.Helper()
		select {
		case pkt := <-out:
			return pkt
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for sent packet")
			return sentPacket{}
		}
	}

	pushSeq(q, 0, 1)
	if pkt := read(); pkt.seq != 10 || pkt.ts != 1000 || !pkt.marker {
		t.Fatalf("first = %+v", pkt)
	}
	r.clock.waitTicker(t)
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("second send did not start")
	}

	// Sender is blocked. Keep producing: queue keeps only the newest 4 and
	// drops seq2 (oldest), then time advances 120 ms.
	pushSeq(q, 2, 3, 4, 5, 6)
	if q.Dropped() != 1 {
		t.Fatalf("queue dropped = %d, want 1", q.Dropped())
	}
	r.clock.Advance(120 * time.Millisecond)
	close(release)
	if pkt := read(); pkt.seq != 11 || pkt.ts != 1000+rtpFrameSamples || pkt.marker {
		t.Fatalf("blocked packet = %+v", pkt)
	}
	r.clock.waitTickDone(t)

	// The next tick is 120 ms late: seq3,4,5 are stale and dropped; only the
	// freshest packet seq6 is sent with a five-frame timestamp jump.
	r.clock.sendTick(t)
	pkt := read()
	r.clock.waitTickDone(t)
	if pkt.seq != 12 || pkt.payload != "\x06" || pkt.ts != 1000+6*rtpFrameSamples || !pkt.marker {
		t.Fatalf("fresh packet after backpressure = %+v", pkt)
	}
	// A second buffered tick at the same instant must not burst another packet.
	pushSeq(q, 7)
	r.clock.sendTick(t)
	r.clock.waitTickDone(t)
	r.expectNoPacket(t)

	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	next := read()
	r.clock.waitTickDone(t)
	if next.seq != 13 || next.payload != "\x07" || next.ts != 1000+7*rtpFrameSamples || next.marker {
		t.Fatalf("packet after skipped burst tick = %+v", next)
	}
	stats := r.stop(t)
	if stats.Sent != 4 || stats.DroppedQueue != 1 || stats.DroppedStale != 3 || stats.Discontinuities != 1 {
		t.Fatalf("stats = %+v", stats)
	}
}

func TestPaceRTPStaleFirstTickDoesNotBurst(t *testing.T) {
	q := newPacketQueue(4)
	clock := newPacerTestClock()
	// Simulate a stale tick buffered before the pacer begins reading ticks.
	clock.ticks <- clock.Now()
	ctx, cancel := context.WithCancel(context.Background())
	out := make(chan sentPacket, 8)
	finished := make(chan struct{})
	var (
		stats pacerStats
		err   error
	)
	go func() {
		stats, err = paceRTP(ctx, q, 10, 1000, 2, func(payload []byte, seq uint16, ts uint32, marker bool) error {
			out <- sentPacket{payload: string(payload), seq: seq, ts: ts, marker: marker}
			return nil
		}, clock.clock())
		close(finished)
	}()
	defer cancel()

	// Ticker must not be created while waiting for the prebuffer.
	if got := clock.calls(); got != 0 {
		t.Fatalf("ticker calls before prebuffer = %d, want 0", got)
	}
	pushSeq(q, 0, 1)
	select {
	case first := <-out:
		if first.seq != 10 || first.ts != 1000 || !first.marker {
			t.Fatalf("first = %+v", first)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for first packet")
	}
	clock.waitTicker(t)
	if got := clock.calls(); got != 1 {
		t.Fatalf("ticker calls = %d, want 1", got)
	}
	// The buffered stale tick has the same timestamp as the first send and
	// must be ignored without emitting a second packet.
	clock.waitTickDone(t)
	select {
	case pkt := <-out:
		t.Fatalf("stale first tick emitted %+v", pkt)
	default:
	}

	clock.Advance(20 * time.Millisecond)
	clock.sendTick(t)
	select {
	case second := <-out:
		if second.seq != 11 || second.ts != 1000+rtpFrameSamples || second.marker {
			t.Fatalf("second = %+v", second)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for second packet")
	}
	clock.waitTickDone(t)

	cancel()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("paceRTP did not stop")
	}
	if !errors.Is(err, context.Canceled) || stats.Sent != 2 {
		t.Fatalf("paceRTP result = %+v err=%v", stats, err)
	}
}

func TestPaceRTPGapDoesNotDoubleCountTimestamp(t *testing.T) {
	q := newPacketQueue(4)
	r := startPacer(t, q, 10, 1000, 1, nil)
	pushSeq(q, 0)
	if pkt := r.next(t); pkt.seq != 10 || pkt.ts != 1000 || !pkt.marker {
		t.Fatalf("first = %+v", pkt)
	}
	r.clock.waitTicker(t)

	// Two empty ticks mark one underrun and do not advance the RTP clock twice.
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	r.clock.waitTickDone(t)
	r.expectNoPacket(t)
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	r.clock.waitTickDone(t)
	r.expectNoPacket(t)

	pushSeq(q, 1)
	r.clock.sendTick(t)
	second := r.next(t)
	r.clock.waitTickDone(t)
	if second.seq != 11 || second.ts != 1000+rtpFrameSamples || second.payload != "\x01" || !second.marker {
		t.Fatalf("packet after gap = %+v", second)
	}
	stats := r.stop(t)
	if stats.Sent != 2 || stats.Underruns != 1 || stats.Discontinuities != 1 {
		t.Fatalf("stats = %+v", stats)
	}
}

func TestPaceRTPRecoversWhenSourceClockPauses(t *testing.T) {
	q := newPacketQueue(4)
	r := startPacer(t, q, 10, 1000, 1, nil)
	pushSeq(q, 0)
	r.next(t)
	r.clock.waitTicker(t)
	r.clock.Advance(time.Second)
	r.clock.sendTick(t)
	r.clock.waitTickDone(t)
	// Capture restarts at normal speed without replaying the missing second.
	for i := uint64(1); i <= 3; i++ {
		pushSeq(q, i)
		r.clock.Advance(rtpFrameDuration)
		r.clock.sendTick(t)
		r.clock.waitTickDone(t)
		pkt := r.next(t)
		if pkt.ts != 1000+uint32(i)*rtpFrameSamples || pkt.marker != (i == 1) {
			t.Fatalf("packet %d after source pause = %+v", i, pkt)
		}
	}
	r.stop(t)
}

func TestPaceRTPPrebufferAndEOF(t *testing.T) {
	q := newPacketQueue(4)
	r := startPacer(t, q, 10, 1000, 2, nil)
	pushSeq(q, 0, 1)
	if pkt := r.next(t); pkt.seq != 10 || pkt.ts != 1000 || !pkt.marker {
		t.Fatalf("first = %+v", pkt)
	}
	r.clock.waitTicker(t)
	q.Close()
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	if pkt := r.next(t); pkt.seq != 11 || pkt.ts != 1000+rtpFrameSamples || pkt.marker {
		t.Fatalf("second = %+v", pkt)
	}
	r.clock.waitTickDone(t)
	r.clock.Advance(20 * time.Millisecond)
	r.clock.sendTick(t)
	res := r.waitFinished(t)
	if !errors.Is(res.err, io.EOF) || res.stats.Sent != 2 {
		t.Fatalf("EOF result = %+v err=%v", res.stats, res.err)
	}
}

func TestPaceRTPAbsorbsBurstWithinQueueCapacity(t *testing.T) {
	q := newPacketQueue(packetQueueSize)
	r := startPacer(t, q, 10, 1000, rtpPrebuffer, nil)

	// A four-frame startup/scheduler burst fits the bounded four-slot queue
	// without a drop or discontinuity; steady packets are emitted one per tick.
	pushSeq(q, 0, 1, 2, 3)
	first := r.next(t)
	if first.seq != 10 || first.ts != 1000 || first.payload != "\x00" || !first.marker {
		t.Fatalf("first = %+v", first)
	}
	r.clock.waitTicker(t)
	for i := uint64(1); i < 4; i++ {
		r.clock.Advance(rtpFrameDuration)
		r.clock.sendTick(t)
		pkt := r.next(t)
		r.clock.waitTickDone(t)
		if pkt.seq != uint16(10+i) ||
			pkt.ts != 1000+uint32(i)*rtpFrameSamples ||
			pkt.payload != string([]byte{byte(i)}) || pkt.marker {
			t.Fatalf("burst packet %d = %+v", i, pkt)
		}
	}
	stats := r.stop(t)
	if stats.Sent != 4 || stats.DroppedQueue != 0 || stats.DroppedStale != 0 ||
		stats.Underruns != 0 || stats.Discontinuities != 0 {
		t.Fatalf("stats = %+v, want four contiguous sends without drops or gaps", stats)
	}
}

func TestReadOggPacketsSkipsPrimingPackets(t *testing.T) {
	head := buildTestOggPage([]byte{8}, []byte("OpusHead"))
	tags := buildTestOggPage([]byte{8}, []byte("OpusTags"))
	payload := func(b byte) []byte { return []byte{b, 0xaa} }
	var data []byte
	data = append(data, head...)
	data = append(data, tags...)
	data = append(data, pageWithPackets(payload(1), payload(2), payload(3), payload(4))...)

	q := newPacketQueue(4)
	err := readOggPacketsFrom(context.Background(), newOggPacketReader(bytes.NewReader(data)), q, 2)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("readOggPacketsFrom() error = %v, want EOF", err)
	}
	for i, want := range [][]byte{payload(3), payload(4)} {
		got, ok := q.Pop()
		if !ok || got.seq != uint64(i) || !bytes.Equal(got.data, want) {
			t.Fatalf("packet %d = seq %d data %x ok=%v, want seq %d data %x", i, got.seq, got.data, ok, i, want)
		}
	}
	if pkt, ok := q.Pop(); ok {
		t.Fatalf("unexpected packet after skipped stream: %+v", pkt)
	}
}
