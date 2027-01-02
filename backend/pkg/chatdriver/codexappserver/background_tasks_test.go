package codexappserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A completed launch with no exit code may leave a native process behind.
// Its next inventory read, rather than this notification, confirms that job.
func completeCodexBackgroundLaunch(c *conversation, id string) {
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(fmt.Sprintf(`{"item":{"id":%q,"type":"commandExecution","exitCode":null}}`, id))})
}

func TestBackgroundTasksReadsNativeCodexInventory(t *testing.T) {
	for _, tc := range []struct {
		name, response                string
		count                         int
		unsupported, wantErr, partial bool
	}{
		{name: "empty with unobserved agents", response: `{"data":[],"nextCursor":null}`, wantErr: true, partial: true},
		{name: "shell with unobserved agents", response: `{"data":[{"processId":"63962","itemId":"cmd-1","command":"sleep 1800","osPid":20205}],"nextCursor":null}`, count: 1, wantErr: true, partial: true},
		{name: "missing data", response: `{}`, wantErr: true},
		{name: "missing identity", response: `{"data":[{"command":"sleep"}]}`, wantErr: true},
		{name: "duplicate identity", response: `{"data":[{"processId":"1"},{"processId":"1"}]}`, wantErr: true},
		{name: "repeated cursor", response: `{"data":[],"nextCursor":"again"}`, wantErr: true},
		{name: "unsupported", unsupported: true, wantErr: true, partial: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			if tc.unsupported {
				srv.replyError("thread/backgroundTerminals/list", -32601, "method not found")
			} else {
				srv.reply("thread/backgroundTerminals/list", tc.response)
			}
			conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conv.Close() }()
			completeCodexBackgroundLaunch(conv.(*conversation), "cmd-1")
			tasks, err := conv.(ports.ChatBackgroundTaskInspector).BackgroundTasks(context.Background())
			if (err != nil) != tc.wantErr || errors.Is(err, ports.ErrBackgroundTasksPartial) != tc.partial || len(tasks) != tc.count {
				t.Fatalf("tasks=%+v err=%v", tasks, err)
			}
			if tc.count > 0 && (tasks[0].ID != "63962" || tasks[0].Kind != "shell" || tasks[0].Description != "sleep 1800" || !tasks[0].Stoppable) {
				t.Fatalf("task=%+v", tasks[0])
			}
		})
	}
}

func TestBackgroundTasksCodexSubagentScopeAndSettlement(t *testing.T) {
	c := &conversation{threadID: "root"}
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"threadId":"other","item":{"type":"collabAgentToolCall","agentsStates":{"child":{"status":"running"}}}}`)})
	if len(c.backgroundObserved.Snapshot(time.Now())) != 0 {
		t.Fatal("accepted cross-thread task")
	}
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"threadId":"root","item":{"type":"collabAgentToolCall","agentsStates":{"child":{"status":"running"}}}}`)})
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"threadId":"root","item":{"type":"collabAgentToolCall","agentsStates":{"child":{"status":"completed"}}}}`)})
	tasks := c.backgroundObserved.Snapshot(time.Now())
	if len(tasks) != 1 || tasks[0].Kind != "agent" || tasks[0].State != "completed" {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksCodexSubagentCanRunAgainAfterCompletion(t *testing.T) {
	for _, tool := range []string{"sendInput", "resumeAgent"} {
		t.Run(tool, func(t *testing.T) {
			c := &conversation{threadID: "root"}
			observe := func(method, itemID, tool, state string) {
				t.Helper()
				params, err := json.Marshal(map[string]any{
					"threadId": "root",
					"item": map[string]any{
						"id": itemID, "type": "collabAgentToolCall", "tool": tool,
						"agentsStates": map[string]any{"child": map[string]string{"status": state}},
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				c.observeBackgroundNotification(notification{Method: method, Params: params})
			}
			assertTask := func(runID, state string, at time.Time) {
				t.Helper()
				tasks := c.backgroundObserved.Snapshot(at)
				if len(tasks) != 1 || tasks[0].ID != "agent:child" || tasks[0].RunID != runID || tasks[0].State != state || (tasks[0].EndedAt != nil) != (state == "completed") {
					t.Fatalf("tasks = %+v, want child run %s in state %s", tasks, runID, state)
				}
			}
			observe("item/completed", "spawn", "spawnAgent", "running")
			observe("item/started", "wait-1", "wait", "running")
			assertTask("spawn", "running", time.Now())
			observe("item/completed", "wait-1", "wait", "completed")
			// Replaying the old dispatch or a wait cannot restart a settled run.
			observe("item/completed", "spawn", "spawnAgent", "running")
			observe("item/started", "wait-1", "wait", "running")
			assertTask("spawn", "completed", time.Now())

			observe("item/started", "next-run", tool, "running")
			observe("item/completed", "next-run", tool, "running")
			observe("item/started", "wait-2", "wait", "running")
			// The second run must survive expiry of the first run's recent outcome.
			assertTask("next-run", "running", time.Now().Add(time.Minute))
			// A terminal dispatch replay from the previous run cannot settle
			// this run or poison its subsequent running updates.
			for _, state := range []string{"completed", "errored", "shutdown", "interrupted"} {
				observe("item/completed", "spawn", "spawnAgent", state)
				assertTask("next-run", "running", time.Now())
				observe("item/completed", "next-run", tool, "running")
				assertTask("next-run", "running", time.Now())
			}
			observe("item/completed", "next-run", tool, "completed")
			assertTask("next-run", "completed", time.Now())
			observe("item/completed", "wait-2", "wait", "completed")
			observe("item/completed", "next-run", tool, "running")
			assertTask("next-run", "completed", time.Now())
		})
	}
}

func TestBackgroundTasksPreservesObservedAgentsWhenShellInventoryUnsupported(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.replyError("thread/backgroundTerminals/list", -32601, "method not found")
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conv.Close() }()
	c := conv.(*conversation)
	// An agent first seen after the refusal must still show.
	if tasks, err := c.BackgroundTasks(context.Background()); !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 0 {
		t.Fatalf("tasks=%+v err=%v", tasks, err)
	}
	c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: "agent:child", Kind: "agent", State: "running"}, time.Now())
	tasks, err := c.BackgroundTasks(context.Background())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "agent:child" {
		t.Fatalf("tasks=%+v err=%v", tasks, err)
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	lists := 0
	for _, f := range srv.seen {
		if f.Method == "thread/backgroundTerminals/list" {
			lists++
		}
	}
	if lists != 1 {
		t.Fatalf("unsupported inventory asked %d times, want 1", lists)
	}
}

func TestStopBackgroundTaskTerminatesOneCodexTerminal(t *testing.T) {
	for _, tc := range []struct {
		name, taskID string
		reply        string
		code         int
		wantErr      error
		wantSent     bool
	}{
		{name: "terminated", taskID: "63962", reply: `{"terminated":true}`, wantSent: true},
		{name: "already exited", taskID: "63962", reply: `{"terminated":false}`, wantErr: ports.ErrBackgroundTaskNotStoppable, wantSent: true},
		{name: "unsupported", taskID: "63962", code: -32601, wantErr: ports.ErrBackgroundTaskNotStoppable, wantSent: true},
		{name: "not a listed terminal", taskID: "99", wantErr: ports.ErrBackgroundTaskNotStoppable},
		{name: "a subagent", taskID: "agent:child", wantErr: ports.ErrBackgroundTaskNotStoppable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"63962","itemId":"cmd-1","command":"npm run dev"}],"nextCursor":null}`)
			if tc.code != 0 {
				srv.replyError("thread/backgroundTerminals/terminate", tc.code, "refused")
			} else if tc.reply != "" {
				srv.reply("thread/backgroundTerminals/terminate", tc.reply)
			}
			conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conv.Close() }()
			c := conv.(*conversation)
			completeCodexBackgroundLaunch(c, "cmd-1")
			c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: "agent:child", Kind: "agent", State: "running"}, time.Now())
			tasks, _ := c.BackgroundTasks(context.Background())
			for _, task := range tasks {
				if task.Stoppable != (task.ID == "63962") {
					t.Fatalf("only the listed terminal is stoppable: %+v", tasks)
				}
			}
			err = c.StopBackgroundTask(context.Background(), tc.taskID)
			if !errors.Is(err, tc.wantErr) || (tc.wantErr == nil && err != nil) {
				t.Fatalf("err=%v, want %v", err, tc.wantErr)
			}
			if srv.sentMethod("thread/backgroundTerminals/terminate") != tc.wantSent {
				t.Fatalf("terminate sent=%v, want %v", !tc.wantSent, tc.wantSent)
			}
			if tc.wantSent {
				sent := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/backgroundTerminals/terminate" })
				var params struct{ ThreadID, ProcessID string }
				if err := json.Unmarshal(sent.Params, &params); err != nil || params.ThreadID != "thread-1" || params.ProcessID != "63962" {
					t.Fatalf("params=%s err=%v", sent.Params, err)
				}
			}
		})
	}
}

