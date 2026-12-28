package chat

import (
	"context"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

// ObjectiveSuggestions decides whether an orchestrator may suggest an objective, and saves the one the user agrees to.
type ObjectiveSuggestions interface {
	TakeObjectiveSuggestion(ctx context.Context, id domain.ProjectID, objective string) error
	ReturnObjectiveSuggestion(ctx context.Context, id domain.ProjectID) error
	AcceptObjectiveSuggestion(ctx context.Context, id domain.ProjectID, objective string, prWatch bool) error
}

// SetObjectiveSuggestions supplies where suggested objectives are kept.
func (s *Service) SetObjectiveSuggestions(suggestions ObjectiveSuggestions) {
	s.objectiveSuggestions = suggestions
}

// ErrNotOrchestrator refuses an objective suggested by a session that is not a project's orchestrator.
var ErrNotOrchestrator = errors.New("only an orchestrator can suggest its objective")

const (
	acceptObjectiveLabel  = "Yes, make it your objective"
	declineObjectiveLabel = "No, just focus on today"
)

// SuggestObjective shows an orchestrator's suggested objective as a question in its chat and returns at once. The
// objective is saved here, and only when the user says yes, so the orchestrator cannot give itself one. The answer
// goes to the orchestrator: after other words it may suggest once more; a no, a skip or a message instead ends it.
func (s *Service) SuggestObjective(ctx context.Context, id domain.SessionID, objective string, prWatch bool) error {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return err
	}
	if record.Kind != domain.KindOrchestrator || s.objectiveSuggestions == nil {
		return ErrNotOrchestrator
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	project := record.ProjectID
	if err := s.objectiveSuggestions.TakeObjectiveSuggestion(ctx, project, objective); err != nil {
		return err
	}
	promise := "I'll check on it every morning."
	if prWatch {
		promise = "I'll check on it every morning and watch the pull requests that matter for it."
	}
	_, err = controller.showQuestion(ctx, &askQuestion{
		questions: []askuser.Question{{
			Header:   "Objective",
			Question: "Should I make this my ongoing objective: \"" + objective + "\"?",
			Options:  []askuser.Option{{Label: acceptObjectiveLabel, Description: promise}, {Label: declineObjectiveLabel}},
		}},
		settle: func(ctx context.Context, answers []askuser.Answer) error {
			// The save and its restart must finish even if the window that answered goes away.
			ctx = context.WithoutCancel(ctx)
			given := answers[0].Answers
			switch {
			case slices.Equal(given, []string{acceptObjectiveLabel}):
				return s.objectiveSuggestions.AcceptObjectiveSuggestion(ctx, project, objective, prWatch)
			case slices.Equal(given, []string{declineObjectiveLabel}):
				// Saves nothing; the orchestrator says where to set one later.
				return nil
			default:
				return s.objectiveSuggestions.ReturnObjectiveSuggestion(ctx, project)
			}
		},
	})
	if err != nil {
		return errors.Join(err, s.objectiveSuggestions.ReturnObjectiveSuggestion(context.WithoutCancel(ctx), project))
	}
	return nil
}
