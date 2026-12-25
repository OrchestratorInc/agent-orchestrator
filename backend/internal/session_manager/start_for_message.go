package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A session of a linked project takes messages from Cloud and the user's other
// computers, and those sent while this computer was off arrive once it is back.
// By then a quit or crash stopped the session's agent, and unlike an
// orchestrator or an interrupted turn nothing starts an idle one again. The
// stop leaves a marker here, and the message starts the agent. One that a
// person stopped has no marker and stays stopped.

// startForMessagePath is the session's marker, or "" when the manager has no
// data directory or the id is not a plain name.
func (m *Manager) startForMessagePath(id domain.SessionID) string {
	name := string(id)
	if m.dataDir == "" || name == "" || name != filepath.Base(name) || strings.HasPrefix(name, ".") {
		return ""
	}
	return filepath.Join(m.dataDir, "start-for-message", name)
}

// noteStartForMessage records that a quit or crash stopped the session's
// agent. One stopped already, or asleep, keeps what is recorded.
func (m *Manager) noteStartForMessage(rec domain.SessionRecord) error {
	path := m.startForMessagePath(rec.ID)
	if path == "" || rec.Activity.State == domain.ActivityExited || rec.HibernatedAt != nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("record start for message: %w", err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		return errors.Errorf("record start for message: %w", err)
	}
	return nil
}

// clearStartForMessage forgets the stop once the agent runs again, so that an
// exit after that is not taken for one.
func (m *Manager) clearStartForMessage(id domain.SessionID) {
	if err := removeMarker(m.startForMessagePath(id)); err != nil && m.logger != nil {
		m.logger.Warn("clear start for message", "sessionID", id, "error", err)
	}
}

// projectsWithLinks are the projects whose sessions other places can message. A
// failed read only costs those messages the start of a stopped agent.
func (m *Manager) projectsWithLinks(ctx context.Context) map[domain.ProjectID]bool {
	store, ok := m.store.(interface {
		ProjectLinks(ctx context.Context) ([]domain.ProjectLink, error)
	})
	if !ok {
		return nil
	}
	links, err := store.ProjectLinks(ctx)
	if err != nil && m.logger != nil {
		m.logger.Warn("read linked projects before a stop", "error", err)
	}
	linked := make(map[domain.ProjectID]bool, len(links))
	for _, link := range links {
		linked[link.ProjectID] = true
	}
	return linked
}

// StartForMessage starts the agent of a session again when a quit or crash
// stopped it, so that a message from another place can be delivered. It returns
// ErrAgentExited for an agent that has to stay stopped: a person stopped it, or
// it cannot continue its conversation. After any other error it can be tried
// again.
func (m *Manager) StartForMessage(ctx context.Context, id domain.SessionID) error {
	path := m.startForMessagePath(id)
	if path == "" {
		return ErrAgentExited
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return ErrAgentExited
	} else if err != nil {
		return errors.Errorf("start agent %s for a message: %w", id, err)
	}
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return err
	}
	if rec.MoveStarted != "" {
		// Starting it would end the move.
		return errors.Errorf("start agent %s for a message: %w", id, ErrOperationInProgress)
	}
	_, err = m.resumeAgentWithMode(ctx, id, true, nil)
	switch {
	case err == nil:
		m.logResume("started agent for a message from another place", "sessionID", id)
	case errors.Is(err, ErrAgentNotExited):
	case errors.Is(err, ports.ErrNativeHistoryUnavailable), errors.Is(err, ErrNotResumable), errors.Is(err, ErrIncompleteHandle), errors.Is(err, ports.ErrChatUsageLimited):
		return errors.Join(ErrAgentExited, err)
	default:
		return err
	}
	return nil
}
