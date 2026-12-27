package agent

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	agentregistry "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// scriptedListing is one answer of a scripted discovery run.
type scriptedListing struct {
	ids []string
	err error
}

// scriptedModelDiscoverer answers successive discoveries from a script and
// repeats the last answer once the script runs out.
type scriptedModelDiscoverer struct {
	*fakeModelDiscoverer
	mu       sync.Mutex
	script   []scriptedListing
	listings int
}

func (f *scriptedModelDiscoverer) Discover(_ context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	step := f.script[min(f.listings, len(f.script)-1)]
	f.listings++
	catalog := ports.AgentModelCatalog{AgentID: request.AgentID, SelectionMode: ports.ModelSelectionCatalog, Source: "cli", Models: []ports.AgentModelInfo{}}
	for _, id := range step.ids {
		catalog.Models = append(catalog.Models, ports.AgentModelInfo{ID: id, Label: id})
	}
	return catalog, step.err
}

func (f *scriptedModelDiscoverer) calls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.listings
}

func (f *scriptedModelDiscoverer) then(steps ...scriptedListing) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.script = steps
	f.listings = 0
}

// testClock is a settable service clock.
type testClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func modelIDs(catalog ports.AgentModelCatalog) []string {
	ids := make([]string, 0, len(catalog.Models))
	for _, model := range catalog.Models {
		ids = append(ids, model.ID)
	}
	return ids
}

var fullAgyListing = []string{"gemini-pro", "gemini-flash", "claude-sonnet"}

func newShortListingService(t *testing.T, agentID string) (*Service, *scriptedModelDiscoverer, *testClock) {
	t.Helper()
	discoverer := &scriptedModelDiscoverer{
		fakeModelDiscoverer: &fakeModelDiscoverer{version: "v1"},
		script:              []scriptedListing{{ids: fullAgyListing}},
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent(agentID, agentID, nil)}, &fakeModelCache{}, discoverer)
	clock := &testClock{now: time.Date(2026, 12, 7, 10, 0, 0, 0, time.Local)}
	svc.now = clock.Now
	// Stops the background retry timers this test schedules.
	ctx, cancel := context.WithCancel(context.Background())
	svc.ctx = ctx
	t.Cleanup(cancel)
	complete, err := svc.Models(context.Background(), agentID, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if got := modelIDs(complete); !slices.Equal(got, fullAgyListing) {
		t.Fatalf("initial catalog = %v", got)
	}
	return svc, discoverer, clock
}

func refreshModels(t *testing.T, svc *Service, agentID string) ports.AgentModelCatalog {
	t.Helper()
	got, err := svc.Models(context.Background(), agentID, "", true)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestAgyShortListingKeepsLastGoodCatalogUntilRetry(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	got := refreshModels(t, svc, "agy")
	if discoverer.calls() != 1 {
		t.Fatalf("listings = %d, want no immediate re-list", discoverer.calls())
	}
	if ids := modelIDs(got); !slices.Equal(ids, fullAgyListing) {
		t.Fatalf("catalog after a short listing = %v, want the last good catalog", ids)
	}
	if !got.Stale || !got.RefreshRecommended || got.RetryAt == nil {
		t.Fatalf("stale=%v refreshRecommended=%v retryAt=%v, want a scheduled retry", got.Stale, got.RefreshRecommended, got.RetryAt)
	}
	if wait := got.RetryAt.Sub(clock.Now()); wait <= 0 || wait > modelCatalogRetryDelays[0] {
		t.Fatalf("retry in %s, want within %s", wait, modelCatalogRetryDelays[0])
	}
	// A cache-first read keeps the full catalog and still asks for a retry.
	cached, err := svc.Models(context.Background(), "agy", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(modelIDs(cached), fullAgyListing) || !cached.RefreshRecommended {
		t.Fatalf("cache-first read = %v refreshRecommended=%v", modelIDs(cached), cached.RefreshRecommended)
	}
}

// The review scenario on #10132: the backend stays short across two quick
// listings, then recovers.
func TestAgyShortListingsBeforeRetryTimeDoNotDropModels(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}}, scriptedListing{ids: []string{"gemini-pro"}}, scriptedListing{ids: fullAgyListing})
	refreshModels(t, svc, "agy")
	// A refresh straight after the short answer does not confirm it.
	if got := refreshModels(t, svc, "agy"); !slices.Equal(modelIDs(got), fullAgyListing) || !got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the last good catalog kept", modelIDs(got), got.Stale)
	}
	clock.advance(modelCatalogRetryDelays[0])
	got := refreshModels(t, svc, "agy")
	if !slices.Equal(modelIDs(got), fullAgyListing) || got.Stale || got.RefreshRecommended {
		t.Fatalf("catalog = %v stale=%v refreshRecommended=%v, want the recovered full list, fresh", modelIDs(got), got.Stale, got.RefreshRecommended)
	}
}

