package store_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The Kanban column may only be decided by a review pass against the PR's
// CURRENT head, so the SQL drops passes recorded for an earlier commit.
func TestListCurrentHeadReviewRunsForSessionDropsStaleSHAs(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: r.ID, Number: 1, HeadSHA: "head2", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev", SessionID: r.ID, ProjectID: "mer", Harness: "claude-code", PRURL: "pr/1", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	insert := func(id, sha string, status domain.ReviewRunStatus, verdict domain.ReviewVerdict) {
		t.Helper()
		if err := s.InsertReviewRun(ctx, domain.ReviewRun{
			ID: id, ReviewID: "rev", SessionID: r.ID, Harness: "claude-code",
			PRURL: "pr/1", TargetSHA: sha, Status: status, Verdict: verdict, CreatedAt: now,
		}); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	insert("stale", "head1", domain.ReviewRunCompleted, domain.VerdictChangesRequested)
	insert("current", "head2", domain.ReviewRunRunning, domain.VerdictNone)

	runs, err := s.ListCurrentHeadReviewRunsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 1 {
		t.Fatalf("runs = %+v, want only the current-head pass", runs)
	}
	if runs[0].PRURL != "pr/1" || runs[0].Status != domain.ReviewRunRunning {
		t.Fatalf("run = %+v, want the running head2 pass", runs[0])
	}
}

func TestListCurrentHeadReviewRunsForSessionKeepsLatestRunPerHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: r.ID, Number: 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev", SessionID: r.ID, ProjectID: "mer", Harness: "claude-code",
		PRURL: "pr/1", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	insert := func(id string, harness domain.ReviewerHarness, createdAt time.Time, verdict domain.ReviewVerdict) {
		t.Helper()
		if err := s.InsertReviewRun(ctx, domain.ReviewRun{
			ID: id, ReviewID: "rev", SessionID: r.ID, Harness: harness,
			PRURL: "pr/1", TargetSHA: "head1", Status: domain.ReviewRunCompleted,
			Verdict: verdict, CreatedAt: createdAt,
		}); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	insert("old", "claude-code", now, domain.VerdictChangesRequested)
	insert("other", "codex", now.Add(time.Second), domain.VerdictApproved)
	insert("new", "claude-code", now.Add(2*time.Second), domain.VerdictApproved)

	runs, err := s.ListCurrentHeadReviewRunsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 2 {
		t.Fatalf("runs = %+v, want latest run per harness", runs)
	}

	byHarness := map[domain.ReviewerHarness]domain.ReviewVerdict{}
	for _, run := range runs {
		byHarness[run.Harness] = run.Verdict
	}
	if byHarness["claude-code"] != domain.VerdictApproved || byHarness["codex"] != domain.VerdictApproved {
		t.Fatalf("runs = %+v, want latest approved run per harness", runs)
	}
}

func TestCurrentHeadReviewRunsKeepPostedVerdictDuringNoVerdictRerun(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	const url = "pr/rerun"
	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: url, SessionID: rec.ID, Number: 1, HeadSHA: "head", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev", SessionID: rec.ID, ProjectID: "mer", Harness: "codex", PRURL: url, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	for _, run := range []domain.ReviewRun{
		{ID: "posted", ReviewID: "rev", SessionID: rec.ID, Harness: "codex", PRURL: url, TargetSHA: "head", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested, CreatedAt: now},
		{ID: "rerun", ReviewID: "rev", SessionID: rec.ID, Harness: "codex", PRURL: url, TargetSHA: "head", Status: domain.ReviewRunRunning, CreatedAt: now.Add(time.Second)},
	} {
		if err := s.InsertReviewRun(ctx, run); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.ListCurrentHeadReviewRunsForSession(ctx, rec.ID)
	byID := map[string]domain.ReviewVerdict{}
	for _, run := range got {
		byID[run.ID] = run.Verdict
	}
	if err != nil || len(got) != 2 || byID["posted"] != domain.VerdictChangesRequested || byID["rerun"] != domain.VerdictNone {
		t.Fatalf("single current-head runs = %+v, err %v", got, err)
	}
	batch, err := s.ListCurrentHeadReviewRunsForSessions(ctx, []domain.SessionID{rec.ID})
	if err != nil || len(batch[rec.ID]) != 2 {
		t.Fatalf("batch current-head runs = %+v, err %v", batch, err)
	}
}

