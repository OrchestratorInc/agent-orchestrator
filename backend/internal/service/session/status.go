package session

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// noSignalGrace is how long after spawn/restore a session may stay silent
// before its idle reading is downgraded to StatusNoSignal. It covers the
// agent's TUI boot plus the gap to the first activity-bearing hook callback
// (for Codex that is UserPromptSubmit, seconds after the auto-submitted spawn
// prompt — its SessionStart hook fires earlier but carries no activity state);
// past it, a silent session is indistinguishable from one with a broken hook
// pipeline, and the dashboard must not claim a confident "idle".
const noSignalGrace = 90 * time.Second

func deriveStatus(rec domain.SessionRecord, prs []domain.PRFacts, now time.Time, signalCapable bool) domain.SessionStatus {
	status := contract.DeriveStatus(
		toContractSessionFacts(rec, signalCapable),
		toContractPRFacts(prs),
		now,
		noSignalGrace,
	)
	return domain.SessionStatus(status)
}

func deriveSCMStatus(prs []domain.PRFacts) domain.SessionStatus {
	return domain.SessionStatus(contract.DeriveSCMStatus(toContractPRFacts(prs)))
}

// withReviewRunVerdicts reports each PR's review state with AO's own review
// passes folded in: the provider's reviewDecision stays empty on a repo that
// does not require reviews, even after AO reviewed the PR. runs only covers the
// PR's current head, so a verdict on an older commit never applies. A pass can
// add to the provider's decision but not hide it: an approval fills only an
// empty decision, so it cannot clear changes requested or satisfy a review the
// provider still requires.
func withReviewRunVerdicts(prs []domain.PRFacts, runs []domain.CurrentHeadReviewRun) []domain.PRFacts {
	approved := make(map[string]bool, len(runs))
	changesRequested := make(map[string]bool, len(runs))
	for _, run := range runs {
		switch {
		// A same-head pass with no verdict yet keeps an earlier changes
		// request, as clearStaleChangesRequested does.
		case run.Verdict == domain.VerdictChangesRequested || run.LastVerdictChangesRequested:
			changesRequested[run.PRURL] = true
		case run.Verdict == domain.VerdictApproved:
			approved[run.PRURL] = true
		}
	}
	out := make([]domain.PRFacts, len(prs))
	for i, pr := range prs {
		switch {
		case changesRequested[pr.URL]:
			pr.Review = domain.ReviewChangesRequest
		case approved[pr.URL] && (pr.Review == "" || pr.Review == domain.ReviewNone):
			pr.Review = domain.ReviewApproved
		}
		out[i] = pr
	}
	return out
}

func toContractSessionFacts(rec domain.SessionRecord, signalCapable bool) contract.SessionFacts {
	return contract.SessionFacts{
		Activity:       contract.ActivityState(rec.Activity.State),
		LastActivityAt: rec.Activity.LastActivityAt,
		HasSignal:      !rec.FirstSignalAt.IsZero(),
		SignalExpected: signalCapable && rec.Mode != domain.SessionModeChat,
		IsTerminated:   rec.IsTerminated,
	}
}

func toContractPRFacts(prs []domain.PRFacts) []contract.PRFacts {
	facts := make([]contract.PRFacts, len(prs))
	for i, pr := range prs {
		facts[i] = contract.PRFacts{
			URL:            pr.URL,
			Draft:          pr.Draft,
			Merged:         pr.Merged,
			Closed:         pr.Closed,
			CI:             pr.CI,
			Review:         pr.Review,
			Mergeability:   pr.Mergeability,
			ReviewComments: pr.ReviewComments,
			SourceBranch:   pr.SourceBranch,
			TargetBranch:   pr.TargetBranch,
		}
	}
	return facts
}

// GitHub retains CHANGES_REQUESTED after a push. Read the current-head review
// facts before presenting the aggregate decision so an older request becomes
// review_required until a reviewer evaluates the new head. No display status
// is persisted; both single-session and board reads use this derivation.
func clearStaleChangesRequested(prs []domain.PRFacts, runs []domain.CurrentHeadReviewRun) []domain.PRFacts {
	out := append([]domain.PRFacts(nil), prs...)
	for i := range out {
		pr := &out[i]
		if pr.Review != domain.ReviewChangesRequest || pr.HeadSHA == "" || !pr.StaleChangesRequested || pr.ExternalChangesRequested {
			continue
		}
		currentRequest := false
		for _, run := range runs {
			if run.PRURL == pr.URL && (run.Verdict == domain.VerdictChangesRequested || run.LastVerdictChangesRequested) {
				currentRequest = true
				break
			}
		}
		if !currentRequest {
			pr.Review = domain.ReviewRequired
		}
	}
	return out
}
