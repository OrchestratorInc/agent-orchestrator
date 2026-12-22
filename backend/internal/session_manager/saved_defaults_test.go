package sessionmanager

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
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
		store:             newFakeStore(),
		modelCatalog:      &refreshCountingCatalog{catalog: ports.AgentModelCatalog{Models: models}},
	}
}

func defaulted(t *testing.T, m *Manager, cfg ports.SpawnConfig, project domain.ProjectConfig) ports.SpawnConfig {
	t.Helper()
	got, err := m.withDefaultModel(context.Background(), cfg, domain.ProjectRecord{Config: project})
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestSavedModelDefaultPrecedence(t *testing.T) {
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
			got := defaulted(t, m, tc.cfg, tc.project)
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
	got := defaulted(t, m, ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessCodex}, domain.ProjectConfig{})
	if got.AgentConfig.Model != "gpt-agent" {
		t.Fatalf("model = %q, want the Codex default", got.AgentConfig.Model)
	}
}

// A saved default the fresh catalog leaves out or marks unavailable is
// skipped; without a usable catalog the agent decides.
func TestSavedModelDefaultFallsBackWhenUnavailable(t *testing.T) {
	cfg := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex}
	defaults := savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultModel: "gpt-gone", DefaultEffort: "high"}}}

	unlisted := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-other"})
	if got := defaulted(t, unlisted, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" || got.AgentConfig.Effort != "" {
		t.Fatalf("unlisted default applied: %+v", got.AgentConfig)
	}
	marked := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-gone", UnavailableReason: "Needs a newer CLI"})
	if got := defaulted(t, marked, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("unavailable default applied: %+v", got.AgentConfig)
	}
	// A catalog that takes custom IDs but does not list the saved model proves it gone too.
	custom := savedDefaultsManager(defaults, ports.AgentModelInfo{ID: "gpt-other"})
	custom.modelCatalog = &refreshCountingCatalog{catalog: ports.AgentModelCatalog{AllowCustom: true, Models: []ports.AgentModelInfo{{ID: "gpt-other"}}}}
	if got := defaulted(t, custom, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "" {
		t.Fatalf("an unlisted default on a custom-ID catalog applied: %+v", got.AgentConfig)
	}
	stale := savedDefaultsManager(defaults)
	stale.modelCatalog = &refreshCountingCatalog{catalog: ports.AgentModelCatalog{Stale: true, AllowCustom: true, Models: []ports.AgentModelInfo{{ID: "gpt-other"}}}}
	if got := defaulted(t, stale, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "gpt-gone" {
		t.Fatalf("a stale catalog proves nothing; the default should be tried: %+v", got.AgentConfig)
	}
	unknown := savedDefaultsManager(defaults) // no saved catalog yet
	if got := defaulted(t, unknown, cfg, domain.ProjectConfig{}); got.AgentConfig.Model != "gpt-gone" {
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
	m := savedDefaultsManager(savedDefaultsFake{
		harness:    map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultEffort: "high"}},
		standalone: domain.StandaloneDefault{Agent: domain.HarnessClaudeCode, Effort: "max"},
	})
	got := defaulted(t, m, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex}, domain.ProjectConfig{})
	if got.AgentConfig.Model != "" || got.AgentConfig.Effort != "high" || got.ModelFromSettings || !got.EffortFromSettings {
		t.Fatalf("agent effort-only default: %+v", got)
	}
	got = defaulted(t, m, ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode}, domain.ProjectConfig{})
	if got.AgentConfig.Effort != "max" || !got.EffortFromSettings {
		t.Fatalf("standalone effort-only default: %+v", got.AgentConfig)
	}

	// A standalone default that names only an effort keeps the agent's saved model.
	both := savedDefaultsManager(savedDefaultsFake{
		harness:    map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessCodex: {DefaultModel: "gpt-agent", DefaultEffort: "low"}},
		standalone: domain.StandaloneDefault{Agent: domain.HarnessCodex, Effort: "high"},
	}, ports.AgentModelInfo{ID: "gpt-agent"})
	got = defaulted(t, both, ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessCodex}, domain.ProjectConfig{})
	if got.AgentConfig.Model != "gpt-agent" || got.AgentConfig.Effort != "high" {
		t.Fatalf("standalone effort with the agent's model: %+v", got.AgentConfig)
	}
	explicit := defaulted(t, m, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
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
	got := defaulted(t, m, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker}, project)
	if got.AgentConfig.Model != "gpt-agent" || got.Harness != "" {
		t.Fatalf("got model %q harness %q; want the role's default, with the harness left to Spawn", got.AgentConfig.Model, got.Harness)
	}
}

type orchestratorStore struct {
	*fakeStore
	chat *domain.ConversationSettings
}

func (s *orchestratorStore) ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error) {
	if s.chat == nil {
		return domain.ConversationRecord{}, domain.ErrNoConversation
	}
	return domain.ConversationRecord{Settings: *s.chat}, nil
}

