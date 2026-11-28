package controllers

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/canvas"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/renderpage"
)

// The design canvas: frames an agent draws as HTML pages on an infinite board
// the user watches in the inspector's Canvas tab.
const (
	canvasPath            = "/api/v1/sessions/{sessionId}/canvas"
	canvasFramesPath      = "/api/v1/sessions/{sessionId}/canvas/frames"
	canvasDeletePath      = "/api/v1/sessions/{sessionId}/canvas/frames/delete"
	canvasFramePath       = "/api/v1/sessions/{sessionId}/canvas/frames/{frameId}"
	canvasFrameSourcePath = "/api/v1/sessions/{sessionId}/canvas/frames/{frameId}/source"
	canvasExportPath      = "/api/v1/sessions/{sessionId}/canvas/export"
	canvasEventsPath      = "/api/v1/sessions/{sessionId}/canvas/events"

	// maxCanvasExportNames bounds the "Name (n).html" names an export tries.
	maxCanvasExportNames = 100
)

func (c *SessionsController) registerCanvasRoutes(r chi.Router) {
	r.Get("/sessions/{sessionId}/canvas", c.getCanvas)
	r.Post("/sessions/{sessionId}/canvas/frames", c.putCanvasFrames)
	r.Post("/sessions/{sessionId}/canvas/frames/delete", c.deleteCanvasFrames)
	r.Get("/sessions/{sessionId}/canvas/frames/{frameId}", c.canvasFrame)
	r.Get("/sessions/{sessionId}/canvas/frames/{frameId}/source", c.canvasFrameSource)
	r.Post("/sessions/{sessionId}/canvas/export", c.exportCanvasFrames)
}

// canvasSession checks the session exists before its canvas is touched, so a
// made-up id cannot create a folder.
func (c *SessionsController) canvasSession(w http.ResponseWriter, r *http.Request, method, path string) (domain.Session, bool) {
	if c.Svc == nil || c.Canvas == nil {
		apispec.NotImplemented(w, r, method, path)
		return domain.Session{}, false
	}
	sess, _, err := c.artifactSession(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return domain.Session{}, false
	}
	return sess, true
}

func writeCanvasError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, canvas.ErrInvalid):
		envelope.WriteError(w, r, apierr.Invalid("INVALID_CANVAS", strings.TrimPrefix(err.Error(), canvas.ErrInvalid.Error()+": "), nil))
	case errors.Is(err, canvas.ErrFrameNotFound):
		envelope.WriteError(w, r, apierr.NotFound("CANVAS_FRAME_NOT_FOUND", err.Error()))
	default:
		envelope.WriteError(w, r, err)
	}
}

func canvasResponse(doc canvas.Doc) CanvasResponse {
	frames := make([]CanvasFrame, 0, len(doc.Frames))
	for _, f := range doc.Frames {
		frames = append(frames, CanvasFrame{ID: f.ID, Title: f.Title, X: f.X, Y: f.Y, Width: f.Width, Height: f.Height, Revision: f.Revision, UpdatedAt: f.UpdatedAt})
	}
	return CanvasResponse{Revision: doc.Revision, Frames: frames}
}

func (c *SessionsController) getCanvas(w http.ResponseWriter, r *http.Request) {
	if _, ok := c.canvasSession(w, r, http.MethodGet, canvasPath); !ok {
		return
	}
	doc, err := c.Canvas.Read(sessionID(r))
	if err != nil {
		writeCanvasError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, canvasResponse(doc))
}

func (c *SessionsController) putCanvasFrames(w http.ResponseWriter, r *http.Request) {
	if _, ok := c.canvasSession(w, r, http.MethodPost, canvasFramesPath); !ok {
		return
	}
	var in PutCanvasFramesRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	inputs := make([]canvas.FrameInput, 0, len(in.Frames))
	for _, f := range in.Frames {
		inputs = append(inputs, canvas.FrameInput{ID: f.ID, Title: f.Title, X: f.X, Y: f.Y, Width: f.Width, Height: f.Height, HTML: f.HTML})
	}
	doc, ids, err := c.Canvas.Put(sessionID(r), inputs)
	if err != nil {
		writeCanvasError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, PutCanvasFramesResponse{Canvas: canvasResponse(doc), IDs: ids})
}

func (c *SessionsController) deleteCanvasFrames(w http.ResponseWriter, r *http.Request) {
	if _, ok := c.canvasSession(w, r, http.MethodPost, canvasDeletePath); !ok {
		return
	}
	var in DeleteCanvasFramesRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	doc, err := c.Canvas.Delete(sessionID(r), in.IDs)
	if err != nil {
		writeCanvasError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, canvasResponse(doc))
}

// canvasFrame serves a frame's page in the render sandbox, with the theme
// bootstrap, the way an HTML artifact is served.
func (c *SessionsController) canvasFrame(w http.ResponseWriter, r *http.Request) {
	if _, ok := c.canvasSession(w, r, http.MethodGet, canvasFramePath); !ok {
		return
	}
	rel, ok := canvas.FramePath(chi.URLParam(r, "frameId"))
	dir, err := c.Canvas.Dir(sessionID(r))
	if ok && err == nil {
		ok, err = c.Canvas.HasFrame(sessionID(r), chi.URLParam(r, "frameId"))
	}
	if !ok || err != nil {
		writeArtifactFileNotFound(w, r)
		return
	}
	serveArtifactFile(w, r, renderContentSecurityPolicy, dir, rel)
}

