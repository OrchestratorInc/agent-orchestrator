package acp

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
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

func TestBackgroundTasksACPNativeUnsupportedIsAskedOnce(t *testing.T) {
	calls := 0
	nativeErr := ports.ErrBackgroundTasksPartial
	c := &conversation{
		announcedSubagents: &AnnouncedSubagents{},
		backgroundTasks: func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
			calls++
			return nil, nativeErr
		},
	}
	now := time.Now()
	c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: "shell", Kind: "shell", State: "running"}, now)
	read := func(wantTasks, wantCalls int) {
		t.Helper()
		tasks, err := c.BackgroundTasks(t.Context())
		if !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != wantTasks || calls != wantCalls {
			t.Fatalf("tasks=%+v err=%v calls=%d; want %d observed tasks, %d calls", tasks, err, calls, wantTasks, wantCalls)
		}
	}
	// An inventory that is not ready yet is asked again.
	read(1, 1)
	read(1, 2)
	nativeErr = ports.ErrBackgroundTasksUnsupported
	read(1, 3)
	// Observed tasks and announced subagents still show once native reads stop.
	c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: announcedTaskID("child"), Kind: "agent", State: "running"}, now)
	read(2, 3)
	read(2, 3)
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

func TestBackgroundTasksAsyncReplayDoesNotReportOldOutcomes(t *testing.T) {
	ctx := context.Background()
	store := backgroundtasks.NewMemoryStore()
	started := time.Now().Add(-22 * time.Hour)
	if err := store.SetStartedAt("ses", "job", "launch", started); err != nil {
		t.Fatal(err)
	}
	spawn := []byte(`{"sessionId":"session-1","update":{"sessionUpdate":"async_task_spawned","asyncTaskId":"job","toolCallId":"launch","taskType":"shell","description":"serve"}}`)
	failed := []byte(`{"sessionId":"session-1","update":{"sessionUpdate":"async_task_state_update","asyncTaskId":"job","state":"failed"}}`)

	conv := replayConversation()
	conv.backgroundObserved.SessionID, conv.backgroundObserved.Store = "ses", store
	conv.beginHistoryReplay("session-1")
	conv.observeAsyncTaskNotification(spawn)
	conv.observeAsyncTaskNotification(failed)
	if err := conv.drainAndFinishReplay(ctx); err != nil {
		t.Fatal(err)
	}
	if tasks := conv.backgroundObserved.Snapshot(time.Now()); len(tasks) != 0 {
		t.Fatalf("a failure from 22 hours ago came back after the chat reopened: %+v", tasks)
	}
	conv.observeAsyncTaskNotification(spawn)
	if tasks := conv.backgroundObserved.Snapshot(time.Now()); len(tasks) != 0 {
		t.Fatalf("a repeated spawn listed the settled run as running: %+v", tasks)
	}
	conv.observeAsyncTaskNotification([]byte(strings.Replace(string(spawn), `"launch"`, `"relaunch"`, 1)))
	if tasks := conv.backgroundObserved.Snapshot(time.Now()); len(tasks) != 1 || tasks[0].RunID != "relaunch" || tasks[0].State != "running" {
		t.Fatalf("tasks after a new run = %+v, want it running", tasks)
	}

	conv = replayConversation()
	conv.observeAsyncTaskNotification(spawn)
	conv.observeAsyncTaskNotification(failed)
	live := conv.backgroundObserved.Snapshot(time.Now())
	conv.beginHistoryReplay("session-1")
	conv.observeAsyncTaskNotification(spawn)
	conv.observeAsyncTaskNotification(failed)
	if err := conv.drainAndFinishReplay(ctx); err != nil {
		t.Fatal(err)
	}
	after := conv.backgroundObserved.Snapshot(time.Now())
	if len(live) != 1 || len(after) != 1 || after[0].State != "failed" || !after[0].EndedAt.Equal(*live[0].EndedAt) {
		t.Fatalf("a history refresh changed a failure just seen live: %+v, then %+v", live, after)
	}

	conv = replayConversation()
	conv.observeAsyncTaskNotification(spawn)
	conv.beginHistoryReplay("session-1")
	conv.observeAsyncTaskNotification(spawn)
	conv.observeAsyncTaskNotification(failed)
	if err := conv.drainAndFinishReplay(ctx); err != nil {
		t.Fatal(err)
	}
	if tasks := conv.backgroundObserved.Snapshot(time.Now()); len(tasks) != 1 || tasks[0].State != "failed" {
		t.Fatalf("a running task that failed during a history refresh = %+v, want its failure listed", tasks)
	}

	conv = replayConversation()
	for _, updates := range [][][]byte{{spawn}, {failed}} {
		conv.beginHistoryReplay("session-1")
		for _, update := range updates {
			conv.observeAsyncTaskNotification(update)
		}
		if err := conv.drainAndFinishReplay(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if tasks := conv.backgroundObserved.Snapshot(time.Now()); len(tasks) != 1 || tasks[0].State != "failed" {
		t.Fatalf("a task restored by one replay that failed during a later one = %+v, want its failure listed", tasks)
	}
}

func TestBackgroundTasksACPRestoresStartTimeAcrossRestartAndReconnect(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "ses-acp-test"
	store := backgroundtasks.NewFileStore(dataDir)

	c1 := &conversation{
		tools:              make(map[string]*toolState),
		backgroundObserved: backgroundtasks.Tracker{SessionID: sessionID, Store: store},
	}

	launchTime := time.Now().Add(-10 * time.Minute).Truncate(time.Millisecond).UTC()
	tool1 := &toolState{
		id:        "tool-launch-1",
		kind:      acpsdk.ToolKindExecute,
		status:    acpsdk.ToolCallStatusInProgress,
		rawInput:  map[string]any{"command": "make test", "run_in_background": true},
		startedAt: launchTime,
	}
	c1.tools[tool1.id] = tool1
	c1.observeBackgroundTool(tool1)

	// Tool completes and returns native task handle.
	completed := acpsdk.ToolCallStatusCompleted
	tool1.status = completed
	tool1.rawOutput = map[string]any{"task_id": "native-job-1"}
	c1.observeBackgroundTool(tool1)

	tasks1, err := c1.BackgroundTasks(context.Background())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks1) != 1 || tasks1[0].StartedAt == nil || !tasks1[0].StartedAt.Equal(launchTime) {
		t.Fatalf("first ACP task start time = %+v, want %v", tasks1, launchTime)
	}

	// Simulate restart / reconnect: new conversation with fresh tools and tracker connecting to same store.
	c2 := &conversation{
		tools:              make(map[string]*toolState),
		backgroundObserved: backgroundtasks.Tracker{SessionID: sessionID, Store: backgroundtasks.NewFileStore(dataDir)},
	}

	// Provider replays the tool call after reconnect with a newer timestamp.
	replayTime := time.Now().Truncate(time.Millisecond).UTC()
	toolReplay := &toolState{
		id:        "tool-launch-1",
		kind:      acpsdk.ToolKindExecute,
		status:    acpsdk.ToolCallStatusCompleted,
		rawInput:  map[string]any{"command": "make test", "run_in_background": true},
		rawOutput: map[string]any{"task_id": "native-job-1"},
		startedAt: replayTime,
	}
	c2.tools[toolReplay.id] = toolReplay
	c2.observeBackgroundTool(toolReplay)

	tasks2, err := c2.BackgroundTasks(context.Background())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks2) != 1 || tasks2[0].StartedAt == nil || !tasks2[0].StartedAt.Equal(launchTime) {
		t.Fatalf("reconnected ACP task did not restore launch start time: %+v, want %v", tasks2, launchTime)
	}

	// Settle the old run.
	c2.backgroundObserved.Finish("native-job-1", "completed", time.Now())

	// A new run of the same task ID starts from zero (its own new start time).
	newLaunchTime := time.Now().Truncate(time.Millisecond).UTC()
	tool2 := &toolState{
		id:        "tool-launch-2",
		kind:      acpsdk.ToolKindExecute,
		status:    acpsdk.ToolCallStatusCompleted,
		rawInput:  map[string]any{"command": "make test", "run_in_background": true},
		rawOutput: map[string]any{"task_id": "native-job-1"},
		startedAt: newLaunchTime,
	}
	c2.tools[tool2.id] = tool2
	c2.observeBackgroundTool(tool2)

	tasks3, err := c2.BackgroundTasks(context.Background())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks3) != 1 || tasks3[0].StartedAt == nil || !tasks3[0].StartedAt.Equal(newLaunchTime) {
		t.Fatalf("new run did not reset start time: got %+v, want %v", tasks3, newLaunchTime)
	}
}

