package webrtc

import (
	"fmt"
	"net"
	"strconv"
	"strings"
)

// sanitizeOffer validates the narrow offer contract and strips any remote ICE
// candidate outside the approved network before Pion ever sees it. A malicious
// authenticated client therefore cannot steer connectivity checks at arbitrary
// hosts; candidates outside the allow-list are ignored and an offer with no
// approved candidate is rejected.
func sanitizeOffer(raw string, cfg Config) (string, error) {
	if len(raw) == 0 || len(raw) > MaxOfferSDPBytes {
		return "", fmt.Errorf("%w: SDP must be 1..%d bytes", ErrInvalidOffer, MaxOfferSDPBytes)
	}
	if strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("%w: SDP contains NUL", ErrInvalidOffer)
	}
	lines := splitSDPLines(raw)
	if len(lines) == 0 || lines[0] != "v=0" {
		return "", fmt.Errorf("%w: SDP must start with v=0", ErrInvalidOffer)
	}
	if len(lines) > maxOfferLines {
		return "", fmt.Errorf("%w: SDP has too many lines", ErrInvalidOffer)
	}

	var (
		out          []string
		mediaCount   int
		inMedia      bool
		directions   []string
		hasUfrag     bool
		hasPwd       bool
		hasFingerpr  bool
		hasOpus      bool
		hasRtcpMux   bool
		candidateCnt int
		keptCands    int
		sawMDNS      bool
		mLineIndex   = -1
	)
	for _, line := range lines {
		switch {
		case strings.HasPrefix(line, "m="):
			mediaCount++
			if mediaCount > 1 {
				return "", fmt.Errorf("%w: exactly one audio m-line is required", ErrInvalidOffer)
			}
			inMedia = true
			fields := strings.Fields(line)
			if len(fields) < 4 || fields[0] != "m=audio" {
				return "", fmt.Errorf("%w: only one audio media section is supported", ErrInvalidOffer)
			}
			port, err := strconv.Atoi(fields[1])
			if err != nil || port < 1 || port > 65535 {
				return "", fmt.Errorf("%w: audio m-line has invalid port", ErrInvalidOffer)
			}
			out = append(out, line)
			mLineIndex = len(out) - 1
		case strings.HasPrefix(line, "a=candidate:"):
			candidateCnt++
			if candidateCnt > maxCandidates {
				return "", fmt.Errorf("%w: too many ICE candidates", ErrInvalidOffer)
			}
			if !inMedia {
				continue // drop session-level or misplaced candidates
			}
			if isMDNSCandidateLine(line) {
				// Browsers may obfuscate host candidates as *.local. We never
				// perform mDNS lookups; ICE can still complete through
				// client-originated checks and a peer-reflexive candidate.
				sawMDNS = true
				continue
			}
			if approvedCandidateLine(line, cfg) {
				out = append(out, line)
				keptCands++
			}
		default:
			if strings.HasPrefix(line, "a=remote-candidates:") {
				continue
			}
			if strings.HasPrefix(line, "c=") {
				// Neutralize the SDP default connection address; ICE candidates
				// are the only connectivity inputs and mDNS-only offers rely on
				// peer-reflexive checks instead of any default candidate.
				out = append(out, "c=IN IP4 0.0.0.0")
				continue
			}
			if inMedia {
				switch line {
				case "a=recvonly", "a=sendonly", "a=sendrecv", "a=inactive":
					directions = append(directions, line)
				}
			}
			lower := strings.ToLower(line)
			switch {
			case strings.HasPrefix(lower, "a=ice-ufrag:") && len(strings.TrimSpace(line[len("a=ice-ufrag:"):])) >= 4:
				hasUfrag = true
			case strings.HasPrefix(lower, "a=ice-pwd:") && len(strings.TrimSpace(line[len("a=ice-pwd:"):])) >= 16:
				hasPwd = true
			case strings.HasPrefix(lower, "a=fingerprint:") && len(strings.TrimSpace(line[len("a=fingerprint:"):])) > 0:
				hasFingerpr = true
			case strings.EqualFold(line, "a=rtcp-mux"):
				hasRtcpMux = true
			case strings.Contains(lower, " opus/48000/2"):
				hasOpus = true
			}
			out = append(out, line)
		}
	}

	if mediaCount != 1 {
		return "", fmt.Errorf("%w: exactly one audio m-line is required", ErrInvalidOffer)
	}
	if len(directions) != 1 || directions[0] != "a=recvonly" {
		return "", fmt.Errorf("%w: client offer must be recvonly audio", ErrInvalidOffer)
	}
	if !hasUfrag || !hasPwd {
		return "", fmt.Errorf("%w: offer is missing ICE credentials", ErrInvalidOffer)
	}
	if !hasFingerpr {
		return "", fmt.Errorf("%w: offer is missing a DTLS fingerprint", ErrInvalidOffer)
	}
	if !hasOpus {
		return "", fmt.Errorf("%w: offer must include stereo Opus 48 kHz", ErrInvalidOffer)
	}
	if !hasRtcpMux {
		return "", fmt.Errorf("%w: offer must enable rtcp-mux", ErrInvalidOffer)
	}
	if keptCands == 0 && !sawMDNS {
		return "", fmt.Errorf("%w: no ICE candidate is within the approved network (candidates=%d)", ErrInvalidOffer, candidateCnt)
	}
	if keptCands == 0 && sawMDNS && mLineIndex >= 0 {
		// Keep the media section offered but non-connectable by default; the
		// only ICE path is a peer-reflexive check from an approved source.
		fields := strings.Fields(out[mLineIndex])
		if len(fields) >= 2 {
			fields[1] = "9"
			out[mLineIndex] = strings.Join(fields, " ")
		}
	}

	return strings.Join(out, "\r\n") + "\r\n", nil
}

