package github

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// fakeGitHub stands in for GitHub's search and pull request reads.
type fakeGitHub struct {
	mu      sync.Mutex
	viewer  string
	results map[string][]string
	prs     map[string]prItem
}

func (g *fakeGitHub) search(_ context.Context, query string, _ int) ([]string, bool, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.results[query]), strings.Contains(query, "@me"), nil
}

func (g *fakeGitHub) read(_ context.Context, refs []string, _ time.Duration) (prSnapshot, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := prSnapshot{Viewer: g.viewer, Items: map[string]prItem{}}
	for _, ref := range refs {
		if pr, ok := g.prs[ref]; ok {
			out.Items[ref] = pr
		} else {
			out.Missing = append(out.Missing, ref)
		}
	}
	return out, nil
}

func (g *fakeGitHub) requireCredentials(context.Context) error { return nil }

func (g *fakeGitHub) update(ref string, fn func(*prItem)) {
	g.mu.Lock()
	defer g.mu.Unlock()
	pr := g.prs[ref]
	fn(&pr)
	g.prs[ref] = pr
}

type demoDelivery struct{ sent []string }

func (d *demoDelivery) Submit(_ context.Context, _ domain.SessionID, message, _ string) (string, error) {
	d.sent = append(d.sent, message)
	return "turn-" + strconv.Itoa(len(d.sent)), nil
}

func (d *demoDelivery) Interrupt(context.Context, domain.SessionID) error { return nil }

// TestReviewOrchestratorDemo is the review-orchestrator story with scripted orchestrator turns. Nothing in it is review-specific
// code: the orchestrator only subscribes, watches and spawns, and GitHub is one connector among any others.
func TestReviewOrchestratorDemo(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	mode := func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	session := func(kind domain.SessionKind) domain.SessionID {
		rec, err := store.CreateSession(ctx, domain.SessionRecord{
			ProjectID: "proj", Kind: kind, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			t.Fatal(err)
		}
		return rec.ID
	}
	orchestrator := session(domain.KindOrchestrator)

	gh := &fakeGitHub{viewer: "me", results: map[string][]string{}, prs: map[string]prItem{}}
	connector := newConnector(gh, store, nil)
	registry := external.NewRegistry(connector)
	delivery := &demoDelivery{}
	coordinator := reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{Store: store, Delivery: delivery, Now: clock, Held: orchestratorevent.PausedCheck(store, mode)})
	filter := orchestratorevent.NewFilter(store, coordinator, clock)
	coordinator.SetEventSource(filter)
	filter.SetExternal(store, registry, nil)
	router := orchestratorevent.New(orchestratorevent.Deps{Mode: mode, Sink: filter.Handle})
	hub := external.NewHub(external.HubDeps{Store: store, Registry: registry, Mode: mode, Emit: router.ExternalEventCreated, Now: clock})
	loop := external.NewPollLoop(ConnectorName, hub, connector, external.RateLimitCooldown, nil)
	wakes := orchestratorevent.NewExternalWakes(store, coordinator, clock, nil)
	subs := external.NewSubscriptions(store, registry, mode, clock)
	followUps := orchestratorevent.NewFollowUps(store, mode, nil, clock)
	followUps.SetConnectors(registry)
	poll := func() {
		t.Helper()
		now = now.Add(domain.DefaultMinPollInterval + time.Second)
		if err := loop.Tick(ctx); err != nil {
			t.Fatal(err)
		}
	}
	deliver := func() string {
		t.Helper()
		before := len(delivery.sent)
		now = now.Add(domain.WakeGatherWindow)
		if _, err := wakes.RunDue(ctx); err != nil {
			t.Fatal(err)
		}
		if len(delivery.sent) != before+1 {
			t.Fatalf("wakes = %d, want one more than %d", len(delivery.sent), before)
		}
		return delivery.sent[len(delivery.sent)-1]
	}

	// 1. Told "keep my review queue clear using the review skill", the orchestrator lists connectors and subscribes.
	query := "is:pr is:open review-requested:@me"
	if info := subs.Connectors(ctx); len(info) != 1 || info[0].Name != "github" || !info[0].Available {
		t.Fatalf("connectors = %+v", info)
	}
	created, err := subs.Create(ctx, external.CreateSubscriptionInput{SessionID: orchestrator, Connector: "github", Query: query})
	if err != nil || len(created.Items) != 0 {
		t.Fatalf("subscribe = %+v, %v", created, err)
	}

	// 2. A new PR shows up in the search: one item_added event wakes the orchestrator.
	gh.prs["o/r#412"] = prItem{Ref: "o/r#412", URL: "https://github.com/o/r/pull/412", Title: "Add caching", Author: "alice",
		UpdatedAt: now, HeadSHA: "aaaaaaa1", State: prOpen, CI: "pending", RequestedReviewers: []string{"me"}}
	gh.results[query] = []string{"o/r#412"}
	poll()
	msg := deliver()
	for _, want := range []string{"GitHub: o/r#412:", "new in your subscription", "[new item in your subscription]", "title=Add caching"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("item_added wake is missing %q:\n%s", want, msg)
		}
	}

	// 3. The orchestrator runs `ao spawn --claim-pr o/r#412 --no-takeover --review` and watches the PR.
	reviewer := session(domain.KindWorker)
	watch, err := followUps.Create(ctx, orchestratorevent.CreateFollowUpInput{
		SessionID: orchestrator, External: "commits_pushed,thread_resolved,review_requested", Subject: "github:o/r#412",
		Instruction: "Have " + string(reviewer) + " review the new commits",
	})
	if err != nil {
		t.Fatal(err)
	}
	gh.update("o/r#412", func(pr *prItem) {
		pr.Reviews = append(pr.Reviews, prReview{ID: "rev1", Author: "me", State: "CHANGES_REQUESTED", Commit: "aaaaaaa1"})
		pr.UpdatedAt = now
	})
	poll()
	deliver()

	// 4. The author pushes after the review: commits_pushed fires the watch and wakes now.
	gh.update("o/r#412", func(pr *prItem) { pr.HeadSHA, pr.UpdatedAt = "bbbbbbb2", now })
	poll()
	msg = deliver()
	for _, want := range []string{"new commits pushed (head bbbbbbb)", "Your watch " + watch.ID + " was waiting for this", "[watch fired]"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("commits_pushed wake is missing %q:\n%s", want, msg)
		}
	}
	if got, _, _ := store.GetOrchestratorFollowUp(ctx, watch.ID); got.Status != domain.FollowUpFired {
		t.Fatalf("watch = %s, want fired", got.Status)
	}

	// 5. The orchestrator watches again; the PR merges, which closes the watch.
	again, err := followUps.Create(ctx, orchestratorevent.CreateFollowUpInput{
		SessionID: orchestrator, External: "commits_pushed,review_requested", Subject: "github:o/r#412", Instruction: "Review again",
	})
	if err != nil {
		t.Fatal(err)
	}
	gh.update("o/r#412", func(pr *prItem) { pr.State, pr.UpdatedAt = prMerged, now })
	gh.results[query] = nil
	poll()
	if got, _, _ := store.GetOrchestratorFollowUp(ctx, again.ID); got.Status != domain.FollowUpCanceled || got.ClosedReason != "subject merged" {
		t.Fatalf("watch = %+v, want closed because the PR merged", got)
	}
	msg = deliver()
	if !strings.Contains(msg, "merged") {
		t.Fatalf("merge wake:\n%s", msg)
	}
}
