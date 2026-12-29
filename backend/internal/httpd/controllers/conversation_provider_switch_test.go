package controllers_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func TestProviderSwitchRefusesForeignCaptureBeforeCallingService(t *testing.T) {
	svc := &fakeConversationService{}
	status, body := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/provider-switch", `{"targetHarness":"codex","message":{"text":"why","fileReferences":[{"id":"r","sessionId":"other","path":"a.ts","side":"file","line":1,"endLine":1,"source":{"kind":"workspace"},"lines":[{"kind":"context","newNo":1,"text":"code"}]}]}}`)
	if status != http.StatusBadRequest || !bytes.Contains(body, []byte("CHAT_FILE_REFERENCE_INVALID")) || svc.switchRequest.TargetHarness != "" || svc.sent.Text != "" {
		t.Fatalf("status=%d body=%s switched=%+v", status, body, svc.switchRequest)
	}
}

func TestConversationFileReferenceErrorsHaveValidationEnvelopes(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code string
	}{{chatsvc.ErrFileReferenceInvalid, "CHAT_FILE_REFERENCE_INVALID"}} {
		svc := &fakeConversationService{sendErr: fmt.Errorf("wrapped: %w", tc.err)}
		rec := serveConversations(svc, httptest.NewRequest(http.MethodPost, "/sessions/p1-1/conversation/messages", bytes.NewBufferString(`{"text":"question"}`)))
		if rec.Code != http.StatusBadRequest || !bytes.Contains(rec.Body.Bytes(), []byte(tc.code)) {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	}
}

func TestConversationSendAcceptsMoreThanEightAnnotations(t *testing.T) {
	excerpts := make([]string, 12)
	for i := range excerpts {
		excerpts[i] = fmt.Sprintf(`{"conversationId":"c","messageId":"m-%d","revision":1,"text":"quote %d"}`, i, i)
	}
	svc := &fakeConversationService{}
	rec := serveConversations(svc, httptest.NewRequest(http.MethodPost, "/sessions/p1-1/conversation/messages",
		bytes.NewBufferString(`{"text":"compare","excerpts":[`+strings.Join(excerpts, ",")+`]}`)))
	if rec.Code != http.StatusAccepted || len(svc.sent.Excerpts) != len(excerpts) {
		t.Fatalf("status=%d excerpts=%d body=%s", rec.Code, len(svc.sent.Excerpts), rec.Body.String())
	}
}

func serveConversations(svc controllers.ConversationService, req *http.Request) *httptest.ResponseRecorder {
	r := chi.NewRouter()
	(&controllers.ConversationsController{Svc: svc}).Register(r)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func providerSwitchRouteRequest(t *testing.T, svc controllers.ConversationService, method, path, body string) (int, []byte) {
	t.Helper()
	rec := serveConversations(svc, httptest.NewRequest(method, path, bytes.NewBufferString(body)))
	return rec.Code, rec.Body.Bytes()
}

func TestProviderSwitchRoutePassesTheRequestAndAnswersOK(t *testing.T) {
	svc := &fakeConversationService{}
	status, body := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/provider-switch",
		`{"targetHarness":"codex","idempotencyKey":"k1","model":" gpt-5 ","effort":"high","fastMode":true,"ultracode":true,"permissionMode":"accept-edits","resumeTurnId":" turn-limited "}`)
	if status != http.StatusOK || string(bytes.TrimSpace(body)) != `{"status":"ok"}` {
		t.Fatalf("switch = %d %s, want 200 with an ok body", status, body)
	}
	want := domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessCodex, IdempotencyKey: "k1", Model: "gpt-5", Effort: "high",
		FastMode: true, Ultracode: true, PermissionMode: domain.PermissionMode("accept-edits"),
		ResumeTurnID: "turn-limited",
	}
	if svc.switchRequest != want {
		t.Fatalf("service request = %+v, want %+v", svc.switchRequest, want)
	}
}