// Codex reports a terminated terminal with the signal's exit code; one AO
// stopped must not read as failed.
func TestStoppedCodexTerminalSettlesAsStopped(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"63962","itemId":"cmd-1","command":"npm run dev"},{"processId":"70001","itemId":"cmd-2","command":"npm run build"}],"nextCursor":null}`)
	srv.reply("thread/backgroundTerminals/terminate", `{"terminated":true}`)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conv.Close() }()
	c := conv.(*conversation)
	completeCodexBackgroundLaunch(c, "cmd-1")
	completeCodexBackgroundLaunch(c, "cmd-2")
	if _, err := c.BackgroundTasks(context.Background()); !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if err := c.StopBackgroundTask(context.Background(), "63962"); err != nil {
		t.Fatal(err)
	}
	// Both exit with a signal's code; only the one AO stopped is not a failure.
	srv.push(`{"method":"item/completed","params":{"threadId":"thread-1","item":{"id":"cmd-1","type":"commandExecution","processId":"63962","exitCode":143}}}`)
	srv.push(`{"method":"item/completed","params":{"threadId":"thread-1","item":{"id":"cmd-2","type":"commandExecution","processId":"70001","exitCode":1}}}`)
	deadline := time.Now().Add(3 * time.Second)
	for {
		states := map[string]string{}
		for _, task := range c.backgroundObserved.Snapshot(time.Now()) {
			states[task.ID] = task.State
		}
		if states["70001"] == "failed" {
			if states["63962"] != "stopped" {
				t.Fatalf("states=%v", states)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("completions never settled: %v", states)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestBackgroundTasksCodexUsesCommandStartAndHidesUnknownAge(t *testing.T) {
	for _, knownStart := range []bool{false, true} {
		t.Run(fmt.Sprint(knownStart), func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"cmd","command":"sleep 30"}]}`)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			before := time.Now()
			if knownStart {
				c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"item":{"id":"cmd","type":"commandExecution","command":"sleep 30"}}`)})
				completeCodexBackgroundLaunch(c, "cmd")
			} else {
				tasks, _ := c.BackgroundTasks(t.Context())
				if len(tasks) != 0 {
					t.Fatal("unconfirmed attachment promoted", tasks)
				}
				srv.reply("thread/read", `{"thread":{"id":"thread-1","turns":[{"id":"previous","status":"completed","items":[{"id":"cmd","type":"commandExecution","processId":"p","exitCode":null,"status":"completed"}]}]}}`)
				if _, err := c.ReadHistory(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			after := time.Now()
			for range 2 {
				tasks, _ := c.BackgroundTasks(t.Context())
				if len(tasks) != 1 || (tasks[0].StartedAt != nil) != knownStart {
					t.Fatalf("tasks=%+v", tasks)
				}
				if knownStart && (tasks[0].StartedAt.Before(before) || tasks[0].StartedAt.After(after)) {
					t.Fatal("poll moved command start", tasks)
				}
			}
		})
	}
}

func TestBackgroundTasksCodexCompletionSurvivesInventoryOrdering(t *testing.T) {
	for _, listed := range []bool{false, true} {
		t.Run(fmt.Sprint(listed), func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"cmd","command":"friendly command"}]}`)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"item":{"id":"cmd","type":"commandExecution","command":"shell wrapper"}}`)})
			if len(c.backgroundObserved.Snapshot(time.Now())) != 0 {
				t.Fatal("foreground start became background")
			}
			if listed {
				completeCodexBackgroundLaunch(c, "cmd")
				if _, err := c.BackgroundTasks(t.Context()); !errors.Is(err, ports.ErrBackgroundTasksPartial) {
					t.Fatal(err)
				}
			}
			// The terminal leaves a complete inventory before its completion arrives.
			c.backgroundObserved.ReconcileShells(nil, time.Now())
			c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"item":{"id":"cmd","type":"commandExecution","processId":"p","command":"shell wrapper","exitCode":1}}`)})
			c.backgroundObserved.ReconcileShells(nil, time.Now())
			tasks := c.backgroundObserved.Snapshot(time.Now())
			if !listed {
				if len(tasks) != 0 {
					t.Fatalf("foreground completion became background: %+v", tasks)
				}
				return
			}
			if len(tasks) != 1 || tasks[0].State != "failed" || tasks[0].StartedAt == nil || tasks[0].Description != "friendly command" {
				t.Fatalf("tasks=%+v", tasks)
			}
		})
	}
}

