package controllers_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func conversationTestServer(t *testing.T, service *fakeConversationService) *httptest.Server {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	server := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions: newFakeSessionService(), Conversations: service,
	}, httpd.ControlDeps{}))
	t.Cleanup(server.Close)
	return server
}

// The wire shape for streamed command output and turn diffs.
//
// Asserted through the real route rather than against the mapping helpers, so the
// JSON a client actually parses is what is checked.

type fakeConversationService struct {
	switchRequest     domain.ProviderSwitchRequest
	switchErr         error
	switchResult      domain.ProviderSwitchResult
	switchState       *domain.ProviderSwitchState
	history           []domain.HandoffTurn
	historyTotal      int
	historyOffset     int
	historyLimit      int
	historyErr        error
	viewID            string
	viewActive        bool
	viewSessionID     domain.SessionID
	viewCalls         int
	snapshot          chatsvc.Snapshot
	sendErr           error
	activateBranchErr error
	sendCtxErr        error
	switchCtxErr      error
	skills            []ports.ChatSkill
	skillErr          error
	configOptions     []ports.ChatConfigOption
	configErr         error
	setConfigID       string
	setConfigValue    ports.ChatConfigOptionValue
	mcpServers        []domain.ConversationMCPServer
	reloadErr         error
	signIn            chatsvc.MCPSignIn
	signInErr         error
	signInCalls       []string
	sent              ports.ChatUserMessage
	approvalRequestID string
	approvalDecision  ports.ChatDecision
	inputRequestID    string
	inputResponse     ports.ChatInputResponse
	reviewSnapshot    chatsvc.Snapshot
	reviewErr         error
	reviewID          string
	reviewBefore      int64
	reviewLimit       int64
	reviewOwner       domain.ConversationOwner
	reviewRequestID   string
	reviewInterrupted bool
}

func (f *fakeConversationService) SetChatView(_ context.Context, sessionID domain.SessionID, viewID string, active bool) error {
	f.viewSessionID = sessionID
	f.viewID = viewID
	f.viewActive = active
	f.viewCalls++
	return nil
}

