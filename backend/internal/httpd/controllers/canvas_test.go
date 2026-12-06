package controllers_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
)

// canvasServer serves session ao-1, whose artifacts go to the returned dir.
func canvasServer(t *testing.T) (*httptest.Server, *fakeSessionService, string) {
	t.Helper()
	svc := newFakeSessionService()
	artifacts := t.TempDir()
	s := svc.sessions["ao-1"]
	s.Metadata.ArtifactDir = artifacts
	svc.sessions["ao-1"] = s
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := config.Config{DataDir: t.TempDir(), AllowedOrigins: []string{"app://renderer"}}
	srv := httptest.NewServer(httpd.NewRouterWithControl(cfg, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv, svc, artifacts
}

func canvasCall(t *testing.T, srv *httptest.Server, method, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(data)
}

func TestCanvasRoutesDrawServeExportAndDelete(t *testing.T) {
	srv, svc, artifacts := canvasServer(t)

	status, body := canvasCall(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/canvas", "")
	if status != http.StatusOK || !strings.Contains(body, `"frames":[]`) {
		t.Fatalf("empty canvas = %d %s", status, body)
	}

	status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames",
		`{"frames":[{"title":"Home screen","width":390,"height":844,"html":"<main>home</main>"}]}`)
	if status != http.StatusOK {
		t.Fatalf("put = %d %s", status, body)
	}
	var put struct {
		IDs    []string `json:"ids"`
		Canvas struct {
			Revision int `json:"revision"`
		} `json:"canvas"`
	}
	if err := json.Unmarshal([]byte(body), &put); err != nil || len(put.IDs) != 1 || put.IDs[0] != "home-screen" || put.Canvas.Revision != 1 {
		t.Fatalf("put = %s (%v)", body, err)
	}

	status, body = canvasCall(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/canvas/frames/home-screen", "")
	if status != http.StatusOK || !strings.Contains(body, "<main>home</main>") {
		t.Fatalf("frame page = %d %s", status, body)
	}
	status, body = canvasCall(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/canvas/frames/home-screen/source", "")
	var source struct {
		HTML string `json:"html"`
	}
	if err := json.Unmarshal([]byte(body), &source); status != http.StatusOK || err != nil || source.HTML != "<main>home</main>" || !strings.Contains(body, `"revision":1`) {
		t.Fatalf("frame source = %d %s", status, body)
	}
	// A change made from an older revision is refused, not written over the newer page.
	if status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames", `{"frames":[{"id":"home-screen","html":"<main>x</main>","baseRevision":0}]}`); status != http.StatusConflict || !strings.Contains(body, "CANVAS_FRAME_CHANGED") {
		t.Fatalf("stale write = %d %s", status, body)
	}

	// A selection naming a missing frame writes nothing, not even the frames before it.
	if status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/export", `{"ids":["home-screen","gone"]}`); status != http.StatusNotFound {
		t.Fatalf("export with a missing frame = %d %s", status, body)
	}
	if _, err := os.Stat(filepath.Join(artifacts, "Home screen.html")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("failed export left a file: %v", err)
	}

	status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/export", `{"ids":["home-screen"]}`)
	if status != http.StatusOK || !strings.Contains(body, `"path":"Home screen.html"`) {
		t.Fatalf("export = %d %s", status, body)
	}
	if data, err := os.ReadFile(filepath.Join(artifacts, "Home screen.html")); err != nil || string(data) != "<main>home</main>" {
		t.Fatalf("exported file = %q, %v", data, err)
	}
	if len(svc.artifactsRegistered) != 1 || svc.artifactsRegistered[0] != filepath.Join(artifacts, "Home screen.html") {
		t.Fatalf("registered = %v", svc.artifactsRegistered)
	}
	// An unchanged frame exports to the same file.
	if _, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/export", `{"ids":["home-screen"]}`); !strings.Contains(body, `"path":"Home screen.html"`) {
		t.Fatalf("second export = %s", body)
	}

	status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames/delete", `{"ids":["home-screen"]}`)
	if status != http.StatusOK || !strings.Contains(body, `"frames":[]`) {
		t.Fatalf("delete = %d %s", status, body)
	}
	if status, _ = canvasCall(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/canvas/frames/home-screen", ""); status != http.StatusNotFound {
		t.Fatalf("deleted frame page = %d", status)
	}
}

func TestCanvasRoutesRejectBadInputAndUnknownSessions(t *testing.T) {
	srv, _, _ := canvasServer(t)
	cases := []struct {
		name, method, path, body string
		want                     int
	}{
		{"unknown session", http.MethodGet, "/api/v1/sessions/nope/canvas", "", http.StatusNotFound},
		{"frame without html", http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames", `{"frames":[{"title":"A","width":100,"height":100}]}`, http.StatusBadRequest},
		{"bad json", http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames", `{`, http.StatusBadRequest},
		{"delete a missing frame", http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames/delete", `{"ids":["x"]}`, http.StatusNotFound},
		{"export a missing frame", http.MethodPost, "/api/v1/sessions/ao-1/canvas/export", `{"ids":["x"]}`, http.StatusNotFound},
		{"export nothing", http.MethodPost, "/api/v1/sessions/ao-1/canvas/export", `{"ids":[]}`, http.StatusBadRequest},
		{"bad frame id", http.MethodGet, "/api/v1/sessions/ao-1/canvas/frames/..%2Fx", "", http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if status, body := canvasCall(t, srv, tc.method, tc.path, tc.body); status != tc.want {
				t.Fatalf("%s %s = %d %s, want %d", tc.method, tc.path, status, body, tc.want)
			}
		})
	}
}

func TestCanvasEventsReportAChange(t *testing.T) {
	srv, _, _ := canvasServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/canvas/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("events = %d", resp.StatusCode)
	}
	events := make(chan string, 8)
	go func() {
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			if name, ok := strings.CutPrefix(scanner.Text(), "event: "); ok {
				events <- name
			}
		}
	}()
	await := func(want string) {
		t.Helper()
		timeout := time.After(3 * time.Second)
		for {
			select {
			case got := <-events:
				if got == want {
					return
				}
			case <-timeout:
				t.Fatalf("timed out waiting for %s", want)
			}
		}
	}
	await("ready")
	if status, body := canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames",
		`{"frames":[{"title":"A","width":100,"height":100,"html":"<p>a</p>"}]}`); status != http.StatusOK {
		t.Fatalf("put = %d %s", status, body)
	}
	await("canvas_changed")
}

