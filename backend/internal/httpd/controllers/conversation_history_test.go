package controllers_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// The wire contract for the history operations.
//
// The point of every case below is that an ordinary refusal is a typed conflict a
// client can act on, never a 500: "this agent cannot undo" and "stop the agent first"
// are different instructions, and a generic internal error is neither.

type fakeChatService struct {
	discarded     int
	title         string
	rollback      error
	preview       chatsvc.RollbackPreview
	setTitle      error
	edit          chatsvc.EditMessageResult
	editErr       error
	activate      string
	activateErr   error
	retryTurn     domain.ConversationTurn
	retryErr      error
	autoResumeErr error
	gotAutoResume *bool
	snapshot      chatsvc.Snapshot

	gotTurnID      string
	gotFilePlanID  string
	gotTitle       string
	gotEditTurnID  string
	gotEditMessage ports.ChatUserMessage
	gotBranchID    string
}

func (f *fakeChatService) EditMessage(_ context.Context, _ domain.SessionID, turnID string, message ports.ChatUserMessage) (chatsvc.EditMessageResult, error) {
	f.gotEditTurnID = turnID
	f.gotEditMessage = message
	return f.edit, f.editErr
}

func (f *fakeChatService) ActivateBranch(_ context.Context, _ domain.SessionID, branchID string) (string, error) {
	f.gotBranchID = branchID
	return f.activate, f.activateErr
}

func (f *fakeChatService) Snapshot(context.Context, domain.SessionID) (chatsvc.Snapshot, error) {
	return f.snapshot, nil
}

func (f *fakeChatService) Send(context.Context, domain.SessionID, ports.ChatUserMessage) (domain.ConversationTurn, error) {
	return domain.ConversationTurn{}, nil
}

func (f *fakeChatService) Resolve(context.Context, domain.SessionID, string, ports.ChatDecision) error {
	return nil
}

func (f *fakeChatService) ResolveInput(context.Context, domain.SessionID, string, ports.ChatInputResponse) error {
	return nil
}

func (f *fakeChatService) Interrupt(context.Context, domain.SessionID) error { return nil }

func (f *fakeChatService) Models(context.Context, domain.SessionID) ([]ports.ChatModel, domain.ConversationSettings, error) {
	return nil, domain.ConversationSettings{}, nil
}

func (f *fakeChatService) ConfigOptions(context.Context, domain.SessionID) ([]ports.ChatConfigOption, error) {
	return nil, nil
}

func (f *fakeChatService) SetConfigOption(context.Context, domain.SessionID, string, ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	return nil, nil
}

func (f *fakeChatService) SetTurnSettings(context.Context, domain.SessionID, domain.ConversationSettings) (domain.ConversationSettings, error) {
	return domain.ConversationSettings{}, nil
}

func (f *fakeChatService) Rollback(_ context.Context, _ domain.SessionID, turnID, filePlanID string) (int, error) {
	f.gotTurnID = turnID
	f.gotFilePlanID = filePlanID
	if f.rollback != nil {
		return 0, f.rollback
	}
	return f.discarded, nil
}

func (f *fakeChatService) RollbackPreview(_ context.Context, _ domain.SessionID, turnID string) (chatsvc.RollbackPreview, error) {
	f.gotTurnID = turnID
	return f.preview, f.rollback
}

func (f *fakeChatService) RetryTurn(_ context.Context, _ domain.SessionID, turnID string) (domain.ConversationTurn, error) {
	f.gotTurnID = turnID
	if f.retryErr != nil {
		return domain.ConversationTurn{}, f.retryErr
	}
	return f.retryTurn, nil
}

func (f *fakeChatService) SetTurnAutoResume(_ context.Context, _ domain.SessionID, turnID string, enabled bool) error {
	f.gotTurnID = turnID
	f.gotAutoResume = &enabled
	return f.autoResumeErr
}

