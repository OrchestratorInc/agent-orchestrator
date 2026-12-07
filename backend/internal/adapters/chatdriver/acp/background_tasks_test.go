package acp

import (
	"context"
	"errors"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestBackgroundTasksSharedACPTracking(t *testing.T) {
	c := &conversation{tools: make(map[string]*toolState)}
	read := func(count int) []ports.ChatBackgroundTask {
		t.Helper()
		tasks, err := c.BackgroundTasks(context.Background())
		if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != count {
			t.Fatalf("tasks=%+v err=%v", tasks, err)
		}
		return tasks
	}
	read(0)
	c.observeBackgroundTool(&toolState{id: "foreground", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusInProgress})
	read(0)
	input := map[string]any{"command": "sleep 1800", "run_in_background": true}
	kind, status := acpsdk.ToolKindExecute, acpsdk.ToolCallStatusInProgress
	c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
		ToolCallId: "launch", Kind: &kind, Status: &status, RawInput: input,
	}))
	tasks := read(1)
	if tasks[0].Kind != "shell" || tasks[0].Description != "sleep 1800" || tasks[0].Command != "sleep 1800" {
		t.Fatal(tasks)
	}
	status = acpsdk.ToolCallStatusCompleted
	c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
		ToolCallId: "launch", Status: &status, RawOutput: "Background command launched",
	}))
	tasks = read(1)
	if tasks[0].State != "completed" || tasks[0].EndedAt == nil {
		t.Fatal(tasks)
	}
	c.backgroundObserved.Finish("launch", "failed", time.Now().Add(-time.Minute))
	read(0)
}

func TestBackgroundTasksACPLaunchResultIsNotJobCompletion(t *testing.T) {
	tool := &toolState{id: "launch", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusInProgress, rawInput: map[string]any{"run_in_background": true}}
	c := &conversation{tools: map[string]*toolState{"launch": tool}}
	c.observeBackgroundTool(tool)
	completed := acpsdk.ToolCallStatusCompleted
	c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
		ToolCallId: "launch", Status: &completed, RawOutput: map[string]any{"task_id": "native-job"},
	}))
	tasks, _ := c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].ID != "native-job" || tasks[0].State != "running" {
		t.Fatal(tasks)
	}
	if ready, err := c.CanHibernate(context.Background()); ready || err != nil {
		t.Fatalf("hibernate with native job=%v %v", ready, err)
	}
	c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
		ToolCallId: "launch", RawOutput: map[string]any{"task_id": "native-job", "status": "completed"},
	}))
	tasks, _ = c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].ID != "native-job" || tasks[0].State != "completed" || tasks[0].EndedAt == nil {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksACPExplicitTerminalStateAfterMergedUpdate(t *testing.T) {
	for _, field := range []string{"state", "status"} {
		for _, state := range []string{"completed", "failed", "stopped"} {
			t.Run(field+"/"+state, func(t *testing.T) {
				tool := &toolState{id: "job", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusInProgress, rawInput: map[string]any{"background": true}}
				c := &conversation{tools: map[string]*toolState{"job": tool}}
				c.observeBackgroundTool(tool)
				completed := acpsdk.ToolCallStatusCompleted
				// The real merge preserves the original background input flag.
				c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
					ToolCallId: "job", Status: &completed, RawOutput: map[string]any{field: state},
				}))
				tasks, _ := c.BackgroundTasks(context.Background())
				if len(tasks) != 1 || tasks[0].ID != "job" || tasks[0].State != state || tasks[0].EndedAt == nil {
					t.Fatalf("tasks=%+v, want settled tool-ID task in state %s", tasks, state)
				}
				if ready, err := c.CanHibernate(context.Background()); !ready || err != nil {
					t.Fatalf("hibernate after explicit %s=%v %v", state, ready, err)
				}
			})
		}
	}
}

