package domain

import "testing"

// TestAgentAccountProvidersMapToTheirHarness: every provider is run by one
// harness, and that harness's accounts are the provider's. Grok only shows
// limits, so no session may bind to it.
func TestAgentAccountProvidersMapToTheirHarness(t *testing.T) {
	want := map[AgentAccountProvider]AgentHarness{
		AgentAccountProviderClaude:   HarnessClaudeCode,
		AgentAccountProviderCodex:    HarnessCodex,
		AgentAccountProviderAgy:      HarnessAgy,
		AgentAccountProviderOpencode: HarnessOpenCode,
	}
	if len(AgentAccountProviders) != len(want)+1 {
		t.Fatalf("providers = %v, want %d and Grok", AgentAccountProviders, len(want))
	}
	if harness, ok := AgentHarnessFor(AgentAccountProviderGrok); ok {
		t.Fatalf("Grok accounts run %q, want no harness", harness)
	}
	if provider, ok := AgentAccountProviderFor(HarnessGrok); ok {
		t.Fatalf("Grok sessions bind to %q accounts, want none", provider)
	}
	for _, p := range AgentAccountProviders {
		if p == AgentAccountProviderGrok {
			continue
		}
		harness, ok := AgentHarnessFor(p)
		if !ok || harness != want[p] {
			t.Fatalf("AgentHarnessFor(%s) = %q, %v, want %q", p, harness, ok, want[p])
		}
		if back, ok := AgentAccountProviderFor(harness); !ok || back != p {
			t.Fatalf("AgentAccountProviderFor(%s) = %q, %v, want %q", harness, back, ok, p)
		}
	}
	if back, ok := AgentAccountProviderFor(HarnessOpenCodeV2); !ok || back != AgentAccountProviderOpencode {
		t.Fatalf("AgentAccountProviderFor(%s) = %q, %v, want %q", HarnessOpenCodeV2, back, ok, AgentAccountProviderOpencode)
	}
	if _, ok := AgentAccountProviderFor(HarnessGemini); ok {
		t.Fatal("the Gemini CLI harness has accounts")
	}
}