func TestSetTurnAutoResumeRoute(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
		enabled    *bool
		err        error
	}{
		{"enable", `{"enabled":true}`, http.StatusNoContent, boolPointer(true), nil},
		{"cancel", `{"enabled":false}`, http.StatusNoContent, boolPointer(false), nil},
		{"missing", `{}`, http.StatusBadRequest, nil, nil},
		{"null", `{"enabled":null}`, http.StatusBadRequest, nil, nil},
		{"wrong type", `{"enabled":"yes"}`, http.StatusBadRequest, nil, nil},
		{"unknown reset", `{"enabled":true}`, http.StatusConflict, boolPointer(true), chatsvc.ErrUsageLimitResetUnknown},
		{"superseded", `{"enabled":true}`, http.StatusConflict, boolPointer(true), chatsvc.ErrUsageLimitAutoResumeInvalid},
		{"account changed", `{"enabled":true}`, http.StatusConflict, boolPointer(true), ports.ErrAgentAccountChanged},
		{"wrong turn", `{"enabled":true}`, http.StatusNotFound, boolPointer(true), domain.ErrNoConversationTurn},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &fakeChatService{autoResumeErr: tc.err}
			srv := newChatTestServer(t, svc)
			body, status, _ := doRequest(t, srv, http.MethodPatch, "/api/v1/sessions/ao-1/conversation/turns/turn-7/auto-resume", tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d: %s", status, tc.status, body)
			}
			if (svc.gotAutoResume == nil) != (tc.enabled == nil) || (tc.enabled != nil && *svc.gotAutoResume != *tc.enabled) {
				t.Fatalf("auto-resume = %v, want %v", svc.gotAutoResume, tc.enabled)
			}
			if tc.enabled != nil && svc.gotTurnID != "turn-7" {
				t.Fatalf("turn = %q", svc.gotTurnID)
			}
		})
	}
}

func boolPointer(value bool) *bool { return &value }

func TestConversationUsageLimitWireProjection(t *testing.T) {
	reset := time.Date(2026, 10, 14, 16, 50, 0, 0, time.UTC)
	svc := &fakeChatService{snapshot: chatsvc.Snapshot{Turns: []domain.ConversationTurn{{
		ID: "limited", State: domain.TurnStateFailed,
		UsageLimit: &domain.ConversationUsageLimit{ResetsAt: &reset, AutoResume: true, ResumeError: "Auto-resume stopped"},
	}}}}
	srv := newChatTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/conversation", "")
	if status != http.StatusOK {
		t.Fatalf("status %d: %s", status, body)
	}
	var payload struct {
		Turns []struct {
			UsageLimit struct {
				ResetsAt    string `json:"resetsAt"`
				AutoResume  bool   `json:"autoResume"`
				ResumeError string `json:"resumeError"`
			} `json:"usageLimit"`
		} `json:"turns"`
	}
	mustJSON(t, body, &payload)
	if len(payload.Turns) != 1 || payload.Turns[0].UsageLimit.ResetsAt != "2026-10-14T16:50:00Z" || !payload.Turns[0].UsageLimit.AutoResume || payload.Turns[0].UsageLimit.ResumeError != "Auto-resume stopped" {
		t.Fatalf("projection = %+v", payload)
	}
}

// Compaction belongs to a sibling slice; this fake only has to satisfy the
// controller's interface so the history routes can be exercised.
func (f *fakeChatService) Compact(context.Context, domain.SessionID) (ports.ChatCompactionResult, error) {
	return ports.ChatCompactionResult{}, nil
}

func (f *fakeChatService) ReloadMCPServers(
	context.Context,
	domain.SessionID,
) ([]domain.ConversationMCPServer, error) {
	return nil, nil
}

func (f *fakeChatService) SignInMCPServer(context.Context, domain.SessionID, string) (chatsvc.MCPSignIn, error) {
	return chatsvc.MCPSignIn{}, nil
}

func (f *fakeChatService) SetMCPServerEnabled(context.Context, domain.SessionID, string, bool) error {
	return nil
}

func (f *fakeChatService) FinishMCPSignIn(context.Context, domain.SessionID, string, string) error {
	return nil
}

