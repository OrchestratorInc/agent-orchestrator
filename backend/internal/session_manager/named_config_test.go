package sessionmanager

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestResolveNamedConfigNeverSubstitutes(t *testing.T) {
	listed := func(entry ports.CustomModelEntryMode, stale bool) ports.AgentModelCatalog {
		return ports.AgentModelCatalog{CustomModelEntry: entry, Stale: stale, Models: []ports.AgentModelInfo{
			{ID: "gpt-6.3-astra", Efforts: []string{"low", "high"}},
			{ID: "too-new", RequiresVersion: "9.0.0", UnavailableReason: "Update the agent."},
		}}
	}
	folded := ports.CollapseModelEffortVariants(ports.AgentModelCatalog{CustomModelEntry: ports.CustomModelEntryNone, Models: []ports.AgentModelInfo{
		{ID: "gemini-4-neon-high", Label: "Gemini 4 Neon (High)"},
		{ID: "gemini-4-neon-low", Label: "Gemini 4 Neon (Low)"},
	}})
	for name, tc := range map[string]struct {
		harness domain.AgentHarness
		catalog ports.AgentModelCatalog
		config  ports.AgentConfig
		named   ports.AgentConfig
		want    ports.AgentConfig
		wantErr error
	}{
		"listed":                              {domain.HarnessCodex, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "high"}, ports.AgentConfig{Effort: "high"}, ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "high"}, nil},
		"named bad effort":                    {domain.HarnessCodex, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "max"}, ports.AgentConfig{Effort: "max"}, ports.AgentConfig{}, ports.ErrUnsupportedEffort},
		"inherited effort":                    {domain.HarnessCodex, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "max"}, ports.AgentConfig{}, ports.AgentConfig{Model: "gpt-6.3-astra"}, nil},
		"needs newer agent":                   {domain.HarnessClaudeCode, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "too-new"}, ports.AgentConfig{}, ports.AgentConfig{}, ErrUnsupportedModel},
		"unlisted":                            {domain.HarnessDroid, listed(ports.CustomModelEntryNone, false), ports.AgentConfig{Model: "gone"}, ports.AgentConfig{}, ports.AgentConfig{}, ErrUnsupportedModel},
		"unlisted when stale":                 {domain.HarnessDroid, listed(ports.CustomModelEntryNone, true), ports.AgentConfig{Model: "gone"}, ports.AgentConfig{}, ports.AgentConfig{Model: "gone"}, nil},
		"folded with effort":                  {domain.HarnessAgy, folded, ports.AgentConfig{Model: "gemini-4-neon", Effort: "low"}, ports.AgentConfig{Effort: "low"}, ports.AgentConfig{Model: "gemini-4-neon-low", Effort: "low"}, nil},
		"folded variant id":                   {domain.HarnessAgy, folded, ports.AgentConfig{Model: "gemini-4-neon-high"}, ports.AgentConfig{}, ports.AgentConfig{Model: "gemini-4-neon-high", Effort: "high"}, nil},
		"folded variant id over saved effort": {domain.HarnessAgy, folded, ports.AgentConfig{Model: "gemini-4-neon-low", Effort: "high"}, ports.AgentConfig{Model: "gemini-4-neon-low"}, ports.AgentConfig{Model: "gemini-4-neon-low", Effort: "low"}, nil},
		"folded unlisted effort":              {domain.HarnessAgy, folded, ports.AgentConfig{Model: "gemini-4-neon-max"}, ports.AgentConfig{}, ports.AgentConfig{}, ErrUnsupportedModel},
		"named mode":                          {domain.HarnessAmp, ports.AgentModelCatalog{}, ports.AgentConfig{Mode: "low"}, ports.AgentConfig{Mode: "low"}, ports.AgentConfig{Mode: "low"}, nil},
		"mode without modes":                  {domain.HarnessCodex, ports.AgentModelCatalog{}, ports.AgentConfig{Mode: "low"}, ports.AgentConfig{Mode: "low"}, ports.AgentConfig{}, ErrUnsupportedModel},
		"model against mode":                  {domain.HarnessAmp, ports.AgentModelCatalog{}, ports.AgentConfig{Model: "high", Mode: "low"}, ports.AgentConfig{Model: "high", Mode: "low"}, ports.AgentConfig{}, ErrUnsupportedModel},
		"saved unused mode":                   {domain.HarnessCodex, ports.AgentModelCatalog{}, ports.AgentConfig{Mode: "low", Effort: "high"}, ports.AgentConfig{Effort: "high"}, ports.AgentConfig{Mode: "low", Effort: "high"}, nil},
		"mode agent":                          {domain.HarnessAmp, ports.AgentModelCatalog{}, ports.AgentConfig{Model: "high"}, ports.AgentConfig{}, ports.AgentConfig{Mode: "high"}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			m, _, _, _ := newManager()
			m.modelCatalog = &refreshCountingCatalog{catalog: tc.catalog}
			got, err := m.ResolveNamedConfig(context.Background(), "mer", tc.harness, domain.SessionModeChat, tc.config, tc.named)
			if !errors.Is(err, tc.wantErr) || (tc.wantErr == nil && got != tc.want) {
				t.Fatalf("got %+v, %v; want %+v, %v", got, err, tc.want, tc.wantErr)
			}
		})
	}
}
