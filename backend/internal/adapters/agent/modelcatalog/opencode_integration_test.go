package modelcatalog

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func resolveOpenCode1(t *testing.T, optional bool) string {
	t.Helper()
	binary, err := opencode.ResolveBinaryForMajor(t.Context(), 1)
	if optional && (errors.Is(err, ports.ErrAgentBinaryNotFound) || errors.Is(err, ports.ErrOnlyOpenCode2)) {
		t.Skipf("OpenCode 1 not installed: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"} {
		t.Setenv(key, t.TempDir())
	}
	return binary
}

func TestOpenCodeCredentialDiscoveryWithBothMajors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	fake := func(version string) string {
		t.Helper()
		path := filepath.Join(t.TempDir(), "opencode")
		script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo ` + version + `; exit 0; fi
[ "` + version + `" = "1.19.6" ] && [ "$*" = "models" ] && [ "$ANTHROPIC_API_KEY" = "` + modelDiscoveryPresenceValue + `" ] || exit 1
echo anthropic/fixture-model
`
		if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}
	v2, v1 := fake("2.6.7"), fake("1.19.6")
	t.Cleanup(opencode.SetBinaryCandidatesForTest(v2, v1))
	binary := resolveOpenCode1(t, false)
	if binary != v1 {
		t.Fatalf("selected %s, want %s", binary, v1)
	}
	checkOpenCodeCredentialScope(t, binary)
}

// TestOpenCodeCommandCatalogRunsAgainstRealBinary guards the CLI contract
// still used by credential-scoped cloud discovery (including no --pure flag).
func TestOpenCodeCommandCatalogRunsAgainstRealBinary(t *testing.T) {
	binary := resolveOpenCode1(t, true)
	catalog, err := discoverCommandCatalog(context.Background(), "opencode", binary, "", nil, false)
	if err != nil {
		t.Fatalf("live opencode discovery failed: %v", err)
	}
	if len(catalog.Models) == 0 {
		t.Fatalf("live opencode discovery returned no models")
	}
}

// TestOpenCodeCredentialScopeListsProviderModels proves the cloud path
// end-to-end: a credential type marks that provider's env var present, so the
// real `opencode models` lists that provider's catalog (what the cloud VM runs).
func TestOpenCodeCredentialScopeListsProviderModels(t *testing.T) {
	checkOpenCodeCredentialScope(t, resolveOpenCode1(t, true))
}

func checkOpenCodeCredentialScope(t *testing.T, binary string) {
	t.Helper()
	catalog, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID:        "opencode",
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
}
