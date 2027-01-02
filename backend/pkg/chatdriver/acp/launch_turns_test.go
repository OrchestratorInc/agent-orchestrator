package acp

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func lateReport(parent string) acpsdk.SessionNotification {
	report := acpsdk.StartToolCall("subagent-handback:t1", "SubagentHandback", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
	report.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent, "toolName": "SubagentHandback"}}
	return acpsdk.SessionNotification{SessionId: "s", Update: report}
}

func backgroundLaunch(id string) *toolState {
	return &toolState{id: id, meta: map[string]any{"claudeCode": map[string]any{"toolName": "Task", "background": true}}}
}

func TestLateReportFilesOnItsLaunchsTurn(t *testing.T) {
	conv := newTestConversation()
	conv.sessionID = "s"
	conv.closing = make(chan struct{})
	conv.noteLaunchTurn(backgroundLaunch("call_4"), "turn-1")
	// A later update of the launch keeps its first turn.
	conv.noteLaunchTurn(backgroundLaunch("call_4"), "turn-2")
	// A step that is not a launch, or a foreground launch, remembers nothing.
	conv.noteLaunchTurn(&toolState{id: "call_5", meta: map[string]any{"claudeCode": map[string]any{"toolName": "Bash"}}}, "turn-1")
	conv.noteLaunchTurn(&toolState{id: "call_6", meta: map[string]any{"claudeCode": map[string]any{"toolName": "Task"}}}, "turn-1")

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
	for _, launch := range []string{"call_5", "call_6"} {
		if conv.fileOnLaunchTurn(lateReport(launch)) {
			t.Fatalf("a call under %s takes the ordinary path", launch)
		}
	}
	// While a turn runs, the ordinary path files the report on that turn. The
	// chat still nests it under its launch, which gathers its steps across the
	// conversation; the report ends the launch's wait all the same.
	conv.noteLaunchTurn(backgroundLaunch("call_7"), "turn-1")
	conv.activeTurn = "turn-2"
	if conv.fileOnLaunchTurn(lateReport("call_7")) {
		t.Fatal("while a turn runs, the ordinary path files the report")
	}
	if len(conv.launchTurns) != 0 {
		t.Fatalf("launches awaiting a report = %v; want none once each reported", conv.launchTurns)
	}
}

func TestLaunchesAwaitingAReportAreNotDroppedForNewOnes(t *testing.T) {
	conv := newTestConversation()
	conv.sessionID = "s"
	for i := range maxLaunchTurns {
		conv.noteLaunchTurn(backgroundLaunch(fmt.Sprintf("call_%d", i)), "turn-1")
	}
	conv.noteLaunchTurn(backgroundLaunch("call_new"), "turn-2")
	if !conv.fileOnLaunchTurn(lateReport("call_0")) {
		t.Fatal("the first launch still awaiting its report must keep its turn")
	}
	if event := <-conv.events; event.ProviderTurnID != "turn-1" {
		t.Fatalf("report filed on %q, want turn-1", event.ProviderTurnID)
	}
}

func TestAnotherSessionsReportLeavesTheLaunchWaiting(t *testing.T) {
	conv := newTestConversation()
	conv.sessionID = "s"
	conv.closing = make(chan struct{})
	conv.noteLaunchTurn(backgroundLaunch("call_4"), "turn-1")

	other := lateReport("call_4")
	other.SessionId = "other"
	if conv.fileOnLaunchTurn(other) {
		t.Fatal("another session's report must not file on this conversation's turn")
	}
	if conv.launchTurns["call_4"] != "turn-1" {
		t.Fatalf("launches awaiting a report = %v; another session's report must not end call_4's wait", conv.launchTurns)
	}
	if !conv.fileOnLaunchTurn(lateReport("call_4")) {
		t.Fatal("the launch's own report still files on its turn")
	}
	if event := <-conv.events; event.ProviderTurnID != "turn-1" {
		t.Fatalf("report filed on %q, want turn-1", event.ProviderTurnID)
	}
}

func runUpdate(status acpsdk.ToolCallStatus) acpsdk.SessionNotification {
	run := acpsdk.StartToolCall("subagent-run:call_4", "List the files", acpsdk.WithStartStatus(status))
	run.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": "call_4", "toolName": "SubagentRun"}}
	return acpsdk.SessionNotification{SessionId: "s", Update: run}
}

func TestSubagentRunCarriesNoTurnAndKeepsTheConversationAwake(t *testing.T) {
	conv := rewriteTestConversation(nil)
	if err := conv.processUpdate(runUpdate(acpsdk.ToolCallStatusInProgress)); err != nil {
		t.Fatal(err)
	}
	opened := drainEvents(conv)
	var detail map[string]any
	if len(opened) == 1 {
		_ = json.Unmarshal(opened[0].Detail, &detail)
	}
	if len(opened) != 1 || opened[0].Kind != ports.ChatEventActivityStarted || opened[0].ProviderTurnID != "" ||
		opened[0].ActivityStatus != domain.ActivityStatusRunning ||
		detail["parentProviderItemId"] != conv.providerItemID("call_4") || detail["providerToolName"] != "SubagentRun" {
		t.Fatalf("run opened as %+v %v; want one running row under the launch, with no turn", opened, detail)
	}
	if len(conv.tools) != 0 {
		t.Fatalf("tools = %v; a run is not an open tool, which the turn's settle would fail", conv.tools)
	}
	if !conv.backgroundObserved.Active(time.Now(), staleBackgroundTask) {
		t.Fatal("an open run must keep the conversation from hibernating")
	}

	if err := conv.processUpdate(runUpdate(acpsdk.ToolCallStatusCompleted)); err != nil {
		t.Fatal(err)
	}
	ended := drainEvents(conv)
	if len(ended) != 1 || ended[0].Kind != ports.ChatEventActivityCompleted || ended[0].ProviderTurnID != "" ||
		ended[0].ActivityStatus != domain.ActivityStatusCompleted || ended[0].ProviderItemID != opened[0].ProviderItemID {
		t.Fatalf("run ended as %+v", ended)
	}
	if conv.backgroundObserved.Active(time.Now(), staleBackgroundTask) {
		t.Fatal("an ended run must not keep the conversation awake")
	}
}

func TestHistoryReplayOpensNoRun(t *testing.T) {
	conv := rewriteTestConversation(nil)
	conv.history = &historyCapture{sessionID: "s", occurrences: map[string]int{}}
	if err := conv.processUpdate(runUpdate(acpsdk.ToolCallStatusInProgress)); err != nil {
		t.Fatal(err)
	}
	if events := drainEvents(conv); len(events) != 0 {
		t.Fatalf("replayed run filed %+v; a child history shows running is not running now", events)
	}
	if conv.backgroundObserved.Active(time.Now(), staleBackgroundTask) {
		t.Fatal("a replayed run must not keep the conversation awake")
	}
}

func TestSubagentRunForAnotherSessionIsIgnored(t *testing.T) {
	conv := rewriteTestConversation(nil)
	other := runUpdate(acpsdk.ToolCallStatusInProgress)
	other.SessionId = "other"
	if err := conv.processUpdate(other); err != nil {
		t.Fatal(err)
	}
	if events := drainEvents(conv); len(events) != 0 {
		t.Fatalf("another session's run filed %+v", events)
	}
	if conv.backgroundObserved.Active(time.Now(), staleBackgroundTask) {
		t.Fatal("another session's run must not keep this conversation awake")
	}
}
