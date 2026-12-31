package workspacereader

import (
	"path"
	"strings"
)

var imageMediaTypes = map[string]string{
	".apng": "image/apng",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".gif":  "image/gif",
	".ico":  "image/x-icon",
	".jfif": "image/jpeg",
	".jpeg": "image/jpeg",
	".jpg":  "image/jpeg",
	".png":  "image/png",
	".webp": "image/webp",
}

// ImageMediaType reports the image media type for a path, or "" when
// the extension is not a previewable image.
func ImageMediaType(rel string) string {
	// The name keeps its spaces; only the extension lookup ignores them.
	return imageMediaTypes[strings.ToLower(strings.TrimSpace(path.Ext(rel)))]
}