// A worker runs what its orchestrator runs now, unless something closer names
// a model or the worker runs another agent.
func TestOrchestratorWorkerInheritsModelAndEffort(t *testing.T) {
	const parentID = domain.SessionID("orch")
	settings := savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{
		domain.HarnessClaudeCode: {DefaultModel: "claude-settings", DefaultEffort: "low"},
		domain.HarnessCodex:      {DefaultModel: "gpt-settings", DefaultEffort: "low"},
	}}
	roleModel := domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Model: "claude-role", Effort: "medium"}}}
	roleEffort := domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "medium"}}}
	type want struct{ model, effort string }
	cases := []struct {
		name    string
		harness domain.AgentHarness
		request ports.AgentConfig
		project domain.ProjectConfig
		launch  want
		chat    *domain.ConversationSettings
		listed  []ports.AgentModelInfo
		kind    domain.SessionKind
		want    want
	}{
		{name: "the model and effort it started on", launch: want{"claude-orch", "max"}, want: want{"claude-orch", "max"}},
		{name: "a later pick in its chat", launch: want{"claude-orch", "max"},
			chat: &domain.ConversationSettings{Model: "claude-picked", ReasoningEffort: "high"}, want: want{"claude-picked", "high"}},
		{name: "a later effort-only pick", launch: want{"claude-orch", "max"},
			chat: &domain.ConversationSettings{ReasoningEffort: "high"}, want: want{"claude-orch", "high"}},
		{name: "no effort replaces a project effort", launch: want{"claude-orch", ""}, project: roleEffort, want: want{"claude-orch", ""}},
		{name: "an explicit model wins", request: ports.AgentConfig{Model: "claude-asked"}, launch: want{"claude-orch", "max"}, want: want{"claude-asked", ""}},
		{name: "an explicit effort wins", request: ports.AgentConfig{Effort: "low"}, launch: want{"claude-orch", "max"}, want: want{"claude-orch", "low"}},
		{name: "the project's worker model wins", project: roleModel, launch: want{"claude-orch", "max"}, want: want{"claude-role", "medium"}},
		{name: "another agent keeps its own order", harness: domain.HarnessCodex, launch: want{"claude-orch", "max"}, want: want{"gpt-settings", "low"}},
		{name: "a parent that is not an orchestrator", kind: domain.KindWorker, launch: want{"claude-orch", "max"}, want: want{"claude-settings", "low"}},
		{name: "an orchestrator on its agent's default", want: want{"claude-settings", "low"}},
		{name: "a model marked unavailable gives way to Settings", launch: want{"claude-orch", "max"},
			listed: []ports.AgentModelInfo{{ID: "claude-orch", UnavailableReason: "Update"}}, want: want{"claude-settings", "low"}},
		{name: "a model the catalog does not list still runs", launch: want{"claude-orch[1m]", "max"},
			listed: []ports.AgentModelInfo{{ID: "claude-orch"}}, want: want{"claude-orch[1m]", "max"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			efforts := []string{"low", "medium", "high", "max"}
			models := append([]ports.AgentModelInfo{{ID: "claude-settings", Efforts: efforts}, {ID: "gpt-settings", Efforts: efforts}}, tc.listed...)
			m := savedDefaultsManager(settings, models...)
			store := &orchestratorStore{fakeStore: newFakeStore(), chat: tc.chat}
			m.store = store
			kind := tc.kind
			if kind == "" {
				kind = domain.KindOrchestrator
			}
			store.sessions[parentID] = domain.SessionRecord{ID: parentID, ProjectID: "p", Kind: kind, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
				Metadata: domain.SessionMetadata{Model: tc.launch.model, Effort: tc.launch.effort}}
			harness := tc.harness
			if harness == "" {
				harness = domain.HarnessClaudeCode
			}
			cfg := defaulted(t, m, ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: harness, ParentSessionID: parentID,
				RequestedMode: domain.SessionModeTUI, AgentConfig: tc.request}, tc.project)
			got, err := m.resolveAgentConfig(context.Background(), cfg, tc.project)
			if err != nil || got.Model != tc.want.model || got.Effort != tc.want.effort {
				t.Fatalf("worker runs %q %q (%v), want %q %q", got.Model, got.Effort, err, tc.want.model, tc.want.effort)
			}
		})
	}
}