func TestBackgroundTasksACPNativeReadPersistsStartTime(t *testing.T) {
	store := backgroundtasks.NewMemoryStore()
	start := time.Now().Add(-20 * time.Minute).Truncate(time.Millisecond).UTC()
	c := &conversation{
		sessionID: "native-session",
		backgroundObserved: backgroundtasks.Tracker{
			SessionID: "native-session",
			Store:     store,
		},
		backgroundTasks: func(_ context.Context, _ *acpsdk.ClientSideConnection, _ acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
			return []ports.ChatBackgroundTask{
				{ID: "native-task-1", RunID: "run-1", StartedAt: &start},
			}, nil
		},
	}

	tasks, err := c.BackgroundTasks(context.Background())
	if err != nil || len(tasks) != 1 || tasks[0].StartedAt == nil || !tasks[0].StartedAt.Equal(start) {
		t.Fatalf("first native read failed: tasks=%+v err=%v", tasks, err)
	}

	// Stored time is persisted in store.
	stored, ok := store.GetStartedAt("native-session", "native-task-1", "run-1")
	if !ok || !stored.Equal(start) {
		t.Fatalf("stored start time = %v, want %v", stored, start)
	}

	// Later native read where provider omits optional StartedAt restores stored time.
	c.backgroundTasks = func(_ context.Context, _ *acpsdk.ClientSideConnection, _ acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return []ports.ChatBackgroundTask{
			{ID: "native-task-1", RunID: "run-1", StartedAt: nil},
		}, nil
	}

	tasks2, err := c.BackgroundTasks(context.Background())
	if err != nil || len(tasks2) != 1 || tasks2[0].StartedAt == nil || !tasks2[0].StartedAt.Equal(start) {
		t.Fatalf("re-read did not restore stored start time: %+v, err=%v", tasks2, err)
	}
}

