package stream

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"testing"
)

// oggPage is the decoded form of a single Ogg page, sufficient to validate the
// live stream produced by the encoder.
type oggPage struct {
	Version    byte
	HeaderType byte
	Granule    uint64
	Serial     uint32
	Sequence   uint32
	Segments   []byte // segment table (lacing values)
	Payload    []byte
	Offset     int // byte offset of the page within the parsed buffer
	Size       int // total page size including the 27-byte header
}

const (
	oggHeaderSize   = 27
	oggBOS          = 0x02
	oggNoGranulePos = ^uint64(0)
	oggMaxPageSize  = oggHeaderSize + 255 + 255*255
)

// oggPageSizeAt validates the header at the start of data and returns the full
// page size. It returns a descriptive error for malformed or truncated input.
func oggPageSizeAt(data []byte) (int, error) {
	if len(data) < oggHeaderSize {
		return 0, fmt.Errorf("truncated ogg page header: have %d of %d bytes", len(data), oggHeaderSize)
	}
	if !bytes.Equal(data[0:4], []byte("OggS")) {
		return 0, fmt.Errorf("missing OggS capture pattern at offset 0 (got %q)", data[0:4])
	}
	if data[4] != 0 {
		return 0, fmt.Errorf("unsupported ogg version %d", data[4])
	}

	nsegs := int(data[26])
	if len(data) < oggHeaderSize+nsegs {
		return 0, fmt.Errorf("truncated ogg segment table: have %d of %d bytes", len(data)-oggHeaderSize, nsegs)
	}

	payloadLen := 0
	for _, lacing := range data[oggHeaderSize : oggHeaderSize+nsegs] {
		payloadLen += int(lacing)
	}
	need := oggHeaderSize + nsegs + payloadLen
	if len(data) < need {
		return 0, fmt.Errorf("truncated ogg page payload: have %d of %d bytes", len(data), need)
	}
	return need, nil
}

// parseOggPages parses concatenated Ogg pages. It fails on a truncated page,
// which is what a fully-read stream must never contain.
func parseOggPages(data []byte) ([]oggPage, error) {
	var pages []oggPage
	offset := 0
	for offset < len(data) {
		size, err := oggPageSizeAt(data[offset:])
		if err != nil {
			return pages, fmt.Errorf("page %d at offset %d: %w", len(pages), offset, err)
		}

		nsegs := int(data[offset+26])
		segStart := offset + oggHeaderSize
		payloadStart := segStart + nsegs
		payloadLen := size - (payloadStart - offset)

		pages = append(pages, oggPage{
			Version:    data[offset+4],
			HeaderType: data[offset+5],
			Granule:    binary.LittleEndian.Uint64(data[offset+6 : offset+14]),
			Serial:     binary.LittleEndian.Uint32(data[offset+14 : offset+18]),
			Sequence:   binary.LittleEndian.Uint32(data[offset+18 : offset+22]),
			Segments:   data[segStart:payloadStart],
			Payload:    data[payloadStart : payloadStart+payloadLen],
			Offset:     offset,
			Size:       size,
		})
		offset += size
	}
	return pages, nil
}

// trimIncompleteTail drops a trailing partial page, which is expected when a
// live HTTP stream is cut off mid-page by the client disconnecting.
func trimIncompleteTail(data []byte) []byte {
	offset := 0
	for offset < len(data) {
		size, err := oggPageSizeAt(data[offset:])
		if err != nil {
			break
		}
		offset += size
	}
	return data[:offset]
}

