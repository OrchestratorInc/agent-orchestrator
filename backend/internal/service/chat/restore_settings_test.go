package chat_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

type restartableConversation struct{ *fakeConversation }

// A resumed chat runs on its conversation's saved model, not its caller's.
// Saving a restore's pick there first is what moves it to the new model.
func TestSaveConversationModelMovesAResumedChatToTheNewModel(t *testing.T) {
	for _, save := range []bool{false, true} {
		t.Run(map[bool]string{false: "without_save", true: "with_save"}[save], func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			provider := &restartableConversation{newFakeConversation()}
			var resumed ports.ChatResumeConfig
			svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Reader: fullSnapshotReader(st),
				Drivers: fakeRegistry{driver: fakeDriver{conv: provider, resumeCfg: &resumed}},
				Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString})
			t.Cleanup(func() { _ = svc.Stop(ctx, testSession) })
			cfg := chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
				WorkspacePath: t.TempDir(), Model: "fable", Effort: "high"}
			if _, err := svc.Start(ctx, cfg); err != nil {
				t.Fatal(err)
			}
			if err := svc.Stop(ctx, testSession); err != nil {
				t.Fatal(err)
			}

			if save {
				if err := svc.SaveConversationModel(ctx, testSession, "opus", "low"); err != nil {
					t.Fatal(err)
				}
			}
			provider.fakeConversation = newFakeConversation()
			cfg.ProviderConversationID = provider.ProviderConversationID()
			cfg.Model, cfg.Effort = "opus", "low"
			controller, err := svc.Start(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			want := map[bool][2]string{false: {"fable", "high"}, true: {"opus", "low"}}[save]
			if resumed.Model != want[0] || resumed.Effort != want[1] {
				t.Fatalf("resumed on %q/%q, want %q/%q", resumed.Model, resumed.Effort, want[0], want[1])
			}
			snapshot, err := st.LoadConversationSnapshot(ctx, controller.ConversationID())
			if err != nil || snapshot.Conversation.Settings.Model != want[0] || snapshot.Conversation.Settings.ReasoningEffort != want[1] {
				t.Fatalf("saved settings = %+v, err = %v", snapshot.Conversation.Settings, err)
			}
		})
	}
}

func TestSaveConversationModelWithoutAConversationIsANoOp(t *testing.T) {
	st := openStore(t)
	svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Log: slog.New(slog.DiscardHandler), NewID: uuid.NewString})
	if err := svc.SaveConversationModel(context.Background(), testSession, "opus", ""); err != nil {
		t.Fatalf("err = %v, want nil", err)
	}
}
