package autoreview

import (
	"context"
	"strings"
	"testing"
	"time"

	"runtime"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reviewcore "github.com/aoagents/agent-orchestrator/backend/internal/review"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
		store := &fakeStore{
			session: domain.SessionRecord{ID: "s1", ProjectID: "p1", Kind: domain.KindWorker, Harness: domain.AgentHarness("codex"), AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
			project: domain.ProjectRecord{ID: "p1"},
			prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
		}
		_, err := New(store, failingTrigger{}, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "s1")
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("lost cause: %v", err)
		}
		return err
	}()
	stack, ok := err.(interface{ StackTrace() []uintptr })
	if !ok || len(stack.StackTrace()) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stack.StackTrace()).Next()
	if got := frame.Function; !strings.HasSuffix(got, "(*Coordinator).EvaluateSession") {
		t.Fatalf("innermost frame = %q, want (*Coordinator).EvaluateSession", got)
	}
}

type failingTrigger struct{}

func (failingTrigger) TriggerAuto(context.Context, domain.SessionID, domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	return reviewcore.TriggerResult{}, context.DeadlineExceeded
}
