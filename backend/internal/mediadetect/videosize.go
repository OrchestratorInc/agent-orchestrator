package mediadetect

import (
	"encoding/binary"
	"io"
	"math"
)

// maxVideoSide bounds a believable frame side; anything larger is a corrupt header.
const maxVideoSide = 16384

// maxBoxVisits bounds how many box headers one probe reads, so a crafted file
// of thousands of tiny boxes cannot keep the publish busy.
const maxBoxVisits = 4096

// VideoSize reads an MP4 or QuickTime file's display size in pixels from its
// first video track header (moov/trak/tkhd), turned for a track rotated a
// quarter turn as a phone recording often is. It walks box headers with
// ReadAt, so a file whose moov sits at the end costs a few small reads, not a
// read of the whole file. ok is false for other containers (WebM) and for
// files without a usable video track.
func VideoSize(r io.ReaderAt, size int64) (width, height int, ok bool) {
	visits := 0
	moov, moovEnd, found := findBox(r, 0, size, "moov", &visits)
	if !found {
		return 0, 0, false
	}
	for start := moov; start < moovEnd; {
		box, ok := readBoxHeader(r, start, moovEnd, &visits)
		if !ok {
			return 0, 0, false
		}
		if box.kind == "trak" {
			if w, h, ok := trackVideoSize(r, box.body, box.end, &visits); ok {
				return w, h, true
			}
		}
		start = box.end
	}
	return 0, 0, false
}

// VideoSeconds reads an MP4 or QuickTime file's length from its movie header
// (moov/mvhd); 0 when the file does not say.
func VideoSeconds(r io.ReaderAt, size int64) float64 {
	visits := 0
	moov, moovEnd, _ := findBox(r, 0, size, "moov", &visits)
	mvhd, mvhdEnd, ok := findBox(r, moov, moovEnd, "mvhd", &visits)
	var body [32]byte
	if !ok || mvhdEnd-mvhd < int64(len(body)) {
		return 0
	}
	if _, err := r.ReadAt(body[:], mvhd); err != nil {
		return 0
	}
	// Version/flags (4), then the created and modified times: 4 bytes each, or 8 in version 1.
	timescale, duration, unset := binary.BigEndian.Uint32(body[12:]), uint64(binary.BigEndian.Uint32(body[16:])), uint64(math.MaxUint32)
	if body[0] == 1 {
		timescale, duration, unset = binary.BigEndian.Uint32(body[20:]), binary.BigEndian.Uint64(body[24:]), math.MaxUint64
	}
	if timescale == 0 || duration == unset {
		return 0
	}
	return float64(duration) / float64(timescale)
}

// IndexFirst reports whether an MP4 or QuickTime file's index (moov) comes
// before its frames (mdat) and covers all of them, which a fragmented file's
// (moof) does not.
func IndexFirst(r io.ReaderAt, size int64) bool {
	visits := 0
	moov, _, ok := findBox(r, 0, size, "moov", &visits)
	mdat, _, hasFrames := findBox(r, 0, size, "mdat", &visits)
	_, _, fragmented := findBox(r, 0, size, "moof", &visits)
	return ok && hasFrames && moov < mdat && !fragmented
}

type boxHeader struct {
	kind      string
	body, end int64
}

// readBoxHeader reads the box at start, which must end by limit.
func readBoxHeader(r io.ReaderAt, start, limit int64, visits *int) (boxHeader, bool) {
	*visits++
	if *visits > maxBoxVisits || limit-start < 8 {
		return boxHeader{}, false
	}
	var head [16]byte
	if _, err := r.ReadAt(head[:8], start); err != nil {
		return boxHeader{}, false
	}
	boxSize := int64(binary.BigEndian.Uint32(head[:4]))
	body := start + 8
	switch boxSize {
	case 0: // runs to the end of its parent
		boxSize = limit - start
	case 1: // 64-bit size follows the type
		if limit-start < 16 {
			return boxHeader{}, false
		}
		if _, err := r.ReadAt(head[8:16], start+8); err != nil {
			return boxHeader{}, false
		}
		// Posted videos are capped far below 4 GiB, so a box whose size needs
		// the high word cannot fit; the low word widens to int64 losslessly.
		if binary.BigEndian.Uint32(head[8:12]) != 0 {
			return boxHeader{}, false
		}
		boxSize = int64(binary.BigEndian.Uint32(head[12:16]))
		body = start + 16
	}
	if boxSize < body-start || boxSize > limit-start {
		return boxHeader{}, false
	}
	return boxHeader{kind: string(head[4:8]), body: body, end: start + boxSize}, true
}

// findBox returns the body and end of the first child of kind between start and limit.
func findBox(r io.ReaderAt, start, limit int64, kind string, visits *int) (int64, int64, bool) {
	for start < limit {
		box, ok := readBoxHeader(r, start, limit, visits)
		if !ok {
			return 0, 0, false
		}
		if box.kind == kind {
			return box.body, box.end, true
		}
		start = box.end
	}
	return 0, 0, false
}

// trackVideoSize reads a trak's tkhd size when its handler is video.
func trackVideoSize(r io.ReaderAt, start, limit int64, visits *int) (int, int, bool) {
	if mdia, mdiaEnd, ok := findBox(r, start, limit, "mdia", visits); ok {
		if hdlr, hdlrEnd, ok := findBox(r, mdia, mdiaEnd, "hdlr", visits); ok {
			// version/flags (4), pre_defined (4), handler_type (4).
			var handler [4]byte
			if hdlrEnd-hdlr < 12 {
				return 0, 0, false
			}
			if _, err := r.ReadAt(handler[:], hdlr+8); err != nil || string(handler[:]) != "vide" {
				return 0, 0, false
			}
		}
	}
	tkhd, tkhdEnd, ok := findBox(r, start, limit, "tkhd", visits)
	if !ok {
		return 0, 0, false
	}
	// A version 1 header carries 64-bit times: 96 bytes against version 0's 84.
	body := make([]byte, min(tkhdEnd-tkhd, 96))
	if _, err := r.ReadAt(body, tkhd); err != nil || len(body) < 84 {
		return 0, 0, false
	}
	// After version/flags and the times: reserved (8), layer, alternate group,
	// volume, reserved (2 each), the 3x3 matrix (36), then width and height (16.16).
	matrix := 4 + 20 + 16
	if body[0] == 1 {
		matrix = 4 + 32 + 16
	}
	if len(body) < matrix+36+8 {
		return 0, 0, false
	}
	width := int(binary.BigEndian.Uint32(body[matrix+36:]) >> 16)
	height := int(binary.BigEndian.Uint32(body[matrix+40:]) >> 16)
	if width <= 0 || height <= 0 || width > maxVideoSide || height > maxVideoSide {
		return 0, 0, false
	}
	// A quarter turn has a = d = 0 in the matrix's [a b; c d] part; only zero
	// tests are needed, so the fixed-point words are compared as read.
	a := binary.BigEndian.Uint32(body[matrix:])
	b := binary.BigEndian.Uint32(body[matrix+4:])
	d := binary.BigEndian.Uint32(body[matrix+16:])
	if a == 0 && d == 0 && b != 0 {
		width, height = height, width
	}
	return width, height, true
}