func TestProviderSwitchRouteTellsAPersonsPickFromAnAgents(t *testing.T) {
	for kind, want := range map[string]bool{"": false, access.CallerUser: true, access.CallerDevice: true, access.CallerSession: false, access.CallerToken: false} {
		svc := &fakeConversationService{}
		req := httptest.NewRequest(http.MethodPost, "/sessions/p1-1/provider-switch", bytes.NewBufferString(`{"targetHarness":"codex","permissionMode":"auto"}`))
		if kind != "" {
			req = req.WithContext(access.WithCaller(req.Context(), access.Caller{Kind: kind}))
		}
		if rec := serveConversations(svc, req); rec.Code != http.StatusOK || svc.switchRequest.PickedByPerson != want {
			t.Errorf("caller %q: status %d, picked by a person = %v, want %v", kind, rec.Code, svc.switchRequest.PickedByPerson, want)
		}
	}
}

func TestProviderSwitchRouteMapsRefusalsToStatusAndCode(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "busy"}, http.StatusConflict, "PROVIDER_SWITCH_busy"},
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalPendingInteraction, Detail: "pending"}, http.StatusConflict, "PROVIDER_SWITCH_pending_interaction"},
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: "recover"}, http.StatusConflict, "PROVIDER_SWITCH_recovery_required"},
		{&domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "no"}, http.StatusBadRequest, "PROVIDER_SWITCH_unsupported"},
		{fmt.Errorf("wrapped: %w", &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnavailable, Detail: "down"}), http.StatusServiceUnavailable, "PROVIDER_SWITCH_unavailable"},
		{ports.ErrSessionNotFound, http.StatusNotFound, "SESSION_NOT_FOUND"},
		{fmt.Errorf("wrapped: %w", ports.ErrChatPermissionModeUnsupported), http.StatusBadRequest, "CHAT_PERMISSION_MODE_UNSUPPORTED"},
	} {
		status, body := providerSwitchRouteRequest(t, &fakeConversationService{switchErr: tc.err},
			http.MethodPost, "/sessions/p1-1/provider-switch", `{"targetHarness":"codex"}`)
		var got struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatalf("decode %s: %v", body, err)
		}
		if status != tc.status || got.Code != tc.code {
			t.Errorf("%v: got %d %s, want %d %s", tc.err, status, got.Code, tc.status, tc.code)
		}
	}
}

func TestProviderSwitchRouteNamesTheModeAnAgentNeeds(t *testing.T) {
	refusal := &domain.ProviderSwitchError{
		Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "pi lacks approvals",
		Cause: &ports.ChatCapabilityError{
			Harness: domain.HarnessPi, Missing: []ports.ChatCapability{ports.ChatCapabilityApprovals},
			AllowedPermissionModes: []ports.PermissionMode{ports.PermissionModeBypassPermissions},
		},
	}
	status, body := providerSwitchRouteRequest(t, &fakeConversationService{switchErr: refusal},
		http.MethodPost, "/sessions/p1-1/provider-switch", `{"targetHarness":"pi"}`)
	var got struct {
		Details struct {
			MissingCapabilities  []string `json:"missingCapabilities"`
			AllowedApprovalModes []string `json:"allowedApprovalModes"`
		} `json:"details"`
	}
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	if status != http.StatusBadRequest ||
		fmt.Sprint(got.Details.MissingCapabilities) != "[approvals]" ||
		fmt.Sprint(got.Details.AllowedApprovalModes) != "[bypass-permissions]" {
		t.Fatalf("refusal = %d %s, want 400 naming approvals and bypass-permissions", status, body)
	}
}

