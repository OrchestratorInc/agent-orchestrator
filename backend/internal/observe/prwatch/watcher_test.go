package prwatch

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	rules "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch/prwatchtest"
)

type fakeStore struct{ watches []domain.OrchestratorFollowUp }

func (s *fakeStore) ListTrackedPRs(context.Context) (map[string]ports.TrackedPR, error) {
	return nil, nil
}

func (s *fakeStore) SetWorkerPRWatches(context.Context, time.Time) error { return nil }

func (s *fakeStore) AttachNeedsUserWatch(_ context.Context, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error) {
	return f, nil
}

func (s *fakeStore) find(id string) *domain.OrchestratorFollowUp {
	for i := range s.watches {
		if s.watches[i].ID == id {
			return &s.watches[i]
		}
	}
	return nil
}

func (s *fakeStore) ListOpenPRWatches(context.Context) ([]domain.OrchestratorFollowUp, error) {
	var out []domain.OrchestratorFollowUp
	for _, f := range s.watches {
		if f.Status == domain.FollowUpOpen && f.DueAt.IsZero() {
			out = append(out, f)
		}
	}
	return out, nil
}

func (s *fakeStore) SetPRWatchSeen(_ context.Context, id, seen string) error {
	s.find(id).PRSeen = seen
	return nil
}

func (s *fakeStore) MatchPRWatch(_ context.Context, id, outcome, seen string, at time.Time) (bool, error) {
	f := s.find(id)
	f.DueAt, f.Outcome, f.PRSeen = at, outcome, seen
	return true, nil
}

func (s *fakeStore) CloseOrchestratorFollowUp(_ context.Context, id string, status domain.FollowUpStatus, _ time.Time) (bool, error) {
	s.find(id).Status = status
	return true, nil
}

type fakeProvider struct {
	prs       ports.WatchedPRs
	threads   ports.WatchedPRThreads
	allowance ports.WatchAllowance
	err       error
	// pageErr is a failed check page: what the first request read comes back with it.
	pageErr     error
	batches     [][]domain.PRWatchRef
	threadReads int
	earlier     ports.WatchedPRThreads
	// reread, when set, answers every first-page thread read after the first, as if threads changed in between.
	reread     ports.WatchedPRThreads
	firstReads int
	// rereadEarlier, when set, answers the earlier pages of those later reads.
	rereadEarlier ports.WatchedPRThreads
}

func (p *fakeProvider) FetchWatchedPRs(_ context.Context, refs []domain.PRWatchRef, spend func(ports.WatchAllowance) bool) (ports.WatchedPRs, error) {
	p.batches = append(p.batches, refs)
	if p.err != nil {
		return nil, p.err
	}
	spend(p.allowance)
	return p.prs, p.pageErr
}

func (p *fakeProvider) FetchWatchedThreads(_ context.Context, _ []domain.PRWatchRef, before string) (ports.WatchedPRThreads, ports.WatchAllowance, error) {
	p.threadReads++
	// Like GitHub, every read answers with a new map.
	if before != "" {
		if p.rereadEarlier != nil && p.firstReads > 1 {
			return maps.Clone(p.rereadEarlier), p.allowance, nil
		}
		return maps.Clone(p.earlier), p.allowance, nil
	}
	p.firstReads++
	if p.reread != nil && p.firstReads > 1 {
		return maps.Clone(p.reread), p.allowance, nil
	}
	return maps.Clone(p.threads), p.allowance, nil
}

type limitError struct{ error }

func (limitError) GetRetryAfter() time.Duration { return time.Minute }
func (limitError) GetResetAt() time.Time        { return time.Time{} }

type fixture struct {
	t        *testing.T
	store    *fakeStore
	provider *fakeProvider
	watcher  *Watcher
	now      time.Time
	limited  bool
	matched  int
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{t: t, store: &fakeStore{}, now: time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC),
		provider: &fakeProvider{prs: ports.WatchedPRs{}, threads: ports.WatchedPRThreads{}, allowance: ports.WatchAllowance{Cost: 1, Limit: 5000, Remaining: 4900}}}
	f.watcher = New(Deps{Provider: f.provider, Store: f.store, Now: func() time.Time { return f.now },
		WorkersLimited: func() bool { return f.limited }, Matched: func() { f.matched++ }})
	return f
}

