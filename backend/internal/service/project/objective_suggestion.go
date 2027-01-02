package project

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/clienttz"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// objectiveSuggestionStore keeps whether an orchestrator may still suggest an objective, and saves the one agreed to.
type objectiveSuggestionStore interface {
	TakeObjectiveSuggestion(ctx context.Context, id string) error
	ReturnObjectiveSuggestion(ctx context.Context, id string) error
	AcceptObjectiveSuggestion(ctx context.Context, id, objective string, prWatch bool, timezone string) error
}

// TakeObjectiveSuggestion checks an objective an orchestrator wants to suggest and uses up its one suggestion.
func (m *Service) TakeObjectiveSuggestion(ctx context.Context, id domain.ProjectID, objective string) error {
	if err := validObjective(objective); err != nil {
		return err
	}
	return m.objectiveSuggestion(func(store objectiveSuggestionStore) error {
		return store.TakeObjectiveSuggestion(ctx, string(id))
	})
}

func validObjective(objective string) error {
	if strings.TrimSpace(objective) == "" {
		return apierr.Invalid("OBJECTIVE_REQUIRED", "Say what the objective is", nil)
	}
	if err := (domain.OrchestratorIdentity{Objective: objective}).Validate(); err != nil {
		return apierr.Invalid("INVALID_ORCHESTRATOR_IDENTITY", err.Error(), nil)
	}
	return nil
}

// ReturnObjectiveSuggestion gives the one suggestion back when its question could not be shown.
func (m *Service) ReturnObjectiveSuggestion(ctx context.Context, id domain.ProjectID) error {
	return m.objectiveSuggestion(func(store objectiveSuggestionStore) error {
		return store.ReturnObjectiveSuggestion(ctx, string(id))
	})
}

// AcceptObjectiveSuggestion saves the objective the user agreed to in chat, with its daily check and PR watch. The
// orchestrator restarts with it once idle.
func (m *Service) AcceptObjectiveSuggestion(ctx context.Context, id domain.ProjectID, objective string, prWatch bool) error {
	if err := validObjective(objective); err != nil {
		return err
	}
	m.addMu.Lock()
	defer m.addMu.Unlock()
	if err := m.objectiveSuggestion(func(store objectiveSuggestionStore) error {
		return store.AcceptObjectiveSuggestion(ctx, string(id), objective, prWatch, clienttz.Read(ctx, m.dataDir))
	}); err != nil {
		return err
	}
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return err
	}
	m.refreshProjectFiles(ctx, row)
	m.tellObjective(row)
	return nil
}

func (m *Service) objectiveSuggestion(do func(objectiveSuggestionStore) error) error {
	store, ok := m.store.(objectiveSuggestionStore)
	if !ok {
		return apierr.Internal("OBJECTIVE_SUGGESTION_UNAVAILABLE", "This project store cannot save a suggested objective")
	}
	err := do(store)
	if errors.Is(err, domain.ErrNoObjectiveSuggestion) {
		return apierr.Conflict("NO_OBJECTIVE_SUGGESTION", err.Error(), nil)
	}
	if err != nil {
		return configWriteError(err, "OBJECTIVE_SUGGESTION_FAILED", "Failed to save the suggested objective")
	}
	return nil
}
