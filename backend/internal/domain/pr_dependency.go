package domain

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// NextStepLink is something a card's next step names: a PR, by "#N" and URL,
// or a session, by its id.
type NextStepLink = contract.KanbanLink

// PRDependency is an unmerged PR another PR waits on: its number and URL,
// the session that owns it (empty when none), and what it is waiting on
// itself, in words ("it needs your approval"). A session declared as a
// blocker (ao session set-blockers) has no number or URL, only SessionID.
type PRDependency struct {
	Number    int
	URL       string
	SessionID SessionID
	Blocker   string
}

// PRRef names one PR, and the session that owns it when one does. With no
// number it names that session alone: one with no PR yet that declared a
// blocker.
type PRRef struct {
	Number  int
	URL     string
	Session SessionID
}

// PRBlockLink is the other end of a blocking relation between sessions: a PR,
// by number and URL, with the session that owns it when known; or a session
// alone (no number or URL), declared as a blocker by ao session set-blockers,
// or one with no PR waiting on this session.
// BaseCIFailure is a check failing on a PR's base branch's head that the PR
// fails too: the base's to fix. PRs held by the same failure share Repo,
// Branch, Check and BaseHead.
type BaseCIFailure struct {
	PR         int       `json:"pr" description:"Number of the session's PR it holds."`
	Repo       string    `json:"repo" description:"host/owner/repo of that PR."`
	Branch     string    `json:"branch" description:"The base branch that fails."`
	BaseHead   string    `json:"baseHead" description:"The base branch's head commit the check fails on."`
	Check      string    `json:"check" description:"The failing check's name."`
	URL        string    `json:"url,omitempty" description:"The page of the base's failing run, when known."`
	FixPR      int       `json:"fixPr,omitempty" description:"The open PR that fixes it, when one is known."`
	FixURL     string    `json:"fixUrl,omitempty" description:"FixPR's page."`
	FixSession SessionID `json:"fixSession,omitempty" description:"The session that owns FixPR, when one does."`
}

type PRBlockLink struct {
	Number  int       `json:"number"`
	URL     string    `json:"url"`
	Session SessionID `json:"session,omitempty"`
}

// prList is "#1", "#1, #2 and #3", or "#10010 (and so #10009) and #10011":
// the numbers a dependency phrase names, ending where prose starts.
const prList = `#\d+(?:\s*\([^)\n]*\))?(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)#\d+(?:\s*\([^)\n]*\))?)*`

// dependsOn is how a PR body names the PRs it waits on: "Depends on #N".
// Agents declare theirs with ao session set-blockers; their report prose is
// not read for it.
var (
	dependsOn = regexp.MustCompile(`(?i)\bdepends\s+on\s+(` + prList + `)`)
	prNumber  = regexp.MustCompile(`#(\d+)`)
)

// PRDependencies are the PRs a PR's body says it waits on to merge ("Depends
// on #N"), in order of first mention. The PR itself (self) is never its own
// dependency.
func PRDependencies(body string, self int) []int {
	var out []int
	seen := map[int]bool{self: true}
	for _, m := range dependsOn.FindAllStringSubmatch(body, -1) {
		for _, num := range prNumber.FindAllStringSubmatch(m[1], -1) {
			if n, err := strconv.Atoi(num[1]); err == nil && !seen[n] {
				seen[n] = true
				out = append(out, n)
			}
		}
	}
	return out
}

// InvalidBlockerError is a blocker ao session set-blockers refused, and why:
// a PR AO does not track, one that merged or closed, a session that ended.
type InvalidBlockerError struct{ Reason string }

func (e InvalidBlockerError) Error() string { return e.Reason }

// SiblingPRURL is the URL of PR number n in the same repository as prURL:
// prURL with its trailing number replaced (a GitHub /pull/N or a GitLab
// /-/merge_requests/N). Empty when prURL ends in no number.
func SiblingPRURL(prURL string, n int) string {
	i := strings.LastIndex(prURL, "/")
	if i < 0 || i == len(prURL)-1 {
		return ""
	}
	if _, err := strconv.Atoi(prURL[i+1:]); err != nil {
		return ""
	}
	return prURL[:i+1] + strconv.Itoa(n)
}