func TestBackgroundTasksCodexBoundsPendingCommandStarts(t *testing.T) {
	// A real listed task must survive pruning of hundreds of missed foreground completions.
	d, srv := newTestDriver(t)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"listed","command":"server"}]}`)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	completeCodexBackgroundLaunch(c, "listed")
	if _, err := c.BackgroundTasks(t.Context()); !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	for i := range 600 {
		raw := fmt.Sprintf(`{"item":{"id":"fg-%d","type":"commandExecution","command":"TOKEN=secret"}}`, i)
		c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(raw)})
	}
	if len(c.backgroundCommands) > 257 {
		t.Fatalf("unbounded starts: %d", len(c.backgroundCommands))
	}
	for _, command := range c.backgroundCommands {
		if strings.Contains(command.Description, "secret") {
			t.Fatal("stored raw credential")
		}
	}
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"item":{"id":"listed","type":"commandExecution","processId":"p","exitCode":1}}`)})
	tasks := c.backgroundObserved.Snapshot(time.Now())
	if len(tasks) != 1 || tasks[0].State != "failed" || tasks[0].Description != "server" {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksCodexLongForegroundNeverPromoted(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"cmd","command":"long foreground build"}]}`)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"threadId":"thread-1","turnId":"turn-1","item":{"id":"cmd","type":"commandExecution","command":"long foreground build"}}`)})
	for range 3 {
		tasks, err := c.BackgroundTasks(t.Context())
		if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 0 {
			t.Fatalf("foreground became background: %+v err=%v", tasks, err)
		}
		if err := c.StopBackgroundTask(t.Context(), "p"); !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
			t.Fatalf("foreground stoppable: %v", err)
		}
	}
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"threadId":"thread-1","turnId":"turn-1","item":{"id":"cmd","type":"commandExecution","processId":"p","exitCode":1}}`)})
	srv.reply("thread/backgroundTerminals/list", `{"data":[]}`)
	c.observeBackgroundNotification(notification{Method: "turn/completed", Params: []byte(`{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}`)})
	tasks, _ := c.BackgroundTasks(t.Context())
	if len(tasks) != 0 {
		t.Fatalf("foreground failure became background outcome: %+v", tasks)
	}
	if srv.sentMethod("thread/backgroundTerminals/terminate") {
		t.Fatal("sent terminate for foreground")
	}
}

func TestBackgroundTasksCodexRequiresPostBoundaryInventory(t *testing.T) {
	for _, boundary := range []string{"call", "turn"} {
		t.Run(boundary, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"cmd","command":"server"}]}`)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"turnId":"turn-1","item":{"id":"cmd","type":"commandExecution","command":"server"}}`)})
			tasks, _ := c.BackgroundTasks(t.Context())
			if len(tasks) != 0 {
				t.Fatalf("promoted before %s boundary: %+v", boundary, tasks)
			}

			for _, raw := range []string{
				`{"threadId":"child-thread","turn":{"id":"turn-1","status":"completed"}}`,
				`{"threadId":"thread-1","turn":{"id":"another-turn","status":"completed"}}`,
			} {
				c.observeBackgroundNotification(notification{Method: "turn/completed", Params: []byte(raw)})
				tasks, _ = c.BackgroundTasks(t.Context())
				if len(tasks) != 0 {
					t.Fatal("unrelated boundary promoted command", tasks)
				}
			}
			if boundary == "call" {
				c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"turnId":"turn-1","item":{"id":"cmd","type":"commandExecution","processId":"p","exitCode":null}}`)})
			} else {
				c.observeBackgroundNotification(notification{Method: "turn/completed", Params: []byte(`{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}`)})
			}
			if len(c.backgroundObserved.Snapshot(time.Now())) != 0 {
				t.Fatal("boundary alone created a job")
			}
			tasks, _ = c.BackgroundTasks(t.Context())
			if len(tasks) != 1 || tasks[0].State != "running" || !tasks[0].Stoppable {
				t.Fatalf("post-boundary job missing: %+v", tasks)
			}
		})
	}
}

func TestBackgroundTasksCodexCompletionDuringInventoryWaitsForNextRead(t *testing.T) {
	for _, terminal := range []bool{false, true} {
		t.Run(fmt.Sprint(terminal), func(t *testing.T) {
			d, srv := newTestDriver(t)
			// No canned response: hold the first list RPC until after completion.
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"item":{"id":"cmd","type":"commandExecution"}}`)})
			result := make(chan []ports.ChatBackgroundTask, 1)
			go func() { tasks, _ := c.BackgroundTasks(t.Context()); result <- tasks }()
			request := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/backgroundTerminals/list" })
			if terminal {
				c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"item":{"id":"cmd","type":"commandExecution","processId":"p","exitCode":1}}`)})
			} else {
				completeCodexBackgroundLaunch(c, "cmd")
			}
			inventory := `{"data":[{"processId":"p","itemId":"cmd","command":"server"}]}`
			srv.push(`{"id":` + string(*request.ID) + `,"result":` + inventory + `}`)
			if tasks := <-result; len(tasks) != 0 {
				t.Fatalf("pre-boundary inventory promoted: %+v", tasks)
			}
			srv.reply("thread/backgroundTerminals/list", inventory)
			tasks, _ := c.BackgroundTasks(t.Context())
			if terminal {
				if len(tasks) != 0 {
					t.Fatal("terminal foreground resurrected", tasks)
				}
			} else if len(tasks) != 1 || tasks[0].State != "running" {
				t.Fatalf("later background inventory missing: %+v", tasks)
			}
		})
	}
}