func TestSessionHistoryRoutePagesAndValidates(t *testing.T) {
	at := time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)
	svc := &fakeConversationService{historyTotal: 7, history: []domain.HandoffTurn{
		{UserRequest: "ask", AgentResponse: "answer", At: at, Harness: domain.HarnessCodex},
		{UserRequest: "earlier ask", At: at.Add(-time.Hour)},
	}}
	status, body := providerSwitchRouteRequest(t, svc, http.MethodGet, "/sessions/p1-1/history?offset=2&limit=500", "")
	want := `{"turns":[{"userRequest":"ask","agentResponse":"answer","at":"2026-10-11T09:00:00Z","harness":"codex"},` +
		`{"userRequest":"earlier ask","agentResponse":"","at":"2026-10-11T08:00:00Z"}],"total":7,"offset":2}`
	if status != http.StatusOK || string(bytes.TrimSpace(body)) != want {
		t.Fatalf("history = %d %s\nwant 200 %s", status, body, want)
	}
	if svc.historyOffset != 2 || svc.historyLimit != 50 {
		t.Fatalf("service page = offset %d limit %d, want 2 and the 50 cap", svc.historyOffset, svc.historyLimit)
	}

	if _, _ = providerSwitchRouteRequest(t, svc, http.MethodGet, "/sessions/p1-1/history", ""); svc.historyOffset != 0 || svc.historyLimit != 10 {
		t.Fatalf("default page = offset %d limit %d, want 0 and 10", svc.historyOffset, svc.historyLimit)
	}
	for _, query := range []string{"offset=-1", "offset=x", "limit=0", "limit=-3"} {
		if status, body := providerSwitchRouteRequest(t, svc, http.MethodGet, "/sessions/p1-1/history?"+query, ""); status != http.StatusBadRequest {
			t.Errorf("%s = %d %s, want 400", query, status, body)
		}
	}
	svc.historyErr = errors.Join(ports.ErrSessionNotFound)
	if status, _ := providerSwitchRouteRequest(t, svc, http.MethodGet, "/sessions/p1-1/history", ""); status != http.StatusNotFound {
		t.Errorf("missing session = %d, want 404", status)
	}
}

func TestProviderSwitchRouteSendsTheMessageAfterTheSwitch(t *testing.T) {
	route := func(svc *fakeConversationService, body string) *httptest.ResponseRecorder {
		return serveConversations(svc, httptest.NewRequest(http.MethodPost, "/sessions/p1-1/provider-switch", bytes.NewBufferString(body)))
	}
	withMessage := `{"targetHarness":"codex","message":{"text":"Recall the word.","clientMessageId":"m1"}}`

	state := domain.ProviderSwitchState{Harness: domain.HarnessCodex, ConversationID: "chat-1", ActiveBranchID: "branch-2", LatestSequence: 8}
	svc := &fakeConversationService{switchState: &state}
	rec := route(svc, withMessage)
	if rec.Code != http.StatusOK || svc.sent.Text != "Recall the word." || svc.sent.ClientMessageID != "m1" ||
		svc.sent.Origin != domain.MessageOriginHuman {
		t.Fatalf("switch with message = %d %s, sent %+v", rec.Code, rec.Body, svc.sent)
	}
	var got controllers.ProviderSwitchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Message == nil || got.Message.TurnID != "turn-1" || got.State == nil || *got.State != state {
		t.Fatalf("response = %s, want the send's turn and switch state", rec.Body)
	}

	// Attachments go with the switch too, so no other switch can come between
	// the two and take the message.
	svc = &fakeConversationService{}
	png := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII="
	rec = route(svc, `{"targetHarness":"claude-code","message":{"text":"Inspect this image","clientMessageId":"image-1","attachments":[{"mimeType":"image/png","data":"`+png+`"}]}}`)
	if rec.Code != http.StatusOK || svc.switchRequest.TargetHarness != domain.HarnessClaudeCode ||
		len(svc.sent.Content) != 1 || svc.sent.Content[0].Type != "image" || svc.sent.Content[0].Data != png {
		t.Fatalf("switch with an image = %d %s, sent %+v", rec.Code, rec.Body, svc.sent)
	}

	// A send that fails after the switch is flagged, so the client keeps the
	// message as an unsent send rather than an unswitched one.
	svc = &fakeConversationService{sendErr: ports.ErrSessionNotFound}
	if rec = route(svc, withMessage); rec.Code != http.StatusNotFound || rec.Header().Get("X-AO-Provider-Switched") != "1" ||
		rec.Header().Get("Access-Control-Expose-Headers") != "X-AO-Provider-Switched" {
		t.Fatalf("failed send = %d header %q, want 404 marked switched", rec.Code, rec.Header().Get("X-AO-Provider-Switched"))
	}

	// A client that went away during the switch still gets its message sent.
	svc = &fakeConversationService{}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	serveConversations(svc, httptest.NewRequest(http.MethodPost, "/sessions/p1-1/provider-switch", bytes.NewBufferString(withMessage)).WithContext(gone))
	if svc.switchRequest.TargetHarness != domain.HarnessCodex || svc.sent.ClientMessageID != "m1" || svc.sendCtxErr != nil || svc.switchCtxErr != nil {
		t.Fatalf("after the client left: sent %+v with context error %v, want it sent", svc.sent, svc.sendCtxErr)
	}

	// A refused switch sends nothing and is not marked.
	svc = &fakeConversationService{switchErr: &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "busy"}}
	if rec = route(svc, withMessage); rec.Code != http.StatusConflict || rec.Header().Get("X-AO-Provider-Switched") != "" || svc.sent.Text != "" {
		t.Fatalf("refused switch = %d, sent %+v", rec.Code, svc.sent)
	}

	// An empty message refuses the switch before it starts.
	svc = &fakeConversationService{}
	if rec = route(svc, `{"targetHarness":"codex","message":{"text":""}}`); rec.Code != http.StatusBadRequest || svc.switchRequest.TargetHarness != "" {
		t.Fatalf("empty message = %d, switch request %+v", rec.Code, svc.switchRequest)
	}
}