// The aggregate review_decision mixes AO's own provider reviews with everyone
// else's, so the PR facts must expose the human-only verdicts separately. AO's
// review is matched by the review id it recorded when it posted.
func TestListPRFactsForSessionSplitsExternalReviewVerdicts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	reviews := []domain.PullRequestReview{
		{ID: "gh-ao", Author: "ao", State: domain.ReviewApproved, SubmittedAt: now},
		{ID: "gh-bot", Author: "coderabbit", State: domain.ReviewApproved, IsBot: true, SubmittedAt: now},
	}
	write := func(url string, extra []domain.PullRequestReview) {
		t.Helper()
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: 1, Review: domain.ReviewApproved, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, append(append([]domain.PullRequestReview(nil), reviews...), extra...), nil, nil, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}
	write("pr/ao-only", nil)
	write("pr/human", []domain.PullRequestReview{{ID: "gh-human", Author: "maintainer", State: domain.ReviewChangesRequest, SubmittedAt: now}})

	// AO's own provider review, recorded by id on its review run.
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev", SessionID: r.ID, ProjectID: "mer", Harness: "claude-code", PRURL: "pr/ao-only", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{
		ID: "run", ReviewID: "rev", SessionID: r.ID, Harness: "claude-code", PRURL: "pr/ao-only",
		TargetSHA: "head1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		GithubReviewID: "gh-ao", CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	facts, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	byURL := map[string]domain.PRFacts{}
	for _, f := range facts {
		byURL[f.URL] = f
	}
	if got := byURL["pr/ao-only"]; got.ExternalApproved || got.ExternalChangesRequested {
		t.Fatalf("ao-authored and bot reviews leaked into external verdicts: %+v", got)
	}
	if got := byURL["pr/human"]; got.ExternalApproved || !got.ExternalChangesRequested {
		t.Fatalf("human changes request lost: %+v", got)
	}
}

// A reviewer who requests changes and later approves leaves both rows in
// pr_reviews. Only their latest verdict may count: the superseded changes
// request must not outlive it, or an auto-inject-review session stays pinned to
// "validating" forever while nobody is actually waiting on the worker.
func TestListPRFactsForSessionUsesEachReviewerLatestVerdict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	write := func(url string, reviews []domain.PullRequestReview) {
		t.Helper()
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			// review_required, not approved: the aggregate decision cannot mask a
			// stale changes request here (e.g. a second approval is still required).
			URL: url, SessionID: r.ID, Number: 1, Review: domain.ReviewRequired,
			HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, reviews, nil, nil, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}

	write("pr/superseded", []domain.PullRequestReview{
		{ID: "gh-1", Author: "maintainer", State: domain.ReviewChangesRequest, SubmittedAt: now},
		{ID: "gh-2", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now.Add(time.Hour)},
	})
	write("pr/standing", []domain.PullRequestReview{
		{ID: "gh-3", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now},
		{ID: "gh-4", Author: "maintainer", State: domain.ReviewChangesRequest, SubmittedAt: now.Add(time.Hour)},
	})
	// Two reviewers disagreeing: each still speaks for themselves.
	write("pr/split", []domain.PullRequestReview{
		{ID: "gh-5", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now},
		{ID: "gh-6", Author: "second-reviewer", State: domain.ReviewChangesRequest, SubmittedAt: now},
	})

	facts, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	byURL := map[string]domain.PRFacts{}
	for _, f := range facts {
		byURL[f.URL] = f
	}
	if got := byURL["pr/superseded"]; got.ExternalChangesRequested || !got.ExternalApproved {
		t.Fatalf("approval did not supersede the earlier changes request: %+v", got)
	}
	if got := byURL["pr/standing"]; !got.ExternalChangesRequested || got.ExternalApproved {
		t.Fatalf("changes request did not supersede the earlier approval: %+v", got)
	}
	if got := byURL["pr/split"]; !got.ExternalChangesRequested || !got.ExternalApproved {
		t.Fatalf("two reviewers should each keep their own verdict: %+v", got)
	}
}