func TestBackgroundTasksCodexKeepsConfirmedJobDuringForegroundWork(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"server","itemId":"background","command":"dev server"},{"processId":"build","itemId":"foreground","command":"build"}]}`)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	completeCodexBackgroundLaunch(c, "background")
	c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"turnId":"new-turn","item":{"id":"foreground","type":"commandExecution","command":"build"}}`)})
	tasks, err := c.BackgroundTasks(t.Context())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "server" || !tasks[0].Stoppable {
		t.Fatalf("tasks=%+v err=%v", tasks, err)
	}
	if err := c.StopBackgroundTask(t.Context(), "build"); !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
		t.Fatal(err)
	}
}

func TestBackgroundTasksCodexHistoryRequiresExplicitCompletion(t *testing.T) {
	for _, status := range []string{"completed", "failed", "interrupted", "inProgress", "futureStatus"} {
		t.Run(status, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"cmd","command":"build"}]}`)
			srv.reply("thread/read", fmt.Sprintf(`{"thread":{"id":"thread-1","turns":[{"id":"turn","status":%q,"items":[{"id":"cmd","type":"commandExecution","exitCode":null}]}]}}`, status))
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			_, err = c.ReadHistory(t.Context())
			if (status == "inProgress") != errors.Is(err, ports.ErrChatHistoryUnsettled) {
				t.Fatal(err)
			}
			tasks, _ := c.BackgroundTasks(t.Context())
			expected := 0
			if status == "completed" || status == "failed" || status == "interrupted" {
				expected = 1
			}
			if len(tasks) != expected {
				t.Fatalf("status %s tasks=%+v", status, tasks)
			}
		})
	}
}

func TestBackgroundTasksCodexLiveReconnectRecoversSettledLaunches(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.replyError("initialize", -32600, "Already initialized")
	workspace := t.TempDir()
	proc, err := d.spawn(t.Context(), "codex", workspace, nil)
	if err != nil {
		t.Fatal(err)
	}
	d.persistent = true
	d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41}, nil
	}
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"active"}}}`)
	srv.reply("thread/turns/list", `{"data":[{"id":"current","status":"inProgress"},{"id":"previous","status":"completed"}]}`)
	srv.reply("thread/items/list", `{"data":[{"turnId":"previous","item":{"id":"server","type":"commandExecution","exitCode":null}},{"turnId":"current","item":{"id":"build","type":"commandExecution","exitCode":null}}]}`)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"old-shell","itemId":"server","command":"npm run dev"},{"processId":"foreground","itemId":"build","command":"build"}]}`)
	srv.reply("thread/backgroundTerminals/terminate", `{"terminated":true}`)
	opened, err := d.Reconnect(t.Context(), ports.ChatResumeConfig{SessionID: "reconnect", ProviderConversationID: "thread-1", WorkspacePath: workspace, DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	for range 2 {
		tasks, err := c.BackgroundTasks(t.Context())
		if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "old-shell" || !tasks[0].Stoppable || tasks[0].StartedAt != nil {
			t.Fatalf("reconnected tasks=%+v err=%v", tasks, err)
		}
	}
	if err := c.StopBackgroundTask(t.Context(), "foreground"); !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
		t.Fatal(err)
	}
	if err := c.StopBackgroundTask(t.Context(), "old-shell"); err != nil {
		t.Fatal(err)
	}
	// An active launch was retained but could not qualify until a later boundary.
	c.observeBackgroundNotification(notification{Method: "turn/completed", Params: []byte(`{"threadId":"thread-1","turn":{"id":"current","status":"completed"}}`)})
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`)
	srv.reply("thread/turns/list", `{"data":[{"id":"current","status":"completed"},{"id":"previous","status":"completed"}]}`)
	tasks, err := c.BackgroundTasks(t.Context())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 2 {
		t.Fatalf("post-boundary tasks=%+v err=%v", tasks, err)
	}
	foundLive := false
	for _, task := range tasks {
		if task.ID == "foreground" {
			foundLive = task.State == "running" && task.Stoppable
		}
	}
	if !foundLive {
		t.Fatalf("surviving active launch missing after completion: %+v", tasks)
	}
	if _, err := c.BackgroundTasks(t.Context()); !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if srv.sentMethod("thread/resume") {
		t.Fatal("background history read resumed the thread")
	}
	srv.mu.Lock()
	historyReads := 0
	for _, request := range srv.seen {
		if request.Method == "thread/read" {
			historyReads++
		}
	}
	srv.mu.Unlock()
	if historyReads != 4 {
		t.Fatalf("background history read %d times; want two active reads and an idle bracket", historyReads)
	}
	select {
	case event := <-c.events:
		t.Fatalf("background history replayed transcript: %+v", event)
	default:
	}
}

func TestBackgroundTasksCodexReconnectHistoryFailureCanRetry(t *testing.T) {
	for _, bad := range []string{`{"thread":{"id":"other","turns":[]}}`, `{"thread":{"id":"thread-1"}}`} {
		t.Run(bad, func(t *testing.T) {
			d, srv := newTestDriver(t)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.mu.Lock()
			c.backgroundHistoryPending = true
			c.mu.Unlock()
			srv.reply("thread/read", bad)
			srv.reply("thread/turns/list", `{}`)
			if _, err := c.BackgroundTasks(t.Context()); err == nil || errors.Is(err, ports.ErrBackgroundTasksPartial) {
				t.Fatalf("invalid history accepted: %v", err)
			}
			if srv.sentMethod("thread/backgroundTerminals/list") {
				t.Fatal("listed before history was validated")
			}
			srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`)
			srv.reply("thread/turns/list", `{"data":[{"id":"past","status":"completed"}]}`)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"itemId":"cmd","processId":"p","command":"server"}]}`)
			tasks, err := c.BackgroundTasks(t.Context())
			if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || !tasks[0].Stoppable {
				t.Fatalf("retry tasks=%+v err=%v", tasks, err)
			}
		})
	}
}

