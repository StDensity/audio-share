// Package procutil contains small helpers for supervising child processes.
package procutil

import (
	"sync"
)

// TailBuffer is an io.Writer that keeps the most recent Limit bytes, so child
// process diagnostics can be attached to error messages without growing
// without bound.
type TailBuffer struct {
	mu     sync.Mutex
	Limit  int
	buf    []byte
	closed bool
}

// Write implements io.Writer.
func (t *TailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	limit := t.Limit
	if limit <= 0 {
		limit = 4096
	}
	t.buf = append(t.buf, p...)
	if len(t.buf) > limit {
		t.buf = t.buf[len(t.buf)-limit:]
	}
	return len(p), nil
}

// String returns the retained output with surrounding whitespace removed.
func (t *TailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]byte, len(t.buf))
	copy(out, t.buf)
	for len(out) > 0 && (out[len(out)-1] == '\n' || out[len(out)-1] == '\r' || out[len(out)-1] == ' ') {
		out = out[:len(out)-1]
	}
	return string(out)
}