func (f *fakeChatService) SwitchProviderReport(context.Context, domain.SessionID, domain.ProviderSwitchRequest) (domain.ProviderSwitchResult, error) {
	return domain.ProviderSwitchResult{}, nil
}

func (f *fakeChatService) SwitchProviderAndSend(context.Context, domain.SessionID, domain.ProviderSwitchRequest, ports.ChatUserMessage) (chatsvc.ProviderSwitchSendResult, error) {
	return chatsvc.ProviderSwitchSendResult{Switched: true}, nil
}

func (f *fakeChatService) SessionHistory(context.Context, domain.SessionID, int, int) ([]domain.HandoffTurn, int, error) {
	return nil, 0, nil
}

func (f *fakeChatService) SetTitle(_ context.Context, _ domain.SessionID, title string) (string, error) {
	f.gotTitle = title
	if f.setTitle != nil {
		return "", f.setTitle
	}
	return f.title, nil
}

// Skills is not what these tests exercise; present so the fake satisfies the
// controller's interface.
func (f *fakeChatService) Skills(context.Context, domain.SessionID) ([]ports.ChatSkill, error) {
	return nil, nil
}

func newChatTestServer(t *testing.T, svc *fakeChatService) *httptest.Server {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{}, log, nil, httpd.APIDeps{Conversations: svc}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv
}

func TestRollbackRouteReportsWhatWasDiscarded(t *testing.T) {
	svc := &fakeChatService{discarded: 3}
	srv := newChatTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "POST",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", status, body)
	}
	if svc.gotTurnID != "turn-7" {
		t.Errorf("turn id = %q, want turn-7", svc.gotTurnID)
	}
	// Mobile and older desktops post no body and tell their users files stay put.
	if svc.gotFilePlanID != "" {
		t.Error("a rollback without a body restored files")
	}
	var got struct {
		TurnsDiscarded int `json:"turnsDiscarded"`
	}
	mustJSON(t, body, &got)
	if got.TurnsDiscarded != 3 {
		t.Errorf("turnsDiscarded = %d, want 3", got.TurnsDiscarded)
	}
}

func TestRollbackRouteRestoresFilesOnlyWhenAsked(t *testing.T) {
	svc := &fakeChatService{discarded: 1}
	srv := newChatTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", `{"restoreFiles":true,"planId":"plan-1"}`)
	if status != http.StatusOK || svc.gotFilePlanID != "plan-1" {
		t.Fatalf("status = %d, plan = %q; want 200 restoring plan-1; body=%s", status, svc.gotFilePlanID, body)
	}

	// A plan id alone does not ask for files back.
	svc.gotFilePlanID = ""
	body, status, _ = doRequest(t, srv, "POST",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", `{"planId":"plan-1"}`)
	if status != http.StatusOK || svc.gotFilePlanID != "" {
		t.Fatalf("status = %d, plan = %q; want 200 without files; body=%s", status, svc.gotFilePlanID, body)
	}

	// Files are restored only against a list the user was shown.
	body, status, _ = doRequest(t, srv, "POST",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", `{"restoreFiles":true}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "CHAT_ROLLBACK_PLAN_REQUIRED")

	body, status, _ = doRequest(t, srv, "POST",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", `{"restoreFiles":`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_BODY")
}

func TestRollbackPreviewRouteListsEveryFile(t *testing.T) {
	changes := []filesnapshot.Change{
		{Path: "a.go", Kind: filesnapshot.ChangeReverted},
		{Path: "gone.go", Kind: filesnapshot.ChangeRestored},
	}
	for i := len(changes); i < 201; i++ {
		changes = append(changes, filesnapshot.Change{Path: fmt.Sprintf("gen/%03d.txt", i), Kind: filesnapshot.ChangeRemoved})
	}
	svc := &fakeChatService{preview: chatsvc.RollbackPreview{Changes: changes, CommitsSince: 2, PlanID: "plan-1"}}
	srv := newChatTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "GET",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", "")
	assertJSON(t, headers)
	if status != http.StatusOK || svc.gotTurnID != "turn-7" {
		t.Fatalf("status = %d, turn = %q; want 200 for turn-7; body=%s", status, svc.gotTurnID, body)
	}
	var got controllers.RollbackPreviewResponse
	mustJSON(t, body, &got)
	if !got.FilesRestorable || got.Reason != "" || got.TotalFiles != 201 || len(got.Files) != 201 || got.CommitsSince != 2 || got.PlanID != "plan-1" {
		t.Fatalf("preview = restorable %v, reason %q, %d of %d files, %d commits, plan %q; want restorable, 201 of 201, 2 commits, plan-1",
			got.FilesRestorable, got.Reason, len(got.Files), got.TotalFiles, got.CommitsSince, got.PlanID)
	}
	if got.Files[0] != (controllers.RollbackFileChange{Path: "a.go", Change: "reverted"}) ||
		got.Files[1] != (controllers.RollbackFileChange{Path: "gone.go", Change: "restored"}) ||
		got.Files[200].Change != "removed" {
		t.Fatalf("files = %+v ... %+v, want the service's order and kinds", got.Files[:2], got.Files[200])
	}
}

func TestRollbackPreviewRouteSaysWhyFilesCannotBeRestored(t *testing.T) {
	svc := &fakeChatService{preview: chatsvc.RollbackPreview{Unavailable: "the workspace is not a git repository"}}
	srv := newChatTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET",
		"/api/v1/sessions/ao-1/conversation/turns/turn-7/rollback", "")
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", status, body)
	}
	var got controllers.RollbackPreviewResponse
	mustJSON(t, body, &got)
	if got.FilesRestorable || got.Reason != "the workspace is not a git repository" || got.Files == nil || len(got.Files) != 0 {
		t.Fatalf("preview = %+v, want not restorable with the reason and an empty file list", got)
	}
}

