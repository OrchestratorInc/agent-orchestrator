package imagethumb

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func jpegWithOrientation(t *testing.T, width, height, orientation int) []byte {
	t.Helper()
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, image.NewGray(image.Rect(0, 0, width, height)), nil); err != nil {
		t.Fatal(err)
	}
	tiff := []byte{'M', 'M', 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, byte(orientation), 0, 0, 0, 0, 0, 0}
	app1 := append([]byte("Exif\x00\x00"), tiff...)
	segment := append([]byte{0xFF, 0xE1, 0, 0}, app1...)
	binary.BigEndian.PutUint16(segment[2:], uint16(len(app1)+2))
	data := encoded.Bytes()
	return append(append(append([]byte{}, data[:2]...), segment...), data[2:]...)
}

func cornerMarked() *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	return img
}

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
		"already fits": encodePNG(t, 80, 60, 255),
		"not an image": []byte("plain text"),
	} {
		if _, ok, err := maker.Make(ctx, name, 100, bytes.NewReader(src)); ok || err != nil {
			t.Fatalf("%s: ok=%v err=%v, want the original served", name, ok, err)
		}
	}

	if scalable(bytes.NewReader(pngHeaderOnly(20000, 20000)), 100) || !scalable(bytes.NewReader(pngHeaderOnly(2000, 1000)), 100) {
		t.Fatal("images over the pixel limit must be served whole, and ones under it scaled")
	}

	for orientation, want := range map[int]image.Point{1: {100, 50}, 3: {100, 50}, 6: {50, 100}, 8: {50, 100}} {
		thumb, ok, err := maker.Make(ctx, fmt.Sprint("exif", orientation), 100, bytes.NewReader(jpegWithOrientation(t, 400, 200, orientation)))
		if err != nil || !ok {
			t.Fatalf("orientation %d: ok=%v err=%v", orientation, ok, err)
		}
		if config, _, err := image.DecodeConfig(bytes.NewReader(thumb.Data)); err != nil || config.Width != want.X || config.Height != want.Y {
			t.Fatalf("orientation %d size = %dx%d, %v; want %dx%d", orientation, config.Width, config.Height, err, want.X, want.Y)
		}
	}
	upright := orient(cornerMarked(), 6)
	if upright.RGBAAt(1, 0) != (color.RGBA{R: 255, A: 255}) {
		t.Fatal("orientation 6 must turn the top-left pixel to the top-right")
	}

	if _, ok, _ := maker.Make(ctx, "opaque", 100, bytes.NewReader(nil)); !ok {
		t.Fatal("a cached thumbnail must not read its source again")
	}
}
