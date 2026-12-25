package chat_test

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

const (
	wakeText     = "Why you woke: worker A is done."
	reportText   = "Worker B is done."
	questionText = "What is the status?"
)

type userFirstRig struct {
	*harness
	provider *steerRecorder

	mu          sync.Mutex
	interrupted []string
	endsAs      domain.TurnState
}

// newUserFirstRig starts a V2 orchestrator on a wake, with a worker's report waiting behind it.
func newUserFirstRig(t *testing.T, steers bool) *userFirstRig {
	t.Helper()
	r := &userFirstRig{provider: newSteerRecorder(), endsAs: domain.TurnStateInterrupted}
	if !steers {
		r.provider.setCapabilities(productionCaps())
	}
	r.provider.onInterrupt = func(id string) {
		r.mu.Lock()
		r.interrupted = append(r.interrupted, id)
		state := r.endsAs
		r.mu.Unlock()
		r.provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: id, TurnState: state})
	}
	r.harness = newHarnessWithConversation(t, r.provider)
	r.v2.Store(true)
	r.send(t, wakeText, domain.MessageOriginAutomation)
	r.started(t, 1)
	r.send(t, reportText, domain.MessageOriginAutomation)
	return r
}

func (r *userFirstRig) send(t *testing.T, text string, origin domain.MessageOrigin) domain.ConversationTurn {
	t.Helper()
	r.advance(time.Second)
	turn, err := r.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: text, ClientMessageID: "id:" + text, Origin: origin})
	if err != nil {
		t.Fatalf("send %q: %v", text, err)
	}
	return turn
}

func (r *userFirstRig) awaitSent(t *testing.T, count int) []string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if sent := r.provider.sentTexts(); len(sent) >= count {
			return sent
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("provider got %q, want %d turns", r.provider.sentTexts(), count)
	return nil
}

func providerTurn(n int) string { return "provider-turn-" + string(rune('0'+n)) }

func (r *userFirstRig) started(t *testing.T, n int) {
	t.Helper()
	r.awaitSent(t, n)
	r.provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: providerTurn(n)})
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Turns, func(turn domain.ConversationTurn) bool {
			return turn.ProviderTurnID == providerTurn(n) && turn.State == domain.TurnStateRunning
		})
	})
}

func (r *userFirstRig) end(t *testing.T, n int, state domain.TurnState) {
	t.Helper()
	r.advance(time.Second)
	r.provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerTurn(n), TurnState: state})
}

func (r *userFirstRig) interrupts() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.interrupted)
}

func TestUserMessageJoinsARunningWakeAheadOfReports(t *testing.T) {
	r := newUserFirstRig(t, true)

	turn := r.send(t, questionText, domain.MessageOriginHuman)

	if turn.State != domain.TurnStateRunning {
		t.Fatalf("turn = %+v, want it running rather than queued", turn)
	}
	calls := r.provider.steers()
	if len(calls) != 1 || calls[0].turnID != providerTurn(1) {
		t.Fatalf("steers = %+v, want one into the wake", calls)
	}
	if text := calls[0].msg.Text; !strings.HasPrefix(text, questionText) || !strings.Contains(text, orchestratorv2.UserSteerNote) || strings.Contains(text, reportText) {
		t.Fatalf("steered %q, want only the user's message and the note to answer it first", text)
	}
	if again, err := r.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: questionText, ClientMessageID: "id:" + questionText, Origin: domain.MessageOriginHuman,
	}); err != nil || again.ID != "" || len(r.provider.steers()) != 1 {
		t.Fatalf("retry = %+v %v with %d steers, want a duplicate that reaches nobody", again, err, len(r.provider.steers()))
	}
	snapshot := r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Activities) > 0 })
	if states := turnStateByText(t, snapshot); states[reportText] != domain.TurnStateQueued {
		t.Fatalf("report is %q, want it still waiting", states[reportText])
	}
	r.end(t, 1, domain.TurnStateCompleted)
	if sent := r.awaitSent(t, 2); len(sent) != 2 || sent[1] != reportText || len(r.interrupts()) != 0 {
		t.Fatalf("provider got %q with interrupts %v, want the report next and nothing stopped", sent, r.interrupts())
	}
}

