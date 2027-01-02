package lifecycle

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type subscriptionFakeStore struct {
	*fakeStore
	subs       map[string]domain.PRSubscription
	details    map[string]domain.PullRequestDetails
	reserveErr error
	settleErr  error
}

func newSubscriptionFakeStore() *subscriptionFakeStore {
	return &subscriptionFakeStore{
		fakeStore: newFakeStore(),
		subs:      map[string]domain.PRSubscription{},
		details:   map[string]domain.PullRequestDetails{},
	}
}

func (s *subscriptionFakeStore) ListActivePRSubscriptionsByPR(_ context.Context, prURL string) ([]domain.PRSubscription, error) {
	var out []domain.PRSubscription
	for _, sub := range s.subs {
		if sub.PRURL == prURL && sub.ClosedAt.IsZero() {
			out = append(out, sub)
		}
	}
	return out, nil
}

func (s *subscriptionFakeStore) ListPRSubscriptionsBySession(_ context.Context, id domain.SessionID, includeClosed bool) ([]domain.PRSubscription, error) {
	var out []domain.PRSubscription
	for _, sub := range s.subs {
		if sub.SessionID == id && (includeClosed || sub.ClosedAt.IsZero()) {
			out = append(out, sub)
		}
	}
	return out, nil
}

func (s *subscriptionFakeStore) UpdatePRSubscriptionBaseline(_ context.Context, id string, baseline domain.PRSubscriptionBaseline) error {
	sub, ok := s.subs[id]
	if ok && sub.Status == domain.PRSubscriptionActive {
		sub.Baseline = baseline
		s.subs[id] = sub
	}
	return nil
}

func (s *subscriptionFakeStore) ClosePRSubscription(_ context.Context, id string, status domain.PRSubscriptionStatus, firedEvent domain.PRSubscriptionEvent, firedSummary string, at time.Time) (bool, error) {
	sub, ok := s.subs[id]
	if !ok || !sub.ClosedAt.IsZero() {
		return false, nil
	}
	sub.Status = status
	sub.FiredEvent = firedEvent
	sub.FiredSummary = firedSummary
	sub.ClosedAt = at
	s.subs[id] = sub
	return true, nil
}

func (s *subscriptionFakeStore) ReservePRSubscription(_ context.Context, sub domain.PRSubscription) (bool, error) {
	if s.reserveErr != nil {
		return false, s.reserveErr
	}
	row, ok := s.subs[sub.ID]
	if !ok || row.Status != domain.PRSubscriptionActive {
		return false, nil
	}
	row.Status, row.DeliveryID, row.DeliveryHead, row.DeliveryCI = domain.PRSubscriptionPending, sub.DeliveryID, sub.DeliveryHead, sub.DeliveryCI
	row.FiredEvent, row.FiredSummary = sub.FiredEvent, sub.FiredSummary
	s.subs[sub.ID] = row
	return true, nil
}

func (s *subscriptionFakeStore) ListPRSubscriptionDelivery(_ context.Context, deliveryID string) ([]domain.PRSubscription, error) {
	var out []domain.PRSubscription
	for _, sub := range s.subs {
		if deliveryID != "" && sub.DeliveryID == deliveryID {
			out = append(out, sub)
		}
	}
	return out, nil
}

func (s *subscriptionFakeStore) SettlePRSubscriptionDelivery(ctx context.Context, id domain.SessionID, deliveryID string, acceptedAt time.Time) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.settleErr != nil {
		return s.settleErr
	}
	for key, sub := range s.subs {
		if sub.SessionID != id || sub.DeliveryID != deliveryID || sub.Status != domain.PRSubscriptionPending {
			continue
		}
		if acceptedAt.IsZero() {
			sub.Status, sub.DeliveryID, sub.DeliveryHead, sub.DeliveryCI = domain.PRSubscriptionActive, "", "", ""
			sub.FiredEvent, sub.FiredSummary = "", ""
		} else {
			sub.Status, sub.ClosedAt = domain.PRSubscriptionFired, acceptedAt
		}
		s.subs[key] = sub
	}
	return nil
}

