// Package webrtc implements the opt-in WebRTC prototype transport that sends
// the existing capture/FFmpeg Opus pipeline to one listener over a single UDP
// port. It is deliberately narrow: one audio m-line, sendonly stereo Opus,
// non-trickle ICE, no STUN/TURN, and remote candidates restricted to the
// tailnet (or loopback when explicitly running a local test).
package webrtc

import (
	"errors"
	"fmt"
	"net"
	"strings"
	"time"
)

const (
	// DefaultIdleTimeout bounds how long an unanswered offer may hold the
	// listener lease before it is cleaned up.
	DefaultIdleTimeout = 15 * time.Second
	// MaxOfferSDPBytes caps request SDP size before parsing.
	MaxOfferSDPBytes = 64 << 10
	maxOfferLines    = 512
	maxCandidates    = 16
)

// Sentinel errors returned by the service and mapped by the HTTP layer.
var (
	ErrDisabled       = errors.New("webrtc is disabled")
	ErrClosed         = errors.New("webrtc service is closed")
	ErrBusy           = errors.New("webrtc offer capacity reached")
	ErrInvalidOffer   = errors.New("invalid webrtc offer")
	ErrAttachRejected = errors.New("webrtc attach revoked synchronously")
)

// Config is the validated network/security configuration for the prototype.
type Config struct {
	Enabled bool
	// Auto marks best-effort automatic configuration. Auto may bind a
	// discovered private container IPv4 and advertise a different tailnet
	// IPv4 through the Pion address rewrite; bind failures degrade to HTTP.
	Auto         bool
	BindIP       string
	AdvertiseIP  string
	UDPPort      int
	TestLoopback bool
	IdleTimeout  time.Duration
}

// WithDefaults fills optional values without changing explicit settings.
func (c Config) WithDefaults() Config {
	if c.IdleTimeout <= 0 {
		c.IdleTimeout = DefaultIdleTimeout
	}
	return c
}

var (
	tailnetPrefix  = &net.IPNet{IP: net.IPv4(100, 64, 0, 0), Mask: net.CIDRMask(10, 32)}
	loopbackPrefix = &net.IPNet{IP: net.IPv4(127, 0, 0, 0), Mask: net.CIDRMask(8, 32)}
)

// BindError reports that the WebRTC UDP socket could not be bound. Auto mode
// degrades to HTTP on this operational failure; explicit config still fails
// startup.
type BindError struct {
	Addr string
	Err  error
}

func (e *BindError) Error() string {
	return fmt.Sprintf("webrtc: bind UDP %s: %v", e.Addr, e.Err)
}

func (e *BindError) Unwrap() error { return e.Err }

// IsBindError reports whether err is a UDP bind failure.
func IsBindError(err error) bool {
	var target *BindError
	return errors.As(err, &target)
}

// Validate verifies the WebRTC network configuration. It is intentionally
// strict: enabling the feature requires explicit bind/advertise IPv4 addresses
// and a single explicit UDP port. Awaiting deployment must never expose a
// wildcard bind or a public STUN/TURN path.
func (c Config) Validate(env string) error {
	if !c.Enabled {
		return nil
	}
	bind, advertise, err := c.validateNetwork()
	if err != nil {
		return err
	}
	if c.TestLoopback {
		if !strings.EqualFold(env, "development") {
			return fmt.Errorf("WEBRTC_TEST_LOOPBACK is only allowed when APP_ENV=development")
		}
		if !loopbackPrefix.Contains(bind) || !loopbackPrefix.Contains(advertise) {
			return fmt.Errorf("WEBRTC_TEST_LOOPBACK requires WEBRTC_BIND_IP and WEBRTC_ADVERTISE_IP in 127.0.0.0/8")
		}
		return nil
	}
	return nil
}

func (c Config) validateNetwork() (net.IP, net.IP, error) {
	if c.UDPPort < 1 || c.UDPPort > 65535 {
		return nil, nil, fmt.Errorf("WEBRTC_UDP_PORT must be a UDP port between 1 and 65535")
	}
	bind, err := parseIPv4("WEBRTC_BIND_IP", c.BindIP)
	if err != nil {
		return nil, nil, err
	}
	advertise, err := parseIPv4("WEBRTC_ADVERTISE_IP", c.AdvertiseIP)
	if err != nil {
		return nil, nil, err
	}
	if c.TestLoopback {
		if !loopbackPrefix.Contains(bind) || !loopbackPrefix.Contains(advertise) {
			return nil, nil, fmt.Errorf("WEBRTC_TEST_LOOPBACK requires WEBRTC_BIND_IP and WEBRTC_ADVERTISE_IP in 127.0.0.0/8")
		}
		return bind, advertise, nil
	}
	if c.Auto {
		if !tailnetPrefix.Contains(advertise) {
			return nil, nil, fmt.Errorf("WEBRTC_ADVERTISE_IP must be an explicit tailnet IPv4 in 100.64.0.0/10")
		}
		if !tailnetPrefix.Contains(bind) && !isPrivateIPv4(bind) {
			return nil, nil, fmt.Errorf("WEBRTC_BIND_IP must be a tailnet or private container IPv4 in Auto mode")
		}
		return bind, advertise, nil
	}
	if !tailnetPrefix.Contains(bind) {
		return nil, nil, fmt.Errorf("WEBRTC_BIND_IP must be an explicit tailnet IPv4 in 100.64.0.0/10")
	}
	if !tailnetPrefix.Contains(advertise) {
		return nil, nil, fmt.Errorf("WEBRTC_ADVERTISE_IP must be an explicit tailnet IPv4 in 100.64.0.0/10")
	}
	return bind, advertise, nil
}

func isPrivateIPv4(ip net.IP) bool {
	v4 := ip.To4()
	return v4 != nil && v4.IsPrivate()
}

func parseIPv4(name, raw string) (net.IP, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("%s is required when WEBRTC_ENABLED=true", name)
	}
	ip := net.ParseIP(raw)
	if ip == nil {
		return nil, fmt.Errorf("%s must be an IPv4 address", name)
	}
	if v4 := ip.To4(); v4 != nil {
		if v4.IsUnspecified() || v4.IsMulticast() {
			return nil, fmt.Errorf("%s must be a unicast IPv4 address", name)
		}
		return v4, nil
	}
	return nil, fmt.Errorf("%s must be an IPv4 address (IPv6 is not supported)", name)
}

// allowedRemoteIP is the allow-list for remote ICE candidates and peer-reflexive
// source addresses. In production it is the Tailscale CGNAT range (which covers
// Android VPN clients); tests may opt into loopback only.
func (c Config) allowedRemoteIP(ip net.IP) bool {
	v4 := ip.To4()
	if v4 == nil || v4.IsUnspecified() || v4.IsMulticast() {
		return false
	}
	if c.TestLoopback {
		return loopbackPrefix.Contains(v4)
	}
	return tailnetPrefix.Contains(v4)
}

func (c Config) bindIPv4() net.IP {
	if ip := net.ParseIP(strings.TrimSpace(c.BindIP)); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return v4
		}
	}
	return nil
}

func (c Config) advertiseIPv4() net.IP {
	if ip := net.ParseIP(strings.TrimSpace(c.AdvertiseIP)); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return v4
		}
	}
	return nil
}
