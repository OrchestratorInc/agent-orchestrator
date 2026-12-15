package qwenacp

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// qwenTaskList is a session's tasks as Qwen Code 0.18 lists them.
const qwenTaskList = `{"v":1,"sessionId":"native-session","now":1796032900000,"tasks":[
	{"kind":"agent","id":"agent-bg","label":"reviewer","description":"Review the diff","status":"running",
	 "startTime":1796032800000,"runtimeMs":100000,"isBackgrounded":true,"subagentType":"reviewer"},
	{"kind":"agent","id":"agent-fg","label":"explore","description":"Look around","status":"running",
	 "startTime":1796032800000,"runtimeMs":100000,"isBackgrounded":false},
	{"kind":"agent","id":"agent-paused","label":"writer","description":"Write the docs","status":"paused",
	 "startTime":1796032700000,"endTime":1796032750000,"runtimeMs":50000,"isBackgrounded":true},
	{"kind":"shell","id":"shell-dev","label":"npm run dev","description":"","status":"running",
	 "startTime":1796032800000,"runtimeMs":100000,"command":"npm run dev","cwd":"/repo","pid":42},
	{"kind":"shell","id":"shell-lint","label":"npm run lint","description":"Lint","status":"failed",
	 "startTime":1796032700000,"endTime":1796032760500,"runtimeMs":60500,"command":"npm run lint","cwd":"/repo","exitCode":1},
	{"kind":"shell","id":"shell-test","label":"go test","description":"Tests","status":"completed",
	 "startTime":1796032700000,"endTime":1796032790000,"runtimeMs":90000,"command":"go test ./...","cwd":"/repo","exitCode":0},
	{"kind":"monitor","id":"mon-log","label":"tail -f log","description":"Watch the log","status":"cancelled",
	 "startTime":1796032700000,"endTime":1796032790000,"runtimeMs":90000,"command":"tail -f log","eventCount":3,
	 "lastEventTime":1796032780000,"droppedLines":0},
	{"kind":"workflow","id":"wf-1","label":"release","description":"Release","status":"running",
	 "startTime":1796032800000,"runtimeMs":100000,"isBackgrounded":false}
]}`

// taskAgent answers Qwen's task methods for the session "native-session"
// with the reply given for each method, and Method not found for the rest.
type taskAgent struct {
	acpsdk.Agent
	t         *testing.T
	replies   map[string]any
	cancelled *map[string]string
}

func (a taskAgent) HandleExtensionMethod(_ context.Context, method string, raw json.RawMessage) (any, error) {
	var params struct {
		SessionID string `json:"sessionId"`
		TaskID    string `json:"taskId"`
		TaskKind  string `json:"taskKind"`
	}
	if err := json.Unmarshal(raw, &params); err != nil || params.SessionID != "native-session" {
		a.t.Errorf("unexpected request %s %s", method, raw)
	}
	if method == taskCancelMethod && a.cancelled != nil {
		(*a.cancelled)[params.TaskID] = params.TaskKind
	}
	switch reply := a.replies[method].(type) {
	case nil:
		return nil, acpsdk.NewMethodNotFound(method)
	case error:
		return nil, reply
	case string:
		return json.RawMessage(reply), nil
	default:
		a.t.Fatalf("bad reply %T", reply)
		return nil, nil
	}
}

func taskConn(t *testing.T, agent taskAgent) *acpsdk.ClientSideConnection {
	client, server := net.Pipe()
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
	})
	agent.t = t
	acpsdk.NewAgentSideConnection(agent, server, server)
	return acpsdk.NewClientSideConnection(nil, client, client)
}

func TestQwenBackgroundTasksAreItsBackgroundWork(t *testing.T) {
	conn := taskConn(t, taskAgent{replies: map[string]any{taskListMethod: qwenTaskList}})
	tasks, err := backgroundTasks(context.Background(), conn, "native-session")
	if err != nil {
		t.Fatal(err)
	}
	type shown struct {
		id, kind, description, command, state string
		stoppable, ended                      bool
	}
	var got []shown
	for _, task := range tasks {
		got = append(got, shown{task.ID, task.Kind, task.Description, task.Command, task.State, task.Stoppable, task.EndedAt != nil})
	}
	want := []shown{
		{"agent-bg", "agent", "Review the diff", "", "running", true, false},
		{"agent-paused", "agent", "Write the docs", "", "running", true, true},
		{"shell-dev", "shell", "npm run dev", "npm run dev", "running", true, false},
		{"shell-lint", "shell", "Lint", "npm run lint", "failed", false, true},
		{"shell-test", "shell", "Tests", "go test ./...", "completed", false, true},
		{"mon-log", "other", "Watch the log", "tail -f log", "stopped", false, true},
	}
	if len(got) != len(want) {
		t.Fatalf("tasks = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("task %d = %+v, want %+v", i, got[i], want[i])
		}
	}
	if started := tasks[0].StartedAt; started == nil || started.UnixMilli() != 1796032800000 {
		t.Errorf("start time = %v", started)
	}
	if ended := tasks[3].EndedAt; ended.UnixMilli() != 1796032760500 {
		t.Errorf("end time = %v", ended)
	}
}

