package messagefiles

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestForwardStopsOnCanceledCommand(t *testing.T) {
	const text = "sample"
	body, typ, _, err := Encode([]byte(`{}`), []File{{Name: "note.txt", Size: int64(len(text)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(text)))}}, []io.Reader{strings.NewReader(text)})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/", body)
	req.Header.Set("Content-Type", typ)
	files, err := Open(req)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	out, _, err := files.Forward(ctx, files.Request)
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = out.Close() }()
	if _, err := io.ReadAll(out); !errors.Is(err, context.Canceled) {
		t.Fatalf("read after cancellation = %v", err)
	}
}
