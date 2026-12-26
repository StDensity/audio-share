//go:build linux

package mpris

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
	"github.com/godbus/dbus/v5/prop"

	"audiostream/internal/provider"
)

const (
	testPlayerName  = "org.mpris.MediaPlayer2.spotify"
	testPlayerIface = "org.mpris.MediaPlayer2.Player"
	testRootIface   = "org.mpris.MediaPlayer2"
)

type testPlayer struct {
	props *prop.Properties

	// Methods outside the control's allowlist are real, callable methods on
	// this fixture. The proxy test asserts they work unfiltered and are denied
	// through xdg-dbus-proxy, so a proxy regression cannot hide behind an
	// unknown-method error.
	quitCalls    atomic.Int32
	raiseCalls   atomic.Int32
	openURICalls atomic.Int32
}

func (p *testPlayer) Play() *dbus.Error     { p.setPlaying(true); return nil }
func (p *testPlayer) Pause() *dbus.Error    { p.setPlaying(false); return nil }
func (p *testPlayer) Next() *dbus.Error     { return nil }
func (p *testPlayer) Previous() *dbus.Error { return nil }

func (p *testPlayer) Quit() *dbus.Error {
	p.quitCalls.Add(1)
	return nil
}

func (p *testPlayer) Raise() *dbus.Error {
	p.raiseCalls.Add(1)
	return nil
}

func (p *testPlayer) OpenUri(uri string) *dbus.Error {
	p.openURICalls.Add(1)
	return nil
}

func (p *testPlayer) SetPosition(id dbus.ObjectPath, position int64) *dbus.Error {
	if id != dbus.ObjectPath("/com/spotify/track/1") {
		return dbus.NewError("org.freedesktop.DBus.Error.InvalidArgs", []any{"unknown track"})
	}
	p.props.SetMust(testPlayerIface, "Position", position)
	return nil
}

func (p *testPlayer) setPlaying(playing bool) {
	status := "Paused"
	if playing {
		status = "Playing"
	}
	p.props.SetMust(testPlayerIface, "PlaybackStatus", status)
}

func testProperties() prop.Map {
	metadata := map[string]dbus.Variant{
		"mpris:trackid": dbus.MakeVariant(dbus.ObjectPath("/com/spotify/track/1")),
		"mpris:length":  dbus.MakeVariant(int64(240_000_000)),
		"mpris:artUrl":  dbus.MakeVariant("https://i.scdn.co/image/test"),
		"xesam:title":   dbus.MakeVariant("Test Track"),
		"xesam:artist":  dbus.MakeVariant([]string{"Test Artist"}),
		"xesam:album":   dbus.MakeVariant("Test Album"),
	}
	return prop.Map{
		testPlayerIface: {
			"PlaybackStatus": {Value: "Paused", Emit: prop.EmitTrue},
			"CanPlay":        {Value: true},
			"CanPause":       {Value: true},
			"CanGoNext":      {Value: true},
			"CanGoPrevious":  {Value: true},
			"CanSeek":        {Value: true},
			"CanControl":     {Value: true},
			"Metadata":       {Value: metadata, Emit: prop.EmitTrue},
			"Position":       {Value: int64(0)},
			"Volume":         {Value: 0.5, Writable: true, Emit: prop.EmitTrue},
			"LoopStatus":     {Value: "None", Writable: true, Emit: prop.EmitTrue},
			"Rate":           {Value: 1.0},
		},
	}
}

func startTestBus(t *testing.T, socket string) (string, int, func()) {
	t.Helper()
	if _, err := exec.LookPath("dbus-daemon"); err != nil {
		t.Skip("dbus-daemon is not installed")
	}
	_ = os.Remove(socket)
	cmd := exec.Command("dbus-daemon", "--session", "--fork",
		"--address=unix:path="+socket,
		"--print-address=1", "--print-pid=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("start dbus-daemon: %v: %s", err, strings.TrimSpace(string(out)))
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) < 2 {
		t.Fatalf("unexpected dbus-daemon output: %q", string(out))
	}
	address := strings.TrimSpace(lines[0])
	pid, err := strconv.Atoi(strings.TrimSpace(lines[1]))
	if err != nil {
		t.Fatalf("dbus-daemon pid %q: %v", lines[1], err)
	}
	stop := func() {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		_ = os.Remove(socket)
	}
	return address, pid, stop
}

func startTestPlayer(t *testing.T) (*testPlayer, *dbus.Conn) {
	t.Helper()
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Fatal(err)
	}
	player := &testPlayer{}
	props, err := prop.Export(conn, dbus.ObjectPath("/org/mpris/MediaPlayer2"), testProperties())
	if err != nil {
		conn.Close()
		t.Fatal(err)
	}
	player.props = props
	if err := conn.Export(player, dbus.ObjectPath("/org/mpris/MediaPlayer2"), testPlayerIface); err != nil {
		conn.Close()
		t.Fatal(err)
	}
	if err := conn.Export(player, dbus.ObjectPath("/org/mpris/MediaPlayer2"), testRootIface); err != nil {
		conn.Close()
		t.Fatal(err)
	}
	reply, err := conn.RequestName(testPlayerName, dbus.NameFlagDoNotQueue)
	if err != nil || reply != dbus.RequestNameReplyPrimaryOwner {
		conn.Close()
		t.Fatalf("RequestName = %v, %v", reply, err)
	}
	return player, conn
}