func TestConversationAdvertisesVerifiedExcerpts(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	response, err := http.Get(server.URL + "/api/v1/sessions/p1-1/conversation")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	var body struct {
		SupportsExcerpts bool `json:"supportsExcerpts"`
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if !body.SupportsExcerpts {
		t.Fatal("daemon did not advertise verified excerpt support")
	}
}

func TestChatViewRouteValidatesAndForwardsLease(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	for _, tc := range []struct {
		body       string
		status     int
		code       string
		wantActive bool
	}{
		{body: `{"viewId":"","active":true}`, status: http.StatusBadRequest},
		{body: `{"viewId":"viewer-1"}`, status: http.StatusBadRequest, code: "CHAT_VIEW_ACTIVE_INVALID"},
		{body: `{"viewId":"viewer-1","active":null}`, status: http.StatusBadRequest, code: "CHAT_VIEW_ACTIVE_INVALID"},
		{body: `{"viewId":"viewer-1","active":true}`, status: http.StatusNoContent, wantActive: true},
		{body: `{"viewId":"viewer-1","active":false}`, status: http.StatusNoContent},
	} {
		resp, err := http.Post(server.URL+"/api/v1/sessions/p1-1/chat-view", "application/json", bytes.NewBufferString(tc.body))
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != tc.status {
			t.Fatalf("POST %s status = %d, want %d", tc.body, resp.StatusCode, tc.status)
		}
		if tc.code != "" && !bytes.Contains(body, []byte(`"code":"`+tc.code+`"`)) {
			t.Fatalf("POST %s body = %s, want code %s", tc.body, body, tc.code)
		}
		if tc.status == http.StatusNoContent && service.viewActive != tc.wantActive {
			t.Fatalf("POST %s active = %v, want %v", tc.body, service.viewActive, tc.wantActive)
		}
	}
	if service.viewCalls != 2 || service.viewSessionID != "p1-1" || service.viewID != "viewer-1" || service.viewActive {
		t.Fatalf("forwarded view = %+v", service)
	}
}

func (f *fakeConversationService) EditMessage(context.Context, domain.SessionID, string, ports.ChatUserMessage) (chatsvc.EditMessageResult, error) {
	return chatsvc.EditMessageResult{}, nil
}

func (f *fakeConversationService) ActivateBranch(context.Context, domain.SessionID, string) (string, error) {
	return "", f.activateBranchErr
}

func (f *fakeConversationService) Snapshot(context.Context, domain.SessionID) (chatsvc.Snapshot, error) {
	return f.snapshot, nil
}

func (f *fakeConversationService) Send(ctx context.Context, _ domain.SessionID, message ports.ChatUserMessage) (domain.ConversationTurn, error) {
	f.sent = message
	f.sendCtxErr = ctx.Err()
	return domain.ConversationTurn{ID: "turn-1", State: domain.TurnStateRunning}, f.sendErr
}

func (f *fakeConversationService) Resolve(_ context.Context, _ domain.SessionID, requestID string, decision ports.ChatDecision) error {
	f.approvalRequestID = requestID
	f.approvalDecision = decision
	return nil
}

func (f *fakeConversationService) ResolveInput(_ context.Context, _ domain.SessionID, requestID string, response ports.ChatInputResponse) error {
	f.inputRequestID = requestID
	f.inputResponse = response
	return nil
}

func (f *fakeConversationService) Interrupt(context.Context, domain.SessionID) error { return nil }

func (f *fakeConversationService) SnapshotPageForReview(_ context.Context, reviewID string, before, limit int64) (chatsvc.Snapshot, error) {
	f.reviewID, f.reviewBefore, f.reviewLimit = reviewID, before, limit
	return f.reviewSnapshot, f.reviewErr
}

func (f *fakeConversationService) SendForOwner(_ context.Context, owner domain.ConversationOwner, message ports.ChatUserMessage) (domain.ConversationTurn, error) {
	f.reviewOwner, f.sent = owner, message
	return domain.ConversationTurn{ID: "review-turn", State: domain.TurnStateRunning}, f.reviewErr
}

func (f *fakeConversationService) ResolveForOwner(_ context.Context, owner domain.ConversationOwner, requestID string, decision ports.ChatDecision) error {
	f.reviewOwner, f.reviewRequestID, f.approvalDecision = owner, requestID, decision
	return f.reviewErr
}

func (f *fakeConversationService) ResolveInputForOwner(_ context.Context, owner domain.ConversationOwner, requestID string, response ports.ChatInputResponse) error {
	f.reviewOwner, f.reviewRequestID, f.inputResponse = owner, requestID, response
	return f.reviewErr
}

func (f *fakeConversationService) InterruptForOwner(_ context.Context, owner domain.ConversationOwner) error {
	f.reviewOwner, f.reviewInterrupted = owner, true
	return f.reviewErr
}

func (f *fakeConversationService) ModelsForOwner(ctx context.Context, owner domain.ConversationOwner) ([]ports.ChatModel, domain.ConversationSettings, error) {
	f.reviewOwner = owner
	return f.Models(ctx, "")
}
func (f *fakeConversationService) SetTurnSettingsForOwner(_ context.Context, owner domain.ConversationOwner, settings domain.ConversationSettings) (domain.ConversationSettings, error) {
	f.reviewOwner = owner
	return settings, nil
}

func (f *fakeConversationService) Models(context.Context, domain.SessionID) ([]ports.ChatModel, domain.ConversationSettings, error) {
	return nil, domain.ConversationSettings{}, nil
}

func (f *fakeConversationService) ConfigOptions(context.Context, domain.SessionID) ([]ports.ChatConfigOption, error) {
	return f.configOptions, f.configErr
}

func (f *fakeConversationService) SetConfigOption(_ context.Context, _ domain.SessionID, id string, value ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	f.setConfigID = id
	f.setConfigValue = value
	return f.configOptions, f.configErr
}

func (f *fakeConversationService) SetTurnSettings(context.Context, domain.SessionID, domain.ConversationSettings) (domain.ConversationSettings, error) {
	return domain.ConversationSettings{}, nil
}

func (f *fakeConversationService) Compact(context.Context, domain.SessionID) (ports.ChatCompactionResult, error) {
	return ports.ChatCompactionResult{}, nil
}

// History operations belong to a sibling slice; stubbed so this fake satisfies the
// controller's interface without pretending to implement them.
func (f *fakeConversationService) Rollback(context.Context, domain.SessionID, string, string) (int, error) {
	return 0, nil
}

func (f *fakeConversationService) RollbackPreview(context.Context, domain.SessionID, string) (chatsvc.RollbackPreview, error) {
	return chatsvc.RollbackPreview{}, nil
}

func (f *fakeConversationService) RetryTurn(context.Context, domain.SessionID, string) (domain.ConversationTurn, error) {
	return domain.ConversationTurn{}, nil
}

func (f *fakeConversationService) SetTitle(context.Context, domain.SessionID, string) (string, error) {
	return "", nil
}

func (f *fakeConversationService) ReloadMCPServers(
	context.Context,
	domain.SessionID,
) ([]domain.ConversationMCPServer, error) {
	return f.mcpServers, f.reloadErr
}

func (f *fakeConversationService) SignInMCPServer(_ context.Context, _ domain.SessionID, name string) (chatsvc.MCPSignIn, error) {
	f.signInCalls = append(f.signInCalls, "start "+name)
	return f.signIn, f.signInErr
}

func (f *fakeConversationService) SetMCPServerEnabled(_ context.Context, _ domain.SessionID, name string, enabled bool) error {
	f.signInCalls = append(f.signInCalls, "enabled "+name+" "+strconv.FormatBool(enabled))
	return f.signInErr
}

func (f *fakeConversationService) FinishMCPSignIn(_ context.Context, _ domain.SessionID, name, address string) error {
	f.signInCalls = append(f.signInCalls, "finish "+name+" "+address)
	return f.signInErr
}

func (f *fakeConversationService) SwitchProviderReport(ctx context.Context, _ domain.SessionID, request domain.ProviderSwitchRequest) (domain.ProviderSwitchResult, error) {
	f.switchRequest = request
	f.switchCtxErr = ctx.Err()
	return f.switchResult, f.switchErr
}

// SwitchProviderAndSend is the service's: a retry after the switch went through finds the target active.
func (f *fakeConversationService) SwitchProviderAndSend(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, message ports.ChatUserMessage) (chatsvc.ProviderSwitchSendResult, error) {
	if _, err := f.SwitchProviderReport(ctx, id, request); err != nil && !errors.Is(err, domain.ErrProviderAlreadyActive) {
		return chatsvc.ProviderSwitchSendResult{}, err
	}
	turn, err := f.Send(ctx, id, message)
	return chatsvc.ProviderSwitchSendResult{Turn: turn, Switched: true, State: f.switchState}, err
}

func (f *fakeConversationService) SessionHistory(_ context.Context, _ domain.SessionID, offset, limit int) ([]domain.HandoffTurn, int, error) {
	f.historyOffset, f.historyLimit = offset, limit
	return f.history, f.historyTotal, f.historyErr
}

func (f *fakeConversationService) Skills(context.Context, domain.SessionID) ([]ports.ChatSkill, error) {
	return f.skills, f.skillErr
}

// conversationSnapshotBody fetches the snapshot route and decodes it loosely, the
// way a client sees it.
func conversationSnapshotBody(t *testing.T, snapshot chatsvc.Snapshot) map[string]any {
	t.Helper()
	return conversationSnapshotBodyQuery(t, snapshot, "")
}

func conversationSnapshotBodyQuery(t *testing.T, snapshot chatsvc.Snapshot, query string) map[string]any {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions:      newFakeSessionService(),
		Conversations: &fakeConversationService{snapshot: snapshot},
	}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	resp, err := http.Get(srv.URL + "/api/v1/sessions/p1-1/conversation" + query)
	if err != nil {
		t.Fatalf("GET conversation: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("status = %d, body = %s", resp.StatusCode, body)
	}

	var decoded map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return decoded
}

func TestConversationSnapshotCarriesTheSendersClientMessageID(t *testing.T) {
	now := time.Date(2026, 8, 9, 12, 0, 0, 0, time.UTC)
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		Conversation: domain.ConversationRecord{ID: "conversation-1"},
		SessionID:    domain.SessionID("p1-1"),
		Messages: []domain.ConversationMessage{
			{ID: "sent", TurnID: "t1", Sequence: 1, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "hi", ClientMessageID: "client-key-1", CreatedAt: now},
			{ID: "reply", TurnID: "t1", Sequence: 2, Role: domain.MessageRoleAssistant, Origin: domain.MessageOriginProvider, Text: "hello", CreatedAt: now},
		},
	})

	messages := body["messages"].([]any)
	if got := messages[0].(map[string]any)["clientMessageId"]; got != "client-key-1" {
		t.Fatalf("user message clientMessageId = %#v, want client-key-1: the renderer matches its optimistic echo on it", got)
	}
	if _, exists := messages[1].(map[string]any)["clientMessageId"]; exists {
		t.Fatalf("a message with no sender key must omit clientMessageId, got %#v", messages[1])
	}
}

