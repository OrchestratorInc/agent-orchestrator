// Package mediadetect identifies supported inline photo and video formats from
// file magic bytes rather than trusting caller-supplied file names or MIME
// types.
package mediadetect

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"io"
	"net/http"
	"strings"

	"golang.org/x/net/html/charset"
)

// Kind distinguishes inline photos from inline videos.
type Kind string

// Supported inline media kinds.
const (
	KindImage Kind = "image"
	KindVideo Kind = "video"
)

// SniffBytes is the prefix length needed to identify any supported photo or
// video format. SVG documents may open with an XML prolog, comments, or a
// DOCTYPE before the <svg> root element.
const SniffBytes = 64 << 10

// Format describes a verified media container.
type Format struct {
	Kind     Kind
	MIMEType string
	// Ext is the canonical dot-prefixed extension (for example ".png", ".mp4").
	Ext string
}

var extToFormat = map[string]Format{
	".avif": {Kind: KindImage, MIMEType: "image/avif", Ext: ".avif"},
	".bmp":  {Kind: KindImage, MIMEType: "image/bmp", Ext: ".bmp"},
	".gif":  {Kind: KindImage, MIMEType: "image/gif", Ext: ".gif"},
	".ico":  {Kind: KindImage, MIMEType: "image/x-icon", Ext: ".ico"},
	".jpg":  {Kind: KindImage, MIMEType: "image/jpeg", Ext: ".jpg"},
	".png":  {Kind: KindImage, MIMEType: "image/png", Ext: ".png"},
	".svg":  {Kind: KindImage, MIMEType: "image/svg+xml", Ext: ".svg"},
	".webp": {Kind: KindImage, MIMEType: "image/webp", Ext: ".webp"},
	".mov":  {Kind: KindVideo, MIMEType: "video/quicktime", Ext: ".mov"},
	".mp4":  {Kind: KindVideo, MIMEType: "video/mp4", Ext: ".mp4"},
	".ogv":  {Kind: KindVideo, MIMEType: "video/ogg", Ext: ".ogv"},
	".webm": {Kind: KindVideo, MIMEType: "video/webm", Ext: ".webm"},
}

// FormatForExt returns the canonical media format for a verified canonical
// extension stored in a media ID.
func FormatForExt(ext string) (Format, bool) {
	f, ok := extToFormat[strings.ToLower(ext)]
	return f, ok
}

// Detect identifies a supported photo or video format from its leading bytes.
// filenameHint is unused and retained only for API compatibility; detection
// relies strictly on container and image magic bytes.
func Detect(prefix []byte, _ string) (Format, bool) {
	if len(prefix) == 0 {
		return Format{}, false
	}
	// Check container-specific signatures first, because http.DetectContentType
	// classifies some MP4/QuickTime/AVIF/WebM files as application/octet-stream.
	if f, ok := detectISOBMFF(prefix); ok {
		return f, true
	}
	if isWebM(prefix) {
		return extToFormat[".webm"], true
	}
	if isOggVideo(prefix) {
		return extToFormat[".ogv"], true
	}

	switch mime := http.DetectContentType(prefix); {
	case mime == "image/png":
		return extToFormat[".png"], true
	case mime == "image/jpeg":
		return extToFormat[".jpg"], true
	case mime == "image/gif":
		return extToFormat[".gif"], true
	case mime == "image/webp":
		return extToFormat[".webp"], true
	case mime == "image/x-icon":
		return extToFormat[".ico"], true
	case mime == "image/bmp" && isBMP(prefix):
		return extToFormat[".bmp"], true
	case isSVG(prefix):
		return extToFormat[".svg"], true
	}
	return Format{}, false
}

// isBMP checks the size of the info header that follows the 14-byte file
// header; every BMP version uses one of these, so text that merely starts
// with "BM" is refused.
func isBMP(data []byte) bool {
	if len(data) < 18 {
		return false
	}
	switch binary.LittleEndian.Uint32(data[14:18]) {
	case 12, 16, 40, 52, 56, 64, 108, 124:
		return true
	}
	return false
}

