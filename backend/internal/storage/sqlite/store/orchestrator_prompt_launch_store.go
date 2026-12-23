package store

import (
	"context"
	"database/sql"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// PutOrchestratorPromptLaunch records the prompt the agent process of a controller generation started with.
func (s *Store) PutOrchestratorPromptLaunch(ctx context.Context, id domain.SessionID, generation, key string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.PutOrchestratorPromptLaunch(ctx, gen.PutOrchestratorPromptLaunchParams{
		SessionID: string(id), ControllerGeneration: generation, PromptKey: key,
	})
}

// OrchestratorPromptLaunch returns the prompt key recorded for exactly this controller generation.
func (s *Store) OrchestratorPromptLaunch(ctx context.Context, id domain.SessionID, generation string) (string, bool, error) {
	key, err := s.qr.GetOrchestratorPromptLaunch(ctx, gen.GetOrchestratorPromptLaunchParams{
		SessionID: string(id), ControllerGeneration: generation,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	return key, err == nil, err
}
