package chat_test

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"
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
	return resumeChildWithSavedAuto(t, kind, "", v2)
}

// resumeChildWithSavedAuto is resumeWithSavedAuto for a session started by a
// session of parentKind (none when empty).
func resumeChildWithSavedAuto(t *testing.T, kind, parentKind domain.SessionKind, v2 bool) (*chatsvc.Service, domain.SessionID, ports.ChatResumeConfig, *[]domain.SessionID) {
	t.Helper()
	ctx := context.Background()
	st := openStore(t)
	now := time.Now()
	var parentID domain.SessionID
	if parentKind != "" {
		parent, err := st.CreateSession(ctx, domain.SessionRecord{
			ProjectID: testProject, Kind: parentKind, Harness: domain.HarnessClaudeCode,
			Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			t.Fatal(err)
		}
		parentID = parent.ID
	}
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: kind, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now, ParentSessionID: parentID,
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
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return v2, nil },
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

func TestV2GlobalOrchestratorStartRefusesBypassBeyondCallerCeiling(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	now := time.Now()
	ancestor, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
		Metadata: domain.SessionMetadata{Permissions: domain.PermissionModeBypassPermissions},
	})
	if err != nil {
		t.Fatal(err)
	}
	parent, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindSubagent, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now, ParentSessionID: ancestor.ID,
		Metadata: domain.SessionMetadata{Permissions: domain.PermissionModeAuto},
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now, ParentSessionID: parent.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:                      fakeRegistry{driver: fakeDriver{conv: newFakeConversation(), caps: orchestratorPermissionCaps}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return true, nil },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
	}); !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("global V2 orchestrator start from auto ceiling = %v, want permission refusal", err)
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
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return true, nil },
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
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return true, nil },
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
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return true, nil },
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

// A V2 orchestrator writes only its artifacts; workers and orchestrators
// outside V2 keep file edits.
func TestOnlyV2OrchestratorsLaunchWithoutFileEdits(t *testing.T) {
	for _, tc := range []struct {
		name string
		kind domain.SessionKind
		v2   bool
		want bool
	}{
		{"v2 orchestrator", domain.KindOrchestrator, true, true},
		{"v1 orchestrator", domain.KindOrchestrator, false, false},
		{"v2 worker", domain.KindWorker, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, resumed, _ := resumeWithSavedAuto(t, tc.kind, tc.v2)
			if resumed.NoFileEdits != tc.want {
				t.Fatalf("NoFileEdits = %v, want %v", resumed.NoFileEdits, tc.want)
			}
		})
	}
}

// A V2 orchestrator's subagent keeps file edits, as a V1 one does.
func TestSubagentsLaunchWithFileEdits(t *testing.T) {
	for _, tc := range []struct {
		name   string
		parent domain.SessionKind
		v2     bool
		want   bool
	}{
		{"v2 orchestrator's subagent", domain.KindOrchestrator, true, false},
		{"v1 orchestrator's subagent", domain.KindOrchestrator, false, false},
		{"v2 worker's subagent", domain.KindWorker, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, resumed, _ := resumeChildWithSavedAuto(t, domain.KindSubagent, tc.parent, tc.v2)
			if resumed.NoFileEdits != tc.want {
				t.Fatalf("NoFileEdits = %v, want %v", resumed.NoFileEdits, tc.want)
			}
		})
	}
}

// A fixed orchestrator keeps the bypass default on OpenCode: a saved agent,
// approval tier or custom, is not restored over it.
func TestV2OrchestratorDoesNotRestoreSavedOpenCodeModes(t *testing.T) {
	for _, saved := range []string{"ao-auto", "ao-plan-project-1", "plan"} {
		t.Run(saved, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			now := time.Now()
			created, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessOpenCode,
				Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
			})
			if err != nil {
				t.Fatal(err)
			}
			conversation, err := st.CreateConversation(ctx, "saved-opencode-"+saved, domain.ConversationScopeProject, testProject, created.ID, now)
			if err != nil {
				t.Fatal(err)
			}
			if err := st.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{
				ApprovalMode: domain.PermissionModeBypassPermissions, OpenCodeMode: saved,
			}, now); err != nil {
				t.Fatal(err)
			}
			conv := &modeConversation{fakeConversation: newFakeConversation(), mode: "build"}
			conv.providerConversationID = "opencode-thread"
			svc := chatsvc.New(chatsvc.Options{
				Store: st, Reader: fullSnapshotReader(st), Sessions: st,
				Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, caps: orchestratorPermissionCaps}},
				Log:                          slog.New(slog.DiscardHandler),
				NewID:                        uuid.NewString,
				OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return true, nil },
			})
			t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
			if _, err := svc.Start(ctx, chatsvc.StartConfig{
				SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessOpenCode,
				WorkspacePath: t.TempDir(), ProviderConversationID: "opencode-thread",
			}); err != nil {
				t.Fatalf("Start: %v", err)
			}
			if conv.mode != "build" {
				t.Fatalf("restored OpenCode mode %q over the fixed bypass", conv.mode)
			}
		})
	}
}