// detectISOBMFF inspects an ISO Base Media File Format ftyp box and classifies
// AVIF images, QuickTime MOV videos, and MP4/M4V videos from their brands.
func detectISOBMFF(data []byte) (Format, bool) {
	if len(data) < 16 || string(data[4:8]) != "ftyp" {
		return Format{}, false
	}
	size := int(binary.BigEndian.Uint32(data[:4]))
	if size < 16 || size > len(data) || size%4 != 0 {
		return Format{}, false
	}
	var hasAVIF, hasQT, hasMP4 bool
	checkBrand := func(brand string) {
		switch brand {
		case "avif", "avis":
			hasAVIF = true
		case "qt  ":
			hasQT = true
		case "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
			"mp41", "mp42", "avc1", "M4V ", "M4VH", "M4VP",
			"f4v ", "dash", "msdh", "msix", "3gp4", "3gp5", "3gp6", "3g2a":
			hasMP4 = true
		}
	}
	major := string(data[8:12])
	// Reject audio-only ISO-BMFF major brands before checking compatible brands
	// (an M4A file commonly lists "isom" as a compatible brand).
	switch major {
	case "M4A ", "M4B ", "M4P ", "mp4a", "f4a ", "f4b ":
		return Format{}, false
	}
	checkBrand(major)
	for at := 16; at < size; at += 4 {
		checkBrand(string(data[at : at+4]))
	}
	switch {
	case hasAVIF:
		return extToFormat[".avif"], true
	case major == "qt  " || (hasQT && !hasMP4):
		return extToFormat[".mov"], true
	case hasMP4:
		return extToFormat[".mp4"], true
	}
	return Format{}, false
}

// isWebM reports whether data opens with an EBML header whose DocType element
// (ID 0x4282) names "webm". Supports both shortest-form and multi-byte EBML
// VINT element sizes (1–4 bytes).
func isWebM(data []byte) bool {
	if len(data) < 16 || !bytes.Equal(data[:4], []byte{0x1a, 0x45, 0xdf, 0xa3}) {
		return false
	}
	limit := min(len(data), 128)
	head := data[:limit]
	idx := bytes.Index(head, []byte{0x42, 0x82})
	if idx < 0 || idx+3 >= len(head) {
		return false
	}
	n, width, ok := decodeEBMLVint(head[idx+2:])
	if !ok || n != 4 || idx+2+width+n > len(head) {
		return false
	}
	return string(head[idx+2+width:idx+2+width+n]) == "webm"
}

// decodeEBMLVint decodes a 1-to-4-byte EBML variable-size integer.
func decodeEBMLVint(b []byte) (val, width int, ok bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false
	}
	mask := byte(0x80)
	for w := 1; w <= 4; w++ {
		if b[0]&mask != 0 {
			if len(b) < w {
				return 0, 0, false
			}
			v := int(b[0] &^ mask)
			for i := 1; i < w; i++ {
				v = (v << 8) | int(b[i])
			}
			return v, w, true
		}
		mask >>= 1
	}
	return 0, 0, false
}

// isOggVideo reports whether data opens with an OggS capture pattern and
// carries a positive Ogg video stream header (Theora, VP8, or Dirac).
func isOggVideo(data []byte) bool {
	if len(data) < 32 || string(data[:4]) != "OggS" {
		return false
	}
	head := data[:min(len(data), 512)]
	return bytes.Contains(head, []byte("\x80theora")) ||
		bytes.Contains(head, []byte("OVP80")) ||
		bytes.Contains(head, []byte("BBCD\x00"))
}

// isSVG reports whether data is XML whose root element is <svg>.
func isSVG(data []byte) bool {
	decoder := xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(data, []byte("\ufeff"))))
	decoder.Strict = false
	decoder.CharsetReader = func(label string, input io.Reader) (io.Reader, error) {
		if decoded, err := charset.NewReaderLabel(label, input); err == nil {
			return decoded, nil
		}
		return input, nil
	}
	for {
		token, err := decoder.RawToken()
		if err != nil {
			return false
		}
		switch token := token.(type) {
		case xml.StartElement:
			return token.Name.Space == "" && token.Name.Local == "svg"
		case xml.CharData:
			if len(bytes.TrimSpace(token)) > 0 {
				return false
			}
		}
	}
}