// observe stores the PR facts as the observer does before it calls the lifecycle, then applies the observation.
func (s *subscriptionFakeStore) observe(t *testing.T, m *Manager, owner domain.SessionID, o ports.SCMObservation) {
	t.Helper()
	s.prs[owner] = []domain.PullRequest{{
		URL: o.PR.URL, Number: o.PR.Number, SessionID: owner, HeadSHA: o.PR.HeadSHA, SourceBranch: "feat/x",
		CI: domain.CIState(o.CI.Summary), Draft: o.PR.Draft, Merged: o.PR.Merged, Closed: o.PR.Closed,
		Review: domain.ReviewDecision(o.Review.Decision), Mergeability: domain.Mergeability(o.Mergeability.State),
	}}
	if err := m.ApplySCMObservation(ctx, owner, o); err != nil {
		t.Fatal(err)
	}
}

func (s *subscriptionFakeStore) GetPRDetails(_ context.Context, prURL string) (domain.PullRequestDetails, bool, error) {
	d, ok := s.details[prURL]
	return d, ok, nil
}

func TestPRSubscriptionWakesWorkerOnCIPassedAndMarksFiredOnce(t *testing.T) {
	st := newSubscriptionFakeStore()
	msg := &fakeMessenger{}
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	m := New(st, msg)
	m.clock = func() time.Time { return now }

	prURL := "https://github.com/acme/repo/pull/42"
	st.sessions["mer-1"] = working("mer-1")
	st.subs["sub_1"] = domain.PRSubscription{
		ID:        "sub_1",
		SessionID: "mer-1",
		PRURL:     prURL,
		PRNumber:  42,
		Events:    []domain.PRSubscriptionEvent{domain.PREventCIPassed},
		Note:      "Report green CI to the user",
		HeadSHA:   "sha-new",
		Baseline:  domain.PRSubscriptionBaseline{HeadSHA: "sha-old"},
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}

	// Stale pre-push head must not falsely fire ci_passed.
	staleObs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 42, HeadSHA: "sha-old"},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha-old"},
	}
	st.observe(t, m, "mer-1", staleObs)
	if got := msg.sent(); len(got) != 0 {
		t.Fatalf("stale head fired unexpectedly: %q", got)
	}

	// Expected head still pending must not fire, but marks SawExpectedHead.
	pendingObs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 42, HeadSHA: "sha-new"},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPending), HeadSHA: "sha-new"},
	}
	st.observe(t, m, "mer-1", pendingObs)
	if got := msg.sent(); len(got) != 0 || !st.subs["sub_1"].Baseline.SawExpectedHead {
		t.Fatalf("pending obs: sent=%q sawExpectedHead=%v", got, st.subs["sub_1"].Baseline.SawExpectedHead)
	}

	// Expected head passing fires once and marks the subscription fired.
	passObs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 42, HeadSHA: "sha-new"},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha-new", Checks: []ports.SCMCheckObservation{{Name: "ci-ok", Status: "passed"}}},
		Review:  ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)},
	}
	st.observe(t, m, "mer-1", passObs)
	got := msg.sent()
	if len(got) != 1 {
		t.Fatalf("sends = %d, want 1: %q", len(got), got)
	}
	for _, want := range []string{"PR watch fired (ci_passed)", "All 1 CI checks passed", "Your note: Report green CI to the user", prURL} {
		if !strings.Contains(got[0], want) {
			t.Errorf("wake message missing %q:\n%s", want, got[0])
		}
	}
	if st.subs["sub_1"].Status != domain.PRSubscriptionFired || st.subs["sub_1"].FiredEvent != domain.PREventCIPassed {
		t.Fatalf("subscription state = %+v", st.subs["sub_1"])
	}

	// Subsequent identical poll must not re-fire.
	st.observe(t, m, "mer-1", passObs)
	if len(msg.sent()) != 1 {
		t.Fatalf("subscription fired twice: %q", msg.sent())
	}
}

func TestPRSubscriptionCIFinishedFiresAfterNoChecksGrace(t *testing.T) {
	st := newSubscriptionFakeStore()
	msg := &fakeMessenger{}
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	m := New(st, msg)
	m.clock = func() time.Time { return now }

	prURL := "https://github.com/acme/repo/pull/7"
	st.sessions["mer-1"] = working("mer-1")
	st.subs["sub_nc"] = domain.PRSubscription{
		ID:        "sub_nc",
		SessionID: "mer-1",
		PRURL:     prURL,
		PRNumber:  7,
		Events:    []domain.PRSubscriptionEvent{domain.PREventCIFinished},
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}

	obs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 7, HeadSHA: "abcdef123456"},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIUnknown), HeadSHA: "abcdef123456", NoChecks: true},
	}
	st.observe(t, m, "mer-1", obs)
	if len(msg.sent()) != 0 {
		t.Fatalf("fired before grace elapsed: %q", msg.sent())
	}

	st.checks[prURL] = []domain.PullRequestCheck{{Name: "gone", CommitHash: "abcdef123456", Status: domain.PRCheckInProgress}}
	now = now.Add(prSubscriptionNoChecksGrace)
	st.observe(t, m, "mer-1", obs)
	got := msg.sent()
	if len(got) != 1 || !strings.Contains(got[0], "No CI checks ran") {
		t.Fatalf("expected no-checks fire, got: %q", got)
	}
}

