package claudenative

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