func TestBackgroundTasksCodexReconnectInventoryDoesNotRequireReplayIdentity(t *testing.T) {
	for _, history := range []string{
		`{"thread":{"id":"thread-1","status":{"type":"idle"},"turns":[{"id":"past","status":"completed","items":[]}]}}`,
		`{"thread":{"id":"thread-1","status":{"type":"idle"},"turns":[]}}`,
		`{"thread":{"id":"thread-1","status":{"type":"idle"},"turns":[{"id":"past","status":"completed","items":[{"id":"replayed-command","type":"commandExecution","exitCode":0}]}]}}`,
	} {
		t.Run(history, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/read", history)
			srv.reply("thread/turns/list", `{"data":[]}`)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"old-process","itemId":"runtime-command","command":"server"}]}`)
			srv.reply("thread/backgroundTerminals/terminate", `{"terminated":true}`)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.mu.Lock()
			c.backgroundHistoryPending = true
			c.mu.Unlock()
			tasks, err := c.BackgroundTasks(t.Context())
			if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "old-process" || !tasks[0].Stoppable || tasks[0].StartedAt != nil {
				t.Fatalf("tasks=%+v err=%v", tasks, err)
			}
			if err := c.StopBackgroundTask(t.Context(), "old-process"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestBackgroundTasksCodexReconnectNeedsStableIdleInventory(t *testing.T) {
	idle := `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`
	active := `{"thread":{"id":"thread-1","status":{"type":"active"}}}`
	past := `{"data":[{"id":"past","status":"completed"}],"itemsRevision":"v1"}`
	for _, tc := range []struct{ name, before, after, first, last string }{
		{"active before", active, idle, past, past},
		{"unknown before", `{"thread":{"id":"thread-1"}}`, idle, `{"data":[]}`, past},
		{"in progress before", idle, idle, `{"data":[{"id":"past","status":"inProgress"}]}`, past},
		{"unknown turn", idle, idle, `{"data":[{"id":"past","status":"future"}]}`, past},
		{"missing turn identity", idle, idle, `{"data":[{"status":"completed"}]}`, past},
		{"active after", idle, active, past, past},
		{"new turn completed between reads", idle, idle, past, `{"data":[{"id":"next","status":"completed"}],"itemsRevision":"v1"}`},
		{"revision changed", idle, idle, past, `{"data":[{"id":"past","status":"completed"}],"itemsRevision":"v2"}`},
		{"missing revision on partial history", idle, idle, `{"data":[{"id":"past","status":"completed"}],"nextCursor":"older"}`, past},
		{"malformed after", idle, `{"thread":{"id":"other"}}`, past, past},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/read", idle)
			srv.reply("thread/turns/list", past)
			srv.reply("thread/items/list", `{"data":[]}`)
			srv.respondSequence("thread/read", tc.before, tc.after)
			srv.respondSequence("thread/turns/list", tc.first, tc.last)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"unmatched","command":"build"}]}`)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.backgroundHistoryPending = true
			tasks, _ := c.BackgroundTasks(t.Context())
			if len(tasks) != 0 {
				t.Fatalf("unproven foreground promoted: %+v", tasks)
			}
			if err := c.StopBackgroundTask(t.Context(), "p"); !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
				t.Fatal(err)
			}
			c.mu.Lock()
			pending := c.backgroundHistoryPending
			c.mu.Unlock()
			if !pending {
				t.Fatal("unstable recovery stopped retrying")
			}
			srv.reply("thread/read", idle)
			tasks, err = c.BackgroundTasks(t.Context())
			if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || !tasks[0].Stoppable {
				t.Fatalf("idle retry tasks=%+v err=%v", tasks, err)
			}
		})
	}
}

func TestBackgroundTasksCodexRecoveredInventoryWithoutItemIDRemainsStoppable(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"},"turns":[]}}`)
	srv.reply("thread/turns/list", `{"data":[]}`)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","command":"server"}]}`)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	c.backgroundHistoryPending = true
	for range 3 {
		tasks, err := c.BackgroundTasks(t.Context())
		if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || !tasks[0].Stoppable || tasks[0].StartedAt != nil {
			t.Fatalf("tasks=%+v err=%v", tasks, err)
		}
	}
}

func TestBackgroundTasksCodexReconnectBracketsAllInventoryPages(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"},"turns":[]}}`)
	srv.reply("thread/turns/list", `{"data":[]}`)
	srv.respondSequence("thread/backgroundTerminals/list",
		`{"data":[{"processId":"p1","itemId":"i1","command":"one"}],"nextCursor":"next"}`,
		`{"data":[{"processId":"p2","itemId":"i2","command":"two"}]}`)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	c.backgroundHistoryPending = true
	tasks, err := c.BackgroundTasks(t.Context())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 2 {
		t.Fatalf("tasks=%+v err=%v", tasks, err)
	}
	srv.mu.Lock()
	var methods []string
	for _, req := range srv.seen {
		if req.Method == "thread/read" || req.Method == "thread/backgroundTerminals/list" {
			methods = append(methods, req.Method)
		}
	}
	srv.mu.Unlock()
	if got := strings.Join(methods, ","); got != "thread/read,thread/backgroundTerminals/list,thread/backgroundTerminals/list,thread/read" {
		t.Fatal(got)
	}
}

