package chat_test

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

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
			busy := true
			var drivers ports.ChatDriver = reconnectingSideDriver{connectedSideForkDriver: driver, reconnect: func() (ports.ChatConversation, error) {
				if !live {
					return nil, ports.ErrChatHostNotRunning
				}
				if busy {
					busy = false
					return nil, ports.ErrChatRecoveryInconclusive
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

type busySideConversation struct{ liveSideConversation }

func (busySideConversation) CanHibernate(context.Context) (bool, error) { return false, nil }
func (busySideConversation) Hibernate() error                           { return nil }

type liveACPSideConversation struct{ liveSideConversation }

func (liveACPSideConversation) ActivateLiveReconnect(context.Context, string) error {
	return ports.ErrChatRecoveryInconclusive
}

func TestSideQuestionInterruptedAtHandoverIsNotSentTwice(t *testing.T) {
	for _, stored := range []bool{false, true} {
		t.Run(map[bool]string{false: "taken by the provider but not recorded", true: "recorded but never started"}[stored], func(t *testing.T) {
			h := newSideWorkflow(t, "")
			h.source(t)
			ctx := t.Context()
			side := h.startedSide(t, "handover")
			first := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].ProviderTurnID != "" }).Turns[0]
			entered, release := make(chan struct{}), make(chan struct{})
			t.Cleanup(func() { close(release) })
			if !stored {
				h.provider(0).onSend = func(string) { close(entered); <-release }
			}
			h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: first.ProviderTurnID, TurnState: domain.TurnStateCompleted})
			if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "second question", ClientMessageID: "second"}); err != nil {
				t.Fatal(err)
			}
			if stored {
				h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[1].ProviderTurnID != "" })
			} else {
				<-entered
			}

			resumed := newFakeConversation()
			driver := &connectedSideForkDriver{}
			driver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) { return newFakeConversation(), nil }
			driver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				if cfg.SessionID == testSession {
					return newFakeConversation(), nil
				}
				return resumed, nil
			}
			old := liveSideConversation{newFakeConversation()}
			drivers := reconnectingSideDriver{connectedSideForkDriver: driver, reconnect: func() (ports.ChatConversation, error) {
				if stored {
					return liveACPSideConversation{old}, nil
				}
				return busySideConversation{old}, nil
			}}
			stopped, finish := make(chan domain.SessionID, 4), make(chan struct{})
			finishStop := sync.OnceFunc(func() { close(finish) })
			t.Cleanup(finishStop)
			if stored {
				finishStop()
			}
			replacement := chatsvc.New(chatsvc.Options{Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st, Drivers: fakeRegistry{driver: drivers}, NewID: uuid.NewString,
				StopProviderHost: func(_ context.Context, host domain.SessionID) error { stopped <- host; <-finish; return nil }})
			t.Cleanup(func() { replacement.StopAll(context.Background()) })
			replacement.InitializeSideChats()
			startMain(t, h, replacement)
			resumeDone := make(chan error, 1)
			go func() { resumeDone <- replacement.ResumeSideChats(ctx, []string{side.ProviderHostID}) }()
			h.svc = replacement
			snap := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[1].State == "failed" })
			select {
			case host := <-stopped:
				if host != domain.SessionID(side.ProviderHostID) {
					t.Fatalf("stopped %s", host)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("a provider with an unknown question kept running")
			}
			if err := replacement.RetrySideQuestion(ctx, testSession, side.ID, snap.Turns[1].ID); err != nil {
				t.Fatal(err)
			}
			if !stored {
				time.Sleep(100 * time.Millisecond)
				if sent := append(resumed.sentTexts(), old.sentTexts()...); len(sent) != 0 {
					t.Fatalf("sent before the old provider stopped: %v", sent)
				}
				finishStop()
			}
			if err := <-resumeDone; err != nil {
				t.Fatal(err)
			}
			h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[1].ProviderTurnID != "" })
			if sent := resumed.sentTexts(); len(sent) != 1 || !strings.Contains(sent[0], "second question") || len(old.sentTexts()) != 0 {
				t.Fatalf("retry sent %v, old provider got %v", sent, old.sentTexts())
			}
		})
	}
}

func TestSideQuestionBehindFailedAnswerWaitsAfterRestart(t *testing.T) {
	h := newSideWorkflow(t, "")
	h.source(t)
	ctx := t.Context()
	side := h.startedSide(t, "held")
	first := h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].ProviderTurnID != "" }).Turns[0]
	cancelled, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "cancelled question", ClientMessageID: "cancelled"})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.svc.CancelQueuedSideQuestion(ctx, testSession, side.ID, cancelled.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SendSideQuestion(ctx, testSession, side.ID, ports.ChatUserMessage{Text: "queued question", ClientMessageID: "second"}); err != nil {
		t.Fatal(err)
	}
	h.provider(0).emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: first.ProviderTurnID, TurnState: domain.TurnStateFailed})
	h.awaitSide(t, side.ID, func(s domain.SideSnapshot) bool { return s.Turns[0].State == "failed" })
	side = h.stopDaemon(t, side.ID)

	conv, fresh := newFakeConversation(), newFakeConversation()
	conv.providerConversationID, fresh.providerConversationID = side.ProviderForkID, side.ProviderForkID
	stopped, stop := make(chan struct{}), make(chan struct{})
	driver := &connectedSideForkDriver{}
	driver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) { return newFakeConversation(), nil }
	driver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
		if cfg.SessionID == testSession {
			return newFakeConversation(), nil
		}
		select {
		case <-stop:
			return fresh, nil
		default:
			return conv, nil
		}
	}
	drivers := reconnectingSideDriver{connectedSideForkDriver: driver, reconnect: func() (ports.ChatConversation, error) {
		return liveSideConversation{conv}, nil
	}}
	h.svc = chatsvc.New(chatsvc.Options{Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st, Drivers: fakeRegistry{driver: drivers}, NewID: uuid.NewString,
		StopProviderHost: func(context.Context, domain.SessionID) error { close(stopped); <-stop; return nil }})
	t.Cleanup(func() { h.svc.StopAll(context.Background()) })
	h.svc.InitializeSideChats()
	startMain(t, h, h.svc)
	if err := h.svc.ResumeSideChats(ctx, []string{side.ProviderHostID}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the idle provider kept running")
	}
	time.Sleep(100 * time.Millisecond)
	if sent := conv.sentTexts(); len(sent) != 0 {
		t.Fatalf("sent without a retry: %v", sent)
	}
	if err := h.svc.RetrySideQuestion(ctx, testSession, side.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	close(stop)
	h.awaitSide(t, side.ID, func(domain.SideSnapshot) bool { return fresh.sendCallCount() == 1 })
	if sent := fresh.sentTexts(); !strings.Contains(sent[0], "first question") {
		t.Fatalf("retry sent %v", sent)
	}
}
