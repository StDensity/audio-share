package mpris

import (
	"errors"
	"testing"

	"github.com/godbus/dbus/v5"

	"audiostream/internal/provider"
)

func TestMapLoopStatus(t *testing.T) {
	cases := map[string]string{
		"None":     provider.RepeatNone,
		"Track":    provider.RepeatTrack,
		"Playlist": provider.RepeatContext,
		"bogus":    provider.RepeatNone,
		"":         provider.RepeatNone,
	}
	for in, want := range cases {
		if got := mapLoopStatus(in); got != want {
			t.Errorf("mapLoopStatus(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestLoopStatus(t *testing.T) {
	cases := map[string]string{
		provider.RepeatNone:    "None",
		provider.RepeatTrack:   "Track",
		provider.RepeatContext: "Playlist",
	}
	for in, want := range cases {
		got, ok := loopStatus(in)
		if !ok || got != want {
			t.Errorf("loopStatus(%q) = %q,%v want %q,true", in, got, ok, want)
		}
	}
	if _, ok := loopStatus("bogus"); ok {
		t.Fatal("loopStatus accepted a bogus mode")
	}
}

func TestMetadataHelpers(t *testing.T) {
	md := map[string]dbus.Variant{
		"xesam:title":    dbus.MakeVariant("Title"),
		"xesam:artist":   dbus.MakeVariant([]string{"A", "B"}),
		"xesam:album":    dbus.MakeVariant("Album"),
		"mpris:length":   dbus.MakeVariant(int64(123_000_000)),
		"mpris:trackid":  dbus.MakeVariant(dbus.ObjectPath("/track/1")),
		"mpris:artUrl":   dbus.MakeVariant("https://i.scdn.co/image/x"),
		"xesam:url":      dbus.MakeVariant("https://open.spotify.com/track/1"),
		"unexpected:key": dbus.MakeVariant("ignored"),
	}
	if got := metadataString(md, "xesam:title"); got != "Title" {
		t.Errorf("title = %q", got)
	}
	if got := metadataStrings(md, "xesam:artist"); len(got) != 2 || got[0] != "A" || got[1] != "B" {
		t.Errorf("artists = %v", got)
	}
	if got := metadataInt64(md, "mpris:length"); got != 123_000_000 {
		t.Errorf("length = %d", got)
	}
	if got := metadataTrackID(md, "mpris:trackid"); got != "/track/1" {
		t.Errorf("trackid = %q", got)
	}
	if got := metadataString(md, "mpris:artUrl"); got != "https://i.scdn.co/image/x" {
		t.Errorf("artUrl = %q", got)
	}
	if got := metadataString(md, "missing"); got != "" {
		t.Errorf("missing = %q", got)
	}
}

func TestMetadataStringFromSingleStringArtist(t *testing.T) {
	md := map[string]dbus.Variant{"xesam:artist": dbus.MakeVariant("Solo")}
	if got := metadataStrings(md, "xesam:artist"); len(got) != 1 || got[0] != "Solo" {
		t.Fatalf("artist = %v", got)
	}
}

func TestPropHelpers(t *testing.T) {
	props := map[string]dbus.Variant{
		"CanPlay":        dbus.MakeVariant(true),
		"PlaybackStatus": dbus.MakeVariant("Playing"),
		"Volume":         dbus.MakeVariant(0.75),
	}
	if !propBool(props, "CanPlay") {
		t.Fatal("CanPlay false")
	}
	if propBool(props, "Missing") {
		t.Fatal("missing bool true")
	}
	if got := propString(props, "PlaybackStatus"); got != "Playing" {
		t.Fatalf("status = %q", got)
	}
	if got := propFloat64(props, "Volume"); got != 0.75 {
		t.Fatalf("volume = %v", got)
	}
	if !propExists(props, "Volume") || propExists(props, "Missing") {
		t.Fatal("propExists wrong")
	}
}

func TestPlayerNameDefault(t *testing.T) {
	p := New(Config{})
	if p.name != defaultName {
		t.Fatalf("name = %q", p.name)
	}
	if p.Name() != "mpris" {
		t.Fatalf("Name() = %q", p.Name())
	}
}

func TestIsDBusError(t *testing.T) {
	if !isDBusError(dbus.Error{Name: "org.freedesktop.DBus.Error.NotSupported"}) {
		t.Fatal("dbus.Error not recognised")
	}
	if isDBusError(errors.New("connection closed")) {
		t.Fatal("generic error treated as dbus.Error")
	}
}

func TestNewRequireUID(t *testing.T) {
	p := New(Config{ExpectedUID: 1000, HasExpectedUID: true, RequireUID: true})
	if !p.requireUID || !p.hasExpectedUID || p.expectedUID != 1000 {
		t.Fatalf("player config = %+v", p)
	}
}

func TestNameHasNoOwner(t *testing.T) {
	if !nameHasNoOwner(dbus.Error{Name: "org.freedesktop.DBus.Error.NameHasNoOwner"}) {
		t.Fatal("NameHasNoOwner not recognised")
	}
	if !nameHasNoOwner(dbus.Error{Name: "org.freedesktop.DBus.Error.ServiceUnknown"}) {
		t.Fatal("ServiceUnknown not recognised")
	}
	if nameHasNoOwner(dbus.Error{Name: "org.freedesktop.DBus.Error.NoReply"}) {
		t.Fatal("NoReply treated as no owner")
	}
	if nameHasNoOwner(errors.New("connection closed")) {
		t.Fatal("generic error treated as no owner")
	}
}