func TestQwenBackgroundTasksWithoutTheMethods(t *testing.T) {
	for name, reply := range map[string]any{
		"before 0.18":   nil,
		"ssh workspace": acpsdk.NewInvalidParams(map[string]any{"errorKind": "unsupported_operation"}),
	} {
		t.Run(name, func(t *testing.T) {
			conn := taskConn(t, taskAgent{replies: map[string]any{taskListMethod: reply}})
			if _, err := backgroundTasks(context.Background(), conn, "native-session"); !errors.Is(err, ports.ErrBackgroundTasksUnsupported) {
				t.Fatalf("err = %v; want the observed tasks to stand in", err)
			}
		})
	}
	conn := taskConn(t, taskAgent{replies: map[string]any{taskListMethod: acpsdk.NewInvalidParams(nil)}})
	if _, err := backgroundTasks(context.Background(), conn, "native-session"); err == nil || errors.Is(err, ports.ErrBackgroundTasksUnsupported) {
		t.Fatalf("generic invalid params must remain retryable, got %v", err)
	}
	conn = taskConn(t, taskAgent{replies: map[string]any{taskListMethod: acpsdk.NewInternalError(nil)}})
	if _, err := backgroundTasks(context.Background(), conn, "native-session"); err == nil || errors.Is(err, ports.ErrBackgroundTasksUnsupported) {
		t.Fatalf("err = %v; want the failure reported", err)
	}
}

func TestQwenStopCancelsWithTheTasksKind(t *testing.T) {
	for _, tc := range []struct {
		task, kind string
	}{{"shell-dev", "shell"}, {"agent-bg", "agent"}, {"agent-paused", "agent"}} {
		cancelled := map[string]string{}
		conn := taskConn(t, taskAgent{cancelled: &cancelled, replies: map[string]any{
			taskListMethod: qwenTaskList, taskCancelMethod: `{"cancelled":true,"status":"running"}`,
		}})
		if err := stopBackgroundTask(context.Background(), conn, "native-session", tc.task); err != nil {
			t.Fatalf("%s: %v", tc.task, err)
		}
		if cancelled[tc.task] != tc.kind {
			t.Fatalf("%s cancelled as %q, want %q", tc.task, cancelled[tc.task], tc.kind)
		}
	}
}

func TestQwenStopOfTaskWithNothingToCancel(t *testing.T) {
	for _, tc := range []struct {
		name, task string
		replies    map[string]any
	}{
		{name: "already ended", task: "shell-lint", replies: map[string]any{taskListMethod: qwenTaskList, taskCancelMethod: `{"cancelled":true}`}},
		{name: "foreground agent", task: "agent-fg", replies: map[string]any{taskListMethod: qwenTaskList, taskCancelMethod: `{"cancelled":true}`}},
		{name: "unlisted kind", task: "wf-1", replies: map[string]any{taskListMethod: qwenTaskList, taskCancelMethod: `{"cancelled":true}`}},
		{name: "unknown task", task: "gone", replies: map[string]any{taskListMethod: qwenTaskList, taskCancelMethod: `{"cancelled":true}`}},
		{name: "ended before the cancel", task: "shell-dev", replies: map[string]any{
			taskListMethod: qwenTaskList, taskCancelMethod: `{"cancelled":false,"reason":"not_running","status":"completed"}`,
		}},
		{name: "before 0.18", task: "shell-dev"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cancelled := map[string]string{}
			conn := taskConn(t, taskAgent{cancelled: &cancelled, replies: tc.replies})
			err := stopBackgroundTask(context.Background(), conn, "native-session", tc.task)
			if !errors.Is(err, ports.ErrBackgroundTaskNotStoppable) {
				t.Fatalf("err = %v", err)
			}
			if tc.name != "ended before the cancel" && len(cancelled) != 0 {
				t.Fatalf("cancelled %v for a task with nothing to cancel", cancelled)
			}
		})
	}
}
