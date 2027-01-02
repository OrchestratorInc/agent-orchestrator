package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Claude Code's own running/idle report becomes provider.state, so a cycle the
// agent starts without an ACP prompt still shows as work.
func TestClaudeSDKSessionStateBecomesProviderState(t *testing.T) {
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "claude-session",
		events:    make(chan ports.ChatEvent, 8),
	}
	notify := func(params string) {
		t.Helper()
		if !conv.handleNotification(claudeSDKMessageMethod, []byte(params)) {
			t.Fatalf("%s was not handled", claudeSDKMessageMethod)
		}
	}

	notify(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"running"},"_meta":{"` +
		persistenthost.ACPEventIDMetaKey + `":"ev-1"}}`)
	notify(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"idle"}}`)
	// Ignored: an approval reports requires_action itself, other sessions and
	// other SDK messages say nothing about this conversation's work.
	notify(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"requires_action"}}`)
	notify(`{"sessionId":"other-session","message":{"type":"system","subtype":"session_state_changed","state":"running"}}`)
	notify(`{"sessionId":"claude-session","message":{"type":"assistant"}}`)

	want := []struct {
		status  domain.ThreadStatus
		eventID string
	}{{domain.ThreadStatusActive, "ev-1:0"}, {domain.ThreadStatusIdle, ""}}
	for _, w := range want {
		select {
		case event := <-conv.events:
			if event.Kind != ports.ChatEventProviderState || event.ThreadState == nil ||
				event.ThreadState.Status != w.status || event.ProviderEventID != w.eventID {
				t.Fatalf("event = %+v (state %+v), want provider.state %s with id %q", event, event.ThreadState, w.status, w.eventID)
			}
		default:
			t.Fatalf("missing provider.state %s", w.status)
		}
	}
	select {
	case event := <-conv.events:
		t.Fatalf("unexpected event %+v", event)
	default:
	}
}

func TestClaudeStartMessageReportsItsToolServers(t *testing.T) {
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "claude-session",
		events:    make(chan ports.ChatEvent, 8),
	}
	start := `{"sessionId":"claude-session","message":{"type":"system","subtype":"init","mcp_servers":[` +
		`{"name":"ao","status":"connected"},{"name":"claude_agent_acp","status":"connected"},{"name":"linear","status":"pending"},` +
		`{"name":"claude.ai Notion","status":"needs-auth"},{"name":"plugin:docs:docs","status":"failed"}]}}`
	for _, params := range []string{start, start, `{"sessionId":"other-session","message":{"type":"system","subtype":"init","mcp_servers":[{"name":"x","status":"connected"}]}}`} {
		if !conv.handleNotification(claudeSDKMessageMethod, []byte(params)) {
			t.Fatalf("%s was not handled", claudeSDKMessageMethod)
		}
	}
	event := <-conv.events
	want := []ports.ChatMCPServer{{Name: "ao", Status: "ready"}, {Name: "linear", Status: "starting"}, {Name: "claude.ai Notion", Status: "needs-auth", FailureReason: "signInElsewhere"}, {Name: "plugin:docs:docs", Status: "failed"}}
	if event.Kind != ports.ChatEventMCPServers || len(event.MCPServers) != len(want) {
		t.Fatalf("event = %+v", event)
	}
	for i, server := range event.MCPServers {
		if server != want[i] {
			t.Fatalf("server %d = %+v, want %+v", i, server, want[i])
		}
	}
	select {
	case again := <-conv.events:
		t.Fatalf("an unchanged list or another session's list was reported: %+v", again)
	default:
	}
	settled := `{"sessionId":"claude-session","message":{"type":"system","subtype":"init","mcp_servers":[{"name":"ao","status":"connected"},{"name":"linear","status":"connected"}]}}`
	conv.handleNotification(claudeSDKMessageMethod, []byte(settled))
	later := []ports.ChatMCPServer{{Name: "linear", Status: "ready"}, {Name: "claude.ai Notion", Status: "disabled"}, {Name: "plugin:docs:docs", Status: "disabled"}}
	event = <-conv.events
	if len(event.MCPServers) != len(later) {
		t.Fatalf("a changed list = %+v", event)
	}
	for i, server := range event.MCPServers {
		if server != later[i] {
			t.Fatalf("change %d = %+v, want %+v", i, server, later[i])
		}
	}
	conv.handleNotification(claudeSDKMessageMethod, []byte(`{"sessionId":"claude-session","message":{"type":"system","subtype":"init","mcp_servers":[{"name":"claude_agent_acp","status":"connected"}]}}`))
	if event := <-conv.events; len(event.MCPServers) != 2 || event.MCPServers[0].Status != "disabled" || event.MCPServers[1].Status != "disabled" {
		t.Fatalf("an empty list = %+v", event)
	}
}