func TestDBusOwnerLossAndReconnect(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "bus")
	address, _, stopBus := startTestBus(t, socket)
	defer stopBus()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)

	_, conn := startTestPlayer(t)
	player := New(Config{})
	defer player.Close()
	ctx := context.Background()

	snap, err := player.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !snap.Available || !snap.Capabilities.Play {
		t.Fatalf("initial snapshot = %+v", snap)
	}
	if err := player.Play(ctx); err != nil {
		t.Fatal(err)
	}
	snap, err = player.Snapshot(ctx)
	if err != nil || !snap.Playing {
		t.Fatalf("play snapshot = %+v err=%v", snap, err)
	}

	// Owner loss: the provider's bus connection stays healthy but the name is
	// gone, which must be reported as unavailable.
	_ = conn.Close()
	time.Sleep(150 * time.Millisecond)
	if _, err := player.Snapshot(ctx); !errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("owner loss error = %v, want ErrUnavailable", err)
	}

	// A new owner on the same name must be picked up by the next snapshot.
	_, conn2 := startTestPlayer(t)
	defer conn2.Close()
	snap, err = player.Snapshot(ctx)
	if err != nil || !snap.Available {
		t.Fatalf("reconnected snapshot = %+v err=%v", snap, err)
	}
}

func TestDBusTransportFailureAndReconnect(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "bus")
	address, pid, stopBus := startTestBus(t, socket)
	defer stopBus()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)

	_, conn := startTestPlayer(t)
	defer conn.Close()
	player := New(Config{})
	defer player.Close()
	ctx := context.Background()
	if _, err := player.Snapshot(ctx); err != nil {
		t.Fatal(err)
	}

	// Kill the bus. The provider must drop the dead connection and retry; this
	// is a transport failure, not a clean NameHasNoOwner.
	_ = syscall.Kill(pid, syscall.SIGTERM)
	time.Sleep(200 * time.Millisecond)
	if _, err := player.Snapshot(ctx); err == nil || errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("transport failure error = %v, want a transport error", err)
	}

	// Restart a bus on the same address and republish the player.
	_ = os.Remove(socket)
	_, _, stopBus2 := startTestBus(t, socket)
	defer stopBus2()
	_, conn2 := startTestPlayer(t)
	defer conn2.Close()

	deadline := time.Now().Add(3 * time.Second)
	for {
		snap, err := player.Snapshot(ctx)
		if err == nil && snap.Available {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("provider did not reconnect: snapshot=%+v err=%v", snap, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestDBusMatchingUID(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "bus")
	address, _, stopBus := startTestBus(t, socket)
	defer stopBus()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)

	_, conn := startTestPlayer(t)
	defer conn.Close()
	player := New(Config{
		ExpectedUID:    uint32(os.Getuid()),
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer player.Close()
	snap, err := player.Snapshot(context.Background())
	if err != nil || !snap.Available {
		t.Fatalf("matching uid snapshot = %+v err=%v", snap, err)
	}
}

func TestDBusStoppedMapping(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "bus")
	address, _, stopBus := startTestBus(t, socket)
	defer stopBus()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)

	player, conn := startTestPlayer(t)
	defer conn.Close()
	mprisPlayer := New(Config{
		ExpectedUID:    uint32(os.Getuid()),
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer mprisPlayer.Close()

	// The default fixture is Paused: not stopped, not playing.
	snap, err := mprisPlayer.Snapshot(context.Background())
	if err != nil || snap.Stopped || snap.Playing {
		t.Fatalf("paused snapshot = %+v err=%v", snap, err)
	}

	player.props.SetMust(testPlayerIface, "PlaybackStatus", "Stopped")
	snap, err = mprisPlayer.Snapshot(context.Background())
	if err != nil || !snap.Stopped || snap.Playing {
		t.Fatalf("stopped snapshot = %+v err=%v", snap, err)
	}

	player.setPlaying(true)
	snap, err = mprisPlayer.Snapshot(context.Background())
	if err != nil || snap.Stopped || !snap.Playing {
		t.Fatalf("playing snapshot = %+v err=%v", snap, err)
	}
}

func TestDBusUIDMismatchFailsClosed(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "bus")
	address, _, stopBus := startTestBus(t, socket)
	defer stopBus()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)

	_, conn := startTestPlayer(t)
	defer conn.Close()
	player := New(Config{
		ExpectedUID:    uint32(os.Getuid() + 1),
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer player.Close()
	if _, err := player.Snapshot(context.Background()); !errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("uid mismatch error = %v, want ErrUnavailable", err)
	}
}
