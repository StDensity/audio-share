// Package mpris implements the provider.Provider interface over the MPRIS
// D-Bus interface. It is intended to run against a filtered session bus that
// only exposes org.mpris.MediaPlayer2.spotify; the client never attempts to
// fall back to an unfiltered bus.
package mpris

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"

	"github.com/godbus/dbus/v5"

	"audiostream/internal/provider"
)

const (
	defaultName = "org.mpris.MediaPlayer2.spotify"
	mprisPath   = dbus.ObjectPath("/org/mpris/MediaPlayer2")
	playerIface = "org.mpris.MediaPlayer2.Player"
	propsIface  = "org.freedesktop.DBus.Properties"
)

// Config selects the player name and optional owner UID enforcement.
type Config struct {
	Name string
	// ExpectedUID is enforced when HasExpectedUID is true. On a filtered proxy
	// this defends against a same-bus process claiming the name. When
	// RequireUID is false and the bus does not expose credentials, the check is
	// skipped; production should set RequireUID to fail closed.
	ExpectedUID    uint32
	HasExpectedUID bool
	RequireUID     bool
}

// Player is an MPRIS client. It connects lazily and reconnects after transport
// errors, so the control service can start before Spotify is ready.
type Player struct {
	name           string
	expectedUID    uint32
	hasExpectedUID bool
	requireUID     bool

	mu   sync.Mutex
	conn *dbus.Conn
}

// New returns a lazy MPRIS client.
func New(cfg Config) *Player {
	name := strings.TrimSpace(cfg.Name)
	if name == "" {
		name = defaultName
	}
	return &Player{
		name:           name,
		expectedUID:    cfg.ExpectedUID,
		hasExpectedUID: cfg.HasExpectedUID,
		requireUID:     cfg.RequireUID,
	}
}

// Name implements provider.Provider.
func (p *Player) Name() string { return "mpris" }

// Snapshot implements provider.Provider.
func (p *Player) Snapshot(ctx context.Context) (provider.Snapshot, error) {
	conn, err := p.connFor()
	if err != nil {
		return provider.Snapshot{}, err
	}
	snap, err := p.snapshot(ctx, conn)
	if err != nil && !errors.Is(err, provider.ErrUnavailable) {
		// A read failure may be transport-level or a transient player error.
		// Dropping the connection makes the next read reconnect; a healthy bus
		// that simply has no player keeps its connection.
		p.drop(conn)
	}
	return snap, err
}

func (p *Player) snapshot(ctx context.Context, conn *dbus.Conn) (provider.Snapshot, error) {
	owner, err := p.owner(ctx, conn)
	if err != nil {
		return provider.Snapshot{}, err
	}
	if err := p.checkOwnerUID(ctx, conn, owner); err != nil {
		return provider.Snapshot{}, err
	}

	obj := conn.Object(p.name, mprisPath)
	var props map[string]dbus.Variant
	if err := obj.CallWithContext(ctx, propsIface+".GetAll", 0, playerIface).Store(&props); err != nil {
		return provider.Snapshot{}, fmt.Errorf("read player properties: %w", err)
	}

	status := propString(props, "PlaybackStatus")
	metadata := map[string]dbus.Variant{}
	if v, ok := props["Metadata"]; ok {
		_ = v.Store(&metadata)
	}

	trackID := metadataTrackID(metadata, "mpris:trackid")
	if !strings.HasPrefix(trackID, "/") {
		trackID = ""
	}
	durationMs := metadataInt64(metadata, "mpris:length") / 1000

	var positionMicros int64
	var positionVariant dbus.Variant
	if err := obj.CallWithContext(ctx, propsIface+".Get", 0, playerIface, "Position").Store(&positionVariant); err == nil {
		_ = positionVariant.Store(&positionMicros)
	}

	caps := provider.Capabilities{
		Play:     propBool(props, "CanPlay"),
		Pause:    propBool(props, "CanPause"),
		Next:     propBool(props, "CanGoNext"),
		Previous: propBool(props, "CanGoPrevious"),
		Seek:     propBool(props, "CanSeek") && trackID != "" && durationMs > 0,
		Volume:   propExists(props, "Volume"),
		Repeat:   propExists(props, "LoopStatus"),
	}

	snap := provider.Snapshot{
		Available:  true,
		Connection: provider.ConnectionConnected,
		Playing:    status == "Playing",
		Stopped:    status == "Stopped",
		Track: provider.Track{
			Title:      first(metadataString(metadata, "xesam:title"), metadataString(metadata, "xesam:album")),
			Artist:     strings.Join(metadataStrings(metadata, "xesam:artist"), ", "),
			Album:      metadataString(metadata, "xesam:album"),
			ArtworkURL: metadataString(metadata, "mpris:artUrl"),
			DurationMs: durationMs,
			TrackID:    trackID,
		},
		PositionMs:   positionMicros / 1000,
		Volume:       propFloat64(props, "Volume"),
		Repeat:       mapLoopStatus(propString(props, "LoopStatus")),
		Capabilities: caps,
	}
	return provider.SanitizeSnapshot(snap), nil
}

