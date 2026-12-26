package envelope

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/ownership"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestWriteErrorSerializesWrappedReportingOwner(t *testing.T) {
	err := fmt.Errorf("outer: %w", fmt.Errorf("middle: %w", ownership.Own(
		apierr.Internal("INTERNAL", "Internal failure"),
		ownership.OwnerHTTP,
	)))
	req, captured := WithErrorCapture(httptest.NewRequest(http.MethodPost, "/api/v1/sessions/s1/kill", nil))
	rec := httptest.NewRecorder()

	WriteError(rec, req, err)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	var body APIError
	if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
		t.Fatalf("decode response: %v", decodeErr)
	}
	if body.ReportingOwner != ownership.OwnerHTTP {
		t.Fatalf("reporting_owner = %q, want %q", body.ReportingOwner, ownership.OwnerHTTP)
	}
	if body.Code != "INTERNAL" || body.Message != "Internal failure" {
		t.Fatalf("body = %+v, want normal API error presentation", body)
	}
	gotCapture := captured()
	if !errors.Is(gotCapture.Err, err) || gotCapture.ReportingOwner != ownership.OwnerHTTP {
		t.Fatalf("captured = %+v, want raw error and HTTP owner", gotCapture)
	}
}

func TestWriteErrorOmitsUnknownReportingOwner(t *testing.T) {
	req, captured := WithErrorCapture(httptest.NewRequest(http.MethodGet, "/api/v1/projects", nil))
	rec := httptest.NewRecorder()
	err := invalidOwnedError{err: errors.New("boom")}

	WriteError(rec, req, err)

	var raw map[string]any
	if decodeErr := json.Unmarshal(rec.Body.Bytes(), &raw); decodeErr != nil {
		t.Fatalf("decode response: %v", decodeErr)
	}
	if _, ok := raw["reporting_owner"]; ok {
		t.Fatalf("response exposed invalid reporting owner: %s", rec.Body.String())
	}
	if got := captured().ReportingOwner; got != "" {
		t.Fatalf("captured reporting owner = %q, want empty", got)
	}
}

func TestWriteAPIErrorRemainsUnowned(t *testing.T) {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/projects", nil)

	WriteAPIError(rec, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)

	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if _, ok := body["reporting_owner"]; ok {
		t.Fatalf("direct validation response unexpectedly has reporting_owner: %s", rec.Body.String())
	}
}

func TestWriteErrorWithCodePreservesCauseAndClassifiedFailures(t *testing.T) {
	cause := errors.New("private database path")
	req, captured := WithErrorCapture(httptest.NewRequest(http.MethodPost, "/api/v1/reports", nil))
	rec := httptest.NewRecorder()
	WriteErrorWithCode(rec, req, cause, "REPORT_CREATE_FAILED", "Unable to create report")
	var body APIError
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusInternalServerError || body.Code != "REPORT_CREATE_FAILED" || body.Message != "Unable to create report" || errors.Is(captured().Err, cause) == false {
		t.Fatalf("response = %+v, capture = %+v", body, captured())
	}
	if body.Message == cause.Error() {
		t.Fatal("private cause reached the client")
	}
	for _, classified := range []struct {
		err    error
		status int
		code   string
	}{
		{apierr.Conflict("REPORT_BUSY", "Try later", nil), http.StatusConflict, "REPORT_BUSY"},
		{context.DeadlineExceeded, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"},
	} {
		rec := httptest.NewRecorder()
		WriteErrorWithCode(rec, httptest.NewRequest(http.MethodPost, "/api/v1/reports", nil), classified.err, "REPORT_CREATE_FAILED", "Unable to create report")
		var got APIError
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if rec.Code != classified.status || got.Code != classified.code {
			t.Fatalf("classified response = %d %+v", rec.Code, got)
		}
	}
}

type invalidOwnedError struct{ err error }

func (e invalidOwnedError) Error() string { return e.err.Error() }
func (e invalidOwnedError) Unwrap() error { return e.err }
func (invalidOwnedError) ObservabilityOwner() ownership.Owner {
	return ownership.Owner("untrusted")
}

// codeErr mimics the modernc.org/sqlite error surface (a Code() int method)
// without importing the driver, so the transient detector can be tested in
// isolation.
type codeErr struct {
	code int
	msg  string
}

func (e codeErr) Error() string { return e.msg }
func (e codeErr) Code() int     { return e.code }

func statusOf(t *testing.T, err error) (int, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/anything", nil)
	WriteError(rec, req, err)
	var body struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return rec.Code, body.Code
}

func TestWriteError_TransientMapsTo503(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{"sqlite busy", codeErr{code: sqliteBusy, msg: "database is locked"}},
		{"sqlite locked", codeErr{code: sqliteLocked, msg: "database table is locked"}},
		{"sqlite busy extended", codeErr{code: 261, msg: "SQLITE_BUSY_RECOVERY"}}, // 261 & 0xFF == 5
		{"sqlite locked extended", codeErr{code: 262, msg: "SQLITE_LOCKED_SHAREDCACHE"}},
		{"wrapped busy", fmt.Errorf("get session: %w", codeErr{code: sqliteBusy, msg: "database is locked"})},
		{"deadline exceeded", context.DeadlineExceeded},
		{"wrapped deadline", fmt.Errorf("query: %w", context.DeadlineExceeded)},
		{"apierr unavailable", apierr.Unavailable("SERVICE_UNAVAILABLE", "busy")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, _ := statusOf(t, tc.err)
			if status != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503", status)
			}
		})
	}
}

