package controllers

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	automationsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/automation"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/webhook"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/hookcall"
)

type fakeAutomationService struct {
	created   automationsvc.CreateInput
	updated   automationsvc.UpdateInput
	items     []domain.Automation
	deleted   domain.AutomationID
	called    automationsvc.CallInput
	result    automationsvc.CallResult
	ranNow    domain.AutomationID
	run       domain.AutomationRun
	runErr    error
	updateErr error
}

func (f *fakeAutomationService) Create(_ context.Context, input automationsvc.CreateInput) (domain.Automation, error) {
	f.created = input
	return domain.Automation{ID: "automation-1", ProjectID: input.ProjectID, DisplayName: input.DisplayName, Prompt: input.Prompt, TemplateID: input.TemplateID, UseCase: input.UseCase, Kind: input.Kind, Model: input.Model, Mode: input.Mode, Effort: input.Effort, Timezone: input.Timezone, Enabled: true, NextRunAt: time.Date(2026, 8, 26, 9, 0, 0, 0, time.UTC)}, nil
}
func (f *fakeAutomationService) Get(_ context.Context, id domain.AutomationID) (domain.Automation, error) {
	return f.items[0], nil
}
func (f *fakeAutomationService) List(_ context.Context, filter domain.AutomationFilter) (domain.AutomationPage, error) {
	return domain.AutomationPage{Items: f.items, Total: int64(len(f.items))}, nil
}
func (f *fakeAutomationService) Update(_ context.Context, id domain.AutomationID, input automationsvc.UpdateInput) (domain.Automation, error) {
	f.updated = input
	return f.items[0], f.updateErr
}
func (f *fakeAutomationService) Delete(_ context.Context, id domain.AutomationID) error {
	f.deleted = id
	return nil
}
func (f *fakeAutomationService) Runs(_ context.Context, filter domain.AutomationRunFilter) (domain.AutomationRunPage, error) {
	return domain.AutomationRunPage{}, nil
}

func (f *fakeAutomationService) RunNow(_ context.Context, id domain.AutomationID) (domain.AutomationRun, error) {
	f.ranNow = id
	return f.run, f.runErr
}

func (f *fakeAutomationService) Call(_ context.Context, key string, in automationsvc.CallInput) (automationsvc.CallResult, error) {
	f.called = in
	return f.result, nil
}

func automationTestRouter(service AutomationService) http.Handler {
	r := chi.NewRouter()
	c := &AutomationsController{Svc: service}
	c.Register(r)
	c.RegisterHook(r)
	return r
}

func TestHookCallStatusAndBodyLimit(t *testing.T) {
	service := &fakeAutomationService{}
	router := automationTestRouter(service)
	for _, tc := range []struct {
		result automationsvc.CallResult
		body   string
		status int
	}{
		{automationsvc.CallResult{Status: domain.AutomationCallAccepted, RunID: "automation-run-1"}, `{"a":1}`, http.StatusAccepted},
		{automationsvc.CallResult{Status: domain.AutomationCallIgnored}, `{"a":1}`, http.StatusOK},
		{automationsvc.CallResult{}, strings.Repeat("x", hookcall.MaxBodyBytes+1), http.StatusRequestEntityTooLarge},
	} {
		service.result = tc.result
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/hooks/key?x=1", strings.NewReader(tc.body)))
		if rec.Code != tc.status {
			t.Fatalf("status=%d want %d body=%s", rec.Code, tc.status, rec.Body.String())
		}
	}
	if string(service.called.Body) != `{"a":1}` || service.called.Query.Get("x") != "1" {
		t.Fatalf("call input=%+v", service.called)
	}
	rec := httptest.NewRecorder()
	(&AutomationsController{}).call(rec, httptest.NewRequest(http.MethodPost, "/hooks/key", strings.NewReader(`{}`)))
	if rec.Code != http.StatusNotImplemented || !strings.Contains(rec.Body.String(), `"HOOKS_UNAVAILABLE"`) {
		t.Fatalf("no service: status=%d body=%s, want 501 HOOKS_UNAVAILABLE", rec.Code, rec.Body.String())
	}
}

func TestAutomationResponseHidesHookSecret(t *testing.T) {
	raw, _ := json.Marshal(automationResponse(domain.Automation{Trigger: domain.AutomationTriggerCall, HookKey: "k", HookSecret: "s3cret", HookSignatureHeader: "X-Sig"}))
	if strings.Contains(string(raw), "s3cret") || !strings.Contains(string(raw), `"hookSecretSet":true`) {
		t.Fatalf("response=%s", raw)
	}
}