func TestBackgroundTasksACPNativeReadFailureDoesNotPretendEmpty(t *testing.T) {
	want := errors.New("native read failed")
	c := &conversation{backgroundTasks: func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return nil, want
	}}
	if _, err := c.BackgroundTasks(context.Background()); !errors.Is(err, want) {
		t.Fatal(err)
	}
	c.closed = true
	if _, err := c.BackgroundTasks(context.Background()); !errors.Is(err, errConversationClosed) {
		t.Fatal(err)
	}
}

func TestBackgroundTasksNativeListKeepsAnnouncedSubagentRuns(t *testing.T) {
	native := func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return []ports.ChatBackgroundTask{{ID: "dev", Kind: "shell", State: "running", Stoppable: true}}, nil
	}
	c := &conversation{backgroundTasks: native, announcedSubagents: &AnnouncedSubagents{}}
	// Subagent runs are only observed, so the reading is partial before any is.
	tasks, err := c.BackgroundTasks(context.Background())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 || tasks[0].ID != "dev" {
		t.Fatalf("tasks=%+v err=%v; want the native list, partial", tasks, err)
	}
	now := time.Now()
	c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: announcedTaskID("child-a"), Kind: "agent", State: "running"}, now)
	// A shell the agent launched is in the native list already.
	c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: "call_dev", Kind: "shell", State: "running"}, now)
	tasks, err = c.BackgroundTasks(context.Background())
	if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 2 || tasks[0].ID != "dev" || tasks[1].ID != announcedTaskID("child-a") {
		t.Fatalf("tasks=%+v err=%v; want the native list and the subagent run, partial", tasks, err)
	}
	// Without announced subagents the native list is the whole inventory.
	c = &conversation{backgroundTasks: native}
	if tasks, err := c.BackgroundTasks(context.Background()); err != nil || len(tasks) != 1 {
		t.Fatalf("tasks=%+v err=%v; want the native list, complete", tasks, err)
	}
}

func TestBackgroundTasksNativeAsyncLifecycleAcrossTurns(t *testing.T) {
	c := &conversation{sessionID: "native"}
	for _, raw := range []string{
		`{"sessionId":"native","update":{"sessionUpdate":"async_task_spawned","asyncTaskId":"job","taskType":"shell","name":"npm run dev","toolCallId":"launch"}}`,
		`{"sessionId":"native","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"paused"}}`,
	} {
		if !c.observeAsyncTaskNotification([]byte(raw)) {
			t.Fatal("async update rejected")
		}
	}
	// Turn reset must not erase an independent background job.
	c.tools = make(map[string]*toolState)
	tasks, _ := c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].State != "paused" || tasks[0].Description != "npm run dev" {
		t.Fatal(tasks)
	}
	c.observeAsyncTaskNotification([]byte(`{"sessionId":"other","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"failed"}}`))
	tasks, _ = c.BackgroundTasks(context.Background())
	if tasks[0].State != "paused" {
		t.Fatal("cross-session update accepted")
	}
	c.observeAsyncTaskNotification([]byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"completed"}}`))
	tasks, _ = c.BackgroundTasks(context.Background())
	if tasks[0].State != "completed" || tasks[0].EndedAt == nil {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksDeferACPHibernation(t *testing.T) {
	for _, status := range []acpsdk.ToolCallStatus{acpsdk.ToolCallStatusCompleted, acpsdk.ToolCallStatusFailed} {
		for _, tc := range []struct {
			name   string
			output any
		}{
			{name: "no output"},
			{name: "prose output", output: "Background command launched"},
			{name: "unstructured result", output: map[string]any{"output": "Background command launched"}},
		} {
			t.Run(string(status)+"/"+tc.name, func(t *testing.T) {
				c := &conversation{tools: make(map[string]*toolState)}
				kind, started := acpsdk.ToolKindExecute, acpsdk.ToolCallStatusInProgress
				c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
					ToolCallId: "job", Kind: &kind, Status: &started,
					RawInput: map[string]any{"command": "sleep 5", "run_in_background": true},
				}))
				if ready, err := c.CanHibernate(context.Background()); ready || err != nil {
					t.Fatalf("hibernate=%v %v", ready, err)
				}
				c.observeBackgroundTool(c.mergeToolUpdate(&acpsdk.SessionToolCallUpdate{
					ToolCallId: "job", Status: &status, RawOutput: tc.output,
				}))
				tasks, _ := c.BackgroundTasks(context.Background())
				if len(tasks) != 1 || tasks[0].State != string(status) || tasks[0].EndedAt == nil {
					t.Fatalf("tasks=%+v, want settled tool-ID task", tasks)
				}
				if ready, err := c.CanHibernate(context.Background()); !ready || err != nil {
					t.Fatalf("hibernate after %s=%v %v", status, ready, err)
				}
			})
		}
	}
}

func TestBackgroundTasksPausedAsyncTaskDefersACPHibernation(t *testing.T) {
	c := &conversation{sessionID: "native"}
	c.observeAsyncTaskNotification([]byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_spawned","asyncTaskId":"job","taskType":"shell"}}`))
	for _, state := range []string{"running", "paused"} {
		c.observeAsyncTaskNotification([]byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"` + state + `"}}`))
		if ready, err := c.CanHibernate(context.Background()); ready || err != nil {
			t.Fatalf("hibernate with %s task=%v %v", state, ready, err)
		}
	}
	c.observeAsyncTaskNotification([]byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"completed"}}`))
	if ready, err := c.CanHibernate(context.Background()); !ready || err != nil {
		t.Fatalf("hibernate after completion=%v %v", ready, err)
	}
}