func TestRetryTurnRouteDispatchesANewTurn(t *testing.T) {
	svc := &fakeChatService{retryTurn: domain.ConversationTurn{
		ID: "turn-retry", ProviderTurnID: "provider-retry", State: domain.TurnStateRunning,
	}}
	srv := newChatTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/conversation/turns/turn-failed/retry", "")
	assertJSON(t, headers)
	if status != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", status, body)
	}
	if svc.gotTurnID != "turn-failed" {
		t.Fatalf("turn id = %q, want turn-failed", svc.gotTurnID)
	}
	var got struct {
		TurnID         string           `json:"turnId"`
		ProviderTurnID string           `json:"providerTurnId"`
		State          domain.TurnState `json:"state"`
	}
	mustJSON(t, body, &got)
	if got.TurnID != "turn-retry" || got.ProviderTurnID != "provider-retry" || got.State != domain.TurnStateRunning {
		t.Fatalf("response = %+v", got)
	}
}

func TestRetryTurnRouteReturnsAnExistingRecoveredAttempt(t *testing.T) {
	svc := &fakeChatService{retryTurn: domain.ConversationTurn{
		ID: "turn-retry", ProviderTurnID: "provider-retry", State: domain.TurnStateRecovered,
	}}
	srv := newChatTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/conversation/turns/turn-failed/retry", "")
	assertJSON(t, headers)
	if status != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", status, body)
	}
	var got struct {
		TurnID string           `json:"turnId"`
		State  domain.TurnState `json:"state"`
	}
	mustJSON(t, body, &got)
	if got.TurnID != "turn-retry" || got.State != domain.TurnStateRecovered {
		t.Fatalf("response = %+v, want recovered replay", got)
	}
}