func TestBackgroundTasksCodexKeepsTerminalOutputAfterTheTurn(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"93667","itemId":"exec-1","command":"for i in $(seq 1 40); do echo tick-$i; sleep 1; done"}],"nextCursor":null}`)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conv.Close() }()
	c := conv.(*conversation)
	delta := func(thread, item, text string) {
		params, _ := json.Marshal(map[string]string{"threadId": thread, "itemId": item, "turnId": "turn-1", "delta": text})
		c.observeBackgroundNotification(notification{Method: "item/commandExecution/outputDelta", Params: params})
	}
	commandStarted(c, "exec-1")
	commandStarted(c, "exec-2")
	// The launch call returned while the process kept running.
	completeCodexBackgroundLaunch(c, "exec-1")
	// Measured on codex-cli 0.158.0: deltas keep coming on the exec item after turn/completed.
	delta(c.threadID, "exec-1", "tick-1\n")
	delta(c.threadID, "exec-1", "tick-2\n")
	delta("child-thread", "exec-1", "not ours\n")
	delta(c.threadID, "exec-2", "a foreground command\n")

	reader := conv.(ports.ChatBackgroundTaskOutputReader)
	if _, err := reader.BackgroundTaskOutput(context.Background(), "93667"); !errors.Is(err, ports.ErrBackgroundTaskOutputUnavailable) {
		t.Fatalf("read output before the terminal was listed: %v", err)
	}
	tasks, _ := conv.(ports.ChatBackgroundTaskInspector).BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].Command != "for i in $(seq 1 40); do echo tick-$i; sleep 1; done" || tasks[0].RunID != "exec-1" {
		t.Fatalf("tasks=%+v", tasks)
	}
	got, err := reader.BackgroundTaskOutput(context.Background(), "93667")
	if err != nil || got.Text != "tick-1\ntick-2" || got.Truncated {
		t.Fatalf("output=%+v err=%v", got, err)
	}
	if _, err := reader.BackgroundTaskOutput(context.Background(), "unknown"); !errors.Is(err, ports.ErrBackgroundTaskOutputUnavailable) {
		t.Fatalf("unknown task err=%v", err)
	}
	if c.backgroundOutput.MaxDeltas != codexMaxOutputDeltas {
		t.Fatalf("delta cap=%d", c.backgroundOutput.MaxDeltas)
	}
}

func commandStarted(c *conversation, item string) {
	c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"item":{"id":"` + item + `","type":"commandExecution","command":"x"}}`)})
}

func commandOutput(c *conversation, item, text string) {
	params, _ := json.Marshal(map[string]string{"itemId": item, "delta": text})
	c.observeBackgroundNotification(notification{Method: "item/commandExecution/outputDelta", Params: params})
}

// Reproduced with real Codex on Windows: a quiet dev server, then 18 pings.
func TestBackgroundTaskOutputCodexKeepsAListedTerminalPastForegroundCommands(t *testing.T) {
	c := &conversation{}
	commandStarted(c, "server")
	commandOutput(c, "server", "QUIET-START server on http://localhost:4000\n")
	// What a listing records for a terminal it reports.
	c.backgroundOutput.Pin([]string{"server"})
	c.rememberBackgroundRun("4000", "server")
	c.backgroundObserved.ReconcileShells([]ports.ChatBackgroundTask{{ID: "4000", RunID: "server", Kind: "shell", State: "running"}}, time.Now())
	for i := range 18 {
		item := fmt.Sprintf("ping-%d", i)
		commandStarted(c, item)
		commandOutput(c, item, "Reply from 127.0.0.1\n")
	}
	got, err := c.BackgroundTaskOutput(context.Background(), "4000")
	if err != nil || got.Text != "QUIET-START server on http://localhost:4000" || got.Truncated {
		t.Fatalf("output=%+v err=%v", got, err)
	}
}

func TestBackgroundTaskOutputCodexStaysReadableAfterTheTaskEnds(t *testing.T) {
	c := &conversation{}
	commandStarted(c, "late")
	commandOutput(c, "late", "LATE2 starting\n")
	// It ends before any listing saw it, and the stream missed its last line.
	c.observeBackgroundNotification(notification{Method: "item/completed", Params: []byte(`{"item":{"id":"late","type":"commandExecution","processId":"70001","exitCode":5,"aggregatedOutput":"LATE2 starting\nLATE2 FATAL: exit 5\n"}}`)})
	// Once settled tasks leave the reading (30 s), the output is still buffered.
	c.backgroundObserved = backgroundtasks.Tracker{}
	got, err := c.BackgroundTaskOutput(context.Background(), "70001")
	if err != nil || got.Text != "LATE2 starting\nLATE2 FATAL: exit 5" {
		t.Fatalf("output=%+v err=%v", got, err)
	}
	// Evicted by later commands: unavailable is honest, empty-and-ready is not.
	for i := range 3 * 16 {
		commandOutput(c, fmt.Sprintf("fg-%d", i), "x\n")
	}
	if got, err := c.BackgroundTaskOutput(context.Background(), "70001"); err != nil || got.Text != "" || !got.Truncated {
		t.Fatalf("evicted output=%+v err=%v", got, err)
	}
}

// Reproduced with real Codex after a daemon restart: a quiet terminal that
// printed before this controller attached.
func TestBackgroundTaskOutputCodexMarksAQuietTerminalFromBeforeAttach(t *testing.T) {
	c := &conversation{}
	c.backgroundObserved.ReconcileShells([]ports.ChatBackgroundTask{{ID: "4000", RunID: "server", Kind: "shell", State: "running"}}, time.Now())
	if got, err := c.BackgroundTaskOutput(context.Background(), "4000"); err != nil || got.Text != "" || !got.Truncated {
		t.Fatalf("output=%+v err=%v", got, err)
	}
	// One whose start this controller saw has simply printed nothing yet.
	commandStarted(c, "fresh")
	c.backgroundObserved.ReconcileShells([]ports.ChatBackgroundTask{{ID: "4001", RunID: "fresh", Kind: "shell", State: "running"}}, time.Now())
	if got, err := c.BackgroundTaskOutput(context.Background(), "4001"); err != nil || got.Text != "" || got.Truncated {
		t.Fatalf("output=%+v err=%v", got, err)
	}
	// One that printed, then lost its output and its eviction record, is missing output.
	commandOutput(c, "fresh", "ready\n")
	for i := range 128 {
		commandOutput(c, fmt.Sprintf("fg-%d", i), "x\n")
	}
	if _, kept := c.backgroundOutput.Read("fresh"); kept {
		t.Fatal("output still buffered")
	}
	if got, err := c.BackgroundTaskOutput(context.Background(), "4001"); err != nil || got.Text != "" || !got.Truncated {
		t.Fatalf("evicted output=%+v err=%v", got, err)
	}
}

func TestBackgroundTaskOutputCodexMarksAMissedStart(t *testing.T) {
	c := &conversation{}
	// Attached part way through: no item/started for this command.
	commandOutput(c, "running", "tick-9\n")
	c.rememberBackgroundRun("9", "running")
	got, err := c.BackgroundTaskOutput(context.Background(), "9")
	if err != nil || got.Text != "tick-9" || !got.Truncated {
		t.Fatalf("output=%+v err=%v", got, err)
	}
}

