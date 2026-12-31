package push

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakePullRequests map[string]domain.PullRequest

func (f fakePullRequests) GetPR(_ context.Context, url string) (domain.PullRequest, bool, error) {
	pr, ok := f[url]
	return pr, ok, nil
}

func TestWordingSaysWhatHappenedFirst(t *testing.T) {
	const pr = "https://github.com/acme/app/pull/8804"
	const title = "feat(app): new header"
	prs := fakePullRequests{pr: {Number: 8804, Title: "feat(app):\nnew header"}}
	juno := &orchestratorOwner{Orchestrator: Orchestrator{Name: "Juno"}, sessionID: "orch"}
	long := strings.Repeat("Look into this pull request ", 4)
	for name, tc := range map[string]struct {
		rec   domain.NotificationRecord
		alone wording
		juno  string
	}{
		"ready to merge": {
			domain.NotificationRecord{Type: domain.NotificationReadyToMerge, PRURL: pr, Title: "feat · PR #8804", Body: "PR from session x"},
			wording{"PR #8804 is ready to merge", title}, "PR #8804 is ready to merge\n" + title,
		},
		"merged": {
			domain.NotificationRecord{Type: domain.NotificationPRMerged, PRURL: pr},
			wording{"PR #8804 merged", title}, "PR #8804 merged\n" + title,
		},
		"closed": {
			domain.NotificationRecord{Type: domain.NotificationPRClosedUnmerged, PRURL: pr},
			wording{"PR #8804 closed without merging", title}, "PR #8804 closed without merging\n" + title,
		},
		"passed review": {
			domain.NotificationRecord{Type: domain.NotificationReviewCompleted, PRURL: pr},
			wording{"PR #8804 passed review", title}, "PR #8804 passed review\n" + title,
		},
		"needs changes": {
			domain.NotificationRecord{Type: domain.NotificationReviewChangesRequested, PRURL: pr},
			wording{"PR #8804 needs changes", title}, "PR #8804 needs changes\n" + title,
		},
		"an untracked PR": {
			domain.NotificationRecord{Type: domain.NotificationPRMerged, PRURL: "https://github.com/acme/app/pull/9"},
			wording{"PR #9 merged", ""}, "PR #9 merged",
		},
		"a question": {
			domain.NotificationRecord{Type: domain.NotificationNeedsInput, Title: long + "needs your input", Body: "Which?"},
			wording{"Needs your input", "Look into this pull request Look into th…\nWhich?"},
			"Look into this pull request Look into th… needs your input\nWhich?",
		},
		"a command to approve": {
			domain.NotificationRecord{Type: domain.NotificationNeedsInput, Title: "Fix login needs your input", Ask: domain.NotificationAsk{Title: "Allow this command?", Text: "npm test", OneLine: true}},
			wording{"Allow this command?", "npm test\nFix login"}, "npm test\nAllow this command?\nFix login",
		},
		"an unknown question": {
			domain.NotificationRecord{Type: domain.NotificationNeedsInput, Title: "Fix login needs your input", Body: domain.NeedsInputBody},
			wording{"Needs your input", "Fix login"}, "Fix login needs your input",
		},
		"a reply": {
			domain.NotificationRecord{Type: domain.NotificationTurnFinished, Title: "Fix login replied", Body: "Done."},
			wording{"Fix login", "Done."}, "Fix login replied\nDone.",
		},
		"the orchestrator's question": {
			domain.NotificationRecord{Type: domain.NotificationOrchestratorMessage, SessionID: "orch", Title: "Juno needs your input", Body: "Ship it?"},
			wording{"Juno needs your input", "Ship it?"}, "Needs your input\nShip it?",
		},
		"the orchestrator's routine": {
			domain.NotificationRecord{Type: domain.NotificationOrchestratorMessage, SessionID: "orch", Title: "Juno · Morning check", Body: "All green."},
			wording{"Juno · Morning check", "All green."}, "Morning check\nAll green.",
		},
		"the orchestrator's reply": {
			domain.NotificationRecord{Type: domain.NotificationTurnFinished, SessionID: "orch", Title: "Juno replied", Body: "Done."},
			wording{"Juno", "Done."}, "Done.",
		},
	} {
		if got := wordingFor(context.Background(), prs, tc.rec, nil); got != tc.alone {
			t.Errorf("%s: %+v, want %+v", name, got, tc.alone)
		}
		if got := wordingFor(context.Background(), prs, tc.rec, juno); got != (wording{"Juno", tc.juno}) {
			t.Errorf("%s from Juno: %+v, want %q", name, got, tc.juno)
		}
	}
}
