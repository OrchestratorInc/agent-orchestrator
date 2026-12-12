package domain

import "testing"

// TestAgentAccountProvidersMapToTheirHarness: every provider is run by one
// harness, and that harness's accounts are the provider's.
func TestAgentAccountProvidersMapToTheirHarness(t *testing.T) {
	want := map[AgentAccountProvider]AgentHarness{
		AgentAccountProviderClaude:   HarnessClaudeCode,
		AgentAccountProviderCodex:    HarnessCodex,
		AgentAccountProviderAgy:      HarnessAgy,
		AgentAccountProviderOpencode: HarnessOpenCode,
	}
	if len(AgentAccountProviders) != len(want) {
		t.Fatalf("providers = %v, want %d", AgentAccountProviders, len(want))
	}
	for _, p := range AgentAccountProviders {
		harness, ok := AgentHarnessFor(p)
		if !ok || harness != want[p] {
			t.Fatalf("AgentHarnessFor(%s) = %q, %v, want %q", p, harness, ok, want[p])
		}
		if back, ok := AgentAccountProviderFor(harness); !ok || back != p {
			t.Fatalf("AgentAccountProviderFor(%s) = %q, %v, want %q", harness, back, ok, p)
		}
	}
	if _, ok := AgentAccountProviderFor(HarnessGemini); ok {
		t.Fatal("the Gemini CLI harness has accounts")
	}
}

// TestBothOpenCodeHarnessesShareTheOpenCodeProvider: an OpenCode session runs
// the computer's one OpenCode Go login whichever harness it picked, and that
// login's accounts launch the OpenCode harness.
func TestBothOpenCodeHarnessesShareTheOpenCodeProvider(t *testing.T) {
	for _, harness := range []AgentHarness{HarnessOpenCode, HarnessOpenCodeV2} {
		p, ok := AgentAccountProviderFor(harness)
		if !ok || p != AgentAccountProviderOpencode {
			t.Fatalf("AgentAccountProviderFor(%s) = %q, %v, want %q", harness, p, ok, AgentAccountProviderOpencode)
		}
	}
	harness, ok := AgentHarnessFor(AgentAccountProviderOpencode)
	if !ok || harness != HarnessOpenCode {
		t.Fatalf("AgentHarnessFor(%s) = %q, %v, want %q", AgentAccountProviderOpencode, harness, ok, HarnessOpenCode)
	}
}
