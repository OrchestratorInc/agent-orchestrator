package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
)

type timelineComputerUse struct {
	ComputerUse
	entries     []computeruse.TimelineEntry
	screenshots map[string]string
	gotSession  string
	target      string
}

func (f *timelineComputerUse) Timeline(_ context.Context, sessionID string) ([]computeruse.TimelineEntry, error) {
	f.gotSession = sessionID
	return f.entries, nil
}

func (f *timelineComputerUse) SessionTarget(_ context.Context, sessionID string) (string, error) {
	f.gotSession = sessionID
	return f.target, nil
}

func (f *timelineComputerUse) ScreenshotPath(_ context.Context, _ string, name string) (string, error) {
	if path, ok := f.screenshots[name]; ok {
		return path, nil
	}
	return "", apierr.NotFound("COMPUTER_USE_SCREENSHOT_NOT_FOUND", "The screenshot is no longer available.")
}

func computerUseRouter(svc ComputerUse) http.Handler {
	r := chi.NewRouter()
	(&ComputerUseController{Svc: svc}).Register(r)
	return r
}

func TestComputerUseTimelineListsEntries(t *testing.T) {
	svc := &timelineComputerUse{entries: []computeruse.TimelineEntry{{
		ID: "1", At: time.Date(2026, 11, 16, 9, 0, 0, 0, time.UTC), Tool: "click", OK: true, Screenshots: []string{"a.png"},
	}}}
	recorder := httptest.NewRecorder()
	computerUseRouter(svc).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/computer-use/sessions/ao-1/timeline", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body)
	}
	var body ComputerUseTimelineResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if svc.gotSession != "ao-1" || len(body.Entries) != 1 || body.Entries[0].Tool != "click" || body.Entries[0].Screenshots[0] != "a.png" {
		t.Fatalf("session = %q, body = %+v", svc.gotSession, body)
	}
}

func TestComputerUseScreenshotServesTheFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shot.png")
	png := []byte("\x89PNG\r\n\x1a\n0000")
	if err := os.WriteFile(path, png, 0o600); err != nil {
		t.Fatal(err)
	}
	handler := computerUseRouter(&timelineComputerUse{screenshots: map[string]string{"shot.png": path}})

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/computer-use/sessions/ao-1/screenshots/shot.png", nil))
	if recorder.Code != http.StatusOK || recorder.Body.String() != string(png) {
		t.Fatalf("status = %d, body = %q", recorder.Code, recorder.Body)
	}
	if got := recorder.Header().Get("Content-Type"); got != "image/png" {
		t.Fatalf("Content-Type = %q", got)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "private, max-age=31536000, immutable" {
		t.Fatalf("Cache-Control = %q", got)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/computer-use/sessions/ao-1/screenshots/gone.png", nil))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("missing screenshot status = %d", recorder.Code)
	}
}

func TestComputerUseSessionTargetReportsWhereTheChatRuns(t *testing.T) {
	svc := &timelineComputerUse{target: "host-mac"}
	recorder := httptest.NewRecorder()
	computerUseRouter(svc).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/computer-use/sessions/ao-1/target", nil))
	if recorder.Code != http.StatusOK || svc.gotSession != "ao-1" || !strings.Contains(recorder.Body.String(), `"target":"host-mac"`) {
		t.Fatalf("status = %d, session = %q, body = %s", recorder.Code, svc.gotSession, recorder.Body)
	}
}

type knownSessions map[domain.SessionID]bool

func (k knownSessions) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	if !k[id] {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Session not found")
	}
	return domain.Session{ID: id}, nil
}

// A session's saved steps outlive it, so a LAN read of a deleted session's
// timeline or screenshots is refused; the desktop's own reads are not.
func TestComputerUseLANReadsNeedAnExistingSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shot.png")
	if err := os.WriteFile(path, []byte("\x89PNG\r\n\x1a\n0000"), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := &timelineComputerUse{entries: []computeruse.TimelineEntry{{ID: "1", Tool: "click", OK: true}}, screenshots: map[string]string{"shot.png": path}}
	r := chi.NewRouter()
	(&ComputerUseController{Svc: svc, Sessions: knownSessions{"ao-1": true}}).Register(r)
	for _, tc := range []struct {
		path string
		lan  bool
		want int
	}{
		{"/computer-use/sessions/ao-1/timeline", true, http.StatusOK},
		{"/computer-use/sessions/ao-1/screenshots/shot.png", true, http.StatusOK},
		{"/computer-use/sessions/ao-gone/timeline", true, http.StatusNotFound},
		{"/computer-use/sessions/ao-gone/screenshots/shot.png", true, http.StatusNotFound},
		{"/computer-use/sessions/ao-gone/timeline", false, http.StatusOK},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		if tc.lan {
			req = req.WithContext(requestscope.WithLAN(req.Context()))
		}
		recorder := httptest.NewRecorder()
		r.ServeHTTP(recorder, req)
		if recorder.Code != tc.want {
			t.Errorf("%s (lan=%t) = %d, want %d: %s", tc.path, tc.lan, recorder.Code, tc.want, recorder.Body)
		}
		if strings.Contains(tc.path, "/screenshots/") && recorder.Code == http.StatusOK && recorder.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s LAN Cache-Control = %q, want no-store", tc.path, recorder.Header().Get("Cache-Control"))
		}
	}
}

// Without a session reader a LAN read cannot be confirmed, so it is refused.
func TestComputerUseLANReadsFailClosedWithoutSessions(t *testing.T) {
	svc := &timelineComputerUse{entries: []computeruse.TimelineEntry{{ID: "1", Tool: "click", OK: true}}}
	r := chi.NewRouter()
	(&ComputerUseController{Svc: svc}).Register(r)
	req := httptest.NewRequest(http.MethodGet, "/computer-use/sessions/ao-1/timeline", nil)
	recorder := httptest.NewRecorder()
	r.ServeHTTP(recorder, req.WithContext(requestscope.WithLAN(req.Context())))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("LAN read without sessions = %d, want 404", recorder.Code)
	}
}

type statusComputerUse struct {
	ComputerUse
	fullCalls    int
	summaryCalls int
	full         computeruse.Status
	summary      computeruse.Status
}

func (s *statusComputerUse) Status(context.Context) (computeruse.Status, error) {
	s.fullCalls++
	return s.full, nil
}

func (s *statusComputerUse) SummaryStatus(context.Context) computeruse.Status {
	s.summaryCalls++
	return s.summary
}

func TestComputerUseStatusSummaryUsesInMemoryPath(t *testing.T) {
	svc := &statusComputerUse{
		full:    computeruse.Status{Platform: "darwin", Installed: true, Daemon: computeruse.DaemonRunning, RunsOn: "Studio Mac"},
		summary: computeruse.Status{Platform: "darwin", Daemon: computeruse.DaemonUnknown, RunsOn: "Studio Mac"},
	}
	handler := computerUseRouter(svc)

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/computer-use/status?summary=true", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("summary status = %d, body = %s", recorder.Code, recorder.Body)
	}
	var body computeruse.Status
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if svc.summaryCalls != 1 || svc.fullCalls != 0 || body.RunsOn != "Studio Mac" || body.Platform != "darwin" {
		t.Fatalf("summaryCalls=%d fullCalls=%d body=%+v", svc.summaryCalls, svc.fullCalls, body)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/computer-use/status", nil))
	if recorder.Code != http.StatusOK || svc.fullCalls != 1 || svc.summaryCalls != 1 {
		t.Fatalf("full status=%d fullCalls=%d summaryCalls=%d", recorder.Code, svc.fullCalls, svc.summaryCalls)
	}
}
