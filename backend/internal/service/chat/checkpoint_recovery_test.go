package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func TestInterfaceHandoffRecoversLegacyCheckpointFromUnsettledChatTurn(t *testing.T) {
	for _, state := range []domain.TurnState{
		domain.TurnStateCancelled, domain.TurnStateInterrupted, domain.TurnStateFailed,
	} {
		t.Run(string(state), func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			conversationID, promptAt := seedRecoveryCheckpointHistory(t, st, state)
			rec, found, err := st.GetSession(ctx, testSession)
			if err != nil || !found {
				t.Fatalf("read legacy checkpoint: found=%v err=%v", found, err)
			}
			// AppendUserMessage, not a fabricated provenance assignment, wrote
			// this legacy fact at exactly the durable turn's request time. This
			// models the cancelled queued prompt reported on September 11.
			if rec.Metadata.LatestUserPrompt != "Say hi to" ||
				!rec.Metadata.LatestUserPromptAt.Equal(promptAt) ||
				rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointLegacy ||
				rec.Metadata.ConversationCheckpointGeneration != "" ||
				rec.Metadata.ConversationCheckpointNativeID != "" {
				t.Fatalf("Chat message did not create the expected legacy checkpoint: %+v", rec.Metadata)
			}
			before, err := st.LoadConversationSnapshot(ctx, conversationID)
			if err != nil {
				t.Fatalf("snapshot before recovery: %v", err)
			}
			driver := &sequenceDriver{conversations: []ports.ChatConversation{
				checkpointRecoveryReplay(), checkpointRecoveryReplay(), checkpointRecoveryReplay(),
			}}
			svc := chatsvc.New(chatsvc.Options{
				Store: st, Sessions: st, Reader: fullSnapshotReader(st),
				Drivers: fakeRegistry{driver: driver}, Log: slog.New(slog.DiscardHandler),
				NewID: func() string { return fmt.Sprintf("checkpoint-recovery-%d", time.Now().UnixNano()) },
			})
			t.Cleanup(func() { _ = svc.Stop(context.Background(), testSession) })
			cfg := chatsvc.StartConfig{
				SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
				WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1", HistoryMode: ports.ChatHistoryRequired,
				HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
			}
			// Latest main can retire legacy text when its unsettled AO message
			// remains in the snapshot. Cancelled queue messages are filtered out,
			// so those still need explicit provider-history recovery consent.
			policies := []domain.SessionInterfaceTransitionHistoryPolicy{
				domain.SessionInterfaceTransitionHistoryStrict,
				domain.SessionInterfaceTransitionHistoryProvider,
				domain.SessionInterfaceTransitionHistoryProvider,
			}
			if state == domain.TurnStateCancelled {
				if _, err := svc.Start(ctx, cfg); !errors.Is(err, ports.ErrChatHistoryUnsettled) ||
					!ports.ChatHistoryMismatchOnlyUntrustedText(err) {
					t.Fatalf("hidden cancelled prompt must require recovery consent: %v", err)
				}
				policies = policies[1:]
			}
			for attempt, policy := range policies {
				cfg.HistoryPolicy = policy
				if _, err := svc.Start(ctx, cfg); err != nil {
					t.Fatalf("%s recovery attempt %d: %v", policy, attempt+1, err)
				}
				after, err := st.LoadConversationSnapshot(ctx, conversationID)
				if err != nil {
					t.Fatalf("snapshot after recovery: %v", err)
				}
				if len(after.Turns) != len(before.Turns) || len(after.Messages) != len(before.Messages) {
					t.Fatalf("replay duplicated history: turns %d -> %d, messages %d -> %d",
						len(before.Turns), len(after.Turns), len(before.Messages), len(after.Messages))
				}
				var priorAnswers int
				for _, message := range after.Messages {
					if message.Text == "Earlier answer" {
						priorAnswers++
					}
				}
				if priorAnswers != 1 {
					t.Fatalf("completed answer appeared %d times, want once", priorAnswers)
				}
				turn, err := st.TurnByID(ctx, "unsettled-turn")
				if err != nil || turn.State != state {
					t.Fatalf("recovery changed unsettled turn: state=%q err=%v", turn.State, err)
				}
				rec, found, err := st.GetSession(ctx, testSession)
				if err != nil || !found {
					t.Fatalf("read retained checkpoint: found=%v err=%v", found, err)
				}
				if rec.Metadata.LatestUserPrompt != "Say hi to" ||
					!rec.Metadata.LatestUserPromptAt.Equal(promptAt) ||
					rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointLegacy {
					t.Fatalf("recovery destructively rewrote the legacy fact: %+v", rec.Metadata)
				}
				if err := svc.Stop(ctx, testSession); err != nil {
					t.Fatalf("stop recovered controller: %v", err)
				}
			}
		})
	}
}

