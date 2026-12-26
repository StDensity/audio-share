package provider

import (
	"math"
	"strings"
	"testing"
	"time"
)

func TestCleanText(t *testing.T) {
	got := CleanText("  Hello\x00\nworld\t!  ", 32)
	if got != "Hello world !" {
		t.Fatalf("CleanText = %q", got)
	}
	long := strings.Repeat("a", 600)
	if got := CleanText(long, 10); got != "aaaaaaaaaa" {
		t.Fatalf("CleanText truncation = %q", got)
	}
	if got := CleanText("bad\xffutf8", 32); strings.ContainsRune(got, '\uFFFD') == false {
		t.Fatalf("CleanText did not replace invalid UTF-8: %q", got)
	}
}

func TestCleanArtworkURL(t *testing.T) {
	allowed := []string{
		"https://i.scdn.co/image/ab67616d0000b273abc",
		"https://mosaic.scdn.co/640/abc",
		"https://image-cdn-ak.spotifycdn.com/image/abc",
		"https://image-cdn-fa.spotifycdn.com/image/abc?x=1",
	}
	for _, raw := range allowed {
		if got := CleanArtworkURL(raw); got == "" {
			t.Errorf("CleanArtworkURL(%q) rejected an allowed URL", raw)
		}
	}

	rejected := []string{
		"http://i.scdn.co/image/abc",
		"file:///etc/passwd",
		"data:image/png;base64,AAAA",
		"https://127.0.0.1/image",
		"https://[::1]/image",
		"https://evil.example/image",
		"https://i.scdn.co.evil.example/image",
		"https://user:pass@i.scdn.co/image",
		"https://i.scdn.co:8443/image",
		"https://i.scdn.co/" + strings.Repeat("a", maxURLBytes),
		"",
	}
	for _, raw := range rejected {
		if got := CleanArtworkURL(raw); got != "" {
			t.Errorf("CleanArtworkURL(%q) = %q, want empty", raw, got)
		}
	}
}

func TestSanitizeSnapshotClamps(t *testing.T) {
	s := SanitizeSnapshot(Snapshot{
		Available:  true,
		Playing:    true,
		PositionMs: 999999,
		Volume:     3,
		Repeat:     "bogus",
		Track: Track{
			Title:      "  Title  ",
			Artist:     "Artist",
			Album:      "Album",
			ArtworkURL: "file:///secret.png",
			DurationMs: 1000,
			TrackID:    "id",
		},
	})
	if s.Track.Title != "Title" {
		t.Fatalf("title = %q", s.Track.Title)
	}
	if s.Track.ArtworkURL != "" {
		t.Fatalf("artwork = %q, want empty", s.Track.ArtworkURL)
	}
	if s.PositionMs != 1000 {
		t.Fatalf("position = %d, want 1000", s.PositionMs)
	}
	if s.Volume != 1 {
		t.Fatalf("volume = %v, want 1", s.Volume)
	}
	if s.Repeat != RepeatNone {
		t.Fatalf("repeat = %q, want none", s.Repeat)
	}

	unavailable := SanitizeSnapshot(Snapshot{
		Available: false,
		Playing:   true,
		Track:     Track{Title: "x"},
		Volume:    0.5,
	})
	if unavailable.Playing || unavailable.Track.Title != "" || unavailable.Volume != 0 {
		t.Fatalf("unavailable snapshot retained data: %+v", unavailable)
	}
}

func TestCleanTextStripsBidiAndZeroWidth(t *testing.T) {
	got := CleanText("a\u202Eb\u200Bc\u200Dd\u2066e\uFEFFf", 64)
	if got != "abcdef" {
		t.Fatalf("CleanText bidi/zero-width = %q", got)
	}
}

func TestSanitizeSnapshotFiniteVolume(t *testing.T) {
	for _, v := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		s := SanitizeSnapshot(Snapshot{Available: true, Volume: v, Repeat: RepeatNone})
		if s.Volume != 0 {
			t.Fatalf("volume %v sanitized to %v", v, s.Volume)
		}
	}
}

func TestTrackKey(t *testing.T) {
	if TrackKey(Track{TrackID: "abc", Title: "t"}) != "abc" {
		t.Fatal("TrackKey did not prefer TrackID")
	}
	if TrackKey(Track{Title: "t", Artist: "a"}) == TrackKey(Track{Title: "t", Artist: "b"}) {
		t.Fatal("TrackKey fallback is not stable")
	}
}

func TestArtworkCSPHosts(t *testing.T) {
	if len(ArtworkCSPHosts) == 0 {
		t.Fatal("no artwork CSP hosts")
	}
	for _, host := range ArtworkCSPHosts {
		if !strings.HasPrefix(host, "https://") {
			t.Fatalf("CSP host %q is not HTTPS", host)
		}
	}
}

func TestSnapshotTime(t *testing.T) {
	now := time.Now()
	s := SanitizeSnapshot(Snapshot{Available: true, UpdatedAt: now, Repeat: RepeatNone})
	if !s.UpdatedAt.Equal(now) {
		t.Fatal("SanitizeSnapshot changed UpdatedAt")
	}
}