type unavailableChatService struct {
	fakeConversationService
	asked []domain.AgentHarness
}

func (s *unavailableChatService) ChatUnavailable(_ context.Context, harnesses []domain.AgentHarness) map[domain.AgentHarness]string {
	s.asked = harnesses
	return map[domain.AgentHarness]string{domain.HarnessPi: "pi-acp is not installed"}
}

func TestUnavailableChatAgentsRouteListsMissingAdapters(t *testing.T) {
	svc := &unavailableChatService{}
	status, body := providerSwitchRouteRequest(t, svc, http.MethodGet, "/agents/chat/unavailable?agents=codex,%20pi,,", "")
	if status != http.StatusOK || string(bytes.TrimSpace(body)) != `{"agents":[{"agent":"pi","reason":"pi-acp is not installed"}]}` {
		t.Fatalf("unavailable = %d %s", status, body)
	}
	if len(svc.asked) != 2 || svc.asked[0] != domain.HarnessCodex || svc.asked[1] != domain.HarnessPi {
		t.Fatalf("asked = %v, want codex and pi", svc.asked)
	}
}

type permissionModesChatService struct{ fakeConversationService }

func (permissionModesChatService) PermissionModes(_ context.Context, harness domain.AgentHarness) ([]ports.PermissionMode, error) {
	switch harness {
	case domain.HarnessPi:
		return []ports.PermissionMode{ports.PermissionModeBypassPermissions}, nil
	case domain.HarnessKimi:
		return []ports.PermissionMode{ports.PermissionModeDefault}, nil
	case domain.HarnessCodex:
		return nil, errors.New("codex app-server exited during initialize")
	}
	return nil, ports.ErrChatUnsupported
}

func TestChatPermissionModesRouteListsEachAgentsModes(t *testing.T) {
	status, body := providerSwitchRouteRequest(t, &permissionModesChatService{}, http.MethodGet,
		"/agents/chat/permission-modes?agents=pi,kimi,unknown", "")
	want := `{"agents":[{"agent":"pi","modes":["bypass-permissions"]},{"agent":"kimi","modes":["default"]}]}`
	if status != http.StatusOK || string(bytes.TrimSpace(body)) != want {
		t.Fatalf("permission modes = %d %s\nwant 200 %s", status, body, want)
	}
}

// An agent whose Chat check failed is named with the reason, so a client
// stops waiting on modes that will not come; one with no Chat stays unnamed.
func TestChatPermissionModesRouteNamesAFailedCheck(t *testing.T) {
	status, body := providerSwitchRouteRequest(t, &permissionModesChatService{}, http.MethodGet,
		"/agents/chat/permission-modes?agents=codex,kimi,unknown", "")
	want := `{"agents":[{"agent":"kimi","modes":["default"]}],"unavailable":[{"agent":"codex","reason":"codex app-server exited during initialize"}]}`
	if status != http.StatusOK || string(bytes.TrimSpace(body)) != want {
		t.Fatalf("permission modes = %d %s\nwant 200 %s", status, body, want)
	}
}

type fakeSwitchCatalog struct{ catalog ports.AgentModelCatalog }

