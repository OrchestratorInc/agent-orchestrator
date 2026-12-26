package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionreplace"
)

type fakeReplaceService struct {
	preview sessionreplace.Preview
	err     error
	started []string
}

func (f *fakeReplaceService) Preview(context.Context, domain.SessionID) (sessionreplace.Preview, error) {
	return f.preview, f.err
}

func (f *fakeReplaceService) Start(_ context.Context, id domain.SessionID, req, note string) (domain.SessionRecord, error) {
	f.started = append(f.started, string(id)+"/"+req+"/"+note)
	if f.err != nil {
		return domain.SessionRecord{}, f.err
	}
	return domain.SessionRecord{ID: "p-2", DisplayName: "X (new session)"}, nil
}

func replaceRouter(svc SessionReplaceService) http.Handler {
	r := chi.NewRouter()
	(&SessionReplaceController{Svc: svc}).Register(r)
	return r
}

func TestReplaceRoutesNeedAService(t *testing.T) {
	for _, req := range []*http.Request{
		httptest.NewRequest(http.MethodGet, "/sessions/p-1/replacement", nil),
		httptest.NewRequest(http.MethodPost, "/sessions/p-1/replace", strings.NewReader(`{"clientRequestId":"r1","note":"n"}`)),
	} {
		rec := httptest.NewRecorder()
		replaceRouter(nil).ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "SESSION_REPLACE_DISABLED") {
			t.Fatalf("%s %s = %d %s", req.Method, req.URL, rec.Code, rec.Body)
		}
	}
}

func TestReplacePreviewReturnsNoteClaimsAndLinks(t *testing.T) {
	svc := &fakeReplaceService{preview: sessionreplace.Preview{
		Allowed: true, Note: "the note", Branch: "b", WorkspacePath: "/w",
		Claims:     []sessionreplace.Claim{{ID: "T-37", Title: "Handoff", State: "running"}},
		ReplacedBy: []sessionreplace.Link{{SessionID: "p-2", Title: "New", Exists: true}},
	}}
	rec := httptest.NewRecorder()
	replaceRouter(svc).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/sessions/p-1/replacement", nil))
	var out SessionReplacementResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || !out.Allowed || out.Note != "the note" || out.Branch != "b" || out.WorkspacePath != "/w" ||
		len(out.Claims) != 1 || out.Claims[0].ID != "T-37" || len(out.ReplacedBy) != 1 || out.ReplacedBy[0].SessionID != "p-2" {
		t.Fatalf("code=%d out=%+v", rec.Code, out)
	}
}

func TestReplacePreviewShowsRefusal(t *testing.T) {
	svc := &fakeReplaceService{preview: sessionreplace.Preview{Refusal: &sessionreplace.Refusal{Code: sessionreplace.CodeCanResume, Message: "This session can resume."}}}
	rec := httptest.NewRecorder()
	replaceRouter(svc).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/sessions/p-1/replacement", nil))
	var out SessionReplacementResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || out.Allowed || out.Refusal == nil || out.Refusal.Code != "REPLACE_CAN_RESUME" {
		t.Fatalf("code=%d out=%+v", rec.Code, out)
	}
}

func TestReplaceStartsASessionWithTheUsersNote(t *testing.T) {
	svc := &fakeReplaceService{}
	rec := httptest.NewRecorder()
	replaceRouter(svc).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/p-1/replace", strings.NewReader(`{"clientRequestId":"r1","note":"edited"}`)))
	var out ReplaceSessionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusCreated || out.SessionID != "p-2" || len(svc.started) != 1 || svc.started[0] != "p-1/r1/edited" {
		t.Fatalf("code=%d out=%+v started=%v", rec.Code, out, svc.started)
	}
	rec = httptest.NewRecorder()
	replaceRouter(svc).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/p-1/replace", strings.NewReader(`{"note":"n"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing request id = %d", rec.Code)
	}
}

func TestReplaceMapsErrors(t *testing.T) {
	cases := []struct {
		err  error
		code int
		text string
	}{
		{&sessionreplace.Refusal{Code: sessionreplace.CodeNoWorkspace, Message: "gone"}, http.StatusConflict, "REPLACE_NO_WORKSPACE"},
		{sessionreplace.ErrSessionNotFound, http.StatusNotFound, "SESSION_NOT_FOUND"},
		{sessionreplace.ErrNoteRequired, http.StatusBadRequest, "NOTE_REQUIRED"},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		replaceRouter(&fakeReplaceService{err: tc.err}).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/p-1/replace", strings.NewReader(`{"clientRequestId":"r1","note":"n"}`)))
		if rec.Code != tc.code || !strings.Contains(rec.Body.String(), tc.text) {
			t.Fatalf("%v: code=%d body=%s", tc.err, rec.Code, rec.Body)
		}
	}
}