func TestUserMessageStopsAWakeThatCannotTakeItAndTheWakeRunsAgain(t *testing.T) {
	for name, refusal := range map[string]error{
		"unsupported":     nil,
		"not steerable":   ports.ErrChatTurnNotSteerable,
		"content refused": ports.ErrChatSteerContentUnsupported,
	} {
		t.Run(name, func(t *testing.T) {
			r := newUserFirstRig(t, refusal != nil)
			r.provider.failWith(refusal)

			r.send(t, questionText, domain.MessageOriginHuman)

			if sent := r.awaitSent(t, 2); sent[1] != questionText {
				t.Fatalf("after the wake came %q, want only the user's message", sent[1])
			}
			if got := r.interrupts(); !slices.Equal(got, []string{providerTurn(1)}) {
				t.Fatalf("interrupted %v, want only the wake", got)
			}
			r.started(t, 2)
			r.end(t, 2, domain.TurnStateCompleted)
			sent := r.awaitSent(t, 3)
			if !strings.Contains(sent[2], wakeText) || !strings.Contains(sent[2], reportText) || !strings.Contains(sent[2], "This is being sent again") || strings.Contains(sent[2], questionText) {
				t.Fatalf("last turn = %q, want the report and the stopped wake", sent[2])
			}
			r.started(t, 3)
			r.end(t, 3, domain.TurnStateCompleted)
			r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return !slices.ContainsFunc(s.Turns, func(turn domain.ConversationTurn) bool { return !turn.State.Terminal() })
			})
			if sent := r.provider.sentTexts(); len(sent) != 3 {
				t.Fatalf("provider got %q, want nothing sent twice", sent)
			}
		})
	}
}

func TestAWakeThatFinishesBeforeItIsStoppedDoesNotRunAgain(t *testing.T) {
	r := newUserFirstRig(t, false)
	r.endsAs = domain.TurnStateCompleted

	r.send(t, questionText, domain.MessageOriginHuman)
	r.started(t, 2)
	r.end(t, 2, domain.TurnStateCompleted)

	if sent := r.awaitSent(t, 3); !slices.Equal(sent, []string{wakeText, questionText, reportText}) {
		t.Fatalf("provider got %q, want the finished wake once", sent)
	}
}

func TestUserMessageTooLateForTheWakeRunsNextOnItsOwn(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.provider.failWith(ports.ErrChatNoSteerableTurn)

	r.send(t, questionText, domain.MessageOriginHuman)
	r.end(t, 1, domain.TurnStateCompleted)
	r.started(t, 2)
	r.end(t, 2, domain.TurnStateCompleted)

	if sent := r.awaitSent(t, 3); !slices.Equal(sent, []string{wakeText, questionText, reportText}) || len(r.interrupts()) != 0 {
		t.Fatalf("provider got %q with interrupts %v, want each once and nothing stopped", sent, r.interrupts())
	}
}

func TestUserMessageRunsAfterAWakeFails(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.provider.failWith(ports.ErrChatNoSteerableTurn)

	r.send(t, questionText, domain.MessageOriginHuman)
	r.end(t, 1, domain.TurnStateFailed)

	if sent := r.awaitSent(t, 2); sent[1] != questionText {
		t.Fatalf("after the failed wake came %q, want the user's message", sent[1])
	}
}

func TestUserMessageDoesNotStopTheUsersOwnTurn(t *testing.T) {
	r := newUserFirstRig(t, false)
	r.send(t, questionText, domain.MessageOriginHuman)
	r.started(t, 2)

	r.send(t, "And the tests?", domain.MessageOriginHuman)
	r.end(t, 2, domain.TurnStateCompleted)

	if sent := r.awaitSent(t, 3); sent[2] != "And the tests?" || len(r.interrupts()) != 1 {
		t.Fatalf("provider got %q with interrupts %v, want the second message next and only the wake stopped", sent, r.interrupts())
	}
}

func TestUserSteerFallsBackWithoutLossOnEveryRoute(t *testing.T) {
	msg := ports.ChatUserMessage{Text: questionText, ClientMessageID: "steer-1", Origin: domain.MessageOriginHuman}
	for name, deliver := range map[string]func(*chatsvc.Service) error{
		"steer": func(svc *chatsvc.Service) error {
			_, err := svc.Steer(context.Background(), testSession, msg)
			return err
		},
		"steer or send": func(svc *chatsvc.Service) error {
			_, err := svc.SteerOrSend(context.Background(), testSession, msg, false)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newUserFirstRig(t, false)
			for range 2 {
				if err := deliver(r.svc); err != nil {
					t.Fatal(err)
				}
			}
			if sent := r.awaitSent(t, 2); sent[1] != questionText {
				t.Fatalf("provider got %q, want the user's message next", sent)
			}
			if _, err := r.svc.RecoverSteer(context.Background(), testSession, msg.ClientMessageID); err != nil {
				t.Fatalf("recover: %v", err)
			}
			r.started(t, 2)
			r.end(t, 2, domain.TurnStateCompleted)
			if sent := r.awaitSent(t, 3); strings.Contains(sent[2], questionText) {
				t.Fatalf("provider got the user's message twice: %q", sent)
			}
		})
	}
}

func TestWorkerMessageStillQueuesBehindARunningTurn(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.v2.Store(false)

	if turn := r.send(t, questionText, domain.MessageOriginHuman); turn.State != domain.TurnStateQueued {
		t.Fatalf("turn = %+v, want it queued", turn)
	}
	r.end(t, 1, domain.TurnStateCompleted)

	sent := r.awaitSent(t, 2)
	if !strings.Contains(sent[1], questionText) || !strings.Contains(sent[1], reportText) || len(r.provider.steers()) != 0 || len(r.interrupts()) != 0 {
		t.Fatalf("provider got %q, want one batch with everything waiting", sent)
	}
}
