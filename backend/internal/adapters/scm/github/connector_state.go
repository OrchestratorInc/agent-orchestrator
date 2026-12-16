package github

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
)

// Pull request states as the connector stores them.
const (
	prOpen   = "open"
	prDraft  = "draft"
	prMerged = "merged"
	prClosed = "closed"
)

// prItem is what the GitHub connector stores of one pull request; changes are found by diffing two of them.
type prItem struct {
	Ref                string     `json:"ref"`
	URL                string     `json:"url,omitempty"`
	Title              string     `json:"title,omitempty"`
	Author             string     `json:"author,omitempty"`
	UpdatedAt          time.Time  `json:"updatedAt,omitzero"`
	HeadSHA            string     `json:"headSha,omitempty"`
	State              string     `json:"state,omitempty"`
	Conflict           bool       `json:"conflict,omitempty"`
	ReviewDecision     string     `json:"reviewDecision,omitempty"`
	CI                 string     `json:"ci,omitempty"`
	RequestedReviewers []string   `json:"requestedReviewers,omitempty"`
	Reviews            []prReview `json:"reviews,omitempty"`
	Threads            []prThread `json:"threads,omitempty"`
}

type prReview struct {
	ID          string    `json:"id"`
	Author      string    `json:"author,omitempty"`
	State       string    `json:"state,omitempty"`
	Commit      string    `json:"commit,omitempty"`
	SubmittedAt time.Time `json:"submittedAt,omitzero"`
}

type prThread struct {
	ID         string      `json:"id"`
	RootAuthor string      `json:"rootAuthor,omitempty"`
	Resolved   bool        `json:"resolved,omitempty"`
	Outdated   bool        `json:"outdated,omitempty"`
	Comments   []prComment `json:"comments,omitempty"`
}

type prComment struct {
	ID     string `json:"id"`
	Author string `json:"author,omitempty"`
}

var prRefPattern = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9-]*)/([A-Za-z0-9._-]+)#([1-9]\d*)$`)

// parsePRRef reads an owner/repo#number reference.
func parsePRRef(ref string) (owner, repo string, number int, ok bool) {
	m := prRefPattern.FindStringSubmatch(strings.TrimSpace(ref))
	if m == nil {
		return "", "", 0, false
	}
	n, err := strconv.Atoi(m[3])
	if err != nil {
		return "", "", 0, false
	}
	return m[1], m[2], n, true
}

// Event kinds of the GitHub connector, without the github. prefix.
const (
	kindCommitsPushed         = "commits_pushed"
	kindReviewSubmitted       = "review_submitted"
	kindThreadResolved        = "thread_resolved"
	kindThreadUnresolved      = "thread_unresolved"
	kindThreadReply           = "thread_reply"
	kindThreadOutdated        = "thread_outdated"
	kindReviewRequested       = "review_requested"
	kindReviewDecisionChanged = "review_decision_changed"
	kindCIChanged             = "ci_changed"
	kindStateChanged          = "state_changed"
	kindMergeConflict         = "merge_conflict"
)