func TestBackgroundTasksCodexRestoresStartTimeAcrossRestartAndReconnect(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "ses-reconnect-test"
	store := backgroundtasks.NewFileStore(dataDir)

	d, srv := newTestDriver(t)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"proc-1","itemId":"cmd-1","command":"python serve.py"}]}`)

	opened, err := d.Start(t.Context(), ports.ChatStartConfig{
		SessionID:     domain.SessionID(sessionID),
		DataDir:       dataDir,
		WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c1 := opened.(*conversation)
	c1.backgroundObserved.SessionID = sessionID
	c1.backgroundObserved.Store = store

	startMs := time.Now().Add(-15 * time.Minute).UnixMilli()
	wantStart := time.UnixMilli(startMs).UTC()

	c1.observeBackgroundNotification(notification{
		Method: "item/started",
		Params: []byte(fmt.Sprintf(`{"startedAtMs":%d,"item":{"id":"cmd-1","type":"commandExecution","command":"python serve.py"}}`, startMs)),
	})
	completeCodexBackgroundLaunch(c1, "cmd-1")

	tasks1, err := c1.BackgroundTasks(t.Context())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks1) != 1 || tasks1[0].StartedAt == nil || !tasks1[0].StartedAt.Equal(wantStart) {
		t.Fatalf("first conversation start time = %+v, err = %v, want %v", tasks1, err, wantStart)
	}

	// Simulate restart / reconnect: fresh driver and conversation attaching to same session & data dir.
	d2, srv2 := newTestDriver(t)
	srv2.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"proc-1","itemId":"cmd-1","command":"python serve.py"}]}`)

	opened2, err := d2.Start(t.Context(), ports.ChatStartConfig{
		SessionID:     domain.SessionID(sessionID),
		DataDir:       dataDir,
		WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer opened2.Close()
	c2 := opened2.(*conversation)
	c2.backgroundObserved.SessionID = sessionID
	c2.backgroundObserved.Store = backgroundtasks.NewFileStore(dataDir)
	completeCodexBackgroundLaunch(c2, "cmd-1")

	tasks2, err := c2.BackgroundTasks(t.Context())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks2) != 1 || tasks2[0].StartedAt == nil || !tasks2[0].StartedAt.Equal(wantStart) {
		t.Fatalf("reconnected conversation did not preserve start time: %+v, err = %v, want %v", tasks2, err, wantStart)
	}

	// A new run of the same process/task id with a new item ID resets elapsed time.
	newStartMs := time.Now().UnixMilli()
	wantNewStart := time.UnixMilli(newStartMs).UTC()
	srv2.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"proc-1","itemId":"cmd-2","command":"python serve.py"}]}`)
	c2.observeBackgroundNotification(notification{
		Method: "item/started",
		Params: []byte(fmt.Sprintf(`{"startedAtMs":%d,"item":{"id":"cmd-2","type":"commandExecution","command":"python serve.py"}}`, newStartMs)),
	})
	completeCodexBackgroundLaunch(c2, "cmd-2")

	tasks3, err := c2.BackgroundTasks(t.Context())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks3) != 1 || tasks3[0].StartedAt == nil || !tasks3[0].StartedAt.Equal(wantNewStart) {
		t.Fatalf("new run did not start from zero / its own start time: %+v, want %v", tasks3, wantNewStart)
	}
}

func TestBackgroundTasksReconnectBoundedHistory(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"},"turns":[]}}`)
	srv.reply("thread/turns/list", `{"data":[{"id":"last","status":"completed"}],"itemsRevision":"stable","nextCursor":"older"}`)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"old","command":"server"}]}`)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	c.backgroundHistoryPending = true
	tasks, err := c.BackgroundTasks(t.Context())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || !tasks[0].Stoppable {
		t.Fatalf("missing recovered job: %+v, %v", tasks, err)
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	for _, req := range srv.seen {
		var p struct {
			IncludeTurns bool
			Limit        int
			ItemsView    string
			Cursor       string
		}
		if req.Method != "thread/read" && req.Method != "thread/turns/list" {
			continue
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			t.Fatal(err)
		}
		if p.IncludeTurns || req.Method == "thread/turns/list" && (p.Limit < 1 || p.Limit > 32 || p.ItemsView != "notLoaded" || p.Cursor != "") {
			t.Fatalf("unbounded recovery: %s %s", req.Method, req.Params)
		}
	}
}

func TestBackgroundTasksLegacyReconnect(t *testing.T) {
	const recent = `{"data":[{"id":"latest","status":"completed"}],"nextCursor":"older"}`
	const older = `{"data":[{"id":"old","status":"completed"}]}`
	for _, tc := range []struct {
		name, last string
		want       int
	}{
		{"stable", older, 1},
		{"repeated cursor", recent, 0},
		{"changed outside recent page", `{"data":[{"id":"different","status":"completed"}]}`, 0},
		{"older turn active", `{"data":[{"id":"old","status":"inProgress"}]}`, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.backgroundHistoryPending = true
			srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`)
			srv.respondSequence("thread/turns/list", recent, older, recent, tc.last)
			srv.reply("thread/items/list", `{"data":[]}`)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"old-shell","command":"serve"}]}`)
			tasks, err := c.BackgroundTasks(t.Context())
			if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != tc.want || (len(tasks) > 0 && !tasks[0].Stoppable) {
				t.Fatalf("tasks=%+v err=%v", tasks, err)
			}
		})
	}
}

func TestBackgroundTasksOptionalLaunchHistory(t *testing.T) {
	d, srv := newTestDriver(t)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	c.backgroundHistoryPending = true
	completeCodexBackgroundLaunch(c, "known")
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"active"}}}`)
	srv.reply("thread/turns/list", `{"data":[{"id":"current","status":"inProgress"}]}`)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"known"},{"processId":"q","itemId":"unknown"}]}`)
	srv.replyErrorOnce("thread/items/list", -32000, "temporary error")
	if _, err := c.BackgroundTasks(t.Context()); err == nil || errors.Is(err, ports.ErrBackgroundTasksPartial) || srv.sentMethod("thread/backgroundTerminals/list") {
		t.Fatalf("unexpected inventory after provider failure: %v", err)
	}
	srv.reply("thread/items/list", `{"data":[]}`)
	srv.replyErrorOnce("thread/items/list", -32601, "method not found")
	for range 2 {
		tasks, err := c.BackgroundTasks(t.Context())
		if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "p" || !tasks[0].Stoppable {
			t.Fatalf("tasks=%+v err=%v", tasks, err)
		}
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	reads := 0
	for _, req := range srv.seen {
		if req.Method == "thread/items/list" {
			reads++
		}
	}
	if reads != 2 {
		t.Fatalf("launch reads=%d, want one transient failure and one unsupported method", reads)
	}
}

func TestBackgroundTasksIncompleteLegacyHeaders(t *testing.T) {
	for _, scenario := range []string{"unsupported", "slow page", "page cap", "missing status"} {
		t.Run(scenario, func(t *testing.T) {
			d, srv := newTestDriver(t)
			opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			c := opened.(*conversation)
			c.backgroundHistoryPending = true
			if scenario == "unsupported" || scenario == "missing status" {
				completeCodexBackgroundLaunch(c, "known")
			}
			srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`)
			srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"known"},{"processId":"q","itemId":"unknown"}]}`)
			switch scenario {
			case "unsupported":
				srv.replyError("thread/turns/list", -32601, "method not found")
			case "missing status":
				srv.reply("thread/read", `{"thread":{"id":"thread-1"}}`)
				srv.reply("thread/turns/list", `{"data":[{"id":"latest","status":"completed"}]}`)
				srv.reply("thread/items/list", `{"data":[]}`)
			default:
				srv.reply("thread/items/list", `{"data":[{"turnId":"t0","item":{"id":"known","type":"commandExecution","exitCode":null}}]}`)
				count := 1
				if scenario == "page cap" {
					count = 128
				}
				pages := make([]string, count)
				for i := range pages {
					pages[i] = fmt.Sprintf(`{"data":[{"id":"t%d","status":"completed"}],"nextCursor":"page%d"}`, i, i+1)
				}
				srv.respondSequence("thread/turns/list", pages...)
			}
			for poll := range 3 {
				tasks, err := c.BackgroundTasks(t.Context())
				if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "p" || !tasks[0].Stoppable {
					t.Fatalf("poll %d: unverified launch or unavailable inventory: %+v %v", poll, tasks, err)
				}
				if scenario == "slow page" || scenario == "page cap" {
					srv.replyError("thread/turns/list", -32000, "repeated an exhausted scan")
				}
			}
		})
	}
}

func TestBackgroundTasksDeferredHistoryKeepsConfirmedJobs(t *testing.T) {
	check := func(t *testing.T, busyMethod string) {
		d, srv := newTestDriver(t)
		defer srv.fromClient.Close()
		opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		defer opened.Close()
		c := opened.(*conversation)
		c.backgroundHistoryPending = true
		completeCodexBackgroundLaunch(c, "server")
		srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"active"}}}`)
		srv.reply("thread/turns/list", `{"data":[{"id":"current","status":"inProgress"},{"id":"past","status":"completed"}]}`)
		srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"p","itemId":"server"},{"processId":"q","itemId":"build"}]}`)
		srv.reply("thread/backgroundTerminals/terminate", `{"terminated":true}`)
		if busyMethod != "timeout" {
			srv.replyErrorOnce(busyMethod, -32000, "another large history response is still queued")
		}
		for poll := range 2 {
			tasks, err := c.BackgroundTasks(t.Context())
			if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "p" || !tasks[0].Stoppable {
				t.Fatalf("poll %d: tasks=%+v err=%v", poll, tasks, err)
			}
			if poll == 0 && busyMethod == "timeout" {
				request := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/items/list" })
				srv.push(`{"id":` + string(*request.ID) + `,"result":{"data":[{"turnId":"past","item":{"id":"build","type":"commandExecution"}}]}}`)
			}
			srv.replyError("thread/items/list", -32000, "retried deferred history immediately")
		}
		if err := c.StopBackgroundTask(t.Context(), "q"); !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
			t.Fatalf("foreground build: %v", err)
		}
		time.Sleep(time.Minute)
		srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`)
		srv.reply("thread/turns/list", `{"data":[{"id":"current","status":"completed"}]}`)
		if tasks, err := c.BackgroundTasks(t.Context()); !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 2 {
			t.Fatalf("idle recovery did not retry: tasks=%+v err=%v", tasks, err)
		}
		if err := c.StopBackgroundTask(t.Context(), "p"); err != nil {
			t.Fatalf("confirmed server: %v", err)
		}
	}
	for _, method := range []string{"timeout", "thread/read", "thread/turns/list", "thread/items/list"} {
		t.Run(method, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { check(t, method) })
		})
	}
}

