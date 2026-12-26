//go:build linux

package mpris

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"

	"audiostream/internal/provider"
)

// TestFilteredProxyAllowlistRejectsExtraCalls starts a real session bus, a
// fixture player and xdg-dbus-proxy with the same allowlist file the spike uses
// in deploy/spike/start.sh. It proves the control's MPRIS calls (including
// GetNameOwner and GetConnectionCredentials for UID enforcement) work through
// the proxy, and that Quit/Raise/OpenUri and out-of-path Property calls are
// denied by the proxy even though the fixture implements them.
//
// The test skips when xdg-dbus-proxy or dbus-daemon is absent; both are in the
// Docker test stage.
func TestFilteredProxyAllowlistRejectsExtraCalls(t *testing.T) {
	busSocket := filepath.Join(t.TempDir(), "bus")
	address, _, stopBus := startTestBus(t, busSocket)
	defer stopBus()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", address)

	fixture, fixtureConn := startTestPlayer(t)
	defer fixtureConn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// The methods the proxy is expected to deny must work when called
	// unfiltered, otherwise a denied proxy call could be confused with an
	// unknown method on the fixture.
	direct, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Fatal(err)
	}
	directObj := direct.Object(testPlayerName, mprisPath)
	for _, method := range []string{
		testRootIface + ".Quit",
		testRootIface + ".Raise",
	} {
		if err := directObj.Call(method, 0).Err; err != nil {
			direct.Close()
			t.Fatalf("direct %s: %v", method, err)
		}
	}
	if err := directObj.Call(testRootIface+".OpenUri", 0, "https://example.invalid/").Err; err != nil {
		direct.Close()
		t.Fatalf("direct OpenUri: %v", err)
	}
	direct.Close()
	if got := fixture.quitCalls.Load(); got != 1 {
		t.Fatalf("fixture Quit calls = %d, want 1", got)
	}

	rules := loadProxyCallRules(t)
	proxySocket := filepath.Join(t.TempDir(), "proxy-bus")
	stopProxy := startXdgDBusProxy(t, address, proxySocket, rules)
	defer stopProxy()

	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+proxySocket)

	player := New(Config{
		Name:           testPlayerName,
		ExpectedUID:    uint32(os.Getuid()),
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer player.Close()

	snap, err := player.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot through proxy: %v", err)
	}
	if !snap.Available || snap.Track.Title != "Test Track" {
		t.Fatalf("snapshot through proxy = %+v", snap)
	}
	trackID := snap.Track.TrackID
	if trackID == "" {
		t.Fatalf("snapshot did not include a track id: %+v", snap)
	}

	if err := player.Play(ctx); err != nil {
		t.Fatalf("Play through proxy: %v", err)
	}
	if err := player.Pause(ctx); err != nil {
		t.Fatalf("Pause through proxy: %v", err)
	}
	if err := player.Next(ctx); err != nil {
		t.Fatalf("Next through proxy: %v", err)
	}
	if err := player.Previous(ctx); err != nil {
		t.Fatalf("Previous through proxy: %v", err)
	}
	if err := player.Seek(ctx, trackID, 1000); err != nil {
		t.Fatalf("SetPosition through proxy: %v", err)
	}
	if err := player.SetVolume(ctx, 0.25); err != nil {
		t.Fatalf("Properties.Set Volume through proxy: %v", err)
	}
	if err := player.SetRepeat(ctx, provider.RepeatTrack); err != nil {
		t.Fatalf("Properties.Set LoopStatus through proxy: %v", err)
	}
	snap, err = player.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot after transport calls: %v", err)
	}
	if snap.Repeat != provider.RepeatTrack || snap.Volume < 0.24 || snap.Volume > 0.26 {
		t.Fatalf("snapshot after transport calls = %+v", snap)
	}

	proxyConn, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Fatalf("connect to filtered proxy: %v", err)
	}
	defer proxyConn.Close()

	root := proxyConn.Object(testPlayerName, mprisPath)
	requireAccessDenied(t, root.Call(testRootIface+".Quit", 0).Err, "Quit")
	requireAccessDenied(t, root.Call(testRootIface+".Raise", 0).Err, "Raise")
	requireAccessDenied(t, root.Call(testRootIface+".OpenUri", 0, "https://example.invalid/").Err, "OpenUri")

	// SetPosition is allowed; the unsupported Seek member is not.
	requireAccessDenied(t,
		root.Call(testPlayerIface+".Seek", 0, dbus.ObjectPath(trackID), int64(1000000)).Err,
		"Player.Seek")

	// Properties are path-scoped: the same call on a different object path is
	// not reachable.
	otherPath := proxyConn.Object(testPlayerName, dbus.ObjectPath("/org/mpris"))
	requireAccessDenied(t,
		otherPath.Call(propsIface+".GetAll", 0, testPlayerIface).Err,
		"Properties.GetAll on /org/mpris")

	if got := fixture.quitCalls.Load(); got != 1 {
		t.Fatalf("Quit reached the fixture %d times, want 1 (proxy must deny it)", got)
	}
	if got := fixture.raiseCalls.Load(); got != 1 {
		t.Fatalf("Raise reached the fixture %d times, want 1 (proxy must deny it)", got)
	}
	if got := fixture.openURICalls.Load(); got != 1 {
		t.Fatalf("OpenUri reached the fixture %d times, want 1 (proxy must deny it)", got)
	}
}