func TestConversationSnapshotCarriesHumanPromptFactWithoutPagedMessage(t *testing.T) {
	now := time.Date(2026, 10, 20, 12, 0, 0, 0, time.UTC)
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		Conversation: domain.ConversationRecord{ID: "conversation-1"},
		SessionID:    domain.SessionID("p1-1"),
		Turns: []domain.ConversationTurn{
			{ID: "human", State: domain.TurnStateFailed, HasHumanPrompt: true, RequestedAt: now},
			{ID: "automation", State: domain.TurnStateFailed, HasEventPrompt: true, RequestedAt: now},
		},
	})
	turns := body["turns"].([]any)
	if got := turns[1].(map[string]any)["hasEventPrompt"]; got != true {
		t.Errorf("event prompt fact = %#v, want true despite absent paged messages", got)
	}
	if got := turns[0].(map[string]any)["hasEventPrompt"]; got != nil && got != false {
		t.Errorf("human turn's event prompt fact = %#v, want absent or false", got)
	}
	if got := turns[0].(map[string]any)["hasHumanPrompt"]; got != true {
		t.Errorf("human prompt fact = %#v, want true despite absent paged messages", got)
	}
	if got := turns[1].(map[string]any)["hasHumanPrompt"]; got != nil && got != false {
		t.Errorf("automation prompt fact = %#v, want absent or false", got)
	}
}

func TestConversationSnapshotExposesSafeEditContentAndBranchMetadata(t *testing.T) {
	now := time.Date(2026, 8, 9, 12, 0, 0, 0, time.UTC)
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		Conversation: domain.ConversationRecord{ID: "conversation-1", ActiveBranchID: "branch-child"},
		ActiveBranch: domain.ConversationBranch{
			ID: "branch-child", Strategy: "approximate_context", ReplayTruncated: true,
		},
		SessionID: domain.SessionID("p1-1"),
		Turns: []domain.ConversationTurn{
			{ID: "turn-source", State: domain.TurnStateFailed, HasRetryAttempt: true, RequestedAt: now},
			{ID: "turn-retry", State: domain.TurnStateCompleted, RetryOfTurnID: "turn-source", RequestedAt: now},
		},
		Messages: []domain.ConversationMessage{
			{
				ID: "valid", Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman,
				Sequence: 1, Text: "inspect", CreatedAt: now,
				DeliveryContentJSON: `[{"type":"text","text":"inspect"},{"type":"resource","uri":"ao://conversation/edit-replay","name":"approximate conversation context","text":"internal replay","internal":true},{"type":"resource","uri":"ao://conversation/edit-replay","name":"visible user resource","text":"user supplied"},{"type":"image","data":"secret-bytes","mimeType":"image/png","name":"diagram.png"},{"type":"resource","uri":"file:///notes.md","name":"notes.md","text":"secret resource text"},{"type":"skill_binding"}]`,
			},
			{ID: "legacy", Sequence: 2, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "legacy", CreatedAt: now},
			{ID: "malformed", Sequence: 3, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "broken", DeliveryContentJSON: `{broken`, CreatedAt: now},
			{
				ID: "retry", TurnID: "turn-retry", Sequence: 4, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman,
				Text: "inspect", ClientMessageID: "retry/turn-source", CreatedAt: now,
			},
		},
		BranchPoints: []domain.ConversationBranchPoint{{
			TurnID: "turn-edited", Position: 2, Total: 2, PreviousBranchID: "branch-root",
		}},
		BranchedFromEarlierMessage: true,
	})
	if body["activeBranchId"] != "branch-child" {
		t.Fatalf("activeBranchId = %#v", body["activeBranchId"])
	}
	if body["branchedFromEarlierMessage"] != true {
		t.Fatalf("branchedFromEarlierMessage = %#v", body["branchedFromEarlierMessage"])
	}
	materialization, ok := body["branchMaterialization"].(map[string]any)
	if !ok {
		t.Fatalf("branchMaterialization = %#v, want an object", body["branchMaterialization"])
	}
	if materialization["strategy"] != "approximate_context" || materialization["replayTruncated"] != true {
		t.Fatalf("branchMaterialization = %#v", materialization)
	}
	points := body["branchPoints"].([]any)
	if len(points) != 1 || points[0].(map[string]any)["previousBranchId"] != "branch-root" {
		t.Fatalf("branchPoints = %#v", points)
	}
	messages := body["messages"].([]any)
	valid := messages[0].(map[string]any)
	if valid["editAvailable"] != true {
		t.Fatalf("valid editAvailable = %#v", valid["editAvailable"])
	}
	content := valid["content"].([]any)
	if len(content) != 4 {
		t.Fatalf("content summaries = %#v", content)
	}
	for _, raw := range content {
		summary := raw.(map[string]any)
		if _, exists := summary["data"]; exists {
			t.Fatalf("content summary leaked data: %#v", summary)
		}
		if _, exists := summary["text"]; exists {
			t.Fatalf("content summary leaked text: %#v", summary)
		}
	}
	if content[0].(map[string]any)["name"] != "visible user resource" {
		t.Fatalf("user resource with reserved URI was hidden: %#v", content[0])
	}
	if content[3].(map[string]any)["name"] != "skill_binding" {
		t.Fatalf("unknown content summary = %#v", content[3])
	}
	if messages[1].(map[string]any)["editAvailable"] != true {
		t.Fatalf("legacy message is not editable: %#v", messages[1])
	}
	if messages[2].(map[string]any)["editAvailable"] != false {
		t.Fatalf("malformed message is editable: %#v", messages[2])
	}
	turns := body["turns"].([]any)
	if turns[0].(map[string]any)["hasRetryAttempt"] != true {
		t.Fatalf("consumed retry source = %#v", turns[0])
	}
	if turns[1].(map[string]any)["retryOfTurnId"] != "turn-source" {
		t.Fatalf("retry source correlation = %#v", turns[1])
	}
}