func TestBackgroundTasksAsyncReplaysDoNotBlockHibernation(t *testing.T) {
	c := &conversation{sessionID: "native"}
	spawn := []byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_spawned","asyncTaskId":"job","taskType":"shell"}}`)
	c.observeAsyncTaskNotification(spawn)
	c.observeAsyncTaskNotification([]byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"completed"}}`))
	for _, state := range []string{"running", "paused"} {
		c.observeAsyncTaskNotification([]byte(`{"sessionId":"native","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"` + state + `"}}`))
		if ready, err := c.CanHibernate(context.Background()); !ready || err != nil {
			t.Fatalf("replayed %s blocked hibernation: %v %v", state, ready, err)
		}
	}
	c.backgroundObserved.Snapshot(time.Now().Add(time.Minute))
	c.observeAsyncTaskNotification(spawn)
	if ready, err := c.CanHibernate(context.Background()); !ready || err != nil {
		t.Fatalf("expired spawn replay blocked hibernation: %v %v", ready, err)
	}
}

func TestBackgroundTasksCopilotAsyncShell(t *testing.T) {
	for _, key := range []string{"task_id", "taskId", "backgroundTaskId", "background_id", "processId", "process_id", "shellId", "shell_id"} {
		t.Run(key, func(t *testing.T) {
			c := &conversation{}
			c.observeBackgroundTool(&toolState{id: "tool", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"command": "sleep 1800", "mode": "async"}, rawOutput: map[string]any{key: "native-shell"}})
			tasks, _ := c.BackgroundTasks(context.Background())
			if len(tasks) != 1 || tasks[0].ID != "native-shell" || tasks[0].State != "running" || tasks[0].Kind != "shell" {
				t.Fatal(tasks)
			}
			c.observeBackgroundTool(&toolState{id: "stop", status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{key: "native-shell"}, rawOutput: map[string]any{"status": "stopped"}})
			tasks, _ = c.BackgroundTasks(context.Background())
			if len(tasks) != 1 || tasks[0].ID != "native-shell" || tasks[0].State != "stopped" || tasks[0].EndedAt == nil {
				t.Fatal(tasks)
			}
			if ready, err := c.CanHibernate(context.Background()); !ready || err != nil {
				t.Fatalf("hibernate after shell stopped=%v %v", ready, err)
			}
		})
	}
}