// Cross-UID proof. The production topology separates the control
// (UID 2000) from the spike/player (UID 1000) and relies on xdg-dbus-proxy to
// report the *player's* uid through GetConnectionCredentials. This test starts
// the session bus, the fixture player and the proxy as an unprivileged account
// and connects as root, so the client's uid is demonstrably not the player's.
//
// Measured behaviour (xdg-dbus-proxy 0.1.6, godbus client): the proxy
// authenticates a different-uid client but the bus assigns that connection the
// proxy's uid, not the client's. GetConnectionCredentials for the player's
// unique name therefore reports the spike-side uid (1000 in production).
// MPRIS_EXPECTED_UID must be that uid; an expectation of the control's own uid
// fails closed. A client that sends an inline AUTH EXTERNAL identity (for
// example dbus-send) is rejected by the bus; the control's godbus client does
// not do that.
//
// A PASS is only meaningful when the different-uid godbus client actually
// authenticates and every owner-UID assertion runs; a setup or authentication
// failure is fatal, not a logged skip. The test skips only for genuine
// unsupported environments (non-root, missing tools, no unprivileged account).
//
// deploy/spike/verify-cross-uid-mpris.sh repeats the check on a live stack (it
// needs a running spike, so it is not part of `go test`).
func TestFilteredProxyCrossUIDClientProof(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root to start the player, bus and proxy under another uid")
	}
	if _, err := exec.LookPath("dbus-daemon"); err != nil {
		t.Skip("dbus-daemon is not installed")
	}
	if _, err := exec.LookPath("xdg-dbus-proxy"); err != nil {
		t.Skip("xdg-dbus-proxy is not installed")
	}
	ident := unprivilegedIdentity(t)
	if ident.uid == uint32(os.Getuid()) {
		t.Skip("no unprivileged identity distinct from the test process")
	}

	// World-traversable so the unprivileged processes can reach their sockets;
	// testing.TempDir() is 0700 and owned by root.
	dir, err := os.MkdirTemp("", "mpris-crossuid-")
	if err != nil {
		t.Fatalf("create temp dir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatalf("chmod temp dir: %v", err)
	}
	// The bus socket and proxy socket are created by the unprivileged
	// processes, so the directory itself must be writable by them.
	if err := os.Chown(dir, int(ident.uid), int(ident.gid)); err != nil {
		t.Fatalf("chown temp dir: %v", err)
	}

	// dbus-daemon requires a passwd entry for its uid and a usable HOME.
	home := filepath.Join(dir, "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatalf("create helper home: %v", err)
	}
	if err := os.Chown(home, int(ident.uid), int(ident.gid)); err != nil {
		t.Fatalf("chown helper home: %v", err)
	}

	busSocket := filepath.Join(dir, "bus")
	address, _, stopBus := startTestBusAs(t, busSocket, ident, home)
	defer stopBus()
	if err := os.Chmod(busSocket, 0o777); err != nil {
		t.Fatalf("chmod bus socket: %v", err)
	}

	helperOutput, ready, stopHelper := startCrossUIDPlayer(t, dir, address, home, ident)
	defer stopHelper()
	waitForHelperReady(t, ready, helperOutput)

	rules := loadProxyCallRules(t)
	proxyDir := filepath.Join(dir, "proxy")
	if err := os.Mkdir(proxyDir, 0o700); err != nil {
		t.Fatalf("create proxy dir: %v", err)
	}
	if err := os.Chown(proxyDir, int(ident.uid), int(ident.gid)); err != nil {
		t.Fatalf("chown proxy dir: %v", err)
	}
	proxySocket := filepath.Join(proxyDir, "bus")
	stopProxy := startXdgDBusProxyAs(t, address, proxySocket, rules,
		&syscall.Credential{Uid: ident.uid, Gid: ident.gid})
	defer stopProxy()

	proxyAddress := "unix:path=" + proxySocket
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	clientConn, err := connectToAddress(proxyAddress)
	if err != nil {
		// Fail closed: the property under test is only proven when the
		// different-uid client actually authenticates through the proxy. A
		// regression in the proxy/client auth path must not be reported PASS.
		// Genuine unsupported environments skip earlier (non-root, missing
		// tools, no unprivileged account), not here.
		t.Fatalf("cross-uid client (uid %d) could not authenticate through the proxy owned by %s(%d): %v",
			os.Getuid(), ident.name, ident.uid, err)
	}
	// Record what identity the bus assigned to this different-uid client, if it
	// exposes it. This is diagnostic only: the proof below is about the
	// player's unique name, not the client's.
	if names := clientConn.Names(); len(names) > 0 {
		var creds map[string]dbus.Variant
		if err := clientConn.BusObject().CallWithContext(ctx,
			"org.freedesktop.DBus.GetConnectionCredentials", 0, names[0]).Store(&creds); err == nil {
			if v, ok := creds["UnixUserID"]; ok {
				var uid uint32
				if v.Store(&uid) == nil {
					t.Logf("bus-side identity for the cross-uid client connection: uid %d", uid)
				}
			}
		}
	}
	if err := clientConn.Close(); err != nil {
		t.Fatalf("close cross-uid client: %v", err)
	}
	t.Logf("cross-uid client (uid %d) authenticated through the proxy owned by %s(%d)",
		os.Getuid(), ident.name, ident.uid)

	// The proxy accepted a client with a different uid. Now the actual proof.
	owner := nameOwner(ctx, t, proxyAddress)
	proxiedCreds, err := connectionCredentials(ctx, proxyAddress, owner)
	if err != nil {
		t.Fatalf("GetConnectionCredentials through the proxy: %v", err)
	}
	if proxiedCreds != ident.uid {
		t.Fatalf("proxied owner uid = %d, want the player uid %d (client uid is %d)",
			proxiedCreds, ident.uid, os.Getuid())
	}
	if uint32(os.Getuid()) == proxiedCreds {
		t.Fatalf("credentials report the client uid %d, not the player uid %d", os.Getuid(), ident.uid)
	}
	t.Logf("assertion: GetConnectionCredentials(player) reports uid %d (player/proxy side), not the client uid %d",
		proxiedCreds, os.Getuid())

	player := New(Config{
		Name:           testPlayerName,
		ExpectedUID:    ident.uid,
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer player.Close()
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", proxyAddress)
	snap, err := player.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot through proxy with the player uid: %v", err)
	}
	if !snap.Available || snap.Track.Title != "Test Track" {
		t.Fatalf("snapshot through proxy = %+v", snap)
	}
	t.Logf("assertion: Snapshot succeeded with ExpectedUID=%d RequireUID=true (available=%v title=%q)",
		ident.uid, snap.Available, snap.Track.Title)

	// The same snapshot must fail closed when the expected UID is the client's.
	clientUID := uint32(os.Getuid())
	wrong := New(Config{
		Name:           testPlayerName,
		ExpectedUID:    clientUID,
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer wrong.Close()
	if _, err := wrong.Snapshot(ctx); !errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("snapshot with ExpectedUID=%d error = %v, want ErrUnavailable", clientUID, err)
	}
	t.Logf("assertion: Snapshot with ExpectedUID=%d (client uid) failed closed with ErrUnavailable", clientUID)
}

// TestLiveProxyPlayerUID is the manual counterpart used by
// deploy/spike/verify-cross-uid-mpris.sh. It runs inside a container as the
// control-side uid (2000 in production) with the live spike's shared volume
// mounted read-only at /run/audiocontrol and DBUS_SESSION_BUS_ADDRESS pointing
// at the filtered proxy socket. It asserts that the player's uid is accepted
// and the client's own uid is rejected. Skipped unless MPRIS_LIVE_PROXY_TEST=1.
func TestLiveProxyPlayerUID(t *testing.T) {
	if os.Getenv("MPRIS_LIVE_PROXY_TEST") != "1" {
		t.Skip("live proxy test; run deploy/spike/verify-cross-uid-mpris.sh")
	}
	if strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) == "" {
		t.Fatal("DBUS_SESSION_BUS_ADDRESS must point at the filtered proxy socket")
	}
	expected := strings.TrimSpace(os.Getenv("MPRIS_LIVE_PLAYER_UID"))
	if expected == "" {
		expected = "1000"
	}
	uid, err := strconv.ParseUint(expected, 10, 32)
	if err != nil {
		t.Fatalf("MPRIS_LIVE_PLAYER_UID=%q is not a numeric uid: %v", expected, err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	player := New(Config{
		Name:           testPlayerName,
		ExpectedUID:    uint32(uid),
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer player.Close()
	snap, err := player.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot as uid %d with ExpectedUID=%d: %v", os.Getuid(), uid, err)
	}
	if !snap.Available {
		t.Fatalf("snapshot as uid %d is unavailable: %+v", os.Getuid(), snap)
	}
	t.Logf("uid %d accepted player uid %d: playing=%v title=%q",
		os.Getuid(), uid, snap.Playing, snap.Track.Title)

	clientUID := uint32(os.Getuid())
	if clientUID == uint32(uid) {
		t.Skip("client and player share a uid; nothing to distinguish")
	}
	wrong := New(Config{
		Name:           testPlayerName,
		ExpectedUID:    clientUID,
		HasExpectedUID: true,
		RequireUID:     true,
	})
	defer wrong.Close()
	if _, err := wrong.Snapshot(ctx); !errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("snapshot as uid %d with ExpectedUID=%d error = %v, want ErrUnavailable",
			clientUID, clientUID, err)
	}
	t.Logf("uid %d correctly rejected as the MPRIS owner", clientUID)
}

// crossUIDIdentity is an unprivileged account that dbus-daemon can resolve.
type crossUIDIdentity struct {
	uid  uint32
	gid  uint32
	name string
}

const (
	crossUIDHelperEnv     = "MPRIS_PROXY_CROSS_UID_HELPER"
	crossUIDReadySentinel = "CROSS_UID_PLAYER_READY"
)

// unprivilegedIdentity prefers uid 1000 (the production player uid) and falls
// back to another non-root account because small images may not define 1000.
func unprivilegedIdentity(t *testing.T) crossUIDIdentity {
	t.Helper()
	data, err := os.ReadFile("/etc/passwd")
	if err != nil {
		t.Skipf("read /etc/passwd: %v", err)
	}
	var candidates []crossUIDIdentity
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) < 4 {
			continue
		}
		uid, errUID := strconv.ParseUint(fields[2], 10, 32)
		gid, errGID := strconv.ParseUint(fields[3], 10, 32)
		if errUID != nil || errGID != nil {
			continue
		}
		if uid == 0 || uint32(uid) == uint32(os.Getuid()) {
			continue
		}
		candidates = append(candidates, crossUIDIdentity{uid: uint32(uid), gid: uint32(gid), name: fields[0]})
	}
	for _, c := range candidates {
		if c.uid == 1000 {
			return c
		}
	}
	for _, c := range candidates {
		if c.uid >= 1000 {
			return c
		}
	}
	if len(candidates) == 0 {
		t.Skip("no unprivileged account in /etc/passwd")
	}
	return candidates[0]
}

// TestCrossUIDPlayerHelper is not a standalone test. The parent in
// TestFilteredProxyCrossUIDClientProof re-executes this test binary with
// -test.run selecting only this function. The child runs as the unprivileged
// identity, publishes the MPRIS fixture on the inherited session bus, prints a
// readiness sentinel and blocks until it is killed. A normal `go test` run
// skips it.
func TestCrossUIDPlayerHelper(t *testing.T) {
	if os.Getenv(crossUIDHelperEnv) != "1" {
		t.Skip("helper process only")
	}
	_, conn := startTestPlayer(t)
	defer conn.Close()

	fmt.Println(crossUIDReadySentinel)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, os.Interrupt)
	<-sig
}

