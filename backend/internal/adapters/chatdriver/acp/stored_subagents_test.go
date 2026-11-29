package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// releasedStore hands out its updates only once released, the way a store a
// child writes after its turn has ended does.
type releasedStore struct {
	mu       sync.Mutex
	released bool
	given    bool
	saw      []FollowedLaunch
}

func (s *releasedStore) Read(_ context.Context, launches []FollowedLaunch) ([]StoredUpdate, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.saw = launches
	if !s.released || s.given {
		return nil, nil
	}
	s.given = true
	step := acpsdk.StartToolCall("call_12", "ls", acpsdk.WithStartKind(acpsdk.ToolKindExecute), acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
	done := acpsdk.UpdateToolCall("call_12", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted))
	said := acpsdk.UpdateAgentMessageText("Only README.md.")
	messageID := "m4"
	said.AgentMessageChunk.MessageId = &messageID
	return []StoredUpdate{
		{Launch: "call_6", Child: "sa-0-a", Update: &step},
		{Launch: "call_6", Child: "sa-0-a", Update: &done},
		{Launch: "call_6", Child: "sa-0-a", Update: &said},
		{Launch: "call_6", Child: "sa-0-a", End: &StoredEnd{Run: "sa-0-a", Status: domain.ActivityStatusCompleted, Report: "Only README.md."}},
	}, []string{"call_6"}
}

func TestStoredChildFilesOnTheTurnThatLaunchedItAfterItEnds(t *testing.T) {
	storedSubagentPollEvery = 20e6
	t.Cleanup(func() { storedSubagentPollEvery = 1e9 })
	store := &releasedStore{}
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		launch := acpsdk.StartToolCall("call_6", "delegate: List the files", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
		finished := acpsdk.UpdateToolCall("call_6", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(`{"status": "dispatched"}`))}))
		for _, update := range []acpsdk.SessionUpdate{launch, finished} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessHermes,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		StoredSubagents: &StoredSubagents{
			Launch: func(call StoredCall) (StoredLaunch, bool) {
				return StoredLaunch{ToolName: "Task", Title: "List the files", Prompt: "List the files."}, strings.HasPrefix(call.Title, "delegate")
			},
			Open: func(LaunchConfig, string) StoredSubagentReader { return store },
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "List the files with a subagent.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	turn := seen[len(seen)-1].ProviderTurnID
	launch := conv.providerItemID("call_6")
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	var launchDetail map[string]any
	for _, e := range seen {
		if e.ProviderItemID == launch {
			launchDetail = detailOf(e)
		}
	}
	if launchDetail["providerToolName"] != "Task" || launchDetail["background"] != true {
		t.Fatalf("launch detail = %v; want a background Task launch", launchDetail)
	}

	// The turn has ended; the child works and the store records it.
	store.mu.Lock()
	store.released = true
	store.mu.Unlock()
	late := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Summary == storedHandbackTool })
	found := map[string]ports.ChatEvent{}
	for _, e := range late {
		if e.Summary == "ls" && e.Kind == ports.ChatEventActivityCompleted || e.Summary == storedResponseSummary || e.Summary == storedHandbackTool {
			found[e.Summary] = e
		}
	}
	for _, summary := range []string{"ls", storedResponseSummary, storedHandbackTool} {
		e, ok := found[summary]
		if !ok {
			t.Fatalf("%s never filed", summary)
		}
		if detail := detailOf(e); detail["parentProviderItemId"] != launch || e.ProviderTurnID != turn {
			t.Fatalf("%s = %+v %v; want it under the launch, on the turn that launched it", summary, e, detail)
		}
	}
	if input, _ := detailOf(found[storedHandbackTool])["input"].(map[string]any); input["message"] != "Only README.md." {
		t.Fatalf("report = %v", detailOf(found[storedHandbackTool]))
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.saw) != 1 || store.saw[0].Result != `{"status": "dispatched"}` {
		t.Fatalf("the reader must get the launch and its result, got %+v", store.saw)
	}
}
