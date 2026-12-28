package session

import (
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

func deriveKanbanPresentation(
	rec domain.SessionRecord,
	prs []domain.PRFacts,
	runs []domain.CurrentHeadReviewRun,
	reviewers []domain.ReviewerHarness,
	interrupted bool,
	onlySubagentsActive bool,
	now time.Time,
	signalCapable bool,
) contract.KanbanPresentation {
	return contract.DeriveKanbanPresentation(
		toContractKanbanSessionFacts(rec, interrupted, onlySubagentsActive, signalCapable),
		toContractKanbanPRFacts(prs, runs, reviewers),
		now,
		noSignalGrace,
	)
}

// toContractKanbanSessionFacts reads rec.OutputType, the persisted column
// lifecycle.Manager.ReconcileSessionOutputType maintains, as the source of
// truth for artifact-output placement rather than re-scanning the artifact
// directory on every Kanban derivation.
func toContractKanbanSessionFacts(rec domain.SessionRecord, interrupted, onlySubagentsActive, signalCapable bool) contract.KanbanSessionFacts {
	return contract.KanbanSessionFacts{
		SessionFacts:        toContractSessionFacts(rec, signalCapable),
		Interrupted:         interrupted,
		OnlySubagentsActive: onlySubagentsActive,
		HasArtifactOutput:   rec.OutputType.HasArtifact(),
		AutoReview:          rec.AutoReviewEnabled,
		AutoInjectReview:    rec.AutoInjectReview,
		AutoInjectCI:        rec.AutoInjectCI,
		// Only a person's prompt resumes a done session. LatestInteractionAt
		// also counts messages from other sessions, such as an orchestrator's
		// note after the merge, which must leave the session done.
		HumanPromptAt: rec.Metadata.LatestUserPromptAt,
	}
}

// prSettledAt is when a merged or closed PR reached that state; zero while it
// is open.
func prSettledAt(pr domain.PRFacts) time.Time {
	if !pr.Merged && !pr.Closed {
		return time.Time{}
	}
	return pr.StateChangedAt
}

// toContractKanbanPRFacts takes the reviewers that must each approve, nil when
// a single reviewer applies.
func toContractKanbanPRFacts(prs []domain.PRFacts, runs []domain.CurrentHeadReviewRun, reviewers []domain.ReviewerHarness) []contract.KanbanPRFacts {
	byPR := make(map[string]contract.KanbanReviewRunFacts, len(runs))
	for _, run := range runs {
		facts := byPR[run.PRURL]
		facts.Present = true
		facts.Running = facts.Running || run.Status.IsActive()
		facts.ChangesRequested = facts.ChangesRequested || run.Verdict == domain.VerdictChangesRequested
		facts.Outcome = facts.Outcome || run.Verdict.Valid()
		facts.Failed = facts.Failed || run.Status == domain.ReviewRunFailed
		facts.Cancelled = facts.Cancelled || run.Status == domain.ReviewRunCancelled
		facts.RetryExhausted = facts.RetryExhausted ||
			(run.Status == domain.ReviewRunFailed && (run.AutoRetryBlocked || run.FailedAutoRuns >= domain.AutoReviewFailedRetryLimit))
		byPR[run.PRURL] = facts
	}
	for url, facts := range byPR {
		facts.ApprovalMissing = slices.ContainsFunc(reviewers, func(reviewer domain.ReviewerHarness) bool {
			return !slices.ContainsFunc(runs, func(run domain.CurrentHeadReviewRun) bool {
				return run.PRURL == url && run.Harness == reviewer && run.Verdict == domain.VerdictApproved
			})
		})
		byPR[url] = facts
	}

	out := make([]contract.KanbanPRFacts, len(prs))
	for i, pr := range prs {
		out[i] = contract.KanbanPRFacts{
			URL:          pr.URL,
			Host:         pr.Host,
			Repo:         pr.Repo,
			Number:       pr.Number,
			Draft:        pr.Draft,
			Merged:       pr.Merged,
			Closed:       pr.Closed,
			CI:           pr.CI,
			Review:       pr.Review,
			Mergeability: pr.Mergeability,
			UpdatedAt:    pr.UpdatedAt,
			SettledAt:    prSettledAt(pr),
			ReviewRun:    byPR[pr.URL],
			ExternalReview: contract.KanbanExternalReviewFacts{
				Approved:         pr.ExternalApproved,
				ChangesRequested: pr.ExternalChangesRequested,
				Comments:         pr.ExternalComments,
			},
			StackParent: pr.StackParent,
		}
	}
	return out
}
