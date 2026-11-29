package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestRewriteUpdatesRunsBeforeTheUpdateIsRead(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, update := range []acpsdk.SessionUpdate{
			acpsdk.StartToolCall("launch", "Delegate", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)),
			acpsdk.StartToolCall("child-step", "ls", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)),
			acpsdk.StartToolCall("dropped", "noise", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)),
		} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessCopilot,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		RewriteUpdates: func() UpdateRewriter {
			return func(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
				if update.ToolCall == nil {
					return []acpsdk.SessionUpdate{update}
				}
				switch update.ToolCall.ToolCallId {
				case "dropped":
					return nil
				case "child-step":
					update.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": "launch"}}
					report := acpsdk.StartToolCall("report", "SubagentHandback", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
					report.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": "launch", "toolName": "SubagentHandback"}}
					return []acpsdk.SessionUpdate{update, report}
				case "launch":
					update.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"toolName": "Task", "background": true}}
				}
				return []acpsdk.SessionUpdate{update}
			}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "Delegate.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	details := map[string]map[string]any{}
	for _, e := range seen {
		if e.ProviderItemID == "" {
			continue
		}
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		details[e.ProviderItemID] = detail
	}
	if _, ok := details[conv.providerItemID("dropped")]; ok {
		t.Fatal("an update the rewrite drops must not be read")
	}
	launch := details[conv.providerItemID("launch")]
	if launch["providerToolName"] != "Task" || launch["background"] != true {
		t.Fatalf("launch detail = %v", launch)
	}
	for _, id := range []string{"child-step", "report"} {
		if detail := details[conv.providerItemID(id)]; detail["parentProviderItemId"] != conv.providerItemID("launch") {
			t.Fatalf("%s detail = %v; want it under the launch", id, detail)
		}
	}
	if details[conv.providerItemID("report")]["providerToolName"] != "SubagentHandback" {
		t.Fatalf("report detail = %v", details[conv.providerItemID("report")])
	}
}