func TestPRSubscriptionWakesDifferentSubscriberWhenParentPRMerges(t *testing.T) {
	st := newSubscriptionFakeStore()
	msg := &fakeMessenger{}
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	m := New(st, msg)
	m.clock = func() time.Time { return now }

	parentURL := "https://github.com/acme/repo/pull/100"
	st.sessions["parent"] = working("parent")
	st.sessions["child"] = working("child")
	st.subs["sub_child"] = domain.PRSubscription{
		ID:        "sub_child",
		SessionID: "child",
		PRURL:     parentURL,
		PRNumber:  100,
		Events:    []domain.PRSubscriptionEvent{domain.PREventMerged},
		Note:      "Rebase stacked PR onto main",
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}
	st.subs["sub_owner_ci"] = domain.PRSubscription{
		ID:        "sub_owner_ci",
		SessionID: "parent",
		PRURL:     parentURL,
		PRNumber:  100,
		Events:    []domain.PRSubscriptionEvent{domain.PREventCIPassed},
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}

	mergedObs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: parentURL, Number: 100, Merged: true, HeadSHA: "deadbeef"},
	}
	st.observe(t, m, "parent", mergedObs)
	if len(msg.sent()) != 1 || len(msg.ids) != 1 || msg.ids[0] != "child" {
		t.Fatalf("expected only child to wake, got ids=%v msgs=%q", msg.ids, msg.sent())
	}
	if !strings.Contains(msg.sent()[0], "Rebase stacked PR onto main") {
		t.Fatalf("unexpected child wake: %s", msg.sent()[0])
	}
	if st.subs["sub_child"].Status != domain.PRSubscriptionFired {
		t.Fatalf("child sub status = %s, want fired", st.subs["sub_child"].Status)
	}
	if st.subs["sub_owner_ci"].Status != domain.PRSubscriptionCanceled {
		t.Fatalf("owner ci_passed sub should cancel silently on merge, got %s", st.subs["sub_owner_ci"].Status)
	}
}

func TestPRSubscriptionDraftToReadyWaitsForFullCI(t *testing.T) {
	st := newSubscriptionFakeStore()
	msg := &fakeMessenger{}
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	m := New(st, msg)
	m.clock = func() time.Time { return now }

	prURL := "https://github.com/acme/repo/pull/13477"
	st.sessions["mer-1"] = working("mer-1")
	st.subs["sub_draft"] = domain.PRSubscription{
		ID:        "sub_draft",
		SessionID: "mer-1",
		PRURL:     prURL,
		PRNumber:  13477,
		Events:    []domain.PRSubscriptionEvent{domain.PREventCIPassed},
		Baseline: domain.PRSubscriptionBaseline{
			HeadSHA:           "sha-1",
			Draft:             true,
			InitialCI:         domain.CIPassing,
			InitialCheckNames: []string{"ci-ok"},
		},
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}

	// Still draft with pre-existing green draft ci-ok must not fire.
	stillDraft := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 13477, HeadSHA: "sha-1", Draft: true},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha-1", Checks: []ports.SCMCheckObservation{{Name: "ci-ok", Status: "passed"}}},
	}
	st.observe(t, m, "mer-1", stillDraft)
	if len(msg.sent()) != 0 {
		t.Fatalf("fired while still draft: %q", msg.sent())
	}

	// Marked ready for review, but only the old draft ci-ok check is present: must wait.
	justReady := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 13477, HeadSHA: "sha-1", Draft: false},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha-1", Checks: []ports.SCMCheckObservation{{Name: "ci-ok", Status: "passed"}}},
	}
	st.observe(t, m, "mer-1", justReady)
	if len(msg.sent()) != 0 || st.subs["sub_draft"].Baseline.ReadyObservedAt.IsZero() {
		t.Fatalf("just ready should wait out grace: sent=%q readyAt=%v", msg.sent(), st.subs["sub_draft"].Baseline.ReadyObservedAt)
	}

	// Full ready-for-review CI starts (pending), then passes with the new lanes.
	now = now.Add(5 * time.Second)
	pendingFull := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 13477, HeadSHA: "sha-1", Draft: false},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPending), HeadSHA: "sha-1", Checks: []ports.SCMCheckObservation{{Name: "ci-ok", Status: "queued"}, {Name: "go-test", Status: "in_progress"}}},
	}
	st.observe(t, m, "mer-1", pendingFull)
	if len(msg.sent()) != 0 || !st.subs["sub_draft"].Baseline.SawNonPassingCI {
		t.Fatalf("pending full CI should not fire yet: sent=%q sawNonPassing=%v", msg.sent(), st.subs["sub_draft"].Baseline.SawNonPassingCI)
	}

	now = now.Add(2 * time.Minute)
	passedFull := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 13477, HeadSHA: "sha-1", Draft: false},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha-1", Checks: []ports.SCMCheckObservation{{Name: "ci-ok", Status: "passed"}, {Name: "go-test", Status: "passed"}}},
	}
	st.observe(t, m, "mer-1", passedFull)
	if len(msg.sent()) != 1 || st.subs["sub_draft"].Status != domain.PRSubscriptionFired {
		t.Fatalf("expected one fire after full CI passed, got sends=%d status=%s", len(msg.sent()), st.subs["sub_draft"].Status)
	}
}