func TestWriteError_NonTransientStays500(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{"plain error", errors.New("boom")},
		// A non-busy sqlite code must NOT be treated as transient.
		{"sqlite constraint", codeErr{code: 19, msg: "UNIQUE constraint failed"}},
		// Client cancellation no longer stays 500: it maps to the
		// client-closed status, see TestWriteError_ClientCanceledMapsToClientClosed.
		{"apierr internal", apierr.Internal("INTERNAL", "nope")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, _ := statusOf(t, tc.err)
			if status != http.StatusInternalServerError {
				t.Fatalf("status = %d, want 500", status)
			}
		})
	}
}

func TestWriteError_ClientCanceledMapsToClientClosed(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{"raw cancellation", context.Canceled},
		// The daemon log shows the wrapped shape ("get session: context canceled").
		{"wrapped cancellation", fmt.Errorf("get session: %w", context.Canceled)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/api/v1/agents/amp/update-advisory", nil)

			WriteError(rec, req, tc.err)

			if rec.Code != statusClientClosedRequest {
				t.Fatalf("status = %d, want 499", rec.Code)
			}
			var body APIError
			if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
				t.Fatalf("decode response: %v", decodeErr)
			}
			if body.Code != "CLIENT_CLOSED" || body.Error != "client_closed" {
				t.Fatalf("body = %+v, want code CLIENT_CLOSED and error client_closed", body)
			}
		})
	}
}

func TestWriteErrorWithCode_ClientCanceledMapsToClientClosed(t *testing.T) {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/agents/amp/update-advisory", nil)

	WriteErrorWithCode(rec, req, context.Canceled, "REPORT_CREATE_FAILED", "Unable to create report")

	if rec.Code != statusClientClosedRequest {
		t.Fatalf("status = %d, want 499", rec.Code)
	}
}

func TestWriteError_WorkspaceRepoUnavailableMapsTo404(t *testing.T) {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/s1/workspace/files", nil)
	// The sentinel reaches WriteError wrapped by application layers, so match
	// the wrapped shape too.
	err := fmt.Errorf("git -C /repo status: %w", ports.ErrWorkspaceRepoUnavailable)

	WriteError(rec, req, err)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
	var body APIError
	if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
		t.Fatalf("decode response: %v", decodeErr)
	}
	if body.Code != "PROJECT_FOLDER_MISSING" {
		t.Fatalf("code = %q, want PROJECT_FOLDER_MISSING", body.Code)
	}
	if body.Error != "not_found" {
		t.Fatalf("error = %q, want not_found", body.Error)
	}
	if body.Message != "Project repository is missing from disk" {
		t.Fatalf("message = %q, want the missing-repo message", body.Message)
	}
}

func TestWriteError_TypedKindsUnchanged(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
	}{
		{apierr.Invalid("BAD", "x", nil), http.StatusBadRequest},
		{apierr.NotFound("NF", "x"), http.StatusNotFound},
		{apierr.Conflict("C", "x", nil), http.StatusConflict},
		{apierr.Forbidden("F", "x"), http.StatusForbidden},
	} {
		status, _ := statusOf(t, tc.err)
		if status != tc.status {
			t.Fatalf("%v: status = %d, want %d", tc.err, status, tc.status)
		}
	}
}
