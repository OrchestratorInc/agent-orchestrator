package sessionmanager

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

const (
	bridgeConversationID = "bbd192e1-ed9f-4ce9-9407-420cd6aacf97"
	bridgeNativeID       = "ea64d5fd-bf27-40ba-a1e4-7c6a5066d137"
)

type bridgeIdentityAgent struct{ transitionAgent }

func (a bridgeIdentityAgent) NativeConversationID(ctx context.Context, session ports.SessionRef, mode domain.SessionMode, providerID string) (string, bool, error) {
	if mode == domain.SessionModeChat && providerID == bridgeConversationID {
		return bridgeNativeID, true, nil
	}
	return a.transitionAgent.NativeConversationID(ctx, session, mode, providerID)
}

type permissionRecordingChat struct {
	*transitionChat
	permissions []ports.PermissionMode
}

func (c *permissionRecordingChat) PreflightChat(ctx context.Context, harness domain.AgentHarness, permissions ports.PermissionMode) error {
	c.permissions = append(c.permissions, permissions)
	return c.transitionChat.PreflightChat(ctx, harness, permissions)
}

func TestInterfaceTransitionKeepsOneConversationAcrossBridgeAndNativeIDs(t *testing.T) {
	for _, terminalFails := range []bool{false, true} {
		name := "round trip"
		if terminalFails {
			name = "terminal fails to start"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			store := sqlitetest.MustOpenAt(t, t.TempDir())
			if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir()}); err != nil {
				t.Fatal(err)
			}
			now := time.Now()
			session, err := store.CreateSession(ctx, domain.SessionRecord{
				ProjectID: "proj", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
				Metadata: domain.SessionMetadata{
					WorkspacePath: t.TempDir(), Branch: "ao/session",
					ProviderConversationID: bridgeConversationID, ControllerGeneration: "chat-generation",
				},
				Activity:      domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
				FirstSignalAt: now, CreatedAt: now, UpdatedAt: now,
			})
			if err != nil {
				t.Fatal(err)
			}
			conversation, err := store.CreateConversation(ctx, "conversation-1", domain.ConversationScopeSession, "proj", session.ID, now)
			if err != nil {
				t.Fatal(err)
			}
			if err := store.AdoptProviderTurn(ctx, conversation.ID, session.ID, "chat-generation", "turn-1", "provider-turn-1", now); err != nil {
				t.Fatal(err)
			}

			log := &[]string{}
			terminal := &transitionRuntime{fakeRuntime: &fakeRuntime{}, log: log}
			if terminalFails {
				terminal.createErr = errors.New("terminal could not start")
			}
			chat := &transitionChat{
				log: log, supportsChat: true,
				armed:   make(chan domain.SessionInterfaceTransitionPolicy, 2),
				aborted: make(chan struct{}, 2),
			}
			manager := New(Deps{
				Runtime: terminal, Agents: singleAgent{agent: bridgeIdentityAgent{}},
				Workspace: &fakeWorkspace{}, Store: store, Messenger: &fakeMessenger{}, Chat: chat,
				Lifecycle: &sqliteTransitionLifecycle{store: store},
				LookPath:  func(string) (string, error) { return "/bin/true", nil },
			})
			useFastInterfaceTransitionTimings(manager)

			switchTo := func(target domain.SessionMode) domain.SessionInterfaceTransition {
				t.Helper()
				transition, err := manager.StartInterfaceTransition(ctx, session.ID, target,
					domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
				if err != nil {
					t.Fatalf("switch to %s: %v", target, err)
				}
				deadline := time.Now().Add(10 * time.Second)
				for {
					current, ok, err := store.GetSessionInterfaceTransition(ctx, transition.ID)
					if err != nil {
						t.Fatal(err)
					}
					if ok && current.Phase.Terminal() {
						return current
					}
					if time.Now().After(deadline) {
						t.Fatalf("switch to %s did not settle: %+v", target, current)
					}
					time.Sleep(5 * time.Millisecond)
				}
			}

			settled := switchTo(domain.SessionModeTUI)
			if terminalFails {
				if settled.Phase != domain.SessionInterfaceTransitionFailed {
					t.Fatalf("failed switch = %s: %s", settled.Phase, settled.ErrorDetail)
				}
			} else {
				if settled.Phase != domain.SessionInterfaceTransitionCompleted {
					t.Fatalf("switch to Terminal = %s: %s", settled.Phase, settled.ErrorDetail)
				}
				rec, _, err := store.GetSession(ctx, session.ID)
				if err != nil {
					t.Fatal(err)
				}
				rec.Metadata.AgentSessionIDLaunchID = rec.Metadata.RuntimeLaunchID
				if err := store.UpdateSession(ctx, rec); err != nil {
					t.Fatal(err)
				}
				if settled = switchTo(domain.SessionModeChat); settled.Phase != domain.SessionInterfaceTransitionCompleted {
					t.Fatalf("switch back to Chat = %s: %s", settled.Phase, settled.ErrorDetail)
				}
			}

			current, err := store.ConversationForSession(ctx, session.ID)
			if err != nil {
				t.Fatal(err)
			}
			branch, err := store.ConversationBranch(ctx, current.ID, current.ActiveBranchID)
			if err != nil {
				t.Fatal(err)
			}
			if chat.start.ProviderConversationID != bridgeNativeID || branch.ProviderConversationID != bridgeNativeID {
				t.Fatalf("Chat resumed %q on a branch holding %q, want both %q",
					chat.start.ProviderConversationID, branch.ProviderConversationID, bridgeNativeID)
			}
			if chat.start.ProviderHandoff != nil || current.ActiveBranchID != conversation.ActiveBranchID {
				t.Fatalf("same conversation came back as an independent one: %+v", chat.start.ProviderHandoff)
			}
		})
	}
}

func TestInterfaceTransitionToChatChecksTheSessionsOwnPermissions(t *testing.T) {
	manager, store, _, chat, _ := newTransitionManager(t, domain.SessionModeTUI)
	recording := &permissionRecordingChat{transitionChat: chat}
	manager.chat = recording
	rec := store.sessions["session-1"]
	rec.Metadata.Permissions = ports.PermissionModeAuto

	if err := manager.preflightInterfaceTarget(context.Background(), rec, domain.SessionInterfaceTransition{
		TargetMode: domain.SessionModeChat, NativeConversationID: "native-1",
	}); err != nil {
		t.Fatal(err)
	}
	if len(recording.permissions) != 1 || recording.permissions[0] != ports.PermissionModeAuto {
		t.Fatalf("Chat preflight permissions = %v, want the session's own %q", recording.permissions, ports.PermissionModeAuto)
	}
}
