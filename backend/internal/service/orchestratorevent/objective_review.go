package orchestratorevent

import (
	"context"
	"log/slog"
	"strconv"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

const (
	// ObjectiveSettle is how long an objective must stay as it is before its orchestrator hears of it, so several quick
	// edits are told once.
	ObjectiveSettle = 10 * time.Second
	// objectiveRetry is the wait after a note that could not be sent, such as while the chat restarts. After
	// objectiveRetryFor it waits for the next regular pass.
	objectiveRetry    = 5 * time.Second
	objectiveRetryFor = 2 * time.Minute
	// objectiveFailedRetry is the wait after a note whose turn failed, each of which the user sees in the chat. It doubles
	// with every further failure, up to objectiveFailedRetryMax.
	objectiveFailedRetry    = 10 * time.Minute
	objectiveFailedRetryMax = 4 * time.Hour
)

// ObjectiveReviewDeps are what ObjectiveReviews works with.
type ObjectiveReviewDeps struct {
	Store interface {
		ObjectiveReviewTold(ctx context.Context, id, objective string, at time.Time) error
		ObjectiveReviewSettled(ctx context.Context, id string, at time.Time, failed bool) error
	}
	// Send delivers the note. A retry with the same key must not ask twice.
	Send func(ctx context.Context, project domain.ProjectID, orchestrator domain.SessionID, text, key string) error
	// Sent tells what became of a note that was sent: agents may report only later that its turn failed.
	Sent func(ctx context.Context, project domain.ProjectID, orchestrator domain.SessionID, key string) (domain.OpeningQuestion, error)
	// AsksBetweenTurns reports a chat whose turn ended with a question the user has not answered. Optional.
	AsksBetweenTurns func(domain.SessionID) bool
	Logger           *slog.Logger
}

// ObjectiveReviews tells each orchestrator whose objective the user changed to look at how it works again. The change
// stays stored until then, so a paused, stopped or not yet started one hears of it when it is back.
type ObjectiveReviews struct {
	d    ObjectiveReviewDeps
	next time.Time
	// failed is when each project's note whose turn failed is tried again.
	failed map[string]failedReview
}

type failedReview struct {
	of, again time.Time
	wait      time.Duration
}

// NewObjectiveReviews constructs ObjectiveReviews.
func NewObjectiveReviews(d ObjectiveReviewDeps) *ObjectiveReviews {
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	return &ObjectiveReviews{d: d, failed: map[string]failedReview{}}
}

// NextDue is when a changed objective has settled or a failed note is tried again, or zero.
func (o *ObjectiveReviews) NextDue() time.Time {
	return o.next
}

// HealthTick sends the note to each idle orchestrator whose changed objective has settled. A busy one gets it once its
// turn ends.
func (o *ObjectiveReviews) HealthTick(ctx context.Context, projects []domain.ProjectRecord, sessions []domain.SessionRecord, now time.Time) error {
	o.next = time.Time{}
	var errs []error
	for _, project := range projects {
		identity := project.Config.Identity
		if identity == nil || identity.ObjectiveReview == nil || project.Config.Paused {
			continue
		}
		orchestrator, ok := o.freeOrchestrator(sessions, domain.ProjectID(project.ID))
		if !ok {
			continue
		}
		if identity.ObjectiveReview.Told {
			if err := o.settle(ctx, project.ID, orchestrator, identity.ObjectiveReview.At, now); err != nil {
				errs = append(errs, errors.Errorf("project %s objective note: %w", project.ID, err))
			}
			continue
		}
		review := identity.PendingObjectiveReview()
		if review == nil {
			continue
		}
		if due := review.At.Add(ObjectiveSettle); due.After(now) {
			o.lookAgain(due)
			continue
		}
		if failed := o.failed[project.ID]; failed.of.Equal(review.At) && failed.again.After(now) {
			o.lookAgain(failed.again)
			continue
		}
		text := orchestratorv2.ObjectiveReview(orchestratorv2.ObjectiveReviewInput{
			ID: project.ID, Objective: identity.Objective, Was: review.From,
			Ready: identity.ObjectiveRules != "" && identity.ObjectiveRulesFor == "",
		})
		if err := o.d.Send(ctx, domain.ProjectID(project.ID), orchestrator, text, objectiveReviewKey(review.At)); err != nil {
			o.d.Logger.Info("orchestrator could not be told of its changed objective yet", "projectID", project.ID, "error", err)
			if errors.Is(err, domain.ErrNoteTurnFailed) {
				o.noteFailed(project.ID, review.At, now)
			} else if now.Sub(review.At) < objectiveRetryFor {
				o.lookAgain(now.Add(objectiveRetry))
			}
			continue
		}
		// An edit may have landed while it was being told.
		o.lookAgain(now.Add(ObjectiveSettle))
		if err := o.d.Store.ObjectiveReviewTold(ctx, project.ID, identity.Objective, review.At); err != nil {
			errs = append(errs, errors.Errorf("project %s objective: %w", project.ID, err))
		}
	}
	return errors.Join(errs...)
}

// settle ends the wait for a sent note once its turn is over, or has it sent again when that failed.
func (o *ObjectiveReviews) settle(ctx context.Context, project string, orchestrator domain.SessionID, at, now time.Time) error {
	note, err := o.d.Sent(ctx, domain.ProjectID(project), orchestrator, objectiveReviewKey(at))
	if err != nil || note.Running {
		return err
	}
	failed := note.Lost && !note.Sent
	if err := o.d.Store.ObjectiveReviewSettled(ctx, project, at, failed); err != nil {
		return err
	}
	if failed {
		o.noteFailed(project, at, now)
	} else {
		delete(o.failed, project)
	}
	return nil
}

func (o *ObjectiveReviews) noteFailed(project string, at, now time.Time) {
	wait := objectiveFailedRetry
	if before := o.failed[project]; before.of.Equal(at) {
		wait = min(2*before.wait, objectiveFailedRetryMax)
	}
	o.failed[project] = failedReview{of: at, again: now.Add(wait), wait: wait}
	o.lookAgain(now.Add(wait))
}

func objectiveReviewKey(at time.Time) string {
	return strconv.FormatInt(at.UnixNano(), 10)
}

func (o *ObjectiveReviews) lookAgain(at time.Time) {
	if o.next.IsZero() || at.Before(o.next) {
		o.next = at
	}
}

// freeOrchestrator is a project's newest live orchestrator chat, when it is not in a turn.
func (o *ObjectiveReviews) freeOrchestrator(sessions []domain.SessionRecord, project domain.ProjectID) (domain.SessionID, bool) {
	var newest domain.SessionRecord
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && rec.ProjectID == project && !rec.IsTerminated && rec.Activity.State != domain.ActivityExited &&
			domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat && (newest.ID == "" || rec.CreatedAt.After(newest.CreatedAt)) {
			newest = rec
		}
	}
	switch newest.Activity.State {
	case domain.ActivityIdle:
		return newest.ID, newest.ID != ""
	case domain.ActivityWaitingInput:
		return newest.ID, o.d.AsksBetweenTurns != nil && o.d.AsksBetweenTurns(newest.ID)
	}
	return "", false
}
