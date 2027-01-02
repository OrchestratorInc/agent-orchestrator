package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/cdc"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A check can change status on the same commit (in_progress -> failed) via
// UpsertPRCheck's ON CONFLICT DO UPDATE. CDC must emit on that transition, not
// only on the first insert — otherwise live clients never see the status change.
func TestPRChecksCDC_EmitsOnInsertAndStatusUpdate(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	url := "https://example/pr/1"
	now := time.Now()
	mustCheck := func(status domain.PRCheckStatus) {
		if err := s.WritePR(ctx, domain.PullRequest{URL: url, SessionID: rec.ID, Number: 1, UpdatedAt: now}, []domain.PullRequestCheck{{Name: "build", CommitHash: "c1", Status: status, CreatedAt: now}}, nil); err != nil {
			t.Fatal(err)
		}
	}
	mustCheck("in_progress") // insert  -> event
	mustCheck("failed")      // status change on same commit (update) -> event
	mustCheck("failed")      // no-op re-poll (status unchanged) -> NO event

	rows, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var checkEvents []cdc.Event
	for _, r := range rows {
		if r.Type == "pr_check_recorded" {
			checkEvents = append(checkEvents, r)
		}
	}
	if len(checkEvents) != 2 {
		t.Fatalf("want 2 check CDC events (insert + status change, no-op suppressed), got %d", len(checkEvents))
	}
	if !strings.Contains(string(checkEvents[1].Payload), `"status":"failed"`) {
		t.Fatalf("the update event should carry the new status, got %q", checkEvents[1].Payload)
	}
}

func TestPRChecksSameNameKeepsActionableLinkUntilAllPass(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	pr := domain.PullRequest{URL: "https://example/pr/2", SessionID: rec.ID, Number: 2, HeadSHA: "head", CI: domain.CIFailing, UpdatedAt: time.Now()}
	failed := domain.PullRequestCheck{Name: "lint", CommitHash: "head", Status: domain.PRCheckCancelled, URL: "https://example/check/cancelled", CreatedAt: pr.UpdatedAt}
	passed := domain.PullRequestCheck{Name: "lint", CommitHash: "head", Status: domain.PRCheckPassed, URL: "https://example/check/passed", CreatedAt: pr.UpdatedAt}
	if err := s.WritePR(ctx, pr, []domain.PullRequestCheck{failed, passed}, nil); err != nil {
		t.Fatal(err)
	}
	checks, err := s.ListChecks(ctx, pr.URL)
	if err != nil || len(checks) != 1 || checks[0].Status != domain.PRCheckCancelled || checks[0].URL != failed.URL {
		t.Fatalf("same-name checks = %+v, err %v; want current cancelled link", checks, err)
	}
	pr.CI = domain.CIPassing
	if err := s.WritePR(ctx, pr, []domain.PullRequestCheck{passed}, nil); err != nil {
		t.Fatal(err)
	}
	checks, err = s.ListChecks(ctx, pr.URL)
	if err != nil || len(checks) != 1 || checks[0].Status != domain.PRCheckPassed || checks[0].URL != passed.URL {
		t.Fatalf("replacement checks = %+v, err %v; want passed link", checks, err)
	}
}

func TestPRReviewThreadsCDC_EmitsOnInsertAndResolvedTransition(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://example/pr/9", SessionID: rec.ID, Number: 9, UpdatedAt: now}

	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{{
		ThreadID: "t1", Path: "main.go", Line: 7, IsBot: true, SemanticHash: "v1", UpdatedAt: now,
	}}, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{{
		ThreadID: "t1", Path: "main.go", Line: 8, Resolved: true, IsBot: true, SemanticHash: "v2", UpdatedAt: now.Add(time.Second),
	}}, nil, ports.ReviewWriteMerge); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{{
		ThreadID: "t1", Path: "main.go", Line: 9, Resolved: true, IsBot: true, SemanticHash: "v3", UpdatedAt: now.Add(2 * time.Second),
	}}, nil, ports.ReviewWriteMerge); err != nil {
		t.Fatal(err)
	}

	rows, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var added, resolved []cdc.Event
	for _, r := range rows {
		switch r.Type {
		case cdc.EventPRReviewThreadAdded:
			added = append(added, r)
		case cdc.EventPRReviewThreadResolved:
			resolved = append(resolved, r)
		}
	}
	if len(added) != 1 {
		t.Fatalf("want 1 review-thread added CDC event, got %d", len(added))
	}
	if len(resolved) != 1 {
		t.Fatalf("want 1 review-thread resolved CDC event (resolved transition only), got %d", len(resolved))
	}

	var addPayload map[string]any
	if err := json.Unmarshal(added[0].Payload, &addPayload); err != nil {
		t.Fatalf("added payload JSON: %v", err)
	}
	if addPayload["thread"] != "t1" || addPayload["isBot"] != true || addPayload["resolved"] != false {
		t.Fatalf("added payload = %#v", addPayload)
	}
	var resolvedPayload map[string]any
	if err := json.Unmarshal(resolved[0].Payload, &resolvedPayload); err != nil {
		t.Fatalf("resolved payload JSON: %v", err)
	}
	if resolvedPayload["thread"] != "t1" || resolvedPayload["line"] != float64(8) || resolvedPayload["resolved"] != true {
		t.Fatalf("resolved payload = %#v", resolvedPayload)
	}
}

