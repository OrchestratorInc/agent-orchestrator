package sessionmanager

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// savedDefaultsFake is the settings service as the manager sees it.
type savedDefaultsFake struct {
	harness    map[domain.AgentHarness]domain.HarnessDefault
	standalone domain.StandaloneDefault
}

func (savedDefaultsFake) DefaultSessionMode(context.Context) domain.SessionMode {
	return domain.SessionModeTUI
}

func (savedDefaultsFake) DefaultPermissions(context.Context, domain.AgentHarness) domain.PermissionMode {
	return ""
}

func (f savedDefaultsFake) HarnessDefault(_ context.Context, agent domain.AgentHarness) domain.HarnessDefault {
	return f.harness[agent]
}

func (f savedDefaultsFake) StandaloneDefault(context.Context) domain.StandaloneDefault {
	return f.standalone
}

func savedDefaultsManager(defaults savedDefaultsFake, models ...ports.AgentModelInfo) *Manager {
	return &Manager{
		backgroundContext: context.Background(),
		logger:            slog.New(slog.DiscardHandler),
		defaults:          defaults,
		modelCatalog:      &refreshCountingCatalog{catalog: ports.AgentModelCatalog{Models: models}},
	}
}

func TestSavedModelDefaultPrecedence(t *testing.T) {
	ctx := context.Background()
	defaults := savedDefaultsFake{
		harness: map[domain.AgentHarness]domain.HarnessDefault{
			domain.HarnessCodex: {DefaultModel: "gpt-agent", DefaultEffort: "high"},
		},
		standalone: domain.StandaloneDefault{Agent: domain.HarnessCodex, Model: "gpt-standalone", Effort: "low"},
	}
	m := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-agent"}, ports.AgentModelInfo{ID: "gpt-standalone"}, ports.AgentModelInfo{ID: "gpt-explicit"})
	worker := func(project domain.ProjectID, model string) ports.SpawnConfig {
		return ports.SpawnConfig{ProjectID: project, Kind: domain.KindWorker, Harness: domain.HarnessCodex, AgentConfig: ports.AgentConfig{Model: model}}
	}
	cases := []struct {
		name       string
		cfg        ports.SpawnConfig
		project    domain.ProjectConfig
		wantModel  string
		wantEffort string
		wantMarked bool
	}{
		{name: "explicit model wins", cfg: worker("p", "gpt-explicit"), wantModel: "gpt-explicit"},
		{name: "project role model wins", cfg: worker("p", ""),
			project:   domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Model: "gpt-role"}}},
			wantModel: ""},
		{name: "project role for another agent does not", cfg: worker("p", ""),
			project:   domain.ProjectConfig{Worker: domain.RoleOverride{Harness: domain.HarnessClaudeCode, AgentConfig: domain.AgentConfig{Model: "opus"}}},
			wantModel: "gpt-agent", wantEffort: "high", wantMarked: true},
		{name: "agent default for a project session", cfg: worker("p", ""), wantModel: "gpt-agent", wantEffort: "high", wantMarked: true},
		{name: "standalone default before agent default", cfg: worker("", ""), wantModel: "gpt-standalone", wantEffort: "low", wantMarked: true},
		{name: "project effort keeps over default effort", cfg: worker("p", ""),
			project:   domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "medium"}},
			wantModel: "gpt-agent", wantMarked: true},
		{name: "restore keeps its saved choice", cfg: func() ports.SpawnConfig { c := worker("p", ""); c.AgentConfigResolved = true; return c }()},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := m.withSavedModelDefault(ctx, tc.cfg, tc.project)
			if got.AgentConfig.Model != tc.wantModel || got.AgentConfig.Effort != tc.wantEffort || got.ModelFromSettings != tc.wantMarked {
				t.Fatalf("got model=%q effort=%q marked=%v, want %q %q %v",
					got.AgentConfig.Model, got.AgentConfig.Effort, got.ModelFromSettings, tc.wantModel, tc.wantEffort, tc.wantMarked)
			}
		})
	}
}

// A standalone default for another agent leaves the agent's own default.
func TestSavedModelDefaultStandaloneOnlyForItsAgent(t *testing.T) {
	m := savedDefaultsManager(savedDefaultsFake{
		harness:    map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultModel: "gpt-agent"}},
		standalone: domain.StandaloneDefault{Agent: domain.HarnessClaudeCode, Model: "opus"},
	}, ports.AgentModelInfo{ID: "gpt-agent"})
	got := m.withSavedModelDefault(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessCodex}, domain.ProjectConfig{})
	if got.AgentConfig.Model != "gpt-agent" {
		t.Fatalf("model = %q, want the Codex default", got.AgentConfig.Model)
	}
}

