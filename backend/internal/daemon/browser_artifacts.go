package daemon

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// browserArtifacts saves browser recordings as session artifacts.
type browserArtifacts struct{ sessions *sessionsvc.Service }

func (a browserArtifacts) ArtifactLocation(ctx context.Context, id domain.SessionID) (string, error) {
	return a.sessions.ArtifactLocation(ctx, id)
}

func (a browserArtifacts) RegisterArtifact(ctx context.Context, id domain.SessionID, path string) error {
	_, err := a.sessions.RegisterArtifacts(ctx, id, "", []string{path})
	return err
}