func TestClaudeSignedInServerIsReported(t *testing.T) {
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "claude-session",
		events:    make(chan ports.ChatEvent, 8),
	}
	conv.handleNotification(claudeSDKMessageMethod, []byte(`{"sessionId":"claude-session","message":{"type":"system","subtype":"init","mcp_servers":[{"name":"tracker","status":"needs-auth"}]}}`))
	if event := <-conv.events; event.MCPServers[0] != (ports.ChatMCPServer{Name: "tracker", Status: "needs-auth"}) {
		t.Fatalf("before sign-in = %+v", event)
	}
	for _, params := range []string{
		`{"sessionId":"other-session","mcp_servers":[{"name":"tracker","status":"connected"}]}`,
		`{"sessionId":"claude-session","mcp_servers":[{"name":"tracker","status":"connected"}]}`,
	} {
		if !conv.handleNotification(claudeMCPServersMethod, []byte(params)) {
			t.Fatalf("%s was not handled", claudeMCPServersMethod)
		}
	}
	if event := <-conv.events; len(event.MCPServers) != 1 || event.MCPServers[0] != (ports.ChatMCPServer{Name: "tracker", Status: "ready"}) {
		t.Fatalf("after sign-in = %+v", event)
	}
	conv.handleNotification(claudeMCPServersMethod, []byte(`{"sessionId":"claude-session","mcp_servers":[{"name":"tracker","status":"failed","error":"token exchange failed"}]}`))
	if event := <-conv.events; event.MCPServers[0] != (ports.ChatMCPServer{Name: "tracker", Status: "failed", Error: "token exchange failed"}) {
		t.Fatalf("a failed sign-in = %+v", event)
	}
	retried := []byte(`{"sessionId":"claude-session","mcp_servers":[{"name":"tracker","status":"failed","error":"invalid_grant"}]}`)
	conv.handleNotification(claudeMCPServersMethod, retried)
	if event := <-conv.events; event.MCPServers[0] != (ports.ChatMCPServer{Name: "tracker", Status: "failed", Error: "invalid_grant"}) {
		t.Fatalf("a new error = %+v", event)
	}
	conv.handleNotification(claudeMCPServersMethod, retried)
	timedOut := []byte(`{"sessionId":"claude-session","mcp_servers":[{"name":"tracker","status":"needs-auth","error":"The sign-in timed out. Start again.","failureReason":"signInFailed"}]}`)
	conv.handleNotification(claudeMCPServersMethod, timedOut)
	if event := <-conv.events; event.MCPServers[0] != (ports.ChatMCPServer{Name: "tracker", Status: "needs-auth", Error: "The sign-in timed out. Start again.", FailureReason: "signInFailed"}) {
		t.Fatalf("an expired sign-in = %+v", event)
	}
	conv.handleNotification(claudeMCPServersMethod, []byte(`{"sessionId":"claude-session","mcp_servers":[{"name":"tracker","status":"pending"}]}`))
	if event := <-conv.events; event.MCPServers[0] != (ports.ChatMCPServer{Name: "tracker", Status: "starting"}) {
		t.Fatalf("a new attempt = %+v", event)
	}
	conv.handleNotification(claudeMCPServersMethod, timedOut)
	if event := <-conv.events; event.MCPServers[0].Error != "The sign-in timed out. Start again." {
		t.Fatalf("a second expired sign-in = %+v", event)
	}
	select {
	case extra := <-conv.events:
		t.Fatalf("an unchanged or foreign list was reported: %+v", extra)
	default:
	}
}