func (f *fixture) watch(id, pr string, event domain.FollowUpEvent) {
	f.store.watches = append(f.store.watches, domain.OrchestratorFollowUp{ID: id, RelatedRef: pr, MatchEvent: event, Status: domain.FollowUpOpen})
}

func (f *fixture) pass(after time.Duration) {
	f.t.Helper()
	f.now = f.now.Add(after)
	_ = f.watcher.Pass(context.Background())
}

func TestWatchesFireWhenTheirEventHappens(t *testing.T) {
	base := ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "aaaaaaaaaaaa", UpdatedAt: "1", CI: ports.WatchedCIPending}
	change := func(edit func(*ports.WatchedPR)) ports.WatchedPR { pr := base; edit(&pr); return pr }
	for _, tc := range []struct {
		name          string
		event         domain.FollowUpEvent
		first, second ports.WatchedPR
		before, after ports.WatchedThreads
		want          string
	}{
		{name: "new commits", event: domain.PRWatchNewCommits, first: base, second: change(func(p *ports.WatchedPR) { p.HeadSHA = "bbbbbbbbbbbb" }), want: "New commits were pushed; the latest is bbbbbbbbbb."},
		{name: "same commits", event: domain.PRWatchNewCommits, first: base, second: change(func(p *ports.WatchedPR) { p.UpdatedAt = "2" })},
		{name: "ci failed", event: domain.PRWatchCIFinished, first: base, second: change(func(p *ports.WatchedPR) { p.CI = ports.WatchedCIFailed }), want: "CI finished and failed."},
		{name: "review requested", event: domain.PRWatchReviewRequested, first: base, second: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r1" }), want: "The user's review is requested."},
		{name: "review request open since the start", event: domain.PRWatchReviewRequested, first: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r1" }), second: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r1" })},
		{name: "review requested anew", event: domain.PRWatchReviewRequested, first: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r1" }), second: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r2" }), want: "The user's review is requested."},
		{name: "no checks yet", event: domain.PRWatchCIFinished, first: change(func(p *ports.WatchedPR) { p.CI = ports.WatchedCINone }), second: change(func(p *ports.WatchedPR) { p.CI = ports.WatchedCINone })},
		{name: "merged", event: domain.PRWatchClosed, first: base, second: change(func(p *ports.WatchedPR) { p.Merged = true }), want: "It was merged."},
		{name: "review requested again", event: domain.PRWatchAddressed, first: base, second: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r2" }), want: "The user's review was requested again."},
		{name: "request open since the start", event: domain.PRWatchAddressed, first: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r1" }), second: change(func(p *ports.WatchedPR) { p.ReviewRequestID = "r1" })},
		{name: "all answered", event: domain.PRWatchAddressed, first: base, second: change(func(p *ports.WatchedPR) { p.UpdatedAt = "2" }), before: ports.WatchedThreads{Mine: 3, Resolved: 1}, after: ports.WatchedThreads{Mine: 3, Resolved: 1, Replied: 2}, want: "Every review comment of the user is answered (1 resolved, 2 replied to)."},
		{name: "one left", event: domain.PRWatchAddressed, first: base, second: change(func(p *ports.WatchedPR) { p.UpdatedAt = "2" }), before: ports.WatchedThreads{Mine: 2}, after: ports.WatchedThreads{Mine: 2, Outdated: 1}},
		{name: "no comments of the user", event: domain.PRWatchAddressed, first: base, second: change(func(p *ports.WatchedPR) { p.UpdatedAt = "2" })},
		{name: "not every thread read", event: domain.PRWatchAddressed, first: base, second: change(func(p *ports.WatchedPR) { p.UpdatedAt = "2" }), after: ports.WatchedThreads{Mine: 2, Resolved: 2, Partial: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.watch("w", "Acme/web#1", tc.event)
			f.provider.prs["acme/web#1"], f.provider.threads["acme/web#1"] = tc.first, tc.before
			f.pass(0)
			if got := f.store.find("w"); !got.DueAt.IsZero() {
				t.Fatalf("fired on the first look: %q", got.Outcome)
			}
			f.provider.prs["acme/web#1"], f.provider.threads["acme/web#1"] = tc.second, tc.after
			f.pass(Interval)
			if got := f.store.find("w"); got.Outcome != tc.want || got.DueAt.IsZero() != (tc.want == "") || (f.matched > 0) != (tc.want != "") {
				t.Fatalf("outcome = %q, due %v, matched %d; want %q", got.Outcome, got.DueAt, f.matched, tc.want)
			}
		})
	}
}

