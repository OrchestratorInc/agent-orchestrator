package acp

import (
	"encoding/json"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func lateReport(parent string) acpsdk.SessionNotification {
	report := acpsdk.StartToolCall("subagent-handback:t1", "SubagentHandback", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
	report.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent, "toolName": "SubagentHandback"}}
	return acpsdk.SessionNotification{SessionId: "s", Update: report}
}

func TestLateReportFilesOnItsLaunchsTurn(t *testing.T) {
	conv := newTestConversation()
	conv.sessionID = "s"
	conv.closing = make(chan struct{})
	conv.noteLaunchTurn(&toolState{id: "call_4", meta: map[string]any{"claudeCode": map[string]any{"toolName": "Task"}}}, "turn-1")
	// A step that is not a launch remembers nothing.
	conv.noteLaunchTurn(&toolState{id: "call_5", meta: map[string]any{"claudeCode": map[string]any{"toolName": "Bash"}}}, "turn-1")

	if !conv.fileOnLaunchTurn(lateReport("call_4")) {
		t.Fatal("a report for an earlier turn's launch, with no turn running, files on the launch's turn")
	}
	event := <-conv.events
	var detail map[string]any
	_ = json.Unmarshal(event.Detail, &detail)
	if event.Kind != ports.ChatEventActivityCompleted || event.ProviderTurnID != "turn-1" ||
		detail["parentProviderItemId"] != conv.providerItemID("call_4") {
		t.Fatalf("event = %+v %v", event, detail)
	}
	if conv.fileOnLaunchTurn(lateReport("call_5")) {
		t.Fatal("a call under a step that is not a launch takes the ordinary path")
	}
	conv.activeTurn = "turn-2"
	if conv.fileOnLaunchTurn(lateReport("call_4")) {
		t.Fatal("while a turn runs, the ordinary path files the report")
	}
}