// Play implements provider.Provider.
func (p *Player) Play(ctx context.Context) error { return p.call(ctx, "Play") }

// Pause implements provider.Provider.
func (p *Player) Pause(ctx context.Context) error { return p.call(ctx, "Pause") }

// Next implements provider.Provider.
func (p *Player) Next(ctx context.Context) error { return p.call(ctx, "Next") }

// Previous implements provider.Provider.
func (p *Player) Previous(ctx context.Context) error { return p.call(ctx, "Previous") }

// Seek implements provider.Provider using absolute SetPosition. The caller must
// pass the current mpris:trackid; Spotify ignores SetPosition for a stale id.
func (p *Player) Seek(ctx context.Context, trackID string, positionMs int64) error {
	if !strings.HasPrefix(trackID, "/") {
		return errors.New("seek requires a valid track id")
	}
	if positionMs < 0 {
		positionMs = 0
	}
	return p.call(ctx, "SetPosition", dbus.ObjectPath(trackID), positionMs*1000)
}

// SetVolume implements provider.Provider.
func (p *Player) SetVolume(ctx context.Context, volume float64) error {
	if volume < 0 {
		volume = 0
	}
	if volume > 1 {
		volume = 1
	}
	return p.setProperty(ctx, "Volume", volume)
}

// SetRepeat implements provider.Provider.
func (p *Player) SetRepeat(ctx context.Context, mode string) error {
	status, ok := loopStatus(mode)
	if !ok {
		return fmt.Errorf("invalid repeat mode %q", mode)
	}
	return p.setProperty(ctx, "LoopStatus", status)
}

// Close implements provider.Provider.
func (p *Player) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conn != nil {
		err := p.conn.Close()
		p.conn = nil
		return err
	}
	return nil
}

func (p *Player) connFor() (*dbus.Conn, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conn != nil {
		return p.conn, nil
	}
	if strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) == "" {
		return nil, fmt.Errorf("%w: DBUS_SESSION_BUS_ADDRESS is not set", provider.ErrUnavailable)
	}
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		// A missing socket is a transport failure, not proof that the player is
		// gone. The control layer can keep the last good state as stale while
		// retrying.
		return nil, fmt.Errorf("connect to filtered session bus: %v", err)
	}
	p.conn = conn
	return conn, nil
}

func (p *Player) drop(conn *dbus.Conn) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conn == conn {
		_ = p.conn.Close()
		p.conn = nil
	}
}

func (p *Player) owner(ctx context.Context, conn *dbus.Conn) (string, error) {
	var owner string
	if err := conn.BusObject().CallWithContext(ctx, "org.freedesktop.DBus.GetNameOwner", 0, p.name).Store(&owner); err != nil {
		if nameHasNoOwner(err) {
			return "", fmt.Errorf("%w: %s is not running", provider.ErrUnavailable, p.name)
		}
		return "", fmt.Errorf("resolve player owner: %w", err)
	}
	if owner == "" {
		return "", fmt.Errorf("%w: %s is not running", provider.ErrUnavailable, p.name)
	}
	return owner, nil
}

// nameHasNoOwner distinguishes a healthy bus with no player from a broken bus
// or proxy. Only the former should clear the last-known track immediately.
func nameHasNoOwner(err error) bool {
	var dbusErr dbus.Error
	if errors.As(err, &dbusErr) {
		switch dbusErr.Name {
		case "org.freedesktop.DBus.Error.NameHasNoOwner",
			"org.freedesktop.DBus.Error.ServiceUnknown":
			return true
		}
	}
	return false
}

