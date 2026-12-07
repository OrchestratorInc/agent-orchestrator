package grokacp

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// taskAgent answers Grok's task methods for the session "native-session" with
// the reply given for each method, and Method not found for the rest.
type taskAgent struct {
	acpsdk.Agent
	t       *testing.T
	replies map[string]string
}

func (a taskAgent) HandleExtensionMethod(_ context.Context, method string, raw json.RawMessage) (any, error) {
	var params struct {
		SessionID string `json:"sessionId"`
		TaskID    string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &params); err != nil || params.SessionID != "native-session" ||
		(method == taskKillMethod && params.TaskID != "task-1") {
		a.t.Errorf("unexpected request %s %s", method, raw)
	}
	reply, ok := a.replies[method]
	if !ok {
		return nil, acpsdk.NewMethodNotFound(method)
	}
	return json.RawMessage(reply), nil
}

func taskConn(t *testing.T, replies map[string]string) *acpsdk.ClientSideConnection {
	client, server := net.Pipe()
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
	})
	acpsdk.NewAgentSideConnection(taskAgent{t: t, replies: replies}, server, server)
	return acpsdk.NewClientSideConnection(nil, client, client)
}

func TestGrokBackgroundTasksAreItsBackgroundedTasks(t *testing.T) {
	// As Grok 1.0.92's task registry reports them, with a foreground command
	// still in flight.
	conn := taskConn(t, map[string]string{taskListMethod: `{"result":{"tasks":[
		{"task_id":"dev","command":"bash -lc 'npm run dev'","display_command":"npm run dev","cwd":"/repo",
		 "start_time":{"secs_since_epoch":1796032800,"nanos_since_epoch":0},"end_time":null,"output":"","exit_code":null,
		 "signal":null,"completed":false,"kind":"bash","explicitly_killed":false,"is_backgrounded":true},
		{"task_id":"watch","command":"tail -f log","cwd":"/repo","description":"Watch the log",
		 "start_time":{"secs_since_epoch":1796032800,"nanos_since_epoch":0},"end_time":null,"output":"","exit_code":null,
		 "signal":null,"completed":false,"kind":"monitor","explicitly_killed":false,"is_backgrounded":true},
		{"task_id":"lint","command":"npm run lint","cwd":"/repo",
		 "start_time":{"secs_since_epoch":1796032700,"nanos_since_epoch":0},"end_time":{"secs_since_epoch":1796032760,"nanos_since_epoch":500000000},
		 "output":"","exit_code":1,"signal":null,"completed":true,"kind":"bash","explicitly_killed":false,"is_backgrounded":true},
		{"task_id":"build","command":"make","cwd":"/repo",
		 "start_time":{"secs_since_epoch":1796032700,"nanos_since_epoch":0},"end_time":{"secs_since_epoch":1796032790,"nanos_since_epoch":0},
		 "output":"","exit_code":0,"signal":null,"completed":true,"kind":"bash","explicitly_killed":false,"is_backgrounded":true},
		{"task_id":"server","command":"serve","cwd":"/repo",
		 "start_time":{"secs_since_epoch":1796032700,"nanos_since_epoch":0},"end_time":{"secs_since_epoch":1796032790,"nanos_since_epoch":0},
		 "output":"","exit_code":null,"signal":15,"completed":true,"kind":"bash","explicitly_killed":true,"is_backgrounded":true},
		{"task_id":"ls","command":"ls","cwd":"/repo",
		 "start_time":{"secs_since_epoch":1796032800,"nanos_since_epoch":0},"end_time":null,"output":"","exit_code":null,
		 "signal":null,"completed":false,"kind":"bash","explicitly_killed":false,"is_backgrounded":false}
	]}}`})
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
		{"dev", "shell", "npm run dev", "npm run dev", "running", true, false},
		{"watch", "other", "Watch the log", "tail -f log", "running", true, false},
		{"lint", "shell", "npm run lint", "npm run lint", "failed", false, true},
		{"build", "shell", "make", "make", "completed", false, true},
		{"server", "shell", "serve", "serve", "stopped", false, true},
	}
	if len(got) != len(want) {
		t.Fatalf("tasks = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("task %d = %+v, want %+v", i, got[i], want[i])
		}
	}
	if tasks[0].StartedAt == nil || tasks[0].StartedAt.Unix() != 1796032800 {
		t.Errorf("start time = %v", tasks[0].StartedAt)
	}
	if ended := tasks[2].EndedAt; ended.Unix() != 1796032760 || ended.Nanosecond() != 500000000 {
		t.Errorf("end time = %v", ended)
	}
}

func TestGrokBackgroundTasksFailures(t *testing.T) {
	for _, tc := range []struct {
		name        string
		replies     map[string]string
		unsupported bool
	}{
		// A Grok without the task methods: AO falls back to the tasks it saw.
		{name: "no task methods", unsupported: true},
		{name: "envelope error", replies: map[string]string{taskListMethod: `{"result":null,"error":{"code":"session_not_found","message":"no such session"}}`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tasks, err := backgroundTasks(context.Background(), taskConn(t, tc.replies), "native-session")
			if err == nil || tasks != nil || errors.Is(err, ports.ErrBackgroundTasksUnsupported) != tc.unsupported {
				t.Fatalf("tasks=%+v err=%v", tasks, err)
			}
		})
	}
}

func TestGrokStopBackgroundTaskOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name, reply           string
		notStoppable, wantErr bool
	}{
		{name: "killed", reply: `{"result":{"taskId":"task-1","outcome":"killed"}}`},
		{name: "already exited", reply: `{"result":{"taskId":"task-1","outcome":"already_exited"}}`, notStoppable: true, wantErr: true},
		{name: "not found", reply: `{"result":{"taskId":"task-1","outcome":"not_found"}}`, notStoppable: true, wantErr: true},
		{name: "no task methods", notStoppable: true, wantErr: true},
		{name: "envelope error", reply: `{"result":null,"error":{"code":"internal","message":"kill failed"}}`, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			replies := map[string]string{}
			if tc.reply != "" {
				replies[taskKillMethod] = tc.reply
			}
			err := stopBackgroundTask(context.Background(), taskConn(t, replies), "native-session", "task-1")
			if (err != nil) != tc.wantErr || errors.Is(err, ports.ErrBackgroundTaskNotStoppable) != tc.notStoppable {
				t.Fatalf("err=%v", err)
			}
		})
	}
}
