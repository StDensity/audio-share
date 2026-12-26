package main

import (
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- fake clock ------------------------------------------------------------

type fakeClock struct {
	mu      sync.Mutex
	now     time.Time
	timers  []*fakeTimer
	tickers []*fakeTicker
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) NewTimer(d time.Duration) Timer {
	if d <= 0 {
		d = time.Nanosecond
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{mu: &c.mu, ch: make(chan time.Time, 1), deadline: c.now.Add(d)}
	c.timers = append(c.timers, t)
	return t
}

func (c *fakeClock) NewTicker(d time.Duration) Ticker {
	if d <= 0 {
		d = time.Nanosecond
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTicker{mu: &c.mu, ch: make(chan time.Time, 1), period: d, next: c.now.Add(d)}
	c.tickers = append(c.tickers, t)
	return t
}

// Advance moves virtual time forward and fires due timers and tickers. Ticker
// ticks are coalesced like the real runtime's buffered ticker channel.
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	now := c.now

	kept := c.timers[:0]
	for _, t := range c.timers {
		if t.stopped {
			continue
		}
		if !t.deadline.After(now) {
			t.stopped = true
			select {
			case t.ch <- t.deadline:
			default:
			}
			continue
		}
		kept = append(kept, t)
	}
	c.timers = kept

	for _, t := range c.tickers {
		if t.stopped {
			continue
		}
		for !t.next.After(now) {
			select {
			case t.ch <- t.next:
			default:
			}
			t.next = t.next.Add(t.period)
		}
	}
}

type fakeTimer struct {
	mu       *sync.Mutex
	ch       chan time.Time
	deadline time.Time
	stopped  bool
}

func (t *fakeTimer) C() <-chan time.Time { return t.ch }

func (t *fakeTimer) Stop() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.stopped = true
}

type fakeTicker struct {
	mu      *sync.Mutex
	ch      chan time.Time
	period  time.Duration
	next    time.Time
	stopped bool
}

func (t *fakeTicker) C() <-chan time.Time { return t.ch }

func (t *fakeTicker) Stop() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.stopped = true
}

// ---- fake process and launcher --------------------------------------------

type fakeProcess struct {
	pid int

	mu        sync.Mutex
	done      chan struct{}
	exitErr   error
	signals   []Signal
	sigCh     chan Signal
	termExits bool
	killExits bool
	exitOnce  sync.Once
}

func newFakeProcess(pid int) *fakeProcess {
	return &fakeProcess{
		pid:       pid,
		done:      make(chan struct{}),
		sigCh:     make(chan Signal, 16),
		killExits: true,
	}
}

func (p *fakeProcess) Pid() int { return p.pid }

func (p *fakeProcess) Wait() error {
	<-p.done
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.exitErr
}

func (p *fakeProcess) SignalGroup(sig Signal) error {
	p.mu.Lock()
	p.signals = append(p.signals, sig)
	term, kill := p.termExits, p.killExits
	p.mu.Unlock()

	select {
	case p.sigCh <- sig:
	default:
	}

	switch sig {
	case SignalTERM:
		if term {
			p.exit(nil)
		}
	case SignalKILL:
		if kill {
			p.exit(nil)
		}
	}
	return nil
}

func (p *fakeProcess) exit(err error) {
	p.exitOnce.Do(func() {
		p.mu.Lock()
		p.exitErr = err
		p.mu.Unlock()
		close(p.done)
	})
}

func (p *fakeProcess) hasSignal(want Signal) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, got := range p.signals {
		if got == want {
			return true
		}
	}
	return false
}

type fakeLauncher struct {
	mu      sync.Mutex
	starts  int
	procs   []*fakeProcess
	err     error
	nextPID int

	termExits bool
	killExits bool
}

func newFakeLauncher() *fakeLauncher {
	return &fakeLauncher{nextPID: 1000, killExits: true}
}

func (l *fakeLauncher) Start() (Process, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.starts++
	if l.err != nil {
		return nil, l.err
	}
	l.nextPID++
	p := newFakeProcess(l.nextPID)
	p.termExits = l.termExits
	p.killExits = l.killExits
	l.procs = append(l.procs, p)
	return p, nil
}

func (l *fakeLauncher) startCount() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.starts
}

func (l *fakeLauncher) lastProcess() *fakeProcess {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.procs) == 0 {
		return nil
	}
	return l.procs[len(l.procs)-1]
}

func (l *fakeLauncher) setErr(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.err = err
}

// ---- fake probe ------------------------------------------------------------

type fakeProbe struct {
	mu                 sync.Mutex
	ready              bool
	playing            bool
	loginRequired      bool
	loginRequiredAfter int
	loginRequiredCalls int
	readyErr           error
	playingErr         error
	loginErr           error
}

func (p *fakeProbe) Ready() (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ready, p.readyErr
}

func (p *fakeProbe) Playing() (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.playing, p.playingErr
}

func (p *fakeProbe) LoginRequired() (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.loginRequiredAfter > 0 {
		if p.loginRequiredCalls >= p.loginRequiredAfter {
			return false, p.loginErr
		}
		p.loginRequiredCalls++
	}
	return p.loginRequired, p.loginErr
}

func (p *fakeProbe) setLoginRequired(v bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loginRequired = v
}

