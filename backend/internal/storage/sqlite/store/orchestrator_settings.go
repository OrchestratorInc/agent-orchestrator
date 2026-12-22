package store

import (
	"context"
	"database/sql"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// syncOrchestratorDefaults runs inside the transaction that commits the active
// owner's settings. Worker choices and retired coordinators never alter defaults.
// Unless switched, a model the session already runs is not a pick: its start and an
// effort-only change must not turn a default into the project's choice.
func syncOrchestratorDefaults(ctx context.Context, q *gen.Queries, id domain.SessionID, model string, switched bool) error {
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
	config, err := unmarshalProjectConfigStrict(project.Config)
	if err != nil {
		return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
	}
	if config.Orchestrator.Harness != "" && config.Orchestrator.Harness != session.Harness {
		config.Orchestrator.AgentConfig.Effort = ""
		config.Orchestrator.AgentConfig.Mode = ""
		config.Orchestrator.AgentConfig.Model, config.Orchestrator.AgentConfig.DefaultModel = "", false
	}
	config.Orchestrator.Harness = session.Harness
	if switched || model != session.Model {
		config.Orchestrator.AgentConfig.Model = model
		config.Orchestrator.AgentConfig.DefaultModel = model == ""
	}
	if _, err := q.UpdateSessionModel(ctx, gen.UpdateSessionModelParams{ID: id, Model: model}); err != nil {
		return err
	}
	encoded, err := encodeConfigOver(project.Config, config)
	if err != nil {
		return err
	}
	_, err = q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{ID: project.ID, DisplayName: project.DisplayName, Config: encoded})
	return err
}

// Project Settings cannot replace the agent/model owned by an active Chat
// conversation. Read it in the project's write transaction so a delayed form
// save cannot overwrite a newer Chat commit. Other project defaults still save.
func preserveChatOrchestratorSelection(ctx context.Context, q *gen.Queries, project domain.ProjectID, stored domain.RoleOverride, config *domain.ProjectConfig) error {
	sessions, err := q.ListSessionsByProject(ctx, &project)
	if err != nil {
		return err
	}
	var active *gen.ListSessionsByProjectRow
	for i := range sessions {
		session := &sessions[i]
		if session.Kind != domain.KindOrchestrator || session.IsTerminated {
			continue
		}
		if active == nil || session.CreatedAt.After(active.CreatedAt) || (session.CreatedAt.Equal(active.CreatedAt) && session.ID > active.ID) {
			active = session
		}
	}
	if active == nil || active.SessionMode != domain.SessionModeChat {
		return nil
	}
	conversation, err := q.SelectConversationBySession(ctx, &active.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if config.Orchestrator.Harness != "" && config.Orchestrator.Harness != active.Harness {
		config.Orchestrator.AgentConfig.Effort = ""
		config.Orchestrator.AgentConfig.Mode = ""
		config.Orchestrator.AgentConfig.Model, config.Orchestrator.AgentConfig.DefaultModel = "", false
	}
	if stored.Harness == active.Harness && stored.AgentConfig.Model == "" && !stored.AgentConfig.DefaultModel {
		// The chat runs on a default: nothing it picked needs keeping.
		config.Orchestrator.Harness = active.Harness
		return nil
	}
	model := conversation.Model.String
	if model == "" {
		// Native-opened conversations can have no saved model. Chat startup
		// then uses the durable session model (applyConversationSettings), so
		// Settings must retain the same fallback. An explicit Chat clear also
		// clears active.Model in syncOrchestratorDefaults and stays default.
		model = active.Model
	}
	config.Orchestrator.Harness = active.Harness
	config.Orchestrator.AgentConfig.Model = model
	config.Orchestrator.AgentConfig.DefaultModel = model == ""
	return nil
}
