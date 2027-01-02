package envelope

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/ownership"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// errCapture is a request-scoped slot WriteError records the raw service error
// into. The wire envelope deliberately hides internals behind "Internal server
// error", which previously meant a 500's cause was lost entirely — the access
// log reads the captured error back so the daemon log keeps the diagnosis.
type errCapture struct{ captured CapturedError }

// CapturedError is request-local observability metadata recorded when an error
// is rendered. Err remains available for structured logging; ReportingOwner
// decides which layer owns the Sentry report.
type CapturedError struct {
	Err            error
	Code           string
	ReportingOwner ownership.Owner
	Fields         map[string]any
	FailureSite    telemetrymeta.FailureSite
}

type errCaptureKey struct{}

var safeTelemetryFields = map[string]struct{}{
	"browser_command":    {},
	"runtime_link_state": {},
}

// WithErrorCapture returns a copy of the request whose context carries an
// error-capture slot, plus a getter for the error recorded by WriteError while
// handling it. The request logger installs it and reads it after the handler.
func WithErrorCapture(r *http.Request) (*http.Request, func() CapturedError) {
	capture := &errCapture{}
	req := r.WithContext(context.WithValue(r.Context(), errCaptureKey{}, capture))
	return req, func() CapturedError { return capture.captured }
}

// captureError records err for the request if a capture slot is present.
func captureError(r *http.Request, err error) {
	if c, ok := r.Context().Value(errCaptureKey{}).(*errCapture); ok {
		c.captured.Err = err
		c.captured.FailureSite = telemetrymeta.CurrentFailureSite()
		c.captured.ReportingOwner = ownership.OwnerOf(err)
	}
}

// CaptureError records a safe, structured error for request telemetry before a
// controller writes a response directly with WriteAPIError.
func CaptureError(r *http.Request, err error) {
	captureError(r, err)
}

// SetTelemetryField records a bounded, privacy-safe field for the request's
// structured telemetry. Callers must only pass values that are already safe to
// export; request bodies, URLs, and page content must never be stored here.
func SetTelemetryField(r *http.Request, key string, value any) {
	c, ok := r.Context().Value(errCaptureKey{}).(*errCapture)
	if !ok || c == nil {
		return
	}
	if _, allowed := safeTelemetryFields[key]; !allowed {
		return
	}
	if c.captured.Fields == nil {
		c.captured.Fields = make(map[string]any)
	}
	c.captured.Fields[key] = value
}

// APIError is the locked wire shape for every non-2xx response.
type APIError struct {
	Error          string          `json:"error"`
	Code           string          `json:"code"`
	Message        string          `json:"message"`
	RequestID      string          `json:"requestId,omitempty"`
	Details        map[string]any  `json:"details,omitempty"`
	ReportingOwner ownership.Owner `json:"reporting_owner,omitempty" enum:"http"`
}

// WriteJSON serialises v as JSON with the given status.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// WriteAPIError emits the locked envelope for any non-2xx response.
func WriteAPIError(w http.ResponseWriter, r *http.Request, status int, kind, code, message string, details map[string]any) {
	if status >= http.StatusInternalServerError {
		if c, ok := r.Context().Value(errCaptureKey{}).(*errCapture); ok {
			c.captured.Code = code
			if c.captured.FailureSite.String() == "" {
				c.captured.FailureSite = telemetrymeta.CurrentFailureSite()
			}
		}
	}
	writeAPIError(w, r, status, kind, code, message, details, "")
}

func writeAPIError(w http.ResponseWriter, r *http.Request, status int, kind, code, message string, details map[string]any, reportingOwner ownership.Owner) {
	WriteJSON(w, status, newAPIError(r, kind, code, message, details, reportingOwner))
}

func newAPIError(r *http.Request, kind, code, message string, details map[string]any, reportingOwner ownership.Owner) APIError {
	return APIError{
		Error:          kind,
		Code:           code,
		Message:        message,
		RequestID:      middleware.GetReqID(r.Context()),
		Details:        details,
		ReportingOwner: reportingOwner,
	}
}

// WriteError is the single path from any service error to the wire envelope. It
// renders an *apierr.Error (anywhere in the chain) using its Kind, and falls
// back to a 500 for any other error so internal details never leak. This is the
// only place an apierr.Kind is translated into an HTTP status and wire word.
func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	status, body := errorEnvelope(r, err)
	WriteJSON(w, status, body)
}

// StreamError is WriteError for a stream that has already sent its 200
// status line: it records the failure the same way and returns the envelope
// for the stream to send as its last event.
func StreamError(r *http.Request, err error) APIError {
	_, body := errorEnvelope(r, err)
	return body
}

