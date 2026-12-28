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
	config, ok := scalableConfig(src, edge)
	if !ok {
		return Thumbnail{}, false, nil
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return Thumbnail{}, false, err
	}
	select {
	case m.slots <- struct{}{}:
	case <-ctx.Done():
		return Thumbnail{}, false, ctx.Err()
	}
	thumb, ok := scale(src, config.Width, config.Height, edge)
	<-m.slots
	if !ok {
		return Thumbnail{}, false, nil
	}
	m.store(key, thumb)
	return thumb, true, nil
}

func scalableConfig(src io.Reader, edge int) (image.Config, bool) {
	config, _, err := image.DecodeConfig(src)
	if err != nil {
		return image.Config{}, false
	}
	return config, max(config.Width, config.Height) > edge && config.Width*config.Height <= maxPixels
}

func scale(src io.Reader, width, height, edge int) (Thumbnail, bool) {
	decoded, _, err := image.Decode(src)
	if err != nil {
		return Thumbnail{}, false
	}
	w, h := edge, max(1, height*edge/width)
	if height > width {
		w, h = max(1, width*edge/height), edge
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.BiLinear.Scale(dst, dst.Bounds(), decoded, decoded.Bounds(), draw.Src, nil)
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
