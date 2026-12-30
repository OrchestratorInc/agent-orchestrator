package claudenative

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

func TestStreamReconcilesFinalBlockAndReportsLoginFailure(t *testing.T) {
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{})
	c.turn = "one"
	for _, line := range []string{
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1"}},"uuid":"start"}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}},"uuid":"delta"}`,
		`{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"OK"}]},"uuid":"answer"}`,
		`{"type":"result","subtype":"success","is_error":false,"result":"OK","usage":{"input_tokens":2,"cache_read_input_tokens":12133,"cache_creation_input_tokens":14607,"output_tokens":4},"uuid":"end"}`,
		`{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"Not logged in · Please run /login","uuid":"failure"}`,
	} {
		var m frame
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatal(err)
		}
		if m.UUID == "failure" {
			c.turn = "two"
		}
		c.handle(m)
	}
	close(c.events)
	var events []ports.ChatEvent
	for e := range c.events {
		events = append(events, e)
	}
	if len(events) != 6 || events[0].Delta != "OK" || events[1].Text != "OK" || events[0].ProviderItemID != events[1].ProviderItemID || events[2].Usage.TotalTokens != 26746 || events[3].TurnState != domain.TurnStateCompleted || events[5].TurnState != domain.TurnStateFailed || events[5].Err == nil {
		t.Fatalf("unexpected events: %+v", events)
	}
	if u := events[2].Usage; u.InputTokens != 2 || u.CachedTokens != 26740 {
		t.Fatalf("wrong cache accounting: %+v", u)
	}
}

func TestStopPreservesProviderOutcome(t *testing.T) {
	for reason, want := range map[string]domain.TurnState{"completed": domain.TurnStateCompleted, "aborted_streaming": domain.TurnStateInterrupted, "aborted_tools": domain.TurnStateInterrupted} {
		c := conversation{interrupted: true}
		events, _ := c.finish(frame{Subtype: "success", Terminal: reason})
		if got := events[len(events)-1].TurnState; got != want {
			t.Errorf("%s: got %s, want %s", reason, got, want)
		}
	}
}

func TestSteerRequiresMatchingUserReplay(t *testing.T) {
	for _, confirm := range []bool{false, true} {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		r, w := io.Pipe()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: w})
		c.turn = "active"
		done := make(chan bool, 1)
		go func() {
			ref, err := c.Steer(ctx, "active", ports.ChatUserMessage{Text: "Continue."})
			done <- err == nil && ref.Taken
		}()
		var sent struct{ ID string }
		if err := json.NewDecoder(r).Decode(&sent); err != nil || sent.ID == "" {
			t.Fatal("missing steer id")
		}
		c.handle(frame{Type: "user", UUID: "other", IsReplay: true})
		c.handle(frame{Type: "user", UUID: sent.ID})
		if confirm {
			c.handle(frame{Type: "user", UUID: sent.ID, IsReplay: true})
		}
		restore := c.WithdrawPendingSteers()
		if <-done != confirm {
			t.Fatalf("wrong delivery status with replay=%t", confirm)
		}
		restore()
		cancel()
		_ = r.Close()
		_ = w.Close()
	}
}

func TestEarlyStopWaitsForClaudeAndBoundsMissingReplay(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r, w := io.Pipe()
		defer func() { _ = r.Close(); _ = w.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: w})
		c.turn = "active"
		c.accepted = make(chan struct{})
		done := make(chan error, 1)
		go func() { done <- c.Interrupt(t.Context(), "active") }()
		synctest.Wait()
		if c.interrupted {
			t.Fatal("interrupt sent before prompt acceptance")
		}
		c.handle(frame{Type: "user", UUID: "active", IsReplay: true})
		select {
		case ev := <-c.events:
			if ev.Kind != ports.ChatEventTurnStarted || ev.ProviderTurnID != "active" {
				t.Fatalf("unexpected start event: %+v", ev)
			}
		default:
			t.Fatal("missing turn started event")
		}
		var sent struct {
			Turn, ID string
			Data     struct{ Request struct{ Subtype string } }
		}
		if err := json.NewDecoder(r).Decode(&sent); err != nil || sent.Turn != "active" || sent.Data.Request.Subtype != "interrupt" {
			t.Fatalf("unexpected interrupt %+v: %v", sent, err)
		}
		c.mu.Lock()
		c.calls[sent.ID] <- reply{Subtype: "success"}
		c.mu.Unlock()
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		c.clearTurn()
		c.turn = "running-state"
		c.accepted = make(chan struct{})
		c.handle(frame{Type: "system", Subtype: "session_state_changed", State: "running"})
		if c.accepted != nil {
			t.Fatal("session_state_changed running did not confirm turn")
		}
		if ev := <-c.events; ev.Kind != ports.ChatEventTurnStarted || ev.ProviderTurnID != "running-state" {
			t.Fatalf("unexpected running-state start event: %+v", ev)
		}
		if ev := <-c.events; ev.Kind != ports.ChatEventProviderState {
			t.Fatalf("unexpected provider state event: %+v", ev)
		}
		c.clearTurn()
		c.turn = "second"
		c.accepted = make(chan struct{})
		if err := c.Interrupt(t.Context(), "second"); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("missing deadline: %v", err)
		}
		if c.turn != "second" {
			t.Fatal("discarded an unconfirmed turn")
		}
	})
}

func TestCommittedReplayDoesNotHideNextTurn(t *testing.T) {
	r, w := io.Pipe()
	defer func() { _ = w.Close(); _ = r.Close() }()
	sent, stdin := io.Pipe()
	defer func() { _ = sent.Close(); _ = stdin.Close() }()
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{
		Stdin: stdin, Stdout: r, Reconnected: true, Claude: &persistenthost.ClaudeState{Turn: "old", Result: "committed"},
	})
	defer func() { _ = c.Close() }()
	ready := make(chan error, 1)
	go func() { ready <- c.ActivateLiveReconnect(t.Context(), "") }()
	var ack struct{ Type, ID string }
	if err := json.NewDecoder(sent).Decode(&ack); err != nil || ack.Type != "ao_ack" || ack.ID != "committed" {
		t.Fatalf("unexpected receipt %+v: %v", ack, err)
	}
	if err := <-ready; err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	c.turn = "next"
	c.mu.Unlock()
	_, err := io.WriteString(w, `{"type":"control_request","request_id":"old","request":{"subtype":"can_use_tool","tool_name":"Write"}}
{"type":"result","uuid":"committed","subtype":"success"}
{"type":"assistant","uuid":"new","message":{"id":"new","content":[{"type":"text","text":"next"}]}}
`)
	if err != nil {
		t.Fatal(err)
	}
	if e := <-c.Events(); e.Kind != ports.ChatEventMessageCompleted || e.Text != "next" || e.ProviderTurnID != "next" {
		t.Fatalf("unexpected replay %+v", e)
	}
}

func TestReplayDoesNotReviveTaskFailures(t *testing.T) {
	sent, stdin := io.Pipe()
	defer func() { _ = sent.Close() }()
	replay := `{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"old","run_id":"1"}]}
{"type":"system","subtype":"task_notification","task_id":"job","run_id":"1","status":"failed"}
`
	live := `{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"job","run_id":"1"},{"task_id":"other","run_id":"2"}]}
{"type":"system","subtype":"task_updated","task_id":"other","run_id":"2","patch":{"status":"failed"}}
`
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{
		Stdin: stdin, Stdout: strings.NewReader(replay + live), Reconnected: true,
		Claude: &persistenthost.ClaudeState{ReplayBytes: int64(len(replay))},
	})
	c.updateTasks(frame{Subtype: "background_tasks_changed", Tasks: []task{{ID: "job", Run: "1"}}})
	c.startReader()
	for range c.Events() {
	}
	tasks, err := c.BackgroundTasks(t.Context())
	if err != nil || len(tasks) != 1 || tasks[0].ID != "other" || tasks[0].State != "failed" {
		t.Fatalf("tasks after replay: %+v, %v", tasks, err)
	}
	c.updateTasks(frame{Subtype: "background_tasks_changed", Tasks: []task{{ID: "job", Run: "3"}}})
	if job, ok := c.tasks.Get("job"); !ok || job.RunID != "3" || job.State != "running" {
		t.Fatalf("lost a new run: %+v", job)
	}
}

func TestSideEditClaimsOnlyWrittenFiles(t *testing.T) {
	dir := t.TempDir()
	var s stream
	var start, end frame
	for raw, dest := range map[string]*frame{
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Write","id":"edit","input":{"file_path":"note.txt","content":"Fern"}}]}}`: &start,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"edit","content":"OK"}]}}`:                                            &end,
	} {
		if err := json.Unmarshal([]byte(raw), dest); err != nil {
			t.Fatal(err)
		}
	}
	s.consume(start, dir)
	events := s.consume(end, dir)
	var detail struct {
		Files []struct{ Path, Patch string }
	}
	if len(events) != 2 || events[0].ActivityKind != domain.ActivityKindFileChange || json.Unmarshal(events[0].Detail, &detail) != nil || len(detail.Files) != 1 || detail.Files[0].Path != filepath.Join(dir, "note.txt") || !strings.Contains(detail.Files[0].Patch, "+Fern") {
		t.Fatalf("missing edit detail: %+v", events)
	}
	end.Message.Content = json.RawMessage(`[{"type":"tool_result","tool_use_id":"edit","is_error":true}]`)
	s.consume(start, dir)
	if events := s.consume(end, dir); len(events) != 1 || strings.Contains(string(events[0].Detail), `"files"`) {
		t.Fatalf("claimed a failed edit: %+v", events)
	}
}

func TestFailedEphemeralStartPreservesExistingChat(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "claude-existing"), 0o700); err != nil {
		t.Fatal(err)
	}
	failure := errors.New("prepare failed")
	d := &driver{native: true}
	_, err := d.Start(t.Context(), ports.ChatStartConfig{
		DataDir: dir, Ephemeral: true, WorkspacePath: t.TempDir(),
		PrepareEnv: func(context.Context) (map[string]string, error) { return nil, failure },
	})
	if !errors.Is(err, failure) {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "claude-existing" {
		t.Fatalf("unexpected chat directories after failure: %v, %v", entries, err)
	}
}

func TestClaudeStartupFailureReachesCaller(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sent, stdin := io.Pipe()
		defer func() { _ = sent.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{
			Stdin: stdin, Stdout: strings.NewReader(`{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Not logged in"]}
`),
		})
		c.startReader()
		if err := c.initialize(t.Context(), object{"subtype": "initialize"}); !errors.Is(err, ports.ErrChatAuthRequired) {
			t.Fatalf("lost launch failure: %v", err)
		}
	})
}

func TestClaudeMCPStatusAfterToggle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sent, stdin := io.Pipe()
		r, w := io.Pipe()
		defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
		c.startReader()
		defer func() { _ = c.Close() }()
		decoder := json.NewDecoder(sent)
		replyTo := func(want string, body object) {
			t.Helper()
			var q struct {
				ID      string `json:"request_id"`
				Request struct{ Subtype string }
			}
			if err := decoder.Decode(&q); err != nil || q.Request.Subtype != want {
				t.Fatalf("expected %s: %+v, %v", want, q, err)
			}
			if err := json.NewEncoder(w).Encode(object{"type": "control_response", "response": object{"request_id": q.ID, "subtype": "success", "response": body}}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := io.WriteString(w, `{"type":"system","subtype":"init","mcp_servers":[{"name":"test","status":"connected"}]}
`); err != nil {
			t.Fatal(err)
		}
		if e := <-c.Events(); len(e.MCPServers) != 1 || e.MCPServers[0].Status != "ready" {
			t.Fatalf("initial report: %+v", e)
		}
		replyTo("mcp_status", object{"mcpServers": []object{{"name": "test", "status": "connected", "config": object{"url": "https://mcp.example/path?private"}}}})
		if e := <-c.Events(); len(e.MCPServers) != 1 || e.MCPServers[0].Origin != "https://mcp.example" {
			t.Fatalf("unsafe origin: %+v", e)
		}
		done := make(chan error, 1)
		go func() { done <- c.SetMCPServerEnabled(t.Context(), "test", false) }()
		replyTo("mcp_toggle", object{})
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		replyTo("mcp_status", object{"mcpServers": []object{}})
		if e := <-c.Events(); len(e.MCPServers) != 1 || e.MCPServers[0].Status != "disabled" {
			t.Fatalf("stale report: %+v", e)
		}
		go func() { _, err := c.SignInMCPServer(t.Context(), "test"); done <- err }()
		replyTo("mcp_authenticate", object{"authUrl": "https://mcp.example/login"})
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		replyTo("mcp_status", object{"mcpServers": []object{{"name": "test", "status": "needs-auth"}}})
		if e := <-c.Events(); len(e.MCPServers) != 1 || e.MCPServers[0].Status != "starting" {
			t.Fatalf("missing sign-in progress: %+v", e)
		}
		replyTo("mcp_status", object{})
		if e := <-c.Events(); len(e.MCPServers) != 1 || e.MCPServers[0].FailureReason != "signInFailed" {
			t.Fatalf("sign-in left pending: %+v", e)
		}
	})
}

