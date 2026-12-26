package main

import (
	"context"
	"os"
	"time"

	"audiostream/internal/provider/mpris"
)

// Probe answers the questions the lifecycle agent needs about the player: has
// MPRIS appeared, is audio actively playing, and is the login screen showing?
// All calls must be safe for concurrent use and bounded in time.
type Probe interface {
	Ready() (bool, error)
	Playing() (bool, error)
	LoginRequired() (bool, error)
}

// mprisProbe is the production Probe. It uses the existing MPRIS client, which
// reconnects lazily and requires DBUS_SESSION_BUS_ADDRESS.
type mprisProbe struct {
	player  *mpris.Player
	timeout time.Duration
}

func newMPRISProbe(name string) *mprisProbe {
	return &mprisProbe{
		player: mpris.New(mpris.Config{
			Name:           name,
			ExpectedUID:    uint32(os.Getuid()),
			HasExpectedUID: true,
			RequireUID:     true,
		}),
		timeout: 2 * time.Second,
	}
}

// Ready reports whether the configured MPRIS name is answerable. Any bus or
// D-Bus error is treated as "not ready yet" so startup polling can continue
// until the configured timeout.
func (p *mprisProbe) Ready() (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), p.timeout)
	defer cancel()
	if _, err := p.player.Snapshot(ctx); err != nil {
		return false, nil
	}
	return true, nil
}

// Playing reports the current PlaybackStatus. An error means the status is
// unreadable; the inactivity loop must not stop Spotify in that case.
func (p *mprisProbe) Playing() (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), p.timeout)
	defer cancel()
	snap, err := p.player.Snapshot(ctx)
	if err != nil {
		return false, err
	}
	return snap.Playing, nil
}

func (p *mprisProbe) Close() error { return p.player.Close() }
