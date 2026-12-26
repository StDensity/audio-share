package webrtc

import (
	"context"
	"io"
	"sync"
	"time"
)

const (
	rtpFrameDuration   = 20 * time.Millisecond
	rtpFrameSamples    = 960 // 48 kHz * 20 ms
	rtpPrebuffer       = 2   // 40 ms cushion; avoids starvation between 20 ms timers
	maxPacketAge       = 2 * rtpFrameDuration
	minSendGap         = rtpFrameDuration * 3 / 4
	pacerStatsInterval = 30 * time.Second
)

// audioPacket is one 20 ms Opus packet plus its monotonically increasing
// source sequence number. The source sequence survives queue drops so the RTP
// timestamp can jump by the exact number of skipped samples.
type audioPacket struct {
	seq  uint64
	data []byte
}

// packetQueue is a small, bounded, drop-oldest queue. Keeping the newest
// packets bounds latency and preserves fresh audio when the producer outruns a
// blocked sender; Dropped reports every evicted packet.
type packetQueue struct {
	mu       sync.Mutex
	items    []audioPacket
	max      int
	closed   bool
	dropped  uint64
	maxDepth int
	notify   chan struct{}
}

func newPacketQueue(max int) *packetQueue {
	if max < 1 {
		max = 1
	}
	return &packetQueue{
		items:  make([]audioPacket, 0, max),
		max:    max,
		notify: make(chan struct{}, 1),
	}
}

func (q *packetQueue) Push(pkt audioPacket) {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	if len(q.items) >= q.max {
		copy(q.items, q.items[1:])
		q.items[len(q.items)-1] = audioPacket{}
		q.items = q.items[:len(q.items)-1]
		q.dropped++
	}
	q.items = append(q.items, pkt)
	if len(q.items) > q.maxDepth {
		q.maxDepth = len(q.items)
	}
	q.mu.Unlock()
	q.signal()
}

func (q *packetQueue) Close() {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	q.signal()
}

func (q *packetQueue) signal() {
	select {
	case q.notify <- struct{}{}:
	default:
	}
}

func (q *packetQueue) Notify() <-chan struct{} { return q.notify }

func (q *packetQueue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.items)
}

func (q *packetQueue) Closed() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.closed
}

func (q *packetQueue) Dropped() uint64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.dropped
}

func (q *packetQueue) MaxDepth() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.maxDepth
}

func (q *packetQueue) Pop() (audioPacket, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.items) == 0 {
		return audioPacket{}, false
	}
	pkt := q.items[0]
	copy(q.items, q.items[1:])
	q.items[len(q.items)-1] = audioPacket{}
	q.items = q.items[:len(q.items)-1]
	return pkt, true
}

type pacerStats struct {
	Sent            uint64
	DroppedQueue    uint64
	DroppedStale    uint64
	Underruns       uint64
	Discontinuities uint64
	SendErrors      uint64
	QueueDepth      int
	MaxQueueDepth   int
}

type pacerReportKind uint8

const (
	pacerReportAnomaly pacerReportKind = iota + 1
	pacerReportInterval
)

type pacerReport struct {
	Kind    pacerReportKind
	Stats   pacerStats
	Elapsed time.Duration
}

type pacerClock struct {
	Now       func() time.Time
	NewTicker func() (<-chan time.Time, func())
	// TickDone is an optional test synchronization hook invoked after a tick
	// has been fully handled (including skipped or empty ticks).
	TickDone func()
}

func realPacerClock() pacerClock {
	return pacerClock{
		Now: time.Now,
		NewTicker: func() (<-chan time.Time, func()) {
			t := time.NewTicker(rtpFrameDuration)
			return t.C, t.Stop
		},
	}
}

type sendRTPFunc func(payload []byte, seq uint16, ts uint32, marker bool) error

// paceRTP sends at most one fresh 20 ms Opus packet per 20 ms tick. RTP
// timestamps are derived from each packet's source sequence, so queue/stale
// drops advance the timestamp by exactly the skipped 20 ms frames and never
// double-count empty ticks. Marker is set on the first packet and after any
// drop or gap. The ticker starts only after the prebuffer and first send, so a
// tick buffered during prebuffer startup cannot trigger an immediate burst.
func paceRTP(
	ctx context.Context,
	q *packetQueue,
	initialSeq uint16,
	initialTS uint32,
	prebuffer int,
	send sendRTPFunc,
	clk pacerClock,
) (pacerStats, error) {
	return paceRTPObserved(ctx, q, initialSeq, initialTS, prebuffer, send, clk, nil)
}