// startTestBusAs is startTestBus for a bus owned by an unprivileged account.
func startTestBusAs(t *testing.T, socket string, ident crossUIDIdentity, home string) (string, int, func()) {
	t.Helper()
	_ = os.Remove(socket)
	cmd := exec.Command("dbus-daemon", "--session", "--fork",
		"--address=unix:path="+socket,
		"--print-address=1", "--print-pid=1")
	cmd.Env = append(os.Environ(), "HOME="+home)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{Uid: ident.uid, Gid: ident.gid},
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("start dbus-daemon as %s(%d): %v: %s", ident.name, ident.uid, err, strings.TrimSpace(string(out)))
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

// startCrossUIDPlayer copies the test binary to a world-executable path and
// runs the helper test function as the unprivileged identity.
func startCrossUIDPlayer(t *testing.T, dir, busAddress, home string, ident crossUIDIdentity) (*lockedBuffer, <-chan struct{}, func()) {
	t.Helper()
	src, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test binary: %v", err)
	}
	helperBin := filepath.Join(dir, "mpris-crossuid-helper")
	if err := copyExecutable(src, helperBin); err != nil {
		t.Fatalf("copy test binary: %v", err)
	}

	cmd := exec.Command(helperBin, "-test.run=^TestCrossUIDPlayerHelper$", "-test.v")
	cmd.Env = append(os.Environ(),
		crossUIDHelperEnv+"=1",
		"DBUS_SESSION_BUS_ADDRESS="+busAddress,
		"HOME="+home,
		"TMPDIR="+home,
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("helper stdout: %v", err)
	}
	output := &lockedBuffer{}
	cmd.Stderr = output
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{Uid: ident.uid, Gid: ident.gid},
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("cannot execute the cross-uid player helper as uid %d: %v", ident.uid, err)
	}

	ready := make(chan struct{})
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := scanner.Text()
			output.Write([]byte(line + "\n"))
			if strings.Contains(line, crossUIDReadySentinel) {
				close(ready)
			}
		}
	}()
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	done := make(chan struct{})
	go func() {
		<-exited
		close(done)
	}()

	stop := func() {
		_ = cmd.Process.Kill()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Errorf("cross-uid helper did not exit after kill\n%s", output.String())
		}
	}
	return output, ready, stop
}

