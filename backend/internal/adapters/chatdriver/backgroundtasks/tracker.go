// Package backgroundtasks keeps an event-derived view of explicitly backgrounded
// provider work. It never infers background execution from a long tool call,
// an idle turn, an OS process, or prose in a command's output.
package backgroundtasks

import (
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Tracker is scoped to one native provider conversation. Its zero value is ready.
// Callers retain it across turns and reconstruct it from provider replay after
// reconnect. A read of this tracker alone is always a partial inventory.
type Tracker struct {
	SessionID string
	Store     Store
	Log       *slog.Logger

	mu    sync.Mutex
	tasks map[string]ports.ChatBackgroundTask
	// Last explicit event per task, so a missed completion cannot hold the
	// provider awake forever.
	seen map[string]time.Time
	// Settled identities outlive the visible outcome, for this conversation only.
	settled map[string]map[string]struct{}
}

// Update records an explicit native task transition, deduplicating replay.
func (t *Tracker) Update(task ports.ChatBackgroundTask, now time.Time) {
	if task.ID == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tasks == nil {
		t.tasks = make(map[string]ports.ChatBackgroundTask)
	}
	old, exists := t.tasks[task.ID]
	runID := task.RunID
	if runID == "" {
		runID = old.RunID
	}
	settledRuns := t.settled[task.ID]
	_, settled := settledRuns[runID]
	if (settled || (!exists && task.RunID == "" && len(settledRuns) > 0)) &&
		(!exists || task.State == "" || task.State == "running" || task.State == "paused") {
		return
	}
	if exists && old.EndedAt != nil && (task.State == "running" || task.State == "paused") && (task.RunID == "" || task.RunID == old.RunID) {
		return
	}
	if exists && old.RunID != "" && task.RunID != "" && old.RunID != task.RunID && task.State != "running" {
		return
	}
	// Inventory reads do not establish a start. Preserve an observed event's
	// timestamp across later reads/updates of the same run.
	sameRun := exists && (task.RunID == "" || old.RunID == "" || task.RunID == old.RunID)
	if sameRun && old.StartedAt != nil && (task.StartedAt == nil || old.StartedAt.Before(*task.StartedAt)) {
		task.StartedAt = old.StartedAt
	}
	if t.Store != nil && t.SessionID != "" {
		if runID == "" {
			// No run identity is known for this task. Reuse a stored start only
			// when the task has exactly one stored run: with several, the
			// provider may have reused the task ID and any choice could be an
			// old run's start.
			if sole, soleRun, ok := t.Store.GetSoleStartedAt(t.SessionID, task.ID); ok {
				runID = soleRun
				task.RunID = soleRun
				if task.StartedAt == nil || sole.Before(*task.StartedAt) {
					task.StartedAt = &sole
				}
			}
		}
		if stored, ok := t.Store.GetStartedAt(t.SessionID, task.ID, runID); ok && !stored.IsZero() {
			if task.StartedAt == nil || stored.Before(*task.StartedAt) {
				task.StartedAt = &stored
			} else if task.StartedAt != nil && task.StartedAt.Before(stored) {
				if err := t.Store.SetStartedAt(t.SessionID, task.ID, runID, *task.StartedAt); err != nil {
					t.logError("persist task start time failed", "sessionID", t.SessionID, "taskID", task.ID, "runID", runID, "error", err)
				}
			}
		} else if task.StartedAt != nil && !task.StartedAt.IsZero() {
			if err := t.Store.SetStartedAt(t.SessionID, task.ID, runID, *task.StartedAt); err != nil {
				t.logError("persist task start time failed", "sessionID", t.SessionID, "taskID", task.ID, "runID", runID, "error", err)
			}
		}
	}
	if task.RunID == "" {
		task.RunID = old.RunID
	}
	if task.Description == "" {
		task.Description = old.Description
	}
	task.Description = domain.SanitizeTaskDescription(task.Description)
	if task.Command == "" && sameRun {
		task.Command = old.Command
	}
	task.Command = domain.SanitizeTaskCommand(task.Command)
	if task.Kind == "" {
		task.Kind = old.Kind
	}
	if task.Kind != "shell" && task.Kind != "agent" {
		task.Kind = "other"
	}
	if task.State == "" {
		task.State = "running"
	}
	if task.State != "running" && task.State != "paused" {
		if exists && old.State == task.State && old.EndedAt != nil {
			task.EndedAt = old.EndedAt
		} else {
			task.EndedAt = &now
		}
	}
	if task.State == "running" || task.State == "paused" {
		task.EndedAt = nil
	}
	if task.EndedAt != nil {
		t.rememberSettled(task)
	}
	t.tasks[task.ID] = task
	t.markSeen(task.ID, now)
	t.prune(now)
}

// Finish changes only a previously observed background task; ordinary foreground
// completions cannot introduce jobs into the panel.
func (t *Tracker) Finish(id, state string, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	old, exists := t.tasks[id]
	if !exists {
		return
	}
	if state == old.State || (old.EndedAt != nil && (state == "running" || state == "paused")) {
		return
	}
	old.State = state
	if state == "running" || state == "paused" {
		old.EndedAt = nil
	} else {
		old.EndedAt = &now
		t.rememberSettled(old)
	}
	t.tasks[id] = old
	t.markSeen(id, now)
	t.prune(now)
}

// Active reports whether a running or paused task had an explicit event within
// maxIdle. Older entries are ignored, since their completion may never arrive.
func (t *Tracker) Active(now time.Time, maxIdle time.Duration) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, task := range t.tasks {
		if (task.State == "running" || task.State == "paused") && now.Sub(t.seen[id]) < maxIdle {
			return true
		}
	}
	return false
}

