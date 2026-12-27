package messagefiles

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
	"unicode/utf8"
)

const MaxFiles = 8

type File struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

func (f File) MIME() string {
	var ext string
	if i := strings.LastIndexByte(f.Name, '.'); i >= 0 {
		ext = strings.ToLower(f.Name[i+1:])
	}
	switch ext {
	case "svg", "svgz":
		return "image/svg+xml"
	case "jpg", "jpeg":
		return "image/jpeg"
	case "png", "gif", "webp", "bmp":
		return "image/" + ext
	}
	typ, _, _ := mime.ParseMediaType(mime.TypeByExtension("." + ext))
	if typ == "" {
		return "application/octet-stream"
	}
	return typ
}

type Bundle struct {
	Request json.RawMessage `json:"request"`
	Files   []File          `json:"files"`
	parts   *multipart.Reader
}

func (b *Bundle) validate() error {
	if len(b.Files) == 0 || len(b.Files) > MaxFiles {
		return fmt.Errorf("attach between 1 and %d files", MaxFiles)
	}
	for _, f := range b.Files {
		if f.Name == "" || f.Name == "." || f.Name == ".." || strings.ContainsAny(f.Name, "/\\\x00\r\n") || !utf8.ValidString(f.Name) || f.Size <= 0 {
			return fmt.Errorf("%q: expected a non-empty file with a plain file name", f.Name)
		}
		if f.MIME() == "image/svg+xml" {
			return fmt.Errorf("%q: SVG attachments are unsupported", f.Name)
		}
		if sum, err := hex.DecodeString(f.SHA256); err != nil || len(sum) != sha256.Size {
			return fmt.Errorf("%q: invalid SHA-256", f.Name)
		}
	}
	return nil
}

func IsUpload(r *http.Request) bool {
	typ, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return typ == "multipart/form-data"
}

func Open(r *http.Request) (*Bundle, error) {
	parts, err := r.MultipartReader()
	if err != nil {
		return nil, err
	}
	p, err := parts.NextRawPart()
	if err != nil || p.FormName() != "request" {
		return nil, fmt.Errorf("missing attachment request")
	}
	const maxHeader = 1 << 20
	raw, err := io.ReadAll(io.LimitReader(p, maxHeader+1))
	var b Bundle
	if err != nil || len(raw) > maxHeader || json.Unmarshal(raw, &b) != nil || len(b.Request) == 0 || b.Request[0] != '{' {
		return nil, fmt.Errorf("invalid attachment request")
	}
	if err := b.validate(); err != nil {
		return nil, err
	}
	b.parts = parts
	return &b, nil
}

func (b *Bundle) Receive(save func(File, io.Reader) error) error {
	for _, f := range b.Files {
		part, err := b.parts.NextRawPart()
		if err != nil || part.FormName() != "file" {
			return fmt.Errorf("%q: missing file", f.Name)
		}
		hash := sha256.New()
		data := &io.LimitedReader{R: io.TeeReader(part, hash), N: f.Size}
		if err := save(f, data); err != nil {
			return fmt.Errorf("%q: %w", f.Name, err)
		}
		if _, err := io.ReadFull(part, make([]byte, 1)); err != io.EOF || data.N != 0 || hex.EncodeToString(hash.Sum(nil)) != f.SHA256 {
			return fmt.Errorf("%q: file size or SHA-256 changed during upload", f.Name)
		}
	}
	if _, err := b.parts.NextRawPart(); err != io.EOF {
		return fmt.Errorf("invalid end of file upload")
	}
	return nil
}

func Encode(request json.RawMessage, files []File, readers []io.Reader) (io.Reader, string, int64, error) {
	if len(files) != len(readers) {
		return nil, "", 0, fmt.Errorf("missing attachment data")
	}
	b := Bundle{Request: request, Files: files}
	if err := b.validate(); err != nil {
		return nil, "", 0, err
	}
	header, err := json.Marshal(b)
	if err != nil {
		return nil, "", 0, err
	}
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	_ = writer.WriteField("request", string(header))
	var body []io.Reader
	var length int64
	flush := func() {
		length += int64(buf.Len())
		body = append(body, bytes.NewReader(bytes.Clone(buf.Bytes())))
		buf.Reset()
	}
	for i, f := range files {
		_, _ = writer.CreateFormFile("file", "attachment")
		flush()
		body = append(body, readers[i])
		length += f.Size
	}
	_ = writer.Close()
	flush()
	return io.MultiReader(body...), writer.FormDataContentType(), length, nil
}

func (b *Bundle) Forward(request json.RawMessage) (io.ReadCloser, string, error) {
	header, err := json.Marshal(Bundle{Request: request, Files: b.Files})
	if err != nil {
		return nil, "", err
	}
	reader, out := io.Pipe()
	writer := multipart.NewWriter(out)
	typ := writer.FormDataContentType()
	go func() {
		err := writer.WriteField("request", string(header))
		if err == nil {
			err = b.Receive(func(_ File, r io.Reader) error {
				dst, err := writer.CreateFormFile("file", "attachment")
				if err != nil {
					return err
				}
				_, err = io.Copy(dst, r)
				return err
			})
		}
		if err == nil {
			err = writer.Close()
		}
		_ = out.CloseWithError(err)
	}()
	return reader, typ, nil
}
