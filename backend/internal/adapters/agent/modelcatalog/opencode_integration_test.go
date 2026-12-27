package modelcatalog

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// forEachRealOpenCode runs test against each installed OpenCode major, resolved
// the way the daemon does, in a fresh home. A major that is not installed skips.
func forEachRealOpenCode(t *testing.T, test func(t *testing.T, agentID, binary string)) {
	for major, agentID := range map[int]string{1: "opencode", 2: "opencode-v2"} {
		t.Run(agentID, func(t *testing.T) {
			binary, err := opencode.ResolveBinaryForMajor(t.Context(), major)
			var mismatch *opencode.IncompatibleVersionError
			if errors.Is(err, ports.ErrAgentBinaryNotFound) || errors.As(err, &mismatch) {
				t.Skipf("OpenCode %d is not installed: %v", major, err)
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"} {
				t.Setenv(key, t.TempDir())
			}
			test(t, agentID, binary)
		})
	}
}

// TestOpenCodeCommandCatalogRunsAgainstRealBinary guards the CLI contract
// still used by credential-scoped cloud discovery (including no --pure flag).
func TestOpenCodeCommandCatalogRunsAgainstRealBinary(t *testing.T) {
	forEachRealOpenCode(t, func(t *testing.T, agentID, binary string) {
		catalog, err := discoverCommandCatalog(context.Background(), agentID, binary, "", nil, false)
		if err != nil {
			t.Fatalf("live opencode discovery failed: %v", err)
		}
		if len(catalog.Models) == 0 {
			t.Fatalf("live opencode discovery returned no models")
		}
	})
}

// TestOpenCodeCredentialScopeListsProviderModels proves the cloud path
// end-to-end: a credential type marks that provider's env var present, so the
// real `opencode models` lists that provider's catalog (what the cloud VM runs).
func TestOpenCodeCredentialScopeListsProviderModels(t *testing.T) {
	forEachRealOpenCode(t, func(t *testing.T, agentID, binary string) {
		catalog, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
			AgentID:        agentID,
			Binary:         binary,
			CredentialType: "anthropic_api_key",
		})
		if err != nil {
			t.Fatalf("credential-scoped opencode discovery failed: %v", err)
		}
		var anthropic int
		for _, model := range catalog.Models {
			if strings.HasPrefix(model.ID, "anthropic/") {
				anthropic++
			}
		}
		if anthropic == 0 {
			t.Fatalf("credential scope anthropic_api_key listed no anthropic/* models (got %d models); "+
				"provider-presence env did not unlock the provider", len(catalog.Models))
		}
	})
}