func TestInterfaceHandoffNewTrustedTUIPromptCannotBorrowOldFailedChatOutcome(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	_, oldPromptAt := seedRecoveryCheckpointHistory(t, st, domain.TurnStateFailed)
	lcm := lifecycle.New(st, nil)
	changed, err := lcm.CommitControllerEpoch(ctx, testSession,
		domain.SessionModeChat, domain.SessionModeTUI, "thread-1", false)
	if err != nil || !changed {
		t.Fatalf("commit Chat -> TUI: changed=%v err=%v", changed, err)
	}
	rec, found, err := st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("read TUI checkpoint: found=%v err=%v", found, err)
	}
	if rec.Metadata.LatestUserPrompt != "" || rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointEmpty {
		t.Fatalf("Chat -> TUI did not retire the source checkpoint: %+v", rec.Metadata)
	}
	if err := lcm.MarkSpawned(ctx, testSession, domain.SessionMetadata{
		RuntimeLaunchID: "terminal-generation", RuntimeHandleID: "terminal-handle",
		AgentSessionID: "thread-1", AgentSessionIDLaunchID: "terminal-generation",
		ProviderConversationID: "thread-1",
	}); err != nil {
		t.Fatalf("start terminal owner: %v", err)
	}
	newPromptAt := time.Now().UTC()
	if err := lcm.ApplyActivitySignal(ctx, testSession, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		LaunchID: "terminal-generation", AgentSessionID: "thread-1", LatestUserPrompt: "Say hi to",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman, Timestamp: newPromptAt,
	}); err != nil {
		t.Fatalf("observe repeated TUI prompt: %v", err)
	}
	rec, found, err = st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("read trusted checkpoint: found=%v err=%v", found, err)
	}
	if rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointPrompt ||
		rec.Metadata.ConversationCheckpointGeneration != "terminal-generation" ||
		rec.Metadata.ConversationCheckpointNativeID != "thread-1" ||
		!rec.Metadata.LatestUserPromptAt.Equal(newPromptAt) || !newPromptAt.After(oldPromptAt) {
		t.Fatalf("TUI hook did not establish a new trusted checkpoint: %+v", rec.Metadata)
	}
	changed, err = lcm.CommitControllerEpoch(ctx, testSession,
		domain.SessionModeTUI, domain.SessionModeChat, "thread-1", false)
	if err != nil || !changed {
		t.Fatalf("commit TUI -> Chat: changed=%v err=%v", changed, err)
	}
	driver := &sequenceDriver{conversations: []ports.ChatConversation{
		checkpointRecoveryReplay(), checkpointRecoveryReplay(),
	}}
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st),
		Drivers: fakeRegistry{driver: driver}, Log: slog.New(slog.DiscardHandler),
		NewID: func() string { return fmt.Sprintf("new-trusted-checkpoint-%d", time.Now().UnixNano()) },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), testSession) })
	for _, policy := range []domain.SessionInterfaceTransitionHistoryPolicy{
		domain.SessionInterfaceTransitionHistoryStrict, domain.SessionInterfaceTransitionHistoryProvider,
	} {
		_, err := svc.Start(ctx, chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1", HistoryMode: ports.ChatHistoryRequired,
			HistoryPolicy: policy,
		})
		if !errors.Is(err, ports.ErrChatHistoryUnsettled) || ports.ChatHistoryMismatchOnlyUntrustedText(err) ||
			!slices.Contains(ports.ChatHistoryMismatchDimensions(err), ports.ChatHistoryMismatchTrustedUserText) {
			t.Fatalf("%s waived a new TUI prompt because old Chat text matched: %v", policy, err)
		}
	}
}

