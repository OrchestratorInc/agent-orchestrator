package sessionmanager

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func defaultAgentsManager() *Manager {
	return savedDefaultsManager(savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{
		domain.HarnessClaudeCode: {DefaultModel: "sonnet-5", DefaultEffort: "low"},
	}},
		ports.AgentModelInfo{ID: "opus-5", IsDefault: true, Efforts: []string{"low", "high"}, DefaultEffort: "high"},
		ports.AgentModelInfo{ID: "sonnet-5", Efforts: []string{"low", "medium"}, DefaultEffort: "medium"},
	)
}

func TestDefaultAgentsNamesInheritedValues(t *testing.T) {
	const (
		role, project, settings, worker, agent = domain.DefaultSourceRole, domain.DefaultSourceProject, domain.DefaultSourceSettings, domain.DefaultSourceWorker, domain.DefaultSourceAgent
	)
	claude, codex := domain.HarnessClaudeCode, domain.HarnessCodex
	for name, tc := range map[string]struct {
		cfg  domain.ProjectConfig
		want domain.DefaultAgents
	}{
		"nothing set": {domain.ProjectConfig{}, domain.DefaultAgents{
			Reviewer: domain.DefaultAgent{Agent: "claude-code", Model: "opus-5", ModelSource: agent, Effort: "high", EffortSource: agent},
		}},
		"app settings, and a reviewer that takes the worker's agent but not them": {domain.ProjectConfig{
			Worker: domain.RoleOverride{Harness: claude}, Orchestrator: domain.RoleOverride{Harness: codex},
		}, domain.DefaultAgents{
			Worker:       domain.DefaultAgent{Agent: "claude-code", Model: "sonnet-5", ModelSource: settings, Effort: "low", EffortSource: settings},
			Orchestrator: domain.DefaultAgent{Agent: "codex", Model: "opus-5", ModelSource: agent, Effort: "high", EffortSource: agent},
			Reviewer:     domain.DefaultAgent{Agent: "claude-code", Model: "opus-5", ModelSource: agent, Effort: "high", EffortSource: agent},
		}},
		"project default under a role, and a reviewer from the worker": {domain.ProjectConfig{
			AgentConfig:  domain.AgentConfig{Model: "sonnet-5"},
			Worker:       domain.RoleOverride{Harness: codex, AgentConfig: domain.AgentConfig{Effort: "low"}},
			Orchestrator: domain.RoleOverride{Harness: codex, AgentConfig: domain.AgentConfig{Model: "opus-5"}},
		}, domain.DefaultAgents{
			Worker:       domain.DefaultAgent{Agent: "codex", Model: "sonnet-5", ModelSource: project, Effort: "low", EffortSource: role},
			Orchestrator: domain.DefaultAgent{Agent: "codex", Model: "opus-5", ModelSource: role, Effort: "high", EffortSource: agent},
			Reviewer:     domain.DefaultAgent{Agent: "codex", Model: "sonnet-5", ModelSource: worker, Effort: "low", EffortSource: worker},
		}},
		"a reviewer of its own": {domain.ProjectConfig{
			Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerCodex, AgentConfig: domain.AgentConfig{Model: "sonnet-5", Effort: "medium"}}},
		}, domain.DefaultAgents{
			Reviewer: domain.DefaultAgent{Agent: "codex", Model: "sonnet-5", ModelSource: role, Effort: "medium", EffortSource: role},
		}},
	} {
		t.Run(name, func(t *testing.T) {
			if got := defaultAgentsManager().DefaultAgents(context.Background(), "web", tc.cfg); got != tc.want {
				t.Fatalf("got  %+v\nwant %+v", got, tc.want)
			}
		})
	}
}