func TestForkCleanupProtectsParentTranscript(t *testing.T) {
	const parent = "3561ba4b-a075-45d1-9e38-8a6295c55aa4"
	const child = "46d939f8-a316-4988-9779-e39863d9db53"
	dir := t.TempDir()
	project := filepath.Join(dir, "projects", "example")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	path := func(id string) string { return filepath.Join(project, id+".jsonl") }
	if err := os.WriteFile(path(parent), []byte(parent), 0o600); err != nil {
		t.Fatal(err)
	}
	c := conversation{driver: &driver{plugin: claudecode.New()}, info: catalog{ID: parent}, cfg: ports.ChatStartConfig{
		SessionID: "main", Env: map[string]string{"CLAUDE_CONFIG_DIR": dir},
	}}
	refuse := func(id string) {
		t.Helper()
		if err := c.DeleteFork(t.Context(), id); err == nil {
			t.Fatalf("accepted unsafe deletion of %s", id)
		}
	}
	for _, id := range []string{strings.ToUpper(parent), strings.ReplaceAll(parent, "-", ""), "{" + parent + "}", "urn:uuid:" + parent} {
		refuse(id)
	}
	for _, link := range []func(string, string) error{os.Link, os.Symlink} {
		if err := link(path(parent), path(child)); err != nil {
			if errors.Is(err, os.ErrPermission) {
				continue
			}
			t.Fatal(err)
		}
		refuse(child)
		if err := os.Remove(path(child)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(path(child), []byte(child), 0o600); err != nil {
		t.Fatal(err)
	}
	c.info.ID = "421cfcbe-f7c4-4441-97a8-33cd4722d618"
	refuse(child)
	if b, err := os.ReadFile(path(child)); err != nil || string(b) != child {
		t.Fatal("child changed without a parent")
	}
	c.info.ID = parent
	if err := c.DeleteFork(t.Context(), child); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path(child)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("child still exists: %v", err)
	}
	if b, err := os.ReadFile(path(parent)); err != nil || string(b) != parent {
		t.Fatal("parent transcript changed")
	}
}

func TestCapabilitiesAndConfigOptionsParity(t *testing.T) {
	caps := capabilities()
	if !caps.Has(ports.ChatCapabilityConfigOptions) || !caps.Has(ports.ChatCapabilitySkills) {
		t.Fatalf("missing capabilities: config_options=%v skills=%v", caps.Has(ports.ChatCapabilityConfigOptions), caps.Has(ports.ChatCapabilitySkills))
	}
	sent, stdin := io.Pipe()
	r, w := io.Pipe()
	defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
	c.info.Models = []struct {
		Value, DisplayName, ResolvedModel string
		SupportedEffortLevels             []string
	}{
		{Value: "opus", DisplayName: "Opus 5.6", ResolvedModel: "claude-opus-5-6", SupportedEffortLevels: []string{"low", "high"}},
		{Value: "haiku", DisplayName: "Haiku 5.5", ResolvedModel: "claude-haiku-5-5"},
	}
	c.startReader()
	defer func() { _ = c.Close() }()
	dec := json.NewDecoder(sent)
	done := make(chan error, 1)
	go func() {
		opts, err := c.SetConfigOption(t.Context(), "model", ports.ChatConfigOptionValue{Select: "claude-haiku-5-5"})
		if err == nil && (len(opts) == 0 || opts[0].Current.Select != "haiku") {
			err = errors.New("model did not resolve to haiku")
		}
		done <- err
	}()
	var q struct {
		ID      string `json:"request_id"`
		Request struct{ Subtype, Model string }
	}
	if err := dec.Decode(&q); err != nil || q.Request.Subtype != "set_model" || q.Request.Model != "haiku" {
		t.Fatalf("unexpected control request %+v: %v", q, err)
	}
	if err := json.NewEncoder(w).Encode(object{"type": "control_response", "response": object{"request_id": q.ID, "subtype": "success", "response": object{}}}); err != nil {
		t.Fatal(err)
	}
	var sessionMsg struct{ Type string }
	if err := dec.Decode(&sessionMsg); err != nil || sessionMsg.Type != "ao_session" {
		t.Fatalf("expected ao_session, got %+v: %v", sessionMsg, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if ev := <-c.Events(); ev.Kind != ports.ChatEventConfigOptions {
		t.Fatalf("expected config options event, got %+v", ev)
	}
	flag := true
	if _, err := c.SetConfigOption(t.Context(), "model", ports.ChatConfigOptionValue{Boolean: &flag}); !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("expected ErrChatConfigOptionInvalid for boolean value, got %v", err)
	}
}

func TestNoFileEditsEnforcesPolicyAndAutoAllowsPermittedCalls(t *testing.T) {
	dataDir := t.TempDir()
	ws := t.TempDir()
	artifacts := sessionartifacts.Dir(dataDir, "orch-1")
	c := newConversation(&driver{}, ports.ChatStartConfig{
		SessionID: "orch-1", DataDir: dataDir, WorkspacePath: ws,
		Permissions: ports.PermissionModeBypassPermissions, NoFileEdits: true,
	}, &persistenthost.Transport{})

	events, ans := c.permission(frame{
		RequestID: "r1",
		Request:   request{Subtype: "can_use_tool", Tool: "NotebookEdit", Input: object{"notebook_path": filepath.Join(ws, "nb.ipynb")}},
	})
	if ans["behavior"] != "deny" || !strings.HasPrefix(str(ans, "message"), "Blocked by Orchestrator, not by the user: ") {
		t.Fatalf("expected orchestrator deny for workspace NotebookEdit: %+v", ans)
	}
	if len(events) != 1 || events[0].ActivityKind != domain.ActivityKindSystem || !strings.HasPrefix(events[0].Summary, "Blocked by Orchestrator, not by you: ") {
		t.Fatalf("expected blocked chat notice, got %+v", events)
	}

	events, ans = c.permission(frame{
		RequestID: "r2",
		Request:   request{Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "git push origin main"}},
	})
	if ans["behavior"] != "deny" || len(events) != 1 {
		t.Fatalf("expected git push denial: ans=%+v events=%+v", ans, events)
	}

	for _, req := range []request{
		{Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "git status"}},
		{Subtype: "can_use_tool", Tool: "Write", Input: object{"file_path": filepath.Join(artifacts, "plan.md"), "content": "ok"}},
		{Subtype: "can_use_tool", Tool: "Read", Input: object{"file_path": filepath.Join(ws, "main.go")}},
	} {
		events, ans = c.permission(frame{RequestID: "ok-" + req.Tool, Request: req})
		if ans["behavior"] != "allow" || len(events) != 0 {
			t.Fatalf("%s should auto-allow in bypass mode: ans=%+v events=%+v", req.Tool, ans, events)
		}
	}

	events, ans = c.permission(frame{
		RequestID: "q1",
		Request: request{Subtype: "can_use_tool", Tool: "AskUserQuestion", Input: object{
			"questions": []any{object{"header": "Scope", "question": "Proceed?", "options": []any{object{"label": "Yes", "description": "Continue"}}}},
		}},
	})
	if ans != nil || len(events) != 1 || events[0].Kind != ports.ChatEventInputRequested {
		t.Fatalf("AskUserQuestion must still park for human input: ans=%+v events=%+v", ans, events)
	}

	c.SetApprovalMode(ports.PermissionModeDefault, 1)
	events, ans = c.permission(frame{
		RequestID: "r3",
		Request:   request{Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "git status"}},
	})
	if ans != nil || len(events) != 1 || events[0].Kind != ports.ChatEventApprovalRequested {
		t.Fatalf("expected approval card after switching to default mode: ans=%+v events=%+v", ans, events)
	}
}

func TestAutoModeNeverFallsBackToAcceptEdits(t *testing.T) {
	for _, tc := range []struct {
		name       string
		reply      object
		wantReason string
	}{
		{
			name:       "downgrade to acceptEdits forced to default",
			reply:      object{"subtype": "success", "response": object{"mode": "acceptEdits"}},
			wantReason: "The selected model does not support Auto mode",
		},
		{
			name:       "settings refusal",
			reply:      object{"subtype": "error", "error": "Cannot set permission mode to auto: auto mode disabled by settings"},
			wantReason: "Turned off in Claude's settings",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sent, stdin := io.Pipe()
			r, w := io.Pipe()
			defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
			c := newConversation(&driver{plugin: claudecode.New()}, ports.ChatStartConfig{
				WorkspacePath: t.TempDir(), Env: map[string]string{"CLAUDE_CONFIG_DIR": t.TempDir()},
				Permissions: ports.PermissionModeAuto,
			}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
			c.info.ID = "sess-1"
			c.startReader()
			defer func() { _ = c.Close() }()
			dec := json.NewDecoder(sent)
			done := make(chan error, 1)
			go func() {
				done <- c.initialize(t.Context(), object{"subtype": "initialize"})
			}()
			readReq := func() (string, string, string) {
				t.Helper()
				var q struct {
					Type    string
					ID      string `json:"request_id"`
					Request struct{ Subtype, Mode string }
				}
				if err := dec.Decode(&q); err != nil {
					t.Fatal(err)
				}
				return q.Type, q.ID, q.Request.Subtype + ":" + q.Request.Mode
			}
			_, id, op := readReq()
			if op != "initialize:" {
				t.Fatalf("expected initialize, got %s", op)
			}
			_ = json.NewEncoder(w).Encode(object{"type": "control_response", "response": object{
				"request_id": id, "subtype": "success",
				"response": object{
					"models": []any{}, "commands": []any{}, "settings_applied": true,
					"account": object{"apiProvider": "firstParty", "subscriptionType": "max"},
				},
			}})
			_, id, op = readReq()
			if op != "set_permission_mode:auto" {
				t.Fatalf("expected set_permission_mode:auto, got %s", op)
			}
			reply := maps.Clone(tc.reply)
			reply["request_id"] = id
			_ = json.NewEncoder(w).Encode(object{"type": "control_response", "response": reply})
			if tc.reply["subtype"] == "success" {
				_, id, op = readReq()
				if op != "set_permission_mode:default" {
					t.Fatalf("expected forced default after acceptEdits fallback, got %s", op)
				}
				_ = json.NewEncoder(w).Encode(object{"type": "control_response", "response": object{"request_id": id, "subtype": "success", "response": object{"mode": "default"}}})
			}
			typ, _, _ := readReq()
			if typ != "ao_session" {
				t.Fatalf("expected ao_session, got %s", typ)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			opts, _ := c.ListConfigOptions(t.Context())
			var autoChoice ports.ChatConfigOptionChoice
			for _, o := range opts {
				if o.ID == "mode" {
					if o.Current.Select != "default" {
						t.Fatalf("mode = %q, want default", o.Current.Select)
					}
					for _, ch := range o.Choices {
						if ch.Value == "auto" {
							autoChoice = ch
						}
					}
				}
			}
			if autoChoice.UnavailableReason != tc.wantReason {
				t.Fatalf("auto UnavailableReason = %q, want %q", autoChoice.UnavailableReason, tc.wantReason)
			}
		})
	}
}

func TestSteerPriorityRespectsOriginAndBlockingTasks(t *testing.T) {
	readPriority := func(t *testing.T, c *conversation, msg ports.ChatUserMessage) string {
		t.Helper()
		r, w := io.Pipe()
		defer func() { _ = r.Close(); _ = w.Close() }()
		c.proc = &persistenthost.Transport{Stdin: w}
		c.turn = "active"
		done := make(chan struct{})
		go func() {
			defer close(done)
			_, _ = c.Steer(t.Context(), "active", msg)
		}()
		var sent struct {
			ID   string
			Data struct{ Priority string }
		}
		if err := json.NewDecoder(r).Decode(&sent); err != nil {
			t.Fatal(err)
		}
		c.handle(frame{Type: "user", UUID: sent.ID, IsReplay: true})
		<-done
		return sent.Data.Priority
	}

	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{})
	if got := readPriority(t, c, ports.ChatUserMessage{Text: "report", Origin: domain.MessageOriginAutomation}); got != "next" {
		t.Fatalf("automation steer priority = %q, want next", got)
	}
	if got := readPriority(t, c, ports.ChatUserMessage{Text: "user steer", Origin: domain.MessageOriginHuman}); got != "now" {
		t.Fatalf("idle user steer priority = %q, want now", got)
	}
	c.handle(frame{Type: "system", Subtype: "task_started", TaskID: "fg-1", RunID: "r1"})
	if got := readPriority(t, c, ports.ChatUserMessage{Text: "during fg task", Origin: domain.MessageOriginHuman}); got != "next" {
		t.Fatalf("foreground task steer priority = %q, want next", got)
	}
	c.handle(frame{Type: "system", Subtype: "background_tasks_changed", Tasks: []task{{ID: "fg-1", Run: "r1", Kind: "local_bash"}}})
	if got := readPriority(t, c, ports.ChatUserMessage{Text: "after backgrounded", Origin: domain.MessageOriginHuman}); got != "now" {
		t.Fatalf("background task steer priority = %q, want now", got)
	}
}