func waitForHelperReady(t *testing.T, ready <-chan struct{}, output *lockedBuffer) {
	t.Helper()
	select {
	case <-ready:
		return
	case <-time.After(10 * time.Second):
		t.Fatalf("cross-uid helper did not publish the player name\nhelper output:\n%s", output.String())
	}
}

func copyExecutable(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return nil
}

// nameOwner resolves the player's unique name through a bus address.
func nameOwner(ctx context.Context, t *testing.T, address string) string {
	t.Helper()
	conn, err := connectToAddress(address)
	if err != nil {
		t.Fatalf("connect to %s: %v", address, err)
	}
	defer conn.Close()
	var owner string
	if err := conn.BusObject().CallWithContext(ctx,
		"org.freedesktop.DBus.GetNameOwner", 0, testPlayerName).Store(&owner); err != nil {
		t.Fatalf("GetNameOwner through %s: %v", address, err)
	}
	if owner == "" {
		t.Fatalf("player %s has no owner through %s", testPlayerName, address)
	}
	return owner
}

func connectionCredentials(ctx context.Context, address, owner string) (uint32, error) {
	conn, err := connectToAddress(address)
	if err != nil {
		return 0, err
	}
	defer conn.Close()

	var creds map[string]dbus.Variant
	if err := conn.BusObject().CallWithContext(ctx,
		"org.freedesktop.DBus.GetConnectionCredentials", 0, owner).Store(&creds); err != nil {
		return 0, err
	}
	v, ok := creds["UnixUserID"]
	if !ok {
		return 0, fmt.Errorf("credentials for %s do not include UnixUserID", owner)
	}
	var uid uint32
	if err := v.Store(&uid); err != nil {
		return 0, fmt.Errorf("decode UnixUserID: %w", err)
	}
	return uid, nil
}