func (p *fakeProbe) setReady(v bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.ready = v
}

func (p *fakeProbe) setPlaying(v bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.playing = v
}

func (p *fakeProbe) setPlayingErr(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.playingErr = err
}

// ---- fake process table (adoption) ----------------------------------------

type fakeProcTable struct {
	mu        sync.Mutex
	live      map[int]ProcInfo
	errs      map[int]error
	scanned   *ProcInfo
	scanErr   error
	described map[int]ProcInfo
	adopted   map[int]*fakeProcess

	adoptTermExits bool
	adoptKillExits bool
}

func newFakeProcTable() *fakeProcTable {
	return &fakeProcTable{
		live:           make(map[int]ProcInfo),
		errs:           make(map[int]error),
		described:      make(map[int]ProcInfo),
		adopted:        make(map[int]*fakeProcess),
		adoptTermExits: true,
		adoptKillExits: true,
	}
}

func (p *fakeProcTable) setLive(info ProcInfo) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.live[info.Pid] = info
}

func (p *fakeProcTable) setLookupErr(pid int, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.errs[pid] = err
}

func (p *fakeProcTable) setScan(info ProcInfo) {
	p.mu.Lock()
	defer p.mu.Unlock()
	cp := info
	p.scanned = &cp
}

func (p *fakeProcTable) setScanErr(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.scanErr = err
}

func (p *fakeProcTable) setDescribed(info ProcInfo) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.described[info.Pid] = info
}

func (p *fakeProcTable) Lookup(pid int, _ string) (ProcInfo, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.errs[pid]; err != nil {
		return ProcInfo{}, err
	}
	info, ok := p.live[pid]
	if !ok {
		return ProcInfo{}, errProcNotFound
	}
	return info, nil
}

func (p *fakeProcTable) Scan(_ string) (ProcInfo, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.scanErr != nil {
		return ProcInfo{}, false, p.scanErr
	}
	if p.scanned == nil {
		return ProcInfo{}, false, nil
	}
	return *p.scanned, true, nil
}

func (p *fakeProcTable) Describe(pid int) (ProcInfo, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if info, ok := p.described[pid]; ok {
		return info, nil
	}
	if info, ok := p.live[pid]; ok {
		return info, nil
	}
	return ProcInfo{Pid: pid}, nil
}

func (p *fakeProcTable) Adopt(info ProcInfo) Process {
	p.mu.Lock()
	defer p.mu.Unlock()
	if proc, ok := p.adopted[info.Pid]; ok {
		return proc
	}
	proc := newFakeProcess(info.Pid)
	proc.termExits = p.adoptTermExits
	proc.killExits = p.adoptKillExits
	p.adopted[info.Pid] = proc
	return proc
}

func (p *fakeProcTable) adoptedProcess(pid int) *fakeProcess {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.adopted[pid]
}

// ---- test helpers ----------------------------------------------------------

func testConfig() Config {
	return Config{
		Token:              "0123456789abcdef",
		SpotifyBin:         "spotify",
		IdleTimeout:        5 * time.Second,
		StartTimeout:       10 * time.Second,
		StopTimeout:        5 * time.Second,
		MPRISName:          defaultMPRISName,
		StartProbeInterval: time.Second,
		IdleCheckInterval:  time.Second,
	}
}

func newTestAgent(t *testing.T, launcher *fakeLauncher, probe *fakeProbe, clock *fakeClock) *Agent {
	t.Helper()
	a, err := New(Options{
		Config:   testConfig(),
		Launcher: launcher,
		Probe:    probe,
		Clock:    clock,
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return a
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func waitForState(t *testing.T, a *Agent, want State) Status {
	t.Helper()
	var st Status
	waitFor(t, "state "+string(want), func() bool {
		st = a.Status()
		return st.State == want
	})
	return st
}

// advanceUntilState advances virtual time until the agent reaches want or the
// real-time deadline expires. Small steps let timers registered slightly later
// still fire.
func advanceUntilState(t *testing.T, c *fakeClock, a *Agent, want State, step time.Duration) Status {
	t.Helper()
	var st Status
	advanceUntil(t, c, func() bool {
		st = a.Status()
		return st.State == want
	}, step)
	return st
}

func advanceUntil(t *testing.T, c *fakeClock, cond func() bool, step time.Duration) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		c.Advance(step)
		time.Sleep(time.Millisecond)
	}
	t.Fatal("timed out advancing fake time")
}

func startReady(t *testing.T, a *Agent, probe *fakeProbe) Status {
	t.Helper()
	probe.setReady(true)
	st := a.Start()
	if st.State != StateStarting && st.State != StateReady {
		t.Fatalf("Start state = %s, want starting or ready", st.State)
	}
	return waitForState(t, a, StateReady)
}

func TestBoundedError(t *testing.T) {
	if got := boundedError(nil); got != "" {
		t.Fatalf("nil error = %q", got)
	}
	long := errors.New(strings.Repeat("a", maxErrorLength+20) + "\nsecond line")
	got := boundedError(long)
	if len([]rune(got)) > maxErrorLength {
		t.Fatalf("length = %d", len([]rune(got)))
	}
	if got == "" || got[len(got)-3:] != "..." {
		t.Fatalf("not truncated: %q", got)
	}
}
