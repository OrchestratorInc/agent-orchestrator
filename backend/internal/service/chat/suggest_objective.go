package chat

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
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

// The request ids of suggested objectives. The daemon makes them, so an agent's own question never passes for one, and a
// card left open across a restart still says what a yes turns on.
const (
	objectiveRequestPrefix        = askRequestPrefix + "objective-"
	objectivePRWatchRequestPrefix = askRequestPrefix + "objective-prs-"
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
	idPrefix := objectiveRequestPrefix
	if prWatch {
		idPrefix = objectivePRWatchRequestPrefix
	}
	_, err = controller.showQuestion(ctx, idPrefix, &askQuestion{
		questions: []askuser.Question{orchestratorv2.ObjectiveQuestion(objective, prWatch)},
		settle:    s.settleObjective(project, objective, prWatch),
	})
	if err != nil {
		return errors.Join(err, s.objectiveSuggestions.ReturnObjectiveSuggestion(context.WithoutCancel(ctx), project))
	}
	return nil
}

func (s *Service) settleObjective(project domain.ProjectID, objective string, prWatch bool) func(context.Context, []askuser.Answer) error {
	return func(ctx context.Context, answers []askuser.Answer) error {
		// The save and its restart must finish even if the window that answered goes away.
		ctx = context.WithoutCancel(ctx)
		switch orchestratorv2.ReadObjectiveAnswer(answers[0].Answers) {
		case orchestratorv2.ObjectiveAccepted:
			return s.objectiveSuggestions.AcceptObjectiveSuggestion(ctx, project, objective, prWatch)
		case orchestratorv2.ObjectiveDeclined:
			return nil
		default:
			return s.objectiveSuggestions.ReturnObjectiveSuggestion(ctx, project)
		}
	}
}

// restoreObjectiveQuestions has a yes to a suggested objective left open by an earlier daemon still save it.
func (s *Service) restoreObjectiveQuestions(controller *Controller, project domain.ProjectID) {
	if s.objectiveSuggestions == nil {
		return
	}
	controller.mu.Lock()
	defer controller.mu.Unlock()
	for requestID, question := range controller.askQuestions {
		if !strings.HasPrefix(requestID, objectiveRequestPrefix) || question.settle != nil || len(question.questions) != 1 {
			continue
		}
		if objective, ok := orchestratorv2.QuestionObjective(question.questions[0].Question); ok {
			question.settle = s.settleObjective(project, objective, strings.HasPrefix(requestID, objectivePRWatchRequestPrefix))
		}
	}
}
