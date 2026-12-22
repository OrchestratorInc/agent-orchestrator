package modelcatalog

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// claudeRequest builds a discovery request isolated from this machine.
//
// The configured-default pass reads ANTHROPIC_MODEL and ~/.claude/settings.json,
// so without this the developer's own configured model is appended to every
// catalog under test and the assertions drift per machine.
func claudeRequest(t *testing.T) ports.AgentModelDiscoveryRequest {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	t.Setenv("ANTHROPIC_MODEL", "")
	for _, key := range []string{"ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_MODEL_CONFIG"} {
		t.Setenv(key, "")
	}
	return ports.AgentModelDiscoveryRequest{
		AgentID: "claude-code", WorkingDir: t.TempDir(), Env: map[string]string{},
	}
}

func TestClaudeLocalCatalogSkipsProviderAndKeepsEfforts(t *testing.T) {
	request := claudeRequest(t)
	request.Binary = "/test/claude"
	request.Env["ANTHROPIC_MODEL"] = "opus"
	ctx := context.Background()
	d := Discoverer{
		ClaudeVersion: func(context.Context, string) (string, bool) { return "2.1.353", true },
		ClaudeModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
			t.Fatal("local model discovery tried to contact the provider")
			return nil, nil
		},
		ClaudeFingerprint: func(context.Context, ports.AgentModelDiscoveryRequest) string {
			t.Fatal("local model discovery requested a provider credential")
			return ""
		},
	}
	before := d.CatalogFingerprint(ctx, request)
	catalog, err := d.Discover(ctx, request)
	if err != nil || catalog.Source != "local" || catalog.SelectionMode != ports.ModelSelectionCatalog {
		t.Fatalf("local catalog = %+v, err = %v", catalog, err)
	}
	all := []string{"low", "medium", "high", "xhigh", "max"}
	for _, id := range []string{"opus", "sonnet", "haiku"} {
		i := slices.IndexFunc(catalog.Models, func(m ports.AgentModelInfo) bool { return m.ID == id })
		if i < 0 || !slices.Equal(catalog.Models[i].Efforts, all) || catalog.Models[i].IsDefault != (id == "opus") {
			t.Fatalf("unexpected local entry for %s in %+v", id, catalog.Models)
		}
	}
	request.Env["CLAUDE_MODEL_CONFIG"] = `{"availableModels":["claude-opus-5-5","claude-opus-4-6","claude-haiku-4-5","custom"]}`
	if d.CatalogFingerprint(ctx, request) == before {
		t.Fatal("changing the Claude model list did not invalidate the cache")
	}
	catalog, err = d.Discover(ctx, request)
	if err != nil || len(catalog.Models) != 4 {
		t.Fatalf("restricted catalog = %+v, err = %v", catalog, err)
	}
	want := map[string][]string{"claude-opus-5-5": all, "claude-opus-4-6": {"low", "medium", "high", "max"}, "claude-haiku-4-5": nil, "custom": nil}
	for _, item := range catalog.Models {
		if levels, ok := want[item.ID]; !ok || !slices.Equal(item.Efforts, levels) || item.IsDefault {
			t.Errorf("unexpected model or effort in restricted catalog: %+v", item)
		}
	}
}

