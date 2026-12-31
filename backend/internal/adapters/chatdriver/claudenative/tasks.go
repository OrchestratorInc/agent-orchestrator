package claudenative

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	maxTrackedLaunches   = 128
	stopTaskSettleWindow = time.Second
	stopTaskPollInterval = 25 * time.Millisecond
)

type task struct {
	ID          string `json:"task_id"`
	Run         string `json:"run_id"`
	Kind        string `json:"task_type"`
	Description string
	Ambient     bool
}

type taskStart struct {
	runID string
	at    time.Time
}

type taskLaunch struct {
	command    string
	outputPath string
	monitor    bool
}

func (m frame) taskEvent() bool {
	return m.Type == "system" && (m.Subtype == "background_tasks_changed" || m.Subtype == "task_started" || m.Subtype == "task_notification" || m.Subtype == "task_updated")
}

func (c *conversation) observeTaskLaunch(m frame) bool {
	if m.Type != "user" || len(m.ToolResult) == 0 {
		return false
	}
	var tr struct {
		BackgroundTaskID string `json:"backgroundTaskId"`
		TaskID           string `json:"taskId"`
	}
	if json.Unmarshal(m.ToolResult, &tr) != nil {
		return false
	}
	var results []block
	for _, b := range blocks(m.Message.Content) {
		if b.Type == "tool_result" {
			results = append(results, b)
		}
	}
	var taskID string
	var launch taskLaunch
	var found bool
	if tr.BackgroundTaskID != "" {
		taskID = tr.BackgroundTaskID
		fileName := taskID + ".output"
		for _, b := range results {
			outputPath := backgroundOutputPath(blockText(b.Content), fileName)
			if outputPath == "" && len(results) > 1 {
				continue
			}
			if outputPath != "" {
				c.noteTaskDir(outputPath, fileName)
			}
			cmd := str(c.stream.tools[b.ToolID].Input, "command")
			launch = taskLaunch{command: cmd, outputPath: outputPath}
			found = true
			break
		}
	} else if tr.TaskID != "" {
		var monitors []block
		for _, b := range results {
			if call, ok := c.stream.tools[b.ToolID]; ok && call.Name == "Monitor" {
				monitors = append(monitors, call)
			}
		}
		if len(monitors) == 1 {
			taskID = tr.TaskID
			launch = taskLaunch{command: str(monitors[0].Input, "command"), monitor: true}
			found = true
		}
	}
	if !found {
		return false
	}
	c.recordTaskLaunch(taskID, launch)
	if existing, ok := c.tasks.Get(taskID); ok && launch.command != "" {
		existing.Command = launch.command
		c.tasks.Update(existing, time.Now())
		return true
	}
	return false
}

func (c *conversation) recordTaskLaunch(id string, launch taskLaunch) {
	if c.launches == nil {
		c.launches = make(map[string]taskLaunch)
	}
	if prev, ok := c.launches[id]; ok {
		if launch.outputPath == "" {
			launch.outputPath = prev.outputPath
		}
		if launch.command == "" {
			launch.command = prev.command
		}
		launch.monitor = launch.monitor || prev.monitor
		c.launchOrder = slices.DeleteFunc(c.launchOrder, func(v string) bool { return v == id })
	}
	c.launches[id] = launch
	c.launchOrder = append(c.launchOrder, id)
	for len(c.launchOrder) > maxTrackedLaunches {
		oldest := c.launchOrder[0]
		c.launchOrder = c.launchOrder[1:]
		delete(c.launches, oldest)
	}
}

func isNetworkShare(path string) bool {
	return strings.HasPrefix(path, `\\`) || strings.HasPrefix(path, "//")
}

func isLocalAbsPath(path string) bool {
	if isNetworkShare(path) || path == "" {
		return false
	}
	if path[0] == '/' {
		return true
	}
	return len(path) >= 3 && ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) && path[1] == ':' && (path[2] == '/' || path[2] == '\\')
}

func (c *conversation) noteTaskDir(path, fileName string) bool {
	if isNetworkShare(path) || !strings.HasSuffix(path, fileName) || len(path) <= len(fileName) {
		return false
	}
	dir := path[:len(path)-len(fileName)]
	last := dir[len(dir)-1]
	if last != '/' && last != '\\' {
		return false
	}
	c.taskDir = dir
	return true
}

func (c *conversation) noteTaskOutputFile(taskID, path string) {
	if taskID == "" || !c.noteTaskDir(path, taskID+".output") {
		return
	}
	c.recordTaskLaunch(taskID, taskLaunch{outputPath: path})
}

func backgroundOutputPath(text, fileName string) string {
	endsAt := func(line string, from int) int {
		for offset := from; offset < len(line); {
			idx := strings.Index(line[offset:], fileName)
			if idx < 0 {
				return -1
			}
			pos := offset + idx
			if pos > 0 && (line[pos-1] == '/' || line[pos-1] == '\\') {
				return pos + len(fileName)
			}
			offset = pos + 1
		}
		return -1
	}
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSuffix(rawLine, "\r")
		lower := strings.ToLower(line)
		if anchor := strings.Index(lower, "written to:"); anchor >= 0 {
			start := anchor + len("written to:")
			for start < len(line) && (line[start] == ' ' || line[start] == '\t') {
				start++
			}
			end := endsAt(line, start)
			if end >= 0 {
				candidate := strings.TrimLeft(line[start:end], `'"(`)
				if isLocalAbsPath(candidate) {
					return candidate
				}
			}
			continue
		}
		end := endsAt(line, 0)
		if end < 0 {
			continue
		}
		head := line[:end]
		for i := len(head) - len(fileName); i >= 0; i-- {
			if i > 0 {
				prev := head[i-1]
				if prev != ' ' && prev != '\t' && prev != '\'' && prev != '"' && prev != '(' {
					continue
				}
			}
			candidate := head[i:]
			if isLocalAbsPath(candidate) {
				return candidate
			}
		}
	}
	return ""
}