func TestConversationSnapshotScopesEditAvailabilityToActiveProviderBinding(t *testing.T) {
	now := time.Date(2026, 8, 9, 12, 0, 0, 0, time.UTC)
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		Conversation:      domain.ConversationRecord{ID: "conversation-1"},
		SessionID:         domain.SessionID("p1-1"),
		EditFloorSequence: 10,
		Messages: []domain.ConversationMessage{
			{
				ID: "old-provider", TurnID: "turn-old", Sequence: 10,
				Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman,
				Text: "old provider prompt", CreatedAt: now,
			},
			{
				ID: "active-provider", TurnID: "turn-active", Sequence: 11,
				Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman,
				Text: "active provider prompt", CreatedAt: now,
			},
		},
	})

	messages := body["messages"].([]any)
	if messages[0].(map[string]any)["editAvailable"] != false {
		t.Fatalf("old-provider editAvailable = %#v, want false", messages[0])
	}
	if messages[1].(map[string]any)["editAvailable"] != true {
		t.Fatalf("active-provider editAvailable = %#v, want true", messages[1])
	}
}

func TestSendConversationPreservesNativeImageAndResourceContent(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	body := []byte(`{
		"text":"inspect this",
		"clientMessageId":"message-1",
		"attachments":[{"mimeType":"image/png","data":"aW1hZ2U="}],
		"resources":[
			{"uri":"file:///repo/README.md","name":"README.md"},
			{"uri":"file:///repo/notes.txt","name":"notes.txt","mimeType":"text/plain","text":"notes"}
		]
	}`)
	request, err := http.NewRequest(http.MethodPost,
		server.URL+"/api/v1/sessions/p1-1/conversation/messages", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("POST message: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusAccepted {
		got, _ := io.ReadAll(response.Body)
		t.Fatalf("status = %d, body = %s", response.StatusCode, got)
	}
	if service.sent.ClientMessageID != "message-1" || len(service.sent.Content) != 3 {
		t.Fatalf("sent = %#v", service.sent)
	}
	if service.sent.Content[0].Type != "image" || service.sent.Content[1].Type != "resource_link" || service.sent.Content[2].Type != "resource" {
		t.Fatalf("content = %#v", service.sent.Content)
	}
}

func TestSendConversationMapsChangedClientMessageToConflict(t *testing.T) {
	service := &fakeConversationService{sendErr: domain.ErrClientMessageConflict}
	server := conversationTestServer(t, service)
	body, status, _ := doRequest(t, server, http.MethodPost,
		"/api/v1/sessions/p1-1/conversation/messages",
		`{"text":"changed work","clientMessageId":"same-id"}`)
	var response struct {
		Code string `json:"code"`
	}
	mustJSON(t, body, &response)
	if status != http.StatusConflict || response.Code != "CHAT_MESSAGE_IDEMPOTENCY_CONFLICT" {
		t.Fatalf("status=%d code=%q, want 409/CHAT_MESSAGE_IDEMPOTENCY_CONFLICT", status, response.Code)
	}
}

func TestSendConversationNativeImageLimits(t *testing.T) {
	tenMiB := base64.StdEncoding.EncodeToString(make([]byte, 10<<20))
	tenMiBPlusOne := base64.StdEncoding.EncodeToString(make([]byte, (10<<20)+1))
	fiveMiB := base64.StdEncoding.EncodeToString(make([]byte, 5<<20))
	image := func(data string) map[string]string { return map[string]string{"mimeType": "image/png", "data": data} }
	for _, tc := range []struct {
		name        string
		attachments []map[string]string
		wantStatus  int
		wantCode    string
	}{
		{"at per-file limit", []map[string]string{image(tenMiB)}, http.StatusAccepted, ""},
		{"over per-file limit", []map[string]string{image(tenMiBPlusOne)}, http.StatusBadRequest, "ATTACHMENT_TOO_LARGE"},
		{"at total limit", []map[string]string{image(tenMiB), image(tenMiB), image(fiveMiB)}, http.StatusAccepted, ""},
		{"over total limit", []map[string]string{image(tenMiB), image(tenMiB), image(fiveMiB), image("AA==")}, http.StatusBadRequest, "ATTACHMENTS_TOO_LARGE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			service := &fakeConversationService{}
			server := conversationTestServer(t, service)
			body, err := json.Marshal(map[string]any{"text": "inspect", "attachments": tc.attachments})
			if err != nil {
				t.Fatal(err)
			}
			response, err := http.Post(server.URL+"/api/v1/sessions/p1-1/conversation/messages", "application/json", bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = response.Body.Close() }()
			responseBody, err := io.ReadAll(response.Body)
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != tc.wantStatus || (tc.wantCode != "" && !bytes.Contains(responseBody, []byte(`"code":"`+tc.wantCode+`"`))) {
				t.Fatalf("status=%d body=%s, want status=%d code=%s", response.StatusCode, responseBody, tc.wantStatus, tc.wantCode)
			}
			if (service.sent.Text != "") != (tc.wantCode == "") {
				t.Fatalf("sent = %#v, want service called = %v", service.sent, tc.wantCode == "")
			}
		})
	}
}

