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
// itself, in words ("it needs your approval").
type PRDependency struct {
	Number    int
	URL       string
	SessionID SessionID
	Blocker   string
}

// PRRef names one PR.
type PRRef struct {
	Number int
	URL    string
}

// PRBlockLink is the PR at the other end of a blocking relation between
// sessions: its number and URL, and the session that owns it when known.
type PRBlockLink struct {
	Number  int       `json:"number"`
	URL     string    `json:"url"`
	Session SessionID `json:"session,omitempty"`
}

// prList is "#1", "#1, #2 and #3", or "#10010 (and so #10009) and #10011":
// the numbers a dependency phrase names, ending where prose starts.
const prList = `#\d+(?:\s*\([^)\n]*\))?(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)#\d+(?:\s*\([^)\n]*\))?)*`

var (
	// dependsOn is how a PR body names the PRs it waits on: "Depends on #N".
	dependsOn = regexp.MustCompile(`(?i)\bdepends\s+on\s+(` + prList + `)()`)
	// waitsOn is how an agent's report does: "waiting on #N", "blocked by
	// #N", "until #N merges".
	waitsOn  = regexp.MustCompile(`(?i)\b(?:depends|waiting|waits|wait|blocked)\s+(?:on|for|by)\s+(` + prList + `)|\b(?:until|once|after)\s+(#\d+)\s+(?:merges|lands|is\s+merged)`)
	prNumber = regexp.MustCompile(`#(\d+)`)
)

// PRDependencies are the PRs a PR waits on to merge, from its body's
// "Depends on #N" and its agent's latest report note ("waiting on #N",
// "until #N merges"), in order of first mention. The PR itself (self) is
// never its own dependency.
func PRDependencies(body, note string, self int) []int {
	var out []int
	seen := map[int]bool{self: true}
	for _, src := range []struct {
		phrase *regexp.Regexp
		text   string
	}{{dependsOn, body}, {waitsOn, note}} {
		for _, m := range src.phrase.FindAllStringSubmatch(src.text, -1) {
			for _, num := range prNumber.FindAllStringSubmatch(m[1]+" "+m[2], -1) {
				if n, err := strconv.Atoi(num[1]); err == nil && !seen[n] {
					seen[n] = true
					out = append(out, n)
				}
			}
		}
	}
	return out
}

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
