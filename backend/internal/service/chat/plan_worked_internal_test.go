package chat

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// A turn's final copy of a cross-turn list cannot tell a step it reopened and
// finished again from one it only carried along done. The controller records it
// from the revisions it sees.
func TestMarkWorkedStepsRemembersStepsSeenUnfinished(t *testing.T) {
	c := &Controller{}
	step := func(text string, status domain.PlanStepStatus) domain.ConversationPlanStep {
		return domain.ConversationPlanStep{Text: text, Status: status}
	}
	revise := func(itemID string, steps ...domain.ConversationPlanStep) []domain.ConversationPlanStep {
		plan := &domain.ConversationPlan{SpansTurns: true, Steps: steps}
		c.markWorkedSteps(itemID, plan)
		return plan.Steps
	}

	// Turn 2 carries "Run the tests" in done, reopens it, then finishes it and "Fix lint".
	revise("ao-plan-t2",
		step("Print the file", domain.PlanStepCompleted),
		step("Run the tests", domain.PlanStepInProgress),
		step("Fix lint", domain.PlanStepPending))
	final := revise("ao-plan-t2",
		step("Print the file", domain.PlanStepCompleted),
		step("Run the tests", domain.PlanStepCompleted),
		step("Fix lint", domain.PlanStepCompleted),
		step("Print the file", domain.PlanStepCompleted))

	want := []bool{false, true, true, false}
	for index, step := range final {
		if step.Worked != want[index] {
			t.Errorf("step %d %q worked = %v, want %v", index, step.Text, step.Worked, want[index])
		}
	}

	// Another turn starts from nothing.
	if other := revise("ao-plan-t3", step("Run the tests", domain.PlanStepCompleted)); other[0].Worked {
		t.Errorf("a new turn inherited another turn's worked step")
	}
}

func TestMarkWorkedStepsKeepsOnlyRecentRows(t *testing.T) {
	c := &Controller{}
	for index := 0; index < planWorkedRows+3; index++ {
		c.markWorkedSteps(string(rune('a'+index)), &domain.ConversationPlan{SpansTurns: true})
	}
	if len(c.planWorked) != planWorkedRows || len(c.planWorkedKeys) != planWorkedRows {
		t.Fatalf("kept %d rows (%d keys), want %d", len(c.planWorked), len(c.planWorkedKeys), planWorkedRows)
	}
}