func (f fakeSwitchCatalog) ModelCatalog(context.Context, string, string, bool) (ports.AgentModelCatalog, error) {
	return f.catalog, nil
}

func switchWithCatalog(t *testing.T, svc *fakeConversationService, body string) (int, string) {
	t.Helper()
	r := chi.NewRouter()
	(&controllers.ConversationsController{Svc: svc, Models: fakeSwitchCatalog{ports.AgentModelCatalog{
		CustomModelEntry: ports.CustomModelEntryDirect,
		Models: []ports.AgentModelInfo{
			{ID: "claude-opus-5-5", Efforts: []string{"low", "medium", "high", "max"}},
			{ID: "claude-haiku-4-5-20251001"},
		},
	}}}).Register(r)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/p1-1/provider-switch", bytes.NewBufferString(body)))
	return rec.Code, rec.Body.String()
}

func TestProviderSwitchChecksEffortAgainstTheTargetCatalog(t *testing.T) {
	for _, tc := range []struct {
		body, want, model string
		status            int
		called            bool
	}{
		{`{"targetHarness":"claude-code","effort":"ultra-mega"}`, `effort \"ultra-mega\" is not one of low, medium, high, max`, "", http.StatusBadRequest, false},
		{`{"targetHarness":"claude-code","model":"claude-haiku-4-5-20251001","effort":"high"}`, "takes no reasoning effort", "", http.StatusBadRequest, false},
		{`{"targetHarness":"claude-code","model":"claude-opus-5-5[1m]","effort":"MAX"}`, `{"status":"ok"}`, "claude-opus-5-5[1m]", http.StatusOK, true},
		{`{"targetHarness":"claude-code","model":"Claude-Opus-5-5"}`, `{"status":"ok"}`, "claude-opus-5-5", http.StatusOK, true},
		{`{"targetHarness":"claude-code","model":"opus"}`, `{"status":"ok"}`, "opus", http.StatusOK, true},
		{`{"targetHarness":"claude-code","model":"o"}`, "o is not in claude-code's model list", "o", http.StatusOK, true},
		{`{"targetHarness":"claude-code","model":"gpt-5.5"}`, "gpt-5.5 is not in claude-code's model list", "gpt-5.5", http.StatusOK, true},
		{`{"targetHarness":"claude-code","permissionMode":"bypass"}`, `permission mode \"bypass\" is not one of`, "", http.StatusBadRequest, false},
	} {
		svc := &fakeConversationService{}
		status, body := switchWithCatalog(t, svc, tc.body)
		if status != tc.status || !bytes.Contains([]byte(body), []byte(tc.want)) || (svc.switchRequest.TargetHarness != "") != tc.called || svc.switchRequest.Model != tc.model {
			t.Fatalf("%s: %d %s called=%v model=%q", tc.body, status, body, svc.switchRequest.TargetHarness != "", svc.switchRequest.Model)
		}
	}
	svc := &fakeConversationService{}
	if _, body := switchWithCatalog(t, svc, `{"targetHarness":"claude-code","effort":"MAX"}`); svc.switchRequest.Effort != "max" {
		t.Fatalf("effort = %q (%s), want the catalog's own value", svc.switchRequest.Effort, body)
	}
}

func TestProviderSwitchReportsWhatAForcedSwitchStopped(t *testing.T) {
	svc := &fakeConversationService{switchResult: domain.ProviderSwitchResult{StoppedTurn: true, CancelledQueued: 2, FailedApprovals: true}}
	status, body := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/provider-switch", `{"targetHarness":"codex","force":true}`)
	if status != http.StatusOK || string(bytes.TrimSpace(body)) != `{"status":"ok","stoppedTurn":true,"cancelledQueuedMessages":2,"failedPendingApprovals":true}` {
		t.Fatalf("switch = %d %s", status, body)
	}
}

