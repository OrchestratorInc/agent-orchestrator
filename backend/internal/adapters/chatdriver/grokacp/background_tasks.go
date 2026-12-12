package grokacp

import (
	"context"
	"encoding/json"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Grok's background tasks.
//
// `grok agent stdio` keeps its own task registry and lists and kills its
// tasks with its own ACP extension methods, the ones its task pane uses
// (xai-grok-shell src/extensions/task.rs):
//
//   - _x.ai/task/list {sessionId} answers {result: {tasks: [TaskSnapshot]}}.
//     A TaskSnapshot has snake_case fields: task_id, command,
//     display_command?, description?, start_time and end_time as
//     {secs_since_epoch, nanos_since_epoch}, exit_code, completed,
//     explicitly_killed, kind (bash or monitor), and is_backgrounded. The list
//     also holds foreground commands in flight, which are not background tasks.
//   - _x.ai/task/kill {sessionId, taskId} answers {result: {taskId, outcome}},
//     outcome killed, already_exited or not_found.
//
// A failure is not an RPC error: it comes back as {result: null, error:
// {code, message}}.

const (
	taskListMethod = "_x.ai/task/list"
	taskKillMethod = "_x.ai/task/kill"
)

type grokTime struct {
	Secs  int64 `json:"secs_since_epoch"`
	Nanos int64 `json:"nanos_since_epoch"`
}

func (t *grokTime) time() *time.Time {
	if t == nil {
		return nil
	}
	at := time.Unix(t.Secs, t.Nanos)
	return &at
}

type grokTask struct {
	ID               string    `json:"task_id"`
	Command          string    `json:"command"`
	DisplayCommand   string    `json:"display_command"`
	Description      string    `json:"description"`
	StartTime        *grokTime `json:"start_time"`
	EndTime          *grokTime `json:"end_time"`
	ExitCode         *int      `json:"exit_code"`
	Completed        bool      `json:"completed"`
	ExplicitlyKilled bool      `json:"explicitly_killed"`
	Kind             string    `json:"kind"`
	Backgrounded     bool      `json:"is_backgrounded"`
}

func backgroundTasks(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var listed struct {
		Tasks []grokTask `json:"tasks"`
	}
	if err := callTaskMethod(ctx, conn, taskListMethod, map[string]any{"sessionId": id}, &listed); err != nil {
		if errors.Is(err, errTaskMethodMissing) {
			return nil, ports.ErrBackgroundTasksUnsupported
		}
		return nil, err
	}
	tasks := make([]ports.ChatBackgroundTask, 0, len(listed.Tasks))
	for _, task := range listed.Tasks {
		if task.ID == "" || !task.Backgrounded {
			continue
		}
		command := task.DisplayCommand
		if command == "" {
			command = task.Command
		}
		description := task.Description
		if description == "" {
			description = command
		}
		kind := "shell"
		if task.Kind == "monitor" {
			kind = "other"
		}
		tasks = append(tasks, ports.ChatBackgroundTask{
			ID: task.ID, Kind: kind, Description: domain.SanitizeTaskDescription(description),
			Command: domain.SanitizeTaskCommand(command), State: grokTaskState(task),
			StartedAt: task.StartTime.time(), EndedAt: task.EndTime.time(),
			Stoppable: !task.Completed,
		})
	}
	return tasks, nil
}

func grokTaskState(task grokTask) string {
	switch {
	case !task.Completed:
		return "running"
	case task.ExplicitlyKilled:
		return "stopped"
	case task.ExitCode != nil && *task.ExitCode == 0:
		return "completed"
	}
	return "failed"
}

func stopBackgroundTask(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId, taskID string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var killed struct {
		Outcome string `json:"outcome"`
	}
	err := callTaskMethod(ctx, conn, taskKillMethod, map[string]any{"sessionId": id, "taskId": taskID}, &killed)
	switch {
	case errors.Is(err, errTaskMethodMissing):
		return ports.ErrBackgroundTaskNotStoppable
	case err != nil:
		return err
	case killed.Outcome == "killed":
		return nil
	}
	// already_exited or not_found: there is nothing left to stop.
	return ports.ErrBackgroundTaskNotStoppable
}

// errTaskMethodMissing is a Grok without the task methods.
var errTaskMethodMissing = errors.New("grok has no task extension methods")

// callTaskMethod calls one of Grok's task methods and decodes its result out
// of Grok's {result, error} envelope.
func callTaskMethod(ctx context.Context, conn *acpsdk.ClientSideConnection, method string, params, result any) error {
	raw, err := conn.CallExtension(ctx, method, params)
	var rpcErr *acpsdk.RequestError
	if errors.As(err, &rpcErr) && rpcErr.Code == -32601 {
		return errTaskMethodMissing
	}
	if err != nil {
		return err
	}
	var envelope struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return errors.Errorf("decode %s: %w", method, err)
	}
	if envelope.Error != nil {
		return errors.Errorf("%s: %s", method, envelope.Error.Message)
	}
	if err := json.Unmarshal(envelope.Result, result); err != nil {
		return errors.Errorf("decode %s result: %w", method, err)
	}
	return nil
}