func errorEnvelope(r *http.Request, err error) (int, APIError) {
	captureError(r, err)
	reportingOwner := ownership.OwnerOf(err)
	body := func(status int, kind, code, message string, details map[string]any) (int, APIError) {
		return status, newAPIError(r, kind, code, message, details, reportingOwner)
	}
	var e *apierr.Error
	if errors.As(err, &e) {
		status, kind := httpStatus(e.Kind)
		return body(status, kind, e.Code, e.Message, e.Details)
	}
	// A request the client gave up on is not a server fault. The response
	// never reaches that caller, so map it to the client-closed status
	// (499, the nginx convention) instead of 500 INTERNAL_ERROR: the
	// daemon log then shows a 499 with no error attached, and the 5xx
	// telemetry and Sentry capture never run for it.
	if errors.Is(err, context.Canceled) {
		return body(statusClientClosedRequest, "client_closed", "CLIENT_CLOSED",
			"Client closed the request", nil)
	}
	// A transient failure (the database was momentarily busy/locked, or a
	// server-side deadline elapsed) is retryable, not a server fault. Map it to
	// 503 with a stable code so it is not counted or alerted as an
	// INTERNAL_ERROR 500 and so clients can back off and retry.
	if isTransient(err) {
		return body(http.StatusServiceUnavailable, "unavailable", "SERVICE_UNAVAILABLE",
			"The service is momentarily unavailable, please retry.", nil)
	}
	// A project whose source repository has been deleted from disk turns any
	// subsequent filesystem/git operation that reaches it into a raw,
	// unclassified failure. Map that single, well-defined condition to a clean
	// 404 before the generic 500 fallthrough so clients can tell "the project
	// its folder is gone" apart from an internal server fault. Adapters wrap
	// the same sentinel (ports.ErrWorkspaceRepoUnavailable) with %w, so
	// errors.Is matches it through any wrapping.
	if errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		return body(http.StatusNotFound, "not_found", "PROJECT_FOLDER_MISSING",
			"Project repository is missing from disk", nil)
	}
	return body(http.StatusInternalServerError, "internal", "INTERNAL_ERROR", "Internal server error", nil)
}

// WriteErrorWithCode gives an unclassified failure a stable operation code.
// Classified failures retain their existing status and client envelope.
func WriteErrorWithCode(w http.ResponseWriter, r *http.Request, err error, code, message string) {
	var typed *apierr.Error
	if errors.As(err, &typed) || isTransient(err) ||
		errors.Is(err, ports.ErrWorkspaceRepoUnavailable) || errors.Is(err, context.Canceled) {
		WriteError(w, r, err)
		return
	}
	WriteError(w, r, apierr.InternalCause(code, message, err))
}

// SQLite primary result codes for a busy/locked database. Extended codes (e.g.
// SQLITE_BUSY_SNAPSHOT) carry these in their low byte. Declared here rather
// than imported so the envelope layer does not depend on the DB driver; the
// modernc.org/sqlite error type is matched structurally by its Code() method.
const (
	sqliteBusy   = 5
	sqliteLocked = 6
)

// statusClientClosedRequest is the nginx-convention status for a request the
// client closed before the response was sent. Go's net/http defines no
// constant for it.
const statusClientClosedRequest = 499

// isTransient reports whether err is a retryable contention/timeout condition
// rather than a genuine server fault. It matches the SQLite driver's error via
// a Code() method (no driver import), plus server-side context deadlines.
// Context cancellation (the client went away) is deliberately excluded — the
// response never reaches that caller, and it is not retryable.
func isTransient(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var coder interface{ Code() int }
	if errors.As(err, &coder) {
		c := coder.Code()
		return c == sqliteBusy || c == sqliteLocked || c&0xFF == sqliteBusy || c&0xFF == sqliteLocked
	}
	return false
}

// httpStatus maps a semantic failure Kind to its HTTP status and wire word.
func httpStatus(k apierr.Kind) (int, string) {
	switch k {
	case apierr.KindInvalid:
		return http.StatusBadRequest, "bad_request"
	case apierr.KindNotFound:
		return http.StatusNotFound, "not_found"
	case apierr.KindConflict:
		return http.StatusConflict, "conflict"
	case apierr.KindForbidden:
		return http.StatusForbidden, "forbidden"
	case apierr.KindTooManyRequests:
		return http.StatusTooManyRequests, "too_many_requests"
	case apierr.KindNotImplemented:
		return http.StatusNotImplemented, "not_implemented"
	case apierr.KindUnavailable:
		return http.StatusServiceUnavailable, "unavailable"
	case apierr.KindInternal:
		return http.StatusInternalServerError, "internal"
	default:
		return http.StatusInternalServerError, "internal"
	}
}
