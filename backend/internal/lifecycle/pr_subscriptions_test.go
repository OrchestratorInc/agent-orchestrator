package lifecycle

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type subscriptionFakeStore struct {
	*fakeStore
	subs    map[string]domain.PRSubscription
	details map[string]domain.PullRequestDetails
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
		if sub.PRURL == prURL && sub.Status == domain.PRSubscriptionActive {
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
	if !ok || sub.Status != domain.PRSubscriptionActive {
		return false, nil
	}
	sub.Status = status
	sub.FiredEvent = firedEvent
	sub.FiredSummary = firedSummary
	sub.ClosedAt = at
	s.subs[id] = sub
	return true, nil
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
	st.prs["mer-1"] = []domain.PullRequest{{URL: prURL, Number: 42, SessionID: "mer-1", HeadSHA: "sha-new", CI: domain.CIPending}}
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
	if err := m.ApplySCMObservation(ctx, "mer-1", staleObs); err != nil {
		t.Fatal(err)
	}
	if got := msg.sent(); len(got) != 0 {
		t.Fatalf("stale head fired unexpectedly: %q", got)
	}

	// Expected head still pending must not fire, but marks SawExpectedHead.
	pendingObs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 42, HeadSHA: "sha-new"},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPending), HeadSHA: "sha-new"},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", pendingObs); err != nil {
		t.Fatal(err)
	}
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
	if err := m.ApplySCMObservation(ctx, "mer-1", passObs); err != nil {
		t.Fatal(err)
	}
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
	if err := m.ApplySCMObservation(ctx, "mer-1", passObs); err != nil {
		t.Fatal(err)
	}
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
		CI:      ports.SCMCIObservation{Summary: string(domain.CIUnknown), HeadSHA: "abcdef123456"},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(msg.sent()) != 0 {
		t.Fatalf("fired before grace elapsed: %q", msg.sent())
	}

	now = now.Add(prSubscriptionNoChecksGrace)
	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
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
	if err := m.ApplySCMObservation(ctx, "parent", mergedObs); err != nil {
		t.Fatal(err)
	}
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
