package agentaccounts

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// servesHarnessProvider is a provider that answers only the questions
// servesHarness asks: which provider it is, and whether its accounts are
// scoped to its own harnesses.
type servesHarnessProvider struct {
	provider domain.AgentAccountProvider
	scoped   bool
}

func (p servesHarnessProvider) Provider() domain.AgentAccountProvider { return p.provider }
func (servesHarnessProvider) Identity(context.Context, string) (domain.AgentAccountIdentityCheck, error) {
	return domain.AgentAccountIdentityCheck{}, nil
}
func (servesHarnessProvider) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	return domain.AgentAccountLimits{}, nil
}
func (servesHarnessProvider) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}
func (servesHarnessProvider) Logout(context.Context, string) error {
	return ports.ErrAgentAccountProviderMismatch
}
func (servesHarnessProvider) Prepare(string) error               { return nil }
func (servesHarnessProvider) LaunchEnv(string) map[string]string { return nil }
func (p servesHarnessProvider) HarnessScoped() bool              { return p.scoped }

// TestServesHarnessFollowsTheHarnessProviderNotTheLaunchHarness pins that a
// harness-scoped account serves every harness that takes its provider, not
// only the single harness its provider launches. OpenCode runs under both
// OpenCode and OpenCode 2, and an OpenCode account must serve both; every
// other provider still serves only its own harness, so its launch environment
// never reaches another agent's process.
func TestServesHarnessFollowsTheHarnessProviderNotTheLaunchHarness(t *testing.T) {
	tests := []struct {
		provider domain.AgentAccountProvider
		harness  domain.AgentHarness
		want     bool
	}{
		// OpenCode's two harnesses share one provider, so an account serves both.
		{domain.AgentAccountProviderOpencode, domain.HarnessOpenCode, true},
		{domain.AgentAccountProviderOpencode, domain.HarnessOpenCodeV2, true},
		// The same provider still refuses every harness that is not OpenCode.
		{domain.AgentAccountProviderOpencode, domain.HarnessClaudeCode, false},
		{domain.AgentAccountProviderOpencode, domain.HarnessCodex, false},
		{domain.AgentAccountProviderOpencode, domain.HarnessAgy, false},
		{domain.AgentAccountProviderOpencode, domain.HarnessGrok, false},
		{domain.AgentAccountProviderOpencode, domain.HarnessAider, false},

		// Claude, Codex and agy each run under exactly one harness.
		{domain.AgentAccountProviderClaude, domain.HarnessClaudeCode, true},
		{domain.AgentAccountProviderClaude, domain.HarnessOpenCode, false},
		{domain.AgentAccountProviderClaude, domain.HarnessOpenCodeV2, false},
		{domain.AgentAccountProviderClaude, domain.HarnessCodex, false},
		{domain.AgentAccountProviderClaude, domain.HarnessAgy, false},

		{domain.AgentAccountProviderCodex, domain.HarnessCodex, true},
		{domain.AgentAccountProviderCodex, domain.HarnessClaudeCode, false},
		{domain.AgentAccountProviderCodex, domain.HarnessOpenCode, false},
		{domain.AgentAccountProviderCodex, domain.HarnessOpenCodeV2, false},
		{domain.AgentAccountProviderCodex, domain.HarnessAgy, false},

		{domain.AgentAccountProviderAgy, domain.HarnessAgy, true},
		{domain.AgentAccountProviderAgy, domain.HarnessClaudeCode, false},
		{domain.AgentAccountProviderAgy, domain.HarnessCodex, false},
		{domain.AgentAccountProviderAgy, domain.HarnessOpenCode, false},
		{domain.AgentAccountProviderAgy, domain.HarnessOpenCodeV2, false},
	}

	for _, tt := range tests {
		provider := servesHarnessProvider{provider: tt.provider, scoped: true}
		if got := servesHarness(provider, tt.provider, tt.harness); got != tt.want {
			t.Errorf("servesHarness(%s, %s) = %t, want %t", tt.provider, tt.harness, got, tt.want)
		}
	}
}

// TestServesHarnessIgnoresHarnessForAnUnscopedProvider: a provider whose
// accounts are not scoped to its own harnesses (Claude Code's device login
// once covered more than one agent) keeps serving every harness.
func TestServesHarnessIgnoresHarnessForAnUnscopedProvider(t *testing.T) {
	provider := servesHarnessProvider{provider: domain.AgentAccountProviderOpencode, scoped: false}
	for _, harness := range []domain.AgentHarness{domain.HarnessOpenCode, domain.HarnessOpenCodeV2, domain.HarnessClaudeCode, domain.HarnessAgy, domain.HarnessAider} {
		if !servesHarness(provider, domain.AgentAccountProviderOpencode, harness) {
			t.Errorf("an unscoped provider did not serve %s", harness)
		}
	}
}
