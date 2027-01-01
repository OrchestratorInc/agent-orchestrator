package orchestratorevent

import (
	"context"
	"log/slog"
	"strconv"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

const (
	// ObjectiveSettle is how long an objective must stay as it is before its orchestrator hears of it, so several quick
	// edits are told once.
	ObjectiveSettle = 10 * time.Second
	// objectiveRetry is the wait after a note that could not be sent, such as while the chat restarts. After
	// objectiveRetryFor it waits for the next regular pass.
	objectiveRetry    = 5 * time.Second
	objectiveRetryFor = 2 * time.Minute
	// objectiveFailedRetry is the wait after a note whose turn failed, each of which the user sees in the chat.
	objectiveFailedRetry = 10 * time.Minute
)

// ObjectiveReviewDeps are what ObjectiveReviews works with.
type ObjectiveReviewDeps struct {
	Store interface {
		ObjectiveReviewTold(ctx context.Context, id, objective string) error
	}
	// Send delivers the note. A retry with the same key must not ask twice.
	Send func(ctx context.Context, project domain.ProjectID, orchestrator domain.SessionID, text, key string) error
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
		review := identity.PendingObjectiveReview()
		if review == nil || project.Config.Paused {
			continue
		}
		orchestrator, ok := o.freeOrchestrator(sessions, domain.ProjectID(project.ID))
		if !ok {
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
		if err := o.d.Send(ctx, domain.ProjectID(project.ID), orchestrator, text, strconv.FormatInt(review.At.UnixNano(), 10)); err != nil {
			o.d.Logger.Info("orchestrator could not be told of its changed objective yet", "projectID", project.ID, "error", err)
			if errors.Is(err, domain.ErrNoteTurnFailed) {
				o.failed[project.ID] = failedReview{of: review.At, again: now.Add(objectiveFailedRetry)}
			} else if now.Sub(review.At) < objectiveRetryFor {
				o.lookAgain(now.Add(objectiveRetry))
			}
			continue
		}
		delete(o.failed, project.ID)
		// An edit may have landed while it was being told.
		o.lookAgain(now.Add(ObjectiveSettle))
		if err := o.d.Store.ObjectiveReviewTold(ctx, project.ID, identity.Objective); err != nil {
			errs = append(errs, errors.Errorf("project %s objective: %w", project.ID, err))
		}
	}
	return errors.Join(errs...)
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
