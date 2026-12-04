package chat

import (
	"context"
	"crypto/sha256"
	"fmt"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// staleBackgroundTaskAfter is how long a provider-reported background job must
// show no activity before its agent is told once that it looks stale.
const staleBackgroundTaskAfter = 30 * time.Minute

// backgroundNudgeTick paces the sweep; staleness is measured in minutes.
const backgroundNudgeTick = time.Minute

type backgroundTaskKey struct {
	session domain.SessionID
	task    string
	run     string
}

// backgroundTaskQuiet is what the sweep has seen of one running job. Activity
// is a change in the job's output, or the sweep first seeing it. It lives in
// memory: a restart only delays a nudge, and the durable claim stops repeats.
type backgroundTaskQuiet struct {
	lastActive time.Time
	output     [sha256.Size]byte
}

// NudgeStaleBackgroundTasks tells an agent, once per job, that a background job
// the provider reported has shown no activity for staleBackgroundTaskAfter. The
// agent decides what to do; AO never stops the job. Only readings the provider
// gave in full count: a partial reading is inferred from tool events and is
// never nudged on. A hibernated, terminated, exited or blocked session is left
// alone, and nothing here starts a controller or wakes a session.
func (s *Service) NudgeStaleBackgroundTasks(ctx context.Context) {
	store, ok := s.sessions.(ports.BackgroundTaskNudgeStore)
	if !ok {
		return
	}
	s.mu.RLock()
	ids := make([]domain.SessionID, 0, len(s.controllers))
	for id := range s.controllers {
		ids = append(ids, id)
	}
	s.mu.RUnlock()
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		s.nudgeStaleTasks(ctx, store, id)
	}
}

func (s *Service) nudgeStaleTasks(ctx context.Context, store ports.BackgroundTaskNudgeStore, id domain.SessionID) {
	snapshot, err := s.BackgroundTasks(ctx, id)
	if err != nil || snapshot.Availability != "ready" {
		s.forgetQuiet(id, nil)
		return
	}
	now := s.now()
	live := make(map[backgroundTaskKey]bool)
	var stale []ports.ChatBackgroundTask
	for _, task := range snapshot.Tasks {
		if task.State != "running" {
			continue
		}
		key := backgroundTaskKey{session: id, task: task.ID, run: task.RunID}
		live[key] = true
		var sum [sha256.Size]byte
		if output, err := s.BackgroundTaskOutput(ctx, id, task.ID); err == nil {
			sum = sha256.Sum256([]byte(output.Text))
		}
		if s.touchQuiet(key, sum, now) >= staleBackgroundTaskAfter {
			stale = append(stale, task)
		}
	}
	s.forgetQuiet(id, live)
	for _, task := range stale {
		s.nudgeStaleTask(ctx, store, id, snapshot.Generation, task)
	}
}

// touchQuiet records a reading of one job and returns how long it has been quiet.
func (s *Service) touchQuiet(key backgroundTaskKey, output [sha256.Size]byte, now time.Time) time.Duration {
	s.quietMu.Lock()
	defer s.quietMu.Unlock()
	if s.quiet == nil {
		s.quiet = make(map[backgroundTaskKey]*backgroundTaskQuiet)
	}
	seen, ok := s.quiet[key]
	if !ok || seen.output != output {
		s.quiet[key] = &backgroundTaskQuiet{lastActive: now, output: output}
		return 0
	}
	return now.Sub(seen.lastActive)
}

// forgetQuiet drops a session's jobs that are no longer running.
func (s *Service) forgetQuiet(id domain.SessionID, live map[backgroundTaskKey]bool) {
	s.quietMu.Lock()
	defer s.quietMu.Unlock()
	for key := range s.quiet {
		if key.session == id && !live[key] {
			delete(s.quiet, key)
		}
	}
}

func (s *Service) nudgeStaleTask(ctx context.Context, store ports.BackgroundTaskNudgeStore, id domain.SessionID, generation string, task ports.ChatBackgroundTask) {
	// Read the session again just before writing: it may have hibernated, ended
	// or stopped to ask the user since the reading.
	rec, found, err := s.sessions.GetSession(ctx, id)
	if err != nil || !found || rec.IsTerminated || rec.HibernatedAt != nil ||
		domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat ||
		rec.Metadata.ControllerGeneration != generation ||
		rec.Activity.State == domain.ActivityBlocked || rec.Activity.State == domain.ActivityExited {
		return
	}
	claimed, err := store.ClaimBackgroundTaskNudge(ctx, id, task.ID, task.RunID, s.now())
	if err != nil {
		s.log.Warn("record stale background task nudge failed", "session", id, "task", task.ID, "error", err)
		return
	}
	if !claimed {
		return
	}
	// The claim stands even if delivery fails: a failed send is already on the
	// timeline, and the promise is one message per job, never a second try.
	if _, err := s.Send(ctx, id, ports.ChatUserMessage{
		Text:            staleBackgroundTaskMessage(task),
		Origin:          domain.MessageOriginAutomation,
		ClientMessageID: fmt.Sprintf("background-task-stale:%s:%s", task.ID, task.RunID),
	}); err != nil {
		s.log.Warn("stale background task nudge not delivered", slog.String("session", string(id)), "task", task.ID, "error", err)
	}
}

func staleBackgroundTaskMessage(task ports.ChatBackgroundTask) string {
	what := "background job " + task.ID
	if task.Description != "" {
		what += " (" + task.Description + ")"
	}
	return fmt.Sprintf("Your %s is still running but has shown no new output or activity for about %d minutes, so it looks stale. "+
		"AO has not stopped it. Check on it and decide what to do: keep waiting, stop it, or restart it. This is the only reminder you will get for this job.",
		what, int(staleBackgroundTaskAfter.Minutes()))
}

// RunBackgroundTaskNudges sweeps until ctx ends.
func (s *Service) RunBackgroundTaskNudges(ctx context.Context) {
	ticker := time.NewTicker(backgroundNudgeTick)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.NudgeStaleBackgroundTasks(ctx)
		}
	}
}