// validateOggStream asserts the structural invariants of a captured live
// stream: BOS plus Opus headers first, contiguous page sequence numbers from 0,
// non-decreasing granule positions and exactly-sized pages.
func validateOggStream(t *testing.T, data []byte) []oggPage {
	t.Helper()

	pages, err := parseOggPages(data)
	if err != nil {
		t.Fatalf("parse captured Ogg stream (%d bytes): %v", len(data), err)
	}
	if len(pages) < 2 {
		t.Fatalf("captured stream has %d pages, want at least 2 (OpusHead and OpusTags)", len(pages))
	}

	first := pages[0]
	if first.HeaderType&oggBOS == 0 {
		t.Errorf("first page header type = 0x%02x, want BOS bit set", first.HeaderType)
	}
	if !bytes.HasPrefix(first.Payload, []byte("OpusHead")) {
		t.Errorf("first page payload = %q, want it to start with OpusHead", firstPayloadSnippet(first.Payload))
	}
	if first.Sequence != 0 {
		t.Errorf("first page sequence = %d, want 0", first.Sequence)
	}

	second := pages[1]
	if !bytes.Contains(second.Payload, []byte("OpusTags")) {
		t.Errorf("second page payload = %q, want it to contain OpusTags", firstPayloadSnippet(second.Payload))
	}

	var prevGranule uint64
	haveGranule := false
	for i, page := range pages {
		if page.Sequence != uint32(i) {
			t.Errorf("page %d sequence = %d, want %d (contiguous from 0)", i, page.Sequence, i)
		}

		if page.Granule != oggNoGranulePos {
			if haveGranule && page.Granule < prevGranule {
				t.Errorf("page %d granule = %d, want >= previous granule %d", i, page.Granule, prevGranule)
			}
			prevGranule = page.Granule
			haveGranule = true
		}

		var lacingSum int
		for _, lacing := range page.Segments {
			lacingSum += int(lacing)
		}
		if lacingSum != len(page.Payload) {
			t.Errorf("page %d segment table sums to %d, payload is %d bytes", i, lacingSum, len(page.Payload))
		}

		wantSize := oggHeaderSize + len(page.Segments) + len(page.Payload)
		if page.Size != wantSize {
			t.Errorf("page %d size = %d, want %d (header + segment table + payload)", i, page.Size, wantSize)
		}
		if page.Size > oggMaxPageSize {
			t.Errorf("page %d size = %d, larger than any valid Ogg page (%d)", i, page.Size, oggMaxPageSize)
		}
		if len(page.Segments) == 0 && len(page.Payload) != 0 {
			t.Errorf("page %d has no segments but %d payload bytes", i, len(page.Payload))
		}
	}

	return pages
}

func firstPayloadSnippet(payload []byte) string {
	const max = 32
	if len(payload) > max {
		payload = payload[:max]
	}
	return string(payload)
}

// buildOggPage constructs a single-segment-chain Ogg page (the CRC is left
// zero: the parser does not verify it).
func buildOggPage(headerType byte, granule uint64, serial, sequence uint32, payload []byte) []byte {
	var segments []byte
	for remaining := len(payload); remaining > 0; {
		n := remaining
		if n > 255 {
			n = 255
		}
		segments = append(segments, byte(n))
		remaining -= n
	}
	return buildOggPageSegments(headerType, granule, serial, sequence, segments, payload)
}

func buildOggPageSegments(headerType byte, granule uint64, serial, sequence uint32, segments, payload []byte) []byte {
	buf := make([]byte, oggHeaderSize+len(segments)+len(payload))
	copy(buf[0:4], "OggS")
	buf[4] = 0
	buf[5] = headerType
	binary.LittleEndian.PutUint64(buf[6:14], granule)
	binary.LittleEndian.PutUint32(buf[14:18], serial)
	binary.LittleEndian.PutUint32(buf[18:22], sequence)
	// buf[22:26] is the CRC; zero is fine for structural tests.
	buf[26] = byte(len(segments))
	copy(buf[oggHeaderSize:], segments)
	copy(buf[oggHeaderSize+len(segments):], payload)
	return buf
}

func TestParseOggPagesHandBuilt(t *testing.T) {
	t.Parallel()

	head := buildOggPage(oggBOS, 0, 77, 0, []byte("OpusHead\x01\x02"))
	audioPayload := make([]byte, 42)
	audio := buildOggPage(0, 960, 77, 1, audioPayload)
	data := append(append([]byte{}, head...), audio...)

	pages, err := parseOggPages(data)
	if err != nil {
		t.Fatalf("parseOggPages() error = %v, want nil", err)
	}
	if len(pages) != 2 {
		t.Fatalf("parsed %d pages, want 2", len(pages))
	}

	got := pages[0]
	if got.Version != 0 {
		t.Errorf("version = %d, want 0", got.Version)
	}
	if got.HeaderType != oggBOS {
		t.Errorf("header type = 0x%02x, want 0x%02x", got.HeaderType, oggBOS)
	}
	if got.Granule != 0 {
		t.Errorf("granule = %d, want 0", got.Granule)
	}
	if got.Serial != 77 {
		t.Errorf("serial = %d, want 77", got.Serial)
	}
	if got.Sequence != 0 {
		t.Errorf("sequence = %d, want 0", got.Sequence)
	}
	if !bytes.Equal(got.Payload, []byte("OpusHead\x01\x02")) {
		t.Errorf("payload = %q", got.Payload)
	}
	if got.Offset != 0 {
		t.Errorf("offset = %d, want 0", got.Offset)
	}
	if got.Size != len(head) {
		t.Errorf("size = %d, want %d", got.Size, len(head))
	}

	if pages[1].Sequence != 1 {
		t.Errorf("second sequence = %d, want 1", pages[1].Sequence)
	}
	if pages[1].Offset != len(head) {
		t.Errorf("second offset = %d, want %d", pages[1].Offset, len(head))
	}
	if pages[1].Granule != 960 {
		t.Errorf("second granule = %d, want 960", pages[1].Granule)
	}
}