func TestProviderSwitchRefusesAChoiceTheTargetCannotTake(t *testing.T) {
	for _, tc := range []struct {
		body, want string
		status     int
	}{
		{`{"targetHarness":"codex","autoCompactWindow":"1m"}`, `auto-compaction window \"1m\" is for Claude Code`, http.StatusBadRequest},
		{`{"targetHarness":"claude-code","autoCompactWindow":"off"}`, "claude-code cannot turn auto-compaction off", http.StatusBadRequest},
		{`{"targetHarness":"claude-code","fastMode":true}`, "claude-code has no Fast mode", http.StatusBadRequest},
		// The fake catalog's models have no faster tier.
		{`{"targetHarness":"codex","model":"claude-opus-5-5","fastMode":true}`, "claude-opus-5-5 has no Fast mode", http.StatusBadRequest},
		{`{"targetHarness":"codex","fastMode":true}`, `{"status":"ok"}`, http.StatusOK},
		{`{"targetHarness":"opencode","autoCompactWindow":"off"}`, `{"status":"ok"}`, http.StatusOK},
		{`{"targetHarness":"claude-code","autoCompactWindow":"500k"}`, `{"status":"ok"}`, http.StatusOK},
	} {
		svc := &fakeConversationService{}
		status, body := switchWithCatalog(t, svc, tc.body)
		if status != tc.status || !bytes.Contains([]byte(body), []byte(tc.want)) || (svc.switchRequest.TargetHarness != "") != (tc.status == http.StatusOK) {
			t.Fatalf("%s: %d %s called=%v", tc.body, status, body, svc.switchRequest.TargetHarness != "")
		}
	}
}

func TestFreshSessionRequiresStableMessageAndSetsResetIntent(t *testing.T) {
	for _, body := range []string{`{"targetHarness":"codex"}`, `{"targetHarness":"codex","message":{"text":"fresh"}}`, `{"targetHarness":"codex","message":{"text":"fresh","clientMessageId":"x "}}`} {
		svc := &fakeConversationService{}
		status, response := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/conversation/fresh-session", body)
		if status != http.StatusBadRequest || svc.switchRequest.ResetContext {
			t.Fatalf("invalid reset: %d %s", status, response)
		}
	}
	svc := &fakeConversationService{}
	status, response := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/conversation/fresh-session", `{"targetHarness":"codex","queueWhenBusy":true,"message":{"text":"fresh","clientMessageId":"fresh-message"}}`)
	if status != http.StatusOK || !svc.switchRequest.ResetContext || svc.switchRequest.IdempotencyKey != "fresh:fresh-message" || !svc.switchRequest.QueueWhenBusy {
		t.Fatalf("reset request: %d %s %+v", status, response, svc.switchRequest)
	}
}

type fakeSwitchAndContinueService struct {
	*fakeConversationService
	req    chatsvc.SwitchAndContinueRequest
	result chatsvc.SwitchAndContinueResult
	err    error
}

func (f *fakeSwitchAndContinueService) SwitchAndContinue(_ context.Context, _ domain.SessionID, req chatsvc.SwitchAndContinueRequest) (chatsvc.SwitchAndContinueResult, error) {
	f.req = req
	return f.result, f.err
}

func TestSwitchAndContinueRouteValidationAndResponse(t *testing.T) {
	svc := &fakeSwitchAndContinueService{
		fakeConversationService: &fakeConversationService{},
		result: chatsvc.SwitchAndContinueResult{
			Harness:              domain.HarnessClaudeCode,
			Outcome:              "switched_and_continued",
			Continued:            true,
			PreservedQueuedCount: 2,
			Settings:             domain.ConversationSettings{Model: "claude-opus-4-6", ApprovalMode: domain.PermissionModeAuto},
			Turn: &domain.ConversationTurn{
				ID:             "turn-cont",
				ProviderTurnID: "provider-cont",
				State:          domain.TurnStateRunning,
			},
		},
	}

	status, body := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/conversation/switch-and-continue", `{"model":"claude-opus-4-6"}`)
	if status != http.StatusBadRequest || !bytes.Contains(body, []byte("INVALID_IDEMPOTENCY_KEY")) {
		t.Fatalf("missing idempotencyKey = %d %s", status, body)
	}

	status, body = providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/conversation/switch-and-continue", `{"idempotencyKey":"k1"}`)
	if status != http.StatusBadRequest || !bytes.Contains(body, []byte("INVALID_EXPECTED_TURN")) {
		t.Fatalf("missing expectedTurnId = %d %s", status, body)
	}

	status, body = providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/conversation/switch-and-continue", `{"expectedTurnId":"turn-a","idempotencyKey":"k1","targetHarness":"claude-code","model":"claude-opus-4-6","configOptions":{"model":{"value":"claude-opus-4-6"}}}`)
	if status != http.StatusOK {
		t.Fatalf("switch-and-continue = %d %s", status, body)
	}
	if svc.req.ExpectedTurnID != "turn-a" || svc.req.IdempotencyKey != "k1" || svc.req.ConfigOptions["model"].Select != "claude-opus-4-6" {
		t.Fatalf("service request = %+v", svc.req)
	}
	if !bytes.Contains(body, []byte(`"outcome":"switched_and_continued"`)) || !bytes.Contains(body, []byte(`"preservedQueuedCount":2`)) || !bytes.Contains(body, []byte(`"turnId":"turn-cont"`)) {
		t.Fatalf("response body = %s", body)
	}

	svc.err = &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalPendingInteraction, Detail: "answer approval first"}
	status, body = providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/conversation/switch-and-continue", `{"expectedTurnId":"turn-a","idempotencyKey":"k2","model":"claude-opus-4-6"}`)
	if status != http.StatusConflict || !bytes.Contains(body, []byte("PROVIDER_SWITCH_pending_interaction")) {
		t.Fatalf("pending interaction = %d %s", status, body)
	}
}

