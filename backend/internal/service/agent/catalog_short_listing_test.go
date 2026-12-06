package agent

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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

func modelIDs(catalog ports.AgentModelCatalog) []string {
	ids := make([]string, 0, len(catalog.Models))
	for _, model := range catalog.Models {
		ids = append(ids, model.ID)
	}
	return ids
}

func newShortListingService(t *testing.T, agentID string) (*Service, *scriptedModelDiscoverer) {
	t.Helper()
	discoverer := &scriptedModelDiscoverer{
		fakeModelDiscoverer: &fakeModelDiscoverer{version: "v1"},
		script:              []scriptedListing{{ids: []string{"gemini-pro", "gemini-flash", "claude-sonnet"}}},
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent(agentID, agentID, nil)}, &fakeModelCache{}, discoverer)
	complete, err := svc.Models(context.Background(), agentID, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if got := modelIDs(complete); !slices.Equal(got, []string{"gemini-pro", "gemini-flash", "claude-sonnet"}) {
		t.Fatalf("initial catalog = %v", got)
	}
	return svc, discoverer
}

func TestAgyShortListingIsConfirmedBeforeDroppingModels(t *testing.T) {
	svc, discoverer := newShortListingService(t, "agy")
	// A transient short answer, then the full list again.
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}}, scriptedListing{ids: []string{"gemini-pro", "gemini-flash", "claude-sonnet"}})
	got, err := svc.Models(context.Background(), "agy", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if discoverer.calls() != 2 {
		t.Fatalf("listings = %d, want one confirmation re-list", discoverer.calls())
	}
	if ids := modelIDs(got); !slices.Equal(ids, []string{"gemini-pro", "gemini-flash", "claude-sonnet"}) {
		t.Fatalf("catalog after a short listing = %v, want every model kept", ids)
	}
}

func TestAgyModelOmittedByBothListingsIsRemoved(t *testing.T) {
	svc, discoverer := newShortListingService(t, "agy")
	// claude-sonnet is really gone; the first answer also missed gemini-flash.
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}}, scriptedListing{ids: []string{"gemini-pro", "gemini-flash"}})
	got, err := svc.Models(context.Background(), "agy", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if ids := modelIDs(got); !slices.Equal(ids, []string{"gemini-pro", "gemini-flash"}) {
		t.Fatalf("catalog = %v, want only the model both listings omitted removed", ids)
	}
	if got.Stale || got.LastSuccessAt == nil {
		t.Fatalf("confirmed catalog stale=%v lastSuccess=%v, want a fresh success", got.Stale, got.LastSuccessAt)
	}
}

func TestAgyFailedConfirmationKeepsLastGoodCatalogAndRetries(t *testing.T) {
	svc, discoverer := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}}, scriptedListing{err: errors.New("agy models: backend unavailable")})
	got, err := svc.Models(context.Background(), "agy", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if ids := modelIDs(got); !slices.Equal(ids, []string{"gemini-pro", "gemini-flash", "claude-sonnet"}) {
		t.Fatalf("catalog = %v, want last good catalog kept", ids)
	}
	if !got.Stale || !got.RefreshRecommended {
		t.Fatalf("stale=%v refreshRecommended=%v, want a scheduled retry", got.Stale, got.RefreshRecommended)
	}
}

func TestAgyChangedInputsAcceptShortListingWithoutConfirmation(t *testing.T) {
	svc, discoverer := newShortListingService(t, "agy")
	// A different account or configuration: the old choices must not carry over.
	discoverer.version = "v2"
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	got, err := svc.Models(context.Background(), "agy", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if discoverer.calls() != 1 {
		t.Fatalf("listings = %d, want no confirmation across changed inputs", discoverer.calls())
	}
	if ids := modelIDs(got); !slices.Equal(ids, []string{"gemini-pro"}) {
		t.Fatalf("catalog = %v, want the new inputs' listing", ids)
	}
}

func TestAgyCompleteListingNeedsNoConfirmation(t *testing.T) {
	svc, discoverer := newShortListingService(t, "agy")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro", "gemini-flash", "claude-sonnet", "gemini-ultra"}})
	if _, err := svc.Models(context.Background(), "agy", "", true); err != nil {
		t.Fatal(err)
	}
	if discoverer.calls() != 1 {
		t.Fatalf("listings = %d, want a single listing when nothing was dropped", discoverer.calls())
	}
}

func TestOtherAgentsTrustAShortListing(t *testing.T) {
	svc, discoverer := newShortListingService(t, "codex")
	discoverer.then(scriptedListing{ids: []string{"gemini-pro"}})
	got, err := svc.Models(context.Background(), "codex", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if discoverer.calls() != 1 || !slices.Equal(modelIDs(got), []string{"gemini-pro"}) {
		t.Fatalf("listings=%d catalog=%v, want the single listing trusted", discoverer.calls(), modelIDs(got))
	}
}

func TestMergeModelListingsKeepsOneDefault(t *testing.T) {
	latest := ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "a", IsDefault: true}}}
	merged := mergeModelListings(latest, []ports.AgentModelInfo{{ID: "a"}, {ID: "b", IsDefault: true}})
	if len(merged.Models) != 2 || merged.Models[1].ID != "b" || merged.Models[1].IsDefault {
		t.Fatalf("merged = %#v, want b appended without a second default", merged.Models)
	}
}
