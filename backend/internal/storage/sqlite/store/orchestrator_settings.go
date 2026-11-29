package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// syncOrchestratorDefaults runs inside the transaction that commits the active
// owner's settings. Worker choices and retired coordinators never alter defaults.
func syncOrchestratorDefaults(ctx context.Context, q *gen.Queries, id domain.SessionID, model string) error {
	session, err := q.GetSession(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if session.Kind != domain.KindOrchestrator || session.IsTerminated || session.ProjectID == nil {
		return nil
	}
	sessions, err := q.ListSessionsByProject(ctx, session.ProjectID)
	if err != nil {
		return err
	}
	for _, other := range sessions {
		if other.Kind == domain.KindOrchestrator && !other.IsTerminated && other.ID != id &&
			(other.CreatedAt.After(session.CreatedAt) || (other.CreatedAt.Equal(session.CreatedAt) && other.ID > id)) {
			return nil
		}
	}
	project, err := q.GetProject(ctx, *session.ProjectID)
	if err != nil {
		return err
	}
	if project.ArchivedAt.Valid {
		return nil
	}
	var config domain.ProjectConfig
	if project.Config.Valid {
		if err := json.Unmarshal([]byte(project.Config.String), &config); err != nil {
			return fmt.Errorf("decode orchestrator project settings: %w", err)
		}
	}
	if config.Orchestrator.Harness != session.Harness {
		config.Orchestrator.AgentConfig.Effort = ""
		config.Orchestrator.AgentConfig.Mode = ""
	}
	config.Orchestrator.Harness = session.Harness
	config.Orchestrator.AgentConfig.Model = model
	if _, err := q.UpdateSessionModel(ctx, gen.UpdateSessionModelParams{ID: id, Model: model}); err != nil {
		return err
	}
	encoded, err := marshalProjectConfig(config)
	if err != nil {
		return err
	}
	_, err = q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{ID: project.ID, DisplayName: project.DisplayName, Config: encoded})
	return err
}
