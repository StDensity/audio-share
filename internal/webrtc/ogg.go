package webrtc

import (
	"bytes"
	"errors"
	"fmt"
	"io"
)

const (
	oggHeaderSize      = 27
	maxOggPagePayload  = 255 * 255
	maxOpusPacketBytes = 8 * 1024
)

// oggPacketReader extracts individual Opus packets from FFmpeg's Ogg muxer
// output. The HTTP transport keeps Ogg pages for the browser; WebRTC needs one
// 20 ms Opus packet per RTP packet, so the header pages are skipped and each
// subsequent Ogg packet is returned separately.
type oggPacketReader struct {
	r           io.Reader
	carry       []byte
	packets     [][]byte
	headerCount int
}

func newOggPacketReader(r io.Reader) *oggPacketReader {
	return &oggPacketReader{r: r}
}

// Next returns the next Opus audio packet.
func (o *oggPacketReader) Next() ([]byte, error) {
	for len(o.packets) == 0 {
		header, payload, err := o.readPage()
		if err != nil {
			return nil, err
		}
		if err := o.appendPage(header, payload); err != nil {
			return nil, err
		}
	}
	pkt := o.packets[0]
	o.packets = o.packets[1:]
	return pkt, nil
}

func (o *oggPacketReader) readPage() ([]byte, []byte, error) {
	var header [oggHeaderSize]byte
	if _, err := io.ReadFull(o.r, header[:]); err != nil {
		return nil, nil, err
	}
	if !bytes.Equal(header[0:4], []byte("OggS")) {
		return nil, nil, errors.New("ogg: missing OggS capture pattern")
	}
	if header[4] != 0 {
		return nil, nil, fmt.Errorf("ogg: unsupported version %d", header[4])
	}
	nsegs := int(header[26])
	segments := make([]byte, nsegs)
	if _, err := io.ReadFull(o.r, segments); err != nil {
		return nil, nil, fmt.Errorf("ogg: truncated segment table: %w", err)
	}
	payloadLen := 0
	for _, lacing := range segments {
		payloadLen += int(lacing)
	}
	if payloadLen > maxOggPagePayload {
		return nil, nil, errors.New("ogg: page payload too large")
	}
	payload := make([]byte, payloadLen)
	if _, err := io.ReadFull(o.r, payload); err != nil {
		return nil, nil, fmt.Errorf("ogg: truncated page payload: %w", err)
	}
	return segments, payload, nil
}

func (o *oggPacketReader) appendPage(segments, payload []byte) error {
	offset := 0
	for _, lacingByte := range segments {
		n := int(lacingByte)
		if offset+n > len(payload) {
			return errors.New("ogg: segment exceeds page payload")
		}
		if len(o.carry)+n > maxOpusPacketBytes {
			return errors.New("ogg: packet exceeds limit")
		}
		o.carry = append(o.carry, payload[offset:offset+n]...)
		offset += n
		if n == 255 {
			continue // packet continues in the next segment/page
		}
		pkt := o.carry
		o.carry = nil
		if err := o.acceptPacket(pkt); err != nil {
			return err
		}
	}
	return nil
}

func (o *oggPacketReader) acceptPacket(pkt []byte) error {
	switch o.headerCount {
	case 0:
		if !bytes.HasPrefix(pkt, []byte("OpusHead")) {
			return errors.New("ogg: first packet is not OpusHead")
		}
		o.headerCount++
		return nil
	case 1:
		if !bytes.HasPrefix(pkt, []byte("OpusTags")) {
			return errors.New("ogg: second packet is not OpusTags")
		}
		o.headerCount++
		return nil
	default:
		if len(pkt) == 0 {
			return nil
		}
		o.packets = append(o.packets, pkt)
		return nil
	}
}
