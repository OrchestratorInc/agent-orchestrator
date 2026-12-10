package mcpserver

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type canvasHit struct{ method, path, body string }

// canvasDaemon answers the canvas routes with fixed replies and records each hit.
func canvasDaemon(t *testing.T, replies map[string]string) (*httptest.Server, func() []canvasHit) {
	t.Helper()
	var mu sync.Mutex
	var hits []canvasHit
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		// The tool server asks which connectors it offers as it starts; the
		// canvas calls are the ones these tests look at.
		if r.URL.Path != "/api/v1/connectors/availability" {
			mu.Lock()
			hits = append(hits, canvasHit{r.Method, r.URL.Path, string(body)})
			mu.Unlock()
		}
		reply, ok := replies[r.Method+" "+r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, reply)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []canvasHit {
		mu.Lock()
		defer mu.Unlock()
		return append([]canvasHit(nil), hits...)
	}
}

func TestCanvasPutFramesInlinesImagesAndPostsTheBatch(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, hits := canvasDaemon(t, map[string]string{
		"POST /api/v1/sessions/aa-47/canvas/frames": `{"canvas":{"revision":1,"frames":[{"id":"home","title":"Home","x":0,"y":0,"width":390,"height":844,"revision":1}]},"ids":["home"]}`,
		"POST /api/v1/sessions/aa-47/renders/check": `{"screenshot":{"data":"UE5H","width":390,"height":844},"contentHeight":844,"consoleMessages":[]}`,
	})
	writeRunFileFor(t, cfg, srv)
	logo := writeImage(t, t.TempDir(), "logo.png", pngSignature)

	reply := runMCP(t, mcpCall("canvas_put_frames", map[string]any{"frames": []map[string]any{
		{"title": "Home", "width": 390, "height": 844, "html": `<img src="` + logo + `">`},
	}}))[0]
	content := reply.Result.Content
	if reply.Result.IsError || len(content) != 4 || !strings.Contains(content[0].Text, "home") {
		t.Fatalf("result = %+v", reply.Result)
	}
	if content[2].Type != "image" || content[2].Data != "UE5H" {
		t.Fatalf("the written page did not come back as a screenshot: %+v", content)
	}
	got := hits()
	if len(got) != 2 || got[1].path != "/api/v1/sessions/aa-47/renders/check" {
		t.Fatalf("hits = %+v", got)
	}
	var req struct {
		Frames []CanvasFrameInput `json:"frames"`
	}
	if err := json.Unmarshal([]byte(got[0].body), &req); err != nil {
		t.Fatal(err)
	}
	if len(req.Frames) != 1 || req.Frames[0].HTML == nil || *req.Frames[0].HTML != `<img src="data:image/png;base64,iVBORw0KGgo=">` {
		t.Fatalf("posted frames = %s", got[0].body)
	}
	if req.Frames[0].X != nil || req.Frames[0].ID != "" {
		t.Fatalf("unset fields were sent: %s", got[0].body)
	}
}

func TestCanvasPutFramesPlacesNewFramesItself(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, hits := canvasDaemon(t, map[string]string{
		"GET /api/v1/sessions/aa-47/canvas":         `{"revision":1,"frames":[{"id":"home","title":"Home","x":0,"y":0,"width":390,"height":844,"revision":1}]}`,
		"POST /api/v1/sessions/aa-47/canvas/frames": `{"canvas":{"revision":2,"frames":[{"id":"home","title":"Home","x":40,"y":0,"width":390,"height":844,"revision":2}]},"ids":["home","settings"]}`,
	})
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("canvas_put_frames", map[string]any{"frames": []map[string]any{
		{"id": "home", "x": 40, "y": 0},
		{"id": "settings", "title": "Settings", "x": 9000, "y": 0, "width": 390, "height": 844, "html": "<p>s</p>"},
		{"title": "About", "width": 390, "height": 844, "html": "<p>a</p>"},
		{"id": "about", "x": 100},
	}}))[0]
	if reply.Result.IsError {
		t.Fatalf("result = %+v", reply.Result)
	}
	got := hits()
	if len(got) < 2 || got[0].method != "GET" || got[1].method != "POST" {
		t.Fatalf("hits = %+v", got)
	}
	var req struct {
		Frames []CanvasFrameInput `json:"frames"`
	}
	if err := json.Unmarshal([]byte(got[1].body), &req); err != nil {
		t.Fatal(err)
	}
	if len(req.Frames) != 4 || req.Frames[0].X == nil || *req.Frames[0].X != 40 {
		t.Fatalf("the move of an existing frame was dropped: %s", got[1].body)
	}
	if req.Frames[1].X != nil || req.Frames[1].Y != nil {
		t.Fatalf("a new frame kept the agent's place: %s", got[1].body)
	}
	// A move of a frame an earlier entry made, under the id the store gives it.
	if req.Frames[3].X == nil || *req.Frames[3].X != 100 {
		t.Fatalf("the move of a frame made in the same call was dropped: %s", got[1].body)
	}
}