func TestPRSubscriptionSelfHealsAfterTransientSettleFailure(t *testing.T) {
	st := newSubscriptionFakeStore()
	msg := &fakeMessenger{}
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	m := New(st, msg)
	m.clock = func() time.Time { return now }

	prURL := "https://github.com/acme/repo/pull/55"
	st.sessions["mer-1"] = working("mer-1")
	st.subs["sub_heal"] = domain.PRSubscription{
		ID:        "sub_heal",
		SessionID: "mer-1",
		PRURL:     prURL,
		PRNumber:  55,
		Events:    []domain.PRSubscriptionEvent{domain.PREventCIPassed},
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}

	st.settleErr = context.DeadlineExceeded
	passObs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 55, HeadSHA: "sha-55"},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha-55"},
	}
	st.observe(t, m, "mer-1", passObs)
	if len(msg.sent()) != 1 || st.subs["sub_heal"].Status != domain.PRSubscriptionPending {
		t.Fatalf("expected 1 send and still-pending row after settle error, sends=%d status=%s", len(msg.sent()), st.subs["sub_heal"].Status)
	}

	// Next poll heals the DB status without sending a second wake.
	st.settleErr = nil
	st.observe(t, m, "mer-1", passObs)
	if len(msg.sent()) != 1 || st.subs["sub_heal"].Status != domain.PRSubscriptionFired {
		t.Fatalf("expected self-heal without double wake, sends=%d status=%s", len(msg.sent()), st.subs["sub_heal"].Status)
	}
}

const watchedPR = "https://github.com/acme/repo/pull/9"

func watch(id string, events ...domain.PRSubscriptionEvent) domain.PRSubscription {
	return domain.PRSubscription{ID: id, SessionID: "mer-1", PRURL: watchedPR, PRNumber: 9, Events: events, Status: domain.PRSubscriptionActive}
}

func watchedObservation(ci domain.CIState, head string) ports.SCMObservation {
	o := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: watchedPR, Number: 9, HeadSHA: head},
		CI:      ports.SCMCIObservation{Summary: string(ci), Finished: string(ci), HeadSHA: head},
	}
	if ci == domain.CIFailing {
		check := ports.SCMCheckObservation{Name: "build", Status: string(domain.PRCheckFailed), LogTail: "boom"}
		o.CI.Checks, o.CI.FailedChecks = []ports.SCMCheckObservation{check}, []ports.SCMCheckObservation{check}
	}
	return o
}

func watchingChat(state domain.ActivityState) (*Manager, *subscriptionFakeStore, *fakeMessenger) {
	st, msg := newSubscriptionFakeStore(), &fakeMessenger{}
	m := New(st, msg)
	rec := working("mer-1")
	rec.Mode, rec.Activity.State, rec.Metadata.WorkspacePath = domain.SessionModeChat, state, "/tmp/wt"
	st.sessions["mer-1"] = rec
	return m, st, msg
}