func seedRecoveryCheckpointHistory(t *testing.T, st *sqlite.Store, state domain.TurnState) (string, time.Time) {
	t.Helper()
	ctx := context.Background()
	now := time.Date(2026, 9, 7, 14, 35, 15, 607692000, time.UTC)
	conversation, err := st.CreateConversation(ctx, "checkpoint-recovery-conversation",
		domain.ConversationScopeSession, testProject, testSession, now.Add(-time.Minute))
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	if err := st.ClaimChatControllerGeneration(ctx, testSession, "chat-generation"); err != nil {
		t.Fatalf("claim Chat generation: %v", err)
	}
	created, err := st.AppendUserMessage(ctx, conversation.ID, testSession, "chat-generation",
		domain.ConversationMessage{ID: "prior-user", Text: "Earlier prompt", Origin: domain.MessageOriginHuman,
			ClientMessageID: "prior-client"}, "prior-turn", now.Add(-time.Minute))
	if err != nil || !created {
		t.Fatalf("append prior completed turn: created=%v err=%v", created, err)
	}
	if err := st.BindTurnToProvider(ctx, "prior-turn", "prior-provider-turn", now.Add(-time.Minute)); err != nil {
		t.Fatalf("bind prior turn: %v", err)
	}
	if err := st.SettleAssistantMessage(ctx, conversation.ID, "prior-answer-item", "prior-provider-turn",
		"Earlier answer", "prior-answer", now.Add(-time.Minute)); err != nil {
		t.Fatalf("record prior answer: %v", err)
	}
	if err := st.SettleTurn(ctx, conversation.ID, "prior-provider-turn", domain.TurnStateCompleted, "", now.Add(-time.Minute)); err != nil {
		t.Fatalf("complete prior turn: %v", err)
	}
	created, err = st.AppendUserMessage(ctx, conversation.ID, testSession, "chat-generation",
		domain.ConversationMessage{ID: "unsettled-user", Text: "Say hi to", Origin: domain.MessageOriginHuman,
			ClientMessageID: "unsettled-client"}, "unsettled-turn", now)
	if err != nil || !created {
		t.Fatalf("append unsettled turn: created=%v err=%v", created, err)
	}
	if state == domain.TurnStateCancelled {
		if err := st.CancelQueuedTurnByID(ctx, conversation.ID, "unsettled-turn", now.Add(time.Second)); err != nil {
			t.Fatalf("cancel undispatched prompt: %v", err)
		}
	} else {
		if err := st.BindTurnToProvider(ctx, "unsettled-turn", "unsettled-provider-turn", now); err != nil {
			t.Fatalf("bind unsettled turn: %v", err)
		}
		if err := st.SettleTurn(ctx, conversation.ID, "unsettled-provider-turn", state, "", now.Add(time.Second)); err != nil {
			t.Fatalf("settle unfinished turn: %v", err)
		}
	}
	return conversation.ID, now
}

func checkpointRecoveryReplay() *nativeHistoryConversation {
	return &nativeHistoryConversation{
		fakeConversation: newFakeConversation(),
		events: []ports.ChatEvent{
			{Kind: ports.ChatEventTurnStarted, ProviderEventID: "prior-start", ProviderTurnID: "prior-provider-turn"},
			{Kind: ports.ChatEventUserMessageCompleted, ProviderEventID: "prior-replay-user", ProviderTurnID: "prior-provider-turn",
				ProviderItemID: "prior-user-item", ClientMessageID: "prior-client", Text: "Earlier prompt"},
			{Kind: ports.ChatEventMessageCompleted, ProviderEventID: "prior-replay-answer", ProviderTurnID: "prior-provider-turn",
				ProviderItemID: "prior-answer-item", Text: "Earlier answer"},
			{Kind: ports.ChatEventTurnCompleted, ProviderEventID: "prior-completed", ProviderTurnID: "prior-provider-turn",
				TurnState: domain.TurnStateCompleted},
		},
	}
}