// AO's own provider review must not dismiss a human verdict, even though it is
// posted under a GitHub account AO cannot distinguish from a person by name.
func TestListPRFactsForSessionKeepsHumanVerdictOverLaterAOReview(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: r.ID, Number: 1, Review: domain.ReviewRequired,
		HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, []domain.PullRequestReview{
		{ID: "gh-human", Author: "maintainer", State: domain.ReviewChangesRequest, SubmittedAt: now},
		{ID: "gh-ao", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now.Add(time.Hour)},
	}, nil, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev", SessionID: r.ID, ProjectID: "mer", Harness: "claude-code", PRURL: "pr/1", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{
		ID: "run", ReviewID: "rev", SessionID: r.ID, Harness: "claude-code", PRURL: "pr/1",
		TargetSHA: "head1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		GithubReviewID: "gh-ao", CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	facts, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(facts) != 1 {
		t.Fatalf("facts = %d, want 1", len(facts))
	}
	if facts[0].ExternalApproved || !facts[0].ExternalChangesRequested {
		t.Fatalf("AO's own approval dismissed a human changes request: %+v", facts[0])
	}
}

func TestListPRFactsForSessionSplitsExternalCommentsFromAOInjectedComments(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-ao", SessionID: r.ID, ProjectID: "mer", Harness: "claude-code",
		PRURL: "pr/ao", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{
		ID: "run-ao", ReviewID: "rev-ao", SessionID: r.ID, Harness: "claude-code",
		PRURL: "pr/ao", TargetSHA: "head1", Status: domain.ReviewRunCompleted,
		Verdict: domain.VerdictChangesRequested, GithubReviewID: "gh-ao", CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	write := func(url string, comments []domain.PullRequestComment) {
		t.Helper()
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: 1, Review: domain.ReviewRequired,
			HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, nil, []domain.PullRequestReviewThread{
			{ThreadID: "th-" + url, Path: "main.go", Line: 7, Resolved: false, UpdatedAt: now},
		}, comments, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}

	write("pr/external-on", []domain.PullRequestComment{{
		ThreadID: "th-pr/external-on", ID: "c-ext-on", ReviewID: "gh-human-on", Author: "maintainer", Body: "please fix",
		Resolved: false, IsBot: false, CreatedAt: now, AutoInjectReview: true,
	}})
	write("pr/external-off", []domain.PullRequestComment{{
		ThreadID: "th-pr/external-off", ID: "c-ext-off", ReviewID: "gh-human-off", Author: "maintainer", Body: "please fix",
		Resolved: false, IsBot: false, CreatedAt: now, AutoInjectReview: false,
	}})
	write("pr/ao", []domain.PullRequestComment{{
		ThreadID: "th-pr/ao", ID: "c-ao", ReviewID: "gh-ao", Author: "ao", Body: "handled automatically",
		Resolved: false, IsBot: false, CreatedAt: now, AutoInjectReview: true,
	}})

	facts, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	byURL := map[string]domain.PRFacts{}
	for _, f := range facts {
		byURL[f.URL] = f
	}
	if got := byURL["pr/external-on"]; !got.ReviewComments || !got.ExternalComments {
		t.Fatalf("external unresolved comment should stay external when auto inject is on: %+v", got)
	}
	if got := byURL["pr/external-off"]; !got.ReviewComments || !got.ExternalComments {
		t.Fatalf("external unresolved comment should stay external when auto inject is off: %+v", got)
	}
	if got := byURL["pr/ao"]; !got.ReviewComments || got.ExternalComments {
		t.Fatalf("AO-authored comment should not surface as external input: %+v", got)
	}
}

func TestListPRFactsForSessionIgnoresHumanVerdictsFromAnOlderHead(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	write := func(url, headSHA string, reviews []domain.PullRequestReview) {
		t.Helper()
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: 1, Review: domain.ReviewApproved,
			HeadSHA: headSHA, UpdatedAt: now, ObservedAt: now,
		}, nil, reviews, nil, nil, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}

	write("pr/stale", "head2", []domain.PullRequestReview{
		{ID: "gh-stale", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now, TargetSHA: "head1"},
	})
	write("pr/current", "head2", []domain.PullRequestReview{
		{ID: "gh-current", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now, TargetSHA: "head2"},
	})
	write("pr/legacy", "head2", []domain.PullRequestReview{
		{ID: "gh-legacy", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now, TargetSHA: ""},
	})

	facts, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	byURL := map[string]domain.PRFacts{}
	for _, f := range facts {
		byURL[f.URL] = f
	}
	if got := byURL["pr/stale"]; got.ExternalApproved {
		t.Fatalf("stale approval on an older head counted for current readiness: %+v", got)
	}
	if got := byURL["pr/current"]; !got.ExternalApproved {
		t.Fatalf("current-head approval was lost: %+v", got)
	}
	if got := byURL["pr/legacy"]; !got.ExternalApproved {
		t.Fatalf("legacy approval with empty target_sha should remain compatible: %+v", got)
	}
}