func TestCanvasCommentRoutesPinAndResolve(t *testing.T) {
	srv, _, _ := canvasServer(t)
	if status, body := canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/frames",
		`{"frames":[{"title":"Home","width":390,"height":844,"html":"<main>home</main>"}]}`); status != http.StatusOK {
		t.Fatalf("put = %d %s", status, body)
	}
	status, body := canvasCall(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/canvas/frames/home", "")
	if status != http.StatusOK || !strings.Contains(body, "<main>home</main>") || !strings.Contains(body, `id="ao-theme"`) {
		t.Fatalf("frame page lacks the render bootstrap = %d %s", status, body)
	}
	status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/comments",
		`{"frameId":"home","x":10,"y":20,"element":{"selector":"main","tag":"main","text":"home"},"text":"Tighter"}`)
	var added struct {
		Comment struct {
			ID string `json:"id"`
		} `json:"comment"`
		Canvas struct {
			Comments []struct {
				Text    string `json:"text"`
				Element struct {
					Selector string `json:"selector"`
				} `json:"element"`
			} `json:"comments"`
		} `json:"canvas"`
	}
	if err := json.Unmarshal([]byte(body), &added); status != http.StatusOK || err != nil || added.Comment.ID == "" ||
		len(added.Canvas.Comments) != 1 || added.Canvas.Comments[0].Element.Selector != "main" {
		t.Fatalf("add comment = %d %s", status, body)
	}
	if status, body := canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/comments", `{"frameId":"nope","text":"x"}`); status != http.StatusNotFound {
		t.Fatalf("comment on a missing frame = %d %s", status, body)
	}
	status, body = canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/comments/resolve", `{"ids":["`+added.Comment.ID+`"]}`)
	if status != http.StatusOK || !strings.Contains(body, `"comments":[]`) {
		t.Fatalf("resolve = %d %s", status, body)
	}
	if status, body := canvasCall(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/canvas/comments/resolve", `{"ids":["`+added.Comment.ID+`"]}`); status != http.StatusNotFound {
		t.Fatalf("resolve again = %d %s", status, body)
	}
}