// Regression for the bug where pr_review_thread_resolved never fired on the
// common Replace path. Real-world polls take ReviewWriteReplace whenever the
// upstream listing is not paginated (provider observer sets Partial=false).
// The previous implementation did DELETE-all + UPSERT inside the tx, so every
// upsert hit the INSERT trigger and the UPDATE trigger that emits
// pr_review_thread_resolved never saw the resolved flip. The fix is a set-diff
// delete: upsert observed threads first (so unchanged thread_ids hit ON
// CONFLICT DO UPDATE and the UPDATE trigger fires), then prune the rows whose
// thread_id is no longer in the observed set.
func TestPRReviewThreadsCDC_EmitsResolvedOnReplacePoll(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://example/pr/55", SessionID: rec.ID, Number: 55, UpdatedAt: now}

	// First poll: seed via Replace (no Partial pagination). Same shape as the
	// real GitHub provider path when the review-thread listing fits in one page.
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{{
		ThreadID: "t1", Path: "main.go", Line: 7, IsBot: true, SemanticHash: "v1", UpdatedAt: now,
	}}, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	// Second poll: same thread, resolved flipped to true, also via Replace.
	// On the buggy code this fired the INSERT trigger again (because the
	// DELETE-all removed the row first) and the UPDATE trigger never saw the
	// resolved transition.
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{{
		ThreadID: "t1", Path: "main.go", Line: 7, Resolved: true, IsBot: true, SemanticHash: "v2", UpdatedAt: now.Add(time.Second),
	}}, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	rows, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var added, resolved []cdc.Event
	for _, r := range rows {
		switch r.Type {
		case cdc.EventPRReviewThreadAdded:
			added = append(added, r)
		case cdc.EventPRReviewThreadResolved:
			resolved = append(resolved, r)
		}
	}
	if len(added) != 1 {
		t.Fatalf("want 1 review-thread added CDC event (initial Replace insert), got %d", len(added))
	}
	if len(resolved) != 1 {
		t.Fatalf("want 1 review-thread resolved CDC event on the second Replace poll, got %d", len(resolved))
	}
	var payload map[string]any
	if err := json.Unmarshal(resolved[0].Payload, &payload); err != nil {
		t.Fatalf("resolved payload JSON: %v", err)
	}
	if payload["thread"] != "t1" || payload["resolved"] != true {
		t.Fatalf("resolved payload = %#v", payload)
	}
}

