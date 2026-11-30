package agenttools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
)

// API calls the daemon's REST API. Paths are relative to /api/v1/.
type API interface {
	Do(ctx context.Context, method, path string, body, out any) error
}

// APIError is a daemon error response: its HTTP status and the error
// envelope's code, message and request id.
type APIError struct {
	Status    int
	Code      string
	Message   string
	RequestID string
}

func (e *APIError) Error() string {
	msg := fmt.Sprintf("%s: %s", e.Code, e.Message)
	if e.Code == "" {
		msg = fmt.Sprintf("daemon answered %d: %s", e.Status, e.Message)
	}
	if e.RequestID != "" {
		msg += " (request " + e.RequestID + ")"
	}
	return msg
}

// RouterAPI replays requests through the daemon's own router, in-process, so
// a tool gets exactly the validation, budgets and errors the `ao` CLI gets
// for the same request.
type RouterAPI struct {
	// Handler is the daemon's root router. It is set once, before the
	// daemon serves its first request.
	Handler http.Handler
}

// maxResponseBytes bounds what one replayed response may buffer.
const maxResponseBytes = 8 << 20

// Do serves one request through the router and decodes its JSON body into out.
func (a *RouterAPI) Do(ctx context.Context, method, path string, body, out any) error {
	if a == nil || a.Handler == nil {
		return &APIError{Status: http.StatusServiceUnavailable, Code: "MCP_NOT_READY", Message: "the daemon is still starting"}
	}
	reader := io.Reader(http.NoBody)
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	// The outer /api/v1/mcp request's chi route context is on ctx. Left in
	// place, chi would treat this request as a sub-router call and route it
	// against the wrong path, so give it a fresh one.
	ctx = context.WithValue(ctx, chi.RouteCtxKey, nil)
	req, err := http.NewRequestWithContext(ctx, method, "http://127.0.0.1/api/v1/"+strings.TrimPrefix(path, "/"), reader)
	if err != nil {
		return err
	}
	req.RemoteAddr = "127.0.0.1:0"
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := &recorder{header: http.Header{}}
	a.Handler.ServeHTTP(rec, req)
	status := rec.statusCode()
	if status >= http.StatusBadRequest {
		var envelope struct {
			Code      string `json:"code"`
			Message   string `json:"message"`
			RequestID string `json:"requestId"`
		}
		_ = json.Unmarshal(rec.body.Bytes(), &envelope)
		if envelope.Message == "" {
			envelope.Message = http.StatusText(status)
		}
		return &APIError{Status: status, Code: envelope.Code, Message: envelope.Message, RequestID: envelope.RequestID}
	}
	if rec.overflow {
		return fmt.Errorf("daemon response for %s is larger than %d bytes", path, maxResponseBytes)
	}
	if out == nil || rec.body.Len() == 0 {
		return nil
	}
	if err := json.Unmarshal(rec.body.Bytes(), out); err != nil {
		return fmt.Errorf("decode daemon response for %s: %w", path, err)
	}
	return nil
}

// recorder is a minimal in-memory http.ResponseWriter.
type recorder struct {
	header   http.Header
	status   int
	body     bytes.Buffer
	overflow bool
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

func (r *recorder) Write(p []byte) (int, error) {
	r.WriteHeader(http.StatusOK)
	if r.body.Len()+len(p) > maxResponseBytes {
		r.overflow = true
		return len(p), nil
	}
	return r.body.Write(p)
}

func (r *recorder) statusCode() int {
	if r.status == 0 {
		return http.StatusOK
	}
	return r.status
}
