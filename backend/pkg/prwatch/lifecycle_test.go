package prwatch_test

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch/prwatchtest"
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
			if got := prwatch.NeedsUserWatchRequired(c.PR); got != c.Required {
				t.Fatalf("got %v, want %v", got, c.Required)
			}
		})
	}
	for _, event := range append(prwatch.NeedsUserSteps(), prwatch.PRWatchNeedsUser, prwatch.PRWatchClosed) {
		if got := prwatch.FoldNeedsUser(event, true, true, false); got != (event != prwatch.PRWatchNeedsUser && event != prwatch.PRWatchClosed) {
			t.Fatalf("fold %s = %v", event, got)
		}
		if prwatch.FoldNeedsUser(event, false, true, false) || prwatch.FoldNeedsUser(event, true, false, false) || prwatch.FoldNeedsUser(event, true, true, true) {
			t.Fatalf("fold %s outside worker", event)
		}
	}
}