func TestReviewRunCDC_EmitsOnInsertAndLifecycleUpdates(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{
		ID:        "review-1",
		SessionID: rec.ID,
		ProjectID: rec.ProjectID,
		Harness:   domain.ReviewerClaudeCode,
		PRURL:     "https://example/pr/1",
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatal(err)
	}

	insertRun := func(id, targetSHA string, trigger domain.ReviewTriggerSource) {
		if err := s.InsertReviewRun(ctx, domain.ReviewRun{
			ID:               id,
			ReviewID:         review.ID,
			SessionID:        rec.ID,
			Harness:          review.Harness,
			TriggerSource:    trigger,
			PRURL:            review.PRURL,
			TargetSHA:        targetSHA,
			Status:           domain.ReviewRunRunning,
			Body:             "body",
			CreatedAt:        now,
			AutoInjectReview: true,
		}); err != nil {
			t.Fatal(err)
		}
	}

	insertRun("run-complete", "sha-1", domain.ReviewTriggerAuto)
	if ok, err := finishReviewRun(ctx, s, "run-complete", domain.ReviewRunCompleted, domain.VerdictApproved, "done", "gh-review-1", true); err != nil || !ok {
		t.Fatalf("complete update ok=%v err=%v", ok, err)
	}

	insertRun("run-failed", "sha-2", domain.ReviewTriggerManual)
	if ids, err := s.TransitionReviewRunsForOlderSHA(ctx, rec.ID, review.PRURL, "sha-new", domain.ActiveReviewRunStatuses, domain.ReviewRunSuperseded, domain.ReviewRunPatch{}); err != nil || len(ids) != 1 {
		t.Fatalf("supersede stale runs ids=%v err=%v", ids, err)
	}

	insertRun("run-cancelled", "sha-3", domain.ReviewTriggerManual)
	if ids, err := s.TransitionReviewRunsBySession(ctx, rec.ID, nil, domain.ActiveReviewRunStatuses, domain.ReviewRunCancelled, domain.ReviewRunPatch{CancelledBy: domain.ReviewCancelledByUser}); err != nil || len(ids) != 1 {
		t.Fatalf("cancel runs ids=%v err=%v", ids, err)
	}

	rows, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var created, updated []cdc.Event
	for _, r := range rows {
		switch r.Type {
		case cdc.EventReviewRunCreated:
			created = append(created, r)
		case cdc.EventReviewRunUpdated:
			updated = append(updated, r)
		}
	}
	if len(created) != 3 {
		t.Fatalf("want 3 review-run created events, got %d", len(created))
	}
	if len(updated) != 3 {
		t.Fatalf("want 3 review-run updated events, got %d", len(updated))
	}
	var createdPayload map[string]any
	if err := json.Unmarshal(created[0].Payload, &createdPayload); err != nil {
		t.Fatalf("created payload JSON: %v", err)
	}
	if createdPayload["sessionId"] != string(rec.ID) || createdPayload["targetSha"] != "sha-1" || createdPayload["triggerSource"] != "auto" {
		t.Fatalf("created payload = %#v", createdPayload)
	}
	var updatedPayload map[string]any
	if err := json.Unmarshal(updated[0].Payload, &updatedPayload); err != nil {
		t.Fatalf("updated payload JSON: %v", err)
	}
	if updatedPayload["id"] != "run-complete" || updatedPayload["status"] != "completed" || updatedPayload["githubReviewId"] != "gh-review-1" {
		t.Fatalf("updated payload = %#v", updatedPayload)
	}
}

func TestReviewerSurfaceAndConfigCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)

	cursor, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatal(err)
	}
	nextPayloads := func() []map[string]any {
		t.Helper()
		events, err := s.EventsAfter(ctx, cursor, 100)
		if err != nil {
			t.Fatal(err)
		}
		var out []map[string]any
		for _, ev := range events {
			cursor = ev.Seq
			if ev.Type != cdc.EventSessionUpdated || ev.SessionID != string(rec.ID) {
				continue
			}
			var payload map[string]any
			if err := json.Unmarshal(ev.Payload, &payload); err != nil {
				t.Fatalf("unmarshal payload: %v", err)
			}
			out = append(out, payload)
		}
		return out
	}

	if ok, err := s.SetSessionReviewerConfig(ctx, rec.ID, domain.ReviewerCodex, domain.AgentConfig{Model: "gpt-5"}, now); err != nil || !ok {
		t.Fatalf("SetSessionReviewerConfig: ok=%v err=%v", ok, err)
	}
	got := nextPayloads()
	if len(got) != 1 || got[0]["reviewerConfigChanged"] != true || got[0]["reviewerHarness"] != string(domain.ReviewerCodex) {
		t.Fatalf("reviewer config change events = %#v, want 1 reviewerConfigChanged event", got)
	}
	if ok, err := s.SetSessionReviewerConfig(ctx, rec.ID, domain.ReviewerCodex, domain.AgentConfig{Model: "gpt-5"}, now.Add(time.Second)); err != nil || !ok {
		t.Fatalf("SetSessionReviewerConfig no-op: ok=%v err=%v", ok, err)
	}
	if got := nextPayloads(); len(got) != 0 {
		t.Fatalf("unchanged reviewer config emitted %#v, want none", got)
	}
	if ok, err := s.SetSessionAutoReview(ctx, rec.ID, true, now.Add(2*time.Second)); err != nil || !ok {
		t.Fatalf("SetSessionAutoReview: ok=%v err=%v", ok, err)
	}
	got = nextPayloads()
	if len(got) != 1 || got[0]["reviewerConfigChanged"] != true || got[0]["autoReviewEnabled"] != true {
		t.Fatalf("auto-review toggle events = %#v, want 1 reviewerConfigChanged event", got)
	}

	review := domain.Review{
		ID:                    "rev-surface-1",
		SessionID:             rec.ID,
		ProjectID:             rec.ProjectID,
		Harness:               domain.ReviewerCodex,
		PRURL:                 "https://example/pr/1",
		ReviewerHandleID:      "codex-pane",
		ReviewerActivityState: domain.ActivityIdle,
		InterfaceMode:         domain.ReviewerInterfaceTUI,
		CreatedAt:             now,
		UpdatedAt:             now,
	}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatal(err)
	}
	got = nextPayloads()
	if len(got) != 1 || got[0]["reviewSurface"] != true || got[0]["reviewId"] != review.ID || got[0]["reviewerHandleId"] != "codex-pane" {
		t.Fatalf("review insert events = %#v, want 1 reviewSurface event", got)
	}
	if err := s.ClearReviewerHandleByHarness(ctx, rec.ID, domain.ReviewerCodex); err != nil {
		t.Fatal(err)
	}
	got = nextPayloads()
	if len(got) != 1 || got[0]["reviewSurface"] != true || got[0]["reviewerHandleId"] != "" {
		t.Fatalf("clear handle events = %#v, want 1 reviewSurface event with empty handle", got)
	}
	if err := s.ClearReviewerHandleByHarness(ctx, rec.ID, domain.ReviewerCodex); err != nil {
		t.Fatal(err)
	}
	if got := nextPayloads(); len(got) != 0 {
		t.Fatalf("redundant clear handle emitted %#v, want none", got)
	}
	if ok, err := s.UpdateReviewActivity(ctx, review.ID, domain.ActivityExited, "", ""); err != nil || !ok {
		t.Fatalf("UpdateReviewActivity: ok=%v err=%v", ok, err)
	}
	got = nextPayloads()
	if len(got) != 1 || got[0]["reviewSurface"] != true || got[0]["reviewerActivityState"] != string(domain.ActivityExited) {
		t.Fatalf("review activity events = %#v, want 1 reviewSurface event with exited activity", got)
	}
	if err := s.ArchiveReviewsBySession(ctx, rec.ID, now.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}
	got = nextPayloads()
	if len(got) != 1 || got[0]["reviewSurface"] != true || got[0]["isArchived"] != true {
		t.Fatalf("archive review events = %#v, want 1 reviewSurface event with isArchived=true", got)
	}
}