type usageLimitedChatService struct {
	*fakeConversationService
	limited bool
}

func (s usageLimitedChatService) UsageLimitedTurn(context.Context, domain.SessionID) (domain.ConversationTurn, error) {
	if !s.limited {
		return domain.ConversationTurn{}, chatsvc.ErrNoUsageLimitedTurn
	}
	return domain.ConversationTurn{ID: "turn-limited"}, nil
}

func (s usageLimitedChatService) ResumeUsageLimitedTurn(ctx context.Context, id domain.SessionID, want chatsvc.UsageLimitResume) (domain.ConversationTurn, error) {
	if want == (chatsvc.UsageLimitResume{TurnID: "turn-1", AccountID: "acct-b", Harness: domain.HarnessCodex}) {
		return domain.ConversationTurn{}, chatsvc.ErrResumeMoved
	}
	return s.UsageLimitedTurn(ctx, id)
}

func (s usageLimitedChatService) ResumeWithPicks(_ context.Context, _ domain.SessionID, request domain.ProviderSwitchRequest, _ []string) (domain.ProviderSwitchResult, bool, error) {
	if request.TargetHarness != domain.HarnessClaudeCode {
		return domain.ProviderSwitchResult{}, false, nil
	}
	if request.Model == "taken" {
		return domain.ProviderSwitchResult{}, true, chatsvc.ErrNoUsageLimitedTurn
	}
	return domain.ProviderSwitchResult{SettingsUpdated: true}, true, nil
}

func (s usageLimitedChatService) ResumeOnAgent(_ context.Context, _ domain.SessionID, request domain.ProviderSwitchRequest) (chatsvc.ProviderSwitchSendResult, error) {
	s.switchRequest = request
	switch request.Model {
	case "taken":
		return chatsvc.ProviderSwitchSendResult{}, chatsvc.ErrNoUsageLimitedTurn
	case "unsent":
		return chatsvc.ProviderSwitchSendResult{Switched: true}, chatsvc.ErrResumeQueued
	case "unclear":
		return chatsvc.ProviderSwitchSendResult{Switched: true}, errors.New("bind turn: disk full")
	}
	return chatsvc.ProviderSwitchSendResult{Switched: true, Turn: domain.ConversationTurn{ID: "turn-retry", State: domain.TurnStateRunning}}, nil
}