func TestBackgroundTasksOpenCodeMachineOutputAndCompletion(t *testing.T) {
	c := &conversation{}
	tool := &toolState{id: "launch", kind: acpsdk.ToolKindThink, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"agent": "general", "background": true, "description": "Run demo"}, rawOutput: `{"sessionID":"ses_native","status":"running","truncated":false}`}
	c.observeBackgroundTool(tool)
	tasks, _ := c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].ID != "launch" || tasks[0].State != "running" || tasks[0].Kind != "agent" {
		t.Fatal(tasks)
	}
	tool.rawOutput = `{"sessionID":"ses_native","status":"completed"}`
	c.observeBackgroundTool(tool)
	tasks, _ = c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].State != "completed" || tasks[0].EndedAt == nil {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksWrappedMachineResult(t *testing.T) {
	c := &conversation{}
	c.observeBackgroundTool(&toolState{id: "launch", kind: acpsdk.ToolKindThink, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"agent": "general", "background": true}, rawOutput: map[string]any{"output": `{"sessionID":"native-child","status":"running"}`}})
	tasks, _ := c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].ID != "launch" || tasks[0].Kind != "agent" {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksDoNotUseSharedSessionIdentity(t *testing.T) {
	for _, key := range []string{"sessionId", "sessionID", "session_id"} {
		t.Run(key, func(t *testing.T) {
			c := &conversation{}
			for _, id := range []string{"one", "two"} {
				c.observeBackgroundTool(&toolState{id: id, kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusInProgress, rawInput: map[string]any{"background": true}, rawOutput: map[string]any{key: "shared"}})
			}
			tasks, _ := c.BackgroundTasks(context.Background())
			if len(tasks) != 2 {
				t.Fatal(tasks)
			}
			c.observeBackgroundTool(&toolState{id: "three", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"background": true}, rawOutput: map[string]any{key: "shared", "processId": "native"}})
			tasks, _ = c.BackgroundTasks(context.Background())
			if len(tasks) != 3 {
				t.Fatal(tasks)
			}
			c.backgroundObserved.Finish("native", "completed", time.Now())
			c.observeBackgroundTool(&toolState{id: "four", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"background": true}, rawOutput: map[string]any{key: "shared", "processId": "native"}})
			tasks, _ = c.BackgroundTasks(context.Background())
			for _, task := range tasks {
				if task.ID == "native" && (task.RunID != "four" || task.State != "running") {
					t.Fatal(tasks)
				}
			}
		})
	}
}

func TestBackgroundTasksAgentSessionReferencesDoNotBecomeIdentity(t *testing.T) {
	for _, key := range []string{"sessionId", "sessionID", "session_id"} {
		for _, terminal := range []string{"completed", "failed", "stopped"} {
			t.Run(key+terminal, func(t *testing.T) {
				c := &conversation{}
				launch := &toolState{id: "launch", kind: acpsdk.ToolKindThink, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"agent": "general", "background": true}, rawOutput: map[string]any{key: "child", "status": "running"}}
				c.observeBackgroundTool(launch)
				c.observeBackgroundTool(&toolState{id: "status", status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{key: "child"}, rawOutput: map[string]any{"status": terminal}})
				tasks, _ := c.BackgroundTasks(t.Context())
				if len(tasks) != 1 || tasks[0].ID != "launch" || tasks[0].State != terminal {
					t.Fatal(tasks)
				}
			})
		}
	}
	c := &conversation{}
	for _, id := range []string{"one", "two"} {
		c.observeBackgroundTool(&toolState{id: id, kind: acpsdk.ToolKindThink, status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"agent": "general", "background": true}, rawOutput: map[string]any{"sessionID": "shared", "status": "running"}})
	}
	c.observeBackgroundTool(&toolState{id: "status", status: acpsdk.ToolCallStatusCompleted, rawInput: map[string]any{"sessionID": "shared"}, rawOutput: map[string]any{"status": "completed"}})
	tasks, _ := c.BackgroundTasks(t.Context())
	if len(tasks) != 2 {
		t.Fatal(tasks)
	}
	for _, task := range tasks {
		if task.State != "running" {
			t.Fatal("ambiguous session reference settled a job", tasks)
		}
	}
}