func TestPRFactsRequireProofBeforeClearingChangesRequested(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	cases := []struct {
		url, provider string
		reviews       []domain.PullRequestReview
		wantStale     bool
	}{
		{"pr/old-head", "github", []domain.PullRequestReview{{ID: "old-1", Author: "human", State: domain.ReviewChangesRequest, TargetSHA: "head1", SubmittedAt: now}}, true},
		{"pr/current-bot", "github", []domain.PullRequestReview{
			{ID: "old-2", Author: "human", State: domain.ReviewChangesRequest, TargetSHA: "head1", SubmittedAt: now},
			{ID: "bot-2", Author: "bot", IsBot: true, State: domain.ReviewChangesRequest, TargetSHA: "head2", SubmittedAt: now.Add(time.Second)},
		}, false},
		{"pr/superseded-current-bot", "github", []domain.PullRequestReview{
			{ID: "old-5", Author: "human", State: domain.ReviewChangesRequest, TargetSHA: "head1", SubmittedAt: now},
			{ID: "bot-5-request", Author: "bot", IsBot: true, State: domain.ReviewChangesRequest, TargetSHA: "head2", SubmittedAt: now.Add(time.Second)},
			{ID: "bot-5-approval", Author: "bot", IsBot: true, State: domain.ReviewApproved, TargetSHA: "head2", SubmittedAt: now.Add(2 * time.Second)},
		}, true},
		{"pr/gitlab", "gitlab", []domain.PullRequestReview{{ID: "old-3", Author: "human", State: domain.ReviewChangesRequest, TargetSHA: "head1", SubmittedAt: now}}, false},
		{"pr/unknown-head", "github", []domain.PullRequestReview{
			{ID: "old-4", Author: "human", State: domain.ReviewChangesRequest, TargetSHA: "head1", SubmittedAt: now},
			{ID: "unknown-4", Author: "bot", IsBot: true, State: domain.ReviewChangesRequest, SubmittedAt: now.Add(time.Second)},
		}, false},
	}
	for _, tc := range cases {
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: tc.url, SessionID: rec.ID, Number: 1, Provider: tc.provider,
			Review: domain.ReviewChangesRequest, HeadSHA: "head2", UpdatedAt: now, ObservedAt: now,
		}, nil, tc.reviews, nil, nil, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", tc.url, err)
		}
	}
	check := func(facts []domain.PRFacts) {
		t.Helper()
		byURL := map[string]domain.PRFacts{}
		for _, fact := range facts {
			byURL[fact.URL] = fact
		}
		for _, tc := range cases {
			if got, ok := byURL[tc.url]; !ok || got.StaleChangesRequested != tc.wantStale {
				t.Fatalf("%s stale proof = %+v, want %v", tc.url, got, tc.wantStale)
			}
		}
	}
	facts, err := s.ListPRFactsForSession(ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	check(facts)
	batch, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{rec.ID})
	if err != nil {
		t.Fatal(err)
	}
	check(batch[rec.ID])
}