func TestAClosedPREndsItsOtherWatches(t *testing.T) {
	f := newFixture(t)
	f.watch("a", "acme/web#1", domain.PRWatchAddressed)
	f.watch("b", "acme/web#1", domain.PRWatchClosed)
	f.provider.prs["acme/web#1"] = ports.WatchedPR{Read: ports.WatchedPRFound, Closed: true}
	f.pass(0)
	if a, b := f.store.find("a"), f.store.find("b"); a.Status != domain.FollowUpSatisfied || !a.DueAt.IsZero() || b.Outcome != "It was closed without merging." {
		t.Fatalf("addressed = %+v, closed = %+v", a, b)
	}
}

func TestAMissingPRIsReported(t *testing.T) {
	f := newFixture(t)
	f.watch("typo", "acme/web#1", domain.PRWatchClosed)
	f.watch("blocked", "acme/web#2", domain.PRWatchClosed)
	f.provider.prs["acme/web#1"] = ports.WatchedPR{Read: ports.WatchedPRNotFound}
	f.provider.prs["acme/web#2"] = ports.WatchedPR{Read: ports.WatchedPRUnreadable}
	f.pass(0)
	if f.store.find("typo").Outcome == "" || f.store.find("blocked").Outcome != "" {
		t.Fatalf("after one look: %+v", f.store.watches)
	}
	for range rules.MaxMisses - 1 {
		f.pass(Interval)
	}
	if f.store.find("blocked").Outcome == "" {
		t.Fatal("a PR that stays unreadable was never reported")
	}
}

func TestWatchingGivesWayToWorkers(t *testing.T) {
	setup := func(t *testing.T) *fixture {
		f := newFixture(t)
		for i := 1; i <= 30; i++ {
			pr := fmt.Sprintf("acme/web#%d", i)
			f.watch(fmt.Sprintf("w%d", i), pr, domain.PRWatchAddressed)
			f.watch(fmt.Sprintf("x%d", i), strings.ToUpper(pr), domain.PRWatchNewCommits)
			f.provider.prs[pr] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1"}
			f.provider.threads[pr] = ports.WatchedThreads{Mine: 1}
		}
		return f
	}
	t.Run("one batch per worker poll, each PR once per interval", func(t *testing.T) {
		f := setup(t)
		for range 5 {
			f.pass(30 * time.Second)
		}
		if len(f.provider.batches) != 2 || len(f.provider.batches[0]) != 25 || len(f.provider.batches[1]) != 5 {
			t.Fatalf("batches = %v", f.provider.batches)
		}
		if f.provider.threadReads != 2 {
			t.Fatalf("thread reads = %d", f.provider.threadReads)
		}
		f.pass(Interval)
		if len(f.provider.batches) != 3 || f.provider.threadReads != 2 {
			t.Fatalf("an unchanged PR had its threads read again: %d batches, %d thread reads", len(f.provider.batches), f.provider.threadReads)
		}
	})
	t.Run("nothing while workers are refused", func(t *testing.T) {
		f := setup(t)
		f.limited = true
		f.pass(0)
		if len(f.provider.batches) != 0 {
			t.Fatal("asked GitHub while the worker poller was rate limited")
		}
	})
	t.Run("a refusal pauses watching", func(t *testing.T) {
		f := setup(t)
		f.provider.err = limitError{errors.New("secondary rate limit")}
		f.pass(0)
		f.pass(Backoff - time.Minute)
		if len(f.provider.batches) != 1 {
			t.Fatalf("asked %d times within the backoff", len(f.provider.batches))
		}
		f.provider.err = nil
		f.pass(2 * time.Minute)
		if len(f.provider.batches) != 2 {
			t.Fatal("watching did not resume")
		}
	})
	t.Run("slows down on a low allowance", func(t *testing.T) {
		f := setup(t)
		f.provider.allowance.Remaining = 2000
		f.pass(0)
		f.pass(Backoff - time.Minute)
		if len(f.provider.batches) != 1 || f.provider.threadReads != 0 {
			t.Fatalf("%d requests and %d thread reads on a low allowance", len(f.provider.batches), f.provider.threadReads)
		}
	})
	t.Run("keeps to its share", func(t *testing.T) {
		f := setup(t)
		f.provider.allowance.Cost = 490
		f.pass(0)
		if f.provider.threadReads != 0 {
			t.Fatal("read threads past its share of the allowance")
		}
	})
}