func TestBackgroundTasksLiveOutputAmbientAndHibernationGrace(t *testing.T) {
	taskDir := t.TempDir()
	shellOut := filepath.Join(taskDir, "bg1.output")
	monOut := filepath.Join(taskDir, "mon1.output")
	if err := os.WriteFile(shellOut, []byte("line 1\nline 2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(monOut, []byte("mon ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{SharedClaude: true})
	if got := c.IdleTimeout(); got != 2*time.Minute {
		t.Fatalf("IdleTimeout = %v, want 2m", got)
	}
	if got := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{}).IdleTimeout(); got != 0 {
		t.Fatalf("non-shared IdleTimeout = %v, want 0", got)
	}
	c.turn = "t1"
	c.handle(frame{Type: "assistant", Message: struct {
		ID      string
		Model   string
		Content json.RawMessage
		Usage   usage
	}{Content: json.RawMessage(`[{"type":"tool_use","id":"call-sh","name":"Bash","input":{"command":"sleep 30"}},{"type":"tool_use","id":"call-mon","name":"Monitor","input":{"command":"tail -f log"}}]`)}})
	c.handle(frame{
		Type:       "user",
		ToolResult: json.RawMessage(`{"backgroundTaskId":"bg1"}`),
		Message: struct {
			ID      string
			Model   string
			Content json.RawMessage
			Usage   usage
		}{Content: json.RawMessage(`[{"type":"tool_result","tool_use_id":"call-sh","content":"Command running in background. Output is being written to: ` + shellOut + `."}]`)},
	})
	c.handle(frame{
		Type:       "user",
		ToolResult: json.RawMessage(`{"taskId":"mon1"}`),
		Message: struct {
			ID      string
			Model   string
			Content json.RawMessage
			Usage   usage
		}{Content: json.RawMessage(`[{"type":"tool_result","tool_use_id":"call-mon","content":"Monitor started"}]`)},
	})
	c.handle(frame{Type: "system", Subtype: "task_started", TaskID: "amb1", SkipTranscript: true})
	c.handle(frame{Type: "system", Subtype: "background_tasks_changed", Tasks: []task{
		{ID: "bg1", Run: "r1", Kind: "local_bash", Description: "wait"},
		{ID: "mon1", Run: "r1", Kind: "local_bash", Description: "watch"},
		{ID: "amb1", Run: "r1", Kind: "local_agent", Description: "hidden"},
	}})
	tasks, err := c.BackgroundTasks(t.Context())
	if err != nil || len(tasks) != 2 {
		t.Fatalf("tasks = %+v, err=%v", tasks, err)
	}
	if tasks[0].ID != "bg1" || tasks[0].Command != "sleep 30" || tasks[1].ID != "mon1" || tasks[1].Command != "tail -f log" {
		t.Fatalf("missing sanitized commands: %+v", tasks)
	}
	out, err := c.BackgroundTaskOutput(t.Context(), "bg1")
	if err != nil || !strings.Contains(out.Text, "line 2") {
		t.Fatalf("live shell output = %+v, %v", out, err)
	}
	out, err = c.BackgroundTaskOutput(t.Context(), "mon1")
	if err != nil || !strings.Contains(out.Text, "mon ok") {
		t.Fatalf("live monitor output = %+v, %v", out, err)
	}

	c.turn = ""
	c.handle(frame{Type: "system", Subtype: "status", Status: "compacting"})
	if ok, _ := c.CanHibernate(t.Context()); ok {
		t.Fatal("allowed hibernation while compacting")
	}
	c.handle(frame{Type: "system", Subtype: "status", Status: ""})
	c.handle(frame{Type: "system", Subtype: "task_notification", TaskID: "bg1", RunID: "r1", Status: "completed"})
	c.handle(frame{Type: "system", Subtype: "task_notification", TaskID: "mon1", RunID: "r1", Status: "completed"})
	if ok, _ := c.CanHibernate(t.Context()); ok {
		t.Fatal("allowed hibernation inside 10s post-task grace window")
	}
	c.mu.Lock()
	c.taskEndedAt = time.Now().Add(-11 * time.Second)
	c.mu.Unlock()
	if ok, _ := c.CanHibernate(t.Context()); !ok {
		t.Fatal("blocked hibernation after grace window elapsed")
	}

	sent, stdin := io.Pipe()
	r, w := io.Pipe()
	defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
	sc := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
	sc.startReader()
	defer func() { _ = sc.Close() }()
	sc.handle(frame{Type: "system", Subtype: "background_tasks_changed", Tasks: []task{{ID: "race1", Run: "r1", Kind: "local_bash"}}})
	stopErr := make(chan error, 1)
	go func() { stopErr <- sc.StopBackgroundTask(t.Context(), "race1") }()
	var q struct {
		ID      string `json:"request_id"`
		Request struct{ Subtype string }
	}
	if err := json.NewDecoder(sent).Decode(&q); err != nil || q.Request.Subtype != "stop_task" {
		t.Fatalf("expected stop_task, got %+v: %v", q, err)
	}
	_ = json.NewEncoder(w).Encode(object{"type": "control_response", "response": object{"request_id": q.ID, "subtype": "error", "error": "already stopped"}})
	_, _ = io.WriteString(w, `{"type":"system","subtype":"task_notification","task_id":"race1","run_id":"r1","status":"stopped"}`+"\n")
	if err := <-stopErr; !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
		t.Fatalf("expected ErrBackgroundTaskNotStoppable after task settled, got %v", err)
	}
}

func TestToolKindsMultiEditSubagentStreamingAndModelReroute(t *testing.T) {
	ws := t.TempDir()
	aliases := claudeacp.NewAliasCatalog()
	aliases.Record("s1", []ports.AgentModelInfo{{ID: "claude-opus-5-6"}})
	c := newConversation(&driver{aliases: aliases}, ports.ChatStartConfig{SessionID: "s1", WorkspacePath: ws, Model: "opus"}, &persistenthost.Transport{})
	c.info.Model = "opus"
	c.turn = "t1"
	c.turnModel = "opus"

	for _, line := range []string{
		`{"type":"assistant","message":{"id":"m1","model":"claude-opus-4-8","content":[{"type":"tool_use","id":"read1","name":"Read","input":{"file_path":"a.go"}},{"type":"tool_use","id":"me1","name":"MultiEdit","input":{"file_path":"a.go","edits":[{"old_string":"a","new_string":"b"},{"old_string":"c","new_string":"d\ne"}]}},{"type":"tool_use","id":"ed2","name":"Edit","input":{"file_path":"a.go","old_string":"x","new_string":"y"}},{"type":"tool_use","id":"nb1","name":"NotebookEdit","input":{"notebook_path":"nb.ipynb","new_source":"print(1)"}}]}}`,
		`{"type":"user","tool_use_result":{"originalFile":"a\nc\nx"},"message":{"content":[{"type":"tool_result","tool_use_id":"me1","content":"ok"}]}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"ed2","content":"ok"}]}}`,
		`{"type":"stream_event","parent_tool_use_id":"agent1","event":{"type":"message_start","message":{"id":"sub1"}}}`,
		`{"type":"stream_event","parent_tool_use_id":"agent1","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi "}}}`,
		`{"type":"stream_event","parent_tool_use_id":"agent1","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}}`,
		`{"type":"assistant","parent_tool_use_id":"agent1","message":{"id":"sub1","content":[{"type":"text","text":"hi there"}]}}`,
		`{"type":"result","subtype":"success","is_error":false,"uuid":"res1"}`,
	} {
		var m frame
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatal(err)
		}
		c.handle(m)
	}
	close(c.events)
	var readKind domain.ActivityKind
	var nbSummary string
	var lastDiff *ports.ChatTurnDiff
	var subText []string
	var reroute *ports.ChatModelReroute
	for ev := range c.events {
		switch {
		case ev.ProviderItemID == "read1" && ev.Kind == ports.ChatEventActivityStarted:
			readKind = ev.ActivityKind
		case ev.ProviderItemID == "nb1" && ev.Kind == ports.ChatEventActivityStarted:
			nbSummary = ev.Summary
		case ev.Kind == ports.ChatEventTurnDiff:
			lastDiff = ev.Diff
		case ev.Kind == ports.ChatEventActivityText && ev.ProviderItemID == "agent1":
			subText = append(subText, ev.Delta)
		case ev.Kind == ports.ChatEventModelRerouted:
			reroute = ev.Reroute
		}
	}
	if readKind != domain.ActivityKindMCPTool {
		t.Fatalf("Read ActivityKind = %s, want mcp_tool", readKind)
	}
	if nbSummary != "NotebookEdit nb.ipynb" {
		t.Fatalf("NotebookEdit summary = %q", nbSummary)
	}
	if lastDiff == nil || len(lastDiff.Files) != 1 || lastDiff.Files[0].Additions != 4 || lastDiff.Files[0].Deletions != 3 {
		t.Fatalf("unexpected aggregated MultiEdit+Edit diff: %+v", lastDiff)
	}
	if strings.Join(subText, "") != "hi there" || len(subText) != 2 {
		t.Fatalf("subagent text streamed=%q (chunks=%d), want 2 non-duplicated chunks", strings.Join(subText, ""), len(subText))
	}
	if reroute == nil || reroute.FromModel != "opus" || reroute.ToModel != "claude-opus-4-8" {
		t.Fatalf("missing model reroute event: %+v", reroute)
	}

	_, tooOldErr := (frame{IsError: true, Result: "API Error: 400 Claude Code 2.1.100 does not support this model; version 2.1.350 or newer is required"}).failure("opus")
	if !errors.Is(tooOldErr, ports.ErrAgentVersionTooOld) {
		t.Fatalf("expected ErrAgentVersionTooOld, got %v", tooOldErr)
	}
}

