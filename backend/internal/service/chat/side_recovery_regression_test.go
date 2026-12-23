package chat_test

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

type liveSideConversation struct{ *fakeConversation }

func (liveSideConversation) ReconnectedLive() bool { return true }

func TestSideRunningAnswerAfterRestart(t *testing.T) {
	for _, live := range []bool{true, false} {
		t.Run(map[bool]string{true: "provider still runs", false: "provider is gone"}[live], func(t *testing.T) {
			h := newSideWorkflow(t, "")
			h.source(t)
			ctx := t.Context()
			side := h.startedSide(t, "running")
			started := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].ProviderTurnID != "" })
			providerTurn := started.Turns[0].ProviderTurnID
			if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "queued question", ClientMessageID: "second"}); err != nil {
				t.Fatal(err)
			}
			h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: providerTurn, ProviderItemID: "answer", Delta: "first half"})
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return len(s.Messages) == 3 })
			side = h.stopDaemon(t, side.ID)

			conv := newFakeConversation()
			conv.providerConversationID = side.ProviderForkID
			conv.turnSeq = 1
			driver := &connectedSideForkDriver{}
			driver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) { return newFakeConversation(), nil }
			driver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				if cfg.SessionID == testSession {
					return newFakeConversation(), nil
				}
				return conv, nil
			}
			var drivers ports.ChatDriver = reconnectingSideDriver{connectedSideForkDriver: driver, reconnect: func() (ports.ChatConversation, error) {
				if !live {
					return nil, ports.ErrChatHostNotRunning
				}
				return liveSideConversation{conv}, nil
			}}
			h.svc = chatsvc.New(chatsvc.Options{Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st, Drivers: fakeRegistry{driver: drivers}, NewID: uuid.NewString})
			t.Cleanup(func() { h.svc.StopAll(context.Background()) })
			h.svc.InitializeSideChats()
			startMain(t, h, h.svc)
			var hosts []string
			if live {
				hosts = []string{side.ProviderHostID}
			}
			if err := h.svc.ResumeSideChats(ctx, hosts); err != nil {
				t.Fatal(err)
			}

			if live {
				conv.emit(
					ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: providerTurn, ProviderItemID: "answer", Delta: ", second half"},
					ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: providerTurn, ProviderItemID: "answer"},
					ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerTurn, TurnState: domain.TurnStateCompleted},
				)
				snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[1].ProviderTurnID != "" })
				if snap.Turns[0].State != "completed" || len(snap.Messages) != 3 || !hasSideText(snap, "first half, second half") {
					t.Fatalf("continued answer: %+v", snap)
				}
				if sent := conv.sentTexts(); len(sent) != 1 || !strings.Contains(sent[0], "queued question") {
					t.Fatalf("sent after the answer: %v", sent)
				}
				return
			}
			snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].State == "failed" })
			if snap.Side.State != "ready" || snap.Turns[1].State != "queued" || !hasSideText(snap, "first half") {
				t.Fatalf("interrupted answer: %+v", snap)
			}
			if sent := conv.sentTexts(); len(sent) != 0 {
				t.Fatalf("sent without the user: %v", sent)
			}
			if err := h.svc.RetrySideQuestion(ctx, testSession, side.ID, snap.Turns[0].ID); err != nil {
				t.Fatal(err)
			}
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool {
				return s.Turns[0].State == "running" && s.Turns[0].ProviderTurnID != ""
			})
			if sent := conv.sentTexts(); len(sent) != 1 || !strings.Contains(sent[0], "first question") {
				t.Fatalf("retry sent %v", sent)
			}
		})
	}
}

func hasSideText(snap domain.SideSnapshot, text string) bool {
	for _, message := range snap.Messages {
		if message.Text == text {
			return true
		}
	}
	return false
}
