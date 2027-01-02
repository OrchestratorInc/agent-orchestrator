package session

import (
	"cmp"
	"slices"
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
	declared, blocking []domain.PRBlockLink,
	now time.Time,
	signalCapable bool,
) contract.KanbanPresentation {
	facts := toContractKanbanSessionFacts(rec, interrupted, onlySubagentsActive, claims, signalCapable)
	for _, link := range declared {
		facts.WaitingOn = append(facts.WaitingOn, contract.KanbanDependency{Number: link.Number, URL: link.URL, Session: string(link.Session)})
	}
	for _, link := range blocking {
		facts.Blocks = append(facts.Blocks, contract.KanbanPRRef{Session: string(link.Session)})
	}
	return contract.DeriveKanbanPresentation(
		facts,
		withoutOwner(toContractKanbanPRFacts(prs, runs), string(rec.ID)),
		now,
		noSignalGrace,
	)
}

// sessionBlockers reads what the session waits on and what waits on it: from
// its open PRs, the PRs they wait on to merge and the PRs waiting on them; and
// the PRs and sessions it declared it waits on (declared), and the sessions
// that declared they wait on it or its PRs (blocking). A merged or closed PR
// waits on nothing and blocks nothing. Each PR or session is listed once, PRs
// in number order before sessions, and the session's own PRs never are: a PR
// stacked on a sibling of the same session is no relation between sessions.
// fixURL is the page of the open PR that fixes pr's base failure, if any.
func fixURL(pr domain.PRFacts) string {
	if n := pr.FollowUp.BaseFailure.FixPR; n > 0 {
		return domain.SiblingPRURL(pr.URL, n)
	}
	return ""
}

// sessionBaseFailure is the base failure holding one of the session's open
// PRs, the lowest-numbered: a failure the base's head still has, not one its
// head is still running the check on.
func sessionBaseFailure(prs []domain.PRFacts) *domain.BaseCIFailure {
	var out *domain.BaseCIFailure
	for _, pr := range prs {
		f := pr.FollowUp.BaseFailure
		if pr.Merged || pr.Closed || pr.CI != domain.CIFailing || f.Branch == "" || f.Pending || out != nil && out.PR < pr.Number {
			continue
		}
		out = &domain.BaseCIFailure{PR: pr.Number, Repo: pr.Host + "/" + pr.Repo, Branch: f.Branch, BaseHead: f.BaseHead,
			Check: f.Check, URL: f.URL, FixPR: f.FixPR, FixURL: fixURL(pr), FixSession: f.FixSession}
	}
	return out
}

func sessionBlockers(self domain.SessionID, prs []domain.PRFacts, declared, blocking []domain.PRBlockLink) (blockedBy, blocks []domain.PRBlockLink) {
	own := make(map[string]bool, len(prs))
	for _, pr := range prs {
		own[pr.URL] = true
	}
	add := func(list []domain.PRBlockLink, link domain.PRBlockLink) []domain.PRBlockLink {
		isPR := link.Number > 0 && link.URL != ""
		if !isPR && link.Session == "" || own[link.URL] || link.Session == self ||
			slices.ContainsFunc(list, func(l domain.PRBlockLink) bool {
				// A session already named by its PR, or a PR named twice.
				return isPR && l.URL == link.URL || !isPR && l.Session == link.Session
			}) {
			return list
		}
		return append(list, link)
	}
	for _, pr := range prs {
		if pr.Merged || pr.Closed {
			continue
		}
		for _, dep := range pr.FollowUp.WaitingOn {
			blockedBy = add(blockedBy, domain.PRBlockLink{Number: dep.Number, URL: dep.URL, Session: dep.SessionID})
		}
		if pr.StackParent > 0 {
			blockedBy = add(blockedBy, domain.PRBlockLink{Number: pr.StackParent,
				URL: cmp.Or(pr.StackParentURL, domain.SiblingPRURL(pr.URL, pr.StackParent)), Session: pr.StackParentSession})
		}
		if p := pr.FollowUp.ParentSettling; p.Number > 0 {
			blockedBy = add(blockedBy, domain.PRBlockLink{Number: p.Number, URL: cmp.Or(p.URL, domain.SiblingPRURL(pr.URL, p.Number)), Session: p.SessionID})
		}
		// A pending base failure's FixPR is the merged PR the base's head is,
		// which waits on nothing.
		if f := pr.FollowUp.BaseFailure; f.FixPR > 0 && !f.Pending {
			blockedBy = add(blockedBy, domain.PRBlockLink{Number: f.FixPR, URL: fixURL(pr), Session: f.FixSession})
		}
		for _, ref := range pr.FollowUp.Blocks {
			blocks = add(blocks, domain.PRBlockLink(ref))
		}
	}
	for _, link := range declared {
		blockedBy = add(blockedBy, link)
	}
	for _, link := range blocking {
		blocks = add(blocks, link)
	}
	// PRs in number order, then sessions by id.
	sessionOnly := func(l domain.PRBlockLink) int {
		if l.Number == 0 {
			return 1
		}
		return 0
	}
	byNumber := func(a, b domain.PRBlockLink) int {
		return cmp.Or(cmp.Compare(sessionOnly(a), sessionOnly(b)), cmp.Compare(a.Number, b.Number), cmp.Compare(a.Session, b.Session))
	}
	slices.SortStableFunc(blockedBy, byNumber)
	slices.SortStableFunc(blocks, byNumber)
	return blockedBy, blocks
}

// withoutOwner drops self as the owner of a PR the card waits on: a card
// names, and links, only other sessions.
func withoutOwner(prs []contract.KanbanPRFacts, self string) []contract.KanbanPRFacts {
	for i := range prs {
		if prs[i].StackParentSession == self {
			prs[i].StackParentSession = ""
		}
		if prs[i].ParentSettling.Session == self {
			prs[i].ParentSettling.Session = ""
		}
		for j := range prs[i].WaitingOn {
			if prs[i].WaitingOn[j].Session == self {
				prs[i].WaitingOn[j].Session = ""
			}
		}
	}
	return prs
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
		AutoInjectConflicts: new(rec.AutoInjectConflicts),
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
				Branch:     pr.FollowUp.BaseFailure.Branch,
				Check:      pr.FollowUp.BaseFailure.Check,
				Test:       pr.FollowUp.BaseFailure.Test,
				URL:        pr.FollowUp.BaseFailure.URL,
				FixPR:      pr.FollowUp.BaseFailure.FixPR,
				FixURL:     fixURL(pr),
				Pending:    pr.FollowUp.BaseFailure.Pending,
				FixSession: string(pr.FollowUp.BaseFailure.FixSession),
			},
			WaitingOn: kanbanDependencies(pr.FollowUp.WaitingOn),
			ParentSettling: contract.KanbanParentSettling{Number: pr.FollowUp.ParentSettling.Number, URL: pr.FollowUp.ParentSettling.URL,
				Session: string(pr.FollowUp.ParentSettling.SessionID), Reason: pr.FollowUp.ParentSettling.Reason},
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
			StackParent:        pr.StackParent,
			StackParentURL:     pr.StackParentURL,
			StackParentSession: string(pr.StackParentSession),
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