func TestViewOnlyReadersGetNoHookKey(t *testing.T) {
	service := &fakeAutomationService{items: []domain.Automation{{ID: "automation-1", Trigger: domain.AutomationTriggerCall, HookKey: "hook-key-1"}}}
	for _, path := range []string{"/automations", "/automations/automation-1"} {
		for _, viewOnly := range []bool{false, true} {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req = req.WithContext(requestscope.WithCredential(req.Context(), requestscope.Credential{Kind: requestscope.CredentialDevice, ViewOnly: viewOnly}))
			rec := httptest.NewRecorder()
			automationTestRouter(service).ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "hook-key-1") == viewOnly {
				t.Fatalf("%s viewOnly=%v: status=%d body=%s", path, viewOnly, rec.Code, rec.Body.String())
			}
		}
	}
}

// Request decoding must preserve the schedule choice and route through the
// automation service rather than launching a session from the controller.
func TestAutomationsCreateReturnsDefinition(t *testing.T) {
	service := &fakeAutomationService{}
	body := `{"projectId":"demo","displayName":"Morning","prompt":"Review","kind":"worker","templateId":"daily_pr_review_v1","useCase":"pr_review","model":"gpt-5","effort":"high","cron":"0 9 * * *","timezone":"Asia/Calcutta"}`
	req := httptest.NewRequest(http.MethodPost, "/automations", strings.NewReader(body))
	rec := httptest.NewRecorder()
	automationTestRouter(service).ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if service.created.OwnerID != "" || service.created.TemplateID != "daily_pr_review_v1" || service.created.UseCase != "pr_review" {
		t.Fatalf("metadata missing: %+v", service.created)
	}
	if service.created.Model != "gpt-5" || service.created.Effort != "high" {
		t.Fatalf("model settings = %#v", service.created)
	}
	if service.created.ProjectID != "demo" || service.created.Cron != "0 9 * * *" || service.created.Timezone != "Asia/Calcutta" {
		t.Fatalf("create input = %#v", service.created)
	}
	var response AutomationEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || response.Automation.ID != "automation-1" || response.Automation.TemplateID != "daily_pr_review_v1" || response.Automation.UseCase != "pr_review" || response.Automation.Model != "gpt-5" || response.Automation.Effort != "high" {
		t.Fatalf("response=%#v err=%v", response, err)
	}
}

// The card names the run that later occurrences wait behind, so the API keeps
// it apart from the newest run.
func TestAutomationGetReturnsBlockingRun(t *testing.T) {
	session := domain.SessionID("worker-1")
	service := &fakeAutomationService{items: []domain.Automation{{
		ID:        "automation-1",
		LatestRun: &domain.AutomationRun{ID: "today", Status: domain.AutomationRunPending},
		ActiveRun: &domain.AutomationRun{ID: "yesterday", Status: domain.AutomationRunRunning, SessionID: &session},
	}}}
	rec := httptest.NewRecorder()
	automationTestRouter(service).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/automations/automation-1", nil))
	var response AutomationEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s err=%v", rec.Code, rec.Body.String(), err)
	}
	if active := response.Automation.ActiveRun; active == nil || active.ID != "yesterday" || active.SessionID != "worker-1" || response.Automation.LatestRun.ID != "today" {
		t.Fatalf("automation=%#v", response.Automation)
	}
}

func TestAutomationsDeleteReturnsNoContent(t *testing.T) {
	service := &fakeAutomationService{}
	req := httptest.NewRequest(http.MethodDelete, "/automations/automation-1", nil)
	rec := httptest.NewRecorder()
	automationTestRouter(service).ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent || service.deleted != "automation-1" {
		t.Fatalf("status=%d deleted=%q body=%s", rec.Code, service.deleted, rec.Body.String())
	}
}

func TestAutomationUpdatePurposeAndRejectOriginChange(t *testing.T) {
	service := &fakeAutomationService{items: []domain.Automation{{ID: "automation-1"}}}
	router := automationTestRouter(service)
	for _, tc := range []struct {
		body   string
		status int
	}{
		{`{"useCase":"other"}`, http.StatusOK},
		{`{"templateId":"custom"}`, http.StatusBadRequest},
	} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/automations/automation-1", strings.NewReader(tc.body)))
		if rec.Code != tc.status {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	}
	if service.updated.UseCase == nil || *service.updated.UseCase != "other" {
		t.Fatalf("update input=%+v", service.updated)
	}
}

