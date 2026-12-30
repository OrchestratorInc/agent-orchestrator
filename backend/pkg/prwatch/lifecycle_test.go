package prwatch_test

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch/prwatchtest"
)

func TestSharedLifecycleCases(t *testing.T) {
	for _, c := range prwatchtest.AttachmentCases() {
		t.Run(c.Name, func(t *testing.T) {
			if got := prwatch.AttachNeedsUser(c.Watches, c.Own, c.Instruction, c.Limit); got != c.Want {
				t.Fatalf("got %+v, want %+v", got, c.Want)
			}
		})
	}
	for _, c := range prwatchtest.LifecycleCases() {
		t.Run(c.Name, func(t *testing.T) {
			if got := prwatch.NeedsUserWatchRequired(c.Fixing, c.LastStatus, c.LastSeen); got != c.Required {
				t.Fatalf("got %v, want %v", got, c.Required)
			}
		})
	}
	for _, c := range prwatchtest.FoldCases() {
		t.Run(c.Name, func(t *testing.T) {
			if got := prwatch.FoldNeedsUser(c.Event, c.Own, c.Handled, c.Closed); got != c.Fold {
				t.Fatalf("got %v, want %v", got, c.Fold)
			}
		})
	}
	for _, c := range prwatchtest.CapacityCases() {
		t.Run(c.Name, func(t *testing.T) {
			if got := prwatch.FollowsWorkerPR(c.Event, c.Own, c.Seen); got != c.Follows {
				t.Fatalf("got %v, want %v", got, c.Follows)
			}
		})
	}
}