func TestClaudeLocalCatalogHonorsUserModelsAndAliasOverrides(t *testing.T) {
	request := claudeRequest(t)
	request.Env["CLAUDE_CONFIG_DIR"] = t.TempDir()
	request.Binary = "/test/claude"
	d := Discoverer{ClaudeVersion: func(context.Context, string) (string, bool) { return "2.1.280", true }}
	ctx := context.Background()
	before := d.CatalogFingerprint(ctx, request)
	raw := `{"availableModels":["opus","haiku"],"env":{"ANTHROPIC_DEFAULT_OPUS_MODEL":"claude-opus-4-6"}}`
	path := filepath.Join(request.Env["CLAUDE_CONFIG_DIR"], "settings.json")
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	catalog, err := d.Discover(ctx, request)
	if err != nil || len(catalog.Models) != 2 {
		t.Fatalf("catalog = %+v, err = %v", catalog, err)
	}
	want := map[string][]string{"haiku": nil, "opus": {"low", "medium", "high", "max"}}
	for _, m := range catalog.Models {
		if levels, ok := want[m.ID]; !ok || !slices.Equal(m.Efforts, levels) {
			t.Errorf("wrong effort levels: %+v", m)
		}
	}
	if d.CatalogFingerprint(ctx, request) == before {
		t.Fatal("settings change did not invalidate model cache")
	}
	if err := os.WriteFile(path, []byte(`{"availableModels":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if restricted, err := d.Discover(ctx, request); err != nil || len(restricted.Models) != 0 {
		t.Fatalf("empty allowlist was ignored: %+v, %v", restricted, err)
	}
	request.Env["ANTHROPIC_BASE_URL"] = "https://gateway.example"
	d.ClaudeModels = func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{{ID: "gateway-model"}}, nil
	}
	if gateway, err := d.Discover(ctx, request); err != nil || len(gateway.Models) != 1 || gateway.Models[0].ID != "gateway-model" {
		t.Fatalf("local aliases replaced a custom provider: %+v, %v", gateway, err)
	}
}

// The picker must show what the configured provider actually serves. On
// Bedrock and Vertex the static aliases are simply wrong IDs.
func TestClaudeCatalogPrefersProviderModels(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{
			{ID: "us.anthropic.claude-opus-4-5-v1:0"},
			{ID: "us.anthropic.claude-sonnet-4-5-v1:0"},
		}, nil
	}
	catalog, err := discoverClaudeCatalog(context.Background(), claudeRequest(t), list)
	if err != nil {
		t.Fatal(err)
	}
	if catalog.Source != "provider" {
		t.Fatalf("source = %q, want provider", catalog.Source)
	}
	if len(catalog.Models) != 2 {
		t.Fatalf("models = %+v, want the two provider IDs", catalog.Models)
	}
	for _, model := range catalog.Models {
		if model.ID == "sonnet" || model.ID == "opus" {
			t.Fatalf("static alias %q leaked into a provider-sourced catalog", model.ID)
		}
	}
}

// A settings.json alias default (e.g. "sonnet") does not match the concrete
// snapshot IDs provider discovery returns, so it is carried as its own entry.
// It must surface with the human label the CLI uses, not the raw alias, and
// with the version the provider's own list resolves it to, so the picker reads
// "Sonnet 4.5" instead of "sonnet" or "Model not reported".
func TestClaudeConfiguredAliasDefaultCarriesHumanLabel(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{
			{ID: "claude-sonnet-4-5-20250929", Label: "Claude Sonnet 4.5"},
			{ID: "claude-opus-4-5-20251101", Label: "Claude Opus 4.5"},
		}, nil
	}
	request := claudeRequest(t)
	request.Env = map[string]string{"ANTHROPIC_MODEL": "sonnet"}
	catalog, err := discoverClaudeCatalog(context.Background(), request, list)
	if err != nil {
		t.Fatal(err)
	}
	var defaults []ports.AgentModelInfo
	for _, model := range catalog.Models {
		if model.IsDefault {
			defaults = append(defaults, model)
		}
	}
	if len(defaults) != 1 {
		t.Fatalf("default models = %+v, want exactly one", defaults)
	}
	if defaults[0].ID != "sonnet" || defaults[0].Label != "Sonnet 4.5" {
		t.Fatalf("default = %+v, want {ID: sonnet, Label: Sonnet 4.5}", defaults[0])
	}
}

// A configured custom alias or pinned snapshot AO does not know keeps its raw
// id as the label — we never invent a name for it.
func TestClaudeConfiguredUnknownDefaultKeepsRawLabel(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{{ID: "claude-sonnet-4-5-20250929", Label: "Claude Sonnet 4.5"}}, nil
	}
	request := claudeRequest(t)
	request.Env = map[string]string{"ANTHROPIC_MODEL": "my-custom-pin"}
	catalog, err := discoverClaudeCatalog(context.Background(), request, list)
	if err != nil {
		t.Fatal(err)
	}
	for _, model := range catalog.Models {
		if model.ID == "my-custom-pin" {
			if model.Label != "my-custom-pin" || !model.IsDefault {
				t.Fatalf("custom pin = %+v, want raw label and default", model)
			}
			return
		}
	}
	t.Fatal("configured custom pin was not carried into the catalog")
}

// Failed discovery leaves cache selection to the shared service. It must not
// replace a cached provider list with invented aliases.
func TestClaudeCatalogReturnsNoInventedModelsWithProviderError(t *testing.T) {
	tests := []struct {
		name string
		list ClaudeModelListFunc
	}{
		{name: "no lister wired", list: nil},
		{
			name: "provider unreachable",
			list: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
				return nil, errors.New("could not reach Anthropic")
			},
		},
		{
			name: "credential rejected",
			list: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
				return nil, errors.New("provider rejected the credential")
			},
		},
		{
			name: "chain-sourced credential, nothing readable",
			list: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
				return nil, errors.New("no credential could be resolved")
			},
		},
		{
			name: "provider returned an empty list",
			list: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
				return []ports.AgentModelInfo{}, nil
			},
		},
		{
			name: "provider returned only blanks",
			list: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
				return []ports.AgentModelInfo{{ID: ""}, {ID: "   "}}, nil
			},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			catalog, err := discoverClaudeCatalog(context.Background(), claudeRequest(t), tc.list)
			if len(catalog.Models) != 0 {
				t.Fatalf("failed discovery invented models: %+v", catalog.Models)
			}
			if !catalog.AllowCustom {
				t.Fatal("manual model entry must remain available without a cache")
			}
			if err == nil {
				t.Fatal("provider discovery failure was suppressed")
			}
		})
	}
}

func TestClaudeGatewayCatalogFailureLeavesFallbackToCache(t *testing.T) {
	request := claudeRequest(t)
	request.Env = map[string]string{
		"ANTHROPIC_BASE_URL":             "https://gateway.example",
		"ANTHROPIC_MODEL":                "gateway-primary",
		"ANTHROPIC_DEFAULT_OPUS_MODEL":   "gateway-opus",
		"ANTHROPIC_DEFAULT_SONNET_MODEL": "gateway-shared",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL":  "gateway-shared",
		"ANTHROPIC_SMALL_FAST_MODEL":     "gateway-fast",
	}
	listCalls := 0
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		listCalls++
		return nil, errors.New("gateway does not implement /v1/models")
	}

	catalog, err := discoverClaudeCatalog(context.Background(), request, list)
	if err == nil {
		t.Fatal("gateway listing failure was reported as successful discovery")
	}
	if listCalls != 1 {
		t.Fatalf("provider listing calls = %d, want exactly one", listCalls)
	}
	if catalog.Source == "provider" {
		t.Fatalf("source = %q, want unverified fallback provenance", catalog.Source)
	}
	if catalog.CustomModelEntry != ports.CustomModelEntryDirect || !catalog.AllowCustom {
		t.Fatalf("custom entry = (%q, %v), want direct enabled", catalog.CustomModelEntry, catalog.AllowCustom)
	}
	if len(catalog.Models) != 0 {
		t.Fatalf("models = %#v, want no replacement list on discovery failure", catalog.Models)
	}
}

func TestClaudeProviderModelsAreDeduped(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{
			{ID: "claude-opus-4-5-20251101"},
			{ID: "claude-opus-4-5-20251101"},
			{ID: " claude-haiku-4-5 "},
		}, nil
	}
	catalog, err := discoverClaudeCatalog(context.Background(), claudeRequest(t), list)
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.Models) != 2 {
		t.Fatalf("models = %+v, want duplicates collapsed and whitespace trimmed", catalog.Models)
	}
}

func TestProviderModelsPreserveProviderLabelsAndFallBackToRawIDs(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{
			{ID: "claude-opus-5", Label: "Claude Opus 5", Efforts: []string{"low", "max"}},
			{ID: "claude-sonnet-4-5-20250929", Label: "Claude Sonnet 4.5"},
			// No display name: the raw provider ID is the honest fallback.
			{ID: "claude-haiku-4-5-20251001"},
		}, nil
	}
	catalog, err := discoverClaudeCatalog(context.Background(), claudeRequest(t), list)
	if err != nil {
		t.Fatal(err)
	}
	labels := map[string]string{}
	for _, model := range catalog.Models {
		labels[model.ID] = model.Label
	}
	if labels["claude-opus-5"] != "Claude Opus 5" {
		t.Fatalf("label = %q, want provider label", labels["claude-opus-5"])
	}
	if labels["claude-sonnet-4-5-20250929"] != "Claude Sonnet 4.5" {
		t.Fatalf("label = %q, want provider label", labels["claude-sonnet-4-5-20250929"])
	}
	if labels["claude-haiku-4-5-20251001"] != "claude-haiku-4-5-20251001" {
		t.Fatalf("fallback label = %q, want raw model ID", labels["claude-haiku-4-5-20251001"])
	}
}

// Efforts must survive normalization attached to their own model.
func TestProviderEffortsSurviveNormalization(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{
			{ID: "claude-opus-5", Efforts: []string{"low", "medium", "high", "xhigh", "max"}},
			{ID: "claude-opus-4-6", Efforts: []string{"low", "medium", "high", "max"}},
			{ID: "claude-sonnet-4-5-20250929"},
		}, nil
	}
	catalog, err := discoverClaudeCatalog(context.Background(), claudeRequest(t), list)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, model := range catalog.Models {
		got[model.ID] = len(model.Efforts)
	}
	if got["claude-opus-5"] != 5 || got["claude-opus-4-6"] != 4 {
		t.Fatalf("effort counts = %v, want per-model levels preserved", got)
	}
	if got["claude-sonnet-4-5-20250929"] != 0 {
		t.Fatalf("a model with no efforts must carry none, got %d", got["claude-sonnet-4-5-20250929"])
	}
}

// A gateway that serves requests but lists no models (a custom endpoint whose
// /v1/models answers 404) offers the model configured for it as the default
// instead of an error and an empty picker. Other IDs can still be typed.
func TestClaudeCatalogOffersTheConfiguredModelOfAnUnlistedGateway(t *testing.T) {
	request := claudeRequest(t)
	request.Env = map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.com", "ANTHROPIC_MODEL": "gateway-model"}
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return nil, fmt.Errorf("the configured gateway returned HTTP 404: %w", ports.ErrAgentModelDiscoveryNoListing)
	}
	catalog, err := discoverClaudeCatalog(context.Background(), request, list)
	if err != nil {
		t.Fatalf("discoverClaudeCatalog: %v, want the configured model offered", err)
	}
	if len(catalog.Models) != 1 || catalog.Models[0].ID != "gateway-model" || !catalog.Models[0].IsDefault {
		t.Fatalf("models = %+v, want only the configured model, as the default", catalog.Models)
	}
	if catalog.Source != "configured" || !catalog.AllowCustom {
		t.Fatalf("catalog = %+v, want a configured source that still takes typed IDs", catalog)
	}
}

// Without a configured model there is nothing to offer, so the missing
// listing is still reported.
func TestClaudeCatalogReportsAnUnlistedGatewayWithoutAConfiguredModel(t *testing.T) {
	request := claudeRequest(t)
	request.Env = map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.com"}
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return nil, ports.ErrAgentModelDiscoveryNoListing
	}
	catalog, err := discoverClaudeCatalog(context.Background(), request, list)
	if !errors.Is(err, ports.ErrAgentModelDiscoveryNoListing) || len(catalog.Models) != 0 {
		t.Fatalf("catalog = %+v, err = %v; want the missing listing reported", catalog, err)
	}
}

// Only a missing listing falls back: any other failure keeps its error, so the
// catalog service keeps the last good list instead of shrinking it to one model.
func TestClaudeCatalogKeepsOtherFailuresWithAConfiguredModel(t *testing.T) {
	request := claudeRequest(t)
	request.Env = map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.com", "ANTHROPIC_MODEL": "gateway-model"}
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return nil, errors.New("connection refused")
	}
	if catalog, err := discoverClaudeCatalog(context.Background(), request, list); err == nil {
		t.Fatalf("catalog = %+v, want the discovery failure kept", catalog)
	}
}

// The model IDs added to a custom endpoint that lists none are offered after
// its default.
func TestClaudeCatalogOffersTheAddedModelsOfAnUnlistedGateway(t *testing.T) {
	request := claudeRequest(t)
	request.Env = map[string]string{
		"ANTHROPIC_BASE_URL": "https://gateway.example.com", "ANTHROPIC_MODEL": "added-2",
		harnessendpoint.ClaudeModelListEnv: "added-1,added-2",
	}
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return nil, ports.ErrAgentModelDiscoveryNoListing
	}
	catalog, err := discoverClaudeCatalog(context.Background(), request, list)
	if err != nil {
		t.Fatalf("discoverClaudeCatalog: %v", err)
	}
	if len(catalog.Models) != 2 || catalog.Models[0].ID != "added-2" || !catalog.Models[0].IsDefault ||
		catalog.Models[1].ID != "added-1" || catalog.Models[1].IsDefault {
		t.Fatalf("models = %+v, want the default then the added model", catalog.Models)
	}
}
