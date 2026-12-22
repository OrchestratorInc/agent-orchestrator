package store_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestConversationSettingsSynchronizeOnlyLiveOrchestratorDefaults(t *testing.T) {
	for _, tc := range []struct {
		name       string
		kind       domain.SessionKind
		terminated bool
		wantModel  string
	}{
		{"orchestrator", domain.KindOrchestrator, false, "selected-model"},
		{"worker", domain.KindWorker, false, "saved-model"},
		{"terminated orchestrator", domain.KindOrchestrator, true, "saved-model"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s := newTestStore(t)
			seedProject(t, s, "sync")
			project, _, _ := s.GetProject(ctx, "sync")
			project.Config.Orchestrator.Harness = domain.HarnessClaudeCode
			project.Config.Orchestrator.AgentConfig.Model = "saved-model"
			project.Config.Worker.Harness = domain.HarnessCodex
			project.Config.Worker.AgentConfig.Model = "worker-model"
			if err := s.UpsertProject(ctx, project); err != nil {
				t.Fatal(err)
			}
			rec := sampleRecord("sync")
			rec.Kind = tc.kind
			rec.IsTerminated = tc.terminated
			session, err := s.CreateSession(ctx, rec)
			if err != nil {
				t.Fatal(err)
			}
			conversation, err := s.CreateConversation(ctx, "sync-conversation", domain.ConversationScopeSession, "sync", session.ID, rec.CreatedAt)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "selected-model"}, rec.UpdatedAt); err != nil {
				t.Fatal(err)
			}
			got, _, err := s.GetProject(ctx, "sync")
			if err != nil {
				t.Fatal(err)
			}
			if got.Config.Orchestrator.AgentConfig.Model != tc.wantModel {
				t.Fatalf("orchestrator model = %q, want %q", got.Config.Orchestrator.AgentConfig.Model, tc.wantModel)
			}
			if tc.kind == domain.KindOrchestrator && !tc.terminated {
				active, _, err := s.GetSession(ctx, session.ID)
				if err != nil || active.Metadata.Model != "selected-model" {
					t.Fatalf("session model = %q, err=%v", active.Metadata.Model, err)
				}
			}
			if !reflect.DeepEqual(got.Config.Worker, project.Config.Worker) {
				t.Fatalf("worker defaults changed: %+v", got.Config.Worker)
			}
			saved, err := s.ConversationForSession(ctx, session.ID)
			if err != nil || saved.Settings.Model != "selected-model" {
				t.Fatalf("conversation settings = %+v, err=%v", saved.Settings, err)
			}
		})
	}
}

func TestOrchestratorModelWriteRollsBackWithProjectFailure(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	seedProject(t, s, "atomic-sync")
	rec := sampleRecord("atomic-sync")
	rec.Kind = domain.KindOrchestrator
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "atomic-sync", domain.ConversationScopeProject, "atomic-sync", session.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "source-model"}, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec(`CREATE TRIGGER reject_orchestrator_settings BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, 'injected settings failure'); END;`); err != nil {
		t.Fatal(err)
	}
	if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "new-model"}, rec.UpdatedAt); err == nil {
		t.Fatal("expected project write failure")
	}
	saved, err := s.ConversationForSession(ctx, session.ID)
	if err != nil || saved.Settings.Model != "source-model" {
		t.Fatalf("settings did not roll back: %+v, %v", saved.Settings, err)
	}
	project, _, err := s.GetProject(ctx, "atomic-sync")
	if err != nil || project.Config.Orchestrator.AgentConfig.Model != "source-model" {
		t.Fatalf("project defaults changed: %+v, %v", project.Config.Orchestrator, err)
	}
}

func TestStaleOrchestratorCannotChangeDefaults(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "stale-sync")
	rec := sampleRecord("stale-sync")
	rec.Kind = domain.KindOrchestrator
	old, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "stale-sync", domain.ConversationScopeSession, "stale-sync", old.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	rec.CreatedAt = rec.CreatedAt.Add(time.Second)
	if _, err := s.CreateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "stale-model"}, rec.CreatedAt); err != nil {
		t.Fatal(err)
	}
	project, _, err := s.GetProject(ctx, "stale-sync")
	if err != nil || project.Config.Orchestrator.AgentConfig.Model != "" {
		t.Fatalf("stale coordinator changed defaults: %+v %v", project.Config.Orchestrator, err)
	}
}