func (c *SessionsController) canvasFrameSource(w http.ResponseWriter, r *http.Request) {
	if _, ok := c.canvasSession(w, r, http.MethodGet, canvasFrameSourcePath); !ok {
		return
	}
	html, err := c.Canvas.FrameHTML(sessionID(r), chi.URLParam(r, "frameId"))
	if err != nil {
		writeCanvasError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CanvasFrameSourceResponse{HTML: string(html)})
}

// exportCanvasFrames writes each frame's page into the session's artifact
// directory, named after the frame, and registers it as a deliverable.
func (c *SessionsController) exportCanvasFrames(w http.ResponseWriter, r *http.Request) {
	sess, ok := c.canvasSession(w, r, http.MethodPost, canvasExportPath)
	if !ok {
		return
	}
	var in ExportCanvasFramesRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if len(in.IDs) == 0 || len(in.IDs) > domain.MaxArtifactRegistrationPaths {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_CANVAS", fmt.Sprintf("ids must list 1 to %d frames", domain.MaxArtifactRegistrationPaths), nil))
		return
	}
	id := sessionID(r)
	doc, err := c.Canvas.Read(id)
	if err != nil {
		writeCanvasError(w, r, err)
		return
	}
	dir := sess.Metadata.ArtifactDir
	if dir == "" {
		envelope.WriteError(w, r, errors.New("the session has no artifact directory"))
		return
	}
	titles := map[string]string{}
	for _, f := range doc.Frames {
		titles[f.ID] = f.Title
	}
	files := make([]ExportedCanvasFrame, 0, len(in.IDs))
	paths := make([]string, 0, len(in.IDs))
	for _, frameID := range in.IDs {
		title, found := titles[frameID]
		if !found {
			writeCanvasError(w, r, fmt.Errorf("%w: %q", canvas.ErrFrameNotFound, frameID))
			return
		}
		html, err := c.Canvas.FrameHTML(id, frameID)
		if err != nil {
			writeCanvasError(w, r, err)
			return
		}
		name, err := writeCanvasExport(dir, title, html)
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		abs := filepath.Join(dir, name)
		files = append(files, ExportedCanvasFrame{FrameID: frameID, Path: name, AbsPath: abs})
		paths = append(paths, abs)
	}
	if _, err := c.Svc.RegisterArtifacts(r.Context(), id, "", paths); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ExportCanvasFramesResponse{Files: files})
}

// writeCanvasExport writes html as "<title>.html" in dir, or the next free
// "<title> (n).html". A file of that name with the same bytes is reused, so
// exporting an unchanged frame again adds nothing.
func writeCanvasExport(dir, title string, html []byte) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("create artifact directory: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return "", fmt.Errorf("open artifact directory: %w", err)
	}
	defer func() { _ = root.Close() }()
	stem := strings.TrimSuffix(renderpage.FileName(title), ".html")
	for n := 1; n <= maxCanvasExportNames; n++ {
		name := stem + ".html"
		if n > 1 {
			name = fmt.Sprintf("%s (%d).html", stem, n)
		}
		if sameFileContent(root, name, html) {
			return name, nil
		}
		f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("export frame: %w", err)
		}
		_, err = f.Write(html)
		if closeErr := f.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			_ = root.Remove(name)
			return "", fmt.Errorf("export frame: %w", err)
		}
		return name, nil
	}
	return "", fmt.Errorf("export frame: %s and the next %d names are taken", stem+".html", maxCanvasExportNames-1)
}

// sameFileContent reports whether name in root is a regular file holding data.
// It opens without blocking, so a FIFO swapped in cannot hang the read.
func sameFileContent(root *os.Root, name string, data []byte) bool {
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != int64(len(data)) {
		return false
	}
	existing, err := io.ReadAll(io.LimitReader(f, info.Size()+1))
	return err == nil && bytes.Equal(existing, data)
}

// streamCanvasChanges tells a view of the canvas that it changed. Each event
// is only an invalidation edge; the view rereads the canvas.
func (c *SessionsController) streamCanvasChanges(w http.ResponseWriter, r *http.Request) {
	if _, ok := c.canvasSession(w, r, http.MethodGet, canvasEventsPath); !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SSE_UNSUPPORTED", "Streaming is not supported by this server", nil)
		return
	}
	changes, stop := c.Canvas.Subscribe(sessionID(r))
	defer stop()
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// A change made before the subscription existed is caught by the reread on ready.
	if _, err := fmt.Fprint(w, "event: ready\ndata: {}\n\n"); err != nil {
		return
	}
	flusher.Flush()
	keepAlive := time.NewTicker(15 * time.Second)
	defer keepAlive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-changes:
			if _, err := fmt.Fprint(w, "event: canvas_changed\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case <-keepAlive.C:
			if _, err := fmt.Fprint(w, "event: heartbeat\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