// connectToAddress connects to an explicit bus address without mutating the
// process environment shared with the other tests.
func connectToAddress(address string) (*dbus.Conn, error) {
	conn, err := dbus.Dial(address)
	if err != nil {
		return nil, err
	}
	if err := conn.Auth(nil); err != nil {
		conn.Close()
		return nil, err
	}
	if err := conn.Hello(); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

func requireAccessDenied(t *testing.T, err error, what string) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s succeeded through the filtered proxy, want AccessDenied", what)
	}
	var dbusErr dbus.Error
	if !errors.As(err, &dbusErr) {
		t.Fatalf("%s error = %v, want a D-Bus error", what, err)
	}
	if dbusErr.Name != "org.freedesktop.DBus.Error.AccessDenied" {
		t.Fatalf("%s error = %s, want org.freedesktop.DBus.Error.AccessDenied", what, dbusErr.Name)
	}
}

// loadProxyCallRules reads the same allowlist file mounted into the spike.
func loadProxyCallRules(t *testing.T) []string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve test source path")
	}
	path := filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "deploy", "spike", "mpris-dbus-rules")
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()

	var rules []string
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		rules = append(rules, "--call="+line)
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	if len(rules) == 0 {
		t.Fatalf("%s contains no --call rules", path)
	}
	return rules
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (w *lockedBuffer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func (w *lockedBuffer) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.String()
}

