package acp

import (
	"encoding/base64"
	"net/http"
	"strings"
)

// imageSniffChars is how much of the base64 payload imageMIMEType decodes:
// 688 characters is 516 bytes, enough for http.DetectContentType's 512-byte
// window, and a multiple of four so the prefix decodes on its own.
const imageSniffChars = 688

// imageMIMEType returns the media type an image's bytes actually have.
// The desktop labels attachments with File.type, which the browser guesses
// from the file extension, so a JPEG saved as shot.png arrives declared as
// image/png. Agents forward the declared type to the model API, which rejects
// an image whose declared type does not match its data. When the bytes match a
// known image signature, that type wins; otherwise the declared type is kept.
func imageMIMEType(data, declared string) string {
	prefix := strings.TrimSpace(data)
	if len(prefix) > imageSniffChars {
		prefix = prefix[:imageSniffChars]
	}
	decoded, err := base64.StdEncoding.DecodeString(prefix)
	if err != nil || len(decoded) == 0 {
		return declared
	}
	switch sniffed := http.DetectContentType(decoded); sniffed {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return sniffed
	default:
		return declared
	}
}
