package prwatch

import (
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// NeedsUserInstruction is the follow-up of a needs_user watch Orchestrator sets itself on a worker's PR.
const NeedsUserInstruction = "If it is ready, tell the user what to do next, with the link. If it is stuck, get its worker moving or start one, and tell the user only if you can't."

const (
	// StuckAfter is how long a worker must sit idle on the same problem before its PR counts as stuck.
	StuckAfter = 30 * time.Minute
	// ReleaseGrace is how long another worker has to take over a PR its worker left with a problem.
	ReleaseGrace = 10 * time.Minute
)

// Review decisions and merge states of Facts. Any other value means unknown.
const (
	ReviewApproved         = "approved"
	ReviewRequired         = "review_required"
	ReviewChangesRequested = "changes_requested"

	MergeMergeable   = "mergeable"
	MergeConflicting = "conflicting"
	MergeBlocked     = "blocked"
	// MergeBehind is a PR that only needs its branch updated with the base branch before it can merge.
	MergeBehind = "behind"
)

const (
	toldReview = "ready_for_review"
	toldMerge  = "ready_to_merge"
	toldUpdate = "needs_update"
	toldStuck  = "stuck:"
	// toldLeft is said once for a PR no worker is on, whatever is pushed to it, until it is ready or a worker takes it.
	toldLeft = toldStuck + "left"
)

// Facts are what a needs_user watch needs to know of an open PR besides its head and CI.
type Facts struct {
	Draft  bool
	Review string
	Merge  string
	// OpenComments is set while review comments wait for an answer.
	OpenComments bool
	// CommentsUnread is set while nobody looked for open comments, and CommentsPartial when only some could be read.
	CommentsUnread, CommentsPartial bool
	// Rereview is set when every change request is about an older commit.
	Rereview bool
	// Queued is set while the PR is in a merge queue.
	Queued bool
	Worker Worker
}

// Worker is the live worker that fixes the PR's CI failures, review comments and conflicts.
type Worker struct {
	Fixing bool
	Busy   bool
	// BlockedAt is when it last reported blocked, if that is its latest report: its orchestrator already knows.
	BlockedAt time.Time
	// WaitingUntil is the end of a wait it reported.
	WaitingUntil time.Time
}

// Attention is what a needs_user watch remembers between looks, so each moment is said once.
type Attention struct {
	Told         string    `json:"told,omitempty"`
	Problem      string    `json:"problem,omitempty"`
	ProblemSince time.Time `json:"problemSince,omitzero"`
	// Head is the commit last looked at. A blocked report made after Since is about the present problem.
	Head  string    `json:"head,omitempty"`
	Since time.Time `json:"since,omitzero"`
	Busy  bool      `json:"busy,omitempty"`
	// Worked is set once a worker was seen fixing the PR; Left is when it stopped.
	Worked bool      `json:"worked,omitempty"`
	Left   time.Time `json:"left,omitzero"`
	// Ready is what the PR is ready for now, if anything. ReadyFor is what it was last ready for, with its commit, and
	// ReadyAt since when: a check that runs again on the same commit does not make it news.
	Ready    Readiness `json:"ready,omitempty"`
	ReadyFor string    `json:"readyFor,omitempty"`
	ReadyAt  time.Time `json:"readyAt,omitzero"`
}

// Readiness is the step a PR waits for a person to take.
type Readiness string

// What a PR can be ready for.
const (
	ReadyReview Readiness = "review"
	ReadyMerge  Readiness = "merge"
)

// StuckSince is when the PR's present problem was told as stuck, or zero when it is not stuck.
func (a Attention) StuckSince() time.Time {
	switch {
	case a.Problem == "":
	case a.Told == toldLeft:
		return a.Left.Add(ReleaseGrace)
	case a.Told == toldStuck+a.Problem && !a.Busy:
		return a.ProblemSince.Add(StuckAfter)
	}
	return time.Time{}
}

func (a *Attention) setReady(pr WatchedPR, now time.Time) {
	f, was := pr.Needs, a.Ready
	a.Ready = ""
	if kind, _ := problem(pr); kind != "" || f.Draft {
		a.ReadyFor, a.ReadyAt = "", time.Time{}
		return
	}
	if f.Queued || f.CommentsUnread || (pr.CI != WatchedCIPassed && pr.CI != WatchedCINone) {
		return
	}
	switch {
	case f.Review == ReviewRequired || f.Review == ReviewChangesRequested:
		if !f.Worker.Busy {
			a.Ready = ReadyReview
		}
	case f.Merge == MergeMergeable:
		a.Ready = ReadyMerge
	case f.Merge != MergeBehind && f.Merge != MergeBlocked && was == ReadyMerge && a.ReadyFor == readyKey(ReadyMerge, pr):
		// GitHub is only working out again whether it can merge.
		a.Ready = ReadyMerge
	}
	if key := readyKey(a.Ready, pr); a.Ready != "" && a.ReadyFor != key {
		a.ReadyFor, a.ReadyAt = key, now
	}
}

func readyKey(r Readiness, pr WatchedPR) string {
	return string(r) + ":" + pr.HeadSHA
}

// Waiting reports whether time alone, without a change of the PR, can still make the watch say that it is stuck.
func (a Attention) Waiting() bool {
	return a.Worked && a.Problem != "" && a.Told != toldStuck+a.Problem && a.Told != toldLeft
}

// NeedsUserSteps are the PR events that are only a step on the way while a worker fixes the PR.
func NeedsUserSteps() []string {
	return []string{PRWatchAddressed, PRWatchReviewRequested, PRWatchNewCommits, PRWatchCIFinished}
}

// NeedsUserCovers reports an event that an orchestrator's own watch on a PR its worker fixes does not wait for
// separately: it joins the PR's needs_user watch.
func NeedsUserCovers(event string) bool {
	return event == PRWatchNeedsUser || slices.Contains(NeedsUserSteps(), event)
}

// StoredDecides reports whether a PR as stored for its worker decides event without reading GitHub. The user's own
// review threads and requests are not stored, nor which run failed, which a CI watch set again after a reported failure
// needs.
func StoredDecides(event string, pr WatchedPR) bool {
	if pr.Merged || pr.Closed {
		return true
	}
	switch event {
	case PRWatchAddressed, PRWatchReviewRequested:
		return false
	case PRWatchCIFinished:
		return pr.CI != "" && pr.CI != WatchedCIFailed
	}
	return true
}

// JoinInstruction adds an instruction to a needs_user watch's; the standard one gives way to any other. It returns old
// and false when both together exceed limit.
func JoinInstruction(old, added string, limit int) (string, bool) {
	if added == NeedsUserInstruction || strings.Contains(old, added) {
		return old, true
	}
	if old == NeedsUserInstruction {
		return added, true
	}
	joined := old + "\n" + added
	if utf8.RuneCountInString(joined) > limit {
		return old, false
	}
	return joined, true
}

// attend says in one sentence what a person has to do about the PR, or returns "" when nothing new needs them.
func attend(before Attention, pr WatchedPR, now time.Time) (string, Attention) {
	f, after := pr.Needs, before
	if after.Since.IsZero() || after.Head != pr.HeadSHA || (f.Worker.Busy && !after.Busy) {
		after.Since = now
	}
	after.Head, after.Busy = pr.HeadSHA, f.Worker.Busy
	switch {
	case f.Worker.Fixing:
		after.Worked, after.Left = true, time.Time{}
		if after.Told == toldLeft {
			after.Told = ""
		}
	case after.Worked && after.Left.IsZero():
		after.Left = now
	}
	after.setReady(pr, now)
	if f.Draft && !strings.HasPrefix(after.Told, toldStuck) {
		after.Told = ""
	}
	if kind, text := problem(pr); kind != "" {
		return attendProblem(after, pr, kind, text, now)
	}
	if f.CommentsUnread {
		return "", after
	}
	if after.Problem != "" {
		after.Problem, after.ProblemSince, after.Since = "", time.Time{}, now
	}
	if f.Draft || f.Queued || (pr.CI != WatchedCIPassed && pr.CI != WatchedCINone) {
		return "", after
	}
	checks := "its checks passed"
	if pr.CI == WatchedCINone {
		checks = "it has no checks"
	}
	unsure := ""
	if f.CommentsPartial {
		unsure = " Not all of its review comments could be read, so check for open ones first."
	}
	switch {
	case f.Review == ReviewRequired || f.Review == ReviewChangesRequested:
		if f.Worker.Busy || after.Told == toldReview {
			return "", after
		}
		after.Told = toldReview
		if f.Review == ReviewChangesRequested {
			return "It is ready for another review: " + checks + " and the requested changes were answered with new commits." + unsure, after
		}
		return "It is ready for review: " + checks + " and it needs a person's approval." + unsure, after
	case f.Merge == MergeMergeable:
		if after.Told == toldMerge {
			return "", after
		}
		after.Told = toldMerge
		if f.Review == ReviewApproved {
			checks += ", it is approved"
		}
		return "It is ready to merge: " + checks + " and nothing blocks it." + unsure, after
	case f.Merge == MergeBehind:
		if f.Worker.Busy || after.Told == toldUpdate {
			return "", after
		}
		after.Told = toldUpdate
		if f.Review == ReviewApproved {
			checks += ", it is approved"
		}
		return "It is ready except that its branch is behind the base branch: " + checks + " and only an update of the branch is missing before it can merge." + unsure, after
	}
	return "", after
}

func attendProblem(after Attention, pr WatchedPR, kind, text string, now time.Time) (string, Attention) {
	f := pr.Needs
	answer := f.OpenComments || (f.Review == ReviewChangesRequested && !f.Rereview)
	if after.Told == toldMerge || after.Told == toldUpdate || (after.Told == toldReview && answer) {
		after.Told = ""
	}
	key := kind + ":" + pr.HeadSHA
	if after.Problem != "" && after.Problem != key {
		after.Since = now
	}
	if after.Problem != key || f.Worker.Busy {
		after.Problem, after.ProblemSince = key, now
	}
	if !after.Worked || after.Told == toldStuck+key {
		return "", after
	}
	if !f.Worker.Fixing {
		if after.Told == toldLeft || now.Sub(after.Left) < ReleaseGrace {
			return "", after
		}
		after.Told = toldLeft
		return "It is stuck: " + text + ", and no worker is on it any more.", after
	}
	if f.Worker.Busy || now.Sub(after.ProblemSince) < StuckAfter || f.Worker.BlockedAt.After(after.Since) || now.Before(f.Worker.WaitingUntil) {
		return "", after
	}
	after.Told = toldStuck + key
	return "It looks stuck: " + text + ", and its worker has done nothing about it for 30 minutes.", after
}

// problem is what keeps the PR from being ready that a worker would fix, if anything.
func problem(pr WatchedPR) (kind, text string) {
	f := pr.Needs
	switch {
	case f.Merge == MergeConflicting:
		return "conflict", "it has merge conflicts"
	case pr.CI == WatchedCIFailed:
		return "ci", "its checks fail"
	case f.Review == ReviewChangesRequested && !f.Rereview:
		return "changes", "a reviewer asked for changes"
	case f.OpenComments:
		return "comments", "review comments are still open"
	case f.Merge == MergeBlocked && pr.CI == WatchedCIPassed && f.Review != ReviewRequired && f.Review != ReviewChangesRequested && !f.Draft && !f.Queued:
		return "blocked", "GitHub still blocks the merge although its checks passed"
	}
	return "", ""
}

// Review is one submitted review of a PR.
type Review struct {
	Author, State, TargetSHA string
}

// Rereview reports whether every change request that still stands is about an older commit than head. Reviews are oldest
// first; an author's later verdict replaces their earlier one.
func Rereview(head string, reviews []Review) bool {
	latest := map[string]Review{}
	for _, r := range reviews {
		if r.State == ReviewApproved || r.State == ReviewChangesRequested {
			latest[r.Author] = r
		}
	}
	older := false
	for _, r := range latest {
		if r.State != ReviewChangesRequested {
			continue
		}
		if r.TargetSHA == "" || r.TargetSHA == head {
			return false
		}
		older = true
	}
	return older
}