func startXdgDBusProxy(t *testing.T, busAddress, socket string, rules []string) func() {
	t.Helper()
	return startXdgDBusProxyAs(t, busAddress, socket, rules, nil)
}

func startXdgDBusProxyAs(t *testing.T, busAddress, socket string, rules []string, cred *syscall.Credential) func() {
	t.Helper()
	if _, err := exec.LookPath("xdg-dbus-proxy"); err != nil {
		t.Skip("xdg-dbus-proxy is not installed; run this test in the Docker test image")
	}
	args := append([]string{busAddress, socket, "--filter"}, rules...)
	cmd := exec.Command("xdg-dbus-proxy", args...)
	if cred != nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: cred}
	}
	output := &lockedBuffer{}
	cmd.Stdout = output
	cmd.Stderr = output
	if err := cmd.Start(); err != nil {
		t.Fatalf("start xdg-dbus-proxy: %v", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	deadline := time.Now().Add(5 * time.Second)
	for {
		if st, err := os.Stat(socket); err == nil && st.Mode()&os.ModeSocket != 0 {
			break
		}
		select {
		case err := <-exited:
			t.Fatalf("xdg-dbus-proxy exited before creating %s: %v\n%s", socket, err, output.String())
		default:
		}
		if time.Now().After(deadline) {
			_ = cmd.Process.Kill()
			<-exited
			t.Fatalf("timed out waiting for xdg-dbus-proxy socket %s\n%s", socket, output.String())
		}
		time.Sleep(20 * time.Millisecond)
	}

	return func() {
		_ = cmd.Process.Kill()
		select {
		case <-exited:
		case <-time.After(5 * time.Second):
			t.Errorf("xdg-dbus-proxy did not exit after kill\n%s", output.String())
		}
	}
}