func changesRequestedBy(id string, autoInject bool) domain.PullRequestReview {
	return domain.PullRequestReview{ID: id, Author: "alice", State: domain.ReviewChangesRequest, Body: "Body of " + id, AutoInjectReview: autoInject}
}

func TestReviewWatchJoinsTheReviewAndFiresAgainOnlyForTheNextOne(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityIdle)
	m.SetChatQueue(&fakeChatQueue{})
	requested := watchedObservation(domain.CIPassing, "c1")
	requested.Review.Decision = string(domain.ReviewChangesRequest)

	first := watch("sub_a", domain.PREventChangesRequested)
	first.Note = "Address the review"
	st.subs["sub_a"] = first
	st.reviews[watchedPR] = []domain.PullRequestReview{changesRequestedBy("R1", true)}
	st.observe(t, m, "mer-1", requested)
	if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "Body of R1") || !strings.Contains(got[0], "sub_a (changes_requested) — Address the review") {
		t.Fatalf("want one review message with the note, got %q", got)
	}
	m.ChatTurnsDispatched("mer-1", msg.clientIDs[:1])
	if got := st.subs["sub_a"].Status; got != domain.PRSubscriptionFired {
		t.Fatalf("joined watch status = %s", got)
	}

	st.subs["sub_b"] = watch("sub_b", domain.PREventChangesRequested)
	for range 2 {
		st.observe(t, m, "mer-1", requested)
	}
	if got := msg.sent(); len(got) != 1 || st.subs["sub_b"].Status != domain.PRSubscriptionActive {
		t.Fatalf("a new watch reported a known review: sent=%q status=%s", got, st.subs["sub_b"].Status)
	}

	st.reviews[watchedPR] = append(st.reviews[watchedPR], changesRequestedBy("R2", true))
	st.observe(t, m, "mer-1", requested)
	if got := msg.sent(); len(got) != 2 || !strings.Contains(got[1], "Body of R2") || !strings.Contains(got[1], "sub_b") {
		t.Fatalf("the next review must fire the watch once: %q", got)
	}
}

func TestReviewWatchReportsWhatTheSessionWasNotSent(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityIdle)
	m.SetChatQueue(&fakeChatQueue{})
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	rec := st.sessions["mer-1"]
	rec.AutoInjectReview = false
	st.sessions["mer-1"] = rec
	st.subs["sub_a"] = watch("sub_a", domain.PREventChangesRequested)
	requested := watchedObservation(domain.CIPassing, "c1")
	requested.Review.Decision = string(domain.ReviewChangesRequest)

	st.observe(t, m, "mer-1", requested)
	if got := msg.sent(); len(got) != 0 {
		t.Fatalf("fired before the review could be read: %q", got)
	}
	st.reviews[watchedPR] = []domain.PullRequestReview{changesRequestedBy("R1", false)}
	st.observe(t, m, "mer-1", requested)
	if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "PR watch fired (changes_requested)") || !strings.Contains(got[0], "alice") {
		t.Fatalf("updates are off, so the watch must send its own message: %q", got)
	}

	m, st, msg = watchingChat(domain.ActivityIdle)
	m.SetChatQueue(&fakeChatQueue{})
	m.clock = func() time.Time { return now }
	st.subs["sub_a"] = watch("sub_a", domain.PREventChangesRequested)
	st.observe(t, m, "mer-1", requested)
	now = now.Add(domain.PRSubscriptionReviewTextGrace)
	st.observe(t, m, "mer-1", requested)
	if got := msg.sent(); len(got) != 1 {
		t.Fatalf("a verdict whose review never arrives must still wake: %q", got)
	}
}