// Caller holds mu.
func (t *Tracker) markSeen(id string, now time.Time) {
	if t.seen == nil {
		t.seen = make(map[string]time.Time)
	}
	t.seen[id] = now
}

// Snapshot returns a copy of live jobs and outcomes from the last 30 seconds.
func (t *Tracker) Snapshot(now time.Time) []ports.ChatBackgroundTask {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.prune(now)
	out := make([]ports.ChatBackgroundTask, 0, len(t.tasks))
	for _, task := range t.tasks {
		if task.StartedAt != nil {
			at := *task.StartedAt
			task.StartedAt = &at
		}
		if task.EndedAt != nil {
			at := *task.EndedAt
			task.EndedAt = &at
		}
		out = append(out, task)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (t *Tracker) logError(msg string, args ...any) {
	if t.Log != nil {
		t.Log.Error(msg, args...)
	} else {
		slog.Default().Error(msg, args...)
	}
}

// Get returns the tracked task for the given task ID, if any.
func (t *Tracker) Get(id string) (ports.ChatBackgroundTask, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	task, ok := t.tasks[id]
	return task, ok
}

// Caller holds mu. Keep only identities, not expired labels or timestamps.
func (t *Tracker) rememberSettled(task ports.ChatBackgroundTask) {
	if t.settled == nil {
		t.settled = make(map[string]map[string]struct{})
	}
	if t.settled[task.ID] == nil {
		t.settled[task.ID] = make(map[string]struct{})
	}
	t.settled[task.ID][task.RunID] = struct{}{}
}

func (t *Tracker) prune(now time.Time) {
	for id, task := range t.tasks {
		if task.EndedAt != nil && now.Sub(*task.EndedAt) >= 30*time.Second {
			delete(t.tasks, id)
			delete(t.seen, id)
		}
	}
}

// Remove drops a provisional launch identity once a native job handle arrives.
func (t *Tracker) Remove(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.tasks, id)
	delete(t.seen, id)
}

// SettleUnlisted ends a live task whose end time is unknown: it leaves the list,
// and a repeated start of the same run cannot bring it back.
func (t *Tracker) SettleUnlisted(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	task, exists := t.tasks[id]
	if !exists || task.EndedAt != nil {
		return
	}
	t.rememberSettled(task)
	delete(t.tasks, id)
	delete(t.seen, id)
}

// ReconcileShells replaces the shell membership after a complete native read.
// Missing jobs are removed without inventing an outcome; native completion
// events retain real outcomes separately.
func (t *Tracker) ReconcileShells(tasks []ports.ChatBackgroundTask, now time.Time) {
	ids := make(map[string]bool, len(tasks))
	for _, task := range tasks {
		ids[task.ID] = true
	}
	t.mu.Lock()
	for id, task := range t.tasks {
		if task.Kind == "shell" && task.State == "running" && !ids[id] {
			delete(t.tasks, id)
			delete(t.seen, id)
		}
	}
	t.mu.Unlock()
	for _, task := range tasks {
		t.Update(task, now)
	}
}
