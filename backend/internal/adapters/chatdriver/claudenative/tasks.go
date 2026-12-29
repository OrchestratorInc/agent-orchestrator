package claudenative

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type task struct {
	ID          string `json:"task_id"`
	Run         string `json:"run_id"`
	Kind        string `json:"task_type"`
	Description string
	Ambient     bool
}

func (m frame) taskEvent() bool {
	return m.Type == "system" && (m.Subtype == "background_tasks_changed" || m.Subtype == "task_notification" || m.Subtype == "task_updated")
}

func (c *conversation) updateTasks(m frame) {
	now := time.Now()
	if m.Subtype != "background_tasks_changed" {
		if old, ok := c.tasks.Get(m.TaskID); !ok || m.RunID != "" && old.RunID != "" && m.RunID != old.RunID {
			return
		}
		if m.Subtype == "task_updated" {
			m.Status = m.Patch.Status
		}
		switch m.Status {
		case "killed":
			m.Status = "stopped"
		case "completed", "failed", "stopped":
		default:
			return
		}
		if m.replayed {
			c.tasks.SettleUnlisted(m.TaskID)
			return
		}
		if filepath.Base(m.OutputFile) == m.TaskID+".output" && filepath.IsAbs(m.OutputFile) && filepath.Base(filepath.Dir(m.OutputFile)) == "tasks" && filepath.Base(filepath.Dir(filepath.Dir(m.OutputFile))) == c.info.ID {
			c.outputs[m.TaskID] = m.OutputFile
		}
		c.tasks.Finish(m.TaskID, m.Status, now)
		return
	}
	// The reconnect handshake already supplied the most recent inventory.
	if m.replayed {
		return
	}
	c.ready = true
	seen := map[string]bool{}
	for _, t := range m.Tasks {
		if t.Ambient || t.ID == "" {
			continue
		}
		seen[t.ID] = true
		kind := "other"
		switch t.Kind {
		case "local_bash":
			kind = "shell"
		case "local_agent":
			kind = "agent"
		}
		c.tasks.Update(ports.ChatBackgroundTask{ID: t.ID, RunID: t.Run, Kind: kind, Description: t.Description, StartedAt: &now, State: "running", Stoppable: true}, now)
	}
	for _, t := range c.tasks.Snapshot(now) {
		if t.State == "running" && !seen[t.ID] {
			c.tasks.Finish(t.ID, "completed", now)
		}
	}
}
func (c *conversation) hasTasks() bool {
	for _, t := range c.tasks.Snapshot(time.Now()) {
		if t.State == "running" {
			return true
		}
	}
	return false
}
func (c *conversation) WatchesBackgroundTasks() bool       { return true }
func (c *conversation) SetBackgroundTasksChanged(f func()) { c.mu.Lock(); c.changed = f; c.mu.Unlock() }
func (c *conversation) BackgroundTasks(context.Context) ([]ports.ChatBackgroundTask, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.ready {
		return nil, ports.ErrBackgroundTasksPartial
	}
	return c.tasks.Snapshot(time.Now()), nil
}
func (c *conversation) StopBackgroundTask(ctx context.Context, id string) error {
	task, ok := c.tasks.Get(id)
	if !ok || task.State != "running" || !task.Stoppable {
		return ports.ErrBackgroundTaskNotStoppable
	}
	_, err := c.control(ctx, object{"subtype": "stop_task", "task_id": id})
	return err
}
func (c *conversation) BackgroundTaskOutput(ctx context.Context, id string) (ports.ChatBackgroundTaskOutput, error) {
	var empty ports.ChatBackgroundTaskOutput
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	c.mu.Lock()
	path := c.outputs[id]
	c.mu.Unlock()
	if _, ok := c.tasks.Get(id); !ok || path == "" {
		return empty, ports.ErrBackgroundTaskOutputUnavailable
	}
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return empty, err
	}
	defer func() { _ = root.Close() }()
	info, err := root.Lstat(filepath.Base(path))
	if err != nil || !info.Mode().IsRegular() {
		return empty, ports.ErrBackgroundTaskOutputUnavailable
	}
	file, err := root.Open(filepath.Base(path))
	if err != nil {
		return empty, err
	}
	defer func() { _ = file.Close() }()
	const limit = 65536
	off := max(0, info.Size()-limit)
	data, err := io.ReadAll(io.NewSectionReader(file, off, limit))
	if err != nil {
		return empty, err
	}
	return backgroundtasks.TailOutput(string(data), off > 0), nil
}
