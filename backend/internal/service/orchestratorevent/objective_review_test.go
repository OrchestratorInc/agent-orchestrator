package orchestratorevent

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// objectiveRig has an orchestrator that works toward "Review PRs".
type objectiveRig struct {
	*flow
	reviews *ObjectiveReviews
	notes   []string
	keys    map[string]bool
	refuse  error
	asks    bool
	// sent is what became of the last note.
	sent domain.OpeningQuestion
}

func newObjectiveRig(t *testing.T) *objectiveRig {
	r := &objectiveRig{flow: newFlow(t), keys: map[string]bool{}, sent: domain.OpeningQuestion{Sent: true}}
	r.editConfig(func(c *domain.ProjectConfig) {
		c.Identity = &domain.OrchestratorIdentity{SetUp: true, Objective: "Review PRs", ObjectiveRules: "- review"}
	})
	r.reviews = NewObjectiveReviews(ObjectiveReviewDeps{Store: r.store, Send: func(_ context.Context, _ domain.ProjectID, _ domain.SessionID, text, key string) error {
		if r.refuse != nil {
			return r.refuse
		}
		if !r.keys[key] {
			r.keys[key], r.notes = true, append(r.notes, text)
		}
		return nil
	}, Sent: func(context.Context, domain.ProjectID, domain.SessionID, string) (domain.OpeningQuestion, error) {
		return r.sent, nil
	}, AsksBetweenTurns: func(domain.SessionID) bool { return r.asks }})
	return r
}

func (r *objectiveRig) objective(text string) {
	r.t.Helper()
	if _, err := r.store.SetProjectIdentity(r.ctx, "proj", domain.OrchestratorIdentityEdit{Objective: &text}); err != nil {
		r.t.Fatal(err)
	}
}

func (r *objectiveRig) state(state domain.ActivityState) {
	r.t.Helper()
	rec, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		r.t.Fatal(err)
	}
	rec.Activity.State = state
	if err := r.store.UpdateSession(r.ctx, rec); err != nil {
		r.t.Fatal(err)
	}
}

// tick looks at the objectives some time after now, as the health loop does, and checks how many notes went out so far.
func (r *objectiveRig) tick(after time.Duration, want int, when string) {
	r.t.Helper()
	projects, err := r.store.ListProjects(r.ctx)
	if err != nil {
		r.t.Fatal(err)
	}
	sessions, err := r.store.ListAllSessions(r.ctx)
	if err != nil {
		r.t.Fatal(err)
	}
	if err := r.reviews.HealthTick(r.ctx, projects, sessions, time.Now().Add(after)); err != nil {
		r.t.Fatal(err)
	}
	if len(r.notes) != want {
		r.t.Fatalf("%s: %d notes, want %d: %q", when, len(r.notes), want, r.notes)
	}
}

func (r *objectiveRig) lastNoteSays(parts ...string) {
	r.t.Helper()
	for _, part := range parts {
		if last := r.notes[len(r.notes)-1]; !strings.Contains(last, part) {
			r.t.Fatalf("note is missing %q:\n%s", part, last)
		}
	}
}

func TestAnIdleOrchestratorHearsOfSeveralQuickEditsOnce(t *testing.T) {
	r := newObjectiveRig(t)
	r.tick(time.Hour, 0, "nothing changed")
	r.objective("Merge")
	r.objective("Merge green")
	r.objective("Merge green PRs")
	r.tick(0, 0, "still being edited")
	if due := r.reviews.NextDue(); due.IsZero() || time.Until(due) > ObjectiveSettle {
		t.Fatalf("looks again at %v, want once the edits settled", due)
	}
	r.tick(ObjectiveSettle, 1, "settled")
	r.lastNoteSays("It was: Review PRs", "It is now: Merge green PRs", "--rules")
	r.tick(time.Hour, 1, "told already")
	r.objective("")
	r.tick(time.Hour, 1, "cleared")
}