func TestRetryTurnRouteRefusalsAreTyped(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"not retryable", chatsvc.ErrTurnNotRetryable, http.StatusConflict, "CHAT_RETRY_NOT_RETRYABLE"},
		{"delivery uncertain", chatsvc.ErrRetryDeliveryUncertain, http.StatusConflict, "CHAT_RETRY_DELIVERY_UNCERTAIN"},
		{"stale branch", chatsvc.ErrRetryStaleBranch, http.StatusConflict, "CHAT_RETRY_STALE_BRANCH"},
		{"invalid content", chatsvc.ErrRetryContentInvalid, http.StatusBadRequest, "CHAT_RETRY_CONTENT_INVALID"},
		{"unsupported content", chatsvc.ErrRetryUnsupported, http.StatusConflict, "CHAT_RETRY_UNSUPPORTED"},
		{"busy", chatsvc.ErrTurnRunning, http.StatusConflict, "CHAT_RETRY_BUSY"},
		{"missing turn", domain.ErrNoConversationTurn, http.StatusNotFound, "CHAT_RETRY_TURN_NOT_FOUND"},
		{"resume during transition", &chatsvc.RetryResumeError{Cause: sessionmanager.ErrInterfaceTransitionInProgress}, http.StatusConflict, "INTERFACE_TRANSITION_IN_PROGRESS"},
		{"resume during transfer", &chatsvc.RetryResumeError{Cause: sessionmanager.ErrTransferPending}, http.StatusConflict, "TRANSFER_PENDING"},
		{"resume after move", &chatsvc.RetryResumeError{Cause: sessionmanager.ErrSessionMovedToHost}, http.StatusConflict, "SESSION_MOVED"},
		{"resume with incomplete handle", &chatsvc.RetryResumeError{Cause: sessionmanager.ErrIncompleteHandle}, http.StatusConflict, "SESSION_INCOMPLETE_HANDLE"},
		{"resume ownership inconclusive", &chatsvc.RetryResumeError{Cause: fmt.Errorf("%w: %w", ports.ErrChatRecoveryInconclusive, context.DeadlineExceeded)}, http.StatusConflict, "CHAT_RECOVERY_INCONCLUSIVE"},
		{"resume launch failed", &chatsvc.RetryResumeError{Cause: &sessionmanager.RelaunchError{Step: "launch", Err: fmt.Errorf("start failed")}}, http.StatusConflict, "AGENT_RESUME_FAILED"},
		{"resume requires sign-in", &chatsvc.RetryResumeError{Cause: ports.ErrChatAuthRequired}, http.StatusConflict, "CHAT_AUTH_REQUIRED"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := newChatTestServer(t, &fakeChatService{retryErr: tc.err})
			body, status, headers := doRequest(t, srv, http.MethodPost,
				"/api/v1/sessions/ao-1/conversation/turns/turn-failed/retry", "")
			assertJSON(t, headers)
			assertErrorCode(t, body, status, tc.wantStatus, tc.wantCode)
		})
	}
}

func TestEditConversationRouteAcceptsReplacement(t *testing.T) {
	svc := &fakeChatService{edit: chatsvc.EditMessageResult{
		SourceBranchID: "branch-root", ActiveBranchID: "branch-child",
		Turn: domain.ConversationTurn{ID: "turn-edited", ProviderTurnID: "provider-edited", State: domain.TurnStateRunning},
	}}
	srv := newChatTestServer(t, svc)
	body, status, headers := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/conversation/turns/turn-2/edit",
		`{"text":"edited prompt","clientMessageId":"edit-1"}`)
	assertJSON(t, headers)
	if status != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", status, body)
	}
	if svc.gotEditTurnID != "turn-2" || svc.gotEditMessage.Text != "edited prompt" || svc.gotEditMessage.ClientMessageID != "edit-1" {
		t.Fatalf("edit call = turn %q message %#v", svc.gotEditTurnID, svc.gotEditMessage)
	}
	var got struct {
		SourceBranchID string `json:"sourceBranchId"`
		ActiveBranchID string `json:"activeBranchId"`
		TurnID         string `json:"turnId"`
	}
	mustJSON(t, body, &got)
	if got.SourceBranchID != "branch-root" || got.ActiveBranchID != "branch-child" || got.TurnID != "turn-edited" {
		t.Fatalf("response = %+v", got)
	}
}

