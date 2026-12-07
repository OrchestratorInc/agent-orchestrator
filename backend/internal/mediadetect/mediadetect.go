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
	"path/filepath"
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
// filenameHint is consulted only to disambiguate Ogg containers (.ogv vs audio
// .ogg) after verifying the OggS capture pattern, and never overrides magic
// bytes.
func Detect(prefix []byte, filenameHint string) (Format, bool) {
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
	if isOggVideo(prefix, filenameHint) {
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
// (ID 0x4282) names "webm".
func isWebM(data []byte) bool {
	if len(data) < 16 || !bytes.Equal(data[:4], []byte{0x1a, 0x45, 0xdf, 0xa3}) {
		return false
	}
	// Limit the search to the EBML header prefix.
	limit := min(len(data), 128)
	head := data[:limit]
	idx := bytes.Index(head, []byte{0x42, 0x82})
	if idx < 0 || idx+3 >= len(head) {
		return false
	}
	// VINT length for 4-byte "webm" is 0x84.
	sizeByte := head[idx+2]
	if sizeByte&0x80 == 0 {
		return false
	}
	n := int(sizeByte & 0x7f)
	if n != 4 || idx+3+n > len(head) {
		return false
	}
	return string(head[idx+3:idx+3+n]) == "webm"
}

// isOggVideo reports whether data opens with an OggS capture pattern and either
// contains a known Ogg video stream header (Theora, VP8, Dirac, Skeleton) or
// carries a .ogv filename hint without an audio-only Vorbis/Opus/FLAC header.
func isOggVideo(data []byte, filenameHint string) bool {
	if len(data) < 32 || string(data[:4]) != "OggS" {
		return false
	}
	head := data[:min(len(data), 512)]
	if bytes.Contains(head, []byte("\x80theora")) ||
		bytes.Contains(head, []byte("OVP80")) ||
		bytes.Contains(head, []byte("BBCD\x00")) {
		return true
	}
	if strings.EqualFold(filepath.Ext(filenameHint), ".ogv") {
		if bytes.Contains(head, []byte("\x01vorbis")) ||
			bytes.Contains(head, []byte("OpusHead")) ||
			bytes.Contains(head, []byte("\x7fFLAC")) {
			return false
		}
		return true
	}
	return false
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