func TestConflictWatchJoinsTheConflictAndWaitsForTheNextOne(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityIdle)
	m.SetChatQueue(&fakeChatQueue{})
	observe := func(state domain.Mergeability) {
		t.Helper()
		o := watchedObservation(domain.CIPassing, "c1")
		o.Mergeability.State = string(state)
		st.observe(t, m, "mer-1", o)
	}
	st.subs["sub_a"] = watch("sub_a", domain.PREventMergeConflict)
	observe(domain.MergeConflicting)
	if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "There are merge conflicts") || !strings.Contains(got[0], "sub_a") {
		t.Fatalf("want one conflict message naming the watch, got %q", got)
	}
	m.ChatTurnsDispatched("mer-1", msg.clientIDs[:1])

	st.subs["sub_b"] = watch("sub_b", domain.PREventMergeConflict)
	observe(domain.MergeConflicting)
	observe(domain.MergeMergeable)
	if got := msg.sent(); len(got) != 1 || st.subs["sub_b"].Status != domain.PRSubscriptionActive {
		t.Fatalf("a known conflict fired again: sent=%q status=%s", got, st.subs["sub_b"].Status)
	}
	observe(domain.MergeConflicting)
	if got := msg.sent(); len(got) != 2 || !strings.Contains(got[1], "sub_b") {
		t.Fatalf("a conflict that came back must fire the watch: %q", got)
	}
}

func TestOwnerWatchJoinsTheCIFailureAndCannotSwallowIt(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	queue := &fakeSteerChatQueue{msg: msg, steered: true}
	m.SetChatQueue(queue)
	m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
	m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "c1" }
	st.subs["sub_a"] = watch("sub_a", domain.PREventCIFinished)
	st.subs["sub_b"] = watch("sub_b", domain.PREventCIFailed)

	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "sub_a") || !strings.Contains(got[0], "sub_b") || !strings.Contains(got[0], "boom") {
		t.Fatalf("want one CI message naming both watches, got %q", got)
	}
	if queue.steerCalls() != 1 || queue.released() != 0 {
		t.Fatalf("a joined watch downgraded the steer: steers=%d releases=%d", queue.steerCalls(), queue.released())
	}
	clientID := msg.clientIDs[0]
	if _, err := st.ClosePRSubscription(ctx, "sub_a", domain.PRSubscriptionCanceled, "", "", time.Now()); err != nil {
		t.Fatal(err)
	}
	if stale, reason, err := m.QueuedNudgeStale(ctx, "mer-1", clientID); stale || err != nil {
		t.Fatalf("a canceled watch dropped the CI failure: %q %v", reason, err)
	}
	m.ChatTurnsDispatched("mer-1", []string{clientID})
	if a, b := st.subs["sub_a"].Status, st.subs["sub_b"].Status; a != domain.PRSubscriptionCanceled || b != domain.PRSubscriptionFired {
		t.Fatalf("after dispatch: sub_a=%s sub_b=%s", a, b)
	}
	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	if got := msg.sent(); len(got) != 1 {
		t.Fatalf("the same failure was sent again: %q", got)
	}

	m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
	if got := msg.sent(); len(got) != 2 || !strings.Contains(got[1], "Follow-up:") {
		t.Fatalf("an acknowledged watch stopped the post-turn check: %q", got)
	}
}

func TestCIFailureGoesOutWhenItsWatchCannotBeReserved(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityIdle)
	m.SetChatQueue(&fakeChatQueue{})
	st.subs["sub_a"] = watch("sub_a", domain.PREventCIFinished)
	st.reserveErr = context.DeadlineExceeded
	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	if got := msg.sent(); len(got) != 1 || strings.Contains(got[0], "sub_a") || st.subs["sub_a"].Status != domain.PRSubscriptionActive {
		t.Fatalf("sent=%q status=%s", got, st.subs["sub_a"].Status)
	}
}

func TestDroppedWakeReopensTheWatchAndReadsThePRAgain(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	m.SetChatQueue(&fakeChatQueue{})
	var refreshed []string
	m.SetPRRefresher(func(prURL string) { refreshed = append(refreshed, prURL) })
	st.subs["sub_a"] = watch("sub_a", domain.PREventCIPassed)

	st.observe(t, m, "mer-1", watchedObservation(domain.CIPassing, "c1"))
	if len(msg.clientIDs) != 1 || st.subs["sub_a"].Status != domain.PRSubscriptionPending {
		t.Fatalf("sent=%q status=%s", msg.sent(), st.subs["sub_a"].Status)
	}
	clientID := msg.clientIDs[0]
	st.prs["mer-1"][0].HeadSHA, st.prs["mer-1"][0].CI = "c2", domain.CIPending
	if stale, _, err := m.QueuedNudgeStale(ctx, "mer-1", clientID); !stale || err != nil {
		t.Fatalf("a wake for the previous head is stale: stale=%v err=%v", stale, err)
	}
	shutdown, cancel := context.WithCancel(ctx)
	cancel()
	if err := m.QueuedNudgeDropped(shutdown, "mer-1", clientID); err != nil {
		t.Fatal(err)
	}
	if st.subs["sub_a"].Status != domain.PRSubscriptionActive || len(refreshed) != 1 || refreshed[0] != watchedPR {
		t.Fatalf("status=%s refreshed=%v", st.subs["sub_a"].Status, refreshed)
	}
	st.observe(t, m, "mer-1", watchedObservation(domain.CIPassing, "c2"))
	if len(msg.sent()) != 2 {
		t.Fatalf("the re-opened watch did not fire for the new head: %q", msg.sent())
	}
}

