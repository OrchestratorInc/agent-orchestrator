package mediadetect

import (
	"encoding/binary"
	"io"
)

// VideoRange is "hdr" or "sdr" from the colour box of an MP4 or QuickTime
// file's first video track, or "" when the headers do not say.
func VideoRange(r io.ReaderAt, size int64) string {
	visits := 0
	moov, moovEnd, ok := findBox(r, 0, size, "moov", &visits)
	if !ok {
		return ""
	}
	for start := moov; start < moovEnd; {
		box, ok := readBoxHeader(r, start, moovEnd, &visits)
		if !ok {
			return ""
		}
		start = box.end
		if box.kind != "trak" {
			continue
		}
		mdia, mdiaEnd, ok := findBox(r, box.body, box.end, "mdia", &visits)
		if ok && handlerType(r, mdia, mdiaEnd, &visits) == "vide" {
			return trackRange(r, mdia, mdiaEnd, &visits)
		}
	}
	return ""
}

func trackRange(r io.ReaderAt, start, end int64, visits *int) string {
	for _, kind := range []string{"minf", "stbl", "stsd"} {
		var ok bool
		if start, end, ok = findBox(r, start, end, kind, visits); !ok {
			return ""
		}
	}
	// version/flags (4), entry count (4), then the first entry's box.
	entry, ok := readBoxHeader(r, start+8, end, visits)
	if !ok {
		return ""
	}
	if entry.kind == "dvh1" || entry.kind == "dvhe" {
		return "hdr"
	}
	// A video entry has 78 bytes of fixed fields before its own boxes.
	colr, colrEnd, ok := findBox(r, entry.body+78, entry.end, "colr", visits)
	if !ok || colrEnd-colr < 8 {
		return ""
	}
	// Colour type (4), primaries (2), transfer (2).
	var colour [8]byte
	if _, err := r.ReadAt(colour[:], colr); err != nil {
		return ""
	}
	if kind := string(colour[:4]); kind != "nclx" && kind != "nclc" {
		return ""
	}
	switch binary.BigEndian.Uint16(colour[6:]) {
	case 16, 18: // PQ and HLG
		return "hdr"
	case 0, 2: // reserved and unspecified
		return ""
	}
	return "sdr"
}
