package mcpserver

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type canvasHit struct{ method, path, body string }

// canvasDaemon answers the canvas routes with fixed replies and records each hit.
func canvasDaemon(t *testing.T, replies map[string]string) (*httptest.Server, func() []canvasHit) {
	t.Helper()
	var mu sync.Mutex
	var hits []canvasHit
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		hits = append(hits, canvasHit{r.Method, r.URL.Path, string(body)})
		mu.Unlock()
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
	})
	writeRunFileFor(t, cfg, srv)
	logo := writeImage(t, t.TempDir(), "logo.png", pngSignature)

	reply := runMCP(t, mcpCall("canvas_put_frames", map[string]any{"frames": []map[string]any{
		{"title": "Home", "width": 390, "height": 844, "html": `<img src="` + logo + `">`},
	}}))[0]
	if reply.Result.IsError || len(reply.Result.Content) != 2 || !strings.Contains(reply.Result.Content[0].Text, "home") {
		t.Fatalf("result = %+v", reply.Result)
	}
	got := hits()
	if len(got) != 1 {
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

// A full batch of large frames is bigger than the SDK's default message
// limit; it must still reach the handler.
func TestCanvasPutFramesAcceptsAFullBatchOfLargeFrames(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	frames := make([]map[string]any, maxCanvasFramesPerCall)
	page := strings.Repeat("é", MaxRenderFileBytes/2)
	for i := range frames {
		frames[i] = map[string]any{"title": "Big", "width": 390, "height": 844, "html": page}
	}
	call := mcpCall("canvas_put_frames", map[string]any{"frames": frames})
	if len(call) <= mcp.DefaultMaxLineLength {
		t.Fatalf("call is only %d bytes", len(call))
	}
	reply := runMCP(t, call)[0]
	if !reply.Result.IsError || !strings.Contains(reply.Result.Content[0].Text, "AO_SESSION_ID") {
		t.Fatalf("result = %+v", reply.Result)
	}
}