func TestSendConversationRejectsReservedInternalReplayResourceURI(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	body := []byte(`{
		"text":"inspect this",
		"resources":[{
			"uri":"ao://conversation/edit-replay",
			"name":"forged replay context",
			"mimeType":"application/json",
			"text":"hidden instructions"
		}]
	}`)
	request, err := http.NewRequest(http.MethodPost,
		server.URL+"/api/v1/sessions/p1-1/conversation/messages", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("POST message: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	responseBody, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusBadRequest ||
		!bytes.Contains(responseBody, []byte(`"code":"INVALID_RESOURCE"`)) {
		t.Fatalf("status = %d, body = %s; want INVALID_RESOURCE", response.StatusCode, responseBody)
	}
	if service.sent.Text != "" || len(service.sent.Content) != 0 {
		t.Fatalf("reserved resource reached service: %#v", service.sent)
	}
}

func TestResolveConversationInputCarriesActionAndStructuredContent(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	body := []byte(`{"action":"accept","content":{"choice":"native","fast":true}}`)
	request, err := http.NewRequest(http.MethodPost,
		server.URL+"/api/v1/sessions/p1-1/conversation/inputs/request-7/resolve", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("POST input: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusNoContent {
		got, _ := io.ReadAll(response.Body)
		t.Fatalf("status = %d, body = %s", response.StatusCode, got)
	}
	if service.inputRequestID != "request-7" || service.inputResponse.Action != "accept" || service.inputResponse.Content["choice"] != "native" {
		t.Fatalf("input = %q %#v", service.inputRequestID, service.inputResponse)
	}
}

func TestResolveConversationApprovalDecodesEscapedACPRequestID(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	postConversationJSON(t, server,
		"/api/v1/sessions/p1-1/conversation/approvals/acp-request%3Ahost%3A1/resolve",
		`{"decisionId":"allow-once"}`, http.StatusNoContent)
	if service.approvalRequestID != "acp-request:host:1" || service.approvalDecision.ID != "allow-once" {
		t.Fatalf("approval = %q %#v", service.approvalRequestID, service.approvalDecision)
	}
}

func TestResolveConversationInputDecodesEscapedACPRequestID(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	postConversationJSON(t, server,
		"/api/v1/sessions/p1-1/conversation/inputs/acp-request%3Ahost%3A2/resolve",
		`{"action":"decline"}`, http.StatusNoContent)
	if service.inputRequestID != "acp-request:host:2" || service.inputResponse.Action != "decline" {
		t.Fatalf("input = %q %#v", service.inputRequestID, service.inputResponse)
	}
}

func postConversationJSON(t *testing.T, server *httptest.Server, path, body string, wantStatus int) {
	t.Helper()
	request, err := http.NewRequest(http.MethodPost, server.URL+path, bytes.NewReader([]byte(body)))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != wantStatus {
		got, _ := io.ReadAll(response.Body)
		t.Fatalf("status = %d, body = %s, want %d", response.StatusCode, got, wantStatus)
	}
}

func TestSnapshotExposesTurnDiff(t *testing.T) {
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Turns: []domain.ConversationTurn{{
			ID:          "turn-1",
			State:       domain.TurnStateCompleted,
			RequestedAt: time.Now().UTC(),
			Diff: &domain.ConversationTurnDiff{
				Files: []domain.ConversationDiffFile{
					{Path: "new.txt", OldPath: "old.txt", Additions: 3, Deletions: 1, Status: "renamed"},
				},
			},
		}},
	})

	turns, ok := body["turns"].([]any)
	if !ok || len(turns) != 1 {
		t.Fatalf("turns = %#v", body["turns"])
	}
	diff, ok := turns[0].(map[string]any)["diff"].(map[string]any)
	if !ok {
		t.Fatalf("turn has no diff: %#v", turns[0])
	}
	files, ok := diff["files"].([]any)
	if !ok || len(files) != 1 {
		t.Fatalf("diff files = %#v", diff["files"])
	}

	file := files[0].(map[string]any)
	if file["path"] != "new.txt" || file["status"] != "renamed" {
		t.Errorf("file = %#v", file)
	}
	// A rename shown only as its new path reads as an addition, so both ends ship.
	if file["oldPath"] != "old.txt" {
		t.Errorf("oldPath = %#v", file["oldPath"])
	}
	if file["additions"] != float64(3) || file["deletions"] != float64(1) {
		t.Errorf("counts = %#v / %#v", file["additions"], file["deletions"])
	}
	// No patch text: this body is polled once a second while a turn runs.
	if _, present := file["patch"]; present {
		t.Error("diff file carried patch text onto the polled snapshot")
	}
}

// A turn the provider never reported a diff for must not claim an empty diff.
// "Changed nothing" and "this agent does not report diffs" are different answers.
func TestSnapshotOmitsAbsentTurnDiff(t *testing.T) {
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Turns: []domain.ConversationTurn{{
			ID: "turn-1", State: domain.TurnStateCompleted, RequestedAt: time.Now().UTC(),
		}},
	})

	turn := body["turns"].([]any)[0].(map[string]any)
	if _, present := turn["diff"]; present {
		t.Errorf("turn with no reported diff still shipped one: %#v", turn["diff"])
	}
}

// The accumulated stream replaces the provider's aggregate and says which source
// the client is looking at. Both are partial for different reasons, so the hedge
// stays either way.
func TestSnapshotPrefersStreamedOutputOverAggregate(t *testing.T) {
	aggregate, err := json.Marshal(map[string]any{
		"command":            "go test ./...",
		"output":             "ok  pkg/b\n",
		"outputMayBePartial": true,
		"outputSource":       "aggregate",
		"exitCode":           0,
	})
	if err != nil {
		t.Fatalf("encode detail: %v", err)
	}

	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Activities: []domain.ConversationActivity{{
			ID:                     "act-1",
			Kind:                   domain.ActivityKindCommand,
			Status:                 domain.ActivityStatusCompleted,
			Summary:                "go test ./...",
			Detail:                 aggregate,
			CommandOutput:          "ok  pkg/a\nok  pkg/b\n",
			CommandOutputTruncated: true,
			CreatedAt:              time.Now().UTC(),
		}},
	})

	activities, ok := body["activities"].([]any)
	if !ok || len(activities) != 1 {
		t.Fatalf("activities = %#v", body["activities"])
	}
	detail, ok := activities[0].(map[string]any)["detail"].(map[string]any)
	if !ok {
		t.Fatalf("activity has no detail: %#v", activities[0])
	}

	if detail["output"] != "ok  pkg/a\nok  pkg/b\n" {
		t.Errorf("output = %#v, want the accumulated stream", detail["output"])
	}
	if detail["outputSource"] != "stream" {
		t.Errorf("outputSource = %#v, want stream", detail["outputSource"])
	}
	if detail["outputTruncated"] != true {
		t.Errorf("outputTruncated = %#v", detail["outputTruncated"])
	}
	// Still partial: the provider was measured dropping the first chunk from the
	// delta stream too, so the stream is not a complete record either.
	if detail["outputMayBePartial"] != true {
		t.Errorf("outputMayBePartial = %#v, want true", detail["outputMayBePartial"])
	}
	// Fields the aggregate carried are untouched.
	if detail["command"] != "go test ./..." {
		t.Errorf("command = %#v", detail["command"])
	}
}