func TestListCurrentHeadReviewRunsForSessionsKeepsLatestRunPerHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	first, _ := s.CreateSession(ctx, sampleRecord("mer"))
	second, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	seedReview := func(rec domain.SessionRecord) {
		t.Helper()
		prURL := "pr/" + string(rec.ID)
		reviewID := "rev-" + string(rec.ID)
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: prURL, SessionID: rec.ID, Number: 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertReview(ctx, domain.Review{
			ID: reviewID, SessionID: rec.ID, ProjectID: "mer", Harness: "claude-code",
			PRURL: prURL, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}
	seedReview(first)
	seedReview(second)

	insert := func(id string, sessionID domain.SessionID, reviewID string, harness domain.ReviewerHarness, createdAt time.Time, verdict domain.ReviewVerdict) {
		t.Helper()
		if err := s.InsertReviewRun(ctx, domain.ReviewRun{
			ID: id, ReviewID: reviewID, SessionID: sessionID, Harness: harness,
			PRURL: "pr/" + string(sessionID), TargetSHA: "head1", Status: domain.ReviewRunCompleted,
			Verdict: verdict, CreatedAt: createdAt,
		}); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	insert("run-old", first.ID, "rev-"+string(first.ID), "claude-code", now, domain.VerdictChangesRequested)
	insert("run-new", first.ID, "rev-"+string(first.ID), "codex", now.Add(time.Second), domain.VerdictApproved)
	insert("run-other", first.ID, "rev-"+string(first.ID), "claude-code", now.Add(2*time.Second), domain.VerdictApproved)
	insert("run-second", second.ID, "rev-"+string(second.ID), "claude-code", now, domain.VerdictApproved)

	got, err := s.ListCurrentHeadReviewRunsForSessions(ctx, []domain.SessionID{first.ID, second.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(got[first.ID]) != 2 || len(got[second.ID]) != 1 {
		t.Fatalf("batched runs = %+v", got)
	}

	byHarness := map[domain.ReviewerHarness]domain.ReviewVerdict{}
	for _, run := range got[first.ID] {
		if run.SessionID != first.ID {
			t.Fatalf("run session = %q, want %q", run.SessionID, first.ID)
		}
		byHarness[run.Harness] = run.Verdict
	}
	if byHarness["claude-code"] != domain.VerdictApproved || byHarness["codex"] != domain.VerdictApproved {
		t.Fatalf("first session runs = %+v, want latest per harness", got[first.ID])
	}
	if got[second.ID][0].Verdict != domain.VerdictApproved {
		t.Fatalf("second session verdict = %+v, want approved", got[second.ID][0])
	}
}

func TestListPRFactsForSessionsIgnoreOlderHeadHumanVerdicts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	first, _ := s.CreateSession(ctx, sampleRecord("mer"))
	second, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/stale", SessionID: first.ID, Number: 1, Review: domain.ReviewApproved,
		HeadSHA: "head2", UpdatedAt: now, ObservedAt: now,
	}, nil, []domain.PullRequestReview{
		{ID: "gh-stale", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now, TargetSHA: "head1"},
	}, nil, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/current", SessionID: second.ID, Number: 2, Review: domain.ReviewApproved,
		HeadSHA: "head2", UpdatedAt: now, ObservedAt: now,
	}, nil, []domain.PullRequestReview{
		{ID: "gh-current", Author: "maintainer", State: domain.ReviewApproved, SubmittedAt: now, TargetSHA: "head2"},
	}, nil, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	got, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{first.ID, second.ID})
	if err != nil {
		t.Fatal(err)
	}
	if facts := got[first.ID]; len(facts) != 1 || facts[0].ExternalApproved {
		t.Fatalf("stale batch approval counted: %+v", facts)
	}
	if facts := got[second.ID]; len(facts) != 1 || !facts[0].ExternalApproved {
		t.Fatalf("current-head batch approval lost: %+v", facts)
	}
}

func TestListPRFactsForSessionsSplitExternalCommentsFromAOInjectedComments(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	first, _ := s.CreateSession(ctx, sampleRecord("mer"))
	second, _ := s.CreateSession(ctx, sampleRecord("mer"))
	third, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/external-on", SessionID: first.ID, Number: 1, Review: domain.ReviewRequired,
		HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, []domain.PullRequestReviewThread{
		{ThreadID: "th-external-on", Path: "main.go", Line: 5, Resolved: false, UpdatedAt: now},
	}, []domain.PullRequestComment{{
		ThreadID: "th-external-on", ID: "c-ext-on", ReviewID: "gh-human-on", Author: "maintainer", Body: "please fix",
		Resolved: false, IsBot: false, CreatedAt: now, AutoInjectReview: true,
	}}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/external-off", SessionID: second.ID, Number: 2, Review: domain.ReviewRequired,
		HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, []domain.PullRequestReviewThread{
		{ThreadID: "th-external-off", Path: "main.go", Line: 8, Resolved: false, UpdatedAt: now},
	}, []domain.PullRequestComment{{
		ThreadID: "th-external-off", ID: "c-ext-off", ReviewID: "gh-human-off", Author: "maintainer", Body: "please fix",
		Resolved: false, IsBot: false, CreatedAt: now, AutoInjectReview: false,
	}}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-ao", SessionID: third.ID, ProjectID: "mer", Harness: "claude-code",
		PRURL: "pr/ao", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{
		ID: "run-ao", ReviewID: "rev-ao", SessionID: third.ID, Harness: "claude-code",
		PRURL: "pr/ao", TargetSHA: "head1", Status: domain.ReviewRunCompleted,
		Verdict: domain.VerdictChangesRequested, GithubReviewID: "gh-ao", CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/ao", SessionID: third.ID, Number: 3, Review: domain.ReviewRequired,
		HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, []domain.PullRequestReviewThread{
		{ThreadID: "th-ao", Path: "main.go", Line: 11, Resolved: false, UpdatedAt: now},
	}, []domain.PullRequestComment{{
		ThreadID: "th-ao", ID: "c-ao", ReviewID: "gh-ao", Author: "ao", Body: "handled automatically",
		Resolved: false, IsBot: false, CreatedAt: now, AutoInjectReview: false,
	}}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	got, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{first.ID, second.ID, third.ID})
	if err != nil {
		t.Fatal(err)
	}
	if facts := got[first.ID]; len(facts) != 1 || !facts[0].ExternalComments {
		t.Fatalf("external batch comments lost when auto inject is on: %+v", facts)
	}
	if facts := got[second.ID]; len(facts) != 1 || !facts[0].ExternalComments {
		t.Fatalf("external batch comments lost when auto inject is off: %+v", facts)
	}
	if facts := got[third.ID]; len(facts) != 1 || facts[0].ExternalComments || !facts[0].ReviewComments {
		t.Fatalf("AO batch comments should stay non-external while review comments remain true: %+v", facts)
	}
}