func TestReadHistoryWalksActiveBranchAndCompaction(t *testing.T) {
	dir := t.TempDir()
	project := filepath.Join(dir, "projects", "example")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	const sessionID = "3561ba4b-a075-45d1-9e38-8a6295c55aa4"
	writeTranscript := func(lines []string) []ports.ChatEvent {
		t.Helper()
		if err := os.WriteFile(filepath.Join(project, sessionID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		c := newConversation(&driver{plugin: claudecode.New()}, ports.ChatStartConfig{
			WorkspacePath: t.TempDir(), Env: map[string]string{"CLAUDE_CONFIG_DIR": dir},
		}, &persistenthost.Transport{})
		c.info.ID = sessionID
		events, err := c.ReadHistory(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return events
	}

	events := writeTranscript([]string{
		`{"type":"user","uuid":"u0","parentUuid":"","message":{"content":"first"}}`,
		`{"type":"assistant","uuid":"a0-dead","parentUuid":"u0","message":{"id":"mdead","content":[{"type":"text","text":"abandoned"}]}}`,
		`{"type":"assistant","uuid":"a0","parentUuid":"u0","message":{"id":"m0","content":[{"type":"text","text":"answer 0"}]}}`,
		`{"type":"system","subtype":"compact_boundary","uuid":"b1","parentUuid":"","logicalParentUuid":"a0","compactMetadata":{"preservedMessages":{"anchorUuid":"sum1","uuids":["a0"]}}}`,
		`{"type":"user","uuid":"sum1","parentUuid":"b1","isCompactSummary":true,"message":{"content":"This session is being continued from a previous conversation that ran out of context."}}`,
		`{"type":"user","uuid":"cmd1","parentUuid":"sum1","message":{"content":"<local-command-stdout>compacted</local-command-stdout>"}}`,
		`{"type":"user","uuid":"u1","parentUuid":"cmd1","message":{"content":"second"}}`,
		`{"type":"assistant","uuid":"syn1","parentUuid":"u1","message":{"id":"msyn","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}`,
		`{"type":"assistant","uuid":"a1","parentUuid":"syn1","message":{"id":"m1","content":[{"type":"text","text":"answer 1"}]}}`,
	})
	var texts []string
	for _, ev := range events {
		if ev.Kind == ports.ChatEventUserMessageCompleted || ev.Kind == ports.ChatEventMessageCompleted {
			texts = append(texts, ev.Text)
		}
	}
	if strings.Join(texts, "|") != "second|answer 1" {
		t.Fatalf("post-compaction replay = %v, want [second answer 1]", texts)
	}

	events = writeTranscript([]string{
		`{"type":"user","uuid":"u0","parentUuid":"","message":{"content":"keep me"}}`,
		`{"type":"assistant","uuid":"a0","parentUuid":"u0","message":{"id":"m0","content":[{"type":"text","text":"reply 0"}]}}`,
		`{"type":"system","subtype":"compact_boundary","uuid":"b1","parentUuid":"","logicalParentUuid":"a0","compactMetadata":{"preservedMessages":{"anchorUuid":"sum1","uuids":["a0"]}}}`,
		`{"type":"user","uuid":"sum1","parentUuid":"b1","isCompactSummary":true,"message":{"content":"This session is being continued from a previous conversation that ran out of context."}}`,
	})
	texts = nil
	for _, ev := range events {
		if ev.Kind == ports.ChatEventUserMessageCompleted || ev.Kind == ports.ChatEventMessageCompleted {
			texts = append(texts, ev.Text)
		}
	}
	if strings.Join(texts, "|") != "keep me|reply 0" {
		t.Fatalf("compaction without follow-up prompt = %v, want [keep me reply 0]", texts)
	}

	var logged bytes.Buffer
	if err := os.WriteFile(filepath.Join(project, sessionID+".jsonl"), []byte(strings.Join([]string{
		`{"type":"user","uuid":"u0","parentUuid":"","message":{"content":"hello"}}`,
		`{"type":"assistant","uuid":"a0","parentUuid":"u0","message":{"id":"m0","content":[{"type":"text","text":"world"}]}}`,
		`{"type":"assistant","uuid":"cut-off`,
	}, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newConversation(&driver{plugin: claudecode.New(), log: slog.New(slog.NewTextHandler(&logged, nil))}, ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Env: map[string]string{"CLAUDE_CONFIG_DIR": dir},
	}, &persistenthost.Transport{})
	c.info.ID = sessionID
	events, err := c.ReadHistory(t.Context())
	if err != nil {
		t.Fatalf("cut-off transcript line broke ReadHistory: %v", err)
	}
	texts = nil
	for _, ev := range events {
		if ev.Kind == ports.ChatEventUserMessageCompleted || ev.Kind == ports.ChatEventMessageCompleted {
			texts = append(texts, ev.Text)
		}
	}
	if strings.Join(texts, "|") != "hello|world" {
		t.Fatalf("replay after cut-off line = %v, want [hello world]", texts)
	}
	if !strings.Contains(logged.String(), "skipping malformed Claude transcript line") {
		t.Fatalf("expected warning log for cut-off line, got %q", logged.String())
	}
}

func TestMCPInitPollsPendingAndSignInHonorsRequiresUserAction(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sent, stdin := io.Pipe()
		r, w := io.Pipe()
		defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
		c.startReader()
		defer func() { _ = c.Close() }()
		dec := json.NewDecoder(sent)
		replyTo := func(want string, body object) {
			t.Helper()
			var q struct {
				ID      string `json:"request_id"`
				Request struct{ Subtype string }
			}
			if err := dec.Decode(&q); err != nil || q.Request.Subtype != want {
				t.Fatalf("expected %s: %+v, %v", want, q, err)
			}
			if err := json.NewEncoder(w).Encode(object{"type": "control_response", "response": object{"request_id": q.ID, "subtype": "success", "response": body}}); err != nil {
				t.Fatal(err)
			}
		}
		_, _ = io.WriteString(w, `{"type":"system","subtype":"init","mcp_servers":[{"name":"cloud","status":"pending"}]}`+"\n")
		if ev := <-c.Events(); len(ev.MCPServers) != 1 || ev.MCPServers[0].Status != "starting" {
			t.Fatalf("initial pending report: %+v", ev)
		}
		replyTo("mcp_status", object{"mcpServers": []object{{"name": "cloud", "status": "pending"}}})
		replyTo("mcp_status", object{"mcpServers": []object{{"name": "cloud", "status": "connected", "config": object{"url": "https://cloud.example/mcp"}}}})
		if ev := <-c.Events(); len(ev.MCPServers) != 1 || ev.MCPServers[0].Status != "ready" || ev.MCPServers[0].Origin != "https://cloud.example" {
			t.Fatalf("settled cloud server: %+v", ev)
		}

		res := make(chan string, 1)
		errCh := make(chan error, 1)
		go func() {
			url, err := c.SignInMCPServer(t.Context(), "cloud")
			res <- url
			errCh <- err
		}()
		replyTo("mcp_authenticate", object{"authUrl": "https://ignored.example", "requiresUserAction": false})
		if err := <-errCh; err != nil {
			t.Fatal(err)
		}
		if got := <-res; got != "" {
			t.Fatalf("expected empty auth url when requiresUserAction=false, got %q", got)
		}
		replyTo("mcp_status", object{"mcpServers": []object{{"name": "cloud", "status": "connected"}}})
	})
}

func TestSetApprovalModeDoesNotBlockAndSkipsStaleRevisions(t *testing.T) {
	sent, stdin := io.Pipe()
	r, w := io.Pipe()
	defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
	c.startReader()
	defer func() { _ = c.Close() }()

	for range cap(c.events) {
		c.events <- ports.ChatEvent{Kind: ports.ChatEventMessageDelta, Delta: "x"}
	}
	done := make(chan struct{})
	go func() {
		c.SetApprovalMode(ports.PermissionModeAcceptEdits, 1)
		c.SetApprovalMode(ports.PermissionModeDefault, 2)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("SetApprovalMode blocked while events buffer was full")
	}

	c.mu.Lock()
	gotPerm, gotRev := c.permissions, c.revision
	c.mu.Unlock()
	if gotPerm != ports.PermissionModeDefault || gotRev != 2 {
		t.Fatalf("permissions=%s rev=%d, want default rev=2", gotPerm, gotRev)
	}
}

func TestEmitAfterCloseDoesNotPanic(t *testing.T) {
	_, stdin := io.Pipe()
	r, w := io.Pipe()
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
	c.startReader()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range 200 {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
		}
	}()
	_ = w.Close()
	for range c.Events() {
	}
	wg.Wait()
	for range 100 {
		c.emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
	}
}

func TestProviderCycleStreamsTurnlessAndDoesNotEndUserTurn(t *testing.T) {
	decode := func(raw string) frame {
		t.Helper()
		var m frame
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{})
	for _, line := range []string{
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"cyc1"}}}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Background done"}}}`,
		`{"type":"assistant","message":{"id":"cyc1","content":[{"type":"text","text":"Background done"}]}}`,
		`{"type":"result","subtype":"success","uuid":"cyc-res1"}`,
	} {
		c.handle(decode(line))
	}
	var turnless []ports.ChatEvent
	for len(c.events) > 0 {
		turnless = append(turnless, <-c.events)
	}
	if len(turnless) != 3 || turnless[0].Kind != ports.ChatEventMessageDelta || turnless[1].Kind != ports.ChatEventMessageCompleted || turnless[1].Text != "Background done" || turnless[2].Kind != ports.ChatEventUsage {
		t.Fatalf("unexpected provider cycle events: %+v", turnless)
	}
	for _, ev := range turnless {
		if ev.ProviderTurnID != "" {
			t.Fatalf("provider cycle event carried turn ID %q: %+v", ev.ProviderTurnID, ev)
		}
	}

	for _, tc := range []struct {
		name        string
		cycleResult string
		turnResult  func(turnID string) string
	}{
		{
			name:        "queued=1",
			cycleResult: `{"type":"result","subtype":"success","uuid":"cyc-q1","queued_turn_count":1}`,
			turnResult: func(id string) string {
				return `{"type":"result","subtype":"success","uuid":"u-q1","user_message_uuids":["` + id + `"]}`
			},
		},
		{
			name:        "queued=0",
			cycleResult: `{"type":"result","subtype":"success","uuid":"cyc-q0","queued_turn_count":0}`,
			turnResult: func(id string) string {
				return `{"type":"result","subtype":"success","uuid":"u-q0","user_message_uuids":["` + id + `"]}`
			},
		},
		{
			name:        "queued absent + legacy no-id turn result",
			cycleResult: `{"type":"result","subtype":"success","uuid":"cyc-na"}`,
			turnResult:  func(string) string { return `{"type":"result","subtype":"success","uuid":"u-na"}` },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c.handle(decode(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"cyc2"}}}`))
			ref, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "hello"})
			if err != nil {
				t.Fatal(err)
			}
			c.handle(decode(tc.cycleResult))
			if c.turn != ref.ProviderTurnID {
				t.Fatalf("provider cycle result ended user turn %q", ref.ProviderTurnID)
			}
			c.handle(decode(`{"type":"user","uuid":"` + ref.ProviderTurnID + `","isReplay":true}`))
			c.handle(decode(`{"type":"assistant","message":{"id":"u1m","content":[{"type":"text","text":"User reply"}]}}`))
			c.handle(decode(tc.turnResult(ref.ProviderTurnID)))
			if c.turn != "" {
				t.Fatal("matching result did not complete user turn")
			}
			var gotUserReply, gotCompleted bool
			for len(c.events) > 0 {
				ev := <-c.events
				if ev.Kind == ports.ChatEventMessageCompleted && ev.Text == "User reply" && ev.ProviderTurnID == ref.ProviderTurnID {
					gotUserReply = true
				}
				if ev.Kind == ports.ChatEventTurnCompleted && ev.ProviderTurnID == ref.ProviderTurnID && ev.TurnState == domain.TurnStateCompleted {
					gotCompleted = true
				}
			}
			if !gotUserReply || !gotCompleted {
				t.Fatalf("missing user turn events: reply=%v completed=%v", gotUserReply, gotCompleted)
			}
		})
	}
}

func TestRootWithoutSandboxBlocksBypassPermissions(t *testing.T) {
	origUID := effectiveUID
	t.Cleanup(func() { effectiveUID = origUID })
	t.Setenv("IS_SANDBOX", "")
	effectiveUID = func() int { return 0 }
	if allowBypassPermissions(nil) {
		t.Fatal("allowed bypass as root without IS_SANDBOX")
	}
	if !allowBypassPermissions(map[string]string{"IS_SANDBOX": "1"}) {
		t.Fatal("refused bypass as root with IS_SANDBOX=1")
	}
	args, err := permissionArgs(ports.ChatStartConfig{Permissions: ports.PermissionModeDefault}, false)
	if err != nil || slices.Contains(args, "--allow-dangerously-skip-permissions") {
		t.Fatalf("root default args = %v, err=%v", args, err)
	}
	if _, err := permissionArgs(ports.ChatStartConfig{Permissions: ports.PermissionModeBypassPermissions}, false); !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("expected ErrChatPermissionModeUnsupported for root bypass launch, got %v", err)
	}
	args, err = permissionArgs(ports.ChatStartConfig{Permissions: ports.PermissionModeDefault}, true)
	if err != nil || !slices.Contains(args, "--allow-dangerously-skip-permissions") {
		t.Fatalf("sandbox/non-root args = %v, err=%v", args, err)
	}
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{})
	c.info.BypassBlocked = true
	opts, _ := c.ListConfigOptions(t.Context())
	for _, o := range opts {
		if o.ID == "mode" {
			for _, ch := range o.Choices {
				if ch.Value == "bypassPermissions" {
					t.Fatal("offered bypassPermissions while root without IS_SANDBOX")
				}
			}
		}
	}
	if err := c.set(t.Context(), "mode", "bypassPermissions"); !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("expected ErrChatPermissionModeUnsupported, got %v", err)
	}
}

func TestSetApprovalModeQuickChangesUpdateModeAndDowngrade(t *testing.T) {
	for _, tc := range []struct {
		name      string
		firstPerm ports.PermissionMode
		firstMode string
	}{
		{"normal bypass then default", ports.PermissionModeBypassPermissions, "bypassPermissions"},
		{"auto then default", ports.PermissionModeAuto, "auto"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sent, stdin := io.Pipe()
			r, w := io.Pipe()
			defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
			c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
			c.info.Mode = "default"
			c.turn = "t1"
			c.startReader()
			defer func() { _ = c.Close() }()
			dec := json.NewDecoder(sent)

			c.SetApprovalMode(tc.firstPerm, 1)

			var req1 struct {
				Type    string
				ID      string `json:"request_id"`
				Request struct{ Subtype, Mode string }
			}
			if err := dec.Decode(&req1); err != nil || req1.Request.Subtype != "set_permission_mode" || req1.Request.Mode != tc.firstMode {
				t.Fatalf("first mode change = %+v, err=%v", req1, err)
			}

			c.SetApprovalMode(ports.PermissionModeDefault, 2)
			if err := json.NewEncoder(w).Encode(object{
				"type":     "control_response",
				"response": object{"request_id": req1.ID, "subtype": "success", "response": object{"mode": tc.firstMode}},
			}); err != nil {
				t.Fatal(err)
			}

			var seenDefault bool
			for !seenDefault {
				var msg struct {
					Type    string
					ID      string `json:"request_id"`
					Request struct{ Subtype, Mode string }
				}
				if err := dec.Decode(&msg); err != nil {
					t.Fatalf("waiting for default downgrade: %v", err)
				}
				if msg.Type == "control_request" && msg.Request.Subtype == "set_permission_mode" && msg.Request.Mode == "default" {
					seenDefault = true
					if err := json.NewEncoder(w).Encode(object{
						"type":     "control_response",
						"response": object{"request_id": msg.ID, "subtype": "success", "response": object{"mode": "default"}},
					}); err != nil {
						t.Fatal(err)
					}
				}
			}

			var sessionMsg struct {
				Type string
				Data catalog
			}
			if err := dec.Decode(&sessionMsg); err != nil || sessionMsg.Type != "ao_session" || sessionMsg.Data.Mode != "default" {
				t.Fatalf("final ao_session = %+v, err=%v", sessionMsg, err)
			}
			ev := <-c.Events()
			if ev.Kind != ports.ChatEventConfigOptions {
				t.Fatalf("expected ConfigOptions after final mode, got %+v", ev)
			}
			c.mu.Lock()
			gotMode, gotPerm := c.info.Mode, c.permissions
			c.mu.Unlock()
			if gotMode != "default" || gotPerm != ports.PermissionModeDefault {
				t.Fatalf("final state mode=%q perm=%q, want default", gotMode, gotPerm)
			}
		})
	}

	t.Run("stale lower revision ignored", func(t *testing.T) {
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{})
		c.SetApprovalMode(ports.PermissionModeAcceptEdits, 3)
		c.SetApprovalMode(ports.PermissionModeBypassPermissions, 2)
		c.mu.Lock()
		gotPerm, gotRev := c.permissions, c.revision
		c.mu.Unlock()
		if gotPerm != ports.PermissionModeAcceptEdits || gotRev != 3 {
			t.Fatalf("perm=%s rev=%d, want acceptEdits rev=3", gotPerm, gotRev)
		}
	})

	t.Run("bypass to refused auto downgrades claude to default", func(t *testing.T) {
		sent, stdin := io.Pipe()
		r, w := io.Pipe()
		defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{Permissions: ports.PermissionModeBypassPermissions}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
		c.info.Mode = "bypassPermissions"
		c.info.Permissions = ports.PermissionModeBypassPermissions
		c.startReader()
		defer func() { _ = c.Close() }()
		dec := json.NewDecoder(sent)

		c.SetApprovalMode(ports.PermissionModeAuto, 1)

		var req1 struct {
			ID      string `json:"request_id"`
			Request struct{ Subtype, Mode string }
		}
		if err := dec.Decode(&req1); err != nil || req1.Request.Mode != "auto" {
			t.Fatalf("expected auto request, got %+v err=%v", req1, err)
		}
		_ = json.NewEncoder(w).Encode(object{
			"type":     "control_response",
			"response": object{"request_id": req1.ID, "subtype": "error", "error": "Cannot set permission mode to auto: auto mode disabled by settings"},
		})

		var req2 struct {
			ID      string `json:"request_id"`
			Request struct{ Subtype, Mode string }
		}
		if err := dec.Decode(&req2); err != nil || req2.Request.Subtype != "set_permission_mode" || req2.Request.Mode != "default" {
			t.Fatalf("expected forced default after auto refusal from bypass, got %+v err=%v", req2, err)
		}
		_ = json.NewEncoder(w).Encode(object{
			"type":     "control_response",
			"response": object{"request_id": req2.ID, "subtype": "success", "response": object{"mode": "default"}},
		})
		var sessionMsg struct {
			Type string
			Data catalog
		}
		if err := dec.Decode(&sessionMsg); err != nil || sessionMsg.Type != "ao_session" || sessionMsg.Data.Mode != "default" {
			t.Fatalf("expected ao_session default, got %+v err=%v", sessionMsg, err)
		}
		if ev := <-c.Events(); ev.Kind != ports.ChatEventConfigOptions {
			t.Fatalf("expected ConfigOptions, got %+v", ev)
		}
		c.mu.Lock()
		gotMode, gotPerm, gotRefusal := c.info.Mode, c.permissions, c.autoModeRefusal
		c.mu.Unlock()
		if gotMode != "default" || gotPerm != ports.PermissionModeDefault || gotRefusal != "Turned off in Claude's settings" {
			t.Fatalf("state mode=%q perm=%q refusal=%q", gotMode, gotPerm, gotRefusal)
		}
	})
}

func TestTurnSettingsPermissionOrderDowngradeAndRecovery(t *testing.T) {
	t.Run("model applied before auto, preserved on omitted approval, plan exit, failed model keeps mode, auto recovery", func(t *testing.T) {
		sent, stdin := io.Pipe()
		r, w := io.Pipe()
		defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{Permissions: ports.PermissionModeAcceptEdits}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
		c.info.Mode = "acceptEdits"
		c.info.Permissions = ports.PermissionModeAcceptEdits
		c.info.Model = "sonnet"
		c.startReader()
		defer func() { _ = c.Close() }()

		var mu sync.Mutex
		var calls []string
		failModel := false
		refuseAuto := true
		go func() {
			dec := json.NewDecoder(sent)
			for {
				var q struct {
					Type    string
					ID      string `json:"request_id"`
					Request struct{ Subtype, Model, Mode string }
				}
				if err := dec.Decode(&q); err != nil {
					return
				}
				if q.Type != "control_request" {
					continue
				}
				mu.Lock()
				calls = append(calls, q.Request.Subtype+":"+q.Request.Model+q.Request.Mode)
				fm, ra := failModel, refuseAuto
				mu.Unlock()
				resp := object{"request_id": q.ID, "subtype": "success", "response": object{}}
				switch {
				case q.Request.Subtype == "set_model" && fm:
					resp = object{"request_id": q.ID, "subtype": "error", "error": "model rejected"}
				case q.Request.Subtype == "set_permission_mode" && q.Request.Mode == "auto" && ra:
					resp = object{"request_id": q.ID, "subtype": "error", "error": "Cannot set permission mode to auto: auto mode disabled by settings"}
				case q.Request.Subtype == "set_permission_mode":
					resp = object{"request_id": q.ID, "subtype": "success", "response": object{"mode": q.Request.Mode}}
				}
				_ = json.NewEncoder(w).Encode(object{"type": "control_response", "response": resp})
			}
		}()

		if err := c.apply(t.Context(), ports.ChatTurnSettings{}); err != nil {
			t.Fatalf("omitted approval: %v", err)
		}
		if c.info.Mode != "acceptEdits" {
			t.Fatalf("omitted approval changed mode to %q", c.info.Mode)
		}

		if err := c.apply(t.Context(), ports.ChatTurnSettings{Plan: true}); err != nil {
			t.Fatalf("enter plan: %v", err)
		}
		if c.info.Mode != "plan" {
			t.Fatalf("mode = %q, want plan", c.info.Mode)
		}
		if err := c.apply(t.Context(), ports.ChatTurnSettings{}); err != nil {
			t.Fatalf("exit plan: %v", err)
		}
		if c.info.Mode != "acceptEdits" {
			t.Fatalf("mode after plan exit = %q, want acceptEdits", c.info.Mode)
		}

		mu.Lock()
		calls = nil
		failModel = true
		mu.Unlock()
		if err := c.apply(t.Context(), ports.ChatTurnSettings{Model: "bad", Approval: ports.PermissionModeBypassPermissions}); err == nil {
			t.Fatal("expected set_model error")
		}
		if c.info.Mode != "acceptEdits" || c.permissions != ports.PermissionModeAcceptEdits {
			t.Fatalf("failed model changed permission mode: mode=%q perm=%q", c.info.Mode, c.permissions)
		}

		mu.Lock()
		calls = nil
		failModel = false
		refuseAuto = true
		mu.Unlock()
		if err := c.apply(t.Context(), ports.ChatTurnSettings{Model: "opus", Approval: ports.PermissionModeAuto}); err != nil {
			t.Fatalf("model+auto: %v", err)
		}
		mu.Lock()
		gotOrder := slices.Clone(calls)
		mu.Unlock()
		if len(gotOrder) < 3 || gotOrder[0] != "set_model:opus" || gotOrder[1] != "set_permission_mode:auto" || gotOrder[2] != "set_permission_mode:default" {
			t.Fatalf("unexpected call order %v", gotOrder)
		}
		if c.info.Mode != "default" || c.autoModeRefusal == "" {
			t.Fatalf("after auto refusal: mode=%q refusal=%q", c.info.Mode, c.autoModeRefusal)
		}

		mu.Lock()
		refuseAuto = false
		mu.Unlock()
		if err := c.apply(t.Context(), ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err != nil {
			t.Fatalf("auto recovery: %v", err)
		}
		if c.info.Mode != "auto" || c.permissions != ports.PermissionModeAuto || c.autoModeRefusal != "" {
			t.Fatalf("after auto recovery: mode=%q perm=%q refusal=%q", c.info.Mode, c.permissions, c.autoModeRefusal)
		}
	})

	t.Run("read-only pins default mode and no-file-edits downgrade prompts after auto-allow", func(t *testing.T) {
		ro := newConversation(&driver{}, ports.ChatStartConfig{
			ReadOnly: true, Permissions: ports.PermissionModeBypassPermissions,
			Env: map[string]string{"AO_REVIEW_WORKER_SESSION_ID": "worker-1"},
		}, &persistenthost.Transport{})
		ro.info.Mode = "default"
		if err := ro.apply(t.Context(), ports.ChatTurnSettings{Approval: ports.PermissionModeAuto, Plan: true}); err != nil {
			t.Fatalf("read-only apply: %v", err)
		}
		if ro.info.Mode != "default" {
			t.Fatalf("read-only mode drifted to %q", ro.info.Mode)
		}
		opts, _ := ro.ListConfigOptions(t.Context())
		for _, o := range opts {
			if o.ID == "mode" {
				t.Fatal("read-only exposed mode selector")
			}
		}
		_, ans := ro.permission(frame{RequestID: "ro-1", Request: request{Subtype: "can_use_tool", Tool: "Write", Input: object{"file_path": "/tmp/x"}}})
		if ans["behavior"] != "deny" {
			t.Fatalf("read-only did not deny Write: %+v", ans)
		}

		nfeSent, nfeStdin := io.Pipe()
		defer func() { _ = nfeSent.Close(); _ = nfeStdin.Close() }()
		nfe := newConversation(&driver{}, ports.ChatStartConfig{
			SessionID: "orch-2", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			NoFileEdits: true, Permissions: ports.PermissionModeAuto,
		}, &persistenthost.Transport{Stdin: nfeStdin})
		events, ans := nfe.permission(frame{RequestID: "nfe-1", Request: request{Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "git status"}}})
		if ans["behavior"] != "allow" || ans["updatedPermissions"] != nil || len(events) != 0 {
			t.Fatalf("auto-allow must be per-call without updatedPermissions: ans=%+v events=%+v", ans, events)
		}
		nfeDone := make(chan error, 1)
		go func() {
			nfeDone <- nfe.apply(t.Context(), ports.ChatTurnSettings{Approval: ports.PermissionModeDefault})
		}()
		var nfeSess struct {
			Type string
			Data catalog
		}
		if err := json.NewDecoder(nfeSent).Decode(&nfeSess); err != nil || nfeSess.Type != "ao_session" || nfeSess.Data.Permissions != ports.PermissionModeDefault {
			t.Fatalf("downgrade ao_session = %+v, err=%v", nfeSess, err)
		}
		if err := <-nfeDone; err != nil {
			t.Fatalf("downgrade apply: %v", err)
		}
		events, ans = nfe.permission(frame{RequestID: "nfe-2", Request: request{Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "git status"}}})
		if ans != nil || len(events) != 1 || events[0].Kind != ports.ChatEventApprovalRequested {
			t.Fatalf("expected parked approval after downgrade: ans=%+v events=%+v", ans, events)
		}
	})
}

func TestSubagentApprovalByAgentIDSurvivesTurnAndResolvesTurnless(t *testing.T) {
	sent, stdin := io.Pipe()
	defer func() { _ = sent.Close(); _ = stdin.Close() }()
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin})
	c.ready = true

	ref1, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "launch subagent"})
	if err != nil {
		t.Fatal(err)
	}
	var subReq frame
	if err := json.Unmarshal([]byte(`{"type":"control_request","request_id":"sub-req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"agent_id":"agent-42"}}`), &subReq); err != nil {
		t.Fatal(err)
	}
	c.handle(subReq)
	if c.accepted == nil {
		t.Fatal("subagent control_request prematurely confirmed main turn acceptance")
	}
	ev := <-c.Events()
	if ev.Kind != ports.ChatEventApprovalRequested || ev.RequestID != "sub-req-1" || ev.ProviderTurnID != "" {
		t.Fatalf("subagent approval event = %+v, want turn-less ApprovalRequested", ev)
	}

	c.handle(subReq)
	select {
	case dup := <-c.Events():
		t.Fatalf("duplicate control_request emitted %+v", dup)
	default:
	}

	c.handle(frame{Type: "user", UUID: ref1.ProviderTurnID, IsReplay: true})
	if start := <-c.Events(); start.Kind != ports.ChatEventTurnStarted || start.ProviderTurnID != ref1.ProviderTurnID {
		t.Fatalf("expected TurnStarted for turn 1, got %+v", start)
	}
	c.handle(frame{Type: "result", Subtype: "success", UUID: "res-1", Users: []string{ref1.ProviderTurnID}})
	for len(c.events) > 0 {
		<-c.events
	}
	if ok, _ := c.CanHibernate(t.Context()); ok {
		t.Fatal("allowed hibernation while subagent approval is still open")
	}

	var wrote struct {
		Type, ID string
		Data     struct {
			Response struct {
				RequestID string `json:"request_id"`
				Response  object
			}
		}
	}
	answerDone := make(chan error, 1)
	go func() {
		answerDone <- c.ResolveRequest(t.Context(), "sub-req-1", ports.ChatDecision{ID: "allow_once"})
	}()
	if err := json.NewDecoder(sent).Decode(&wrote); err != nil {
		t.Fatal(err)
	}
	if err := <-answerDone; err != nil {
		t.Fatalf("ResolveRequest after main turn ended failed: %v", err)
	}
	if wrote.Type != "ao_answer" || wrote.ID != "sub-req-1" || wrote.Data.Response.RequestID != "sub-req-1" || wrote.Data.Response.Response["behavior"] != "allow" {
		t.Fatalf("unexpected subagent answer frame: %+v", wrote)
	}

	ref2, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "next turn"})
	if err != nil {
		t.Fatal(err)
	}
	c.handle(frame{Type: "ao_resolved", RequestID: "sub-req-1", Detail: json.RawMessage(`{"decision":"allow_once"}`)})
	resolved := <-c.Events()
	if resolved.Kind != ports.ChatEventApprovalResolved || resolved.RequestID != "sub-req-1" || resolved.ProviderTurnID != "" {
		t.Fatalf("subagent resolved event = %+v (turn2=%q), want turn-less ApprovalResolved", resolved, ref2.ProviderTurnID)
	}
}

