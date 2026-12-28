package chat

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

var (
	// ErrGoalsUnsupported reports a chat whose agent cannot hold a goal: another
	// harness, or a Codex build without thread goals.
	ErrGoalsUnsupported = errors.New("this chat's agent has no goals")
	// ErrGoalObjectiveRequired refuses a goal with nothing to work toward.
	ErrGoalObjectiveRequired = errors.New("a goal needs an objective")
	// ErrGoalObjectiveTooLong refuses an objective over MaxGoalObjective
	// characters, Codex's own limit.
	ErrGoalObjectiveTooLong = errors.Errorf("a goal objective must be at most %d characters", MaxGoalObjective)
	// ErrGoalBudgetInvalid refuses a token budget that is not positive.
	ErrGoalBudgetInvalid = errors.New("a goal's token budget must be positive")
	// ErrGoalStatusInvalid refuses a status the user cannot set: only pausing
	// and resuming are theirs, the rest are the agent's verdicts.
	ErrGoalStatusInvalid = errors.New("a goal can only be paused or resumed")
)

// MaxGoalObjective is the longest goal objective, in characters.
const MaxGoalObjective = 4000

// goalReadTimeout bounds one goal read, which the chat view polls. Codex answers
// from its own goal store over the connection that runs turns.
const goalReadTimeout = 8 * time.Second

// Goal reports the chat's goal, nil when it has none. It reads the live
// conversation only: a hibernated chat is not woken just to be looked at.
func (s *Service) Goal(ctx context.Context, id domain.SessionID) (*ports.ChatGoal, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return nil, err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return nil, err
	}
	keeper, ok := controller.conv.(ports.ChatGoalKeeper)
	if !ok {
		return nil, ErrGoalsUnsupported
	}
	readCtx, cancel := context.WithTimeout(ctx, goalReadTimeout)
	defer cancel()
	goal, err := keeper.Goal(readCtx)
	return goal, goalError(id, "read", err)
}

// StartGoal gives the chat a new active goal, replacing any earlier one. The
// agent then works toward it in turns it starts itself.
func (s *Service) StartGoal(ctx context.Context, id domain.SessionID, objective string, tokenBudget *int64) (ports.ChatGoal, error) {
	objective = strings.TrimSpace(objective)
	if objective == "" {
		return ports.ChatGoal{}, ErrGoalObjectiveRequired
	}
	if utf8.RuneCountInString(objective) > MaxGoalObjective {
		return ports.ChatGoal{}, ErrGoalObjectiveTooLong
	}
	if tokenBudget != nil && *tokenBudget <= 0 {
		return ports.ChatGoal{}, ErrGoalBudgetInvalid
	}
	keeper, release, err := s.goalKeeper(ctx, id)
	if err != nil {
		return ports.ChatGoal{}, err
	}
	defer release()
	goal, err := keeper.StartGoal(ctx, objective, tokenBudget)
	return goal, goalError(id, "start", err)
}

// SetGoalStatus pauses or resumes the chat's goal.
func (s *Service) SetGoalStatus(ctx context.Context, id domain.SessionID, status ports.ChatGoalStatus) (ports.ChatGoal, error) {
	if status != ports.ChatGoalActive && status != ports.ChatGoalPaused {
		return ports.ChatGoal{}, ErrGoalStatusInvalid
	}
	keeper, release, err := s.goalKeeper(ctx, id)
	if err != nil {
		return ports.ChatGoal{}, err
	}
	defer release()
	goal, err := keeper.SetGoalStatus(ctx, status)
	return goal, goalError(id, "set status of", err)
}

// ClearGoal removes the chat's goal.
func (s *Service) ClearGoal(ctx context.Context, id domain.SessionID) error {
	keeper, release, err := s.goalKeeper(ctx, id)
	if err != nil {
		return err
	}
	defer release()
	return goalError(id, "clear", keeper.ClearGoal(ctx))
}

// goalKeeper admits a goal change like any other provider work, waking a
// hibernated chat: a goal set on a sleeping chat is still the user's request.
func (s *Service) goalKeeper(ctx context.Context, id domain.SessionID) (ports.ChatGoalKeeper, func(), error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return nil, nil, err
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	keeper, ok := controller.conv.(ports.ChatGoalKeeper)
	if !ok {
		release()
		return nil, nil, ErrGoalsUnsupported
	}
	return keeper, release, nil
}

func goalError(id domain.SessionID, action string, err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, ports.ErrChatGoalsUnsupported):
		return errors.Join(ErrGoalsUnsupported, err)
	default:
		return chatflow.Classify(errors.Errorf("%s goal for %s: %w", action, id, err))
	}
}