// A review thread only bots wrote (Copilot, or a GitHub App replying for a
// person) still blocks the merge while it is open, so the board sees it even
// though the human-comment flags leave it out. Both PR-facts reads agree.
func TestListPRFactsReportsUnresolvedThreadsBotsWrote(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	write := func(url string, number int, resolved bool) {
		t.Helper()
		thread := "th-" + url
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: number, Review: domain.ReviewRequired,
			HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, nil, []domain.PullRequestReviewThread{
			{ThreadID: thread, Path: "main.go", Line: 3, Resolved: resolved, IsBot: true, UpdatedAt: now},
		}, []domain.PullRequestComment{{
			ThreadID: thread, ID: "c-" + url, Author: "copilot-pull-request-reviewer", Body: "not archived",
			Resolved: resolved, IsBot: true, CreatedAt: now,
		}}, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}
	write("pr/bot-open", 1, false)
	write("pr/bot-resolved", 2, true)

	check := func(read string, facts []domain.PRFacts) {
		t.Helper()
		byURL := map[string]domain.PRFacts{}
		for _, f := range facts {
			byURL[f.URL] = f
		}
		if got := byURL["pr/bot-open"]; !got.UnresolvedThreads || got.ReviewComments {
			t.Fatalf("%s: open bot thread = threads %v, review comments %v; want true, false", read, got.UnresolvedThreads, got.ReviewComments)
		}
		if got := byURL["pr/bot-resolved"]; got.UnresolvedThreads {
			t.Fatalf("%s: resolved bot thread reported as unresolved", read)
		}
	}
	single, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	check("single", single)
	batch, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{r.ID})
	if err != nil {
		t.Fatal(err)
	}
	check("batch", batch[r.ID])
}

// HasChecks follows the checks recorded for the PR, so the board can tell a
// repository with no checks from a run that lists its checks (a cancelled one).
func TestListPRFactsReportsWhetherChecksExist(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	write := func(url string, number int, checks []domain.PullRequestCheck) {
		t.Helper()
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: number, CI: domain.CIUnknown,
			HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, checks, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}
	write("pr/none", 1, nil)
	write("pr/cancelled", 2, []domain.PullRequestCheck{{Name: "build", CommitHash: "head1", Status: domain.PRCheckCancelled, CreatedAt: now}})
	// Checks of an earlier head are kept, but say nothing about this one.
	write("pr/older", 3, []domain.PullRequestCheck{{Name: "build", CommitHash: "head0", Status: domain.PRCheckPassed, CreatedAt: now}})
	for name, read := range map[string]func() ([]domain.PRFacts, error){
		"single": func() ([]domain.PRFacts, error) { return s.ListPRFactsForSession(ctx, r.ID) },
		"batch": func() ([]domain.PRFacts, error) {
			facts, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{r.ID})
			return facts[r.ID], err
		},
	} {
		facts, err := read()
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]bool{}
		for _, f := range facts {
			got[f.URL] = f.HasChecks
		}
		if got["pr/none"] || !got["pr/cancelled"] || got["pr/older"] {
			t.Fatalf("%s: has checks = %v, want only the cancelled run on the current head", name, got)
		}
	}
}