func TestEditConversationRouteRefusalsUseEditCodes(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"blank", nil, http.StatusBadRequest, "CHAT_EDIT_TURN_INVALID"},
		{"unsupported", chatsvc.ErrForkUnsupported, http.StatusConflict, "CHAT_EDIT_UNSUPPORTED"},
		{"busy", chatsvc.ErrTurnRunning, http.StatusConflict, "CHAT_EDIT_BUSY"},
		{"ambiguous provider delivery", fmt.Errorf("%w: send turn: provider unavailable", chatsvc.ErrEditDeliveryUncertain), http.StatusConflict, "CHAT_EDIT_UNCERTAIN"},
		{"idempotency conflict", chatsvc.ErrEditIdempotencyConflict, http.StatusConflict, "CHAT_EDIT_IDEMPOTENCY_CONFLICT"},
		{"legacy durable rejection", chatsvc.ErrEditDeliveryRejected, http.StatusConflict, "CHAT_EDIT_REJECTED"},
		{"provider refused", chatsvc.ErrProviderRefused, http.StatusConflict, "CHAT_PROVIDER_REFUSED"},
		{"missing turn", fmt.Errorf("%w: %w", chatsvc.ErrEditTurnInvalid, domain.ErrNoConversationTurn), http.StatusNotFound, "CHAT_EDIT_TURN_INVALID"},
		{"invalid stored content", chatsvc.ErrEditTurnInvalid, http.StatusBadRequest, "CHAT_EDIT_TURN_INVALID"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := &fakeChatService{editErr: tc.err}
			srv := newChatTestServer(t, svc)
			request := `{"text":"edited"}`
			if tc.name == "blank" {
				request = `{"text":"   "}`
			}
			body, status, _ := doRequest(t, srv, http.MethodPost,
				"/api/v1/sessions/ao-1/conversation/turns/turn-2/edit", request)
			assertErrorCode(t, body, status, tc.wantStatus, tc.wantCode)
		})
	}
}

func TestActivateConversationBranchRouteResumesWithoutBody(t *testing.T) {
	svc := &fakeChatService{activate: "branch-root"}
	srv := newChatTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/conversation/branches/branch-root/activate", "")
	if status != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", status, body)
	}
	if svc.gotBranchID != "branch-root" {
		t.Fatalf("branch id = %q", svc.gotBranchID)
	}
}

func TestActivateConversationBranchRouteDecodesEscapedBranchID(t *testing.T) {
	svc := &fakeChatService{activate: "conversation-1:root"}
	srv := newChatTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/conversation/branches/conversation-1%3Aroot/activate", "")
	if status != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", status, body)
	}
	if svc.gotBranchID != "conversation-1:root" {
		t.Fatalf("branch id = %q, want decoded root id", svc.gotBranchID)
	}
}

func TestActivateConversationBranchRouteReportsMissingBranch(t *testing.T) {
	svc := &fakeChatService{activateErr: domain.ErrNoConversationBranch}
	srv := newChatTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/conversation/branches/missing/activate", "")
	assertErrorCode(t, body, status, http.StatusNotFound, "CHAT_BRANCH_NOT_FOUND")
}

func TestActivateConversationBranchRouteReportsConflicts(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code string
	}{
		{chatsvc.ErrBranchProviderMismatch, "CHAT_BRANCH_PROVIDER_MISMATCH"},
		{fmt.Errorf("resume conversation branch: %w", ports.ErrSessionOpenElsewhere), "SESSION_OPEN_ELSEWHERE"},
		{fmt.Errorf("resume conversation branch: %w", ports.ErrChatResumeFailed), "CHAT_RESUME_FAILED"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			srv := newChatTestServer(t, &fakeChatService{activateErr: tc.err})
			body, status, _ := doRequest(t, srv, http.MethodPost,
				"/api/v1/sessions/ao-1/conversation/branches/source-agent-branch/activate", "")
			assertErrorCode(t, body, status, http.StatusConflict, tc.code)
		})
	}
}