// A V2 orchestrator whose mode cannot be read does not start in whatever mode
// it saved: the start fails instead of reading the failure as V1.
func TestOrchestratorStartFailsWhenTheModeCannotBeRead(t *testing.T) {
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
		Drivers: fakeRegistry{driver: fakeDriver{conv: conv, caps: orchestratorPermissionCaps}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) {
			return false, errors.New("settings store unavailable")
		},
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), ProviderConversationID: "claude-thread", Permissions: ports.PermissionModeAuto,
	}); err == nil {
		t.Fatal("Start succeeded although the orchestrator mode could not be read")
	}
}

// reconnectingDriver is a fakeDriver whose provider can outlive its controller.
type reconnectingDriver struct{ fakeDriver }

func (d reconnectingDriver) Reconnect(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	return d.Resume(ctx, cfg)
}

// V2 bypasses an orchestrator without losing the mode its user chose: V1 runs
// in that mode again, whether the chat began before V2 or in it.
func TestSwitchingV2BackToV1RestoresTheUsersMode(t *testing.T) {
	for _, tc := range []struct {
		name  string
		began bool // the chat has a saved mode from before V2
		saved domain.PermissionMode
		want  ports.PermissionMode
	}{
		{"saved accept-edits", true, domain.PermissionModeAcceptEdits, ports.PermissionModeAcceptEdits},
		{"never chose a mode", true, "", ports.PermissionModeAuto},
		{"chose bypass", true, domain.PermissionModeBypassPermissions, ports.PermissionModeBypassPermissions},
		{"began in V2", false, "", ports.PermissionModeAuto},
	} {
		t.Run(tc.name, func(t *testing.T) {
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
			threadID := ""
			if tc.began {
				threadID = "claude-thread"
				conversation, err := st.CreateConversation(ctx, "c-"+string(created.ID), domain.ConversationScopeProject, testProject, created.ID, now)
				if err != nil {
					t.Fatal(err)
				}
				if err := st.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{ApprovalMode: tc.saved}, now); err != nil {
					t.Fatal(err)
				}
			}
			v2, stops := true, 0 // stops counts providers stopped during a start
			start := func(threadID string, reconnectOnly bool) (ports.PermissionMode, error) {
				conv := newFakeConversation()
				conv.providerConversationID = "claude-thread"
				var resumed ports.ChatResumeConfig
				stopped := 0
				svc := chatsvc.New(chatsvc.Options{
					Store: st, Reader: fullSnapshotReader(st), Sessions: st,
					Drivers:                      fakeRegistry{driver: reconnectingDriver{fakeDriver{conv: conv, resumeCfg: &resumed, caps: orchestratorPermissionCaps}}},
					Log:                          slog.New(slog.DiscardHandler),
					NewID:                        uuid.NewString,
					OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return v2, nil },
					StopProviderHost:             func(context.Context, domain.SessionID) error { stopped++; return nil },
				})
				defer func() { _ = svc.Stop(context.Background(), created.ID) }()
				_, err := svc.Start(ctx, chatsvc.StartConfig{
					SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
					WorkspacePath: t.TempDir(), ProviderConversationID: threadID, Permissions: ports.PermissionModeAuto, ReconnectOnly: reconnectOnly,
				})
				stops = stopped
				return resumed.Permissions, err
			}
			if _, err := start(threadID, false); err != nil {
				t.Fatalf("V2 start: %v", err)
			}
			// A second V2 start must not take the fixed mode for the user's.
			if got, err := start("claude-thread", false); err != nil || got != ports.PermissionModeBypassPermissions {
				t.Fatalf("V2 resume = %q, %v; want bypass", got, err)
			}
			v2 = false
			changes := tc.want != ports.PermissionModeBypassPermissions
			if changes {
				if _, err := start("claude-thread", true); !errors.Is(err, ports.ErrChatLaunchChanged) {
					t.Fatalf("V1 reconnect = %v, want the bypassed provider replaced", err)
				}
				if stops != 1 {
					t.Fatalf("stopped providers = %d, want 1", stops)
				}
			}
			if got, err := start("claude-thread", false); err != nil || got != tc.want {
				t.Fatalf("V1 resume = %q, %v; want %q", got, err, tc.want)
			}
			stored, err := st.ConversationForSession(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stored.ReplacedApprovalMode != nil {
				t.Fatalf("replaced mode = %q after V1 restored it, want none", *stored.ReplacedApprovalMode)
			}
		})
	}
}