// checkOwnerUID verifies the unique-name owner when credentials are available.
// RequireUID makes missing credentials a hard failure; otherwise the check is
// best-effort and a UID mismatch is still treated as unavailable.
func (p *Player) checkOwnerUID(ctx context.Context, conn *dbus.Conn, owner string) error {
	if !p.hasExpectedUID {
		if p.requireUID {
			return fmt.Errorf("%w: MPRIS_REQUIRE_UID requires MPRIS_EXPECTED_UID", provider.ErrUnavailable)
		}
		return nil
	}
	var creds map[string]dbus.Variant
	if err := conn.BusObject().CallWithContext(ctx, "org.freedesktop.DBus.GetConnectionCredentials", 0, owner).Store(&creds); err != nil {
		if p.requireUID {
			return fmt.Errorf("%w: cannot verify player owner credentials: %v", provider.ErrUnavailable, err)
		}
		return nil
	}
	v, ok := creds["UnixUserID"]
	if !ok {
		if p.requireUID {
			return fmt.Errorf("%w: player owner credentials do not include UnixUserID", provider.ErrUnavailable)
		}
		return nil
	}
	var uid uint32
	if err := v.Store(&uid); err != nil {
		if p.requireUID {
			return fmt.Errorf("%w: player owner UnixUserID is unreadable: %v", provider.ErrUnavailable, err)
		}
		return nil
	}
	if uid != p.expectedUID {
		return fmt.Errorf("%w: player owner uid %d does not match expected uid %d", provider.ErrUnavailable, uid, p.expectedUID)
	}
	return nil
}

func (p *Player) call(ctx context.Context, method string, args ...any) error {
	conn, err := p.connFor()
	if err != nil {
		return err
	}
	obj := conn.Object(p.name, mprisPath)
	callErr := obj.CallWithContext(ctx, playerIface+"."+method, 0, args...).Err
	return p.handleCallError(conn, callErr)
}

func (p *Player) setProperty(ctx context.Context, name string, value any) error {
	conn, err := p.connFor()
	if err != nil {
		return err
	}
	obj := conn.Object(p.name, mprisPath)
	callErr := obj.CallWithContext(ctx, propsIface+".Set", 0, playerIface, name, dbus.MakeVariant(value)).Err
	return p.handleCallError(conn, callErr)
}

// handleCallError maps a vanished player to ErrUnavailable and only drops the
// connection for transport failures. Application-level D-Bus errors (for
// example a property the player refuses) must not force a reconnect.
func (p *Player) handleCallError(conn *dbus.Conn, err error) error {
	if err == nil {
		return nil
	}
	if nameHasNoOwner(err) {
		return fmt.Errorf("%w: player is no longer running", provider.ErrUnavailable)
	}
	if !isDBusError(err) {
		p.drop(conn)
	}
	return err
}

func isDBusError(err error) bool {
	var dbusErr dbus.Error
	return errors.As(err, &dbusErr)
}

func propExists(props map[string]dbus.Variant, key string) bool {
	_, ok := props[key]
	return ok
}

func propString(props map[string]dbus.Variant, key string) string {
	v, ok := props[key]
	if !ok {
		return ""
	}
	var s string
	if v.Store(&s) == nil {
		return s
	}
	return ""
}

func propBool(props map[string]dbus.Variant, key string) bool {
	v, ok := props[key]
	if !ok {
		return false
	}
	var b bool
	if v.Store(&b) == nil {
		return b
	}
	return false
}

func propFloat64(props map[string]dbus.Variant, key string) float64 {
	v, ok := props[key]
	if !ok {
		return 0
	}
	var f float64
	if v.Store(&f) == nil {
		return f
	}
	return 0
}

func metadataString(md map[string]dbus.Variant, key string) string {
	v, ok := md[key]
	if !ok {
		return ""
	}
	switch x := v.Value().(type) {
	case string:
		return x
	case []string:
		if len(x) > 0 {
			return x[0]
		}
	case dbus.ObjectPath:
		return string(x)
	}
	return ""
}

func metadataStrings(md map[string]dbus.Variant, key string) []string {
	v, ok := md[key]
	if !ok {
		return nil
	}
	switch x := v.Value().(type) {
	case []string:
		return x
	case string:
		return []string{x}
	}
	return nil
}

func metadataInt64(md map[string]dbus.Variant, key string) int64 {
	v, ok := md[key]
	if !ok {
		return 0
	}
	switch x := v.Value().(type) {
	case int64:
		return x
	case int32:
		return int64(x)
	case uint64:
		return int64(x)
	case uint32:
		return int64(x)
	}
	var n int64
	if v.Store(&n) == nil {
		return n
	}
	return 0
}

func metadataTrackID(md map[string]dbus.Variant, key string) string {
	v, ok := md[key]
	if !ok {
		return ""
	}
	switch x := v.Value().(type) {
	case dbus.ObjectPath:
		return string(x)
	case string:
		return x
	}
	return ""
}

func mapLoopStatus(s string) string {
	switch s {
	case "Track":
		return provider.RepeatTrack
	case "Playlist":
		return provider.RepeatContext
	default:
		return provider.RepeatNone
	}
}

func loopStatus(mode string) (string, bool) {
	switch mode {
	case provider.RepeatNone:
		return "None", true
	case provider.RepeatTrack:
		return "Track", true
	case provider.RepeatContext:
		return "Playlist", true
	default:
		return "", false
	}
}

func first(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