func validTaskID(id string) bool {
	if id == "" {
		return false
	}
	for i := 0; i < len(id); i++ {
		ch := id[i]
		ok := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-'
		if !ok {
			return false
		}
	}
	return true
}

func (c *conversation) taskOutputFile(id string) string {
	launch, ok := c.launches[id]
	if !ok {
		return ""
	}
	if launch.outputPath != "" {
		if isNetworkShare(launch.outputPath) {
			return ""
		}
		return launch.outputPath
	}
	if launch.monitor && c.taskDir != "" && validTaskID(id) && !isNetworkShare(c.taskDir) {
		return c.taskDir + id + ".output"
	}
	return ""
}

func (c *conversation) isAmbientTask(id, runID string) bool {
	recorded, ok := c.ambientTasks[id]
	return ok && (runID == "" || recorded == "" || runID == recorded)
}

func (c *conversation) updateTasks(m frame) {
	now := time.Now()
	switch m.Subtype {
	case "task_started":
		if m.TaskID == "" {
			return
		}
		if m.Ambient || m.SkipTranscript {
			if c.ambientTasks == nil {
				c.ambientTasks = make(map[string]string)
			}
			c.ambientTasks[m.TaskID] = m.RunID
			delete(c.blockingTasks, m.TaskID)
			if old, ok := c.tasks.Get(m.TaskID); ok && (m.RunID == "" || old.RunID == "" || m.RunID == old.RunID) {
				c.tasks.Remove(m.TaskID)
			}
			return
		}
		if c.taskStarts == nil {
			c.taskStarts = make(map[string]taskStart)
		}
		if prev, ok := c.taskStarts[m.TaskID]; !ok || (m.RunID != "" && prev.runID != "" && m.RunID != prev.runID) {
			c.taskStarts[m.TaskID] = taskStart{runID: m.RunID, at: now}
		}
		if _, tracked := c.tasks.Get(m.TaskID); !tracked {
			if c.blockingTasks == nil {
				c.blockingTasks = make(map[string]bool)
			}
			c.blockingTasks[m.TaskID] = true
		}
		return
	case "task_notification", "task_updated":
		delete(c.blockingTasks, m.TaskID)
		if m.Subtype == "task_notification" && m.OutputFile != "" {
			c.noteTaskOutputFile(m.TaskID, m.OutputFile)
		}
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
		c.taskEndedAt = now
		c.tasks.Finish(m.TaskID, m.Status, now)
		return
	}
	if m.replayed {
		return
	}
	c.ready = true
	seen := map[string]bool{}
	for _, t := range m.Tasks {
		if t.ID == "" {
			continue
		}
		delete(c.blockingTasks, t.ID)
		if t.Ambient || c.isAmbientTask(t.ID, t.Run) {
			if c.ambientTasks == nil {
				c.ambientTasks = make(map[string]string)
			}
			c.ambientTasks[t.ID] = t.Run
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
		started := now
		if st, ok := c.taskStarts[t.ID]; ok && (t.Run == "" || st.runID == "" || t.Run == st.runID) {
			started = st.at
		}
		c.tasks.Update(ports.ChatBackgroundTask{
			ID: t.ID, RunID: t.Run, Kind: kind,
			Description: t.Description, Command: c.launches[t.ID].command,
			StartedAt: &started, State: "running", Stoppable: true,
		}, now)
	}
	for _, t := range c.tasks.Snapshot(now) {
		if t.State == "running" && !seen[t.ID] {
			c.tasks.Finish(t.ID, "completed", now)
			c.taskEndedAt = now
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
	if err == nil {
		return nil
	}
	deadline := time.NewTimer(stopTaskSettleWindow)
	defer deadline.Stop()
	ticker := time.NewTicker(stopTaskPollInterval)
	defer ticker.Stop()
	for {
		if cur, ok := c.tasks.Get(id); !ok || cur.State != "running" {
			return ports.ErrBackgroundTaskNotStoppable
		}
		select {
		case <-deadline.C:
			return err
		case <-ctx.Done():
			return err
		case <-c.done:
			return err
		case <-ticker.C:
		}
	}
}
func (c *conversation) BackgroundTaskOutput(ctx context.Context, id string) (ports.ChatBackgroundTaskOutput, error) {
	var empty ports.ChatBackgroundTaskOutput
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	c.mu.Lock()
	path := c.taskOutputFile(id)
	c.mu.Unlock()
	if _, ok := c.tasks.Get(id); !ok || path == "" || !filepath.IsAbs(path) || isNetworkShare(path) {
		return empty, ports.ErrBackgroundTaskOutputUnavailable
	}
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return empty, ports.ErrBackgroundTaskOutputUnavailable
		}
		return empty, err
	}
	defer func() { _ = root.Close() }()
	info, err := root.Lstat(filepath.Base(path))
	if err != nil || !info.Mode().IsRegular() {
		return empty, ports.ErrBackgroundTaskOutputUnavailable
	}
	file, err := root.Open(filepath.Base(path))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return empty, ports.ErrBackgroundTaskOutputUnavailable
		}
		return empty, err
	}
	defer func() { _ = file.Close() }()
	off := max(0, info.Size()-backgroundtasks.MaxOutputBytes)
	data, err := io.ReadAll(io.NewSectionReader(file, off, backgroundtasks.MaxOutputBytes))
	if err != nil {
		return empty, err
	}
	return backgroundtasks.TailOutput(string(data), off > 0), nil
}