func TestProjectSaveKeepsCommittedChatSelection(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "chat-owned")
	project, _, err := s.GetProject(ctx, "chat-owned")
	if err != nil {
		t.Fatal(err)
	}
	project.Config.AgentConfig.Model = "legacy-shared-model"
	project.Config.Worker.Harness = domain.HarnessCodex
	project.Config.Worker.AgentConfig.Model = "worker-model"
	if err := s.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	rec := sampleRecord("chat-owned")
	rec.Kind = domain.KindOrchestrator
	rec.Mode = domain.SessionModeChat
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "chat-owned", domain.ConversationScopeProject, "chat-owned", session.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	// This Settings snapshot predates the Chat commit, including its harness.
	stale := project.Config
	stale.Orchestrator.Harness = domain.HarnessCodex
	stale.Orchestrator.AgentConfig.Model = "stale-model"
	for _, model := range []string{"new-chat-model", ""} {
		if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: model}, rec.UpdatedAt); err != nil {
			t.Fatal(err)
		}
		if ok, err := s.UpdateProjectSettings(ctx, "chat-owned", "Renamed", stale); err != nil || !ok {
			t.Fatalf("save: %v, %v", ok, err)
		}
		got, _, err := s.GetProject(ctx, "chat-owned")
		if err != nil {
			t.Fatal(err)
		}
		if got.DisplayName != "Renamed" || got.Config.Orchestrator.Harness != session.Harness || got.Config.Orchestrator.AgentConfig.Model != model {
			t.Fatalf("stale save replaced Chat selection: %+v", got)
		}
		if got.Config.AgentConfig.Model != "legacy-shared-model" || !reflect.DeepEqual(got.Config.Worker, project.Config.Worker) {
			t.Fatal("shared or worker defaults changed")
		}
		if model == "" {
			encoded, err := json.Marshal(got.Config.Orchestrator.AgentConfig)
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]any
			if err := json.Unmarshal(encoded, &fields); err != nil {
				t.Fatal(err)
			}
			if value, exists := fields["model"]; !exists || value != "" {
				t.Fatalf("provider default lost on wire: %s", encoded)
			}
		}
	}
}

func TestUnknownAgentFieldsDoNotDiscardStoredProjectSettings(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	seedProject(t, s, "compatible-config")
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	// Rows written by another version may carry agent fields this build does
	// not know. All recognized project and role settings must still load.
	const stored = `{
		"defaultBranch":"develop","sessionPrefix":"keep","agentRules":"keep workflow",
		"agentConfig":{"model":"shared-model","futureSetting":true},
		"worker":{"agent":"codex","agentConfig":{"model":"worker-model","futureSetting":true}},
		"orchestrator":{"agent":"claude-code","agentConfig":{"model":"old-model","futureSetting":true}},
		"reviewers":[{"harness":"codex","agentConfig":{"model":"reviewer-model","futureSetting":true}}]
	}`
	if _, err := db.ExecContext(ctx, `UPDATE projects SET config = ? WHERE id = ?`, stored, "compatible-config"); err != nil {
		t.Fatal(err)
	}
	before, found, err := s.GetProject(ctx, "compatible-config")
	if err != nil || !found {
		t.Fatalf("load stored config: found=%v err=%v", found, err)
	}
	if before.Config.DefaultBranch != "develop" || before.Config.SessionPrefix != "keep" || before.Config.AgentRules != "keep workflow" || before.Config.AgentConfig.Model != "shared-model" || before.Config.Worker.AgentConfig.Model != "worker-model" || len(before.Config.Reviewers) != 1 || before.Config.Reviewers[0].AgentConfig.Model != "reviewer-model" {
		t.Fatalf("stored config was discarded: %+v", before.Config)
	}
	rec := sampleRecord("compatible-config")
	rec.Kind = domain.KindOrchestrator
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "compatible-config", domain.ConversationScopeProject, "compatible-config", session.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "new-model"}, rec.UpdatedAt); err != nil {
		t.Fatalf("unknown agent fields blocked Chat settings: %v", err)
	}
	after, _, err := s.GetProject(ctx, "compatible-config")
	if err != nil {
		t.Fatal(err)
	}
	want := before.Config
	want.Orchestrator.AgentConfig.Model = "new-model"
	if !reflect.DeepEqual(after.Config, want) {
		t.Fatalf("Chat sync lost project settings: got=%+v want=%+v", after.Config, want)
	}
}