// Every refusal maps to a stable code and a status the client can branch on. A 500
// anywhere in this table would mean AO reported its own bug for someone else's
// ordinary situation.
func TestConversationHistoryRefusalsAreTypedNeverInternalErrors(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"turn running", chatsvc.ErrTurnRunning, http.StatusConflict, "CHAT_TURN_RUNNING"},
		{"unknown turn", fmt.Errorf("look up: %w", domain.ErrNoConversationTurn), http.StatusNotFound, "CHAT_TURN_NOT_FOUND"},
		{"never dispatched", chatsvc.ErrTurnNotRollbackable, http.StatusConflict, "CHAT_TURN_NOT_ROLLBACKABLE"},
		{"previous agent provider", chatsvc.ErrTurnProviderMismatch, http.StatusConflict, "CHAT_TURN_PROVIDER_MISMATCH"},
		{"unsupported", chatsvc.ErrRollbackUnsupported, http.StatusConflict, "CHAT_ROLLBACK_UNSUPPORTED"},
		{"files not restorable", fmt.Errorf("%w: no snapshot", chatsvc.ErrFilesNotRestorable), http.StatusConflict, "CHAT_ROLLBACK_FILES_UNAVAILABLE"},
		{"files changed since the preview", chatsvc.ErrFilesChanged, http.StatusConflict, "CHAT_ROLLBACK_FILES_CHANGED"},
		{"rollback across a reordered queue", fmt.Errorf("roll back: %w", chatsvc.ErrRollbackOutOfOrder), http.StatusConflict, "CHAT_ROLLBACK_OUT_OF_ORDER"},
		{"provider refused", fmt.Errorf("%w: no", chatsvc.ErrProviderRefused), http.StatusConflict, "CHAT_PROVIDER_REFUSED"},
		// A steer into a lost session is a refusal too, but the client needs the
		// resume guidance rather than "the conversation is fine".
		{"refusal for a lost provider session", fmt.Errorf("%w: %w", chatsvc.ErrProviderRefused,
			fmt.Errorf("%w: Session not found", ports.ErrChatProviderSessionLost)), http.StatusConflict, "CHAT_PROVIDER_SESSION_LOST"},
		{"diverged rollback", fmt.Errorf("roll back: %w", ports.ErrChatRollbackDiverged), http.StatusConflict, "CHAT_ROLLBACK_DIVERGED"},
		{"unconfirmed rollback", fmt.Errorf("roll back: %w", ports.ErrChatRollbackUnconfirmed), http.StatusConflict, "CHAT_ROLLBACK_UNCONFIRMED"},
		// A prompt refused while a rollback is unsettled needs the way out.
		{"refusal for an unsettled rollback", fmt.Errorf("%w: %w", chatsvc.ErrProviderRefused,
			ports.ErrChatRollbackUnconfirmed), http.StatusConflict, "CHAT_ROLLBACK_UNCONFIRMED"},
		{"no controller", chatsvc.ErrNoController, http.StatusConflict, "CHAT_CONTROLLER_NOT_READY"},
		{"stopped before queue append", chatsvc.ErrNotProvisioning, http.StatusConflict, "CHAT_CONTROLLER_NOT_READY"},
		{"tui session", chatsvc.ErrNotChatMode, http.StatusConflict, "SESSION_MODE_MISMATCH"},
		{"missing session", ports.ErrSessionNotFound, http.StatusNotFound, "SESSION_NOT_FOUND"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := newChatTestServer(t, &fakeChatService{rollback: tc.err})
			body, status, headers := doRequest(t, srv, "POST",
				"/api/v1/sessions/ao-1/conversation/turns/turn-1/rollback", "")
			assertJSON(t, headers)
			assertErrorCode(t, body, status, tc.wantStatus, tc.wantCode)
		})
	}
}