func TestCheckDefaultAgentsRefusesOnlyAChangeThatCannotRun(t *testing.T) {
	config := func(model, effort string) domain.ProjectConfig {
		return domain.ProjectConfig{
			Worker:    domain.RoleOverride{Harness: domain.HarnessCodex, AgentConfig: domain.AgentConfig{Model: model, Effort: effort}},
			Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerCodex, AgentConfig: domain.AgentConfig{Model: model, Effort: effort}}},
		}
	}
	good, bad := config("sonnet-5", "medium"), config("sonnet-5", "high")
	mixed := bad
	mixed.Worker = good.Worker
	settings := domain.ProjectConfig{Worker: domain.RoleOverride{
		Harness: domain.HarnessClaudeCode, AgentConfig: domain.AgentConfig{Effort: "medium"},
	}}
	agentsOwn := settings
	agentsOwn.Worker.AgentConfig.DefaultModel = true
	for name, tc := range map[string]struct {
		saved, next domain.ProjectConfig
		says        string
	}{
		"a level the model takes":                {bad, good, ""},
		"a level it lacks":                       {good, bad, `worker: unsupported model effort "high" for model "sonnet-5"`},
		"a level the reviewer's lacks":           {good, mixed, `reviewer: unsupported model effort "high"`},
		"a level the default lacks":              {good, config("", "medium"), `"medium" for model "opus-5"`},
		"a level the app settings' model takes":  {good, settings, ""},
		"only the switch to the agent's default": {settings, agentsOwn, `"medium" for model "opus-5"`},
		"a project effort an agent without levels ignores": {good, domain.ProjectConfig{
			AgentConfig: domain.AgentConfig{Effort: "high"}, Worker: domain.RoleOverride{Harness: domain.HarnessGoose},
		}, ""},
		"a refused choice already saved": {bad, bad, ""},
		"a model nobody lists":           {good, config("typed-by-hand", "high"), ""},
	} {
		t.Run(name, func(t *testing.T) {
			err := defaultAgentsManager().CheckDefaultAgents(context.Background(), "web", tc.saved, tc.next)
			if tc.says == "" && err != nil || tc.says != "" && (err == nil || !strings.Contains(err.Error(), tc.says)) {
				t.Fatalf("got %v, want %q", err, tc.says)
			}
		})
	}
}

func TestCheckDefaultAgentsTakesNoProofFromAnOldCatalog(t *testing.T) {
	m := defaultAgentsManager()
	m.modelCatalog.(*refreshCountingCatalog).catalog.Stale = true
	worker := func(harness domain.AgentHarness) domain.ProjectConfig {
		return domain.ProjectConfig{Worker: domain.RoleOverride{Harness: harness, AgentConfig: domain.AgentConfig{Model: "sonnet-5", Effort: "high"}}}
	}
	next := worker(domain.HarnessCodex)
	next.Reviewers = []domain.ReviewerConfig{{Harness: domain.ReviewerCodex, AgentConfig: domain.AgentConfig{Model: "sonnet-5", Effort: "high"}}}
	if err := m.CheckDefaultAgents(context.Background(), "web", domain.ProjectConfig{}, next); err != nil {
		t.Fatalf("a level an old catalog lacks: %v", err)
	}
	fresh := defaultAgentsManager().modelCatalog.(*refreshCountingCatalog).catalog
	for name, tc := range map[string]struct {
		first, later ports.AgentModelCatalog
		refused      bool
	}{
		"refreshed after the read": {m.modelCatalog.(*refreshCountingCatalog).catalog, fresh, false},
		"grown old after the read": {fresh, m.modelCatalog.(*refreshCountingCatalog).catalog, true},
	} {
		m.modelCatalog = &changingCatalog{reads: []ports.AgentModelCatalog{tc.first, tc.later}}
		if err := m.CheckDefaultAgents(context.Background(), "web", domain.ProjectConfig{}, worker(domain.HarnessCodex)); (err != nil) != tc.refused {
			t.Fatalf("catalog %s: %v", name, err)
		}
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessGoose, domain.HarnessKiro} {
		m := defaultAgentsManager()
		m.modelCatalog.(*refreshCountingCatalog).catalog.Stale = true
		next := worker(harness)
		next.Worker.AgentConfig.Effort = "no-such-level"
		if err := m.CheckDefaultAgents(context.Background(), "web", domain.ProjectConfig{}, next); err == nil {
			t.Fatalf("%s took a level it never has", harness)
		}
	}
}

type changingCatalog struct{ reads []ports.AgentModelCatalog }

func (c *changingCatalog) Models(_ context.Context, _, _ string, refresh bool) (ports.AgentModelCatalog, error) {
	if refresh {
		panic("a check of saved defaults started a model refresh")
	}
	catalog := c.reads[0]
	if len(c.reads) > 1 {
		c.reads = c.reads[1:]
	}
	return catalog, nil
}
