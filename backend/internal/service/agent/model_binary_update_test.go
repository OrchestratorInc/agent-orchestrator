package agent

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// binaryAwareDiscoverer fingerprints the executable and the configuration
// separately, like the real discoverer: a self-updated agent CLI changes only
// the binary part.
type binaryAwareDiscoverer struct {
	*fakeModelDiscoverer
	binaryVersion string
	configVersion string
}

func (d *binaryAwareDiscoverer) CatalogFingerprint(ctx context.Context, request ports.AgentModelDiscoveryRequest) string {
	_ = d.fakeModelDiscoverer.CatalogFingerprint(ctx, request)
	if request.Binary == "" {
		return d.configVersion
	}
	return d.configVersion + "|" + d.binaryVersion
}

func newBinaryAwareService(t *testing.T) (*Service, *fakeModelCache, *binaryAwareDiscoverer) {
	t.Helper()
	cache := &fakeModelCache{}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}
	return svc, cache, discoverer
}

func storedModelIDs(t *testing.T, cache *fakeModelCache) ([]string, ports.CachedAgentModelCatalog) {
	t.Helper()
	record, ok, err := cache.GetAgentModelCatalog(context.Background(), "cursor", "")
	if err != nil || !ok {
		t.Fatalf("stored catalog ok=%v err=%v", ok, err)
	}
	var catalog ports.AgentModelCatalog
	if err := json.Unmarshal([]byte(record.CatalogJSON), &catalog); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(catalog.Models))
	for _, model := range catalog.Models {
		ids = append(ids, model.ID)
	}
	return ids, record
}

func TestFailedUpdateAfterAgentSelfUpdateKeepsSavedModels(t *testing.T) {
	svc, cache, discoverer := newBinaryAwareService(t)

	// The agent CLI updated itself and its model command now fails.
	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil

	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "model-one" || !got.Stale {
		t.Fatalf("catalog = %#v, want the saved models kept and marked stale", got)
	}
	ids, record := storedModelIDs(t, cache)
	if len(ids) != 1 || ids[0] != "model-one" {
		t.Fatalf("stored models = %v, want the saved models kept", ids)
	}
	if record.BinaryVersion != "signed-in|cursor-2" {
		t.Fatalf("stored fingerprint = %q, want the current one so retries follow the normal budget", record.BinaryVersion)
	}
	if record.RetryCount != 1 {
		t.Fatalf("retry count = %d, want one retry spent", record.RetryCount)
	}
}

func TestFailedUpdateAfterConfigChangeDropsSavedModels(t *testing.T) {
	svc, cache, discoverer := newBinaryAwareService(t)

	// A credential or configuration change can invalidate provider model IDs,
	// so the saved list must not survive a failed rediscovery.
	discoverer.binaryVersion = "cursor-2"
	discoverer.configVersion = "signed-in-other-account"
	discoverer.err = errors.New("cursor model discovery: exit status 1")
	discoverer.catalog.Models = nil

	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 0 {
		t.Fatalf("catalog = %#v, want no models carried over from other credentials", got)
	}
	if ids, _ := storedModelIDs(t, cache); len(ids) != 0 {
		t.Fatalf("stored models = %v, want none carried over from other credentials", ids)
	}
}