func paceRTPObserved(
	ctx context.Context,
	q *packetQueue,
	initialSeq uint16,
	initialTS uint32,
	prebuffer int,
	send sendRTPFunc,
	clk pacerClock,
	observe func(pacerReport),
) (pacerStats, error) {
	if clk.Now == nil {
		clk.Now = time.Now
	}
	if clk.NewTicker == nil {
		clk.NewTicker = realPacerClock().NewTicker
	}
	stats := pacerStats{}
	if prebuffer < 1 {
		prebuffer = 1
	}
	var (
		startedAt        time.Time
		lastReportAt     time.Time
		previousObserved pacerStats
	)
	refreshStats := func() {
		stats.DroppedQueue = q.Dropped()
		stats.QueueDepth = q.Len()
		stats.MaxQueueDepth = q.MaxDepth()
	}
	reportProgress := func(now time.Time) {
		if observe == nil {
			return
		}
		refreshStats()
		if pacerStatsHasNewAnomaly(stats, previousObserved) {
			observe(pacerReport{
				Kind:    pacerReportAnomaly,
				Stats:   stats,
				Elapsed: now.Sub(startedAt),
			})
		}
		previousObserved = stats
		if now.Sub(lastReportAt) >= pacerStatsInterval {
			observe(pacerReport{
				Kind:    pacerReportInterval,
				Stats:   stats,
				Elapsed: now.Sub(startedAt),
			})
			lastReportAt = now
		}
	}
	finish := func(err error) (pacerStats, error) {
		refreshStats()
		return stats, err
	}

	for {
		n := q.Len()
		if n >= prebuffer {
			break
		}
		if q.Closed() {
			if n == 0 {
				return finish(io.EOF)
			}
			break
		}
		select {
		case <-ctx.Done():
			return finish(ctx.Err())
		case <-q.Notify():
		}
	}

	first, ok := q.Pop()
	if !ok {
		return finish(io.EOF)
	}
	baseSeq := first.seq
	baseTS := initialTS
	firstSendTime := clk.Now()
	startedAt = firstSendTime
	lastReportAt = startedAt
	if err := send(first.data, initialSeq, baseTS, true); err != nil {
		stats.SendErrors++
		reportProgress(firstSendTime)
		return finish(err)
	}
	stats.Sent++
	lastSentSource := first.seq
	lastSendTime := firstSendTime
	rtpSeq := initialSeq + 1
	gap := false

	ticks, stop := clk.NewTicker()
	if stop != nil {
		defer stop()
	}
	tickDone := func() {
		if clk.TickDone != nil {
			clk.TickDone()
		}
	}

	for {
		select {
		case <-ctx.Done():
			return finish(ctx.Err())
		case <-ticks:
			now := clk.Now()
			// A delayed send can leave a stale tick buffered. Do not burst a
			// second packet immediately after recovering.
			if now.Sub(lastSendTime) < minSendGap {
				reportProgress(now)
				tickDone()
				continue
			}

			var pkt audioPacket
			for {
				next, ok := q.Pop()
				if !ok {
					break
				}
				ideal := firstSendTime.Add(time.Duration(next.seq-baseSeq) * rtpFrameDuration)
				if now.Sub(ideal) >= maxPacketAge {
					gap = true
					if q.Len() > 0 {
						stats.DroppedStale++
						continue
					}
					// Capture can pause without advancing the source sequence.
					// Rebase pacing at the newest frame or every subsequent
					// frame will be late too. Keep RTP on the sample clock.
					firstSendTime = now.Add(-time.Duration(next.seq-baseSeq) * rtpFrameDuration)
				}
				pkt = next
				break
			}

			if pkt.data == nil {
				if q.Closed() && q.Len() == 0 {
					reportProgress(now)
					tickDone()
					return finish(io.EOF)
				}
				if !gap {
					gap = true
					stats.Underruns++
				}
				reportProgress(now)
				tickDone()
				continue
			}

			marker := gap || pkt.seq != lastSentSource+1
			ts := baseTS + uint32((pkt.seq-baseSeq)*rtpFrameSamples)
			if err := send(pkt.data, rtpSeq, ts, marker); err != nil {
				stats.SendErrors++
				reportProgress(now)
				tickDone()
				return finish(err)
			}
			stats.Sent++
			if marker {
				stats.Discontinuities++
			}
			gap = false
			lastSentSource = pkt.seq
			lastSendTime = now
			rtpSeq++
			reportProgress(now)
			tickDone()
		}
	}
}

func pacerStatsHasNewAnomaly(current, previous pacerStats) bool {
	return current.DroppedQueue > previous.DroppedQueue ||
		current.DroppedStale > previous.DroppedStale ||
		current.Underruns > previous.Underruns ||
		current.Discontinuities > previous.Discontinuities ||
		current.SendErrors > previous.SendErrors
}
