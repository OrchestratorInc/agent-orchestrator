package controllers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/cloudsuggest"
)

// cloudAuth stands in for the session lookup and capability check: session
// "s-1" owns capability "cap-s-1" and "s-dead" is terminated.
type cloudAuth struct{}

func (cloudAuth) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	switch id {
	case "s-1":
		return domain.Session{SessionRecord: domain.SessionRecord{ID: id}}, nil
	case "s-dead":
		return domain.Session{SessionRecord: domain.SessionRecord{ID: id, IsTerminated: true}}, nil
	}
	return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "no such session")
}

func (cloudAuth) Valid(id domain.SessionID, token, _ string) bool {
	return token == "cap-"+string(id)
}

func serveCloud(t *testing.T, svc controllers.CloudSuggestionService, method, target, body, capability string) *httptest.ResponseRecorder {
	t.Helper()
	r := chi.NewRouter()
	(&controllers.CloudSuggestionsController{Svc: svc, Sessions: cloudAuth{}, Capabilities: cloudAuth{}}).Register(r)
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if capability != "" {
		req.Header.Set("X-AO-Browser-Capability", capability)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func decodeCloud[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode %s: %v", rec.Body, err)
	}
	return out
}

func cloudErrorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var out struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return out.Code
}

const cloudStateBody = `{"signals":{"memoryUsedPct":90,"onBattery":true,"runningLocalSessions":2,"signedIn":true,"strained":true,"strainMemory":true,"strainBattery":true},
"config":{"enabled":true,"userEnabled":true,"workersMin":4,"memoryUsedPct":85,"onBattery":true,"parallelSessionsMin":5,"longSessionMinutes":30,"batteryLowPct":20,"snoozeDays":7,"maxPerSession":1,"requireGithubRemote":true},
"sessions":[{"sessionId":"s-1","wouldShow":true}]}`

