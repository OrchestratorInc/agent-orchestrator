package mediadetect

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func box(kind string, children ...[]byte) []byte {
	body := bytes.Join(children, nil)
	out := make([]byte, 8, 8+len(body))
	binary.BigEndian.PutUint32(out[:4], uint32(8+len(body)))
	copy(out[4:8], kind)
	return append(out, body...)
}

// largeBox writes a box with the 64-bit size form; high adds to the size's high word.
func largeBox(kind string, high uint32, children ...[]byte) []byte {
	body := bytes.Join(children, nil)
	out := make([]byte, 16, 16+len(body))
	binary.BigEndian.PutUint32(out[:4], 1)
	copy(out[4:8], kind)
	binary.BigEndian.PutUint32(out[8:12], high)
	binary.BigEndian.PutUint32(out[12:16], uint32(16+len(body)))
	return append(out, body...)
}

func hdlr(handler string) []byte {
	body := make([]byte, 24)
	copy(body[8:12], handler)
	return box("hdlr", body)
}

// tkhd builds a track header; quarter writes a 90 degree rotation matrix.
func tkhd(version byte, width, height int, quarter bool) []byte {
	times := 20
	if version == 1 {
		times = 32
	}
	body := make([]byte, 4+times+16+36+8)
	body[0] = version
	matrix := body[4+times+16:]
	if quarter {
		binary.BigEndian.PutUint32(matrix[4:], 0x00010000)
		binary.BigEndian.PutUint32(matrix[12:], 0xFFFF0000)
	} else {
		binary.BigEndian.PutUint32(matrix[0:], 0x00010000)
		binary.BigEndian.PutUint32(matrix[16:], 0x00010000)
	}
	binary.BigEndian.PutUint32(matrix[32:], 0x40000000)
	binary.BigEndian.PutUint32(body[4+times+16+36:], uint32(width)<<16)
	binary.BigEndian.PutUint32(body[4+times+16+40:], uint32(height)<<16)
	return box("tkhd", body)
}

func trak(header []byte, handler string) []byte {
	return box("trak", header, box("mdia", box("mdhd", make([]byte, 24)), hdlr(handler)))
}

func TestVideoSize(t *testing.T) {
	ftyp := makeFtyp("isom", "mp41")
	audio := trak(tkhd(0, 0, 0, false), "soun")
	cases := []struct {
		name       string
		file       []byte
		wantW      int
		wantH      int
		wantParsed bool
	}{
		{"fast start", bytes.Join([][]byte{ftyp, box("moov", box("mvhd", make([]byte, 100)), trak(tkhd(0, 1280, 800, false), "vide")), box("mdat", make([]byte, 64))}, nil), 1280, 800, true},
		{"moov at end, audio first", bytes.Join([][]byte{ftyp, box("mdat", make([]byte, 4096)), box("moov", audio, trak(tkhd(0, 1920, 1080, false), "vide"))}, nil), 1920, 1080, true},
		{"rotated phone recording", bytes.Join([][]byte{ftyp, box("moov", trak(tkhd(0, 1920, 1080, true), "vide"))}, nil), 1080, 1920, true},
		{"version 1 header", bytes.Join([][]byte{ftyp, box("moov", trak(tkhd(1, 640, 480, false), "vide"))}, nil), 640, 480, true},
		{"64-bit box size", bytes.Join([][]byte{ftyp, largeBox("moov", 0, trak(tkhd(0, 1280, 720, false), "vide"))}, nil), 1280, 720, true},
		{"box past 4 GiB", bytes.Join([][]byte{ftyp, largeBox("moov", 1, trak(tkhd(0, 1280, 720, false), "vide"))}, nil), 0, 0, false},
		{"audio only", bytes.Join([][]byte{ftyp, box("moov", audio)}, nil), 0, 0, false},
		{"no moov", bytes.Join([][]byte{ftyp, box("mdat", make([]byte, 32))}, nil), 0, 0, false},
		{"truncated", bytes.Join([][]byte{ftyp, box("moov", trak(tkhd(0, 1280, 800, false), "vide"))}, nil)[:60], 0, 0, false},
		{"webm", []byte("\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm"), 0, 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w, h, ok := VideoSize(bytes.NewReader(tc.file), int64(len(tc.file)))
			if ok != tc.wantParsed || w != tc.wantW || h != tc.wantH {
				t.Fatalf("VideoSize = %d x %d, %v; want %d x %d, %v", w, h, ok, tc.wantW, tc.wantH, tc.wantParsed)
			}
		})
	}
}