func TestApprovalsAndQuestionsValidationStopAndPostTurnAnswers(t *testing.T) {
	t.Run("approval decisions, question schema validation, custom answer, and failed write retry", func(t *testing.T) {
		sent, stdin := io.Pipe()
		defer func() { _ = sent.Close(); _ = stdin.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin})
		c.turn = "t1"

		c.handle(frame{
			Type: "control_request", RequestID: "perm-1",
			Request: request{Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "echo hi"}},
		})
		<-c.Events()
		if err := c.ResolveRequest(t.Context(), "perm-1", ports.ChatDecision{ID: "allow_always"}); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
			t.Fatalf("allow_always without suggestions = %v", err)
		}
		if err := c.ResolveRequest(t.Context(), "perm-1", ports.ChatDecision{ID: "allow_once", Raw: json.RawMessage(`{}`)}); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
			t.Fatalf("raw decision = %v", err)
		}
		if err := c.ResolveInput(t.Context(), "perm-1", ports.ChatInputResponse{Action: ports.ChatInputActionAccept}); !errors.Is(err, ports.ErrChatRequestNotPending) {
			t.Fatalf("ResolveInput on approval = %v", err)
		}

		c.handle(frame{
			Type: "control_request", RequestID: "perm-2",
			Request: request{
				Subtype: "can_use_tool", Tool: "Bash", Input: object{"command": "echo ok"},
				Suggestions: []object{{"type": "addRules"}},
			},
		})
		<-c.Events()
		done := make(chan error, 1)
		go func() { done <- c.ResolveRequest(t.Context(), "perm-2", ports.ChatDecision{ID: "allow_always"}) }()
		var permAns struct {
			Data struct{ Response struct{ Response object } }
		}
		if err := json.NewDecoder(sent).Decode(&permAns); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if permAns.Data.Response.Response["updatedPermissions"] == nil {
			t.Fatalf("allow_always missing updatedPermissions: %+v", permAns)
		}
		if err := c.ResolveRequest(t.Context(), "perm-2", ports.ChatDecision{ID: "allow_once"}); !errors.Is(err, ports.ErrChatRequestNotPending) {
			t.Fatalf("duplicate ResolveRequest = %v, want ErrChatRequestNotPending", err)
		}

		c.handle(frame{
			Type: "control_request", RequestID: "q-1",
			Request: request{
				Subtype: "can_use_tool", Tool: "AskUserQuestion",
				Input: object{"questions": []any{object{
					"header": "Mode", "question": "Pick one?",
					"options": []any{object{"label": "Fast"}, object{"label": "Safe"}},
				}}},
			},
		})
		qEv := <-c.Events()
		if qEv.Kind != ports.ChatEventInputRequested || qEv.RequestID != "q-1" {
			t.Fatalf("expected InputRequested, got %+v", qEv)
		}
		if err := c.ResolveRequest(t.Context(), "q-1", ports.ChatDecision{ID: "allow_once"}); !errors.Is(err, ports.ErrChatRequestNotPending) {
			t.Fatalf("ResolveRequest on question = %v", err)
		}
		if err := c.ResolveInput(t.Context(), "q-1", ports.ChatInputResponse{
			Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "Unknown"},
		}); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
			t.Fatalf("invalid option = %v, want ErrChatDecisionNotOffered", err)
		}

		badR, badW := io.Pipe()
		_ = badR.Close()
		c.proc.Stdin = badW
		if err := c.ResolveInput(t.Context(), "q-1", ports.ChatInputResponse{
			Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0_custom": "Balanced"},
		}); err == nil {
			t.Fatal("expected write error on broken pipe")
		}
		_ = badW.Close()
		c.proc.Stdin = stdin

		go func() {
			done <- c.ResolveInput(t.Context(), "q-1", ports.ChatInputResponse{
				Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0_custom": "Balanced"},
			})
		}()
		var qAns struct {
			Data struct {
				Response struct {
					Response struct {
						Behavior     string
						UpdatedInput struct{ Answers map[string]string } `json:"updatedInput"`
					}
				}
			}
		}
		if err := json.NewDecoder(sent).Decode(&qAns); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatalf("retry ResolveInput after failed write: %v", err)
		}
		if qAns.Data.Response.Response.Behavior != "allow" || qAns.Data.Response.Response.UpdatedInput.Answers["Pick one?"] != "Balanced" {
			t.Fatalf("unexpected custom question answer: %+v", qAns)
		}

		c.handle(frame{Type: "result", Subtype: "success", UUID: "r1"})
		if err := c.ResolveRequest(t.Context(), "perm-1", ports.ChatDecision{ID: "allow_once"}); !errors.Is(err, ports.ErrChatRequestNotPending) {
			t.Fatalf("post-turn main approval error = %v, want ErrChatRequestNotPending", err)
		}
	})

	t.Run("stop cancels open turn question, ignores repeated stop, denies post-stop question, keeps subagent", func(t *testing.T) {
		sent, stdin := io.Pipe()
		r, w := io.Pipe()
		defer func() { _ = sent.Close(); _ = w.Close(); _ = r.Close() }()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: stdin, Stdout: r})
		c.startReader()
		defer func() { _ = c.Close() }()
		dec := json.NewDecoder(sent)

		ref, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "ask"})
		if err != nil {
			t.Fatal(err)
		}
		c.handle(frame{Type: "user", UUID: ref.ProviderTurnID, IsReplay: true})
		<-c.Events()
		c.handle(frame{
			Type: "control_request", RequestID: "q-open",
			Request: request{
				Subtype: "can_use_tool", Tool: "AskUserQuestion",
				Input: object{"questions": []any{object{
					"header": "Choice", "question": "Proceed?",
					"options": []any{object{"label": "Yes"}},
				}}},
			},
		})
		<-c.Events()
		var subKeep frame
		if err := json.Unmarshal([]byte(`{"type":"control_request","request_id":"sub-keep","request":{"subtype":"can_use_tool","tool_name":"Read","agent_id":"ag-1","input":{"file_path":"a.go"}}}`), &subKeep); err != nil {
			t.Fatal(err)
		}
		c.handle(subKeep)
		<-c.Events()

		stopDone := make(chan error, 1)
		go func() { stopDone <- c.Interrupt(t.Context(), ref.ProviderTurnID) }()

		var intr struct {
			Type, ID string
			Data     struct{ Request struct{ Subtype string } }
		}
		if err := dec.Decode(&intr); err != nil || intr.Type != "ao_interrupt" || intr.Data.Request.Subtype != "interrupt" {
			t.Fatalf("expected ao_interrupt, got %+v err=%v", intr, err)
		}
		_ = json.NewEncoder(w).Encode(object{
			"type":     "control_response",
			"response": object{"request_id": intr.ID, "subtype": "success", "response": object{}},
		})

		var cancelAns struct {
			Type, ID string
			Data     struct{ Response struct{ Response object } }
		}
		if err := dec.Decode(&cancelAns); err != nil || cancelAns.Type != "ao_answer" || cancelAns.ID != "q-open" || cancelAns.Data.Response.Response["behavior"] != "deny" {
			t.Fatalf("expected stop deny for open turn question, got %+v err=%v", cancelAns, err)
		}
		if err := <-stopDone; err != nil {
			t.Fatalf("Interrupt: %v", err)
		}
		_ = json.NewEncoder(w).Encode(object{"type": "ao_resolved", "request_id": "q-open", "detail": object{"resolvedBy": "stop"}})
		if resolved := <-c.Events(); resolved.Kind != ports.ChatEventInputResolved || resolved.RequestID != "q-open" {
			t.Fatalf("expected InputResolved for stopped question, got %+v", resolved)
		}

		for range 2 {
			if err := c.Interrupt(t.Context(), ref.ProviderTurnID); err != nil {
				t.Fatalf("repeated Interrupt = %v, want nil", err)
			}
		}
		if err := c.Interrupt(t.Context(), ""); err != nil {
			t.Fatalf("repeated untargeted Interrupt = %v, want nil", err)
		}

		postStopDone := make(chan struct{})
		go func() {
			defer close(postStopDone)
			c.handle(frame{
				Type: "control_request", RequestID: "q-after-stop",
				Request: request{
					Subtype: "can_use_tool", Tool: "AskUserQuestion",
					Input: object{"questions": []any{object{
						"header": "Late", "question": "Too late?",
						"options": []any{object{"label": "No"}},
					}}},
				},
			})
		}()
		var lateDeny struct {
			Type, ID string
			Data     struct{ Response struct{ Response object } }
		}
		if err := dec.Decode(&lateDeny); err != nil || lateDeny.Type != "ao_answer" || lateDeny.ID != "q-after-stop" || lateDeny.Data.Response.Response["behavior"] != "deny" {
			t.Fatalf("post-stop question not immediately denied: %+v err=%v", lateDeny, err)
		}
		<-postStopDone
		select {
		case ev := <-c.Events():
			t.Fatalf("post-stop question should not park: %+v", ev)
		default:
		}

		if c.turn != ref.ProviderTurnID {
			t.Fatal("turn completed before provider result")
		}
		_ = json.NewEncoder(w).Encode(object{
			"type": "result", "subtype": "success", "terminal_reason": "aborted_tools",
			"uuid": "res-stop", "user_message_uuids": []string{ref.ProviderTurnID},
		})
		var completed ports.ChatEvent
		for completed.Kind != ports.ChatEventTurnCompleted {
			completed = <-c.Events()
		}
		if completed.TurnState != domain.TurnStateInterrupted || completed.ProviderTurnID != ref.ProviderTurnID {
			t.Fatalf("stopped turn completion = %+v", completed)
		}
		if err := c.ResolveInput(t.Context(), "q-open", ports.ChatInputResponse{Action: ports.ChatInputActionCancel}); !errors.Is(err, ports.ErrChatRequestNotPending) {
			t.Fatalf("late answer on stopped question = %v", err)
		}

		subDone := make(chan error, 1)
		go func() { subDone <- c.ResolveRequest(t.Context(), "sub-keep", ports.ChatDecision{ID: "allow_once"}) }()
		var subAns struct{ Type, ID string }
		if err := dec.Decode(&subAns); err != nil || subAns.ID != "sub-keep" {
			t.Fatalf("subagent approval lost after Stop: %+v err=%v", subAns, err)
		}
		if err := <-subDone; err != nil {
			t.Fatalf("subagent ResolveRequest after Stop: %v", err)
		}
	})
}

