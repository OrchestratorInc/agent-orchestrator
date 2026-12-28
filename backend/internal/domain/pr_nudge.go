package domain

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// NudgeLog is the per-PR record of the nudges Lifecycle sent an agent about the
// PR, persisted as JSON in the PR row's last_nudge_signature. Seen holds the
// signature each nudge key was last sent for, Attempts how often, SentAt when
// it last was and SentHead the PR head it was sent on. FollowUps counts the
// "still outstanding" reminders about an item the agent left, and Resumes the
// times AO started the stopped agent for it. Lifecycle writes it; the board
// reads when a conflict was raised and whether follow-ups ran out.
type NudgeLog struct {
	Seen      map[string]string    `json:"seen,omitempty"`
	Attempts  map[string]int       `json:"attempts,omitempty"`
	SentAt    map[string]time.Time `json:"sentAt,omitempty"`
	SentHead  map[string]string    `json:"sentHead,omitempty"`
	FollowUps map[string]FollowUp  `json:"followUps,omitempty"`
	Resumes   map[string]FollowUp  `json:"resumes,omitempty"`
	// Inherited names, per CI key, the check a PR failed only because its base
	// branch fails it too, so its agent is told once when the base passes.
	Inherited map[string]string `json:"inherited,omitempty"`
	// Unverified maps a CI key to the signature whose steer had an uncertain outcome.
	Unverified map[string]string `json:"unverified,omitempty"`
	// CIResend says the PR's CI failure is owed to the agent again.
	CIResend bool `json:"ciResend,omitempty"`
}

// FollowUp is how often an item was raised again on Head, and when last.
type FollowUp struct {
	Head  string    `json:"head"`
	Count int       `json:"count"`
	At    time.Time `json:"at"`
}

// FollowUpPlan is what the PR follow-up sweep will next do about a PR's open
// work, as of its last pass. The board reads it to say what happens next.
type FollowUpPlan struct {
	// DueAt is when the sweep next acts: a reminder, or, for a stopped agent,
	// starting it first.
	DueAt time.Time
	// Reminders is how often the agent was reminded on the PR's current head,
	// for the item reminded most.
	Reminders int
	// StartsAgent reports that the agent is stopped, so the sweep starts it.
	StartsAgent bool
	// BaseFailure is set when the PR's CI fails only on checks its base
	// branch fails too: not the PR's to fix, so AO does not follow it up.
	BaseFailure BaseFailure
	// WaitingOn are the unmerged PRs, and the live sessions, this one waits
	// on: its body's "Depends on #N", and the blockers its session declared
	// (ao session set-blockers). AO does not follow it up meanwhile.
	WaitingOn []PRDependency
	// Blocks are the open PRs waiting on this one to merge.
	Blocks []PRRef
	// ParentSettling is set while the PR conflicts with the branch of the PR
	// it is stacked on and that parent is still moving: AO asks for no rebase
	// until it settles.
	ParentSettling ParentSettling
}

// ParentSettling is a stacked PR's parent that is still moving: its number,
// URL, the session that owns it, and why ("CI running", "just pushed").
type ParentSettling struct {
	Number    int
	URL       string
	SessionID SessionID
	Reason    string
}

// BaseFailure is a PR's CI failure that its base branch's current head fails
// too: the branch, that head, the check, its first failing test when the
// check names one, and the open PR that fixes it when one is known.
type BaseFailure struct {
	Branch   string
	BaseHead string
	Check    string
	Test     string
	// URL is the page of the base's failing run of Check, when the provider
	// gives one.
	URL   string
	FixPR int
	// FixSession is the session that owns FixPR, when one does.
	FixSession SessionID
	// Pending marks a failure the base commit the PR was pushed against had,
	// while the base's current head is still running the check: AO acts by
	// itself once it finishes. FixPR is then the merged PR that head is.
	Pending bool
}

// PRFollowUpLimit is how many times an item an agent left is raised again on
// the same PR head before AO stops and a person is asked to look. A new head
// starts the count again.
const PRFollowUpLimit = contract.FollowUpLimit

// NudgeKeyTargetsPR matches the "<type>:<url>[:<extra>]" nudge keys of prURL.
func NudgeKeyTargetsPR(key, prURL string) bool {
	if prURL == "" {
		return false
	}
	_, rest, ok := strings.Cut(key, ":")
	return ok && (rest == prURL || strings.HasPrefix(rest, prURL+":"))
}

// FollowUpsExhausted reports an item on the PR that was raised again
// PRFollowUpLimit times on its current head: AO has stopped following it up.
func (l NudgeLog) FollowUpsExhausted(prURL, headSHA string) bool {
	if headSHA == "" {
		return false
	}
	for key, followUp := range l.FollowUps {
		if followUp.Head == headSHA && followUp.Count >= PRFollowUpLimit && NudgeKeyTargetsPR(key, prURL) {
			return true
		}
	}
	return false
}

// ParseNudgeLog reads a persisted NudgeLog. A missing or corrupt record reads
// as empty: the worst case is one extra nudge.
func ParseNudgeLog(raw string) NudgeLog {
	var log NudgeLog
	if raw != "" {
		_ = json.Unmarshal([]byte(raw), &log)
	}
	return log
}

// MergeConflictNudgeKey is the NudgeLog key of a PR's merge-conflict nudge.
func MergeConflictNudgeKey(prURL string) string { return "merge-conflict:" + prURL }

// MergeConflictNudgeSignature is what the merge-conflict nudge dedups on: the
// conflict on the PR's current head, so a conflict on a head the agent was
// never told about is raised again even if the PR was never read mergeable in
// between. With no known head it is the state alone.
func MergeConflictNudgeSignature(state Mergeability, headSHA string) string {
	if headSHA == "" {
		return string(state)
	}
	return string(state) + ":" + headSHA
}

// MergeConflictNudgedAt is when the agent was told about the conflict on the
// PR's head, or zero when it has not been (or the time was not recorded).
func (l NudgeLog) MergeConflictNudgedAt(prURL, headSHA string) time.Time {
	key := MergeConflictNudgeKey(prURL)
	if l.Seen[key] != MergeConflictNudgeSignature(MergeConflicting, headSHA) {
		return time.Time{}
	}
	return l.SentAt[key]
}

// PRNudgeClientIDPrefix marks a client message id minted for a PR reaction
// nudge. Chat only revalidates queued automation messages carrying it.
const PRNudgeClientIDPrefix = "pr-nudge:"

// PRNudgeClientID is the client message id a PR reaction nudge is sent under:
// the prefix, the reaction key (base64url, so URLs and colons survive), and a
// discriminator that keeps distinct sends distinct.
func PRNudgeClientID(key, discriminator string) string {
	return PRNudgeClientIDPrefix + base64.RawURLEncoding.EncodeToString([]byte(key)) + ":" + discriminator
}

// PRNudgeKeyFromClientID returns the reaction key a PRNudgeClientID carries.
func PRNudgeKeyFromClientID(clientMessageID string) (string, bool) {
	rest, ok := strings.CutPrefix(clientMessageID, PRNudgeClientIDPrefix)
	if !ok {
		return "", false
	}
	encoded, _, ok := strings.Cut(rest, ":")
	if !ok || encoded == "" {
		return "", false
	}
	key, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(key) == 0 {
		return "", false
	}
	return string(key), true
}