func TestOrchestratorDefaultRunIsNotAProjectChoice(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "default-run")
	rec := sampleRecord("default-run")
	rec.Kind = domain.KindOrchestrator
	rec.Mode = domain.SessionModeChat
	rec.Metadata.Model = "default-model"
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "default-run", domain.ConversationScopeProject, "default-run", session.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	set := func(model, effort string) {
		t.Helper()
		if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: model, ReasoningEffort: effort}, rec.UpdatedAt); err != nil {
			t.Fatal(err)
		}
	}
	saved := func() domain.ProjectConfig {
		t.Helper()
		project, _, err := s.GetProject(ctx, "default-run")
		if err != nil {
			t.Fatal(err)
		}
		return project.Config
	}
	want := func(step, model string) {
		t.Helper()
		got := saved().Orchestrator
		if got.Harness != session.Harness || got.AgentConfig.Model != model || got.AgentConfig.DefaultModel {
			t.Fatalf("%s: project orchestrator = %+v, want model %q", step, got, model)
		}
	}
	save := func(model string) {
		t.Helper()
		config := saved()
		config.Orchestrator.AgentConfig.Model = model
		if ok, err := s.UpdateProjectSettings(ctx, "default-run", "Default run", config); err != nil || !ok {
			t.Fatalf("save: ok=%v err=%v", ok, err)
		}
	}
	set("default-model", "high")
	want("start on a default", "")
	set("default-model", "low")
	want("effort-only change", "")
	save("")
	want("an unrelated Settings save", "")
	set("picked-model", "low")
	want("a pick in the chat", "picked-model")
	save("stale-model")
	want("a stale Settings save", "picked-model")
	if _, err := s.UpdateSessionModel(ctx, session.ID, "switched-model"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSwitchedConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "switched-model"}, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	want("a terminal switch", "switched-model")
}

func TestOrchestratorSelectionPreservesUnpinnedTuning(t *testing.T) {
	for _, tc := range []struct {
		name    string
		harness domain.AgentHarness
		keep    bool
	}{
		{name: "unpinned", keep: true},
		{name: "same harness", harness: domain.HarnessClaudeCode, keep: true},
		{name: "different harness", harness: domain.HarnessCodex},
	} {
		for _, path := range []string{"chat", "project"} {
			t.Run(tc.name+"/"+path, func(t *testing.T) {
				ctx := context.Background()
				s := newTestStore(t)
				seedProject(t, s, "unpinned-tuning")
				project, _, err := s.GetProject(ctx, "unpinned-tuning")
				if err != nil {
					t.Fatal(err)
				}
				project.Config.Orchestrator = domain.RoleOverride{Harness: tc.harness, AgentConfig: domain.AgentConfig{Model: "saved-model", Effort: "high", Mode: "high"}}
				if err := s.UpsertProject(ctx, project); err != nil {
					t.Fatal(err)
				}
				rec := sampleRecord("unpinned-tuning")
				rec.Kind = domain.KindOrchestrator
				rec.Mode = domain.SessionModeChat
				session, err := s.CreateSession(ctx, rec)
				if err != nil {
					t.Fatal(err)
				}
				conversation, err := s.CreateConversation(ctx, "unpinned-tuning", domain.ConversationScopeProject, "unpinned-tuning", session.ID, rec.CreatedAt)
				if err != nil {
					t.Fatal(err)
				}
				if path == "chat" {
					if err := s.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{Model: "picked-model"}, rec.UpdatedAt); err != nil {
						t.Fatal(err)
					}
				} else if ok, err := s.UpdateProjectSettings(ctx, "unpinned-tuning", "Renamed", project.Config); err != nil || !ok {
					t.Fatalf("save: ok=%v err=%v", ok, err)
				}
				got, _, err := s.GetProject(ctx, "unpinned-tuning")
				if err != nil {
					t.Fatal(err)
				}
				want := ""
				if tc.keep {
					want = "high"
				}
				if got.Config.Orchestrator.AgentConfig.Effort != want || got.Config.Orchestrator.AgentConfig.Mode != want {
					t.Fatalf("tuning: %+v, want effort/mode %q", got.Config.Orchestrator.AgentConfig, want)
				}
			})
		}
	}
}