func TestNewSessionDefaultAppliesOnlyWhenNobodyChose(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	t.Setenv("ANTHROPIC_MODEL", "")
	repo := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repo, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".claude", "settings.json"), []byte(`{"model":"sonnet"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	const own = "claude-own"
	settingsModel := map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessClaudeCode: {DefaultModel: "claude-settings"}}
	cases := []struct {
		name       string
		saved      map[domain.AgentHarness]domain.HarnessDefault
		project    domain.ProjectRecord
		noDefault  bool
		wantModel  string
		wantEffort string
	}{
		{name: "nobody chose", wantModel: own, wantEffort: "high"},
		{name: "the person's Settings model", saved: settingsModel, wantModel: "claude-settings"},
		{name: "a Settings model that cannot run",
			saved:     map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessClaudeCode: {DefaultModel: "claude-gone", DefaultEffort: "max"}},
			wantModel: own, wantEffort: "high"},
		{name: "a Settings effort alone",
			saved:     map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessClaudeCode: {DefaultEffort: "low"}},
			wantModel: own, wantEffort: "low"},
		{name: "switched off in Settings",
			saved: map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessClaudeCode: {DisabledModels: []string{own}}}},
		{name: "a project effort", project: domain.ProjectRecord{Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "medium"}}}, wantModel: own, wantEffort: "medium"},
		{name: "a project left on the default, over its shared model",
			project:   domain.ProjectRecord{Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "shared"}, Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{DefaultModel: true}}}},
			wantModel: own, wantEffort: "high"},
		{name: "the repository's Claude settings name a model", project: domain.ProjectRecord{Path: repo}},
		{name: "the catalog cannot prove it runs", noDefault: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := savedDefaultsManager(savedDefaultsFake{harness: tc.saved})
			catalog := ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: own, Efforts: []string{"low", "medium", "high"}}, {ID: "claude-settings"}}}
			if !tc.noDefault {
				catalog.NewSessionDefault = &ports.NewSessionModelDefault{Model: own, Effort: "high"}
			}
			m.modelCatalog = &refreshCountingCatalog{catalog: catalog}
			cfg, err := m.withDefaultModel(context.Background(), ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeTUI}, tc.project)
			if err != nil {
				t.Fatal(err)
			}
			got, err := m.resolveAgentConfig(context.Background(), cfg, tc.project.Config)
			if err != nil || got.Model != tc.wantModel || got.Effort != tc.wantEffort {
				t.Fatalf("got %q %q (%v), want %q %q", got.Model, got.Effort, err, tc.wantModel, tc.wantEffort)
			}
		})
	}
}

// A default the launch check refuses, though it looked available when it was
// chosen, gives way to the next one in the same order.
func TestARefusedDefaultGivesWayToTheNext(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	t.Setenv("ANTHROPIC_MODEL", "")
	repo := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repo, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".claude", "settings.json"), []byte(`{"model":"sonnet"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	const refused, own = "claude-refused", "claude-own"
	cases := []struct {
		name       string
		inherited  bool
		settings   string
		own        string
		path       string
		wantModel  string
		wantEffort string
	}{
		{name: "a Settings model", settings: refused, own: own, wantModel: own, wantEffort: "high"},
		{name: "an orchestrator's model", inherited: true, settings: "claude-settings", own: own, wantModel: "claude-settings"},
		{name: "an orchestrator's model that is also the Settings one", inherited: true, settings: refused, own: own, wantModel: own, wantEffort: "high"},
		{name: "an orchestrator's model in a repository with its own", inherited: true, own: own, path: repo},
		{name: "our own default", own: refused},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := savedDefaultsManager(savedDefaultsFake{harness: map[domain.AgentHarness]domain.HarnessDefault{domain.HarnessClaudeCode: {DefaultModel: tc.settings}}})
			store := newFakeStore()
			store.projects["p"] = domain.ProjectRecord{ID: "p", Path: tc.path}
			m.store = store
			m.modelCatalog = &refreshCountingCatalog{catalog: ports.AgentModelCatalog{
				Models: []ports.AgentModelInfo{
					{ID: refused, RequiresVersion: "9.9.9", UnavailableReason: "Update Claude Code"},
					{ID: own, Efforts: []string{"high"}}, {ID: "claude-settings"},
				},
				NewSessionDefault: &ports.NewSessionModelDefault{Model: tc.own, Effort: "high"},
			}}
			got, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
				ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeTUI,
				AgentConfig: ports.AgentConfig{Model: refused, Effort: "max"}, ModelFromSettings: true, EffortFromSettings: true, ModelInherited: tc.inherited,
			}, domain.ProjectConfig{})
			if err != nil || got.Model != tc.wantModel || got.Effort != tc.wantEffort {
				t.Fatalf("got %q %q (%v), want %q %q", got.Model, got.Effort, err, tc.wantModel, tc.wantEffort)
			}
		})
	}
}

func TestARefusedInheritedEffortLeavesTheModelsOwn(t *testing.T) {
	for effort, want := range map[string]string{"max": "", "high": "high"} {
		m := savedDefaultsManager(savedDefaultsFake{})
		m.modelCatalog = &refreshCountingCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{{ID: "claude-x", Efforts: []string{"low", "high"}}}}}
		got, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeTUI,
			AgentConfig: ports.AgentConfig{Model: "claude-x", Effort: effort}, ModelFromSettings: true, EffortFromSettings: true, ModelInherited: true,
		}, domain.ProjectConfig{AgentConfig: domain.AgentConfig{Effort: "low"}})
		if err != nil || got.Model != "claude-x" || got.Effort != want {
			t.Errorf("%s: got %q %q (%v), want effort %q", effort, got.Model, got.Effort, err, want)
		}
	}
}
