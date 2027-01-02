// Package imagethumb scales a raster image down to a small preview.
package imagethumb

import (
	"bytes"
	"container/list"
	"context"
	"image"
	_ "image/gif" // registers the GIF decoder
	"image/jpeg"
	"image/png"
	"io"
	"sync"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // registers the WebP decoder
)

// MinEdge and MaxEdge bound the longer side of a thumbnail, in pixels.
const (
	MinEdge = 64
	MaxEdge = 1024
	// Larger images are served whole rather than decoded: a decode holds every pixel.
	maxPixels      = 50_000_000
	maxCachedBytes = 16 << 20
	jpegQuality    = 80
)

// Thumbnail is an encoded scaled-down image.
type Thumbnail struct {
	Data        []byte
	ContentType string
}

// Maker makes thumbnails, a few at a time, and keeps recent ones in memory.
type Maker struct {
	slots chan struct{}
	mu    sync.Mutex
	order *list.List
	byKey map[string]*list.Element
	bytes int
}

type cached struct {
	key   string
	thumb Thumbnail
}

// New returns a Maker that decodes at most concurrency images at once.
func New(concurrency int) *Maker {
	return &Maker{slots: make(chan struct{}, max(1, concurrency)), order: list.New(), byKey: map[string]*list.Element{}}
}

// ClampEdge returns edge within [MinEdge, MaxEdge], and false for a value that is not positive.
func ClampEdge(edge int) (int, bool) {
	if edge <= 0 {
		return 0, false
	}
	return min(max(edge, MinEdge), MaxEdge), true
}

// Make returns src scaled to fit edge on its longer side, under key. It returns
// false when the original should be served instead: it already fits, it is not a
// raster image this package reads, or it is too large to decode.
func (m *Maker) Make(ctx context.Context, key string, edge int, src io.ReadSeeker) (Thumbnail, bool, error) {
	if thumb, ok := m.lookup(key); ok {
		return thumb, true, nil
	}
	if !scalable(src, edge) {
		return Thumbnail{}, false, nil
	}
	select {
	case m.slots <- struct{}{}:
	case <-ctx.Done():
		return Thumbnail{}, false, ctx.Err()
	}
	thumb, ok, err := scaleFrom(src, edge)
	<-m.slots
	if err != nil || !ok {
		return Thumbnail{}, false, err
	}
	m.store(key, thumb)
	return thumb, true, nil
}

// scaleFrom checks src again after the wait for a slot and decodes it, sizing
// the result from the decoded pixels, so a file rewritten meanwhile is never distorted.
func scaleFrom(src io.ReadSeeker, edge int) (Thumbnail, bool, error) {
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return Thumbnail{}, false, err
	}
	if !scalable(src, edge) {
		return Thumbnail{}, false, nil
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return Thumbnail{}, false, err
	}
	head := &prefix{limit: exifSearchBytes}
	decoded, format, ok := decode(io.TeeReader(src, head))
	if !ok {
		return Thumbnail{}, false, nil
	}
	orientation := 1
	if format == "jpeg" {
		orientation = jpegOrientation(head.data)
	}
	thumb, ok := scale(decoded, edge, orientation)
	return thumb, ok, nil
}

func decode(src io.Reader) (image.Image, string, bool) {
	decoded, format, err := image.Decode(src)
	return decoded, format, err == nil
}

func scalable(src io.Reader, edge int) bool {
	config, _, err := image.DecodeConfig(src)
	return err == nil && fitsLimits(config.Width, config.Height, edge)
}

func fitsLimits(width, height, edge int) bool {
	return max(width, height) > edge && width*height <= maxPixels
}

func scale(decoded image.Image, edge, orientation int) (Thumbnail, bool) {
	width, height := decoded.Bounds().Dx(), decoded.Bounds().Dy()
	if !fitsLimits(width, height, edge) {
		return Thumbnail{}, false
	}
	w, h := edge, max(1, height*edge/width)
	if height > width {
		w, h = max(1, width*edge/height), edge
	}
	scaled := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.BiLinear.Scale(scaled, scaled.Bounds(), decoded, decoded.Bounds(), draw.Src, nil)
	dst := orient(scaled, orientation)
	var out bytes.Buffer
	if dst.Opaque() {
		if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: jpegQuality}); err != nil {
			return Thumbnail{}, false
		}
		return Thumbnail{Data: out.Bytes(), ContentType: "image/jpeg"}, true
	}
	if err := png.Encode(&out, dst); err != nil {
		return Thumbnail{}, false
	}
	return Thumbnail{Data: out.Bytes(), ContentType: "image/png"}, true
}

func (m *Maker) lookup(key string) (Thumbnail, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	element, ok := m.byKey[key]
	if !ok {
		return Thumbnail{}, false
	}
	m.order.MoveToFront(element)
	entry, _ := element.Value.(*cached)
	return entry.thumb, true
}

func (m *Maker) store(key string, thumb Thumbnail) {
	if len(thumb.Data) > maxCachedBytes {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.byKey[key]; ok {
		return
	}
	m.byKey[key] = m.order.PushFront(&cached{key: key, thumb: thumb})
	m.bytes += len(thumb.Data)
	for m.bytes > maxCachedBytes {
		oldest := m.order.Back()
		entry, _ := oldest.Value.(*cached)
		m.order.Remove(oldest)
		delete(m.byKey, entry.key)
		m.bytes -= len(entry.thumb.Data)
	}
}