func TestCodexRestartValidatesDrainedHumanBatch(t *testing.T) {
	ctx := context.Background()
	h := newHarnessInWorkspace(t, nil, func(st *sqlite.Store) chatsvc.Store {
		rec, _, err := st.GetSession(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		rec.Metadata.ProviderConversationID = "thread-1"
		if err := st.UpdateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
		return st
	}, domain.HarnessCodex, t.TempDir(), func(cfg *chatsvc.StartConfig) {
		cfg.Kind, cfg.ProviderConversationID = domain.KindOrchestrator, "thread-1"
	})
	for _, text := range []string{"begin", "first queued", "second queued"} {
		h.advance(time.Second)
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginHuman,
		}); err != nil {
			t.Fatal(err)
		}
	}
	events := make([]ports.ChatEvent, 0, 6)
	for i := 1; i <= 2; i++ {
		h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == i })
		id := fmt.Sprintf("provider-turn-%d", i)
		answer := ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: id, ProviderItemID: id + "-answer", ProviderEventID: id + "-reply", Text: "answer " + id}
		done := ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, ProviderEventID: id + "-done", TurnState: domain.TurnStateCompleted}
		h.advance(time.Second)
		h.conv.emit(answer, done)
		events = append(events, ports.ChatEvent{Kind: ports.ChatEventUserMessageCompleted, ProviderTurnID: id,
			ProviderEventID: id + "-user", ProviderItemID: id + "-input", Text: h.conv.sentTexts()[i-1]}, answer, done)
	}
	before := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Messages) == 5 && len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateCompleted &&
			h.ctrl.State() == ports.ChatControllerReady
	})
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil || rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointLegacy ||
		rec.Metadata.LatestUserPrompt != "second queued" || len(before.BatchedDeliveries) != 1 {
		t.Fatalf("missing legacy batch checkpoint: %v", err)
	}
	for _, attempt := range []string{"changed batch", "prompt alone", "different turn", "incomplete", "newer prompt", "trusted", "exact", "repeat"} {
		replay := slices.Clone(events)
		want := ports.ChatHistoryMismatchUntrustedUserText
		session := rec
		switch attempt {
		case "changed batch":
			replay[3].Text = strings.Replace(replay[3].Text, "first queued", "different", 1)
		case "prompt alone":
			replay[3].Text = rec.Metadata.LatestUserPrompt
		case "different turn":
			for i := 3; i < len(replay); i++ {
				replay[i].ProviderTurnID = "other"
			}
		case "incomplete":
			replay[5].TurnState = domain.TurnStateInterrupted
		case "newer prompt":
			session.Metadata.LatestUserPromptAt = h.now().Add(time.Minute)
		case "trusted":
			session.Metadata.ConversationCheckpointState = domain.ConversationCheckpointPrompt
			session.Metadata.ConversationCheckpointNativeID = "thread-1"
			session.Metadata.ConversationCheckpointGeneration = "terminal"
			want = ports.ChatHistoryMismatchTrustedUserText
		}
		if attempt == "newer prompt" || attempt == "trusted" || attempt == "exact" {
			if err := h.st.UpdateSession(ctx, session); err != nil {
				t.Fatal(err)
			}
		}
		var resumed ports.ChatResumeConfig
		driver := fakeDriver{conv: &nativeHistoryConversation{fakeConversation: newFakeConversation(), events: replay}, resumeCfg: &resumed}
		svc := chatsvc.New(chatsvc.Options{Store: h.st, Sessions: h.st, Reader: fullSnapshotReader(h.st),
			Drivers: fakeRegistry{driver: driver}, NewID: uuid.NewString})
		_, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Kind: domain.KindOrchestrator,
			Harness: domain.HarnessCodex, ProviderConversationID: "thread-1", HistoryMode: ports.ChatHistoryRequired})
		if attempt == "exact" || attempt == "repeat" {
			if err != nil {
				t.Fatalf("%s: %v", attempt, err)
			}
			if err := svc.Stop(ctx, testSession); err != nil {
				t.Fatal(err)
			}
		} else if !slices.Contains(ports.ChatHistoryMismatchDimensions(err), want) {
			t.Fatalf("%s: expected %s, got %v", attempt, want, err)
		}
		after, err := h.st.LoadConversationSnapshot(ctx, before.Conversation.ID)
		if err != nil {
			t.Fatal(err)
		}
		if resumed.ProviderConversationID != "thread-1" || !resumed.RequireHistory {
			t.Fatalf("%s: expected strict resume of original thread", attempt)
		}
		if !reflect.DeepEqual(before.Messages, after.Messages) || !reflect.DeepEqual(before.Turns, after.Turns) {
			t.Fatalf("%s: replay changed the saved conversation", attempt)
		}
	}
}