func TestProviderCycleFullLifecycleToolsCompactionAndIdleState(t *testing.T) {
	decode := func(raw string) frame {
		t.Helper()
		var m frame
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{})
	c.ready = true

	ref1, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "run checks"})
	if err != nil {
		t.Fatal(err)
	}
	c.handle(decode(`{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bg-1","run_id":"r1","task_type":"local_bash","description":"tests"}]}`))
	c.handle(decode(`{"type":"result","subtype":"success","uuid":"t1-end","user_message_uuids":["` + ref1.ProviderTurnID + `"]}`))
	for len(c.events) > 0 {
		<-c.events
	}
	if ok, _ := c.CanHibernate(t.Context()); ok {
		t.Fatal("allowed hibernation while background task runs")
	}

	c.handle(decode(`{"type":"system","subtype":"task_notification","task_id":"bg-1","run_id":"r1","status":"completed"}`))
	for _, line := range []string{
		`{"type":"system","subtype":"session_state_changed","state":"running"}`,
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"cyc-m1"}}}`,
		`{"type":"assistant","message":{"id":"cyc-m1","content":[{"type":"thinking","thinking":"Checking."},{"type":"text","text":"All checks passed."},{"type":"tool_use","id":"call-2","name":"Bash","input":{"command":"git status"}}]}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call-2","content":"clean"}]}}`,
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"cyc-m2"}}}`,
		`{"type":"assistant","message":{"id":"cyc-m2","content":[{"type":"text","text":"Nothing else to do."}]}}`,
		`{"type":"result","subtype":"success","uuid":"cyc-r1"}`,
		`{"type":"system","subtype":"session_state_changed","state":"idle"}`,
	} {
		c.handle(decode(line))
	}
	var cycleEvents []ports.ChatEvent
	for len(c.events) > 0 {
		cycleEvents = append(cycleEvents, <-c.events)
	}
	var msgs []ports.ChatEvent
	var sawActive, sawIdle, sawReasoning bool
	for _, ev := range cycleEvents {
		if ev.ProviderTurnID != "" {
			t.Fatalf("cycle event attributed to turn %q: %+v", ev.ProviderTurnID, ev)
		}
		switch {
		case ev.Kind == ports.ChatEventProviderState && ev.ThreadState != nil && ev.ThreadState.Status == domain.ThreadStatusActive:
			sawActive = true
		case ev.Kind == ports.ChatEventProviderState && ev.ThreadState != nil && ev.ThreadState.Status == domain.ThreadStatusIdle:
			sawIdle = true
		case ev.Kind == ports.ChatEventMessageCompleted:
			msgs = append(msgs, ev)
		case ev.Kind == ports.ChatEventActivityCompleted && ev.ActivityKind == domain.ActivityKindReasoning && ev.Summary == "Checking.":
			sawReasoning = true
		}
	}
	if !sawActive || !sawIdle || !sawReasoning || len(msgs) != 2 ||
		msgs[0].Text != "All checks passed." || msgs[1].Text != "Nothing else to do." ||
		msgs[0].ProviderItemID == msgs[1].ProviderItemID {
		t.Fatalf("unexpected cycle events: active=%v idle=%v reasoning=%v msgs=%+v", sawActive, sawIdle, sawReasoning, msgs)
	}

	c.handle(decode(`{"type":"system","subtype":"status","status":"compacting"}`))
	if ok, _ := c.CanHibernate(t.Context()); ok {
		t.Fatal("allowed hibernation during idle compaction")
	}
	c.handle(decode(`{"type":"system","subtype":"compact_boundary","uuid":"cmp-1"}`))
	cmpEv := <-c.Events()
	if cmpEv.Kind != ports.ChatEventCompacted || cmpEv.ProviderTurnID != "" || cmpEv.ProviderItemID != "cmp-1" {
		t.Fatalf("idle compaction event = %+v", cmpEv)
	}

	c.handle(decode(`{"type":"system","subtype":"session_state_changed","state":"running"}`))
	c.handle(decode(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"cyc-open"}}}`))
	c.handle(decode(`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Still "}}}`))
	ref2, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "what next?"})
	if err != nil {
		t.Fatal(err)
	}
	c.handle(decode(`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"looking"}}}`))
	if c.accepted == nil {
		t.Fatal("in-flight cycle delta prematurely accepted turn 2")
	}
	c.handle(decode(`{"type":"assistant","message":{"id":"cyc-open","content":[{"type":"text","text":"Still looking"}]}}`))
	c.handle(decode(`{"type":"result","subtype":"success","uuid":"cyc-r2","queued_turn_count":1}`))
	c.handle(decode(`{"type":"user","uuid":"` + ref2.ProviderTurnID + `","isReplay":true}`))
	c.handle(decode(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"u2-msg"}}}`))
	c.handle(decode(`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Reply"}}}`))
	c.handle(decode(`{"type":"assistant","message":{"id":"u2-msg","content":[{"type":"text","text":"Reply"}]}}`))
	c.handle(decode(`{"type":"result","subtype":"success","uuid":"u2-res","user_message_uuids":["` + ref2.ProviderTurnID + `"]}`))

	var sawCycleComplete, sawTurn2Start, sawTurn2Reply bool
	for len(c.events) > 0 {
		ev := <-c.events
		switch {
		case ev.Kind == ports.ChatEventMessageCompleted && ev.Text == "Still looking":
			if ev.ProviderTurnID != "" {
				t.Fatalf("open cycle text leaked into turn %q", ev.ProviderTurnID)
			}
			sawCycleComplete = true
		case ev.Kind == ports.ChatEventTurnStarted && ev.ProviderTurnID == ref2.ProviderTurnID:
			if !sawCycleComplete {
				t.Fatal("turn 2 started before cycle settled")
			}
			sawTurn2Start = true
		case ev.Kind == ports.ChatEventMessageCompleted && ev.Text == "Reply":
			if ev.ProviderTurnID != ref2.ProviderTurnID {
				t.Fatalf("turn 2 reply had turn %q", ev.ProviderTurnID)
			}
			sawTurn2Reply = true
		}
	}
	if !sawCycleComplete || !sawTurn2Start || !sawTurn2Reply {
		t.Fatalf("missing transition events: cycle=%v start=%v reply=%v", sawCycleComplete, sawTurn2Start, sawTurn2Reply)
	}
}

