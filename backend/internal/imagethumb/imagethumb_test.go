package imagethumb

import (
	"bytes"
	"context"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func encodePNG(t *testing.T, width, height int, alpha uint8) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			img.Set(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 90, A: alpha})
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// A PNG whose header claims width x height but holds no pixel data.
func pngHeaderOnly(width, height uint32) []byte {
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:], width)
	binary.BigEndian.PutUint32(ihdr[4:], height)
	ihdr[8], ihdr[9] = 8, 6
	chunk := append([]byte("IHDR"), ihdr...)
	out := []byte("\x89PNG\r\n\x1a\n")
	out = binary.BigEndian.AppendUint32(out, uint32(len(ihdr)))
	out = append(out, chunk...)
	return binary.BigEndian.AppendUint32(out, crc32.ChecksumIEEE(chunk))
}

func TestMake(t *testing.T) {
	maker := New(1)
	ctx := context.Background()

	thumb, ok, err := maker.Make(ctx, "opaque", 100, bytes.NewReader(encodePNG(t, 400, 200, 255)))
	if err != nil || !ok || thumb.ContentType != "image/jpeg" {
		t.Fatalf("opaque: ok=%v err=%v type=%q", ok, err, thumb.ContentType)
	}
	if config, _, err := image.DecodeConfig(bytes.NewReader(thumb.Data)); err != nil || config.Width != 100 || config.Height != 50 {
		t.Fatalf("opaque size = %+v, %v", config, err)
	}

	thumb, ok, _ = maker.Make(ctx, "alpha", 100, bytes.NewReader(encodePNG(t, 200, 400, 128)))
	if !ok || thumb.ContentType != "image/png" {
		t.Fatalf("transparent: ok=%v type=%q", ok, thumb.ContentType)
	}

	for name, src := range map[string][]byte{
		"already fits":    encodePNG(t, 80, 60, 255),
		"not an image":    []byte("plain text"),
		"too many pixels": pngHeaderOnly(20000, 20000),
	} {
		if _, ok, err := maker.Make(ctx, name, 100, bytes.NewReader(src)); ok || err != nil {
			t.Fatalf("%s: ok=%v err=%v, want the original served", name, ok, err)
		}
	}

	if _, ok, _ := maker.Make(ctx, "opaque", 100, bytes.NewReader(nil)); !ok {
		t.Fatal("a cached thumbnail must not read its source again")
	}
}