// A V2 orchestrator's subagent and its own subagent run, with file edits, in
// the mode V2 replaced for the orchestrator, never in its bypass, in V2 and V1.
// One launched bypassed before this goes back to that mode when it resumes.
func TestV2OrchestratorSubagentsRunInTheModeV2Replaced(t *testing.T) {
	for _, tc := range []struct {
		name  string
		saved *domain.PermissionMode
		want  ports.PermissionMode
	}{
		{"the user's orchestrator was in accept-edits", new(domain.PermissionModeAcceptEdits), ports.PermissionModeAcceptEdits},
		{"the user never chose a mode", new(domain.PermissionMode("")), ports.PermissionModeAuto},
		{"the user's orchestrator was in bypass", nil, ports.PermissionModeBypassPermissions},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			now := time.Now()
			create := func(kind domain.SessionKind, parent domain.SessionID) domain.SessionID {
				rec, err := st.CreateSession(ctx, domain.SessionRecord{
					ProjectID: testProject, Kind: kind, Harness: domain.HarnessClaudeCode,
					Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now, ParentSessionID: parent,
				})
				if err != nil {
					t.Fatal(err)
				}
				return rec.ID
			}
			orchestrator := create(domain.KindOrchestrator, "")
			subagent := create(domain.KindSubagent, orchestrator)
			nested := create(domain.KindSubagent, subagent)
			old := create(domain.KindSubagent, orchestrator)
			conversation, err := st.CreateConversation(ctx, "c-"+string(orchestrator), domain.ConversationScopeProject, testProject, orchestrator, now)
			if err != nil {
				t.Fatal(err)
			}
			saved := domain.PermissionModeBypassPermissions
			if tc.saved != nil {
				saved = *tc.saved
			}
			if err := st.SetConversationSettings(ctx, conversation.ID, domain.ConversationSettings{ApprovalMode: saved}, now); err != nil {
				t.Fatal(err)
			}
			if err := st.FixConversationApprovalMode(ctx, conversation.ID, domain.PermissionModeBypassPermissions, now); err != nil {
				t.Fatal(err)
			}
			oldConversation, err := st.CreateConversation(ctx, "c-"+string(old), domain.ConversationScopeSession, testProject, old, now)
			if err != nil {
				t.Fatal(err)
			}
			if err := st.SetConversationSettings(ctx, oldConversation.ID, domain.ConversationSettings{ApprovalMode: tc.want}, now); err != nil {
				t.Fatal(err)
			}
			if err := st.FixConversationApprovalMode(ctx, oldConversation.ID, domain.PermissionModeBypassPermissions, now); err != nil {
				t.Fatal(err)
			}
			subagentCaps := maps.Clone(orchestratorPermissionCaps)
			subagentCaps[ports.ChatCapabilityApprovals] = true
			v2 := true
			start := func(id domain.SessionID, threadID string) (mode ports.PermissionMode, noEdits bool, stops int) {
				conv := newFakeConversation()
				conv.providerConversationID = "claude-thread"
				var started ports.ChatStartConfig
				var resumed ports.ChatResumeConfig
				svc := chatsvc.New(chatsvc.Options{
					Store: st, Reader: fullSnapshotReader(st), Sessions: st,
					Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, startCfg: &started, resumeCfg: &resumed, caps: subagentCaps}},
					Log:                          slog.New(slog.DiscardHandler),
					NewID:                        uuid.NewString,
					OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return v2, nil },
					StopProviderHost:             func(context.Context, domain.SessionID) error { stops++; return nil },
				})
				defer func() { _ = svc.Stop(context.Background(), id) }()
				if _, err := svc.Start(ctx, chatsvc.StartConfig{
					SessionID: id, ProjectID: testProject, Kind: domain.KindSubagent, Harness: domain.HarnessClaudeCode,
					WorkspacePath: t.TempDir(), ProviderConversationID: threadID, Permissions: ports.PermissionModeBypassPermissions,
				}); err != nil {
					t.Fatal(err)
				}
				if threadID == "" {
					return started.Permissions, started.NoFileEdits, stops
				}
				return resumed.Permissions, resumed.NoFileEdits, stops
			}
			for _, id := range []domain.SessionID{subagent, nested} {
				for _, threadID := range []string{"", "claude-thread"} {
					if mode, noEdits, _ := start(id, threadID); mode != tc.want || noEdits {
						t.Fatalf("V2 start of %s %q = %q, no edits %v; want %q with edits", id, threadID, mode, noEdits, tc.want)
					}
				}
			}
			stopsWant := 1
			if tc.want == ports.PermissionModeBypassPermissions {
				stopsWant = 0
			}
			if mode, noEdits, stops := start(old, "claude-thread"); mode != tc.want || noEdits || stops != stopsWant {
				t.Fatalf("V2 resume of a subagent bypassed before = %q, no edits %v, %d stops; want %q with edits, %d stops", mode, noEdits, stops, tc.want, stopsWant)
			}
			v2 = false
			if mode, noEdits, _ := start(subagent, "claude-thread"); mode != tc.want || noEdits {
				t.Fatalf("V1 resume = %q, no edits %v; want %q with edits", mode, noEdits, tc.want)
			}
		})
	}
}