func TestLiveReconnectRecoveryBackpressureDisconnectAndEmptyHost(t *testing.T) {
	t.Run("exposes reconnect and isolated fork interfaces", func(t *testing.T) {
		d := New(claudecode.New(), nil, nil)
		if _, ok := d.(ports.ChatDriverReconnector); !ok {
			t.Fatalf("%T missing ChatDriverReconnector", d)
		}
		if _, ok := d.(ports.ChatIsolatedForker); !ok {
			t.Fatalf("%T missing ChatIsolatedForker", d)
		}
	})

	t.Run("reconnect missing host never launches or calls PrepareEnv", func(t *testing.T) {
		d := &driver{native: true}
		_, err := d.Reconnect(t.Context(), ports.ChatResumeConfig{
			SessionID: "missing-host", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "sess-1",
			PrepareEnv: func(context.Context) (map[string]string, error) {
				t.Fatal("Reconnect called PrepareEnv")
				return nil, nil
			},
		})
		if !errors.Is(err, ports.ErrChatHostNotRunning) {
			t.Fatalf("err = %v, want ErrChatHostNotRunning", err)
		}
	})

	t.Run("invalid session identity rejected before PrepareEnv", func(t *testing.T) {
		d := &driver{native: true}
		_, err := d.Start(t.Context(), ports.ChatStartConfig{
			SessionID: "../escape", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			PrepareEnv: func(context.Context) (map[string]string, error) {
				t.Fatal("invalid SessionID called PrepareEnv")
				return nil, nil
			},
		})
		if err == nil {
			t.Fatal("accepted ../escape SessionID")
		}
	})

	t.Run("live reconnect restores commands, settings, and surviving subagent after committed replay", func(t *testing.T) {
		daemon, host := net.Pipe()
		t.Cleanup(func() { _ = host.Close() })
		sessionBytes, err := json.Marshal(catalog{
			ID: "sess-live", Model: "opus", Effort: "high", Mode: "acceptEdits",
			Permissions: ports.PermissionModeAcceptEdits,
			Models: []struct {
				Value, DisplayName, ResolvedModel string
				SupportedEffortLevels             []string
			}{{Value: "opus", DisplayName: "Opus 5.6", SupportedEffortLevels: []string{"low", "high"}}},
			Commands: []struct{ Name, Description, ArgumentHint string }{
				{Name: "review", Description: "Review diff", ArgumentHint: "scope"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		d := &driver{
			native: true,
			connectHost: func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
				return &persistenthost.Transport{
					Stdin: daemon, Stdout: daemon, Reconnected: true,
					Claude: &persistenthost.ClaudeState{
						Session: sessionBytes, Turn: "old-turn", Result: "res-done",
					},
				}, nil
			},
		}
		opened, err := d.Resume(t.Context(), ports.ChatResumeConfig{
			SessionID: "s1", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "sess-live",
		})
		if err != nil {
			t.Fatalf("Resume: %v", err)
		}
		defer func() { _ = opened.Close() }()
		conv := opened.(*conversation)
		skills, _ := conv.ListSkills(t.Context())
		if len(skills) != 1 || skills[0].Name != "review" || skills[0].InputHint != "scope" {
			t.Fatalf("restored skills = %+v", skills)
		}
		opts, _ := conv.ListConfigOptions(t.Context())
		got := map[string]string{}
		for _, o := range opts {
			got[o.ID] = o.Current.Select
		}
		if got["model"] != "opus" || got["effort"] != "high" || got["mode"] != "acceptEdits" {
			t.Fatalf("restored options = %v", got)
		}
		if err := conv.ActivateLiveReconnect(t.Context(), "wrong-turn"); !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
			t.Fatalf("mismatched turn err = %v, want ErrChatRecoveryInconclusive", err)
		}

		ackCh := make(chan string, 1)
		go func() {
			var ack struct{ Type, ID string }
			_ = json.NewDecoder(host).Decode(&ack)
			ackCh <- ack.Type + ":" + ack.ID
			_, _ = fmt.Fprintln(host, `{"type":"control_request","request_id":"sub-survive","request":{"subtype":"can_use_tool","tool_name":"Read","agent_id":"ag-1"}}`)
			_, _ = fmt.Fprintln(host, `{"type":"result","uuid":"res-done","subtype":"success"}`)
			_, _ = fmt.Fprintln(host, `{"type":"control_request","request_id":"sub-survive","request":{"subtype":"can_use_tool","tool_name":"Read","agent_id":"ag-1"}}`)
		}()
		if err := conv.ActivateLiveReconnect(t.Context(), ""); err != nil {
			t.Fatalf("ActivateLiveReconnect: %v", err)
		}
		if gotAck := <-ackCh; gotAck != "ao_ack:res-done" {
			t.Fatalf("ack = %q, want ao_ack:res-done", gotAck)
		}
		ev := <-conv.Events()
		if ev.Kind != ports.ChatEventApprovalRequested || ev.RequestID != "sub-survive" || ev.ProviderTurnID != "" {
			t.Fatalf("surviving subagent after committed replay = %+v", ev)
		}
	})

	t.Run("large replay backpressure preserves all frames without disconnecting", func(t *testing.T) {
		daemon, host := net.Pipe()
		t.Cleanup(func() { _ = host.Close() })
		const count = 400
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			Claude: &persistenthost.ClaudeState{Turn: "t-big"},
		})
		defer func() { _ = c.Close() }()
		if err := c.ActivateLiveReconnect(t.Context(), "t-big"); err != nil {
			t.Fatal(err)
		}
		writeErr := make(chan error, 1)
		go func() {
			_, err := fmt.Fprintln(host, `{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}`)
			for i := 0; err == nil && i < count; i++ {
				_, err = fmt.Fprintf(host, `{"type":"stream_event","uuid":"d-%d","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}}`+"\n", i)
			}
			if err == nil {
				_, err = fmt.Fprintln(host, `{"type":"result","subtype":"success","uuid":"r-big","user_message_uuids":["t-big"]}`)
			}
			writeErr <- err
		}()
		time.Sleep(30 * time.Millisecond)
		deltas := 0
		var completed ports.ChatEvent
		for completed.Kind != ports.ChatEventTurnCompleted {
			ev := <-c.Events()
			if ev.Kind == ports.ChatEventMessageDelta {
				deltas++
			}
			if ev.Kind == ports.ChatEventTurnCompleted {
				completed = ev
			}
		}
		if err := <-writeErr; err != nil {
			t.Fatal(err)
		}
		if deltas != count || completed.TurnState != domain.TurnStateCompleted || completed.ProviderEventID != "claude-result:r-big" {
			t.Fatalf("deltas=%d completed=%+v", deltas, completed)
		}
	})

	t.Run("disconnect mid-turn preserves turn and closes cleanly when buffer full", func(t *testing.T) {
		daemon, host := net.Pipe()
		c := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: daemon, Stdout: daemon})
		c.turn = "live-turn"
		c.startReader()
		_ = host.Close()
		var sawErr bool
		for ev := range c.Events() {
			if ev.Kind == ports.ChatEventTurnCompleted {
				t.Fatalf("disconnect falsely completed turn: %+v", ev)
			}
			if ev.Kind == ports.ChatEventError {
				sawErr = true
			}
		}
		if !sawErr || c.turn != "live-turn" {
			t.Fatalf("disconnect sawErr=%v turn=%q", sawErr, c.turn)
		}

		daemon2, host2 := net.Pipe()
		defer func() { _ = host2.Close() }()
		c2 := newConversation(&driver{}, ports.ChatStartConfig{}, &persistenthost.Transport{Stdin: daemon2, Stdout: daemon2})
		for range cap(c2.events) {
			c2.events <- ports.ChatEvent{Kind: ports.ChatEventMessageDelta}
		}
		c2.startReader()
		go func() {
			_, _ = fmt.Fprintln(host2, `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"blocked"}}}`)
		}()
		time.Sleep(20 * time.Millisecond)
		if err := c2.Close(); err != nil {
			t.Fatalf("Close with full buffer: %v", err)
		}
		done := make(chan struct{})
		go func() {
			for range c2.Events() {
			}
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatal("events channel did not close after Close with full buffer")
		}
	})

	t.Run("resume replaces empty host that never finished starting, reconnect refuses it", func(t *testing.T) {
		calls := 0
		d := &driver{
			native: true,
			connectHost: func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
				calls++
				daemon, host := net.Pipe()
				t.Cleanup(func() { _ = host.Close() })
				if calls == 1 {
					return &persistenthost.Transport{
						Stdin: daemon, Stdout: daemon, Reconnected: true,
						Claude: &persistenthost.ClaudeState{},
					}, nil
				}
				go func() {
					var q struct {
						ID string `json:"request_id"`
					}
					dec := json.NewDecoder(host)
					if err := dec.Decode(&q); err == nil {
						_ = json.NewEncoder(host).Encode(object{
							"type": "control_response",
							"response": object{
								"request_id": q.ID, "subtype": "success",
								"response": object{
									"models": []any{}, "commands": []any{}, "settings_applied": true,
									"account": object{"apiProvider": "firstParty", "subscriptionType": "max"},
								},
							},
						})
					}
					var sess object
					_ = dec.Decode(&sess)
				}()
				return &persistenthost.Transport{Stdin: daemon, Stdout: daemon}, nil
			},
			plugin: claudecode.New(),
		}
		_, err := d.Reconnect(t.Context(), ports.ChatResumeConfig{
			SessionID: "half-started", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "sess-1", Env: map[string]string{"CLAUDE_CONFIG_DIR": t.TempDir()},
		})
		if !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
			t.Fatalf("Reconnect on empty host = %v, want ErrChatRecoveryInconclusive", err)
		}

		calls = 0
		opened, err := d.Resume(t.Context(), ports.ChatResumeConfig{
			SessionID: "half-started", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "sess-1", Env: map[string]string{"CLAUDE_CONFIG_DIR": t.TempDir()},
		})
		if err != nil {
			t.Fatalf("Resume should replace empty host, got %v", err)
		}
		defer func() { _ = opened.Close() }()
		if calls != 2 {
			t.Fatalf("connectHost calls = %d, want 2 (empty host replaced)", calls)
		}
	})
}