func TestBackgroundTaskOutputNeedsAProviderSource(t *testing.T) {
	c := &conversation{tools: make(map[string]*toolState)}
	if _, err := c.BackgroundTaskOutput(context.Background(), "launch"); !errors.Is(err, ports.ErrBackgroundTaskOutputUnavailable) {
		t.Fatalf("event-tracked task err=%v", err)
	}
	c.backgroundTaskOutput = func(_ context.Context, _ *acpsdk.ClientSideConnection, id acpsdk.SessionId, task string) (ports.ChatBackgroundTaskOutput, error) {
		return ports.ChatBackgroundTaskOutput{Text: string(id) + ":" + task}, nil
	}
	c.sessionID = "native"
	if got, err := c.BackgroundTaskOutput(context.Background(), "launch"); err != nil || got.Text != "native:launch" {
		t.Fatalf("output=%+v err=%v", got, err)
	}
	// Agents and other work have no command line.
	c.observeBackgroundTool(&toolState{id: "agent", status: acpsdk.ToolCallStatusInProgress, rawInput: map[string]any{"prompt": "review", "command": "x", "run_in_background": true, "subagent_type": "reviewer"}})
	tasks, _ := c.BackgroundTasks(context.Background())
	if len(tasks) != 1 || tasks[0].Kind != "agent" || tasks[0].Command != "" {
		t.Fatal(tasks)
	}
}

func TestBackgroundTasksACPReplayDoesNotReportFinishedJobs(t *testing.T) {
	conv := replayConversation()
	conv.beginHistoryReplay("session-1")
	launch := func(id string, final acpsdk.ToolCallStatus, output any) []acpsdk.SessionUpdate {
		return []acpsdk.SessionUpdate{
			{ToolCall: &acpsdk.SessionUpdateToolCall{ToolCallId: acpsdk.ToolCallId(id), Title: "npm run dev", Kind: acpsdk.ToolKindExecute,
				Status: acpsdk.ToolCallStatusInProgress, RawInput: map[string]any{"command": "npm run dev", "run_in_background": true}}},
			{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{ToolCallId: acpsdk.ToolCallId(id), Status: acpsdk.Ptr(final), RawOutput: output}},
		}
	}
	updates := launch("done", acpsdk.ToolCallStatusCompleted, "Command running in background with ID: b1.")
	updates = append(updates, launch("broke", acpsdk.ToolCallStatusFailed, "boom")...)
	// A launch with its own job handle outlives the tool call, so it stays listed.
	updates = append(updates, launch("handle", acpsdk.ToolCallStatusCompleted, map[string]any{"task_id": "job", "backgrounded": true})...)
	// A job that a later replayed stop call settled is over too.
	updates = append(updates, launch("stopped-launch", acpsdk.ToolCallStatusCompleted, map[string]any{"task_id": "stopped-job", "backgrounded": true})...)
	updates = append(updates,
		acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{ToolCallId: "stop", Title: "stop", Kind: acpsdk.ToolKindOther,
			Status: acpsdk.ToolCallStatusInProgress, RawInput: map[string]any{"task_id": "stopped-job"}}},
		acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{ToolCallId: "stop", Status: acpsdk.Ptr(acpsdk.ToolCallStatusCompleted), RawOutput: map[string]any{"status": "stopped"}}},
	)
	for _, update := range updates {
		if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{SessionId: "session-1", Update: update}); err != nil {
			t.Fatal(err)
		}
	}
	if err := conv.drainAndFinishReplay(context.Background()); err != nil {
		t.Fatal(err)
	}
	tasks := conv.backgroundObserved.Snapshot(time.Now())
	if len(tasks) != 1 || tasks[0].ID != "job" || tasks[0].State != "running" {
		t.Fatalf("tasks after replay = %+v, want only the running job", tasks)
	}
}