func TestAgyModelStillOmittedAtRetryIsRemoved(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro", "gemini-flash"}})
	refreshModels(t, svc, "agy")
	clock.advance(modelCatalogRetryDelays[0])
	got := refreshModels(t, svc, "agy")
	if discoverer.calls() != 2 {
		t.Fatalf("listings = %d, want 2", discoverer.calls())
	}
	if ids := modelIDs(got); !slices.Equal(ids, []string{"gemini-pro", "gemini-flash"}) {
		t.Fatalf("catalog = %v, want the model both listings omitted removed", ids)
	}
	if got.Stale || got.LastSuccessAt == nil || got.RefreshRecommended {
		t.Fatalf("confirmed catalog stale=%v lastSuccess=%v refreshRecommended=%v, want a fresh success", got.Stale, got.LastSuccessAt, got.RefreshRecommended)
	}
}

func TestAgyFailedRetryKeepsLastGoodCatalog(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}}, scriptedListing{err: errors.New("agy models: backend unavailable")})
	refreshModels(t, svc, "agy")
	clock.advance(modelCatalogRetryDelays[0])
	got := refreshModels(t, svc, "agy")
	if !slices.Equal(modelIDs(got), fullAgyListing) || !got.Stale || !got.RefreshRecommended {
		t.Fatalf("catalog = %v stale=%v refreshRecommended=%v, want last good catalog with a retry", modelIDs(got), got.Stale, got.RefreshRecommended)
	}
}

func TestAgyChangedInputsAcceptShortListing(t *testing.T) {
	svc, discoverer, _ := newShortListingService(t, "agy")
	// A different account or configuration: the old choices must not carry over.
	discoverer.version = "v2"
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	got := refreshModels(t, svc, "agy")
	if ids := modelIDs(got); !slices.Equal(ids, []string{"gemini-pro"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the new inputs' listing", ids, got.Stale)
	}
}

func TestAgyCompleteListingIsAcceptedAtOnce(t *testing.T) {
	svc, discoverer, _ := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: append(slices.Clone(fullAgyListing), "gemini-ultra")})
	got := refreshModels(t, svc, "agy")
	if len(got.Models) != 4 || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the larger listing", modelIDs(got), got.Stale)
	}
}

