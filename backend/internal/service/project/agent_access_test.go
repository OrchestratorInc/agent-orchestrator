package project_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/project"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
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