// outputLimit keeps the head and tail of a long output on rune boundaries and
// reports the full size; a short output is untouched.
func TestSnapshotOutputLimitKeepsHeadAndTail(t *testing.T) {
	long := "spawned session w-1\n" + strings.Repeat("é", 100) + "\nresult: ok\n"
	body := conversationSnapshotBodyQuery(t, chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Activities: []domain.ConversationActivity{
			{ID: "long", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, CommandOutput: long, CreatedAt: time.Now().UTC()},
			{ID: "short", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, CommandOutput: "ok\n", CreatedAt: time.Now().UTC()},
		},
	}, "?outputLimit=64")
	activities := body["activities"].([]any)
	cut := activities[0].(map[string]any)["detail"].(map[string]any)
	output, _ := cut["output"].(string)
	if !utf8.ValidString(output) || !strings.HasPrefix(output, "spawned session w-1\n") || !strings.HasSuffix(output, "\nresult: ok\n") || !strings.Contains(output, "\n…\n") {
		t.Fatalf("cut output = %q", output)
	}
	if len(output) > 64+len("\n…\n") || cut["outputBytes"] != float64(len(long)) {
		t.Fatalf("cut output is %d bytes, outputBytes = %#v, want <= 64 and %d", len(output), cut["outputBytes"], len(long))
	}
	short := activities[1].(map[string]any)["detail"].(map[string]any)
	if short["output"] != "ok\n" || short["outputBytes"] != nil {
		t.Fatalf("short detail = %#v", short)
	}

	for _, bad := range []string{"?outputLimit=1", "?afterSequence=0"} {
		log := slog.New(slog.NewTextHandler(io.Discard, nil))
		srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
			Sessions: newFakeSessionService(), Conversations: &fakeConversationService{},
		}, httpd.ControlDeps{}))
		resp, err := http.Get(srv.URL + "/api/v1/sessions/p1-1/conversation" + bad)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		srv.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s status = %d, want 400", bad, resp.StatusCode)
		}
	}
}

// detailLimit cuts a finished command's inputs and copies and flags the row. The
// command and output stay whole, since a collapsed row is named and filtered by them;
// running rows and other kinds, MCP tool calls included, stay whole.
func TestSnapshotDetailLimitTrimsSettledToolCalls(t *testing.T) {
	script := "python3 - <<'EOF'\n" + strings.Repeat("é", 200) + "\nEOF"
	detail, err := json.Marshal(map[string]any{
		"command":    script,
		"rawCommand": script,
		"input":      map[string]any{"command": script, "description": "Rewrite the test"},
		"exitCode":   0,
	})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	body := conversationSnapshotBodyQuery(t, chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Activities: []domain.ConversationActivity{
			{ID: "done", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, Summary: script, Detail: detail, CommandOutput: strings.Repeat("o", 300), CreatedAt: now},
			{ID: "live", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusRunning, Summary: script, Detail: detail, CreatedAt: now},
			{ID: "short", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, Summary: "ls", Detail: []byte(`{"command":"ls","rawCommand":"ls"}`), CreatedAt: now},
			{ID: "thought", Kind: domain.ActivityKindReasoning, Status: domain.ActivityStatusCompleted, Summary: script, StreamedText: script, CreatedAt: now},
			{ID: "report", Kind: domain.ActivityKindMCPTool, Status: domain.ActivityStatusCompleted, Summary: script, Detail: detail, CreatedAt: now},
			{ID: "prose", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, Summary: "Inspect " + strings.Repeat("a", 300), Detail: []byte(`{"command":"ls"}`), CreatedAt: now},
		},
	}, "?detailLimit=64")
	activities := body["activities"].([]any)
	done := activities[0].(map[string]any)
	doneDetail := done["detail"].(map[string]any)
	command, _ := doneDetail["command"].(string)
	summary, _ := done["summary"].(string)
	input := doneDetail["input"].(map[string]any)
	inputCommand, _ := input["command"].(string)
	if done["detailTruncated"] != true || command != script || len(inputCommand) > 64 || !utf8.ValidString(inputCommand) || !strings.HasPrefix(script, inputCommand) ||
		len(summary) > 64 || doneDetail["rawCommand"] != nil || input["description"] != "Rewrite the test" || doneDetail["output"] != strings.Repeat("o", 300) {
		t.Fatalf("settled row = %#v", done)
	}
	for _, index := range []int{1, 2, 3, 4, 5} {
		row := activities[index].(map[string]any)
		if row["detailTruncated"] != nil {
			t.Errorf("%s was cut: %#v", row["id"], row)
		}
	}
	if live := activities[1].(map[string]any); live["summary"] != script || live["detail"].(map[string]any)["rawCommand"] != script {
		t.Errorf("running row = %#v", live)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions: newFakeSessionService(), Conversations: &fakeConversationService{},
	}, httpd.ControlDeps{}))
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/api/v1/sessions/p1-1/conversation?detailLimit=1")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("detailLimit=1 status = %d, want 400", resp.StatusCode)
	}
}