func TestWatchOfAStoppedAgentFiresOnceItIsBack(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityExited)
	st.subs["sub_a"] = watch("sub_a", domain.PREventCIFinished)

	st.observe(t, m, "mer-1", watchedObservation(domain.CIPassing, "c1"))
	if len(msg.sent()) != 0 || st.subs["sub_a"].Status != domain.PRSubscriptionActive {
		t.Fatalf("stopped agent: sent=%q status=%s", msg.sent(), st.subs["sub_a"].Status)
	}

	rec := st.sessions["mer-1"]
	rec.Activity.State = domain.ActivityIdle
	st.sessions["mer-1"] = rec
	st.observe(t, m, "mer-1", watchedObservation(domain.CIPassing, "c1"))
	st.observe(t, m, "mer-1", watchedObservation(domain.CIPassing, "c1"))
	if len(msg.sent()) != 1 {
		t.Fatalf("the watch must fire once after the agent is back: %q", msg.sent())
	}

	st.subs["sub_b"] = watch("sub_b", domain.PREventCIFinished)
	rec.IsTerminated = true
	st.sessions["mer-1"] = rec
	st.observe(t, m, "mer-1", watchedObservation(domain.CIPassing, "c1"))
	if st.subs["sub_b"].Status != domain.PRSubscriptionCanceled {
		t.Fatalf("ended session: status=%s", st.subs["sub_b"].Status)
	}
}

func TestUncertainSteerSettlesItsWatchAfterTheTurn(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true, err: context.DeadlineExceeded})
	m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
	remote := "c1"
	m.ciSteer.remoteSHA = func(context.Context, string, string) string { return remote }
	st.subs["sub_a"] = watch("sub_a", domain.PREventCIFinished)

	for range 2 {
		st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	}
	if len(msg.sent()) != 1 || st.subs["sub_a"].Status != domain.PRSubscriptionPending {
		t.Fatalf("while the turn runs: sent=%q status=%s", msg.sent(), st.subs["sub_a"].Status)
	}
	remote = "c2"
	m.VerifySteeredCI(ctx, "mer-1", msg.clientIDs[:1])
	if len(msg.sent()) != 1 || st.subs["sub_a"].Status != domain.PRSubscriptionFired {
		t.Fatalf("after a pushed fix: sent=%q status=%s", msg.sent(), st.subs["sub_a"].Status)
	}
}

func TestUncertainSteerIsSentAgainAfterARestart(t *testing.T) {
	for _, verified := range []bool{false, true} {
		m, st, msg := watchingChat(domain.ActivityActive)
		m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true, err: context.DeadlineExceeded})
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		remote := "c1"
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return remote }
		st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
		if verified {
			remote = "c2"
			m.VerifySteeredCI(ctx, "mer-1", msg.clientIDs[:1])
		}
		want := 2
		if verified {
			want = 1
		}
		restarted := New(st, msg)
		restarted.SetChatQueue(&fakeChatQueue{})
		if got := restarted.AwaitsCIResend(ctx, watchedPR); got == verified {
			t.Fatalf("verified=%v: resend owed after a restart = %v", verified, got)
		}
		for range 2 {
			st.observe(t, restarted, "mer-1", watchedObservation(domain.CIFailing, "c1"))
		}
		if restarted.AwaitsCIResend(ctx, watchedPR) {
			t.Fatalf("verified=%v: the resend is still owed after it went out", verified)
		}
		if got := msg.sent(); len(got) != want {
			t.Fatalf("verified=%v: sent %d messages, want %d: %q", verified, len(got), want, got)
		}
	}
}