func TestOtherAgentsTrustAShortListing(t *testing.T) {
	svc, discoverer, _ := newShortListingService(t, "codex")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	got := refreshModels(t, svc, "codex")
	if !slices.Equal(modelIDs(got), []string{"gemini-pro"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the single listing trusted", modelIDs(got), got.Stale)
	}
}

func TestAgyScheduledRetryConfirmsShortListing(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	refreshModels(t, svc, "agy")
	// Before its retry time, background revalidation serves the kept catalog.
	early, err := svc.RevalidateModels(context.Background(), "agy", "")
	if err != nil {
		t.Fatal(err)
	}
	if discoverer.calls() != 1 || !slices.Equal(modelIDs(early), fullAgyListing) {
		t.Fatalf("early revalidation: listings=%d catalog=%v", discoverer.calls(), modelIDs(early))
	}
	clock.advance(modelCatalogRetryDelays[0])
	got, err := svc.RevalidateModels(context.Background(), "agy", "")
	if err != nil {
		t.Fatal(err)
	}
	if discoverer.calls() != 2 || !slices.Equal(modelIDs(got), []string{"gemini-pro"}) || got.Stale {
		t.Fatalf("retry: listings=%d catalog=%v stale=%v, want the confirmed short list", discoverer.calls(), modelIDs(got), got.Stale)
	}
}

func TestAgyModelIsRemovedOnlyWhenBothListingsOmitIt(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(
		scriptedListing{ids: []string{"gemini-pro", "gemini-flash"}},
		scriptedListing{ids: []string{"gemini-pro", "claude-sonnet"}},
	)
	refreshModels(t, svc, "agy")
	clock.advance(modelCatalogRetryDelays[0])
	if got := refreshModels(t, svc, "agy"); !slices.Equal(modelIDs(got), fullAgyListing) || !got.RefreshRecommended {
		t.Fatalf("catalog = %v refreshRecommended=%v, want a model omitted once kept", modelIDs(got), got.RefreshRecommended)
	}
	clock.advance(modelCatalogRetryDelays[0])
	if got := refreshModels(t, svc, "agy"); !slices.Equal(modelIDs(got), []string{"gemini-pro", "claude-sonnet"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the model omitted twice removed", modelIDs(got), got.Stale)
	}
}

func TestAgyShortListingAfterSpentRetriesStillGetsConfirmed(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	failure := scriptedListing{err: errors.New("agy models: backend unavailable")}
	discoverer.then(failure, failure, failure, scriptedListing{ids: []string{"gemini-pro"}})
	refreshModels(t, svc, "agy")
	for _, delay := range modelCatalogRetryDelays {
		clock.advance(delay)
		if _, err := svc.RevalidateModels(context.Background(), "agy", ""); err != nil {
			t.Fatal(err)
		}
	}
	held, err := svc.Models(context.Background(), "agy", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(modelIDs(held), fullAgyListing) || held.RetryAt == nil {
		t.Fatalf("catalog = %v retryAt=%v, want a confirming retry scheduled", modelIDs(held), held.RetryAt)
	}
	clock.advance(modelCatalogRetryDelays[0])
	got, err := svc.RevalidateModels(context.Background(), "agy", "")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(modelIDs(got), []string{"gemini-pro"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the confirmed short list", modelIDs(got), got.Stale)
	}
}

func TestAgyAccountChangeAcceptsShortListing(t *testing.T) {
	svc, discoverer, _ := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	cached, err := svc.Models(context.Background(), "agy", "", false)
	if err != nil {
		t.Fatal(err)
	}
	svc.requeueCatalog("", cached)
	got, err := svc.RevalidateModels(context.Background(), "agy", "")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(modelIDs(got), []string{"gemini-pro"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the new account's listing", modelIDs(got), got.Stale)
	}
}

func TestAgyInterruptedRefreshDoesNotConfirmShortListing(t *testing.T) {
	svc, discoverer, _ := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	refreshModels(t, svc, "agy")
	cached, ok, err := svc.cachedCatalog(context.Background(), "agy", "")
	if err != nil || !ok {
		t.Fatalf("cached catalog: ok=%v err=%v", ok, err)
	}
	if err := svc.persistCatalogState(context.Background(), cached, true, "refreshing", "", time.Time{}, cached.Generation+1); err != nil {
		t.Fatal(err)
	}
	got, err := svc.RevalidateModels(context.Background(), "agy", "")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(modelIDs(got), fullAgyListing) || got.RetryAt == nil {
		t.Fatalf("catalog = %v retryAt=%v, want the last good catalog kept with a retry", modelIDs(got), got.RetryAt)
	}
}

func TestAgyOverlappingOmissionsAreConfirmedPerModel(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(
		scriptedListing{ids: []string{"gemini-pro"}},
		scriptedListing{ids: []string{"gemini-flash"}},
		scriptedListing{ids: []string{"gemini-pro", "gemini-flash"}},
	)
	refreshModels(t, svc, "agy")
	clock.advance(modelCatalogRetryDelays[0])
	got := refreshModels(t, svc, "agy")
	if !slices.Equal(modelIDs(got), []string{"gemini-pro", "gemini-flash"}) || !got.Stale || got.RetryAt == nil {
		t.Fatalf("catalog = %v stale=%v retryAt=%v, want only the model omitted twice removed and a retry", modelIDs(got), got.Stale, got.RetryAt)
	}
	clock.advance(modelCatalogRetryDelays[0])
	if got := refreshModels(t, svc, "agy"); !slices.Equal(modelIDs(got), []string{"gemini-pro", "gemini-flash"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the recovered model kept, fresh", modelIDs(got), got.Stale)
	}
}

func TestAgyAccountChangeAcceptsShortListingAfterAFailure(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{err: errors.New("agy models: backend unavailable")}, scriptedListing{ids: []string{"gemini-pro"}})
	cached, err := svc.Models(context.Background(), "agy", "", false)
	if err != nil {
		t.Fatal(err)
	}
	svc.requeueCatalog("", cached)
	if _, err := svc.RevalidateModels(context.Background(), "agy", ""); err != nil {
		t.Fatal(err)
	}
	clock.advance(modelCatalogRetryDelays[0])
	got, err := svc.RevalidateModels(context.Background(), "agy", "")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(modelIDs(got), []string{"gemini-pro"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the new account's first listing", modelIDs(got), got.Stale)
	}
}

func TestAgyNewOmissionAfterSpentRetriesStillGetsConfirmed(t *testing.T) {
	svc, discoverer, clock := newShortListingService(t, "agy")
	failure := scriptedListing{err: errors.New("agy models: backend unavailable")}
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}}, failure, failure, scriptedListing{ids: []string{"gemini-flash"}})
	refreshModels(t, svc, "agy")
	revalidate := func(wait time.Duration) ports.AgentModelCatalog {
		t.Helper()
		clock.advance(wait)
		got, err := svc.RevalidateModels(context.Background(), "agy", "")
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	revalidate(modelCatalogRetryDelays[0])
	revalidate(modelCatalogRetryDelays[1])
	held := revalidate(modelCatalogRetryDelays[2])
	if !slices.Equal(modelIDs(held), []string{"gemini-pro", "gemini-flash"}) || held.RetryAt == nil {
		t.Fatalf("catalog = %v retryAt=%v, want the new omission held with a retry", modelIDs(held), held.RetryAt)
	}
	if wait := held.RetryAt.Sub(clock.Now()); wait != modelCatalogRetryDelays[2] {
		t.Fatalf("retry in %s, want the longest delay", wait)
	}
	if got := revalidate(modelCatalogRetryDelays[2]); !slices.Equal(modelIDs(got), []string{"gemini-flash"}) || got.Stale {
		t.Fatalf("catalog = %v stale=%v, want the omission confirmed", modelIDs(got), got.Stale)
	}
}
