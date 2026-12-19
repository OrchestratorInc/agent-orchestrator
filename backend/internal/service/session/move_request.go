package session

import (
	"context"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

// MoveRequest is an agent's ask to move its own session to another computer.
// Nothing moves until the user picks a computer and accepts.
type MoveRequest struct {
	// Host is the computer the agent suggests, by the name the user gave; it may be empty.
	Host   string    `json:"host,omitempty" maxLength:"200"`
	Reason string    `json:"reason,omitempty" maxLength:"2000"`
	At     time.Time `json:"at"`
}

// RequestMove records an agent's ask, replacing an earlier one. It is kept in
// memory: after a restart the agent asks again.
func (s *Service) RequestMove(ctx context.Context, id domain.SessionID, req MoveRequest) (MoveRequest, error) {
	sess, err := s.Get(ctx, id)
	if err != nil {
		return MoveRequest{}, err
	}
	if sess.Kind != domain.KindWorker && sess.Kind != domain.KindOrchestrator {
		return MoveRequest{}, apierr.Conflict("TRANSFER_UNSUPPORTED", "Only workers and orchestrators can move.", nil)
	}
	req.Host, req.Reason = strings.TrimSpace(req.Host), strings.TrimSpace(req.Reason)
	req.At = time.Now().UTC()
	s.moveRequests.Store(id, req)
	return req, nil
}

// PendingMoveRequest is the agent's open ask, if any.
func (s *Service) PendingMoveRequest(id domain.SessionID) (MoveRequest, bool) {
	value, ok := s.moveRequests.Load(id)
	if !ok {
		return MoveRequest{}, false
	}
	req, _ := value.(MoveRequest)
	return req, true
}

// ClearMoveRequest closes the agent's ask, answered either way.
func (s *Service) ClearMoveRequest(id domain.SessionID) {
	s.moveRequests.Delete(id)
}
