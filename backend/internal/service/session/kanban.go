package session

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

func deriveKanbanPresentation(
	rec domain.SessionRecord,
	prs []domain.PRFacts,
	runs []domain.CurrentHeadReviewRun,
	interrupted bool,
	onlySubagentsActive bool,
	claims domain.ReportClaims,
	usageLimitResumesAt time.Time,
	now time.Time,
	signalCapable bool,
) contract.KanbanPresentation {
	facts := toContractKanbanSessionFacts(rec, interrupted, onlySubagentsActive, claims, signalCapable)
	facts.UsageLimitResumesAt = usageLimitResumesAt
	return contract.DeriveKanbanPresentation(
		facts,
		toContractKanbanPRFacts(prs, runs),
		now,
		noSignalGrace,
	)
}

// toContractKanbanSessionFacts reads rec.OutputType, the persisted column
// lifecycle.Manager.ReconcileSessionOutputType maintains, as the source of
// truth for artifact-output placement rather than re-scanning the artifact
// directory on every Kanban derivation.
func toContractKanbanSessionFacts(rec domain.SessionRecord, interrupted, onlySubagentsActive bool, claims domain.ReportClaims, signalCapable bool) contract.KanbanSessionFacts {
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
		// The agent's reports say what it left a person: its newest claim, and
		// its newest question or stuck report, which holds the session for a
		// person until the agent moves past it.
		LastReport: kanbanReport(claims.Latest),
		LastHold:   kanbanHold(claims),
	}
}

func kanbanHold(claims domain.ReportClaims) contract.KanbanReport {
	hold := kanbanReport(claims.Hold)
	hold.Answered = claims.Answered
	return hold
}

func kanbanReport(r domain.ReportRecord) contract.KanbanReport {
	return contract.KanbanReport{State: contract.ReportState(r.State), Note: r.Note, At: r.CreatedAt,
		Audience: contract.ReportAudience(r.Audience), AskedSession: string(r.AudienceSessionID), EscalatedAt: r.EscalatedAt}
}

// prSettledAt is when a merged or closed PR reached that state; zero while it
// is open.
func prSettledAt(pr domain.PRFacts) time.Time {
	if !pr.Merged && !pr.Closed {
		return time.Time{}
	}
	return pr.StateChangedAt
}

func toContractKanbanPRFacts(prs []domain.PRFacts, runs []domain.CurrentHeadReviewRun) []contract.KanbanPRFacts {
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
			CIChangedAt:  pr.CIChangedAt,
			Review:       pr.Review,
			Mergeability: pr.Mergeability,
			// Bots' threads count too; ReviewComments covers legacy rows with
			// no thread record.
			UnresolvedThreads:   pr.UnresolvedThreads || pr.ReviewComments,
			ThreadsAnswered:     pr.ThreadsAnswered,
			FollowUpDueAt:       pr.FollowUp.DueAt,
			FollowUpReminders:   pr.FollowUp.Reminders,
			FollowUpStartsAgent: pr.FollowUp.StartsAgent,
			BaseFailure: contract.KanbanBaseFailure{
				Branch:  pr.FollowUp.BaseFailure.Branch,
				Check:   pr.FollowUp.BaseFailure.Check,
				Test:    pr.FollowUp.BaseFailure.Test,
				FixPR:   pr.FollowUp.BaseFailure.FixPR,
				Pending: pr.FollowUp.BaseFailure.Pending,
			},
			WaitingOn:          kanbanDependencies(pr.FollowUp.WaitingOn),
			ParentSettling:     contract.KanbanParentSettling{Number: pr.FollowUp.ParentSettling.Number, Reason: pr.FollowUp.ParentSettling.Reason},
			Blocks:             kanbanPRRefs(pr.FollowUp.Blocks),
			FollowUpsExhausted: pr.FollowUpsExhausted,
			HasChecks:          pr.HasChecks,
			UpdatedAt:          pr.UpdatedAt,
			SettledAt:          prSettledAt(pr),
			ReviewRun:          byPR[pr.URL],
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

func kanbanDependencies(deps []domain.PRDependency) []contract.KanbanDependency {
	out := make([]contract.KanbanDependency, len(deps))
	for i, d := range deps {
		out[i] = contract.KanbanDependency{Number: d.Number, URL: d.URL, Session: string(d.SessionID), Blocker: d.Blocker}
	}
	return out
}

func kanbanPRRefs(refs []domain.PRRef) []contract.KanbanPRRef {
	out := make([]contract.KanbanPRRef, len(refs))
	for i, r := range refs {
		out[i] = contract.KanbanPRRef{Number: r.Number, URL: r.URL}
	}
	return out
}