// Pruning regression: Replace must still drop threads that are no longer in
// the observed listing, otherwise stale rows accumulate. Seed two threads,
// then re-poll with only one; the missing thread must be gone, while the
// surviving thread still gets an UPDATE (not a fresh INSERT).
func TestPRReviewThreadsReplace_PrunesOrphansWithoutReinserting(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://example/pr/56", SessionID: rec.ID, Number: 56, UpdatedAt: now}

	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{
		{ThreadID: "keep", Path: "a.go", Line: 1, IsBot: true, SemanticHash: "k1", UpdatedAt: now},
		{ThreadID: "drop", Path: "b.go", Line: 2, IsBot: true, SemanticHash: "d1", UpdatedAt: now},
	}, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, []domain.PullRequestReviewThread{
		{ThreadID: "keep", Path: "a.go", Line: 1, Resolved: true, IsBot: true, SemanticHash: "k2", UpdatedAt: now.Add(time.Second)},
	}, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	got, err := s.ListPRReviewThreads(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ThreadID != "keep" || !got[0].Resolved {
		t.Fatalf("after prune want one resolved \"keep\" row, got %+v", got)
	}
	rows, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var added, resolved int
	for _, r := range rows {
		if r.Type == cdc.EventPRReviewThreadAdded {
			added++
		}
		if r.Type == cdc.EventPRReviewThreadResolved {
			resolved++
		}
	}
	// Two adds from poll 1 ("keep" and "drop"), no extra add on poll 2
	// (the surviving row went through ON CONFLICT DO UPDATE, not a fresh
	// INSERT), and one resolved transition from the kept row's flip.
	if added != 2 {
		t.Fatalf("want 2 added events across both polls, got %d", added)
	}
	if resolved != 1 {
		t.Fatalf("want 1 resolved event from the surviving thread's flip, got %d", resolved)
	}
}

// WritePR persists scalar facts, checks, and comments in one tx; all three
// should be queryable afterward.
func TestWritePR_PersistsScalarsChecksAndComments(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	url := "https://example/pr/7"
	now := time.Now()

	err = s.WritePR(ctx,
		domain.PullRequest{URL: url, SessionID: rec.ID, Number: 7, CI: domain.CIFailing, UpdatedAt: now},
		[]domain.PullRequestCheck{{Name: "build", CommitHash: "c1", Status: "failed", CreatedAt: now}},
		[]domain.PullRequestComment{{ID: "1", Author: "reviewer", Body: "use a const", CreatedAt: now}},
	)
	if err != nil {
		t.Fatal(err)
	}

	pr, ok, err := s.GetPR(ctx, url)
	if err != nil || !ok || pr.CI != domain.CIFailing {
		t.Fatalf("scalar facts not persisted: ok=%v ci=%q err=%v", ok, pr.CI, err)
	}
	if checks, _ := s.ListChecks(ctx, url); len(checks) != 1 || checks[0].Status != "failed" {
		t.Fatalf("check not persisted: %+v", checks)
	}
	if comments, _ := s.ListPRComments(ctx, url); len(comments) != 1 || comments[0].Body != "use a const" {
		t.Fatalf("comment not persisted: %+v", comments)
	}
}

func TestClaimPR_CreatesMovesAndGuardsActiveOwner(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	first, _ := s.CreateSession(ctx, sampleRecord("mer"))
	second, _ := s.CreateSession(ctx, sampleRecord("mer"))
	url := "https://github.com/acme/repo/pull/42"
	pr := domain.PullRequest{URL: url, SessionID: first.ID, Number: 42, CI: domain.CIPassing, Mergeability: domain.MergeMergeable, UpdatedAt: time.Now().UTC()}

	out, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, true)
	if err != nil {
		t.Fatalf("initial claim: %v", err)
	}
	if out.PreviousOwner != "" {
		t.Fatalf("new claim previous owner = %q", out.PreviousOwner)
	}
	got, ok, err := s.GetPR(ctx, url)
	if err != nil || !ok || got.SessionID != first.ID || got.Number != 42 {
		t.Fatalf("claimed row = %+v ok=%v err=%v", got, ok, err)
	}

	pr.SessionID = second.ID
	if _, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, false); !errors.Is(err, ports.ErrPRClaimedByActiveSession) {
		t.Fatalf("no-takeover err = %v, want ErrPRClaimedByActiveSession", err)
	}
	got, _, _ = s.GetPR(ctx, url)
	if got.SessionID != first.ID {
		t.Fatalf("active-owner refusal moved row to %s", got.SessionID)
	}

	out, err = s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, true)
	if err != nil {
		t.Fatalf("takeover: %v", err)
	}
	if out.PreviousOwner != first.ID || out.OwnerTerminated {
		t.Fatalf("takeover outcome = %+v", out)
	}
	got, _, _ = s.GetPR(ctx, url)
	if got.SessionID != second.ID {
		t.Fatalf("takeover row owner = %s, want %s", got.SessionID, second.ID)
	}
}

func TestClaimPRSnapshotsDisabledSessionAutoInjectCI(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	record := sampleRecord("mer")
	record.AutoInjectCI = false
	owner, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatal(err)
	}
	pr := domain.PullRequest{
		URL:       "https://github.com/acme/repo/pull/124",
		SessionID: owner.ID,
		Number:    124,
		CI:        domain.CIFailing,
		UpdatedAt: time.Now().UTC(),
	}

	if _, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, true); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok {
		t.Fatalf("get claimed PR: ok=%v err=%v", ok, err)
	}
	if got.AutoInjectCI {
		t.Fatal("claimed PR did not snapshot the session's disabled CI injection policy")
	}
}