func TestCanvasEditFramePatchesThePageAndScreenshotsIt(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, hits := canvasDaemon(t, map[string]string{
		"GET /api/v1/sessions/aa-47/canvas/frames/home/source": `{"html":"<h1>Hi</h1><p class=a>one</p><p class=a>two</p>","revision":5}`,
		"POST /api/v1/sessions/aa-47/canvas/frames":            `{"canvas":{"revision":2,"frames":[{"id":"home","title":"Home","x":0,"y":0,"width":390,"height":844,"revision":2}]},"ids":["home"]}`,
		"POST /api/v1/sessions/aa-47/renders/check":            `{"screenshot":{"data":"UE5H","width":390,"height":844},"contentHeight":844,"consoleMessages":[]}`,
	})
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("canvas_edit_frame", map[string]any{"id": "home", "edits": []map[string]any{
		{"find": "<h1>Hi</h1>", "replace": "<h1>Hello</h1>"},
		{"find": "class=a", "replace": "class=b", "all": true},
	}}))[0]
	content := reply.Result.Content
	if reply.Result.IsError || len(content) != 4 || content[2].Type != "image" {
		t.Fatalf("result = %+v", reply.Result)
	}
	var req struct {
		Frames []CanvasFrameInput `json:"frames"`
	}
	if err := json.Unmarshal([]byte(hits()[1].body), &req); err != nil {
		t.Fatal(err)
	}
	if len(req.Frames) != 1 || req.Frames[0].ID != "home" || *req.Frames[0].HTML != "<h1>Hello</h1><p class=b>one</p><p class=b>two</p>" ||
		req.Frames[0].BaseRevision == nil || *req.Frames[0].BaseRevision != 5 {
		t.Fatalf("posted frames = %s", hits()[1].body)
	}
}

func TestApplyCanvasEditsRefusesMissingAndAmbiguousMatches(t *testing.T) {
	page := "<p>a</p><p>a</p>"
	if _, err := applyCanvasEdits(page, []CanvasEdit{{Find: "<b>", Replace: "x"}}); err == nil || !strings.Contains(err.Error(), "not in the page") {
		t.Fatalf("missing find: err = %v", err)
	}
	if _, err := applyCanvasEdits(page, []CanvasEdit{{Find: "<p>a</p>", Replace: "x"}}); err == nil || !strings.Contains(err.Error(), "matches 2 places") {
		t.Fatalf("ambiguous find: err = %v", err)
	}
	if got, err := applyCanvasEdits(page, []CanvasEdit{{Find: "<p>a</p>", Replace: "x", All: true}}); err != nil || got != "xx" {
		t.Fatalf("all: got %q, %v", got, err)
	}
	// Doubling every byte of a large page is refused before the result is built.
	big := strings.Repeat("a", maxCanvasFrameBytes/2+1)
	edits := []CanvasEdit{{Find: "a", Replace: "aa", All: true}}
	if _, err := applyCanvasEdits(big, edits); err == nil || !strings.Contains(err.Error(), "a frame holds at most") {
		t.Fatalf("growth: err = %v", err)
	}
}

func TestCanvasPutFramesNeedsFrames(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	reply := runMCP(t, mcpCall("canvas_put_frames", map[string]any{"frames": []any{}}))[0]
	if !reply.Result.IsError || !strings.Contains(reply.Result.Content[0].Text, "frames must list") {
		t.Fatalf("result = %+v", reply.Result)
	}
}

func TestCanvasScreenshotChecksTheFrameAtItsWidth(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, hits := canvasDaemon(t, map[string]string{
		"GET /api/v1/sessions/aa-47/canvas":                    `{"revision":2,"frames":[{"id":"home","title":"Home","x":0,"y":0,"width":390,"height":600,"revision":1}]}`,
		"GET /api/v1/sessions/aa-47/canvas/frames/home/source": `{"html":"<p>home</p>"}`,
		"POST /api/v1/sessions/aa-47/renders/check":            `{"screenshot":{"data":"UE5H","width":390,"height":700},"contentHeight":700,"consoleMessages":[]}`,
	})
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("canvas_screenshot", map[string]any{"id": "home"}))[0]
	content := reply.Result.Content
	if reply.Result.IsError || len(content) != 2 || content[0].Type != "image" || content[0].Data != "UE5H" {
		t.Fatalf("result = %+v", reply.Result)
	}
	if !strings.Contains(content[1].Text, "frame shows only 600 px") {
		t.Fatalf("report does not flag the overflow: %s", content[1].Text)
	}
	check := hits()[2]
	var req RenderCheckRequest
	if err := json.Unmarshal([]byte(check.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.Width != 390 || req.HTML != "<p>home</p>" {
		t.Fatalf("check request = %+v", req)
	}
}

func TestCanvasScreenshotOfAMissingFrame(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, _ := canvasDaemon(t, map[string]string{"GET /api/v1/sessions/aa-47/canvas": `{"revision":0,"frames":[]}`})
	writeRunFileFor(t, cfg, srv)
	reply := runMCP(t, mcpCall("canvas_screenshot", map[string]any{"id": "nope"}))[0]
	if !reply.Result.IsError || !strings.Contains(reply.Result.Content[0].Text, `no frame "nope"`) {
		t.Fatalf("result = %+v", reply.Result)
	}
}

func TestCanvasExportListsTheKeptFiles(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, hits := canvasDaemon(t, map[string]string{
		"POST /api/v1/sessions/aa-47/canvas/export": `{"files":[{"frameId":"home","path":"Home.html","absPath":"/a/Home.html"}]}`,
	})
	writeRunFileFor(t, cfg, srv)
	reply := runMCP(t, mcpCall("canvas_export", map[string]any{"ids": []string{"home"}}))[0]
	if reply.Result.IsError || !strings.Contains(reply.Result.Content[0].Text, "home → /a/Home.html") {
		t.Fatalf("result = %+v", reply.Result)
	}
	if body := hits()[0].body; body != `{"ids":["home"]}` {
		t.Fatalf("export body = %s", body)
	}
}

func TestCanvasToolsNeedASession(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	reply := runMCP(t, mcpCall("canvas_read", map[string]any{}))[0]
	if !reply.Result.IsError || !strings.Contains(reply.Result.Content[0].Text, "AO_SESSION_ID") {
		t.Fatalf("result = %+v", reply.Result)
	}
}