func TestClaudePromptSuggestionBecomesChatEvent(t *testing.T) {
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "claude-session",
		events:    make(chan ports.ChatEvent, 8),
	}
	for _, params := range []string{
		`{"sessionId":"other-session","message":{"type":"prompt_suggestion","suggestion":"not ours"}}`,
		`{"sessionId":"claude-session","message":{"type":"prompt_suggestion","suggestion":"   "}}`,
		`{"sessionId":"claude-session","message":{"type":"prompt_suggestion","suggestion":" Run the tests \n"}}`,
	} {
		if !conv.handleNotification(claudeSDKMessageMethod, []byte(params)) {
			t.Fatalf("%s was not handled", claudeSDKMessageMethod)
		}
	}
	if event := <-conv.events; event.Kind != ports.ChatEventPromptSuggestion || event.Text != "Run the tests" {
		t.Fatalf("event = %+v", event)
	}
	select {
	case event := <-conv.events:
		t.Fatalf("unexpected event %+v", event)
	default:
	}
}

func TestClaudeToolServersKeepTheirOrigin(t *testing.T) {
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "claude-session",
		events:    make(chan ports.ChatEvent, 8),
	}
	conv.handleNotification(claudeMCPServersMethod, []byte(`{"sessionId":"claude-session","mcp_servers":[{"name":"tracker","status":"connected","url":"https://mcp.tracker.example/mcp?key=secret"}]}`))
	want := ports.ChatMCPServer{Name: "tracker", Status: "ready", Origin: "https://mcp.tracker.example"}
	if event := <-conv.events; len(event.MCPServers) != 1 || event.MCPServers[0] != want {
		t.Fatalf("event = %+v", event)
	}
	// The opening report has no address, which must not drop the one already known.
	conv.handleNotification(claudeSDKMessageMethod, []byte(`{"sessionId":"claude-session","message":{"type":"system","subtype":"init","mcp_servers":[{"name":"tracker","status":"connected"}]}}`))
	select {
	case event := <-conv.events:
		t.Fatalf("an unchanged server was reported: %+v", event)
	default:
	}
}

func TestHostedSDKWorkFactsLeaveDesktopHibernationUnchanged(t *testing.T) {
	for _, hosted := range []bool{false, true} {
		var observed []WorkState
		conv := &conversation{log: slog.New(slog.NewTextHandler(io.Discard, nil)), sessionID: "native", events: make(chan ports.ChatEvent, 16)}
		if hosted {
			conv.host = &HostOptions{WorkChanged: func(state WorkState) { observed = append(observed, state) }}
		}
		for _, name := range []string{"CronCreate", "ScheduleWakeup"} {
			conv.observeBackgroundTool(&toolState{id: name, status: "completed", rawInput: map[string]any{"cron": "* * * * *", "delaySeconds": float64(60)}, meta: map[string]any{"claudeCode": map[string]any{"toolName": name}}})
		}
		if can, err := conv.CanHibernate(context.Background()); err != nil || !can || conv.IdleTimeout() != 0 {
			t.Fatalf("hosted=%v hibernate=%v idle=%v err=%v", hosted, can, conv.IdleTimeout(), err)
		}
		notify := func(message string) {
			t.Helper()
			if err := conv.handleClaudeSDKMessage([]byte(`{"sessionId":"native","message":` + message + `}`)); err != nil {
				t.Fatal(err)
			}
		}
		notify(`{"type":"system","subtype":"task_started","task_id":"shell","run_id":"run","task_type":"local_bash"}`)
		notify(`{"type":"system","subtype":"task_started","task_id":"ambient","ambient":true}`)
		notify(`{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"shell","run_id":"run","task_type":"local_bash","description":"check [redacted] API_TOKEN=\"abc def\"ghi"},{"task_id":"ambient"}]}`)
		if !hosted {
			if len(conv.WorkState().Tasks) != 0 {
				t.Fatal("desktop gained hosted work tracking")
			}
			continue
		}
		if state := conv.WorkState(); len(state.Tasks) != 1 || state.Tasks[0].Kind != "shell" || state.Tasks[0].StartedAt == nil || state.Tasks[0].Description != "check [redacted]" {
			t.Fatalf("tasks=%+v", state.Tasks)
		}
		notify(`{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"shell","run_id":"run","task_type":"local_bash"},{"task_id":"later-ambient"}]}`)
		notify(`{"type":"system","subtype":"task_started","task_id":"later-ambient","skip_transcript":true}`)
		for _, task := range conv.WorkState().Tasks {
			if task.ID == "later-ambient" {
				t.Fatal("later ambient metadata left a task visible")
			}
		}
		notify(`{"type":"system","subtype":"task_notification","task_id":"shell","run_id":"old","status":"failed"}`)
		if state := conv.WorkState(); state.Tasks[0].State != "running" {
			t.Fatal("old run ended current task")
		}
		notify(`{"type":"system","subtype":"task_notification","task_id":"shell","run_id":"run","status":"failed","summary":"check failed"}`)
		if state := conv.WorkState(); state.Tasks[0].State != "failed" {
			t.Fatalf("state=%+v", state)
		}
		if got := observed[len(observed)-1].Finished; len(got) != 1 || got[0].Summary != "check failed" {
			t.Fatalf("finished=%+v", got)
		}
		notify(`{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"late","run_id":"late-run","task_type":"local_bash","description":"late failure"}]}`)
		notify(`{"type":"system","subtype":"background_tasks_changed","tasks":[]}`)
		notify(`{"type":"system","subtype":"task_notification","task_id":"late","run_id":"late-run","status":"failed"}`)
		found := false
		for _, task := range conv.WorkState().Tasks {
			if task.ID == "late" {
				found = task.State == "failed" && task.Description == "late failure" && task.StartedAt == nil
			}
		}
		if !found {
			t.Fatal("late task failure lost after inventory dropped it")
		}
		if len(observed[len(observed)-1].Finished) != 0 {
			t.Fatal("inventory removal and final status woke the same work twice")
		}

	}
}