func TestReadHistoryReplayParity(t *testing.T) {
	dir := t.TempDir()
	project := filepath.Join(dir, "projects", "example")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	const sessionID = "3561ba4b-a075-45d1-9e38-8a6295c55aa4"

	missing := newConversation(&driver{plugin: claudecode.New()}, ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Env: map[string]string{"CLAUDE_CONFIG_DIR": dir},
	}, &persistenthost.Transport{})
	missing.info.ID = "421cfcbe-f7c4-4441-97a8-33cd4722d618"
	if _, err := missing.ReadHistory(t.Context()); !errors.Is(err, ports.ErrChatHistoryUnavailable) {
		t.Fatalf("missing transcript err = %v, want ErrChatHistoryUnavailable", err)
	}

	lines := []string{
		`{"type":"user","uuid":"u1","parentUuid":"","message":{"content":"Standing instructions from Agent Orchestrator. Follow them for this whole session:\n<ao_standing_instructions>rules</ao_standing_instructions>\nhello"}}`,
		`{"type":"assistant","uuid":"a1","parentUuid":"u1","message":{"id":"m1","content":[{"type":"text","text":"hi there"}]}}`,
		`{"type":"user","uuid":"n1","parentUuid":"a1","message":{"content":"<task-notification>done</task-notification>"}}`,
		`{"type":"assistant","uuid":"a2","parentUuid":"n1","message":{"id":"m2","content":[{"type":"text","text":"task note handled"}]}}`,
		`{"type":"user","uuid":"u2","parentUuid":"a2","message":{"content":"trailing prompt with no reply"}}`,
	}
	if err := os.WriteFile(filepath.Join(project, sessionID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newConversation(&driver{plugin: claudecode.New()}, ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), ProviderScopeID: "scope-1", Env: map[string]string{"CLAUDE_CONFIG_DIR": dir},
	}, &persistenthost.Transport{})
	c.info.ID = sessionID

	first, err := c.ReadHistory(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	second, err := c.ReadHistory(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	b1, _ := json.Marshal(first)
	b2, _ := json.Marshal(second)
	if !bytes.Equal(b1, b2) {
		t.Fatal("repeated ReadHistory changed event identities")
	}
	var users, replies []string
	var completed int
	for _, ev := range first {
		if ev.ProviderEventID == "" {
			t.Fatalf("missing ProviderEventID on %+v", ev)
		}
		switch ev.Kind {
		case ports.ChatEventUserMessageCompleted:
			users = append(users, ev.Text)
			if !strings.Contains(ev.ProviderItemID, "scope-1") {
				t.Fatalf("unscoped item id %q", ev.ProviderItemID)
			}
		case ports.ChatEventMessageCompleted:
			replies = append(replies, ev.Text)
		case ports.ChatEventTurnCompleted:
			if ev.TurnState != domain.TurnStateRecovered {
				t.Fatalf("turn state = %q, want recovered", ev.TurnState)
			}
			completed++
		}
	}
	if !slices.Equal(users, []string{"hello", "trailing prompt with no reply"}) {
		t.Fatalf("users = %q, want standing instructions stripped and task-notification kept inside turn 1", users)
	}
	if !slices.Equal(replies, []string{"hi there", "task note handled"}) || completed != 2 {
		t.Fatalf("replies=%q completed=%d", replies, completed)
	}
}
