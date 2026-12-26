package control

import (
	"sync"
	"time"
)

// rateLimiter is a small fixed-window counter. It is deliberately in-process:
// the implementation assumes one control instance per listener session. The
// streaming server already has its own client cap, and this limiter only
// protects authentication and mutations.
type rateLimiter struct {
	mu      sync.Mutex
	window  time.Duration
	max     int
	entries map[string]*rateEntry
	now     func() time.Time
}

type rateEntry struct {
	count   int
	resetAt time.Time
}

func newRateLimiter(max int, window time.Duration) *rateLimiter {
	return &rateLimiter{
		window:  window,
		max:     max,
		entries: make(map[string]*rateEntry),
		now:     time.Now,
	}
}

// allow increments the counter and reports whether the request is within the
// limit. Used for mutations.
func (l *rateLimiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.entry(key)
	if e.count >= l.max {
		return false
	}
	e.count++
	return true
}

// allowed checks the counter without incrementing. Used before login attempts,
// which are counted only when they fail.
func (l *rateLimiter) allowed(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.entry(key)
	return e.count < l.max
}

func (l *rateLimiter) fail(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.entry(key).count++
}

func (l *rateLimiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.entries, key)
}

func (l *rateLimiter) entry(key string) *rateEntry {
	now := l.now()
	if len(l.entries) > 2048 {
		for k, e := range l.entries {
			if now.After(e.resetAt) {
				delete(l.entries, k)
			}
		}
	}
	e, ok := l.entries[key]
	if !ok || now.After(e.resetAt) {
		e = &rateEntry{resetAt: now.Add(l.window)}
		l.entries[key] = e
	}
	return e
}
