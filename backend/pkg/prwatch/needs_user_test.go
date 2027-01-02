package prwatch

import (
	"strings"
	"testing"
	"time"
)

func TestAttend(t *testing.T) {
	now := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	long := now.Add(-time.Hour)
	fixing := Worker{Fixing: true}
	red := WatchedPR{HeadSHA: "one", CI: WatchedCIFailed, Needs: Facts{Worker: fixing}}
	seenRed := Attention{Worked: true, Problem: "ci:one", ProblemSince: long, Head: "one", Since: long}
	with := func(pr WatchedPR, edit func(*WatchedPR)) WatchedPR { edit(&pr); return pr }
	for name, tc := range map[string]struct {
		before Attention
		pr     WatchedPR
		want   string
		told   string
	}{
		"unknown checks say nothing":                    {pr: WatchedPR{Needs: Facts{Merge: MergeMergeable, Review: ReviewApproved}}},
		"a draft says nothing":                          {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Draft: true, Merge: MergeMergeable}}},
		"a queued PR says nothing":                      {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Queued: true, Merge: MergeMergeable}}},
		"no checks and mergeable":                       {pr: WatchedPR{CI: WatchedCINone, Needs: Facts{Merge: MergeMergeable}}, want: "it has no checks and nothing blocks it", told: toldMerge},
		"changes answered by commits":                   {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Review: ReviewChangesRequested, Rereview: true, Merge: MergeBlocked}}, want: "ready for another review", told: toldReview},
		"review told once across a CI round":            {before: Attention{Told: toldReview}, pr: red, told: toldReview},
		"merge told again after a problem":              {before: Attention{Told: toldMerge}, pr: red},
		"red just now":                                  {before: Attention{Worked: true}, pr: red},
		"red for long and idle":                         {before: seenRed, pr: red, want: "looks stuck: its checks fail", told: toldStuck + "ci:one"},
		"a busy worker is not stuck":                    {before: seenRed, pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker.Busy = true })},
		"a reported wait is not stuck":                  {before: seenRed, pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker.WaitingUntil = now.Add(time.Hour) })},
		"an expired wait is stuck":                      {before: seenRed, pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker.WaitingUntil = now.Add(-time.Minute) }), want: "looks stuck", told: toldStuck + "ci:one"},
		"a blocked report already said it":              {before: seenRed, pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker.BlockedAt = now.Add(-time.Minute) })},
		"a report before the problem was seen":          {before: Attention{Worked: true, Problem: "ci:one", ProblemSince: now.Add(-StuckAfter), Head: "one", Since: long}, pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker.BlockedAt = now.Add(-StuckAfter - time.Minute) })},
		"a report on an older commit":                   {before: seenRed, pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker.BlockedAt = long.Add(-time.Minute) }), want: "looks stuck", told: toldStuck + "ci:one"},
		"unread comments wait":                          {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Merge: MergeMergeable, CommentsUnread: true}}},
		"a draft is ready anew, comments unread or not": {before: Attention{Told: toldMerge}, pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Draft: true, CommentsUnread: true}}},
		"behind its base is told once":                  {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Review: ReviewApproved, Merge: MergeBehind}}, want: "its checks passed, it is approved and only an update of the branch is missing", told: toldUpdate},
		"updated and ready is told after behind":        {before: Attention{Told: toldUpdate}, pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Merge: MergeMergeable}}, want: "ready to merge", told: toldMerge},
		"behind waits for a busy worker":                {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Merge: MergeBehind, Worker: Worker{Fixing: true, Busy: true}}}},
		"comments make a review ready anew":             {before: Attention{Told: toldReview}, pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Review: ReviewRequired, OpenComments: true}}},
		"comments count while checks fail too":          {before: Attention{Told: toldReview}, pr: with(red, func(pr *WatchedPR) { pr.Needs.OpenComments = true })},
		"pushes nobody's worker made stay quiet":        {before: Attention{Worked: true, Left: long, Told: toldLeft}, pr: with(red, func(pr *WatchedPR) { pr.HeadSHA, pr.Needs.Worker = "two", Worker{} }), told: toldLeft},
		"a worker that takes it over counts anew":       {before: Attention{Worked: true, Left: long, Told: toldLeft}, pr: red},
		"a red draft is told anew":                      {before: Attention{Told: toldReview}, pr: with(red, func(pr *WatchedPR) { pr.Needs.Draft = true })},
		"a stuck draft is not":                          {before: Attention{Worked: true, Told: toldStuck + "ci:one"}, pr: with(red, func(pr *WatchedPR) { pr.Needs.Draft = true }), told: toldStuck + "ci:one"},
		"partly read comments are said":                 {pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Merge: MergeMergeable, CommentsPartial: true}}, want: "check for open ones first", told: toldMerge},
		"a new head starts the clock again":             {before: seenRed, pr: with(red, func(pr *WatchedPR) { pr.HeadSHA = "two" })},
		"a problem no worker ever had":                  {pr: with(red, func(pr *WatchedPR) { pr.Needs.Worker = Worker{} })},
		"left with conflicts and nobody on it":          {before: Attention{Worked: true, Left: long}, pr: WatchedPR{Needs: Facts{Merge: MergeConflicting}}, want: "no worker is on it any more", told: toldLeft},
		"blocked although green and unreviewed":         {before: Attention{Worked: true, Problem: "blocked:", ProblemSince: long, Since: long}, pr: WatchedPR{CI: WatchedCIPassed, Needs: Facts{Merge: MergeBlocked, Worker: fixing}}, want: "GitHub still blocks the merge", told: toldStuck + "blocked:"},
	} {
		t.Run(name, func(t *testing.T) {
			got, after := attend(tc.before, tc.pr, now)
			if (tc.want == "") != (got == "") || !strings.Contains(got, tc.want) || after.Told != tc.told {
				t.Fatalf("attend = %q, told %q; want %q, told %q", got, after.Told, tc.want, tc.told)
			}
			if again, _ := attend(after, tc.pr, now.Add(time.Second)); got != "" && again != "" {
				t.Fatalf("said again: %q", again)
			}
		})
	}
}

