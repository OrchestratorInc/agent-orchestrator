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
// Auto, and returns the service, the session, what the driver resumed with and
// the sessions whose provider host was stopped.
func resumeWithSavedAuto(t *testing.T, kind domain.SessionKind, v2 bool) (*chatsvc.Service, domain.SessionID, ports.ChatResumeConfig, *[]domain.SessionID) {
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
	var stopped []domain.SessionID
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, resumeCfg: &resumed, caps: orchestratorPermissionCaps}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) bool { return v2 },
		StopProviderHost: func(_ context.Context, id domain.SessionID) error {
			stopped = append(stopped, id)
			return nil
		},
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: kind, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), ProviderConversationID: "claude-thread",
		Permissions: ports.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	return svc, created.ID, resumed, &stopped
}

func TestV2OrchestratorResumesWithPermissionsBypassed(t *testing.T) {
	ctx := context.Background()
	svc, id, resumed, stopped := resumeWithSavedAuto(t, domain.KindOrchestrator, true)
	if resumed.Permissions != ports.PermissionModeBypassPermissions {
		t.Fatalf("resume permissions = %q, want bypass", resumed.Permissions)
	}
	// A provider left running in Auto is not adopted in another mode.
	if len(*stopped) != 1 || (*stopped)[0] != id {
		t.Fatalf("stopped provider hosts = %v, want [%s]", *stopped, id)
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
	// Other choices still save, with the mode given or left out.
	settings = controller.Settings()
	settings.ReasoningEffort = "high"
	if _, err := svc.SetTurnSettings(ctx, id, settings); err != nil {
		t.Fatalf("changing effort: %v", err)
	}
	saved, err := svc.SetTurnSettings(ctx, id, domain.ConversationSettings{ReasoningEffort: "low"})
	if err != nil {
		t.Fatalf("changing effort without a mode: %v", err)
	}
	if saved.ApprovalMode != domain.PermissionModeBypassPermissions || saved.ReasoningEffort != "low" {
		t.Fatalf("saved settings = %+v, want bypass kept and effort low", saved)
	}
}

func TestOrchestratorPermissionsStayTheUsersOutsideV2(t *testing.T) {
	ctx := context.Background()
	svc, id, resumed, stopped := resumeWithSavedAuto(t, domain.KindOrchestrator, false)
	if resumed.Permissions != ports.PermissionModeAuto {
		t.Fatalf("resume permissions = %q, want the saved auto", resumed.Permissions)
	}
	if len(*stopped) != 0 {
		t.Fatalf("stopped provider hosts = %v, want none", *stopped)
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
	_, _, resumed, _ := resumeWithSavedAuto(t, domain.KindWorker, true)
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

func TestV2OrchestratorStartFailsWhenItsModesCannotBeRead(t *testing.T) {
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
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers: fakeRegistry{driver: fakeDriver{
			conv: conv, caps: orchestratorPermissionCaps,
			probe: func() error { return errors.New("probe timed out") },
		}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) bool { return true },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), ProviderConversationID: "claude-thread",
		Permissions: ports.PermissionModeAuto,
	}); err == nil {
		t.Fatal("Start succeeded although the agent's permission modes could not be read")
	}
}

// failingSessions reads sessions from the store until failing is set.
type failingSessions struct {
	chatsvc.SessionReader
	failing *bool
}

func (f failingSessions) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if *f.failing {
		return domain.SessionRecord{}, false, errors.New("session store unavailable")
	}
	return f.SessionReader.GetSession(ctx, id)
}

func TestOrchestratorModeChangeAbortsWhenItsSessionCannotBeRead(t *testing.T) {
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
	failing := false
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: failingSessions{SessionReader: st, failing: &failing},
		Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, caps: orchestratorPermissionCaps}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) bool { return true },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(),
	}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	failing = true
	if _, err := svc.SetTurnSettingsForOwner(ctx, domain.SessionConversationOwner(created.ID),
		domain.ConversationSettings{ApprovalMode: domain.PermissionModeAuto}); err == nil {
		t.Fatal("the mode changed although the session could not be read")
	}
	stored, err := st.ConversationForSession(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Settings.ApprovalMode != domain.PermissionModeBypassPermissions {
		t.Fatalf("saved approval mode = %q, want bypass kept", stored.Settings.ApprovalMode)
	}
}
