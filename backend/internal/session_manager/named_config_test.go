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
	for name, tc := range map[string]struct {
		harness     domain.AgentHarness
		catalog     ports.AgentModelCatalog
		config      ports.AgentConfig
		effortNamed bool
		want        ports.AgentConfig
		wantErr     error
	}{
		"listed":              {domain.HarnessCodex, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "high"}, true, ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "high"}, nil},
		"named bad effort":    {domain.HarnessCodex, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "max"}, true, ports.AgentConfig{}, ports.ErrUnsupportedEffort},
		"inherited effort":    {domain.HarnessCodex, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "gpt-6.3-astra", Effort: "max"}, false, ports.AgentConfig{Model: "gpt-6.3-astra"}, nil},
		"needs newer agent":   {domain.HarnessClaudeCode, listed(ports.CustomModelEntryDirect, false), ports.AgentConfig{Model: "too-new"}, false, ports.AgentConfig{}, ErrUnsupportedModel},
		"unlisted":            {domain.HarnessDroid, listed(ports.CustomModelEntryNone, false), ports.AgentConfig{Model: "gone"}, false, ports.AgentConfig{}, ErrUnsupportedModel},
		"unlisted when stale": {domain.HarnessDroid, listed(ports.CustomModelEntryNone, true), ports.AgentConfig{Model: "gone"}, false, ports.AgentConfig{Model: "gone"}, nil},
		"mode agent":          {domain.HarnessAmp, ports.AgentModelCatalog{}, ports.AgentConfig{Model: "high"}, false, ports.AgentConfig{Mode: "high"}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			m, _, _, _ := newManager()
			m.modelCatalog = &refreshCountingCatalog{catalog: tc.catalog}
			got, err := m.ResolveNamedConfig(context.Background(), "mer", tc.harness, domain.SessionModeChat, tc.config, tc.effortNamed)
			if !errors.Is(err, tc.wantErr) || (tc.wantErr == nil && got != tc.want) {
				t.Fatalf("got %+v, %v; want %+v, %v", got, err, tc.want, tc.wantErr)
			}
		})
	}
}