func TestDesktopClaudeStateIgnoresExtraWorkFields(t *testing.T) {
	conv := &conversation{sessionID: "claude-session", events: make(chan ports.ChatEvent, 1)}
	params := []byte(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"idle","result":{},"tasks":"unexpected","patch":[],"status":false}}`)
	if err := conv.handleClaudeSDKMessage(params); err != nil {
		t.Fatal(err)
	}
	select {
	case event := <-conv.events:
		if event.Kind != ports.ChatEventProviderState || event.ThreadState == nil || event.ThreadState.Status != domain.ThreadStatusIdle {
			t.Fatalf("state=%+v", event)
		}
	default:
		t.Fatal("missing idle state")
	}
}

func TestHostedResultBoundaryStaysBetweenBufferedOutput(t *testing.T) {
	for _, hosted := range []bool{false, true} {
		conv := &conversation{sessionID: "native", activeTurn: "root", events: make(chan ports.ChatEvent, 8)}
		var observed uint64
		if hosted {
			conv.host = &HostOptions{WorkChanged: func(state WorkState) { observed = state.Results }}
		}
		conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: "root", Delta: "before"})
		if err := conv.handleClaudeSDKMessage([]byte(`{"sessionId":"native","message":{"type":"result","origin":{"kind":"human"}}}`)); err != nil {
			t.Fatal(err)
		}
		if hosted && observed != 1 {
			t.Fatalf("work callback did not advance ahead of the buffered output: %d", observed)
		}
		conv.emit(ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: "root", Delta: "after"})
		if e := <-conv.events; e.Delta != "before" {
			t.Fatalf("first event=%+v", e)
		}
		if hosted {
			e := <-conv.events
			var result WorkResult
			if e.Kind != "work.result" || e.ProviderTurnID != "root" || json.Unmarshal(e.Detail, &result) != nil || result.Sequence != 1 || result.Origin != "human" {
				t.Fatalf("boundary=%+v result=%+v", e, result)
			}
		}
		if e := <-conv.events; e.Delta != "after" {
			t.Fatalf("last event=%+v", e)
		}
		if len(conv.events) != 0 {
			t.Fatal("extra event")
		}
	}
}
