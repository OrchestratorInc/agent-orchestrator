package mediadetect

import (
	"encoding/binary"
	"testing"
)

func makeFtyp(major string, compat ...string) []byte {
	size := 16 + 4*len(compat)
	buf := make([]byte, size)
	binary.BigEndian.PutUint32(buf[:4], uint32(size))
	copy(buf[4:8], "ftyp")
	copy(buf[8:12], major)
	for i, c := range compat {
		copy(buf[16+4*i:], c)
	}
	return buf
}

func TestDetectPhotosAndVideos(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde")
	jpg := []byte("\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00")
	gif := []byte("GIF89a\x01\x00\x01\x00\x00\x00\x00;")
	webp := []byte("RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x00\x00\x00\x00")
	bmp := make([]byte, 20)
	copy(bmp[:2], "BM")
	binary.LittleEndian.PutUint32(bmp[14:18], 40)
	svg := []byte(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>`)
	avif := makeFtyp("avif", "mif1")
	mp4 := makeFtyp("isom", "iso2", "avc1", "mp41")
	m4v := makeFtyp("M4V ", "isom")
	mov := makeFtyp("qt  ", "qt  ")
	webm := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 'w', 'e', 'b', 'm', 0x42, 0x87, 0x81, 0x02}
	webm2Byte := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x40, 0x04, 'w', 'e', 'b', 'm', 0x42, 0x87, 0x81, 0x02}

	cases := []struct {
		name     string
		data     []byte
		hint     string
		wantKind Kind
		wantMIME string
		wantExt  string
	}{
		{"png", png, "shot.png", KindImage, "image/png", ".png"},
		{"jpg", jpg, "photo.jpeg", KindImage, "image/jpeg", ".jpg"},
		{"gif", gif, "anim.gif", KindImage, "image/gif", ".gif"},
		{"webp", webp, "pic.webp", KindImage, "image/webp", ".webp"},
		{"bmp", bmp, "pic.bmp", KindImage, "image/bmp", ".bmp"},
		{"svg", svg, "icon.svg", KindImage, "image/svg+xml", ".svg"},
		{"avif", avif, "pic.avif", KindImage, "image/avif", ".avif"},
		{"mp4", mp4, "demo.mp4", KindVideo, "video/mp4", ".mp4"},
		{"m4v", m4v, "clip.m4v", KindVideo, "video/mp4", ".mp4"},
		{"mov", mov, "screen.mov", KindVideo, "video/quicktime", ".mov"},
		{"webm", webm, "rec.webm", KindVideo, "video/webm", ".webm"},
		{"webm 2-byte vint", webm2Byte, "rec2.webm", KindVideo, "video/webm", ".webm"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := Detect(tc.data, tc.hint)
			if !ok {
				t.Fatalf("Detect(%s) = false, want true", tc.name)
			}
			if got.Kind != tc.wantKind || got.MIMEType != tc.wantMIME || got.Ext != tc.wantExt {
				t.Fatalf("Detect(%s) = %+v, want {%s %s %s}", tc.name, got, tc.wantKind, tc.wantMIME, tc.wantExt)
			}
		})
	}
}

func TestDetectRejectsNonMediaAndDisguisedFiles(t *testing.T) {
	oggAudio := append([]byte("OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x02\x03\x04\x00\x00\x00\x00\x00\x00\x00\x00\x01\x1e"), []byte("\x01vorbis\x00\x00\x00\x00")...)
	oggTheora := append([]byte("OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x02\x03\x04\x00\x00\x00\x00\x00\x00\x00\x00\x01\x2a"), []byte("\x80theora\x03\x02\x01")...)
	oggZeros := append([]byte("OggS"), make([]byte, 40)...)
	m4a := makeFtyp("M4A ", "isom", "iso2")
	mkv := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a'}
	heic := makeFtyp("heic", "mif1")

	for _, tc := range []struct {
		name string
		data []byte
		hint string
	}{
		{"empty", nil, "a.png"},
		{"plain text disguised as mp4", []byte("root:x:0:0:root:/root:/bin/bash\n"), "demo.mp4"},
		{"html disguised as svg", []byte("<html><script>alert(1)</script></html>"), "x.svg"},
		{"BM text not bmp", []byte("BM this is just text with enough bytes"), "x.bmp"},
		{"ogg audio disguised as ogv", oggAudio, "audio.ogv"},
		{"ogv theora unsupported inline", oggTheora, "rec.ogv"},
		{"ogg without video header", oggZeros, "empty.ogv"},
		{"m4a audio with isom compat", m4a, "voice.m4a"},
		{"matroska not webm", mkv, "video.webm"},
		{"heic unsupported", heic, "photo.heic"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, ok := Detect(tc.data, tc.hint); ok {
				t.Fatalf("Detect(%s) = %+v, want rejected", tc.name, got)
			}
		})
	}
}