// A saved default the fresh catalog leaves out or marks unavailable is
// skipped; without a usable catalog the agent decides.
func TestSavedModelDefaultFallsBackWhenUnavailable(t *testing.T) {
	ctx := context.Background()
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex}
	defaults := savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultModel: "gpt-gone", DefaultEffort: "high"}}}

	unlisted := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-other"})
	if got := unlisted.withSavedModelDefault(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" || got.AgentConfig.Effort != "" {
		t.Fatalf("unlisted default applied: %+v", got.AgentConfig)
	}
	marked := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-gone", UnavailableReason: "Needs a newer CLI"})
	if got := marked.withSavedModelDefault(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("unavailable default applied: %+v", got.AgentConfig)
	}
	// A catalog that takes custom IDs but does not list the saved model proves it gone too.
	custom := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-other"})
	custom.modelCatalog = &refreshCountingCatalog{catalog: ports.AgentModelCatalog{AllowCustom: true, Models: []ports.AgentModelInfo{{ID: "gpt-other"}}}}
	if got := custom.withSavedModelDefault(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("an unlisted default on a custom-ID catalog applied: %+v", got.AgentConfig)
	}
	stale := savedDefaultsManager(defaults)
	stale.modelCatalog = &refreshCountingCatalog{catalog: ports.AgentModelCatalog{Stale: true, AllowCustom: true, Models: []ports.AgentModelInfo{{ID: "gpt-other"}}}}
	if got := stale.withSavedModelDefault(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "gpt-gone" {
		t.Fatalf("a stale catalog proves nothing; the default should be tried: %+v", got.AgentConfig)
	}
	unknown := savedDefaultsManager(defaults) // no saved catalog yet
	if got := unknown.withSavedModelDefault(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "gpt-gone" {
		t.Fatalf("without a catalog the default should be tried: %+v", got.AgentConfig)
	}
}

// A saved default the launch check refuses never fails the spawn: the model
// is dropped and the session starts on the agent's own default.
func TestResolveAgentConfigDropsARefusedSettingsDefault(t *testing.T) {
	m := savedDefaultsManager(savedDefaultsFake{},
		ports.AgentModelInfo{ID: "claude-new", RequiresVersion: "9.9.9", UnavailableReason: "Update Claude Code", Efforts: []string{"high"}},
		ports.AgentModelInfo{ID: "claude-old", IsDefault: true, Efforts: []string{"low"}},
	)
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeTUI,
		AgentConfig: ports.AgentConfig{Model: "claude-new", Effort: "high"}}
	if _, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{}); !errors.Is(err, ErrUnsupportedModel) {
		t.Fatalf("an explicit refused model must still fail: %v", err)
	}
	cfg.ModelFromSettings, cfg.EffortFromSettings = true, true
	got, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{})
	if err != nil || got.Model != "" || got.Effort != "" {
		t.Fatalf("settings default: got %+v, %v; want the agent default", got, err)
	}

	cfg.AgentConfig = ports.AgentConfig{Model: "claude-old", Effort: "max"}
	got, err = m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{})
	if err != nil || got.Model != "claude-old" || got.Effort != "" {
		t.Fatalf("unsupported default effort: got %+v, %v; want the model with its own effort", got, err)
	}

	// The model came from Settings but the request named the effort: still refused.
	cfg.EffortFromSettings = false
	if _, err := m.resolveAgentConfig(context.Background(), cfg, domain.ProjectConfig{}); !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("explicit effort on a Settings model: %v, want ErrUnsupportedEffort", err)
	}
}

func TestSavedEffortAppliesWithoutASavedModel(t *testing.T) {
	ctx := context.Background()
	m := savedDefaultsManager(savedDefaultsFake{
		harness:    map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultEffort: "high"}},
		standalone: domain.StandaloneDefault{Agent: domain.HarnessClaudeCode, Effort: "max"},
	})
	got := m.withSavedModelDefault(ctx, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex}, domain.ProjectConfig{})
	if got.AgentConfig.Model != "" || got.AgentConfig.Effort != "high" || got.ModelFromSettings || !got.EffortFromSettings {
		t.Fatalf("agent effort-only default: %+v", got)
	}
	got = m.withSavedModelDefault(ctx, ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode}, domain.ProjectConfig{})
	if got.AgentConfig.Effort != "max" || !got.EffortFromSettings {
		t.Fatalf("standalone effort-only default: %+v", got.AgentConfig)
	}

	// A standalone default that names only an effort keeps the agent's saved model.
	both := savedDefaultsManager(savedDefaultsFake{
		harness:    map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultModel: "gpt-agent", DefaultEffort: "low"}},
		standalone: domain.StandaloneDefault{Agent: domain.HarnessCodex, Effort: "high"},
	}, ports.AgentModelInfo{ID: "gpt-agent"})
	got = both.withSavedModelDefault(ctx, ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessCodex}, domain.ProjectConfig{})
	if got.AgentConfig.Model != "gpt-agent" || got.AgentConfig.Effort != "high" {
		t.Fatalf("standalone effort with the agent's model: %+v", got.AgentConfig)
	}
	explicit := m.withSavedModelDefault(ctx, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		AgentConfig: ports.AgentConfig{Effort: "low"}}, domain.ProjectConfig{})
	if explicit.AgentConfig.Effort != "low" || explicit.EffortFromSettings {
		t.Fatalf("the request's effort must win: %+v", explicit.AgentConfig)
	}
}

