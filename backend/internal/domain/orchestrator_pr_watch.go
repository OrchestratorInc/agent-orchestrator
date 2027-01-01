package domain

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
)

// PR events a PR watch waits for.
const (
	// PRWatchAddressed fires when every review comment of the user is replied to, resolved or outdated, or a review is requested again.
	PRWatchAddressed FollowUpEvent = prwatch.PRWatchAddressed
	// PRWatchReviewRequested fires when the user's review is requested.
	PRWatchReviewRequested FollowUpEvent = prwatch.PRWatchReviewRequested
	// PRWatchNewCommits fires when the PR's head commit changes.
	PRWatchNewCommits FollowUpEvent = prwatch.PRWatchNewCommits
	// PRWatchCIFinished fires when the checks of the PR's head commit have finished.
	PRWatchCIFinished FollowUpEvent = prwatch.PRWatchCIFinished
	// PRWatchClosed fires when the PR is merged or closed.
	PRWatchClosed FollowUpEvent = prwatch.PRWatchClosed
	// PRWatchNeedsUser fires when a person has to act on the PR: it is ready for review, ready to merge, or stuck.
	PRWatchNeedsUser FollowUpEvent = prwatch.PRWatchNeedsUser
)

// ValidPRWatchEvent reports a PR event a watch can wait for.
func ValidPRWatchEvent(e FollowUpEvent) bool {
	switch e {
	case PRWatchAddressed, PRWatchReviewRequested, PRWatchNewCommits, PRWatchCIFinished, PRWatchClosed, PRWatchNeedsUser:
		return true
	}
	return false
}

// ForPR reports a watch on a pull request.
func (f OrchestratorFollowUp) ForPR() bool {
	return f.TargetKind == FollowUpTargetPR
}

// EndsPRWatch reports whether a matched PR watch closes once its wake is delivered. Every other one stays open until the
// PR is merged or closed: there is nothing left to wait for after "closed", nor on a PR GitHub no longer shows.
func (f OrchestratorFollowUp) EndsPRWatch() bool {
	var seen prwatch.Seen
	_ = json.Unmarshal([]byte(f.PRSeen), &seen)
	return f.MatchEvent == PRWatchClosed || seen.Misses > 0
}

func (f OrchestratorFollowUp) validatePR() error {
	_, ok := ParsePRWatchRef(f.RelatedRef)
	if !ok || f.Kind != FollowUpEventWatch || f.FireMode != FollowUpOnEvent || f.TargetSessionID != "" || f.MatchState != "" ||
		!f.DueAt.IsZero() || !ValidPRWatchEvent(f.MatchEvent) {
		return ErrInvalidFollowUp
	}
	return nil
}

// PRWatchRef names a GitHub pull request.
type PRWatchRef struct {
	Owner  string
	Name   string
	Number int
}

var prWatchRefPattern = regexp.MustCompile(`^(?:https://github\.com/)?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)/([A-Za-z0-9._-]+)(?:#|/pull/)([1-9][0-9]{0,8})(?:/[a-z]*)?$`)

// ParsePRWatchRef reads "owner/repo#12" or a github.com pull request link.
func ParsePRWatchRef(text string) (PRWatchRef, bool) {
	m := prWatchRefPattern.FindStringSubmatch(strings.TrimSpace(text))
	if m == nil {
		return PRWatchRef{}, false
	}
	number, err := strconv.Atoi(m[3])
	if err != nil {
		return PRWatchRef{}, false
	}
	return PRWatchRef{Owner: m[1], Name: m[2], Number: number}, true
}

// String is the ref as "owner/repo#12".
func (r PRWatchRef) String() string {
	return r.Owner + "/" + r.Name + "#" + strconv.Itoa(r.Number)
}

// Key is the ref for comparing, as GitHub ignores case in owner and repository names.
func (r PRWatchRef) Key() string {
	return strings.ToLower(r.String())
}

// URL is the pull request's page.
func (r PRWatchRef) URL() string {
	return "https://github.com/" + r.Owner + "/" + r.Name + "/pull/" + strconv.Itoa(r.Number)
}
