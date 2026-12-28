package mcpserver

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMCPMediaPostStreamsUploadAndPublishes(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)

	mp4 := make([]byte, 24)
	binary.BigEndian.PutUint32(mp4[:4], 24)
	copy(mp4[4:8], "ftyp")
	copy(mp4[8:12], "isom")
	copy(mp4[16:20], "avc1")
	videoPath := filepath.Join(t.TempDir(), "demo.mp4")
	if err := os.WriteFile(videoPath, mp4, 0o600); err != nil {
		t.Fatal(err)
	}

	var uploaded []byte
	var posted MediaRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/attachment-uploads":
			uploaded, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"uploadId":"upload-0123456789abcdef0123456789abcdef","bytes":24}`)
		case "/api/v1/sessions/aa-47/media":
			_ = json.NewDecoder(r.Body).Decode(&posted)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"mediaId":"m1.mp4","activityId":"a1","kind":"video","mimeType":"video/mp4","bytes":24,"path":"/api/v1/sessions/aa-47/media/m1.mp4"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("media_post", map[string]any{
		"path":    videoPath,
		"title":   "Demo",
		"caption": "After fix",
	}))[0]
	if reply.Result.IsError {
		t.Fatalf("unexpected error: %+v", reply.Result.Content)
	}
	if !bytes.Equal(uploaded, mp4) {
		t.Fatalf("uploaded bytes = %x, want %x", uploaded, mp4)
	}
	if posted.UploadID != "upload-0123456789abcdef0123456789abcdef" || posted.Title != "Demo" || posted.Caption != "After fix" || posted.Filename != "demo.mp4" {
		t.Fatalf("posted = %+v", posted)
	}
	if got := reply.Result.Content[0].Text; !strings.Contains(got, "(media m1.mp4)") {
		t.Fatalf("reply = %q, want media confirmation", got)
	}
}

func TestMCPMediaPostRejectsUnsupportedFileBeforeUploading(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	badPath := filepath.Join(t.TempDir(), "notes.mp4")
	if err := os.WriteFile(badPath, []byte("plain text"), 0o600); err != nil {
		t.Fatal(err)
	}
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		http.Error(w, "should not upload", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("media_post", map[string]any{"path": badPath}))[0]
	if !reply.Result.IsError {
		t.Fatalf("expected error result, got %+v", reply.Result)
	}
	if called {
		t.Fatal("uploaded an unsupported file to the daemon")
	}
}