func TestCloudSuggestionAgentRoutesNeedTheSessionCapability(t *testing.T) {
	for _, tc := range []struct {
		name, method, target, capability string
		status                           int
		code                             string
	}{
		{"advice without capability", http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice", "", http.StatusForbidden, "CLOUD_SUGGESTION_CAPABILITY_INVALID"},
		{"advice with another session's capability", http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice", "cap-s-2", http.StatusForbidden, "CLOUD_SUGGESTION_CAPABILITY_INVALID"},
		{"request without capability", http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", "", http.StatusForbidden, "CLOUD_SUGGESTION_CAPABILITY_INVALID"},
		{"unknown session", http.MethodGet, "/desktop/cloud-suggestions/sessions/s-9/advice", "cap-s-9", http.StatusNotFound, "SESSION_NOT_FOUND"},
		{"terminated session", http.MethodPost, "/desktop/cloud-suggestions/sessions/s-dead/requests", "cap-s-dead", http.StatusConflict, "SESSION_TERMINATED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := cloudsuggest.NewBroker()
			rec := serveCloud(t, svc, tc.method, tc.target, `{"reason":"6 workers"}`, tc.capability)
			if rec.Code != tc.status || cloudErrorCode(t, rec) != tc.code {
				t.Fatalf("status = %d code = %q, want %d %q (%s)", rec.Code, cloudErrorCode(t, rec), tc.status, tc.code, rec.Body)
			}
			if len(svc.Pending()) != 0 {
				t.Fatal("a refused request was recorded")
			}
		})
	}
}

func TestCloudSuggestionFlowFromAgentToAppAndBack(t *testing.T) {
	svc := cloudsuggest.NewBroker()

	// The app reports its state.
	if rec := serveCloud(t, svc, http.MethodPut, "/desktop/cloud-suggestions/state", cloudStateBody, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("state status = %d (%s)", rec.Code, rec.Body)
	}

	// The agent asks for advice.
	rec := serveCloud(t, svc, http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice?workers=6", "", "cap-s-1")
	if rec.Code != http.StatusOK {
		t.Fatalf("advice status = %d (%s)", rec.Code, rec.Body)
	}
	advice := decodeCloud[controllers.CloudAdviceResponse](t, rec)
	if !advice.Available || !advice.Recommend || !advice.WouldShow || advice.Signals == nil || *advice.Signals.MemoryUsedPct != 90 {
		t.Fatalf("advice = %+v", advice)
	}
	if strings.Join(advice.Reasons, ",") != "memory_high,on_battery,many_sessions" {
		t.Fatalf("reasons = %v", advice.Reasons)
	}

	// The agent asks for the suggestion; the reason is sanitised.
	rec = serveCloud(t, svc, http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", `{"reason":"6 workers <b>now</b> https://x.example","workers":6}`, "cap-s-1")
	if rec.Code != http.StatusAccepted {
		t.Fatalf("request status = %d (%s)", rec.Code, rec.Body)
	}
	submitted := decodeCloud[controllers.CloudSuggestionSubmitResponse](t, rec)
	if submitted.Request.Reason != "6 workers b now /b" || submitted.Request.Workers != 6 || !submitted.WouldShow || submitted.Request.Outcome != "" {
		t.Fatalf("submitted = %+v", submitted)
	}

	// The app picks it up and records the outcome.
	rec = serveCloud(t, svc, http.MethodGet, "/desktop/cloud-suggestions/requests", "", "")
	pending := decodeCloud[controllers.CloudSuggestionRequestsResponse](t, rec)
	if len(pending.Requests) != 1 || pending.Requests[0].ID != submitted.Request.ID {
		t.Fatalf("pending = %+v", pending)
	}
	rec = serveCloud(t, svc, http.MethodPost, "/desktop/cloud-suggestions/requests/"+submitted.Request.ID+"/outcome", `{"outcome":"accepted"}`, "")
	if rec.Code != http.StatusOK || decodeCloud[controllers.CloudSuggestionRequestView](t, rec).Outcome != "accepted" {
		t.Fatalf("outcome status = %d (%s)", rec.Code, rec.Body)
	}

	// The agent sees the answer.
	rec = serveCloud(t, svc, http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice", "", "cap-s-1")
	advice = decodeCloud[controllers.CloudAdviceResponse](t, rec)
	if advice.LastRequest == nil || advice.LastRequest.Outcome != "accepted" || advice.LastRequest.ResolvedAt == "" {
		t.Fatalf("last request = %+v", advice.LastRequest)
	}
}

func TestCloudSuggestionRejectsBadInput(t *testing.T) {
	for _, tc := range []struct {
		name, method, target, body, capability string
		status                                 int
		code                                   string
	}{
		{"advice workers out of range", http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice?workers=101", "", "cap-s-1", http.StatusBadRequest, "INVALID_WORKERS"},
		{"advice workers not a number", http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice?workers=six", "", "cap-s-1", http.StatusBadRequest, "INVALID_WORKERS"},
		{"request bad json", http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", "{", "cap-s-1", http.StatusBadRequest, "INVALID_JSON"},
		{"request empty reason", http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", `{"reason":"  "}`, "cap-s-1", http.StatusBadRequest, "REASON_REQUIRED"},
		{"request link-only reason", http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", `{"reason":"https://x.example"}`, "cap-s-1", http.StatusBadRequest, "REASON_REQUIRED"},
		{"request negative workers", http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", `{"reason":"x","workers":-2}`, "cap-s-1", http.StatusBadRequest, "INVALID_WORKERS"},
		{"state bad json", http.MethodPut, "/desktop/cloud-suggestions/state", "[", "", http.StatusBadRequest, "INVALID_JSON"},
		{"state too large", http.MethodPut, "/desktop/cloud-suggestions/state", `{"sessions":[{"sessionId":"` + strings.Repeat("x", 300<<10) + `"}]}`, "", http.StatusBadRequest, "INVALID_JSON"},
		{"state malformed session", http.MethodPut, "/desktop/cloud-suggestions/state", `{"sessions":[{"sessionId":""}]}`, "", http.StatusBadRequest, "INVALID_CLOUD_SUGGESTION_STATE"},
		{"outcome unknown", http.MethodPost, "/desktop/cloud-suggestions/requests/nope/outcome", `{"outcome":"accepted"}`, "", http.StatusNotFound, "CLOUD_SUGGESTION_NOT_FOUND"},
		{"outcome invalid", http.MethodPost, "/desktop/cloud-suggestions/requests/nope/outcome", `{"outcome":"maybe"}`, "", http.StatusBadRequest, "INVALID_OUTCOME"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := serveCloud(t, cloudsuggest.NewBroker(), tc.method, tc.target, tc.body, tc.capability)
			if rec.Code != tc.status || cloudErrorCode(t, rec) != tc.code {
				t.Fatalf("status = %d code = %q, want %d %q (%s)", rec.Code, cloudErrorCode(t, rec), tc.status, tc.code, rec.Body)
			}
		})
	}
}

func TestCloudSuggestionAdviceWithoutTheApp(t *testing.T) {
	rec := serveCloud(t, cloudsuggest.NewBroker(), http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice", "", "cap-s-1")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d (%s)", rec.Code, rec.Body)
	}
	advice := decodeCloud[controllers.CloudAdviceResponse](t, rec)
	if advice.Available || advice.Recommend || advice.BlockedBy != cloudsuggest.BlockedNoApp || advice.Reasons == nil {
		t.Fatalf("advice = %+v", advice)
	}
}

func TestCloudSuggestionRoutesAnswerNotImplementedWithoutAService(t *testing.T) {
	for _, route := range []struct{ method, target, capability string }{
		{http.MethodGet, "/desktop/cloud-suggestions/sessions/s-1/advice", "cap-s-1"},
		{http.MethodPost, "/desktop/cloud-suggestions/sessions/s-1/requests", "cap-s-1"},
		{http.MethodPut, "/desktop/cloud-suggestions/state", ""},
		{http.MethodGet, "/desktop/cloud-suggestions/requests", ""},
		{http.MethodPost, "/desktop/cloud-suggestions/requests/r1/outcome", ""},
	} {
		rec := serveCloud(t, nil, route.method, route.target, `{}`, route.capability)
		if rec.Code != http.StatusNotImplemented {
			t.Errorf("%s %s status = %d, want 501", route.method, route.target, rec.Code)
		}
	}
}