func TestBackgroundTasksCompletionBeforeLaunchRecovery(t *testing.T) {
	d, srv := newTestDriver(t)
	opened, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	c := opened.(*conversation)
	c.backgroundHistoryPending = true
	srv.reply("thread/read", `{"thread":{"id":"thread-1","status":{"type":"active"}}}`)
	srv.reply("thread/turns/list", `{"data":[{"id":"launch","status":"inProgress"}]}`)
	srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"server","itemId":"cmd"},{"processId":"build","itemId":"foreground"}]}`)

	first := make(chan error, 1)
	go func() {
		tasks, err := c.BackgroundTasks(t.Context())
		if len(tasks) != 0 {
			err = fmt.Errorf("premature recovery: %+v", tasks)
		}
		first <- err
	}()
	request := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/items/list" })
	c.observeBackgroundNotification(notification{Method: "turn/completed", Params: []byte(`{"threadId":"thread-1","turn":{"id":"launch","status":"completed"}}`)})
	srv.push(`{"id":` + string(*request.ID) + `,"result":{"data":[{"turnId":"launch","item":{"id":"cmd","type":"commandExecution","exitCode":null}}]}}`)
	if err := <-first; !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatalf("first inventory: %v", err)
	}

	c.observeBackgroundNotification(notification{Method: "item/started", Params: []byte(`{"turnId":"next","item":{"id":"foreground","type":"commandExecution"}}`)})
	srv.replyError("thread/items/list", -32000, "launch history must not be fetched again")
	srv.reply("thread/turns/list", `{"data":[{"id":"next","status":"inProgress"},{"id":"launch","status":"completed"}]}`)
	tasks, err := c.BackgroundTasks(t.Context())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "server" || !tasks[0].Stoppable {
		t.Fatalf("later active inventory: %+v, %v", tasks, err)
	}
}
