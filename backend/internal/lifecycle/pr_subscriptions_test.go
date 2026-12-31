package lifecycle

import (
	"context"
	"encoding/json"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
)

type subscriptionFakeStore struct {
	*fakeStore
	subs       map[string]domain.PRSubscription
	details    map[string]domain.PullRequestDetails
	reserveErr error
	settleErr  error
	unattached bool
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

func (s *subscriptionFakeStore) CreatePRSubscription(_ context.Context, sub domain.PRSubscription) (domain.PRSubscription, error) {
	s.subs[sub.ID] = sub
	return sub, sub.Validate()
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

// UpdatePRSubscriptionBaseline encodes the baseline as the database does, so a restart keeps only what is stored.
func (s *subscriptionFakeStore) UpdatePRSubscriptionBaseline(_ context.Context, id string, baseline domain.PRSubscriptionBaseline) error {
	raw, err := json.Marshal(baseline)
	if err != nil {
		return err
	}
	sub, ok := s.subs[id]
	if ok && sub.Status == domain.PRSubscriptionActive {
		sub.Baseline = domain.PRSubscriptionBaseline{}
		if err := json.Unmarshal(raw, &sub.Baseline); err != nil {
			return err
		}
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

func (s *subscriptionFakeStore) GetPR(ctx context.Context, prURL string) (domain.PullRequest, bool, error) {
	if s.unattached {
		return domain.PullRequest{}, false, nil
	}
	return s.fakeStore.GetPR(ctx, prURL)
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

// reviewing is a session that claimed someone else's PR with --review, whose review asked for changes on commit "c1".
type reviewing struct {
	t   *testing.T
	m   *Manager
	st  *subscriptionFakeStore
	msg *fakeMessenger
	now time.Time
	off bool
	own ports.SCMOwnReview
}

func newReviewing(t *testing.T) *reviewing {
	r := &reviewing{t: t, st: newSubscriptionFakeStore(), msg: &fakeMessenger{}, now: time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)}
	rec := working("mer-1")
	rec.AutoInjectReview, rec.CreatedAt = false, r.now.Add(-time.Hour)
	r.st.sessions["mer-1"] = rec
	r.own.Standing = &ports.SCMReviewSummaryObservation{ID: "r1", State: string(domain.ReviewChangesRequest), TargetSHA: "c1", SubmittedAt: r.now.Add(-time.Minute)}
	r.restart()
	return r
}

func (r *reviewing) restart() {
	r.m = New(r.st, r.msg)
	r.m.clock = func() time.Time { return r.now }
	r.m.SetBackgroundCIEnabled(func(context.Context) bool { return !r.off })
}

func (r *reviewing) look(after time.Duration, head string) int {
	r.t.Helper()
	r.now = r.now.Add(after)
	o := watchedObservation(domain.CIPending, head)
	own := r.own
	o.Review.Own = &own
	r.st.observe(r.t, r.m, "mer-1", o)
	return len(r.msg.sent())
}

func (r *reviewing) want(sent, wakes int, why string) {
	r.t.Helper()
	if sent != wakes {
		r.t.Fatalf("%s: wakes = %d, want %d: %q", why, sent, wakes, r.msg.sent())
	}
}

func TestReviewSessionWakesOnceTheAuthorAddressedItsReview(t *testing.T) {
	answered := prwatch.WatchedThreads{Mine: 2, Resolved: 1, Replied: 1}

	t.Run("once after a burst of pushes", func(t *testing.T) {
		r := newReviewing(t)
		r.own.Threads = prwatch.WatchedThreads{Mine: 2}
		r.want(r.look(0, "c1"), 0, "right after the review")
		r.want(r.look(time.Hour, "c2"), 0, "first push")
		r.want(r.look(time.Hour, "c2"), 0, "a push alone while comments are open")
		r.own.Threads = answered
		r.want(r.look(time.Minute, "c3"), 0, "answered with a push")
		r.want(r.look(4*time.Minute, "c4"), 0, "another push")
		r.want(r.look(4*time.Minute, "c4"), 0, "not quiet yet")
		r.restart()
		r.want(r.look(time.Minute, "c4"), 1, "quiet, across a restart")
		r.want(r.look(time.Hour, "c5"), 1, "the same review again")
		r.restart()
		r.want(r.look(time.Hour, "c5"), 1, "the same review after a restart")
		if text := r.msg.sent()[0]; !strings.Contains(text, "c1..c4") || !strings.Contains(text, "1 resolved, 1 replied to") || !strings.Contains(text, reviewAgainInstruction) {
			t.Fatalf("message = %q", text)
		}
		r.own.Standing = &ports.SCMReviewSummaryObservation{ID: "r2", State: string(domain.ReviewChangesRequest), TargetSHA: "c5", SubmittedAt: r.now}
		r.want(r.look(time.Hour, "c5"), 1, "a second review without an answer")
		r.look(time.Hour, "c6")
		r.want(r.look(5*time.Minute, "c6"), 2, "a second review answered")
	})

	t.Run("a review without line comments waits for commits", func(t *testing.T) {
		r := newReviewing(t)
		r.want(r.look(0, "c1"), 0, "right after the review")
		r.want(r.look(24*time.Hour, "c1"), 0, "nothing pushed")
		r.want(r.look(time.Minute, "c2"), 0, "just pushed")
		r.want(r.look(5*time.Minute, "c2"), 1, "pushed and quiet")
	})

	t.Run("a push made while the review was written does not answer it", func(t *testing.T) {
		r := newReviewing(t)
		r.look(0, "c2")
		r.want(r.look(time.Hour, "c2"), 0, "older push")
		r.st.details[watchedPR] = domain.PullRequestDetails{Commits: []domain.PullRequestCommit{{SHA: "c2", CommittedAt: r.own.Standing.SubmittedAt.Add(time.Minute)}}}
		r.want(r.look(time.Minute, "c2"), 1, "the commit's time, read later, shows it came after the review")
	})

	t.Run("not on a thread read from before the PR was quiet", func(t *testing.T) {
		r := newReviewing(t)
		r.own.Threads = answered
		r.look(0, "c1")
		r.look(time.Hour, "c2")
		r.now = r.now.Add(5 * time.Minute)
		r.st.observe(t, r.m, "mer-1", watchedObservation(domain.CIPending, "c2"))
		r.want(len(r.msg.sent()), 0, "the review could not be read")
		r.want(r.look(time.Minute, "c2"), 1, "read again")
	})

	t.Run("a new review request", func(t *testing.T) {
		r := newReviewing(t)
		r.own.Threads, r.own.RequestID = prwatch.WatchedThreads{Mine: 2}, "request-1"
		r.look(0, "c1")
		r.want(r.look(time.Hour, "c1"), 0, "a request from before the watch")
		r.own.RequestID = "request-2"
		r.want(r.look(time.Minute, "c1"), 1, "requested again")
	})

	t.Run("a watch replaced while a new request waits for quiet", func(t *testing.T) {
		r := newReviewing(t)
		r.own.Threads, r.own.RequestID = prwatch.WatchedThreads{Mine: 2}, "request-1"
		r.look(0, "c1")
		r.own.RequestID = "request-2"
		r.want(r.look(time.Minute, "c2"), 0, "just pushed and requested")
		for id, sub := range r.st.subs {
			delete(r.st.subs, id)
			sub.ID, sub.Baseline.Review.Automatic = "sub_explicit", false
			r.st.subs[sub.ID] = sub
		}
		r.want(r.look(5*time.Minute, "c2"), 1, "quiet")
		r.want(r.look(time.Hour, "c2"), 1, "the same request again")
	})

	t.Run("a declined review that a partial read cannot find", func(t *testing.T) {
		r := newReviewing(t)
		r.own.Standing, r.own.ReviewsPartial, r.own.Threads = nil, true, answered
		sub := watch("sub_a", domain.PREventReviewAddressed)
		sub.Baseline.Review = domain.PRReviewBaseline{Automatic: true, DeclinedAt: r.now}
		if _, err := r.st.CreatePRSubscription(ctx, sub); err != nil {
			t.Fatal(err)
		}
		r.look(0, "c1")
		r.look(time.Minute, "c2")
		r.want(r.look(time.Hour, "c2"), 0, "no review after the cancellation is known")
		r.own.Standing = &ports.SCMReviewSummaryObservation{ID: "note", State: string(domain.ReviewNone), Body: "note", TargetSHA: "c2", SubmittedAt: r.now}
		r.look(time.Minute, "c2")
		r.look(time.Minute, "c3")
		r.want(r.look(time.Hour, "c3"), 0, "only a comment came after the cancellation")
	})

	t.Run("a PR that no session attached", func(t *testing.T) {
		r := newReviewing(t)
		r.own.Threads, r.st.unattached = answered, true
		rec := r.st.sessions["mer-1"]
		rec.AutoInjectCI, rec.AutoInjectReview, rec.AutoReviewEnabled = true, true, true
		r.st.sessions["mer-1"] = rec
		sub := watch("sub_a", domain.PREventReviewAddressed)
		if _, err := r.st.CreatePRSubscription(ctx, sub); err != nil {
			t.Fatal(err)
		}
		look := func(after time.Duration, head string) int {
			r.now = r.now.Add(after)
			o := watchedObservation(domain.CIFailing, head)
			own := r.own
			o.Review.Own = &own
			if err := r.m.ApplyWatchedPR(ctx, o); err != nil {
				t.Fatal(err)
			}
			return len(r.msg.sent())
		}
		r.want(look(0, "c1"), 0, "failing CI must not reach a reviewer")
		r.want(look(time.Hour, "c2"), 0, "just pushed")
		r.want(look(5*time.Minute, "c2"), 1, "pushed and quiet")
		r.want(look(time.Hour, "c3"), 1, "the watch is spent")
	})
}

func TestAutomaticReviewWatchBelongsOnlyToAWaitingReviewSession(t *testing.T) {
	open := func(r *reviewing) int {
		subs, _ := r.st.ListPRSubscriptionsBySession(ctx, "mer-1", false)
		return len(subs)
	}
	for name, change := range map[string]func(*reviewing){
		"switch off": func(r *reviewing) { r.off = true },
		"a session that fixes the PR": func(r *reviewing) {
			rec := r.st.sessions["mer-1"]
			rec.AutoInjectCI = true
			r.st.sessions["mer-1"] = rec
		},
		"a review from before the session": func(r *reviewing) { r.own.Standing.SubmittedAt = r.now.Add(-2 * time.Hour) },
		"a comment-only review":            func(r *reviewing) { r.own.Standing.State = string(domain.ReviewNone) },
	} {
		r := newReviewing(t)
		change(r)
		r.look(0, "c1")
		if r.look(time.Hour, "c2"); open(r) != 0 {
			t.Fatalf("%s: a watch was set", name)
		}
	}

	r := newReviewing(t)
	r.look(0, "c1")
	if r.look(time.Minute, "c1"); open(r) != 1 {
		t.Fatalf("watches = %d, want one", open(r))
	}
	r.own.Standing, r.own.ReviewsPartial = nil, true
	if r.look(time.Minute, "c1"); open(r) != 1 {
		t.Fatal("a review that was not read is not withdrawn")
	}
	r.own.ReviewsPartial, r.own.Approved = false, true
	if r.want(r.look(time.Hour, "c2"), 0, "approved"); open(r) != 0 {
		t.Fatal("the watch must end once the account approves")
	}
	r.own.Standing, r.own.Approved = &ports.SCMReviewSummaryObservation{ID: "r2", State: string(domain.ReviewChangesRequest), SubmittedAt: r.now}, false
	if r.look(time.Minute, "c2"); open(r) != 1 {
		t.Fatal("a new change request needs a new watch")
	}
	for id, sub := range r.st.subs {
		if sub.ClosedAt.IsZero() {
			if _, err := r.st.ClosePRSubscription(ctx, id, domain.PRSubscriptionCanceled, "", domain.PRSubscriptionDeclined, r.now); err != nil {
				t.Fatal(err)
			}
		}
	}
	if r.look(time.Hour, "c3"); open(r) != 0 {
		t.Fatal("a watch the session canceled must not come back for the same review")
	}

	declined := watch("sub_declined", domain.PREventReviewAddressed)
	declined.Baseline.Review = domain.PRReviewBaseline{Automatic: true, DeclinedAt: r.now}
	if _, err := r.st.CreatePRSubscription(ctx, declined); err != nil {
		t.Fatal(err)
	}
	if r.look(time.Minute, "c3"); open(r) != 0 {
		t.Fatal("reporting the review the session declined must not bring its watch back")
	}
	r.own.Standing = &ports.SCMReviewSummaryObservation{ID: "r3", State: string(domain.ReviewChangesRequest), SubmittedAt: r.now}
	if r.look(time.Minute, "c3"); open(r) != 1 {
		t.Fatal("a review after the canceled one needs a watch")
	}

	for id, sub := range r.st.subs {
		sub.Baseline.Review.Automatic = false
		r.st.subs[id] = sub
	}
	rec := r.st.sessions["mer-1"]
	rec.AutoInjectCI = true
	r.st.sessions["mer-1"] = rec
	if r.look(time.Minute, "c3"); open(r) != 0 {
		t.Fatal("a session that took the PR over must not keep its own review watch either")
	}
}