func TestManyWatchedPRsAreLookedAtLessOften(t *testing.T) {
	for prs, every := range map[int]time.Duration{50: 5 * time.Minute, 200: 10 * time.Minute, 500: 25 * time.Minute} {
		t.Run(fmt.Sprint(prs), func(t *testing.T) {
			f := newFixture(t)
			for i := 1; i <= prs; i++ {
				pr := fmt.Sprintf("acme/web#%d", i)
				f.watch(fmt.Sprintf("w%d", i), pr, domain.PRWatchNewCommits)
				f.provider.prs[pr] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1"}
			}
			const hours = 3
			for range hours * 120 {
				f.pass(30 * time.Second)
			}
			looks := map[string]int{}
			for _, batch := range f.provider.batches {
				for _, ref := range batch {
					looks[ref.Key()]++
				}
			}
			want := int(hours * time.Hour / every)
			for pr, n := range looks {
				if n < want-1 || n > want+1 {
					t.Fatalf("%s was looked at %d times in %d hours, want about %d", pr, n, hours, want)
				}
			}
			if len(looks) != prs || f.watcher.spent > f.watcher.limit/budgetShare {
				t.Fatalf("looked at %d of %d PRs for %d points this hour", len(looks), prs, f.watcher.spent)
			}
		})
	}
}

func TestPRWatchCreationBaseline(t *testing.T) {
	ref, _ := domain.ParsePRWatchRef("acme/web#1")
	// Each change lands between creating the watch and its first look.
	for _, event := range []domain.FollowUpEvent{domain.PRWatchNewCommits, domain.PRWatchAddressed, domain.PRWatchReviewRequested} {
		f := newFixture(t)
		f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "old", ReviewRequestID: "old"}
		baseline, err := f.watcher.Baseline(t.Context(), ref, event)
		if err != nil {
			t.Fatal(err)
		}
		f.watch("w", ref.Key(), event)
		f.store.find("w").PRSeen = baseline
		f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "new", ReviewRequestID: "new"}
		f.pass(time.Minute)
		if f.matched != 1 {
			t.Fatalf("%s missed change before first poll", event)
		}
	}
	// Reading the PR may show that little of the allowance is left.
	f := newFixture(t)
	f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "old"}
	f.provider.allowance.Remaining = 2000
	if _, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchAddressed); err == nil || f.provider.threadReads != 0 {
		t.Fatalf("on a low allowance: %d thread reads, %v; want none and an error", f.provider.threadReads, err)
	}
}

func TestPRWatchBudgetAndPagination(t *testing.T) {
	const key = "acme/web#1"
	f := newFixture(t)
	f.watch("w", key, domain.PRWatchAddressed)
	// The user's comments were open when the watch was set.
	f.store.find("w").PRSeen = `{"looked":true,"head":"a","sawOpen":true}`
	f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1"}
	f.provider.threads[key] = ports.WatchedThreads{Read: 100, Total: 101, Partial: true, Before: "cursor", Mine: 1, Resolved: 1}
	f.provider.earlier = ports.WatchedPRThreads{key: {Read: 1, Total: 101, Mine: 1, Replied: 1}}
	f.provider.allowance.Limit = 20
	f.pass(0)
	f.pass(Interval)
	ref, _ := domain.ParsePRWatchRef(key)
	if baseline, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchNewCommits); err != nil || !strings.Contains(baseline, `"head":"a"`) {
		t.Fatalf("baseline beyond budget = %q, %v; want the PR read all the same", baseline, err)
	}
	f.provider.threads[key] = ports.WatchedThreads{Read: 1, Total: 1, Mine: 1}
	if baseline, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchAddressed); err != nil || !strings.Contains(baseline, `"sawOpen":true`) {
		t.Fatalf("baseline of an open comment beyond budget = %q, %v", baseline, err)
	}
	f.provider.threads[key] = ports.WatchedThreads{Read: 100, Total: 101, Partial: true, Before: "cursor", Mine: 1, Resolved: 1}
	if len(f.provider.batches) != 3 || f.provider.threadReads != 2 || f.matched != 0 {
		t.Fatal("budget exceeded or partial result matched")
	}
	f.provider.allowance.Limit = 5000
	f.pass(time.Hour - Interval)
	if f.matched != 1 || !strings.Contains(f.store.find("w").Outcome, "1 replied to") {
		t.Fatal(f.store.find("w"))
	}
}

