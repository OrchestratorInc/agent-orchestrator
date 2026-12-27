package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/dictation"
)

// DictationController exposes desktop-local model management and audio streaming.
type DictationController struct{ Svc *dictation.Service }

// Register mounts short-lived model management routes.
func (c *DictationController) Register(r chi.Router) {
	r.Get("/dictation", c.status)
	r.Post("/dictation", c.change)
}

// RegisterStreams mounts audio streaming outside the REST timeout.
func (c *DictationController) RegisterStreams(r chi.Router) { r.Get("/dictation/stream", c.stream) }
func (c *DictationController) available(w http.ResponseWriter, r *http.Request) bool {
	if c.Svc != nil {
		return true
	}
	apispec.NotImplemented(w, r, r.Method, r.URL.Path)
	return false
}
func (c *DictationController) status(w http.ResponseWriter, r *http.Request) {
	if c.available(w, r) {
		writeDictation(w, r)(c.Svc.Status(r.Context()))
	}
}
func (c *DictationController) change(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) {
		return
	}
	var request DictationRequest
	if err := decodeJSONStrict(r, &request); err != nil {
		envelope.WriteAPIError(w, r, 400, "bad_request", "INVALID_DICTATION_REQUEST", "Invalid dictation request", nil)
		return
	}
	if requestscope.IsLAN(r.Context()) && request.Action != "language" {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "DICTATION_LOOPBACK_REQUIRED", "Model management must be performed on the desktop machine", nil)
		return
	}
	var err error
	switch request.Action {
	case "install":
		err = c.Svc.Install(r.Context(), request.Model)
	case "select":
		err = c.Svc.Select(r.Context(), request.Model)
	case "delete":
		err = c.Svc.Delete(r.Context(), request.Model)
	case "cancel":
		c.Svc.CancelInstall()
	case "unload":
		err = c.Svc.Unload(r.Context())
	case "language":
		if request.IfUnset {
			err = c.Svc.SetLanguageIfUnset(r.Context(), request.Language)
		} else {
			err = c.Svc.SetLanguage(r.Context(), request.Language)
		}
	default:
		envelope.WriteAPIError(w, r, 400, "bad_request", "INVALID_DICTATION_ACTION", "Unknown dictation action", nil)
		return
	}
	if err != nil {
		var invalidErr dictation.InvalidError
		var conflictErr dictation.ConflictError
		switch {
		case errors.As(err, &invalidErr):
			envelope.WriteAPIError(w, r, 400, "bad_request", "INVALID_DICTATION_REQUEST", invalidErr.Error(), nil)
		case errors.As(err, &conflictErr):
			envelope.WriteAPIError(w, r, 409, "conflict", "DICTATION_UNAVAILABLE", conflictErr.Error(), nil)
		default:
			envelope.WriteError(w, r, err)
		}
		return
	}
	writeDictation(w, r)(c.Svc.Status(r.Context()))
}
func (c *DictationController) stream(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) {
		return
	}
	// Renderer origins are checked by the daemon's outer CORS and renderer-only middleware.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer func() { _ = conn.CloseNow() }()
	conn.SetReadLimit(64000)
	ctx, cancel := context.WithTimeout(r.Context(), 7*time.Minute)
	defer cancel()
	write := func(event dictation.Event) error {
		data, _ := json.Marshal(event)
		writeCtx, done := context.WithTimeout(ctx, 10*time.Second)
		defer done()
		return conn.Write(writeCtx, websocket.MessageText, data)
	}
	var session *dictation.Session
	opened := make(chan struct{})
	failures := make(chan error, 1)
	// Reading before the worker is free lets a disconnect withdraw a waiting request.
	go func() {
		for {
			kind, data, err := conn.Read(ctx)
			if err != nil {
				cancel()
				return
			}
			select {
			case <-opened:
			case <-ctx.Done():
				return
			}
			if kind == websocket.MessageBinary {
				err = session.Audio(data)
			} else {
				var command struct {
					Type string `json:"type"`
				}
				err = json.Unmarshal(data, &command)
				if err == nil && command.Type == "stop" {
					err = session.Finish()
				} else {
					cancel()
					return
				}
			}
			if err != nil {
				failures <- err
				return
			}
		}
	}()
	session, err = c.Svc.OpenStream(ctx, r.URL.Query().Get("language"), r.URL.Query().Has("language"))
	if err != nil {
		_ = write(dictation.Event{Type: "error", Message: err.Error()})
		return
	}
	close(opened)
	completed := false
	release := sync.OnceFunc(func() { session.Close(completed) })
	defer release()
	for {
		select {
		case <-ctx.Done():
			return
		case err := <-failures:
			_ = write(dictation.Event{Type: "error", Message: err.Error()})
			return
		case event, ok := <-session.Events():
			if !ok {
				_ = write(dictation.Event{Type: "error", Message: "Local speech engine stopped. Try again."})
				return
			}
			if event.Type == "ready" {
				continue
			}
			if event.Type == "end" {
				completed = true
				release()
			}
			if err := write(event); err != nil {
				return
			}
			if event.Type == "end" {
				_ = conn.Close(websocket.StatusNormalClosure, "")
				return
			}
			if event.Type == "error" {
				_ = conn.Close(websocket.StatusNormalClosure, "")
				return
			}
		}
	}
}

func writeDictation(w http.ResponseWriter, r *http.Request) func(dictation.Status, error) {
	return func(status dictation.Status, err error) {
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		if requestscope.IsLAN(r.Context()) {
			// A raw installation failure can name local paths. Remote clients
			// cannot manage models anyway, so they get no diagnostic.
			status.Error = ""
		}
		envelope.WriteJSON(w, http.StatusOK, status)
	}
}
