package control

import (
	"context"
	"errors"
	"testing"
	"time"

	"audiostream/internal/provider"
)

func testPlayer(staleAfter time.Duration) (*player, *provider.Mock) {
	mock := provider.NewMock()
	p := newPlayer(mock, staleAfter)
	p.readTimeout = 100 * time.Millisecond
	p.commandTimeout = 100 * time.Millisecond
	p.reconcileTimeout = 120 * time.Millisecond
	p.reconcileStep = 5 * time.Millisecond
	return p, mock
}

func TestPlayerStateConnected(t *testing.T) {
	p, _ := testPlayer(time.Second)
	snap, err := p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !snap.Available || snap.Connection != provider.ConnectionConnected {
		t.Fatalf("unexpected state: %+v", snap)
	}
	if snap.Track.Title == "" {
		t.Fatal("missing track title")
	}
}

func TestPlayerUnavailable(t *testing.T) {
	p, mock := testPlayer(time.Second)
	mock.SetAvailable(false)
	snap, err := p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if snap.Available || snap.Connection != provider.ConnectionDisconnected {
		t.Fatalf("unexpected unavailable state: %+v", snap)
	}
	if _, _, err := p.Play(context.Background()); !errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("Play error = %v, want ErrUnavailable", err)
	}
}

func TestPlayerStaleThenDisconnected(t *testing.T) {
	p, mock := testPlayer(40 * time.Millisecond)
	if _, err := p.State(context.Background()); err != nil {
		t.Fatal(err)
	}
	mock.SetSnapshotError(errors.New("dbus read failed"))

	stale, err := p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !stale.Available || stale.Connection != provider.ConnectionStale {
		t.Fatalf("expected stale, got %+v", stale)
	}
	if stale.Warning == "" {
		t.Fatal("stale state has no warning")
	}

	time.Sleep(60 * time.Millisecond)
	gone, err := p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if gone.Available || gone.Connection != provider.ConnectionDisconnected {
		t.Fatalf("expected disconnected after stale window, got %+v", gone)
	}
}

func TestPlayerPlayReconciles(t *testing.T) {
	p, _ := testPlayer(time.Second)
	snap, reconciled, err := p.Play(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !reconciled || !snap.Playing {
		t.Fatalf("play not reconciled: reconciled=%v snap=%+v", reconciled, snap)
	}
}

func TestPlayerSilentFailureIsReported(t *testing.T) {
	p, mock := testPlayer(time.Second)
	mock.Ignore("play")
	snap, reconciled, err := p.Play(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if reconciled {
		t.Fatal("ignored play reported reconciled")
	}
	if snap.Warning == "" {
		t.Fatal("ignored play produced no warning")
	}
}

func TestPlayerUnsupportedControl(t *testing.T) {
	p, mock := testPlayer(time.Second)
	mock.SetCapabilities(provider.Capabilities{})
	if _, _, err := p.Play(context.Background()); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("Play error = %v, want ErrUnsupported", err)
	}
	if _, _, err := p.SetRepeat(context.Background(), "bogus"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("SetRepeat error = %v, want ErrUnsupported", err)
	}
}

func TestPlayerNextPrevious(t *testing.T) {
	p, _ := testPlayer(time.Second)
	before, _ := p.State(context.Background())
	afterNext, reconciled, err := p.Next(context.Background())
	if err != nil || !reconciled {
		t.Fatalf("Next error=%v reconciled=%v", err, reconciled)
	}
	if provider.TrackKey(before.Track) == provider.TrackKey(afterNext.Track) {
		t.Fatal("Next did not change track")
	}
	afterPrev, reconciled, err := p.Previous(context.Background())
	if err != nil || !reconciled {
		t.Fatalf("Previous error=%v reconciled=%v", err, reconciled)
	}
	if provider.TrackKey(before.Track) != provider.TrackKey(afterPrev.Track) {
		t.Fatal("Previous did not return to the original track")
	}
}

func TestPlayerSeekClampsToDuration(t *testing.T) {
	p, mock := testPlayer(time.Second)
	mock.SetPosition(10_000)
	current, _ := p.State(context.Background())
	target := current.Track.DurationMs + 50_000
	snap, reconciled, err := p.Seek(context.Background(), target)
	if err != nil {
		t.Fatal(err)
	}
	if !reconciled {
		t.Fatalf("seek not reconciled: %+v", snap)
	}
	if snap.PositionMs != current.Track.DurationMs {
		t.Fatalf("position = %d, want %d", snap.PositionMs, current.Track.DurationMs)
	}
}

func TestPlayerVolumeAndRepeat(t *testing.T) {
	p, _ := testPlayer(time.Second)
	if _, reconciled, err := p.SetVolume(context.Background(), 0.25); err != nil || !reconciled {
		t.Fatalf("SetVolume error=%v reconciled=%v", err, reconciled)
	}
	snap, reconciled, err := p.SetRepeat(context.Background(), provider.RepeatTrack)
	if err != nil || !reconciled {
		t.Fatalf("SetRepeat error=%v reconciled=%v", err, reconciled)
	}
	if snap.Repeat != provider.RepeatTrack {
		t.Fatalf("repeat = %q", snap.Repeat)
	}
}

func TestPlayerRejectsMutationWhenStale(t *testing.T) {
	p, mock := testPlayer(time.Second)
	if _, err := p.State(context.Background()); err != nil {
		t.Fatal(err)
	}
	mock.SetSnapshotError(errors.New("boom"))
	if _, _, err := p.Play(context.Background()); !errors.Is(err, ErrStale) {
		t.Fatalf("Play error = %v, want ErrStale", err)
	}
}