func TestPRWatchMultiPageThreadsMustAgreeTwice(t *testing.T) {
	const key = "acme/web#1"
	f := newFixture(t)
	f.watch("w", key, domain.PRWatchAddressed)
	// The user's comments were open when the watch was set.
	f.store.find("w").PRSeen = `{"looked":true,"head":"a","sawOpen":true}`
	f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1"}
	f.provider.threads[key] = ports.WatchedThreads{Read: 100, Total: 101, Partial: true, Before: "cursor", Mine: 1, Resolved: 1}
	f.provider.earlier = ports.WatchedPRThreads{key: {Read: 1, Total: 101, Mine: 1, Replied: 1}}
	// By the confirming read, the thread on the newest page was reopened.
	f.provider.reread = ports.WatchedPRThreads{key: {Read: 100, Total: 101, Partial: true, Before: "cursor", Mine: 1}}
	f.pass(0)
	if f.matched != 0 {
		t.Fatal("an aggregate the second read disagreed with ended the watch")
	}
	if f.store.find("w").Status != domain.FollowUpOpen {
		t.Fatalf("watch = %+v, want still waiting", f.store.find("w"))
	}
	f.provider.reread = f.provider.threads
	f.pass(Interval)
	if f.matched != 1 {
		t.Fatal("two agreeing reads did not end the watch")
	}
	if outcome := f.store.find("w").Outcome; !strings.Contains(outcome, "101 review threads") || !strings.Contains(outcome, "before acting") {
		t.Fatalf("outcome = %q, want it to ask for a check before acting", outcome)
	}
}

func TestPRWatchKeepsWhatWasReadWhenACheckPageFails(t *testing.T) {
	ref, _ := domain.ParsePRWatchRef("acme/web#1")
	f := newFixture(t)
	f.provider.pageErr = errors.New("502 on a check page")
	f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "head", ReviewRequestID: "req"}
	baseline, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchNewCommits)
	if err != nil || !strings.Contains(baseline, `"head":"head"`) {
		t.Fatalf("baseline = %q, %v; want the head read before the failed page", baseline, err)
	}
	f.watch("w", ref.Key(), domain.PRWatchClosed)
	f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "head", Merged: true}
	f.pass(time.Hour)
	if f.matched != 1 {
		t.Fatal("a merged PR was not judged because a check page failed")
	}
}

func TestACIWatchFinishesOnAPRWithoutChecks(t *testing.T) {
	const key = "acme/web#1"
	f := newFixture(t)
	f.watch("w", key, domain.PRWatchCIFinished)
	noChecks := ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1", CI: ports.WatchedCINone}
	f.provider.prs[key] = noChecks
	f.pass(0)
	f.pass(Interval)
	if f.matched != 0 {
		t.Fatal("finished before its checks had time to start")
	}
	// A new head starts the wait again.
	noChecks.HeadSHA = "b"
	f.provider.prs[key] = noChecks
	f.pass(rules.NoChecksGrace)
	if f.matched != 0 {
		t.Fatal("a new head without checks finished at once")
	}
	f.pass(rules.NoChecksGrace)
	if got := f.store.find("w"); f.matched != 1 || !strings.Contains(got.Outcome, "No CI checks ran") {
		t.Fatalf("outcome = %q, matched %d", got.Outcome, f.matched)
	}
}

func TestABaselineDoesNotWaitForAPass(t *testing.T) {
	ref, _ := domain.ParsePRWatchRef("acme/web#1")
	f := newFixture(t)
	f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a"}
	f.watcher.passMu.Lock()
	defer f.watcher.passMu.Unlock()
	done := make(chan error, 1)
	go func() { _, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchNewCommits); done <- err }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("a new watch waited for a running pass")
	}
}