// The board reads when the agent was told about the merge conflict on a PR's
// current head from Lifecycle's nudge record; a record about an older head
// says nothing about this one. Both PR-facts reads agree.
func TestListPRFactsReportsWhenTheCurrentConflictWasRaised(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	raised := now.Add(-20 * time.Minute)

	for number, url := range map[int]string{1: "pr/current", 2: "pr/older"} {
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: number, HeadSHA: "head-now", Mergeability: domain.MergeConflicting,
			UpdatedAt: now, ObservedAt: now,
		}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
			t.Fatal(err)
		}
	}
	record := func(url, head string) string {
		key := domain.MergeConflictNudgeKey(url)
		raw, err := json.Marshal(domain.NudgeLog{
			Seen:   map[string]string{key: domain.MergeConflictNudgeSignature(domain.MergeConflicting, head)},
			SentAt: map[string]time.Time{key: raised},
		})
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if err := s.UpdatePRLastNudgeSignature(ctx, "pr/current", record("pr/current", "head-now")); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdatePRLastNudgeSignature(ctx, "pr/older", record("pr/older", "head-before")); err != nil {
		t.Fatal(err)
	}

	check := func(read string, facts []domain.PRFacts) {
		t.Helper()
		byURL := map[string]domain.PRFacts{}
		for _, f := range facts {
			byURL[f.URL] = f
		}
		if got := byURL["pr/current"].ConflictNudgedAt; !got.Equal(raised) {
			t.Fatalf("%s: current-head conflict raised at %v, want %v", read, got, raised)
		}
		if got := byURL["pr/older"].ConflictNudgedAt; !got.IsZero() {
			t.Fatalf("%s: a record about an older head read as raised at %v", read, got)
		}
	}
	single, err := s.ListPRFactsForSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	check("single", single)
	batch, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{r.ID})
	if err != nil {
		t.Fatal(err)
	}
	check("batch", batch[r.ID])
}

// An unresolved thread waits on the agent until its newest comment is the PR
// author's, the account the agent posts with; immybot-365's proof-request
// threads, answered and left open, wait on the reviewer instead.
func TestListPRFactsReportsThreadsAwaitingTheAgent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	write := func(url string, number int, replied ...bool) {
		t.Helper()
		var threads []domain.PullRequestReviewThread
		var comments []domain.PullRequestComment
		for i, reply := range replied {
			thread := fmt.Sprintf("th-%s-%d", url, i)
			threads = append(threads, domain.PullRequestReviewThread{ThreadID: thread, Path: "main.go", Line: 3, IsBot: true, UpdatedAt: now})
			comments = append(comments, domain.PullRequestComment{ThreadID: thread, ID: thread + "-ask", Author: "wopr-review", Body: "prove it", IsBot: true, File: "main.go", CreatedAt: now})
			if reply {
				comments = append(comments, domain.PullRequestComment{ThreadID: thread, ID: thread + "-reply", Author: "Darrenator", Body: "Proof attached.", File: "main.go", CreatedAt: now.Add(time.Minute)})
			}
		}
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: url, SessionID: r.ID, Number: number, Author: "darrenator", HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, nil, threads, comments, ports.ReviewWriteReplace); err != nil {
			t.Fatalf("write %s: %v", url, err)
		}
	}
	write("pr/answered", 1, true, true)
	write("pr/one-left", 2, true, false)
	for name, read := range map[string]func() ([]domain.PRFacts, error){
		"single": func() ([]domain.PRFacts, error) { return s.ListPRFactsForSession(ctx, r.ID) },
		"batch": func() ([]domain.PRFacts, error) {
			facts, err := s.ListPRFactsForSessions(ctx, []domain.SessionID{r.ID})
			return facts[r.ID], err
		},
	} {
		facts, err := read()
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]domain.PRFacts{}
		for _, f := range facts {
			got[f.URL] = f
		}
		if f := got["pr/answered"]; !f.UnresolvedThreads || !f.ThreadsAnswered {
			t.Fatalf("%s: answered = threads %v, answered %v; want both", name, f.UnresolvedThreads, f.ThreadsAnswered)
		}
		if f := got["pr/one-left"]; !f.UnresolvedThreads || f.ThreadsAnswered {
			t.Fatalf("%s: a thread the agent has not answered reads as answered", name)
		}
	}
}