func isMDNSCandidateLine(line string) bool {
	const prefix = "a=candidate:"
	if !strings.HasPrefix(line, prefix) {
		return false
	}
	fields := strings.Fields(strings.TrimPrefix(line, prefix))
	if len(fields) < 8 || fields[1] != "1" || !strings.EqualFold(fields[2], "udp") {
		return false
	}
	if !strings.EqualFold(fields[6], "typ") || !strings.EqualFold(fields[7], "host") {
		return false
	}
	addr := strings.ToLower(fields[4])
	return strings.HasSuffix(addr, ".local") && len(addr) > len(".local")
}

func approvedCandidateLine(line string, cfg Config) bool {
	const prefix = "a=candidate:"
	if !strings.HasPrefix(line, prefix) {
		return false
	}
	fields := strings.Fields(strings.TrimPrefix(line, prefix))
	if len(fields) < 8 {
		return false
	}
	if fields[1] != "1" || !strings.EqualFold(fields[2], "udp") {
		return false
	}
	if _, err := strconv.ParseUint(fields[3], 10, 32); err != nil {
		return false
	}
	addr := net.ParseIP(fields[4])
	if addr == nil || addr.To4() == nil || !cfg.allowedRemoteIP(addr) {
		return false
	}
	port, err := strconv.Atoi(fields[5])
	if err != nil || port < 1 || port > 65535 {
		return false
	}
	if !strings.EqualFold(fields[6], "typ") || !strings.EqualFold(fields[7], "host") {
		return false
	}
	return true
}

// validateAnswerSDP checks the generated answer before it leaves the server:
// one sendonly stereo Opus/48000 audio section and only the configured host
// candidate on the single UDP port.
func validateAnswerSDP(raw string, cfg Config) error {
	advertise := cfg.advertiseIPv4()
	if advertise == nil {
		return fmt.Errorf("missing advertise IPv4")
	}
	lines := splitSDPLines(raw)
	var (
		mediaCount int
		sendonly   bool
		opus       bool
		inMedia    bool
		cands      int
		comp1Cands int
	)
	for _, line := range lines {
		switch {
		case strings.HasPrefix(line, "m="):
			mediaCount++
			if mediaCount > 1 || !strings.HasPrefix(line, "m=audio ") {
				return fmt.Errorf("answer must contain exactly one audio m-line")
			}
			inMedia = true
		case strings.HasPrefix(line, "a=candidate:"):
			if !inMedia {
				continue
			}
			cands++
			if cands > maxCandidates {
				return fmt.Errorf("answer has too many candidates")
			}
			fields := strings.Fields(strings.TrimPrefix(line, "a=candidate:"))
			if len(fields) < 8 || (fields[1] != "1" && fields[1] != "2") || !strings.EqualFold(fields[2], "udp") ||
				!strings.EqualFold(fields[6], "typ") || !strings.EqualFold(fields[7], "host") {
				return fmt.Errorf("answer candidate is not UDP host on the RTP/RTCP port")
			}
			if fields[1] == "1" {
				comp1Cands++
			}
			addr := net.ParseIP(fields[4])
			port, err := strconv.Atoi(fields[5])
			if addr == nil || !addr.Equal(advertise) || err != nil || port != cfg.UDPPort {
				return fmt.Errorf("answer candidate %s:%s is not the configured %s:%d", fields[4], fields[5], advertise, cfg.UDPPort)
			}
		case inMedia && line == "a=sendonly":
			sendonly = true
		}
		lower := strings.ToLower(line)
		if inMedia && strings.Contains(lower, " opus/48000/2") {
			opus = true
		}
	}
	if mediaCount != 1 || !sendonly {
		return fmt.Errorf("answer is not a single sendonly audio section")
	}
	if !opus {
		return fmt.Errorf("answer did not negotiate stereo Opus 48 kHz")
	}
	if comp1Cands == 0 {
		return fmt.Errorf("answer has no local RTP ICE candidate")
	}
	return nil
}

func splitSDPLines(raw string) []string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	parts := strings.Split(raw, "\n")
	lines := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			continue
		}
		lines = append(lines, part)
	}
	return lines
}
