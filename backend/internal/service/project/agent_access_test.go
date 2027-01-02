package project_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestManager_V2AgentsCannotChangeTheirAccessThroughTheConfig(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	stored := func() domain.ProjectConfig {
		return domain.ProjectConfig{
			Env: map[string]string{"FOO": "bar"}, PostCreate: []string{"npm install"},
			Worker:    domain.RoleOverride{AgentConfig: domain.AgentConfig{Permissions: domain.PermissionModeAuto}},
			Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerClaudeCode}},
		}
	}
	if err := store.UpsertProject(context.Background(), domain.ProjectRecord{
		ID: "web", Path: filepath.Join(t.TempDir(), "web"), DisplayName: "Web", RegisteredAt: time.Now().UTC(), Config: stored(),
	}); err != nil {
		t.Fatal(err)
	}
	mode, modeErr := domain.OrchestratorModeV2, error(nil)
	m := project.NewWithDeps(project.Deps{Store: store, OrchestratorMode: func(context.Context) (domain.OrchestratorMode, error) { return mode, modeErr }})
	user := context.Background()
	agent := caller.With(user, "web-1")
	save := map[string]func(context.Context, domain.ProjectConfig) error{
		"SetConfig": func(ctx context.Context, cfg domain.ProjectConfig) error {
			_, err := m.SetConfig(ctx, "web", project.SetConfigInput{Config: cfg})
			return err
		},
		"UpdateSettings": func(ctx context.Context, cfg domain.ProjectConfig) error {
			_, err := m.UpdateSettings(ctx, "web", project.UpdateSettingsInput{DisplayName: "Web", Config: cfg})
			return err
		},
	}
	const bypass = domain.PermissionModeBypassPermissions
	changes := map[string]func(*domain.ProjectConfig){
		"project permission":      func(c *domain.ProjectConfig) { c.AgentConfig.Permissions = bypass },
		"worker permission":       func(c *domain.ProjectConfig) { c.Worker.AgentConfig.Permissions = bypass },
		"orchestrator permission": func(c *domain.ProjectConfig) { c.Orchestrator.AgentConfig.Permissions = bypass },
		"reviewer permission":     func(c *domain.ProjectConfig) { c.Reviewers[0].AgentConfig.Permissions = bypass },
		"env":                     func(c *domain.ProjectConfig) { c.Env["FOO"] = "changed" },
		"env cleared":             func(c *domain.ProjectConfig) { c.Env = nil },
		"post-create":             func(c *domain.ProjectConfig) { c.PostCreate = append(c.PostCreate, "curl example.com") },
		"pre-remove":              func(c *domain.ProjectConfig) { c.PreRemove = []string{"true"} },
	}
	for route, write := range save {
		for name, change := range changes {
			cfg := stored()
			change(&cfg)
			wantCode(t, write(agent, cfg), "ORCHESTRATOR_ACCESS_USER_ONLY")
			if err := write(user, cfg); err != nil {
				t.Fatalf("%s %s by the user: %v", route, name, err)
			}
			if err := write(user, stored()); err != nil {
				t.Fatal(err)
			}
		}
		unreal := stored()
		unreal.Worker.Harness = domain.HarnessUnreal
		wantCode(t, write(agent, unreal), "ORCHESTRATOR_ACCESS_USER_ONLY")
		cfg := stored()
		cfg.AgentRules, cfg.Paused, cfg.PreRemove = "be brief", true, []string{}
		if err := write(agent, cfg); err != nil {
			t.Fatalf("%s: an agent's rules change: %v", route, err)
		}
		cfg = stored()
		cfg.AgentConfig.Permissions = bypass
		modeErr = errors.New("settings unavailable")
		wantCode(t, write(agent, cfg), "ORCHESTRATOR_MODE_UNREADABLE")
		mode, modeErr = domain.OrchestratorModeV1, nil
		if err := write(agent, cfg); err != nil {
			t.Fatalf("%s by a V1 agent: %v", route, err)
		}
		mode = domain.OrchestratorModeV2
		if err := write(user, stored()); err != nil {
			t.Fatal(err)
		}
	}
	reviews := func(ctx context.Context, permissions domain.PermissionMode) error {
		_, err := m.SetReviews(ctx, "web", project.SetReviewsInput{Reviewer: &domain.ReviewerConfig{Harness: domain.ReviewerClaudeCode, AgentConfig: domain.AgentConfig{Permissions: permissions}}})
		return err
	}
	wantCode(t, reviews(agent, bypass), "ORCHESTRATOR_ACCESS_USER_ONLY")
	if err := reviews(agent, ""); err != nil {
		t.Fatalf("an agent's reviewer without a permission mode: %v", err)
	}
	worker, err := store.CreateSession(user, domain.SessionRecord{ProjectID: "web", Kind: domain.KindWorker, Harness: domain.HarnessCodex, AutoInjectCI: true, CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.SetSessionReviewerConfig(user, worker.ID, domain.ReviewerClaudeCode, domain.AgentConfig{Permissions: domain.PermissionModeDefault}, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	wantCode(t, reviews(agent, ""), "ORCHESTRATOR_ACCESS_USER_ONLY")
	if err := store.WriteSCMObservation(user, domain.PullRequest{URL: "https://github.com/acme/app/pull/1", SessionID: worker.ID, Number: 1, HeadSHA: "head", UpdatedAt: time.Now().UTC(), ObservedAt: time.Now().UTC()}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := reviews(agent, ""); err != nil {
		t.Fatalf("a worker whose open PR was not named keeps its reviewer, so nothing is replaced: %v", err)
	}
	if _, err := m.SetReviews(agent, "web", project.SetReviewsInput{Ask: true}); err != nil {
		t.Fatalf("an agent turning the question back on: %v", err)
	}
	if err := reviews(user, bypass); err != nil {
		t.Fatalf("the user's reviewer permission: %v", err)
	}
}

func TestManager_OnlyTheProjectsOwnOrchestratorChangesItsDefaultAgents(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	stored := domain.ProjectConfig{
		Worker:       domain.RoleOverride{Harness: domain.HarnessCodex, AgentConfig: domain.AgentConfig{Model: "gpt-6"}},
		Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode},
		Reviewers:    []domain.ReviewerConfig{{Harness: domain.ReviewerClaudeCode}},
	}
	user := context.Background()
	if err := store.UpsertProject(user, domain.ProjectRecord{
		ID: "web", Path: filepath.Join(t.TempDir(), "web"), DisplayName: "Web", RegisteredAt: time.Now().UTC(), Config: stored,
	}); err != nil {
		t.Fatal(err)
	}
	sessions := map[domain.SessionID]domain.SessionRecord{
		"orchestrator": {ProjectID: "web", Kind: domain.KindOrchestrator},
		"elsewhere":    {ProjectID: "api", Kind: domain.KindOrchestrator},
		"replaced":     {ProjectID: "web", Kind: domain.KindOrchestrator, IsTerminated: true},
		"worker":       {ProjectID: "web", Kind: domain.KindWorker},
		"helper":       {ProjectID: "web", Kind: domain.KindSubagent},
	}
	mode, duringCheck := domain.OrchestratorModeV1, func() {}
	hooked := &readHookStore{Store: store}
	m := project.NewWithDeps(project.Deps{Store: hooked,
		OrchestratorMode: func(context.Context) (domain.OrchestratorMode, error) { duringCheck(); return mode, nil },
		Session: func(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
			rec, ok := sessions[id]
			return rec, ok, nil
		}})
	edited := func(change func(*domain.ProjectConfig)) domain.ProjectConfig {
		cfg := stored
		cfg.Reviewers = append([]domain.ReviewerConfig{}, stored.Reviewers...)
		change(&cfg)
		return cfg
	}
	reset := func() {
		t.Helper()
		if _, err := m.SetConfig(user, "web", project.SetConfigInput{Config: stored}); err != nil {
			t.Fatal(err)
		}
	}
	routes := map[string]func(context.Context, domain.ProjectConfig) error{
		"PUT /projects/{id}": func(ctx context.Context, cfg domain.ProjectConfig) error {
			_, err := m.UpdateSettings(ctx, "web", project.UpdateSettingsInput{DisplayName: "Web", Config: cfg})
			return err
		},
		"PUT /projects/{id}/config": func(ctx context.Context, cfg domain.ProjectConfig) error {
			_, err := m.SetConfig(ctx, "web", project.SetConfigInput{Config: cfg})
			return err
		},
	}
	for name, change := range map[string]func(*domain.ProjectConfig){
		"project model":      func(c *domain.ProjectConfig) { c.AgentConfig.Model = "gpt-5" },
		"worker agent":       func(c *domain.ProjectConfig) { c.Worker.Harness = domain.HarnessClaudeCode },
		"worker model":       func(c *domain.ProjectConfig) { c.Worker.AgentConfig.Model = "gpt-5" },
		"orchestrator model": func(c *domain.ProjectConfig) { c.Orchestrator.AgentConfig.Model = "opus" },
		"reviewer effort":    func(c *domain.ProjectConfig) { c.Reviewers[0].AgentConfig.Effort = "high" },
		"no reviewer":        func(c *domain.ProjectConfig) { c.Reviewers = nil },
	} {
		for _, mode = range []domain.OrchestratorMode{domain.OrchestratorModeV1, domain.OrchestratorModeV2} {
			for route, write := range routes {
				for _, id := range []string{"worker", "helper", "elsewhere", "replaced", "gone"} {
					wantCode(t, write(caller.With(user, id), edited(change)), "DEFAULT_AGENTS_ORCHESTRATOR_ONLY")
				}
				for _, ctx := range []context.Context{user, caller.With(user, "orchestrator")} {
					if err := write(ctx, edited(change)); err != nil {
						t.Fatalf("%s through %s: %v", name, route, err)
					}
					reset()
				}
			}
		}
	}
	for route, write := range routes {
		if err := write(caller.With(user, "worker"), edited(func(c *domain.ProjectConfig) { c.AgentRules = "be brief" })); err != nil {
			t.Fatalf("a worker's rules change through %s: %v", route, err)
		}
	}
	_, err = m.SetReviews(caller.With(user, "worker"), "web", project.SetReviewsInput{Reviewer: &domain.ReviewerConfig{Harness: domain.ReviewerCodex}})
	wantCode(t, err, "DEFAULT_AGENTS_ORCHESTRATOR_ONLY")
	read, _, err := store.GetProject(user, "web")
	if err != nil {
		t.Fatal(err)
	}
	stale := read.Config
	stale.AgentRules = "be exact"
	if _, err := m.SetConfig(caller.With(user, "orchestrator"), "web", project.SetConfigInput{Config: edited(func(c *domain.ProjectConfig) { c.Worker.AgentConfig.Model = "gpt-5" })}); err != nil {
		t.Fatal(err)
	}
	_, err = m.SetConfig(caller.With(user, "worker"), "web", project.SetConfigInput{Config: stale, BaseRevision: read.ConfigRevision})
	wantCode(t, err, "PROJECT_CONFIG_CHANGED")
	stored.Worker = domain.RoleOverride{}
	for route, write := range routes {
		reset()
		duringCheck = func() {
			if _, _, err := store.FillProjectRoleAgents(user, "web", domain.HarnessCodex); err != nil {
				t.Error(err)
			}
		}
		wantCode(t, write(caller.With(user, "worker"), edited(func(c *domain.ProjectConfig) { c.AgentRules = "be clear" })), "PROJECT_CONFIG_CHANGED")
		duringCheck = func() {}
		if row, _, err := store.GetProject(user, "web"); err != nil || row.Config.Worker.Harness != domain.HarnessCodex {
			t.Fatalf("%s: worker agent = %q, %v; want the one filled in during the check", route, row.Config.Worker.Harness, err)
		}
		reset()
		hooked.afterRead = func() {
			if _, _, err := store.FillProjectRoleAgents(user, "web", domain.HarnessCodex); err != nil {
				t.Error(err)
			}
		}
		if err := write(user, stored); err != nil {
			t.Fatalf("%s: a user's save during a fill: %v", route, err)
		}
	}
}

// readHookStore runs afterRead once, right after the next project read.
type readHookStore struct {
	project.Store
	afterRead func()
}

func (s *readHookStore) GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error) {
	row, ok, err := s.Store.GetProject(ctx, id)
	if hook := s.afterRead; hook != nil {
		s.afterRead = nil
		hook()
	}
	return row, ok, err
}