func TestUncertainSteerWhoseCheckCannotFinishIsSentAgain(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	queue := &fakeSteerChatQueue{msg: msg, steered: true, err: context.DeadlineExceeded}
	m.SetChatQueue(queue)
	m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
	remote := "c1"
	m.ciSteer.remoteSHA = func(context.Context, string, string) string { return remote }
	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	remote = ""
	m.VerifySteeredCI(ctx, "mer-1", msg.clientIDs[:1])
	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	if got := msg.sent(); len(got) != 2 {
		t.Fatalf("an unreadable remote kept the failure suppressed: %q", got)
	}
}

func TestDroppedNudgeWhoseRecordFailedIsRecordedByTheNextObservation(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	m.SetChatQueue(&fakeChatQueue{})
	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	clientID := msg.clientIDs[0]
	st.signatureWriteErr = context.DeadlineExceeded
	if err := m.QueuedNudgeDropped(ctx, "mer-1", clientID); err == nil {
		t.Fatal("want the failed write reported")
	}
	st.signatureWriteErr = nil
	pending := watchedObservation(domain.CIPending, "c1")
	pending.Mergeability.State = string(domain.MergeUnstable)
	st.observe(t, m, "mer-1", pending)
	restarted := New(st, msg)
	restarted.SetChatQueue(&fakeChatQueue{})
	st.observe(t, restarted, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	if got := msg.sent(); len(got) != 2 {
		t.Fatalf("a restart suppressed the re-armed failure: %q", got)
	}
}

func TestVerificationThatFinishesBeforeTheSteerReturnsIsKept(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
	remote := "c1"
	m.ciSteer.remoteSHA = func(context.Context, string, string) string { return remote }
	m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true, err: context.DeadlineExceeded, during: func(claimed []string) {
		remote = "c2"
		m.VerifySteeredCI(ctx, "mer-1", claimed)
	}})
	for range 2 {
		st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	}
	if got := msg.sent(); len(got) != 1 {
		t.Fatalf("a verified steer was sent again: %q", got)
	}
}

func TestFetchingTheFailingHeadIsNotAPushedFix(t *testing.T) {
	m, st, msg := watchingChat(domain.ActivityActive)
	m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true})
	m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
	remote := "c0"
	m.ciSteer.remoteSHA = func(context.Context, string, string) string { return remote }
	st.observe(t, m, "mer-1", watchedObservation(domain.CIFailing, "c1"))
	remote = "c1"
	m.VerifySteeredCI(ctx, "mer-1", msg.clientIDs[:1])
	if got := msg.sent(); len(got) != 2 || !strings.Contains(got[1], "Follow-up:") {
		t.Fatalf("a fetched ref passed for a push: %q", got)
	}
}

func TestRemoteSHAFollowsThePushRemote(t *testing.T) {
	repo := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "-q", "-b", "feat/x")
	git("commit", "-q", "--allow-empty", "-m", "one")
	upstream := git("rev-parse", "HEAD")
	git("commit", "-q", "--allow-empty", "-m", "two")
	fork := git("rev-parse", "HEAD")
	git("update-ref", "refs/remotes/origin/feat/x", upstream)
	git("update-ref", "refs/remotes/fork/feat/x", fork)
	if got := gitRemoteSHA(ctx, repo, "feat/x"); got != upstream {
		t.Fatalf("without a push remote = %q, want %q", got, upstream)
	}
	git("config", "branch.feat/x.pushRemote", "fork")
	if got := gitRemoteSHA(ctx, repo, "feat/x"); got != fork {
		t.Fatalf("with a push remote = %q, want %q", got, fork)
	}
}

func TestExplicitHeadIsSupersededOnlyByAPushAfterTheWatchBegan(t *testing.T) {
	sub := watch("sub_a", domain.PREventCIFinished)
	sub.HeadSHA, sub.Baseline.ExplicitHead = "want", true
	fire := func(head string) domain.PRSubscriptionEvent {
		event, _, baseline, _ := evaluatePRSubscription(sub, "mer-1", ports.PRObservation{URL: watchedPR, CI: domain.CIPassing}, nil, head, nil, nil, nil, false, "", time.Now())
		if baseline != nil {
			sub.Baseline = *baseline
		}
		return event
	}
	for _, step := range []struct {
		head string
		want domain.PRSubscriptionEvent
	}{{"", ""}, {"old", ""}, {"old", ""}, {"other", domain.PREventSuperseded}} {
		if got := fire(step.head); got != step.want {
			t.Fatalf("head %q fired %q, want %q", step.head, got, step.want)
		}
	}
}
