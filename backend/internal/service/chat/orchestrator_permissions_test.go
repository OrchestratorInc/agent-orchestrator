package chat_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

var orchestratorPermissionCaps = ports.ChatCapabilities{
	ports.ChatCapabilityStreaming: true,
	ports.ChatCapabilityInterrupt: true,
	ports.ChatCapabilityResume:    true,
}

// resumeWithSavedAuto resumes a chat of the given kind whose conversation saved
// Auto, and returns the service, the session and what the driver resumed with.
func resumeWithSavedAuto(t *testing.T, kind domain.SessionKind, v2 bool) (*chatsvc.Service, domain.SessionID, ports.ChatResumeConfig) {
	t.Helper()
	ctx := context.Background()
	st := openStore(t)
	now := time.Now()
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: kind, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	scope := domain.ConversationScopeSession
	if kind == domain.KindOrchestrator {
		scope = domain.ConversationScopeProject
	}
	conversation, err := st.CreateConversation(ctx, "saved-auto-"+string(created.ID), scope, testProject, created.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{ApprovalMode: domain.PermissionModeAuto}, now); err != nil {
		t.Fatal(err)
	}
	conv := newFakeConversation()
	conv.providerConversationID = "claude-thread"
	var resumed ports.ChatResumeConfig
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, resumeCfg: &resumed, caps: orchestratorPermissionCaps}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) bool { return v2 },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: kind, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), ProviderConversationID: "claude-thread",
		Permissions: ports.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	return svc, created.ID, resumed
}

func TestV2OrchestratorResumesWithPermissionsBypassed(t *testing.T) {
	ctx := context.Background()
	svc, id, resumed := resumeWithSavedAuto(t, domain.KindOrchestrator, true)
	if resumed.Permissions != ports.PermissionModeBypassPermissions {
		t.Fatalf("resume permissions = %q, want bypass", resumed.Permissions)
	}
	controller, err := svc.Controller(id)
	if err != nil {
		t.Fatal(err)
	}
	// Saved, so the MCP full-access gate and the spawn ceiling read bypass too.
	if got := controller.Settings().ApprovalMode; got != domain.PermissionModeBypassPermissions {
		t.Fatalf("saved approval mode = %q, want bypass", got)
	}
	settings := controller.Settings()
	settings.ApprovalMode = domain.PermissionModeAuto
	if _, err := svc.SetTurnSettings(ctx, id, settings); !errors.Is(err, chatsvc.ErrOrchestratorPermissionsFixed) {
		t.Fatalf("changing the approval mode: err = %v, want ErrOrchestratorPermissionsFixed", err)
	}
	// Other choices still save.
	settings = controller.Settings()
	settings.ReasoningEffort = "high"
	if _, err := svc.SetTurnSettings(ctx, id, settings); err != nil {
		t.Fatalf("changing effort: %v", err)
	}
}

func TestOrchestratorPermissionsStayTheUsersOutsideV2(t *testing.T) {
	ctx := context.Background()
	svc, id, resumed := resumeWithSavedAuto(t, domain.KindOrchestrator, false)
	if resumed.Permissions != ports.PermissionModeAuto {
		t.Fatalf("resume permissions = %q, want the saved auto", resumed.Permissions)
	}
	controller, err := svc.Controller(id)
	if err != nil {
		t.Fatal(err)
	}
	settings := controller.Settings()
	settings.ApprovalMode = domain.PermissionModeDefault
	if _, err := svc.SetTurnSettings(ctx, id, settings); err != nil {
		t.Fatalf("changing the approval mode outside V2: %v", err)
	}
}

func TestV2WorkerPermissionsStayTheUsers(t *testing.T) {
	_, _, resumed := resumeWithSavedAuto(t, domain.KindWorker, true)
	if resumed.Permissions != ports.PermissionModeAuto {
		t.Fatalf("worker resume permissions = %q, want the saved auto", resumed.Permissions)
	}
}

func TestNewV2OrchestratorStartsWithPermissionsBypassed(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	now := time.Now()
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	conv := newFakeConversation()
	conv.providerConversationID = "claude-thread"
	var started ports.ChatStartConfig
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, startCfg: &started, caps: orchestratorPermissionCaps}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) bool { return true },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if started.Permissions != ports.PermissionModeBypassPermissions {
		t.Fatalf("start permissions = %q, want bypass", started.Permissions)
	}
	stored, err := st.ConversationForSession(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Settings.ApprovalMode != domain.PermissionModeBypassPermissions {
		t.Fatalf("saved approval mode = %q, want bypass", stored.Settings.ApprovalMode)
	}
}