func TestJoinInstruction(t *testing.T) {
	for name, tc := range map[string]struct {
		old, added, want string
		refused          bool
	}{
		"both kept":                {old: "one", added: "two", want: "one\ntwo"},
		"said already":             {old: "one\ntwo", added: "two", want: "one\ntwo"},
		"standard gives way":       {old: NeedsUserInstruction, added: "123456789", want: "123456789"},
		"standard adds nothing":    {old: "one", added: NeedsUserInstruction, want: "one"},
		"too long keeps the first": {old: "12345", added: "6789", want: "12345", refused: true},
	} {
		if got, ok := JoinInstruction(tc.old, tc.added, 9); got != tc.want || ok == tc.refused {
			t.Errorf("%s: %q, %v; want %q, %v", name, got, ok, tc.want, !tc.refused)
		}
	}
}

func TestRereview(t *testing.T) {
	changes := func(author, sha string) Review {
		return Review{Author: author, State: ReviewChangesRequested, TargetSHA: sha}
	}
	for name, tc := range map[string]struct {
		reviews []Review
		want    bool
	}{
		"none":                          {},
		"on the head":                   {reviews: []Review{changes("a", "head")}},
		"on an older commit":            {reviews: []Review{changes("a", "old")}, want: true},
		"replaced on the head":          {reviews: []Review{changes("b", "old"), changes("a", "head"), {Author: "a", State: ReviewApproved, TargetSHA: "head"}}, want: true},
		"one of two still on the head":  {reviews: []Review{changes("b", "old"), changes("a", "head")}},
		"a comment replaces no verdict": {reviews: []Review{changes("a", "head"), {Author: "a", State: "none", TargetSHA: "head"}}},
	} {
		if got := Rereview("head", tc.reviews); got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
}
