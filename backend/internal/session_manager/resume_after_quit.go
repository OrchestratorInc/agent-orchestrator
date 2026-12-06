package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A desktop quit stops every agent but keeps its session and worktree
// (StopAgentsForQuit), and the next launch leaves each agent stopped until a
// person opens the session. One whose agent was mid-turn at the quit would
// then wait for someone to ask it to carry on. The quit records those
// sessions here, outside the database like an owed Setup, and the daemon's
// periodic sweep (ResumeAfterQuit) starts each agent again and, on a later
// pass once it is back and idle, asks it to continue. The marker then holds
// when the sweep started the agent: the ask is owed only for that launch, and
// only until a person prompts the session.

// resumeAfterQuitMessage is what an agent the quit cut off is told once it is
// running again.
const resumeAfterQuitMessage = "Orchestrator restarted while you were working, which stopped your last turn before it finished. Pick up where you left off."

// resumeAfterQuitFor bounds how long after the quit a session is still
// resumed: an agent that has not come back by then, or a marker a crash left
// behind, is left for a person rather than retried forever.
const resumeAfterQuitFor = time.Hour

func (m *Manager) resumeAfterQuitDir() string {
	if m.dataDir == "" {
		return ""
	}
	return filepath.Join(m.dataDir, "resume-after-quit")
}

// resumeAfterQuitPath is the marker for a session a quit stopped mid-turn, or
// "" when the manager has no data directory or the id is not a plain name.
func (m *Manager) resumeAfterQuitPath(id domain.SessionID) string {
	name := string(id)
	dir := m.resumeAfterQuitDir()
	if dir == "" || name == "" || name != filepath.Base(name) || strings.HasPrefix(name, ".") {
		return ""
	}
	return filepath.Join(dir, name)
}

// noteResumeAfterQuit records that the quit stopped the session's agent
// mid-turn.
func (m *Manager) noteResumeAfterQuit(id domain.SessionID) error {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return fmt.Errorf("record resume after quit: %w", err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		return fmt.Errorf("record resume after quit: %w", err)
	}
	return nil
}

// noteResumedAfterQuit records in the marker when the sweep started the agent.
// The marker keeps its time, so resumeAfterQuitFor still counts from the quit:
// an agent that keeps exiting is not resumed for ever.
func (m *Manager) noteResumedAfterQuit(id domain.SessionID) error {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return nil
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if err := os.WriteFile(path, []byte(m.clock().UTC().Format(time.RFC3339Nano)), 0o600); err != nil {
		return err
	}
	return os.Chtimes(path, info.ModTime(), info.ModTime())
}

// resumedAfterQuitAt is when the sweep started the session's agent, if it did.
func (m *Manager) resumedAfterQuitAt(id domain.SessionID) (time.Time, bool) {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return time.Time{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(string(raw)))
	return at, err == nil
}

func (m *Manager) clearResumeAfterQuit(id domain.SessionID) {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) && m.logger != nil {
		m.logger.Warn("clear resume after quit", "sessionID", id, "error", err)
	}
}

// ResumeAfterQuit brings back each session the last desktop quit stopped
// mid-turn: an exited agent is started again, and an agent that is back and
// idle is asked to continue, once. A session someone already got going, or
// that is waiting on a person, is left to them. A session that cannot be
// resumed yet keeps its marker for the next sweep, up to resumeAfterQuitFor.
func (m *Manager) ResumeAfterQuit(ctx context.Context) error {
	dir := m.resumeAfterQuitDir()
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("list sessions to resume after quit: %w", err)
	}
	var errs []error
	for _, entry := range entries {
		id := domain.SessionID(entry.Name())
		if entry.IsDir() || m.resumeAfterQuitPath(id) == "" {
			continue
		}
		if info, err := entry.Info(); err == nil && m.clock().Sub(info.ModTime()) > resumeAfterQuitFor {
			if m.logger != nil {
				m.logger.Warn("not resuming a session stopped by a desktop quit over an hour ago", "sessionID", id)
			}
			m.clearResumeAfterQuit(id)
			continue
		}
		if err := m.resumeAfterQuitSession(ctx, id); err != nil {
			errs = append(errs, fmt.Errorf("resume %s after quit: %w", id, err))
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) resumeAfterQuitSession(ctx context.Context, id domain.SessionID) error {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.IsTerminated {
		m.clearResumeAfterQuit(id)
		return nil
	}
	switch rec.Activity.State {
	case domain.ActivityExited:
		// A move to AO Cloud that is still pending is a person's to finish or
		// roll back; resuming here would end it.
		if rec.MoveStarted != "" {
			m.clearResumeAfterQuit(id)
			return nil
		}
		// Start it now; the nudge waits for a later sweep, so a terminal
		// agent is up before anything is typed into it. Only with its own
		// conversation: without one the agent would start over from its first
		// prompt, which nobody asked for, so that session is left to a person.
		if _, err := m.resumeAgentWithMode(ctx, id, true, nil); err != nil {
			if errors.Is(err, ports.ErrNativeHistoryUnavailable) || errors.Is(err, ErrNotResumable) {
				m.clearResumeAfterQuit(id)
				return nil
			}
			return err
		}
		return m.noteResumedAfterQuit(id)
	case domain.ActivityIdle:
		// Only the launch this sweep started is owed the ask. A person who
		// started the agent, or prompted it since, has taken it over.
		resumedAt, ok := m.resumedAfterQuitAt(id)
		if ok && !rec.Metadata.LatestUserPromptAt.After(resumedAt) {
			if err := m.Send(ctx, id, resumeAfterQuitMessage, nil); err != nil {
				return err
			}
		}
		m.clearResumeAfterQuit(id)
		return nil
	case domain.ActivityActive, domain.ActivityWaitingInput, domain.ActivityBlocked:
		m.clearResumeAfterQuit(id)
		return nil
	default:
		// Not reported since the launch: look again on the next sweep.
		return nil
	}
}