// askFirstClaude starts in mode "default", as Claude does under NoFileEdits.
type askFirstClaude struct {
	*claudeDefaultsConversation
	mode string
}

func (c *askFirstClaude) withMode(options []ports.ChatConfigOption, err error) ([]ports.ChatConfigOption, error) {
	return append(options, ports.ChatConfigOption{
		ID: "mode", Category: "mode", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: c.mode},
		Choices: []ports.ChatConfigOptionChoice{{Value: "default"}, {Value: "auto"}, {Value: "bypassPermissions"}, {Value: "plan"}},
	}), err
}

func (c *askFirstClaude) ListConfigOptions(ctx context.Context) ([]ports.ChatConfigOption, error) {
	return c.withMode(c.claudeDefaultsConversation.ListConfigOptions(ctx))
}

func (c *askFirstClaude) SetConfigOption(ctx context.Context, id string, v ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	if id == "mode" {
		c.mode = v.Select
	}
	return c.withMode(c.claudeDefaultsConversation.SetConfigOption(ctx, id, v))
}

func TestTriageV2OrchestratorKeepsBypassOnConfigChange(t *testing.T) {
	for _, tc := range []struct {
		kind      domain.SessionKind
		id, value string
		planOn    bool
		sent      string // the value the provider gets; empty when none is sent
		wantErr   error
		want      domain.PermissionMode
		replaced  string
	}{
		{kind: domain.KindOrchestrator, id: "effort", value: "high", sent: "high", want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindOrchestrator, id: "model", value: "opus-4.7", sent: "opus-4.7", want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindOrchestrator, id: "mode", value: "plan", sent: "plan", want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindOrchestrator, id: "mode", value: "bypassPermissions", planOn: true, sent: "default", want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindOrchestrator, id: "mode", value: "default", planOn: true, sent: "default", want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindOrchestrator, id: "mode", value: "bypassPermissions", sent: "default", want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindOrchestrator, id: "mode", value: "auto", wantErr: chatsvc.ErrOrchestratorPermissionsFixed, want: domain.PermissionModeBypassPermissions, replaced: "auto"},
		{kind: domain.KindWorker, id: "effort", value: "high", sent: "high", want: domain.PermissionModeDefault},
		{kind: domain.KindWorker, id: "mode", value: "bypassPermissions", planOn: true, sent: "bypassPermissions", want: domain.PermissionModeBypassPermissions},
	} {
		name := string(tc.kind) + "/" + tc.id + "=" + tc.value
		if tc.planOn {
			name += "/leaving-plan"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			created, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: testProject, Kind: tc.kind, Harness: domain.HarnessClaudeCode,
				Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
			})
			if err != nil {
				t.Fatal(err)
			}
			conv := &askFirstClaude{
				claudeDefaultsConversation: &claudeDefaultsConversation{fakeConversation: newFakeConversation(), model: "default", effort: "default"},
				mode:                       "default",
			}
			conv.providerConversationID = "claude-thread"
			caps := maps.Clone(orchestratorPermissionCaps)
			caps[ports.ChatCapabilityApprovals] = true
			svc := chatsvc.New(chatsvc.Options{
				Store: st, Reader: fullSnapshotReader(st), Sessions: st,
				Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, caps: caps}},
				Log:                          slog.New(slog.DiscardHandler),
				NewID:                        uuid.NewString,
				OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return true, nil },
			})
			t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
			if _, err := svc.Start(ctx, chatsvc.StartConfig{
				SessionID: created.ID, ProjectID: testProject, Kind: tc.kind, Harness: domain.HarnessClaudeCode,
				WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
			}); err != nil {
				t.Fatal(err)
			}
			if tc.planOn {
				if _, err := svc.SetConfigOption(ctx, created.ID, "mode", ports.ChatConfigOptionValue{Select: "plan"}); err != nil {
					t.Fatalf("turn Plan on: %v", err)
				}
				if conv.mode != "plan" {
					t.Fatalf("provider mode = %q after turning Plan on, want plan", conv.mode)
				}
			}
			conv.calls = nil
			if _, err := svc.SetConfigOption(ctx, created.ID, tc.id, ports.ChatConfigOptionValue{Select: tc.value}); !errors.Is(err, tc.wantErr) {
				t.Fatalf("SetConfigOption err = %v, want %v", err, tc.wantErr)
			}
			var wantCalls []string
			if tc.sent != "" {
				wantCalls = []string{tc.id + ":" + tc.sent}
			}
			if !slices.Equal(conv.calls, wantCalls) {
				t.Errorf("sent to provider = %v, want %v", conv.calls, wantCalls)
			}
			after, err := st.ConversationForSession(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			if after.Settings.ApprovalMode != tc.want {
				t.Errorf("approval mode = %q after %s=%s, want %q", after.Settings.ApprovalMode, tc.id, tc.value, tc.want)
			}
			replaced := ""
			if after.ReplacedApprovalMode != nil {
				replaced = string(*after.ReplacedApprovalMode)
			}
			if replaced != tc.replaced {
				t.Errorf("replaced approval mode = %q after %s=%s, want %q", replaced, tc.id, tc.value, tc.replaced)
			}
			controller, err := svc.Controller(created.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got := controller.Settings().ApprovalMode; got != tc.want {
				t.Errorf("live approval mode = %q, want %q", got, tc.want)
			}
		})
	}
}

