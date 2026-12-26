package provider

import (
	"context"
	"errors"
	"testing"
)

func TestMockTransport(t *testing.T) {
	ctx := context.Background()
	m := NewMock()

	snap, err := m.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !snap.Available || snap.Playing || snap.Track.Title != "Mock Track One" {
		t.Fatalf("unexpected initial snapshot: %+v", snap)
	}

	if err := m.Play(ctx); err != nil {
		t.Fatal(err)
	}
	snap, _ = m.Snapshot(ctx)
	if !snap.Playing {
		t.Fatal("Play did not set playing")
	}

	first := snap.Track.TrackID
	if err := m.Next(ctx); err != nil {
		t.Fatal(err)
	}
	snap, _ = m.Snapshot(ctx)
	if snap.Track.TrackID == first {
		t.Fatal("Next did not change track")
	}

	if err := m.Previous(ctx); err != nil {
		t.Fatal(err)
	}
	snap, _ = m.Snapshot(ctx)
	if snap.Track.TrackID != first {
		t.Fatal("Previous did not return to the first track")
	}

	if err := m.Seek(ctx, first, 60_000); err != nil {
		t.Fatal(err)
	}
	snap, _ = m.Snapshot(ctx)
	if snap.PositionMs != 60_000 {
		t.Fatalf("position = %d", snap.PositionMs)
	}

	if err := m.SetVolume(ctx, 0.25); err != nil {
		t.Fatal(err)
	}
	snap, _ = m.Snapshot(ctx)
	if snap.Volume != 0.25 {
		t.Fatalf("volume = %v", snap.Volume)
	}

	if err := m.SetRepeat(ctx, RepeatTrack); err != nil {
		t.Fatal(err)
	}
	snap, _ = m.Snapshot(ctx)
	if snap.Repeat != RepeatTrack {
		t.Fatalf("repeat = %q", snap.Repeat)
	}
}

func TestMockIgnoreReturnsSuccessWithoutStateChange(t *testing.T) {
	ctx := context.Background()
	m := NewMock()
	m.Ignore("play")
	if err := m.Play(ctx); err != nil {
		t.Fatal(err)
	}
	snap, _ := m.Snapshot(ctx)
	if snap.Playing {
		t.Fatal("ignored Play changed state")
	}
}

func TestMockUnavailable(t *testing.T) {
	ctx := context.Background()
	m := NewMock()
	m.SetAvailable(false)
	if _, err := m.Snapshot(ctx); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Snapshot error = %v", err)
	}
	if err := m.Play(ctx); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Play error = %v", err)
	}
}

func TestMockClamps(t *testing.T) {
	ctx := context.Background()
	m := NewMock()
	if err := m.SetVolume(ctx, 9); err != nil {
		t.Fatal(err)
	}
	snap, _ := m.Snapshot(ctx)
	if snap.Volume != 1 {
		t.Fatalf("volume = %v", snap.Volume)
	}
	m.SetPosition(999999)
	snap, _ = m.Snapshot(ctx)
	if snap.PositionMs != snap.Track.DurationMs {
		t.Fatalf("position = %d, duration = %d", snap.PositionMs, snap.Track.DurationMs)
	}
}