// A session reviewing someone else's PR turns CI fixing off before claiming it.
// When the PR row already exists from an earlier, finished owner whose switch
// was on, the claim must apply the new owner's switch, not keep the old one.
func TestClaimPRTakeoverAppliesNewOwnerAutoInjectCI(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	firstRecord := sampleRecord("mer")
	firstRecord.AutoInjectCI = true
	first, err := s.CreateSession(ctx, firstRecord)
	if err != nil {
		t.Fatal(err)
	}
	reviewerRecord := sampleRecord("mer")
	reviewerRecord.AutoInjectCI = false
	reviewerRecord.AutoInjectConflicts = false
	reviewer, err := s.CreateSession(ctx, reviewerRecord)
	if err != nil {
		t.Fatal(err)
	}
	pr := domain.PullRequest{
		URL:       "https://github.com/acme/repo/pull/125",
		SessionID: first.ID,
		Number:    125,
		CI:        domain.CIFailing,
		UpdatedAt: time.Now().UTC(),
	}
	if _, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, true); err != nil {
		t.Fatal(err)
	}
	if got, _, _ := s.GetPR(ctx, pr.URL); !got.AutoInjectCI {
		t.Fatal("first claim did not snapshot the enabled CI injection policy")
	}
	first.IsTerminated = true
	first.UpdatedAt = time.Now().UTC().Truncate(time.Second)
	if err := s.UpdateSession(ctx, first); err != nil {
		t.Fatal(err)
	}

	pr.SessionID = reviewer.ID
	if _, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, false); err != nil {
		t.Fatalf("claim from terminated owner: %v", err)
	}
	got, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok {
		t.Fatalf("get claimed PR: ok=%v err=%v", ok, err)
	}
	if got.SessionID != reviewer.ID {
		t.Fatalf("owner = %s, want %s", got.SessionID, reviewer.ID)
	}
	if got.AutoInjectCI {
		t.Fatal("claimed PR kept the previous owner's enabled CI injection policy")
	}
	if got.AutoInjectConflicts {
		t.Fatal("claimed PR kept the previous owner's enabled merge-conflict policy")
	}
}

func TestClaimPRCreatedCDCUsesClaimReviewDecision(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	url := "https://github.com/acme/repo/pull/123"
	pr := domain.PullRequest{
		URL:       url,
		SessionID: rec.ID,
		Number:    123,
		Review:    domain.ReviewChangesRequest,
		UpdatedAt: time.Now().UTC(),
	}
	if _, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, true); err != nil {
		t.Fatal(err)
	}

	events, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, ev := range events {
		if ev.Type != cdc.EventPRCreated {
			continue
		}
		if !strings.Contains(string(ev.Payload), `"review":"changes_requested"`) {
			t.Fatalf("pr_created payload review not from claim: %s", ev.Payload)
		}
		return
	}
	t.Fatalf("no pr_created event found; events=%v", events)
}

func TestClaimPR_TakesOverTerminatedOwnerAndEmitsSessionChangedCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	first, _ := s.CreateSession(ctx, sampleRecord("mer"))
	second, _ := s.CreateSession(ctx, sampleRecord("mer"))
	url := "https://github.com/acme/repo/pull/99"
	pr := domain.PullRequest{URL: url, SessionID: first.ID, Number: 99, CI: domain.CIPassing, UpdatedAt: time.Now().UTC()}
	if _, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, true); err != nil {
		t.Fatal(err)
	}
	first.IsTerminated = true
	first.UpdatedAt = time.Now().UTC().Truncate(time.Second)
	if err := s.UpdateSession(ctx, first); err != nil {
		t.Fatal(err)
	}

	pr.SessionID = second.ID
	out, err := s.ClaimPR(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve, false)
	if err != nil {
		t.Fatalf("terminated takeover: %v", err)
	}
	if out.PreviousOwner != first.ID || !out.OwnerTerminated {
		t.Fatalf("terminated outcome = %+v", out)
	}

	events, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var changed []cdc.Event
	for _, ev := range events {
		if ev.Type == "pr_session_changed" {
			changed = append(changed, ev)
		}
	}
	if len(changed) != 1 {
		t.Fatalf("pr_session_changed events = %d, want 1; all=%v", len(changed), events)
	}
	if changed[0].SessionID != string(second.ID) || !strings.Contains(string(changed[0].Payload), `"fromSession":"`+string(first.ID)+`"`) || !strings.Contains(string(changed[0].Payload), `"toSession":"`+string(second.ID)+`"`) {
		t.Fatalf("bad change event: %+v", changed[0])
	}
}
