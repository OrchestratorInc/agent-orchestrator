package qwenacp

import (
	"context"
	"encoding/json"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Qwen Code's background tasks.
//
// `qwen --acp` (0.18.0 and later) lists and cancels a session's tasks with the
// extension methods its own serve daemon uses (packages/acp-bridge/src/status.ts):
//
//   - qwen/status/session/tasks {sessionId} answers {tasks: [...]}, each with
//     kind (agent, shell or monitor), id, label, description, status (running,
//     paused for an agent, completed, failed or cancelled), startTime and
//     endTime in epoch milliseconds, and command for a shell or a monitor. An
//     agent is listed whether or not it runs in the background; isBackgrounded
//     tells.
//   - qwen/control/session/task/cancel {sessionId, taskId, taskKind} answers
//     {cancelled, reason?}: reason not_found or not_running when there was
//     nothing to cancel.
//
// Older builds answer Method not found, and a session Qwen cannot serve these
// for (an SSH workspace) answers Invalid params.

const (
	taskListMethod   = "_qwen/status/session/tasks"
	taskCancelMethod = "_qwen/control/session/task/cancel"
)

type qwenTask struct {
	Kind         string `json:"kind"`
	ID           string `json:"id"`
	Label        string `json:"label"`
	Description  string `json:"description"`
	Status       string `json:"status"`
	StartTime    int64  `json:"startTime"`
	EndTime      int64  `json:"endTime"`
	Command      string `json:"command"`
	Backgrounded bool   `json:"isBackgrounded"`
}

// live reports whether a cancel would stop the task. A paused agent waits to
// be resumed, and cancelling it abandons it.
func (t qwenTask) live() bool { return t.Status == "running" || t.Status == "paused" }

// listed reports whether AO shows the task: a background agent, a shell or a
// monitor. A foreground agent is part of the turn, so it is neither listed nor
// stopped here.
func (t qwenTask) listed() bool {
	switch t.Kind {
	case "agent":
		return t.Backgrounded
	case "shell", "monitor":
		return true
	}
	return false
}

func backgroundTasks(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId) ([]ports.ChatBackgroundTask, error) {
	listed, err := listTasks(ctx, conn, id)
	if errors.Is(err, errTaskMethodsUnavailable) {
		return nil, ports.ErrBackgroundTasksUnsupported
	}
	if err != nil {
		return nil, err
	}
	tasks := make([]ports.ChatBackgroundTask, 0, len(listed))
	for _, task := range listed {
		if !task.listed() {
			continue
		}
		kind := task.Kind
		if kind == "monitor" {
			kind = "other"
		}
		description := task.Description
		if description == "" {
			description = task.Label
		}
		if description == "" {
			description = task.Command
		}
		tasks = append(tasks, ports.ChatBackgroundTask{
			ID: task.ID, Kind: kind, Description: domain.SanitizeTaskDescription(description),
			Command: domain.SanitizeTaskCommand(task.Command), State: qwenTaskState(task.Status),
			StartedAt: epochMillis(task.StartTime), EndedAt: epochMillis(task.EndTime),
			Stoppable: task.live(),
		})
	}
	return tasks, nil
}

func qwenTaskState(status string) string {
	switch status {
	case "running", "paused":
		return "running"
	case "completed":
		return "completed"
	case "cancelled":
		return "stopped"
	}
	return "failed"
}

func epochMillis(ms int64) *time.Time {
	if ms == 0 {
		return nil
	}
	at := time.UnixMilli(ms)
	return &at
}

// stopBackgroundTask cancels one task. Qwen's cancel needs the task's kind,
// which AO's task id does not carry, so the task is looked up first.
func stopBackgroundTask(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId, taskID string) error {
	listed, err := listTasks(ctx, conn, id)
	if errors.Is(err, errTaskMethodsUnavailable) {
		return ports.ErrBackgroundTaskNotStoppable
	}
	if err != nil {
		return err
	}
	var kind string
	for _, task := range listed {
		if task.ID == taskID && task.listed() && task.live() {
			kind = task.Kind
			break
		}
	}
	if kind == "" {
		return ports.ErrBackgroundTaskNotStoppable
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var result struct {
		Cancelled bool `json:"cancelled"`
	}
	params := map[string]any{"sessionId": id, "taskId": taskID, "taskKind": kind}
	if err := callTaskMethod(ctx, conn, taskCancelMethod, params, &result); err != nil {
		if errors.Is(err, errTaskMethodsUnavailable) {
			return ports.ErrBackgroundTaskNotStoppable
		}
		return err
	}
	if !result.Cancelled {
		// not_found or not_running: it ended before the cancel arrived.
		return ports.ErrBackgroundTaskNotStoppable
	}
	return nil
}

func listTasks(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId) ([]qwenTask, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var result struct {
		Tasks []qwenTask `json:"tasks"`
	}
	if err := callTaskMethod(ctx, conn, taskListMethod, map[string]any{"sessionId": id}, &result); err != nil {
		return nil, err
	}
	return result.Tasks, nil
}

// errTaskMethodsUnavailable is a Qwen that cannot serve its task methods here.
var errTaskMethodsUnavailable = errors.New("qwen code task methods are unavailable")

func callTaskMethod(ctx context.Context, conn *acpsdk.ClientSideConnection, method string, params, result any) error {
	raw, err := conn.CallExtension(ctx, method, params)
	var rpcErr *acpsdk.RequestError
	if errors.As(err, &rpcErr) {
		data, _ := rpcErr.Data.(map[string]any)
		if rpcErr.Code == -32601 || (rpcErr.Code == -32602 && data["errorKind"] == "unsupported_operation") {
			return errTaskMethodsUnavailable
		}
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, result)
}