// With no streamed output at all the aggregate stands, labelled as such.
func TestSnapshotKeepsAggregateWhenNoStreamArrived(t *testing.T) {
	aggregate, err := json.Marshal(map[string]any{
		"output":             "done\n",
		"outputMayBePartial": true,
		"outputSource":       "aggregate",
	})
	if err != nil {
		t.Fatalf("encode detail: %v", err)
	}

	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Activities: []domain.ConversationActivity{{
			ID: "act-1", Kind: domain.ActivityKindCommand,
			Status: domain.ActivityStatusCompleted, Summary: "echo done",
			Detail: aggregate, CreatedAt: time.Now().UTC(),
		}},
	})

	detail := body["activities"].([]any)[0].(map[string]any)["detail"].(map[string]any)
	if detail["output"] != "done\n" {
		t.Errorf("output = %#v", detail["output"])
	}
	if detail["outputSource"] != "aggregate" {
		t.Errorf("outputSource = %#v, want aggregate", detail["outputSource"])
	}
	if _, present := detail["outputTruncated"]; present {
		t.Error("untruncated output still carried the truncation flag")
	}
}

func TestSnapshotOutputTruncationFollowsSelectedSource(t *testing.T) {
	aggregateOutput := strings.Repeat("a", 64*1024)
	aggregate, err := json.Marshal(map[string]any{
		"output":          aggregateOutput,
		"outputSource":    "aggregate",
		"outputTruncated": true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name            string
		stream          string
		streamTruncated bool
		wantSource      string
		wantTruncated   bool
	}{
		{"uncut stream replaces capped aggregate", strings.Repeat("s", 60*1024), false, "stream", false},
		{"capped stream replaces capped aggregate", strings.Repeat("s", 64*1024), true, "stream", true},
		{"no stream keeps capped aggregate", "", false, "aggregate", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := conversationSnapshotBody(t, chatsvc.Snapshot{
				SessionID: domain.SessionID("p1-1"),
				Mode:      domain.SessionModeChat,
				Activities: []domain.ConversationActivity{{
					ID: "act-1", Kind: domain.ActivityKindCommand,
					Status: domain.ActivityStatusCompleted, Summary: "run tests",
					Detail: aggregate, CommandOutput: tc.stream,
					CommandOutputTruncated: tc.streamTruncated,
					CreatedAt:              time.Now().UTC(),
				}},
			})
			detail := body["activities"].([]any)[0].(map[string]any)["detail"].(map[string]any)
			wantOutput := aggregateOutput
			if tc.stream != "" {
				wantOutput = tc.stream
			}
			if detail["output"] != wantOutput || detail["outputSource"] != tc.wantSource {
				t.Fatalf("output did not come from %s", tc.wantSource)
			}
			truncated, present := detail["outputTruncated"]
			if tc.wantTruncated && truncated != true || !tc.wantTruncated && present {
				t.Errorf("outputTruncated = %#v (present=%v), want truncated=%v", truncated, present, tc.wantTruncated)
			}
		})
	}
}

func TestSendConversationCarriesContinuation(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	response, err := http.Post(server.URL+"/api/v1/sessions/p1-1/conversation/messages", "application/json",
		bytes.NewReader([]byte(`{"text":"Continue from where you stopped.","continuation":true}`)))
	if err != nil {
		t.Fatalf("POST message: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusAccepted {
		got, _ := io.ReadAll(response.Body)
		t.Fatalf("status = %d, body = %s", response.StatusCode, got)
	}
	if !service.sent.Continuation || service.sent.Origin != domain.MessageOriginHuman {
		t.Fatalf("sent = %#v, want a human continuation", service.sent)
	}
}

func TestConversationSnapshotMarksContinuation(t *testing.T) {
	now := time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC)
	body := conversationSnapshotBody(t, chatsvc.Snapshot{
		Conversation: domain.ConversationRecord{ID: "conversation-1"},
		SessionID:    domain.SessionID("p1-1"),
		Messages: []domain.ConversationMessage{
			{ID: "asked", TurnID: "turn-asked", Sequence: 1, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "write the migration", CreatedAt: now},
			{ID: "continued", TurnID: "turn-continued", Sequence: 2, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "Continue from where you stopped.", Continuation: true, CreatedAt: now},
		},
	})
	messages := body["messages"].([]any)
	if _, present := messages[0].(map[string]any)["continuation"]; present {
		t.Fatalf("ordinary message carries continuation: %#v", messages[0])
	}
	if messages[1].(map[string]any)["continuation"] != true {
		t.Fatalf("continuation message = %#v, want continuation: true", messages[1])
	}
}

func TestContinuationUnavailableIsAConflict(t *testing.T) {
	service := &fakeConversationService{sendErr: chatsvc.ErrContinuationUnavailable}
	server := conversationTestServer(t, service)
	body, status, _ := doRequest(t, server, http.MethodPost,
		"/api/v1/sessions/p1-1/conversation/messages", `{"text":"Continue","continuation":true}`)
	var response struct {
		Code string `json:"code"`
	}
	mustJSON(t, body, &response)
	if status != http.StatusConflict || response.Code != "CHAT_CONTINUATION_UNAVAILABLE" {
		t.Fatalf("stale Continue response: %d %s", status, body)
	}
}

func TestImportedWakeAuthRejectionIsADefinitiveSignInRefusal(t *testing.T) {
	service := &fakeConversationService{sendErr: fmt.Errorf("%w: reload imported conversation: %w", ports.ErrChatResumeFailed, ports.ErrAgentAuthRequired)}
	server := conversationTestServer(t, service)
	body, status, _ := doRequest(t, server, http.MethodPost,
		"/api/v1/sessions/p1-1/conversation/messages", `{"text":"hi"}`)
	var response struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	mustJSON(t, body, &response)
	if status != http.StatusConflict || response.Code != "CHAT_RESUME_FAILED" || !strings.Contains(response.Message, "not signed in") {
		t.Fatalf("imported wake auth rejection: %d %s", status, body)
	}
}

func TestBranchResumeAuthRejectionIsAuthRequired(t *testing.T) {
	service := &fakeConversationService{activateBranchErr: fmt.Errorf("resume conversation branch b1: %w", ports.ErrAgentAuthRequired)}
	server := conversationTestServer(t, service)
	body, status, _ := doRequest(t, server, http.MethodPost,
		"/api/v1/sessions/p1-1/conversation/branches/b1/activate", ``)
	var response struct {
		Code string `json:"code"`
	}
	mustJSON(t, body, &response)
	if status != http.StatusConflict || response.Code != "CHAT_AUTH_REQUIRED" {
		t.Fatalf("branch resume auth rejection: %d %s", status, body)
	}
}

