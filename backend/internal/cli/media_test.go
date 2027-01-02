package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mcpserver"
)

func TestMediaCommandUploadsAndPostsPhoto(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)

	var uploaded []byte
	var posted mcpserver.MediaRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/attachment-uploads":
			uploaded, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"uploadId":"upload-0123456789abcdef0123456789abcdef","bytes":8}`)
		case "/api/v1/sessions/aa-47/media":
			_ = json.NewDecoder(r.Body).Decode(&posted)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"mediaId":"m1.png","activityId":"a1","kind":"image","mimeType":"image/png","bytes":8,"path":"/api/v1/sessions/aa-47/media/m1.png"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	shot := writeImage(t, t.TempDir(), "shot.png", pngSignature)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"media", shot, "--title", "UI Fix", "--caption", "Aligned sidebar")
	if err != nil {
		t.Fatalf("media: %v\nstderr=%s", err, errOut)
	}
	if !bytes.Equal(uploaded, []byte(pngSignature)) {
		t.Fatalf("uploaded = %q, want %q", uploaded, pngSignature)
	}
	if posted.UploadID != "upload-0123456789abcdef0123456789abcdef" || posted.Title != "UI Fix" || posted.Caption != "Aligned sidebar" || posted.Filename != "shot.png" {
		t.Fatalf("posted = %+v", posted)
	}
	if !strings.Contains(out, "(media m1.png)") {
		t.Fatalf("stdout = %q, want media confirmation", out)
	}
}

func TestMediaCommandRequiresSessionID(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	shot := writeImage(t, t.TempDir(), "shot.png", pngSignature)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "media", shot)
	if err == nil {
		t.Fatal("expected usage error when AO_SESSION_ID is unset")
	}
}