// 202, not 200: the provider confirms the name and then reports it back, and that
// report is what moves the session label. Claiming 200 would promise a change that
// has not happened.
func TestSetTitleRouteAcceptsAndEchoesTheNormalizedTitle(t *testing.T) {
	svc := &fakeChatService{title: "Fix OAuth Return URL Loss"}
	srv := newChatTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "PUT",
		"/api/v1/sessions/ao-1/conversation/title",
		`{"title":"## Fix OAuth Return URL Loss."}`)
	assertJSON(t, headers)
	if status != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", status, body)
	}
	if svc.gotTitle != "## Fix OAuth Return URL Loss." {
		t.Errorf("service received %q, want the raw title (the service normalizes)", svc.gotTitle)
	}
	var got struct {
		Title string `json:"title"`
	}
	mustJSON(t, body, &got)
	if got.Title != "Fix OAuth Return URL Loss" {
		t.Errorf("title = %q, want the normalized form", got.Title)
	}
}

func TestSetTitleRouteRefusesABlankTitle(t *testing.T) {
	srv := newChatTestServer(t, &fakeChatService{setTitle: chatsvc.ErrTitleRequired})
	body, status, headers := doRequest(t, srv, "PUT",
		"/api/v1/sessions/ao-1/conversation/title", `{"title":"   "}`)
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusBadRequest, "CHAT_TITLE_REQUIRED")
}

func TestSetTitleRouteReportsAnUnsupportedProvider(t *testing.T) {
	srv := newChatTestServer(t, &fakeChatService{setTitle: chatsvc.ErrRenameUnsupported})
	body, status, headers := doRequest(t, srv, "PUT",
		"/api/v1/sessions/ao-1/conversation/title", `{"title":"A Name"}`)
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusConflict, "CHAT_RENAME_UNSUPPORTED")
}

func TestSetTitleRouteRefusesTheProjectOrchestrator(t *testing.T) {
	srv := newChatTestServer(t, &fakeChatService{setTitle: chatsvc.ErrOrchestratorRename})
	body, status, headers := doRequest(t, srv, "PUT",
		"/api/v1/sessions/ao-1/conversation/title", `{"title":"A Name"}`)
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusBadRequest, "ORCHESTRATOR_RENAME_UNSUPPORTED")
}

// Without a chat driver wired the routes must say "not implemented" rather than
// panicking on a nil service.
func TestConversationHistoryRoutesStubWithoutAService(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{}, log, nil, httpd.APIDeps{}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	for _, tc := range []struct{ method, path, body string }{
		{"POST", "/api/v1/sessions/ao-1/conversation/turns/turn-1/rollback", ""},
		{"POST", "/api/v1/sessions/ao-1/conversation/turns/turn-1/retry", ""},
		{"PATCH", "/api/v1/sessions/ao-1/conversation/turns/turn-1/auto-resume", `{"enabled":true}`},
		{"PUT", "/api/v1/sessions/ao-1/conversation/title", `{"title":"A Name"}`},
	} {
		body, status, headers := doRequest(t, srv, tc.method, tc.path, tc.body)
		assertJSON(t, headers)
		assertErrorCode(t, body, status, http.StatusNotImplemented, "NOT_IMPLEMENTED")
	}
}

// A pending rollback names its turn, so a client that did not start it, or a
// reopened chat, can tell which turn to roll back again.
func TestPendingRollbackRefusalNamesItsTurn(t *testing.T) {
	err := &chatsvc.RollbackPendingError{
		TurnID: "turn-7", Text: "Remember the word\n  CHERRY",
		Err: fmt.Errorf("roll back: %w", ports.ErrChatRollbackUnconfirmed),
	}
	srv := newChatTestServer(t, &fakeChatService{rollback: err})
	body, status, headers := doRequest(t, srv, "POST",
		"/api/v1/sessions/ao-1/conversation/turns/turn-1/rollback", "")
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusConflict, "CHAT_ROLLBACK_UNCONFIRMED")
	var got struct {
		Message string         `json:"message"`
		Details map[string]any `json:"details"`
	}
	mustJSON(t, body, &got)
	if got.Details["turnId"] != "turn-7" {
		t.Fatalf("details = %v, want turnId turn-7; body=%s", got.Details, body)
	}
	if !strings.Contains(got.Message, "“Remember the word CHERRY”") {
		t.Fatalf("message = %q, want it to name the turn", got.Message)
	}
}