func TestRunNowRoute(t *testing.T) {
	at := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)
	service := &fakeAutomationService{run: domain.AutomationRun{ID: "automation-run-1", AutomationID: "automation-1", ScheduledFor: at, Status: domain.AutomationRunPending, Manual: true, CreatedAt: at, UpdatedAt: at}}
	router := automationTestRouter(service)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/automations/automation-1/run", nil))
	if rec.Code != http.StatusAccepted || service.ranNow != "automation-1" {
		t.Fatalf("status=%d ran=%q body=%s", rec.Code, service.ranNow, rec.Body.String())
	}
	var body AutomationRunEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Run.ID != "automation-run-1" || body.Run.AutomationID != "automation-1" || body.Run.Status != "pending" || !body.Run.Manual {
		t.Fatalf("run = %+v", body.Run)
	}

	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{apierr.Conflict("AUTOMATION_RUN_IN_PROGRESS", "This automation already has a run in progress (automation-run-0)", map[string]any{"runId": "automation-run-0"}), http.StatusConflict, "AUTOMATION_RUN_IN_PROGRESS"},
		{apierr.Invalid("AUTOMATION_RUN_NOW_UNSUPPORTED", "called", nil), http.StatusBadRequest, "AUTOMATION_RUN_NOW_UNSUPPORTED"},
		{apierr.NotFound("AUTOMATION_NOT_FOUND", "Unknown automation"), http.StatusNotFound, "AUTOMATION_NOT_FOUND"},
		{apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project"), http.StatusNotFound, "PROJECT_NOT_FOUND"},
	} {
		service.runErr = tc.err
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/automations/automation-1/run", nil))
		if rec.Code != tc.status || !strings.Contains(rec.Body.String(), tc.code) {
			t.Fatalf("status=%d body=%s, want %d %s", rec.Code, rec.Body.String(), tc.status, tc.code)
		}
		if tc.code == "AUTOMATION_RUN_IN_PROGRESS" && !strings.Contains(rec.Body.String(), "automation-run-0") {
			t.Fatalf("conflict body %s does not name the active run", rec.Body.String())
		}
	}
}

func TestAutomationOwnerUsesTheSessionClaimRules(t *testing.T) {
	svc := &fakeAutomationService{items: []domain.Automation{{ID: "task"}}}
	router := chi.NewRouter()
	dir := t.TempDir()
	ctrl := &AutomationsController{Svc: svc}
	ctrl.Register(router)
	send := func(method, path, owner string, agent bool, want int) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(`{"displayName":"Daily"}`))
		req = req.WithContext(requestscope.WithLAN(req.Context()))
		req.Header.Set("X-Orchestrator-Automation-Owner", base64.RawURLEncoding.EncodeToString([]byte(owner)))
		if agent {
			req.Header.Set(caller.Header, "s-1")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		id := "task"
		if method == http.MethodPost {
			id = "automation-1"
		}
		if want == http.StatusConflict && (!strings.Contains(w.Body.String(), "AUTOMATION_WEBHOOK_NOT_SAVED") || !strings.Contains(w.Body.String(), "Schedule "+id+" was saved")) {
			t.Fatalf("missing committed schedule: %s", w.Body.String())
		}
		if w.Code != want || strings.Contains(w.Body.String(), "private-hook") {
			t.Fatalf("%s %s: status = %d, want %d or webhook leaked", method, path, w.Code, want)
		}
	}
	owner := `{"id":"bot-a","name":"First  bot","webhookUrl":"https://example.test/private-hook","webhookKey":"private-hook"}`
	send(http.MethodPatch, "/automations/task", owner, false, http.StatusNotImplemented)
	ctrl.Webhook = webhook.NewDispatcher(dir, "", nil)
	svc.updateErr = apierr.NotFound("AUTOMATION_NOT_FOUND", "Unknown automation")
	send(http.MethodPatch, "/automations/task", owner, false, http.StatusNotFound)
	if _, err := os.Stat(filepath.Join(dir, "bot-webhooks.json")); !os.IsNotExist(err) {
		t.Fatalf("failed update wrote webhook: %v", err)
	}
	svc.updateErr = nil
	send(http.MethodPost, "/automations", owner, true, http.StatusForbidden)
	send(http.MethodPost, "/automations", strings.Replace(owner, "https:", "http:", 1), false, http.StatusBadRequest)
	send(http.MethodPost, "/automations", owner, false, http.StatusCreated)
	send(http.MethodPatch, "/automations/task", `{"id":"bot-b","name":"Second bot"}`, false, http.StatusOK)
	if svc.created.OwnerID != "bot-a" || svc.created.OwnerName != "First bot" || svc.updated.OwnerID != "bot-b" || svc.updated.OwnerName != "Second bot" {
		t.Fatal("bot identity was not forwarded on create and update")
	}
	if err := os.WriteFile(filepath.Join(dir, "bot-webhooks.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	send(http.MethodPost, "/automations", owner, false, http.StatusConflict)
	send(http.MethodPatch, "/automations/task", owner, false, http.StatusConflict)
}