func TestProviderSwitchResumesTheUsageLimitedRequest(t *testing.T) {
	for _, tc := range []struct {
		body    string
		limited bool
		status  int
	}{
		{`{"targetHarness":"codex","idempotencyKey":"k1","resumeUsageLimit":true}`, true, http.StatusOK},
		{`{"targetHarness":"codex","idempotencyKey":"k1","resumeUsageLimit":true,"message":{"text":"Mind the schema.","clientMessageId":"m1"}}`, true, http.StatusBadRequest},
		{`{"targetHarness":"codex","idempotencyKey":"k1","resumeUsageLimit":true}`, false, http.StatusBadRequest},
		{`{"targetHarness":"codex","idempotencyKey":"k1","resumeUsageLimit":true,"force":true}`, true, http.StatusBadRequest},
	} {
		svc := usageLimitedChatService{&fakeConversationService{}, tc.limited}
		status, body := providerSwitchRouteRequest(t, svc, http.MethodPost, "/sessions/p1-1/provider-switch", tc.body)
		resumed := ""
		if tc.status == http.StatusOK {
			resumed = "turn-limited"
		}
		if status != tc.status || svc.sent.Text != "" || svc.switchRequest.ResumeTurnID != resumed {
			t.Errorf("%s = %d %s, sent %q, request %+v", tc.body, status, body, svc.sent.Text, svc.switchRequest)
		}
	}
	for model, want := range map[string]struct {
		status   int
		code     string
		switched string
	}{
		"taken":   {http.StatusConflict, "CHAT_USAGE_LIMIT_NOT_HELD", ""},
		"unsent":  {http.StatusConflict, "CHAT_RESUME_QUEUED", "1"},
		"unclear": {http.StatusInternalServerError, "INTERNAL", "1"},
	} {
		body := `{"targetHarness":"codex","idempotencyKey":"k1","resumeUsageLimit":true,"model":"` + model + `"}`
		recorder := serveConversations(usageLimitedChatService{&fakeConversationService{}, true}, httptest.NewRequest(http.MethodPost, "/sessions/p1-1/provider-switch", strings.NewReader(body)))
		if recorder.Code != want.status || !strings.Contains(recorder.Body.String(), want.code) || recorder.Header().Get("X-AO-Provider-Switched") != want.switched {
			t.Errorf("%s = %d %s, switched %q", model, recorder.Code, recorder.Body, recorder.Header().Get("X-AO-Provider-Switched"))
		}
	}
	same := usageLimitedChatService{&fakeConversationService{}, true}
	status, body := providerSwitchRouteRequest(t, same, http.MethodPost, "/sessions/p1-1/provider-switch", `{"targetHarness":"claude-code","idempotencyKey":"k1","model":"opus","resumeUsageLimit":true}`)
	if status != http.StatusOK || !bytes.Contains(body, []byte(`"settingsUpdated":true,"resumed":true`)) || same.sent.Text != "" {
		t.Errorf("same agent = %d %s, sent %q", status, body, same.sent.Text)
	}
	status, body = providerSwitchRouteRequest(t, same, http.MethodPost, "/sessions/p1-1/provider-switch", `{"targetHarness":"claude-code","idempotencyKey":"k1","model":"taken","resumeUsageLimit":true}`)
	if status != http.StatusConflict || !bytes.Contains(body, []byte("CHAT_USAGE_LIMIT_NOT_HELD")) {
		t.Errorf("same agent, resumed meanwhile = %d %s", status, body)
	}
	status, body = providerSwitchRouteRequest(t, usageLimitedChatService{&fakeConversationService{}, false}, http.MethodPost, "/sessions/p1-1/conversation/usage-limit/resume", "")
	if status != http.StatusConflict || !bytes.Contains(body, []byte("CHAT_USAGE_LIMIT_NOT_HELD")) {
		t.Errorf("resume with nothing limited = %d %s", status, body)
	}
	moved := `{"turnId":"turn-1","accountId":"acct-b","harness":"codex"}`
	status, body = providerSwitchRouteRequest(t, same, http.MethodPost, "/sessions/p1-1/conversation/usage-limit/resume", moved)
	if status != http.StatusConflict || !bytes.Contains(body, []byte("CHAT_RESUME_MOVED")) {
		t.Errorf("resume after a later move = %d %s", status, body)
	}
	for body, want := range map[string]int{"": http.StatusAccepted, "{}": http.StatusAccepted, "{": http.StatusBadRequest} {
		if status, _ := providerSwitchRouteRequest(t, same, http.MethodPost, "/sessions/p1-1/conversation/usage-limit/resume", body); status != want {
			t.Errorf("resume with body %q = %d, want %d", body, status, want)
		}
	}
}