func TestAddressedFiresOnlyForThreadsOpenSinceTheWatch(t *testing.T) {
	const key = "acme/web#1"
	ref, _ := domain.ParsePRWatchRef(key)
	answered := ports.WatchedThreads{Read: 2, Total: 2, Mine: 2, Resolved: 2}
	t.Run("earlier threads already answered", func(t *testing.T) {
		// A second review without line comments, on a PR whose first-round threads are resolved.
		f := newFixture(t)
		f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1"}
		f.provider.threads[key] = answered
		baseline, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchAddressed)
		if err != nil {
			t.Fatal(err)
		}
		f.watch("w", key, domain.PRWatchAddressed)
		f.store.find("w").PRSeen = baseline
		f.pass(0)
		f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "2"}
		f.pass(Interval)
		if f.matched != 0 {
			t.Fatalf("woken for a review nobody answered: %q", f.store.find("w").Outcome)
		}
		f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "3", ReviewRequestID: "again"}
		f.pass(Interval)
		if f.matched != 1 || f.store.find("w").Outcome != "The user's review was requested again." {
			t.Fatalf("outcome = %q", f.store.find("w").Outcome)
		}
	})
	t.Run("answered before the first look", func(t *testing.T) {
		f := newFixture(t)
		f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "1"}
		f.provider.threads[key] = ports.WatchedThreads{Read: 2, Total: 2, Mine: 2}
		baseline, err := f.watcher.Baseline(t.Context(), ref, domain.PRWatchAddressed)
		if err != nil {
			t.Fatal(err)
		}
		f.watch("w", key, domain.PRWatchAddressed)
		f.store.find("w").PRSeen = baseline
		f.provider.prs[key] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "a", UpdatedAt: "2"}
		f.provider.threads[key] = answered
		f.pass(0)
		if f.matched != 1 || !strings.Contains(f.store.find("w").Outcome, "2 resolved") {
			t.Fatalf("missed comments answered before the first look: %q", f.store.find("w").Outcome)
		}
	})
}

func TestSharedPRWatchCases(t *testing.T) {
	for _, c := range append(prwatchtest.Cases(), prwatchtest.NeedsUserCases()...) {
		t.Run(c.Name, func(t *testing.T) {
			f := newFixture(t)
			f.watch("watch", "owner/repo#1", domain.FollowUpEvent(c.Event))
			_, err := f.watcher.judge(context.Background(), watch{OrchestratorFollowUp: f.store.watches[0], seen: c.Before}, c.PR, c.Threads, c.ThreadsRead, c.Now)
			if err != nil {
				t.Fatal(err)
			}
			got := f.store.watches[0]
			if got.Outcome != c.Outcome || (got.Status == domain.FollowUpSatisfied) != c.Satisfied {
				t.Fatalf("outcome = %q, satisfied = %v; want %q, %v", got.Outcome, got.Status == domain.FollowUpSatisfied, c.Outcome, c.Satisfied)
			}
			if c.Outcome != "" && c.Event == rules.PRWatchCIFinished {
				var seen rules.Seen
				if err := json.Unmarshal([]byte(got.PRSeen), &seen); err != nil {
					t.Fatal(err)
				}
				if again := rules.Judge(c.Event, seen, c.PR, c.Threads, c.ThreadsRead, c.Now); again.Outcome != "" {
					t.Fatalf("same CI reported again: %q", again.Outcome)
				}
			}
		})
	}
}

func TestACommentFoundOnlyByTheConfirmingReadHoldsBackReadiness(t *testing.T) {
	ref := domain.PRWatchRef{Owner: "acme", Name: "app", Number: 1}
	for name, tc := range map[string]struct {
		reopened int
		// rejected is a page of the confirming read that no longer fits, with an open comment on it.
		rejected bool
		want     string
	}{
		"reopened in between": {reopened: 1},
		"on a rejected page":  {rejected: true},
		"both reads agree":    {want: "It is ready to merge: its checks passed and nothing blocks it."},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.watch("w", "acme/app#1", domain.PRWatchNeedsUser)
			f.provider.prs[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "head", UpdatedAt: "1", CI: ports.WatchedCIPassed,
				Needs: rules.Facts{Merge: rules.MergeMergeable, CommentsUnread: true}}
			first := ports.WatchedThreads{Total: 101, Read: 100, Mine: 1, Resolved: 1, Partial: true, Before: "cursor"}
			f.provider.threads[ref.Key()] = first
			f.provider.earlier = ports.WatchedPRThreads{ref.Key(): {Total: 101, Read: 1}}
			first.Actionable = tc.reopened
			f.provider.reread = ports.WatchedPRThreads{ref.Key(): first}
			if tc.rejected {
				f.provider.rereadEarlier = ports.WatchedPRThreads{ref.Key(): {Total: 102, Read: 2, Actionable: 1}}
			}
			f.pass(0)
			if got := f.store.find("w").Outcome; got != tc.want || f.provider.firstReads != 2 {
				t.Fatalf("outcome = %q after %d full reads, want %q after 2", got, f.provider.firstReads, tc.want)
			}
		})
	}
}