// When AO cannot tell whether V2 fixes the mode, a mode pick fails before it
// reaches the provider; other picks go through and keep the saved mode.
func TestConfigChangeWhenTheOrchestratorModeIsUnknown(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	conv := &askFirstClaude{
		claudeDefaultsConversation: &claudeDefaultsConversation{fakeConversation: newFakeConversation(), model: "default", effort: "default"},
		mode:                       "auto",
	}
	conv.providerConversationID = "claude-thread"
	caps := maps.Clone(orchestratorPermissionCaps)
	caps[ports.ChatCapabilityApprovals] = true
	var lookupErr error
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:                      fakeRegistry{driver: fakeDriver{conv: conv, caps: caps}},
		Log:                          slog.New(slog.DiscardHandler),
		NewID:                        uuid.NewString,
		OrchestratorPermissionsFixed: func(context.Context) (bool, error) { return false, lookupErr },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), created.ID) })
	controller, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: created.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetConfigOption(ctx, created.ID, "mode", ports.ChatConfigOptionValue{Select: "auto"}); err != nil {
		t.Fatal(err)
	}
	lookupErr = errors.New("settings unavailable")
	conv.calls = nil
	for _, mode := range []string{"default", "bypassPermissions", "auto"} {
		if _, err := svc.SetConfigOption(ctx, created.ID, "mode", ports.ChatConfigOptionValue{Select: mode}); !errors.Is(err, lookupErr) {
			t.Fatalf("picking %s: err = %v, want the lookup error", mode, err)
		}
	}
	if len(conv.calls) != 0 {
		t.Fatalf("sent to provider = %v, want nothing", conv.calls)
	}
	conv.mode = "default" // what the provider reports is not taken as the user's choice
	if _, err := svc.SetConfigOption(ctx, created.ID, "effort", ports.ChatConfigOptionValue{Select: "high"}); err != nil {
		t.Fatalf("picking effort: %v", err)
	}
	if got := controller.Settings(); got.ApprovalMode != domain.PermissionModeAuto || got.ReasoningEffort != "high" {
		t.Fatalf("settings = %+v, want auto kept and effort high", got)
	}
}
