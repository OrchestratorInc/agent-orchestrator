package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudworker"
)

// webSession puts the session of cloudAuth in the project web.
type webSession struct{ cloudAuth }

func (webSession) Get(ctx context.Context, id domain.SessionID) (domain.Session, error) {
	sess, err := cloudAuth{}.Get(ctx, id)
	sess.ProjectID = "web"
	return sess, err
}

// fakeCloudWorkers answers every start with result and err.
type fakeCloudWorkers struct {
	result  cloudworker.Result
	err     error
	started []cloudworker.Worker
	waited  time.Duration
}

func (f *fakeCloudWorkers) Start(_ context.Context, _ string, worker cloudworker.Worker) (cloudworker.Result, error) {
	f.started = append(f.started, worker)
	return f.result, f.err
}

func (f *fakeCloudWorkers) Pending(_ context.Context, wait time.Duration) []cloudworker.Request {
	f.waited = wait
	return []cloudworker.Request{{ID: "r1", SessionID: "s-1", RequestedAt: time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC), Worker: cloudworker.Worker{ProjectID: "web", ClientRequestID: "k1", Prompt: "Fix it", Asked: true}}}
}

func (f *fakeCloudWorkers) Answer(id string, result cloudworker.Result) (string, error) {
	if id != "r1" {
		return "", cloudworker.ErrUnknownRequest
	}
	f.result = result
	return "web", nil
}

func serveCloudWorkers(svc controllers.CloudWorkerService, method, target, body, capability string) *httptest.ResponseRecorder {
	return serveCloudWorkersOf(&controllers.CloudWorkersController{Svc: svc, Sessions: webSession{}, Capabilities: cloudAuth{}}, method, target, body, capability)
}

