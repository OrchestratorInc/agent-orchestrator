package httpd

import (
	"cmp"
	"context"
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

type quitSession struct {
	ID    domain.SessionID `json:"id"`
	Title string           `json:"title"`
	Tasks []string         `json:"tasks"`
}

type quitCheck struct {
	Sessions   []quitSession `json:"sessions"`
	Incomplete bool          `json:"incomplete"`
	Version    string        `json:"version"`
}

func desktopQuitCheck(deps APIDeps) func(context.Context) quitCheck {
	tasks, ok := deps.Conversations.(interface {
		ListBackgroundTasksForQuit(context.Context) ([]chatsvc.BackgroundTaskSnapshot, error)
	})
	if deps.Sessions == nil || !ok {
		return nil
	}
	return func(ctx context.Context) quitCheck {
		ctx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
		defer cancel()
		active := true
		sessions, err := deps.Sessions.List(ctx, sessionsvc.ListFilter{Active: &active})
		children, childErr := deps.Sessions.List(ctx, sessionsvc.ListFilter{Active: &active, Kind: domain.KindSubagent})
		readings, taskErr := tasks.ListBackgroundTasksForQuit(ctx)
		return checkWork(append(sessions, children...), readings, err != nil || childErr != nil || taskErr != nil)
	}
}

func checkWork(sessions []domain.Session, readings []chatsvc.BackgroundTaskSnapshot, incomplete bool) quitCheck {
	check := quitCheck{Sessions: []quitSession{}, Incomplete: incomplete}
	byID := make(map[domain.SessionID]chatsvc.BackgroundTaskSnapshot, len(readings))
	for _, reading := range readings {
		byID[reading.SessionID] = reading
	}
	var work []string
	add := func(s domain.Session) {
		reading, found := byID[s.ID]
		delete(byID, s.ID)
		if s.IsTerminated {
			return
		}
		tasks := []string{}
		for _, task := range reading.Tasks {
			if task.State != "running" && task.State != "paused" {
				continue
			}
			work = append(work, fmt.Sprintf("task %q %q %q %q %v", s.ID, reading.Generation, task.ID, task.RunID, task.StartedAt))
			tasks = append(tasks, cmp.Or(task.Description, task.ID))
		}
		expectsTasks := s.Mode == domain.SessionModeChat && s.HibernatedAt == nil && !s.NeedsResume && s.Status != domain.StatusExited
		uncertain := s.StatusReadiness != "ready" || (found && reading.Availability != "ready") || (!found && expectsTasks)
		if uncertain {
			check.Incomplete = true
			work = append(work, fmt.Sprintf("unknown %q", s.ID))
		}
		if s.Status == domain.StatusWorking || s.Status == domain.StatusNoSignal || s.Status == domain.StatusNeedsInput {
			m := s.Metadata
			work = append(work, fmt.Sprintf("turn %q %q %q %d %q", s.ID, m.RuntimeLaunchID, m.ControllerGeneration, m.LatestUserPromptAt.UnixMicro(), m.ConversationCheckpointTurnID))
		} else if !uncertain && len(tasks) == 0 {
			return
		}
		title := cmp.Or(s.TerminalTitle, s.DisplayName, string(s.IssueID), string(s.ID))
		check.Sessions = append(check.Sessions, quitSession{ID: s.ID, Title: title, Tasks: tasks})
	}
	for _, s := range sessions {
		add(s)
	}
	for id := range byID {
		add(domain.Session{SessionRecord: domain.SessionRecord{ID: id}, StatusReadiness: "ready"})
	}
	if check.Incomplete {
		work = append(work, "incomplete")
	}
	slices.Sort(work)
	check.Version = fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join(work, "\n"))))
	return check
}

// ConfirmAgentShutdown rechecks the approved work after requests and background workers have drained.
func (s *Server) ConfirmAgentShutdown(ctx context.Context) bool {
	if !s.StopAgentsRequested() {
		return false
	}
	approved := s.approvedWork.Load()
	if approved == nil || *approved == "" {
		return true
	}
	if s.checkQuit == nil {
		return false
	}
	current := s.checkQuit(ctx)
	return current.Version == *approved || (!current.Incomplete && len(current.Sessions) == 0)
}