// A spawn that names no agent runs the project role's, and takes that agent's default.
func TestSavedModelDefaultUsesTheRoleHarness(t *testing.T) {
	m := savedDefaultsManager(savedDefaultsFake{
		harness: map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultModel: "gpt-agent"}},
	}, ports.AgentModelInfo{ID: "gpt-agent"})
	project := domain.ProjectConfig{Worker: domain.RoleOverride{Harness: domain.HarnessCodex}}
	got := m.withSavedModelDefault(context.Background(), ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker}, project)
	if got.AgentConfig.Model != "gpt-agent" || got.Harness != "" {
		t.Fatalf("got model %q harness %q; want the role's default, with the harness left to Spawn", got.AgentConfig.Model, got.Harness)
	}
}

func TestSpawnOpenCode2UsesTheCatalogModelUnlessOverridden(t *testing.T) {
	const catalogModel = "opencode-go/deepseek-v4.1-flash"
	cases := []struct {
		name    string
		role    ports.AgentConfig
		request ports.AgentConfig
		want    string
	}{
		{name: "empty project", want: catalogModel},
		{name: "role pin", role: ports.AgentConfig{Model: "role/model"}, want: "role/model"},
		{name: "request pin", role: ports.AgentConfig{Model: "role/model"}, request: ports.AgentConfig{Model: "request/model"}, want: "request/model"},
		{name: "provider default", role: ports.AgentConfig{Model: "role/model"}, request: ports.AgentConfig{DefaultModel: true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := newFakeStore()
			store.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{
				Worker: domain.RoleOverride{Harness: domain.HarnessOpenCodeV2, AgentConfig: tc.role},
			}}
			agent := &recordingAgent{}
			manager := New(Deps{
				DataDir: t.TempDir(), Runtime: &fakeRuntime{}, Agents: singleAgent{agent: agent},
				Workspace: &fakeWorkspace{path: t.TempDir()}, Store: store, Messenger: &fakeMessenger{},
				Lifecycle: &fakeLCM{store: store}, LookPath: func(string) (string, error) { return "/bin/true", nil },
			})
			manager.SetModelCatalog(tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
				{ID: "opencode-go/kimi-k3.2-flash"}, {ID: catalogModel, IsDefault: true},
			}}})
			rec, _, _, err := manager.Spawn(t.Context(), ports.SpawnConfig{
				ProjectID: "mer", Kind: domain.KindWorker, RequestedMode: domain.SessionModeTUI, AgentConfig: tc.request,
			})
			if err != nil {
				t.Fatal(err)
			}
			if agent.lastConfig.Model != tc.want || rec.Metadata.Model != tc.want {
				t.Fatalf("launch model = %q, session model = %q, want %q", agent.lastConfig.Model, rec.Metadata.Model, tc.want)
			}
		})
	}
}

func TestCatalogDefaultModelSkipsUnusableDefaults(t *testing.T) {
	ctx := context.Background()
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenCodeV2}
	disabled := savedDefaultsManager(savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{
		domain.HarnessOpenCodeV2: {DisabledModels: []string{"shown/model"}},
	}}, ports.AgentModelInfo{ID: "shown/model", IsDefault: true})
	if got := disabled.withCatalogDefaultModel(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("a disabled default was pinned: %q", got.AgentConfig.Model)
	}
	unavailable := savedDefaultsManager(savedDefaultsFake{},
		ports.AgentModelInfo{ID: "shown/model", IsDefault: true, UnavailableReason: "Update OpenCode"})
	if got := unavailable.withCatalogDefaultModel(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("an unavailable default was pinned: %q", got.AgentConfig.Model)
	}
	unreadable := savedDefaultsManager(savedDefaultsFake{})
	unreadable.modelCatalog = tuningCatalog{err: errors.New("catalog offline")}
	if got := unreadable.withCatalogDefaultModel(ctx, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("a failed catalog read pinned a model: %q", got.AgentConfig.Model)
	}
}

func TestCatalogDefaultModelLeavesASettingsDefault(t *testing.T) {
	ctx := context.Background()
	m := savedDefaultsManager(savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{
		domain.HarnessOpenCodeV2: {DefaultModel: "settings/model"},
	}}, ports.AgentModelInfo{ID: "settings/model"}, ports.AgentModelInfo{ID: "opencode-go/deepseek-v4.1-flash", IsDefault: true})
	cfg := m.withSavedModelDefault(ctx, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenCodeV2}, domain.ProjectConfig{})
	got := m.withCatalogDefaultModel(ctx, cfg, domain.ProjectConfig{})
	if got.AgentConfig.Model != "settings/model" || !got.ModelFromSettings {
		t.Fatalf("got model %q marked %v, want the Settings default", got.AgentConfig.Model, got.ModelFromSettings)
	}
}
