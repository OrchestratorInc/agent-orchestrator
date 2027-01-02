package chat_test

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

// goalConversation is a provider double that can hold a goal.
type goalConversation struct {
	*fakeConversation
	mu        sync.Mutex
	goal      *ports.ChatGoal
	objective string
	budget    *int64
	statuses  []ports.ChatGoalStatus
	cleared   int
	err       error
}

func (c *goalConversation) Goal(context.Context) (*ports.ChatGoal, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return nil, c.err
	}
	return c.goal, nil
}

func (c *goalConversation) StartGoal(_ context.Context, objective string, budget *int64) (ports.ChatGoal, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return ports.ChatGoal{}, c.err
	}
	c.objective, c.budget = objective, budget
	c.goal = &ports.ChatGoal{Objective: objective, Status: ports.ChatGoalActive, TokenBudget: budget}
	return *c.goal, nil
}

func (c *goalConversation) SetGoalStatus(_ context.Context, status ports.ChatGoalStatus) (ports.ChatGoal, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.statuses = append(c.statuses, status)
	if c.goal == nil {
		c.goal = &ports.ChatGoal{}
	}
	c.goal.Status = status
	return *c.goal, nil
}

func (c *goalConversation) ClearGoal(context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cleared++
	c.goal = nil
	return nil
}

func TestStartGoalHandsTheTrimmedObjectiveToTheAgent(t *testing.T) {
	conv := &goalConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, conv)
	budget := int64(2000)

	goal, err := h.svc.StartGoal(context.Background(), testSession, "  Ship the release  ", &budget)
	if err != nil {
		t.Fatalf("StartGoal: %v", err)
	}
	if conv.objective != "Ship the release" || conv.budget == nil || *conv.budget != 2000 {
		t.Fatalf("agent got objective %q budget %v", conv.objective, conv.budget)
	}
	if goal.Status != ports.ChatGoalActive {
		t.Errorf("status = %q, want active", goal.Status)
	}

	read, err := h.svc.Goal(context.Background(), testSession)
	if err != nil || read == nil || read.Objective != "Ship the release" {
		t.Fatalf("Goal = %+v, %v", read, err)
	}
}

func TestStartGoalRefusesBadInputBeforeTheAgent(t *testing.T) {
	conv := &goalConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, conv)
	zero := int64(0)

	if _, err := h.svc.StartGoal(context.Background(), testSession, " ", nil); !errors.Is(err, chatsvc.ErrGoalObjectiveRequired) {
		t.Errorf("blank objective: err = %v", err)
	}
	if _, err := h.svc.StartGoal(context.Background(), testSession, strings.Repeat("é", chatsvc.MaxGoalObjective+1), nil); !errors.Is(err, chatsvc.ErrGoalObjectiveTooLong) {
		t.Errorf("over-long objective: err = %v", err)
	}
	if _, err := h.svc.StartGoal(context.Background(), testSession, "Ship", &zero); !errors.Is(err, chatsvc.ErrGoalBudgetInvalid) {
		t.Errorf("zero budget: err = %v", err)
	}
	if conv.objective != "" {
		t.Fatal("the agent was asked despite bad input")
	}
}

// Only pausing and resuming are the user's. Blocked, limited and complete are
// the agent's verdicts on its own work.
func TestSetGoalStatusAcceptsOnlyPauseAndResume(t *testing.T) {
	conv := &goalConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, conv)

	if _, err := h.svc.SetGoalStatus(context.Background(), testSession, ports.ChatGoalComplete); !errors.Is(err, chatsvc.ErrGoalStatusInvalid) {
		t.Fatalf("complete: err = %v, want ErrGoalStatusInvalid", err)
	}
	if _, err := h.svc.SetGoalStatus(context.Background(), testSession, ports.ChatGoalPaused); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if _, err := h.svc.SetGoalStatus(context.Background(), testSession, ports.ChatGoalActive); err != nil {
		t.Fatalf("resume: %v", err)
	}
	if len(conv.statuses) != 2 || conv.statuses[0] != ports.ChatGoalPaused || conv.statuses[1] != ports.ChatGoalActive {
		t.Fatalf("agent saw statuses %v", conv.statuses)
	}

	if err := h.svc.ClearGoal(context.Background(), testSession); err != nil {
		t.Fatalf("ClearGoal: %v", err)
	}
	if conv.cleared != 1 {
		t.Fatalf("cleared %d times, want 1", conv.cleared)
	}
}

func TestGoalIsUnsupportedForAnAgentWithoutGoals(t *testing.T) {
	h := newHarness(t)

	if _, err := h.svc.Goal(context.Background(), testSession); !errors.Is(err, chatsvc.ErrGoalsUnsupported) {
		t.Errorf("Goal: err = %v, want ErrGoalsUnsupported", err)
	}
	if _, err := h.svc.StartGoal(context.Background(), testSession, "Ship", nil); !errors.Is(err, chatsvc.ErrGoalsUnsupported) {
		t.Errorf("StartGoal: err = %v, want ErrGoalsUnsupported", err)
	}
}

// A Codex build without thread goals answers like an agent without them.
func TestGoalFromAnAgentBuildWithoutGoalsIsUnsupported(t *testing.T) {
	conv := &goalConversation{
		fakeConversation: newFakeConversation(),
		err:              errors.Join(ports.ErrChatGoalsUnsupported, errors.New("method not found")),
	}
	h := newHarnessWithConversation(t, conv)

	if _, err := h.svc.Goal(context.Background(), testSession); !errors.Is(err, chatsvc.ErrGoalsUnsupported) {
		t.Fatalf("err = %v, want ErrGoalsUnsupported", err)
	}
}

// Reading the goal must not wake a hibernated chat just to look at it.
func TestGoalReadDoesNotWakeAStoppedChat(t *testing.T) {
	conv := &goalConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, conv)
	if err := h.svc.Stop(context.Background(), testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}

	if _, err := h.svc.Goal(context.Background(), testSession); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("err = %v, want ErrNoController", err)
	}
}