func TestABusyOrchestratorHearsOfItOnceItsTurnEnds(t *testing.T) {
	r := newObjectiveRig(t)
	r.state(domain.ActivityActive)
	r.objective("Merge green PRs")
	r.tick(time.Hour, 0, "in a turn")
	r.objective("Merge green PRs daily")
	r.state(domain.ActivityIdle)
	r.tick(time.Hour, 1, "the turn ended")
	r.lastNoteSays("It is now: Merge green PRs daily")
	// Another edit, while it works on that note.
	r.state(domain.ActivityActive)
	r.objective("Cut costs")
	r.tick(time.Hour, 1, "working on the note")
	r.state(domain.ActivityIdle)
	r.tick(time.Hour, 2, "the second change")
	r.lastNoteSays("It was: Merge green PRs daily", "It is now: Cut costs")
	// Its turn stands still at a question, then ends with the question open.
	r.state(domain.ActivityWaitingInput)
	r.objective("Ship")
	r.tick(time.Hour, 2, "asking in its turn")
	r.asks = true
	r.tick(time.Hour, 3, "the turn ended, the question is open")
}

func TestAPausedOrStoppedOrchestratorHearsOfItWhenItIsBack(t *testing.T) {
	r := newObjectiveRig(t)
	r.setPaused(true)
	r.objective("Merge green PRs")
	r.tick(time.Hour, 0, "paused")
	r.setPaused(false)
	r.state(domain.ActivityExited)
	r.tick(time.Hour, 0, "stopped")
	r.state(domain.ActivityIdle)
	r.refuse = errors.New("chat is starting")
	r.tick(time.Minute, 0, "starting")
	if r.reviews.NextDue().IsZero() {
		t.Fatal("a note that could not be sent is not tried again soon")
	}
	r.refuse = nil
	r.tick(time.Hour, 1, "back")
}

func TestAnUndoneChangeIsNotTold(t *testing.T) {
	r := newObjectiveRig(t)
	r.objective("Merge green PRs")
	r.objective("Review PRs")
	r.tick(time.Hour, 0, "back to what it knew")
}

func TestANoteWhoseTurnFailedIsTriedAgainLater(t *testing.T) {
	r := newObjectiveRig(t)
	r.objective("Merge green PRs")
	r.refuse = domain.ErrNoteTurnFailed
	r.tick(time.Minute, 0, "its turn failed")
	r.refuse = nil
	r.tick(2*time.Minute, 0, "right after")
	r.tick(time.Minute+objectiveFailedRetry, 1, "later")
	r.objective("Cut costs")
	r.refuse = domain.ErrNoteTurnFailed
	r.tick(time.Hour, 1, "its turn failed again")
	r.refuse = nil
	r.objective("Cut cloud costs")
	r.tick(time.Hour, 2, "a newer edit")
}

func TestANoteWhoseTurnFailsLaterIsSentAgain(t *testing.T) {
	r := newObjectiveRig(t)
	r.sent = domain.OpeningQuestion{Sent: true, Running: true}
	r.objective("Merge green PRs")
	r.tick(time.Minute, 1, "sent")
	r.tick(2*time.Minute, 1, "its turn runs")
	r.keys = map[string]bool{}
	r.sent = domain.OpeningQuestion{Lost: true}
	r.tick(3*time.Minute, 1, "its turn failed")
	r.tick(4*time.Minute, 1, "right after")
	r.tick(3*time.Minute+objectiveFailedRetry, 2, "later")
	r.lastNoteSays("It was: Review PRs", "It is now: Merge green PRs")
	// It fails again, so the next wait is longer.
	r.keys = map[string]bool{}
	r.tick(20*time.Minute, 2, "its turn failed again")
	r.tick(20*time.Minute+objectiveFailedRetry, 2, "after the first wait")
	r.sent = domain.OpeningQuestion{Sent: true}
	r.tick(20*time.Minute+2*objectiveFailedRetry, 3, "after twice that")
	r.tick(2*time.Hour, 3, "its turn ended well")
	r.sent = domain.OpeningQuestion{Lost: true}
	r.tick(24*time.Hour, 3, "nothing left to tell")
}