func TestBackgroundTasksACPNativeReadRunIDMismatch(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "session-mismatch"
	store := backgroundtasks.NewFileStore(dataDir)

	c := &conversation{
		sessionID: sessionID,
		tools:     make(map[string]*toolState),
		backgroundObserved: backgroundtasks.Tracker{
			SessionID: sessionID,
			Store:     store,
		},
	}

	launchTime := time.Now().Add(-15 * time.Minute).Truncate(time.Millisecond).UTC()
	tool := &toolState{
		id:        "tool-call-1",
		kind:      acpsdk.ToolKindExecute,
		status:    acpsdk.ToolCallStatusCompleted,
		rawInput:  map[string]any{"command": "pytest", "run_in_background": true},
		rawOutput: map[string]any{"task_id": "native-job-mismatch"},
		startedAt: launchTime,
	}
	c.tools[tool.id] = tool
	c.observeBackgroundTool(tool)

	// Case 1: Provider returns mismatched RunID with nil StartedAt.
	c.backgroundTasks = func(_ context.Context, _ *acpsdk.ClientSideConnection, _ acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return []ports.ChatBackgroundTask{
			{ID: "native-job-mismatch", RunID: "provider-different-run", StartedAt: nil},
		}, nil
	}

	tasks, err := c.BackgroundTasks(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 1 || tasks[0].StartedAt == nil || !tasks[0].StartedAt.Equal(launchTime) {
		t.Fatalf("mismatched RunID did not restore start time: %+v, want %v", tasks, launchTime)
	}

	// Case 2: Provider returns empty RunID with nil StartedAt.
	c.backgroundTasks = func(_ context.Context, _ *acpsdk.ClientSideConnection, _ acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return []ports.ChatBackgroundTask{
			{ID: "native-job-mismatch", RunID: "", StartedAt: nil},
		}, nil
	}

	tasks2, err := c.BackgroundTasks(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks2) != 1 || tasks2[0].StartedAt == nil || !tasks2[0].StartedAt.Equal(launchTime) {
		t.Fatalf("empty RunID did not restore start time: %+v, want %v", tasks2, launchTime)
	}
	if tasks2[0].RunID != "tool-call-1" {
		t.Fatalf("empty RunID was not resolved to observed RunID: got %q, want %q", tasks2[0].RunID, "tool-call-1")
	}
}

func TestBackgroundTasksACPNativeReadDoesNotReuseAnArbitraryRun(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "session-reused-task"
	store := backgroundtasks.NewFileStore(dataDir)

	first := time.Now().Add(-40 * time.Minute).Truncate(time.Millisecond).UTC()
	second := time.Now().Add(-20 * time.Minute).Truncate(time.Millisecond).UTC()
	for runID, at := range map[string]time.Time{"run-1": first, "run-2": second} {
		if err := store.SetStartedAt(sessionID, "reused-task", runID, at); err != nil {
			t.Fatal(err)
		}
	}

	c := &conversation{
		sessionID: sessionID,
		tools:     make(map[string]*toolState),
		backgroundObserved: backgroundtasks.Tracker{
			SessionID: sessionID,
			Store:     store,
		},
	}

	// The native read names no run, so the current run is unknown. With
	// several stored runs, guessing would count a new run from an old start.
	c.backgroundTasks = func(_ context.Context, _ *acpsdk.ClientSideConnection, _ acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return []ports.ChatBackgroundTask{{ID: "reused-task", RunID: "", StartedAt: nil}}, nil
	}
	tasks, err := c.BackgroundTasks(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 1 || tasks[0].StartedAt != nil {
		t.Fatalf("reused task ID picked an arbitrary run's start: %+v", tasks)
	}
	if tasks[0].RunID != "" {
		t.Fatalf("reused task ID invented a run: %q", tasks[0].RunID)
	}

	// With exactly one stored run, reusing it is unambiguous.
	store = backgroundtasks.NewFileStore(t.TempDir())
	if err := store.SetStartedAt(sessionID, "single-task", "only-run", first); err != nil {
		t.Fatal(err)
	}
	c.backgroundObserved.Store = store
	c.backgroundTasks = func(_ context.Context, _ *acpsdk.ClientSideConnection, _ acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		return []ports.ChatBackgroundTask{{ID: "single-task", RunID: "", StartedAt: nil}}, nil
	}
	tasks, err = c.BackgroundTasks(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 1 || tasks[0].StartedAt == nil || !tasks[0].StartedAt.Equal(first) {
		t.Fatalf("sole stored run was not reused: %+v", tasks)
	}
	if tasks[0].RunID != "only-run" {
		t.Fatalf("sole stored run resolved to %q", tasks[0].RunID)
	}
}

func TestBackgroundTasksACPReplayWithoutStoredTimeDoesNotSetNow(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "session-no-fallback"
	store := backgroundtasks.NewFileStore(dataDir)

	c := &conversation{
		sessionID: sessionID,
		tools:     make(map[string]*toolState),
		backgroundObserved: backgroundtasks.Tracker{
			SessionID: sessionID,
			Store:     store,
		},
	}

	// Tool call replayed with zero startedAt and no prior stored time.
	tool := &toolState{
		id:        "tool-replayed-1",
		kind:      acpsdk.ToolKindExecute,
		status:    acpsdk.ToolCallStatusCompleted,
		rawInput:  map[string]any{"command": "sleep 100", "run_in_background": true},
		rawOutput: map[string]any{"task_id": "native-sleep-1"},
		startedAt: time.Time{},
	}
	c.tools[tool.id] = tool
	c.observeBackgroundTool(tool)

	tasks, err := c.BackgroundTasks(context.Background())
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) {
		t.Fatal(err)
	}
	if len(tasks) != 1 {
		t.Fatalf("expected 1 task, got %d", len(tasks))
	}
	if tasks[0].StartedAt != nil {
		t.Fatalf("expected StartedAt to remain nil when no start time was known, got %v", tasks[0].StartedAt)
	}
}

func TestBackgroundTasksObservedLaunchBeforeNativeSnapshot(t *testing.T) {
	c := &conversation{}
	changes := 0
	c.SetBackgroundTasksChanged(func() { changes++ })
	c.backgroundTasks = func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
		c.backgroundWatching.Store(true)
		c.awaitingNativeTasks.Store(true)
		return nil, ports.ErrBackgroundTasksPartial
	}
	_, _ = c.BackgroundTasks(t.Context())
	c.observeBackgroundTool(&toolState{id: "shell", status: acpsdk.ToolCallStatusInProgress, rawInput: map[string]any{"run_in_background": true}})
	tasks, err := c.BackgroundTasks(t.Context())
	if changes != 1 || c.WatchesBackgroundTasks() || !errors.Is(err, ports.ErrBackgroundTasksPartial) || len(tasks) != 1 {
		t.Fatalf("changes=%d tasks=%v err=%v", changes, tasks, err)
	}
}

func TestBackgroundTasksOnlyWatchCurrentSession(t *testing.T) {
	c := &conversation{sessionID: "live"}
	changes := 0
	c.SetBackgroundTasksChanged(func() { changes++ })
	notify := func(params string) { c.handleNotification("_ao/session/background_tasks_changed", []byte(params)) }
	notify(`{"sessionId":"other"}`)
	notify(`{"sessionId":"live"}`)
	c.closed = true
	notify(`{"sessionId":"live"}`)
	if changes != 1 {
		t.Fatalf("changes=%d", changes)
	}
}

func TestWatchesBackgroundTasksOnlyWithAListener(t *testing.T) {
	c := &conversation{}
	c.backgroundWatching.Store(true)
	if c.WatchesBackgroundTasks() {
		t.Fatal("watching while nothing receives the changes")
	}
	c.SetBackgroundTasksChanged(func() {})
	if !c.WatchesBackgroundTasks() {
		t.Fatal("not watching with a listener")
	}
}