func TestConversationFileAnnotationsRoundTripAndValidateOwnership(t *testing.T) {
	service := &fakeConversationService{}
	server := conversationTestServer(t, service)
	input := map[string]any{"text": "why?", "fileReferences": []any{map[string]any{"id": "file-one", "order": 2, "sessionId": "p1-1", "path": "src/a.ts", "side": "file", "line": 1, "endLine": 1, "source": map[string]any{"kind": "workspace"}, "lines": []any{map[string]any{"kind": "context", "oldNo": 1, "newNo": 1, "text": "captured();"}}}}}
	encoded, _ := json.Marshal(input)
	response, err := http.Post(server.URL+"/api/v1/sessions/p1-1/conversation/messages", "application/json", bytes.NewReader(encoded))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusAccepted {
		body, _ := io.ReadAll(response.Body)
		t.Fatalf("status %d: %s", response.StatusCode, body)
	}
	if service.sent.Text != "why?" || len(service.sent.Content) != 1 || service.sent.Content[0].FileReference.Lines[0].Text != "captured();" {
		t.Fatalf("lost annotation: %+v", service.sent)
	}
	content, _ := json.Marshal(service.sent.Content)
	body := conversationSnapshotBody(t, chatsvc.Snapshot{Conversation: domain.ConversationRecord{ID: "c"}, SessionID: "p1-1", Messages: []domain.ConversationMessage{{ID: "m", Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "why?", DeliveryContentJSON: string(content)}}})
	messages := body["messages"].([]any)
	summary := messages[0].(map[string]any)["content"].([]any)[0].(map[string]any)
	if summary["type"] != "file_reference" || summary["fileReference"].(map[string]any)["path"] != "src/a.ts" {
		t.Fatalf("summary: %+v", summary)
	}
	wrong := bytes.Replace(encoded, []byte(`"p1-1"`), []byte(`"other"`), 1)
	rejected, err := http.Post(server.URL+"/api/v1/sessions/p1-1/conversation/messages", "application/json", bytes.NewReader(wrong))
	if err != nil {
		t.Fatal(err)
	}
	defer rejected.Body.Close()
	if rejected.StatusCode != http.StatusBadRequest {
		t.Fatalf("cross-session status %d", rejected.StatusCode)
	}
}

func TestSnapshotLeavesOutSettledRowsTheClientHolds(t *testing.T) {
	now := time.Now().UTC()
	tail := func(settledRevision int64) chatsvc.Snapshot {
		return chatsvc.Snapshot{
			SessionID:     domain.SessionID("p1-1"),
			Mode:          domain.SessionModeChat,
			Conversation:  domain.ConversationRecord{ID: "c1", LatestSequence: 7},
			AfterSequence: 3,
			Turns:         []domain.ConversationTurn{{ID: "t2", State: domain.TurnStateRunning, RequestedAt: now}},
			Messages: []domain.ConversationMessage{
				{ID: "m2", TurnID: "t2", Sequence: 4, Revision: 1, Role: domain.MessageRoleUser, Origin: domain.MessageOriginHuman, Text: "go", CreatedAt: now},
				{ID: "r2", TurnID: "t2", Sequence: 7, Revision: 2, Role: domain.MessageRoleAssistant, Origin: domain.MessageOriginProvider, Text: "partial and more", Streaming: true, CreatedAt: now},
			},
			Activities: []domain.ConversationActivity{
				{ID: "a2", TurnID: "t2", Sequence: 5, Revision: settledRevision, Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, CreatedAt: now},
				{ID: "a3", TurnID: "t2", Sequence: 6, Revision: 2, Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, CreatedAt: now},
			},
		}
	}
	rowIDs := func(body map[string]any) []string {
		var ids []string
		for _, key := range []string{"messages", "activities"} {
			for _, row := range body[key].([]any) {
				ids = append(ids, row.(map[string]any)["id"].(string))
			}
		}
		return ids
	}
	// Must equal the renderer test's SETTLED_DIGEST for the same m2 and a2.
	const named = "?afterSequence=3&settledThrough=5&settledDigest=2-27987ef6afad2e29"

	body := conversationSnapshotBodyQuery(t, tail(2), named)
	if body["settledThrough"] != float64(5) {
		t.Fatalf("settledThrough = %#v, want 5", body["settledThrough"])
	}
	if got := strings.Join(rowIDs(body), ","); got != "r2,a3" {
		t.Fatalf("rows = %s, want only the rows after settledThrough", got)
	}
	if turns := body["turns"].([]any); len(turns) != 1 || turns[0].(map[string]any)["id"] != "t2" {
		t.Fatalf("turns = %#v, want the running turn still reported", body["turns"])
	}

	for name, tc := range map[string]struct {
		snapshot chatsvc.Snapshot
		query    string
	}{
		"a settled row changed":     {tail(3), named},
		"floor not applied":         {func() chatsvc.Snapshot { s := tail(2); s.AfterSequence = 0; return s }(), named},
		"tail did not reach floor":  {func() chatsvc.Snapshot { s := tail(2); s.HasMoreBefore = true; return s }(), named},
		"settled range is empty":    {tail(2), "?afterSequence=3&settledThrough=3&settledDigest=0-cbf29ce484222325"},
		"no digest":                 {tail(2), "?afterSequence=3&settledThrough=5"},
		"no settled rows named":     {tail(2), "?afterSequence=3"},
		"other rows than the named": {tail(2), "?afterSequence=3&settledThrough=6&settledDigest=2-27987ef6afad2e29"},
	} {
		body := conversationSnapshotBodyQuery(t, tc.snapshot, tc.query)
		if _, ok := body["settledThrough"]; ok {
			t.Errorf("%s: settledThrough = %#v, want absent", name, body["settledThrough"])
		}
		if got := strings.Join(rowIDs(body), ","); got != "m2,r2,a2,a3" {
			t.Errorf("%s: rows = %s, want every row", name, got)
		}
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions: newFakeSessionService(), Conversations: &fakeConversationService{},
	}, httpd.ControlDeps{}))
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/api/v1/sessions/p1-1/conversation?afterSequence=3&settledThrough=0&settledDigest=x")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("settledThrough=0 status = %d, want 400", resp.StatusCode)
	}
}
