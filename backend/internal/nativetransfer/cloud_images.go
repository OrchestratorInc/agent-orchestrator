package nativetransfer

import (
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	"io"
	"os"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type embeddedImage struct {
	start, end int64
	marker     string
}

var (
	claudeContent = regexp.MustCompile(`^/message/content/\d+(/content/\d+)?$`)
	codexContent  = regexp.MustCompile(`^/payload/(content|output)/\d+$`)
)

func imageMarker(f *os.File, start, end int64, path string) string {
	claude := claudeContent.MatchString(path)
	if !claude && !codexContent.MatchString(path) {
		return ""
	}
	r := io.NewSectionReader(f, start, end-start)
	var block struct {
		Type     string
		Source   struct{ Type, Data string }
		ImageURL string `json:"image_url"`
	}
	if json.NewDecoder(r).Decode(&block) != nil {
		return ""
	}
	switch {
	case claude && block.Type == "image" && block.Source.Type == "base64" && block.Source.Data != "":
		return `{"type":"text","text":"[Image omitted during move]"}`
	case !claude && block.Type == "input_image" && inlineImage(block.ImageURL):
		return `{"type":"input_text","text":"[Image omitted during move]"}`
	}
	return ""
}

func inlineImage(url string) bool {
	return strings.HasPrefix(url, "data:image/") && strings.Contains(url, ";base64,")
}

// FitCloudImages finds the shortest prefix of embedded images to replace for the compressed copy to fit.
func FitCloudImages(ctx context.Context, f *os.File, maxRaw int64, compress func(func(io.Writer) error) error) (int, error) {
	total, err := f.Seek(0, io.SeekEnd)
	if err != nil {
		return 0, err
	}
	dec := jsontext.NewDecoder(io.NewSectionReader(f, 0, total))
	var images []embeddedImage
	var starts []int64
	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		tok, err := dec.ReadToken()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, ErrTooLarge
		}
		end := dec.InputOffset()
		switch tok.Kind() {
		case '{', '[':
			starts = append(starts, end-1)
			if tok.Kind() == '[' && dec.StackPointer() == "/payload/images" {
				kept, pending := false, false
				for dec.PeekKind() != ']' {
					before := dec.InputOffset()
					value, err := dec.ReadValue()
					if err != nil {
						return 0, ErrTooLarge
					}
					start := dec.InputOffset() - int64(len(value))
					if pending {
						images[len(images)-1].end = start
					}
					var url string
					if json.Unmarshal(value, &url) != nil || !inlineImage(url) {
						kept, pending = true, false
						continue
					}
					if kept {
						start = before
					}
					images = append(images, embeddedImage{start: start, end: dec.InputOffset()})
					pending = !kept
				}
			}
		case '}', ']':
			start := starts[len(starts)-1]
			starts = starts[:len(starts)-1]
			if len(images) > 0 && start < images[len(images)-1].end {
				continue
			}
			marker := imageMarker(f, start, end, string(dec.StackPointer()))
			if marker != "" && int64(len(marker)) < end-start {
				images = append(images, embeddedImage{start, end, marker})
			}
		}
	}
	size := total
	low := 0
	for size > maxRaw && low < len(images) {
		img := images[low]
		size -= img.end - img.start - int64(len(img.marker))
		low++
	}
	if size > maxRaw || len(images) == 0 {
		return 0, ErrTooLarge
	}
	high := len(images)
	for low <= high {
		mid := low + (high-low)/2
		err := compress(func(w io.Writer) error {
			var offset int64
			for _, img := range images[:mid] {
				if _, err := io.Copy(w, io.NewSectionReader(f, offset, img.start-offset)); err != nil {
					return err
				}
				if _, err := io.WriteString(w, img.marker); err != nil {
					return err
				}
				offset = img.end
			}
			_, err := io.Copy(w, io.NewSectionReader(f, offset, total-offset))
			return err
		})
		if errors.Is(err, ErrTooLarge) {
			low = mid + 1
			continue
		}
		if err != nil || low == mid {
			return mid, err
		}
		high = mid
	}
	return 0, ErrTooLarge
}