func TestParseOggPagesMultiSegment(t *testing.T) {
	t.Parallel()

	payload := bytes.Repeat([]byte{0xAB}, 300) // requires lacing 255 + 45
	page := buildOggPage(0, 480, 1, 9, payload)
	pages, err := parseOggPages(page)
	if err != nil {
		t.Fatalf("parseOggPages() error = %v", err)
	}
	if len(pages) != 1 {
		t.Fatalf("parsed %d pages, want 1", len(pages))
	}
	if len(pages[0].Segments) != 2 {
		t.Fatalf("segment table length = %d, want 2", len(pages[0].Segments))
	}
	if pages[0].Segments[0] != 255 || pages[0].Segments[1] != 45 {
		t.Errorf("segments = %v, want [255 45]", pages[0].Segments)
	}
	if !bytes.Equal(pages[0].Payload, payload) {
		t.Error("payload mismatch after multi-segment parse")
	}
	if pages[0].Size != len(page) {
		t.Errorf("size = %d, want %d", pages[0].Size, len(page))
	}
}

func TestParseOggPagesEmptyAndZeroLength(t *testing.T) {
	t.Parallel()

	pages, err := parseOggPages(nil)
	if err != nil || len(pages) != 0 {
		t.Fatalf("parseOggPages(nil) = %d pages, %v; want 0 pages, nil", len(pages), err)
	}

	// A page with an empty segment table and no payload is structurally valid.
	page := buildOggPageSegments(0, 0, 5, 2, nil, nil)
	if len(page) != oggHeaderSize {
		t.Fatalf("empty page length = %d, want %d", len(page), oggHeaderSize)
	}
	pages, err = parseOggPages(page)
	if err != nil {
		t.Fatalf("parseOggPages(empty page) error = %v", err)
	}
	if len(pages) != 1 || pages[0].Size != oggHeaderSize {
		t.Fatalf("parsed %d pages, want 1 of %d bytes", len(pages), oggHeaderSize)
	}
}

func TestParseOggPagesErrors(t *testing.T) {
	t.Parallel()

	valid := buildOggPage(0, 0, 1, 0, []byte("hello world"))
	multi := buildOggPageSegments(0, 0, 1, 0, []byte{3, 3}, []byte("abcdef"))

	cases := []struct {
		name string
		data []byte
	}{
		{name: "truncated header", data: valid[:10]},
		{name: "truncated segment table", data: multi[:oggHeaderSize+1]},
		{name: "truncated payload", data: valid[:len(valid)-1]},
		{name: "bad capture pattern", data: append([]byte("XggS"), valid[4:]...)},
		{name: "unsupported version", data: func() []byte {
			b := append([]byte{}, valid...)
			b[4] = 1
			return b
		}()},
		{name: "trailing garbage", data: append(append([]byte{}, valid...), []byte("not-an-ogg-page")...)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			pages, err := parseOggPages(tc.data)
			if err == nil {
				t.Fatalf("parseOggPages() = %d pages, nil; want error", len(pages))
			}
		})
	}
}

func TestTrimIncompleteTail(t *testing.T) {
	t.Parallel()

	first := buildOggPage(oggBOS, 0, 1, 0, []byte("OpusHead"))
	second := buildOggPage(0, 480, 1, 1, make([]byte, 100))
	third := buildOggPage(0, 960, 1, 2, make([]byte, 80))

	data := append(append(append([]byte{}, first...), second...), third[:len(third)/2]...)

	trimmed := trimIncompleteTail(data)
	if len(trimmed) != len(first)+len(second) {
		t.Errorf("trimmed length = %d, want %d", len(trimmed), len(first)+len(second))
	}
	pages, err := parseOggPages(trimmed)
	if err != nil {
		t.Fatalf("parseOggPages(trimmed) error = %v", err)
	}
	if len(pages) != 2 {
		t.Errorf("parsed %d pages after trimming, want 2", len(pages))
	}

	if got := trimIncompleteTail(first); !bytes.Equal(got, first) {
		t.Error("trimIncompleteTail() modified a complete stream")
	}
}