// diffPR lists the changes from old to next.
func diffPR(old, next prItem, viewer string) []external.Change {
	var out []external.Change
	add := func(c external.Change) { out = append(out, c) }
	isViewer := func(login string) bool { return viewer != "" && strings.EqualFold(login, viewer) }
	stamp := next.UpdatedAt.UTC().Format(time.RFC3339)

	if old.State != next.State && old.State != "" && next.State != "" {
		c := external.Change{
			Kind: kindStateChanged, State: old.State + ">" + next.State + "@" + stamp,
			Summary: stateSummary(old.State, next.State), Payload: map[string]any{"from": old.State, "to": next.State}, OccurredAt: next.UpdatedAt,
		}
		switch next.State {
		case prMerged:
			c.EndsSubject = "subject merged"
		case prClosed:
			c.EndsSubject = "subject closed"
		}
		add(c)
	}
	if old.HeadSHA != "" && next.HeadSHA != "" && old.HeadSHA != next.HeadSHA {
		add(external.Change{
			Kind: kindCommitsPushed, State: next.HeadSHA, Summary: "new commits pushed (head " + short(next.HeadSHA) + ")",
			Payload: map[string]any{"author": next.Author}, OccurredAt: next.UpdatedAt,
		})
	}
	known := map[string]bool{}
	for _, r := range old.Reviews {
		known[r.ID] = true
	}
	for _, r := range next.Reviews {
		if known[r.ID] || r.ID == "" {
			continue
		}
		add(external.Change{
			Kind: kindReviewSubmitted, AboutViewer: isViewer(r.Author), State: r.ID, Summary: "review submitted: " + enumWord(r.State),
			Payload: map[string]any{"reviewer": r.Author}, OccurredAt: r.SubmittedAt,
		})
	}
	oldThreads := map[string]prThread{}
	for _, t := range old.Threads {
		oldThreads[t.ID] = t
	}
	for _, t := range next.Threads {
		before, ok := oldThreads[t.ID]
		if !ok {
			continue
		}
		mine := isViewer(t.RootAuthor)
		payload := map[string]any{"threadStartedBy": t.RootAuthor}
		if before.Resolved != t.Resolved {
			kind, verb := kindThreadResolved, "resolved"
			if !t.Resolved {
				kind, verb = kindThreadUnresolved, "unresolved"
			}
			add(external.Change{Kind: kind, AboutViewer: mine, State: t.ID + ":" + strconv.FormatBool(t.Resolved) + ":" + strconv.Itoa(len(t.Comments)),
				Summary: "a review thread was " + verb, Payload: payload})
		}
		if !before.Outdated && t.Outdated {
			add(external.Change{Kind: kindThreadOutdated, AboutViewer: mine, State: t.ID, Summary: "a review thread is outdated by new commits", Payload: payload})
		}
		seen := map[string]bool{}
		for _, c := range before.Comments {
			seen[c.ID] = true
		}
		for _, c := range t.Comments {
			if seen[c.ID] || c.ID == "" {
				continue
			}
			add(external.Change{Kind: kindThreadReply, AboutViewer: mine, State: c.ID, Summary: "new reply on a review thread",
				Payload: map[string]any{"threadStartedBy": t.RootAuthor, "repliedBy": c.Author}})
		}
	}
	for _, reviewer := range next.RequestedReviewers {
		if slices.ContainsFunc(old.RequestedReviewers, func(r string) bool { return strings.EqualFold(r, reviewer) }) {
			continue
		}
		after := "none"
		for _, r := range next.Reviews {
			if strings.EqualFold(r.Author, reviewer) {
				after = r.ID
			}
		}
		summary := "review requested"
		if after != "none" {
			summary = "review requested again after an earlier review"
		}
		add(external.Change{Kind: kindReviewRequested, AboutViewer: isViewer(reviewer), State: strings.ToLower(reviewer) + "@" + after,
			Summary: summary, Payload: map[string]any{"reviewer": reviewer}, OccurredAt: next.UpdatedAt})
	}
	if old.ReviewDecision != next.ReviewDecision {
		add(external.Change{Kind: kindReviewDecisionChanged, State: old.ReviewDecision + ">" + next.ReviewDecision + "@" + stamp,
			Summary: "the review decision is now " + orNone(next.ReviewDecision), OccurredAt: next.UpdatedAt})
	}
	if next.CI != old.CI && (next.CI == "passing" || next.CI == "failing") {
		add(external.Change{Kind: kindCIChanged, State: next.HeadSHA + ":" + next.CI, Summary: "CI is " + next.CI, Payload: map[string]any{"result": next.CI}})
	}
	if !old.Conflict && next.Conflict {
		add(external.Change{Kind: kindMergeConflict, State: next.HeadSHA + "@" + stamp, Summary: "it has a merge conflict", OccurredAt: next.UpdatedAt})
	}
	return out
}

func stateSummary(from, to string) string {
	switch {
	case to == prMerged:
		return "merged"
	case to == prClosed:
		return "closed without merging"
	case from == prClosed || from == prMerged:
		return "reopened"
	case to == prDraft:
		return "marked as draft"
	case from == prDraft:
		return "marked ready for review"
	}
	return fmt.Sprintf("state changed from %s to %s", from, to)
}

func short(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

func orNone(s string) string {
	if s == "" {
		return "none"
	}
	return enumWord(s)
}

// enumWord keeps a provider enum such as APPROVED only when it is one plain word, so summaries carry no outside text.
func enumWord(s string) string {
	for _, r := range s {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && r != '_' {
			return "other"
		}
	}
	if s == "" || len(s) > 40 {
		return "other"
	}
	return strings.ToLower(s)
}