func serveCloudWorkersOf(c *controllers.CloudWorkersController, method, target, body, capability string) *httptest.ResponseRecorder {
	r := chi.NewRouter()
	c.Register(r)
	req := httptest.NewRequest(method, "/desktop/cloud-workers"+target, strings.NewReader(body))
	if capability != "" {
		req.Header.Set("X-AO-Browser-Capability", capability)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func TestStartCloudWorkerAnswers(t *testing.T) {
	const worker = `{"projectId":"web","clientRequestId":"k1","prompt":"Fix it","harness":"codex","harnessAsked":true,"asked":true}`
	for name, tc := range map[string]struct {
		session, body, capability string
		result                    cloudworker.Result
		err                       error
		status                    int
		want                      string
		started                   int
	}{
		"started":              {body: worker, result: cloudworker.Result{SessionID: "c-1"}, status: 200, want: `{"sessionId":"c-1"}`, started: 1},
		"refused":              {body: worker, result: cloudworker.Result{Code: "CLOUD_PLACE_MISSING", Message: "No place"}, status: 409, want: `"code":"CLOUD_PLACE_MISSING"`, started: 1},
		"full":                 {body: worker, result: cloudworker.Result{Code: "WORKER_SLOTS_FULL", Message: "Full", Full: true}, status: 409, want: `"details":{"full":true}`, started: 1},
		"no app":               {body: worker, err: cloudworker.ErrNoApp, status: 409, want: "CLOUD_APP_UNAVAILABLE", started: 1},
		"unconfirmed":          {body: worker, err: cloudworker.ErrUnconfirmed, status: 504, want: "CLOUD_WORKER_UNCONFIRMED", started: 1},
		"too many":             {body: worker, err: cloudworker.ErrTooMany, status: 429, want: "TOO_MANY_CLOUD_WORKER_REQUESTS", started: 1},
		"another project":      {body: strings.Replace(worker, `"web"`, `"docs"`, 1), status: 404, want: "PROJECT_NOT_FOUND"},
		"no capability":        {body: worker, capability: "none", status: 403, want: "CLOUD_WORKER_CAPABILITY_INVALID"},
		"another's capability": {body: worker, capability: "cap-s-2", status: 403, want: "CLOUD_WORKER_CAPABILITY_INVALID"},
		"an unknown session":   {session: "s-9", body: worker, capability: "cap-s-9", status: 404, want: "SESSION_NOT_FOUND"},
		"an ended session":     {session: "s-dead", body: worker, capability: "cap-s-dead", status: 409, want: "SESSION_TERMINATED"},
		"no request id":        {body: `{"projectId":"web","prompt":"Fix it"}`, status: 400, want: "INVALID_CLOUD_WORKER"},
		"not JSON":             {body: `{`, status: 400, want: "INVALID_JSON"},
		"too large":            {body: strings.Replace(worker, "Fix it", strings.Repeat("x", 2<<20), 1), status: 400, want: "INVALID_JSON"},
	} {
		t.Run(name, func(t *testing.T) {
			svc := &fakeCloudWorkers{result: tc.result, err: tc.err}
			if tc.session == "" {
				tc.session = "s-1"
			}
			if tc.capability == "" {
				tc.capability = "cap-s-1"
			}
			rec := serveCloudWorkers(svc, http.MethodPost, "/sessions/"+tc.session+"/requests", tc.body, tc.capability)
			if rec.Code != tc.status || !strings.Contains(rec.Body.String(), tc.want) || len(svc.started) != tc.started {
				t.Errorf("%d %s, asked the app %d times", rec.Code, rec.Body, len(svc.started))
			}
			if want := (cloudworker.Worker{ProjectID: "web", ClientRequestID: "k1", Prompt: "Fix it", Harness: "codex", HarnessAsked: true, Asked: true}); tc.started == 1 && svc.started[0] != want {
				t.Errorf("asked for %+v", svc.started[0])
			}
		})
	}
}

func TestTheAppReadsAndAnswersCloudWorkerRequests(t *testing.T) {
	svc := &fakeCloudWorkers{}
	rec := serveCloudWorkers(svc, http.MethodGet, "/requests?waitSeconds=25", "", "")
	want := `{"requests":[{"id":"r1","sessionId":"s-1","requestedAt":"2026-12-25T10:00:00Z","projectId":"web","clientRequestId":"k1","prompt":"Fix it","asked":true}]}`
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != want || svc.waited != 25*time.Second {
		t.Errorf("%d %s after %s", rec.Code, rec.Body, svc.waited)
	}
	for _, wait := range []string{"26", "-1", "x"} {
		if rec := serveCloudWorkers(svc, http.MethodGet, "/requests?waitSeconds="+wait, "", ""); rec.Code != http.StatusBadRequest {
			t.Errorf("waitSeconds=%s: %d", wait, rec.Code)
		}
	}
	for body, status := range map[string]int{
		`{"sessionId":"c-1"}`:                             204,
		`{"code":"FULL","message":"No room","full":true}`: 204,
		`{"code":"FULL"}`:                                 400,
		`{}`:                                              400,
		`{"sessionId":"c-1","code":"FULL","message":"No"}`: 400,
	} {
		if rec := serveCloudWorkers(svc, http.MethodPost, "/requests/r1/result", body, ""); rec.Code != status {
			t.Errorf("%s: %d %s", body, rec.Code, rec.Body)
		}
	}
	places := &fakeLinkedProjects{}
	withPlaces := &controllers.CloudWorkersController{Svc: svc, Places: places}
	for _, body := range []string{`{"code":"FULL","message":"No room"}`, `{"sessionId":"c-1"}`} {
		serveCloudWorkersOf(withPlaces, http.MethodPost, "/requests/r1/result", body, "")
	}
	if len(places.workers) != 1 || places.workers[0] != (domain.SessionRef{Place: "cloud", SessionID: "c-1"}) {
		t.Errorf("recorded %+v", places.workers)
	}
	if rec := serveCloudWorkers(svc, http.MethodPost, "/requests/r2/result", `{"sessionId":"c-1"}`, ""); rec.Code != http.StatusNotFound {
		t.Errorf("an unknown request: %d", rec.Code)
	}
	if rec := serveCloudWorkers(nil, http.MethodGet, "/requests", "", ""); rec.Code != http.StatusNotImplemented {
		t.Errorf("a daemon without it: %d", rec.Code)
	}
}
