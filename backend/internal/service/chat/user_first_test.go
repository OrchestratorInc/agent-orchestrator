package chat_test

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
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

func (r *userFirstRig) tool(turn int, status domain.ActivityStatus) {
	kind := ports.ChatEventActivityStarted
	if status == domain.ActivityStatusCompleted {
		kind = ports.ChatEventActivityCompleted
	}
	r.provider.emit(ports.ChatEvent{
		Kind: kind, ProviderTurnID: providerTurn(turn), ProviderItemID: "tool-" + providerTurn(turn),
		ActivityKind: domain.ActivityKindCommand, ActivityStatus: status, Summary: "go test ./...",
	})
}

func (r *userFirstRig) awaitTool(t *testing.T, turn int, status domain.ActivityStatus) {
	t.Helper()
	r.advance(time.Second)
	r.tool(turn, status)
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Activities, func(a domain.ConversationActivity) bool {
			return a.ProviderItemID == "tool-"+providerTurn(turn) && a.Status == status
		})
	})
}

func (r *userFirstRig) says(t *testing.T, turn int, text string) {
	t.Helper()
	r.advance(time.Second)
	r.provider.emit(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: providerTurn(turn), ProviderItemID: "said:" + text, Text: text})
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Messages, func(m domain.ConversationMessage) bool { return m.Text == text && !m.Streaming })
	})
}

func (r *userFirstRig) asks(t *testing.T) {
	t.Helper()
	r.provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventApprovalRequested, ProviderTurnID: providerTurn(1), RequestID: "ask-1",
		ActivityKind: domain.ActivityKindApproval, ActivityStatus: domain.ActivityStatusPending, Summary: "Run git push?",
	})
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Activities, func(a domain.ConversationActivity) bool { return a.Kind == domain.ActivityKindApproval })
	})
}

func (r *userFirstRig) quiet(t *testing.T) {
	t.Helper()
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return !slices.ContainsFunc(s.Turns, func(turn domain.ConversationTurn) bool { return !turn.State.Terminal() })
	})
}

func (r *userFirstRig) hold(t *testing.T, limit time.Duration) {
	t.Helper()
	controller, err := r.svc.Controller(testSession)
	if err != nil {
		t.Fatal(err)
	}
	controller.SetUserHold(limit)
}

func TestALongToolCallDoesNotKeepTheUsersMessageFromTheAgent(t *testing.T) {
	for endsAs, tool := range map[domain.TurnState]domain.ActivityStatus{
		domain.TurnStateInterrupted: domain.ActivityStatusPending,
		domain.TurnStateFailed:      domain.ActivityStatusRunning,
	} {
		t.Run(string(endsAs), func(t *testing.T) {
			r := newUserFirstRig(t, true)
			r.endsAs = endsAs
			r.hold(t, 50*time.Millisecond)
			r.awaitTool(t, 1, tool)

			r.send(t, questionText, domain.MessageOriginHuman)

			if sent := r.awaitSent(t, 2); sent[1] != questionText || !slices.Equal(r.interrupts(), []string{providerTurn(1)}) {
				t.Fatalf("provider got %q with interrupts %v, want the wake stopped and the user's message next", sent, r.interrupts())
			}
			snapshot := r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Turns) > 0 })
			if slices.ContainsFunc(snapshot.Activities, func(a domain.ConversationActivity) bool { return strings.Contains(string(a.Detail), `"event":"steer"`) }) {
				t.Fatal("the message still shows as joined to the stopped wake, so the user would see it twice")
			}
			r.started(t, 2)
			r.end(t, 2, domain.TurnStateCompleted)
			sent := r.awaitSent(t, 3)
			if !strings.Contains(sent[2], wakeText) || !strings.Contains(sent[2], reportText) || strings.Contains(sent[2], questionText) {
				t.Fatalf("last turn = %q, want the stopped wake and the report without the user's message", sent[2])
			}
		})
	}
}

func TestAnAgentThatCanTakeTheUsersMessageIsNotStopped(t *testing.T) {
	for name, takes := range map[string]func(*testing.T, *userFirstRig){
		"the tool call ends": func(t *testing.T, r *userFirstRig) { r.awaitTool(t, 1, domain.ActivityStatusCompleted) },
		"the agent ends its reply and starts another": func(t *testing.T, r *userFirstRig) {
			r.says(t, 1, "Merging now.")
			r.says(t, 1, "All green.")
		},
		"an approval is open": func(t *testing.T, r *userFirstRig) {
			r.asks(t)
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newUserFirstRig(t, true)
			r.hold(t, time.Second)
			r.awaitTool(t, 1, domain.ActivityStatusRunning)
			r.send(t, questionText, domain.MessageOriginHuman)

			takes(t, r)
			time.Sleep(1200 * time.Millisecond)
			r.end(t, 1, domain.TurnStateCompleted)

			if sent := r.awaitSent(t, 2); len(r.interrupts()) != 0 || sent[1] != reportText {
				t.Fatalf("provider got %q with interrupts %v, want the wake to finish and only the report after it", sent, r.interrupts())
			}
		})
	}
}

// Qwen Code takes the message between tool calls, and its steer returns only then.
func TestAMessageTheAgentTookBeforeTheSteerReturnedIsNotSentAgain(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.hold(t, 200*time.Millisecond)
	r.awaitTool(t, 1, domain.ActivityStatusRunning)
	r.provider.onSteer = func() { r.awaitTool(t, 1, domain.ActivityStatusCompleted) }
	r.send(t, questionText, domain.MessageOriginHuman)
	r.says(t, 1, "All green.")
	r.provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityStarted, ProviderTurnID: providerTurn(1), ProviderItemID: "tool-2",
		ActivityKind: domain.ActivityKindCommand, ActivityStatus: domain.ActivityStatusRunning, Summary: "sleep 60",
	})

	time.Sleep(500 * time.Millisecond)
	if sent := r.provider.sentTexts(); len(sent) != 1 || len(r.interrupts()) != 0 {
		t.Fatalf("provider got %q with interrupts %v, want the answered message left alone", sent, r.interrupts())
	}
}

// Antigravity has the message once its steer returns, and may answer it in the turn's first reply.
func TestAMessageTheAgentHadWhenTheSteerReturnedIsNotSentAgain(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.provider.taken = true
	r.hold(t, 200*time.Millisecond)
	r.send(t, questionText, domain.MessageOriginHuman)
	r.says(t, 1, "All green.")
	r.awaitTool(t, 1, domain.ActivityStatusRunning)

	time.Sleep(500 * time.Millisecond)
	if sent := r.provider.sentTexts(); len(sent) != 1 || len(r.interrupts()) != 0 {
		t.Fatalf("provider got %q with interrupts %v, want the answered message left alone", sent, r.interrupts())
	}
}

func TestADaemonThatDiesWhileStoppingAWakeDoesNotCountTheUsersMessageAsAnswered(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.provider.onInterrupt = func(string) {}
	r.hold(t, 50*time.Millisecond)
	r.awaitTool(t, 1, domain.ActivityStatusRunning)
	message := r.send(t, questionText, domain.MessageOriginHuman)
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Turns, func(turn domain.ConversationTurn) bool { return turn.RetryOfTurnID != "" })
	})

	if err := r.st.SettleOrphanedTurns(context.Background(), testSession, "", time.Now()); err != nil {
		t.Fatal(err)
	}

	settled, err := r.st.TurnByID(context.Background(), message.ID)
	if err != nil || settled.State != domain.TurnStateFailed {
		t.Fatalf("the user's message ended %q (%v), want it shown as not delivered", settled.State, err)
	}
}

// What the agent was already writing when the message arrived is not an answer to it.
func TestTextTheAgentWasWritingDoesNotCountAsTakingTheMessage(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.hold(t, 200*time.Millisecond)
	r.send(t, questionText, domain.MessageOriginHuman)

	r.says(t, 1, "Merging now.")
	r.awaitTool(t, 1, domain.ActivityStatusRunning)

	if sent := r.awaitSent(t, 2); sent[1] != questionText {
		t.Fatalf("provider got %q, want the wake stopped and the user's message next", sent)
	}
}

func TestANewerMessageGoesBeforeTheUsersOwnLongTurnWhichThenResumes(t *testing.T) {
	const earlier, newest = "Run every test.", "What is the weather?"
	for name, steers := range map[string]bool{"steered": true, "queued": false} {
		t.Run(name, func(t *testing.T) {
			r := newUserFirstRig(t, steers)
			r.hold(t, 100*time.Millisecond)
			r.end(t, 1, domain.TurnStateCompleted)
			r.started(t, 2)
			r.end(t, 2, domain.TurnStateCompleted)
			r.quiet(t)
			r.send(t, earlier, domain.MessageOriginHuman)
			r.started(t, 3)
			r.awaitTool(t, 3, domain.ActivityStatusRunning)
			r.send(t, "Worker C is done.", domain.MessageOriginAutomation)

			r.send(t, newest, domain.MessageOriginHuman)

			if sent := r.awaitSent(t, 4); sent[3] != newest || !slices.Equal(r.interrupts(), []string{providerTurn(3)}) {
				t.Fatalf("provider got %q with interrupts %v, want the newest message next", sent, r.interrupts())
			}
			r.started(t, 4)
			r.end(t, 4, domain.TurnStateCompleted)
			sent := r.awaitSent(t, 5)
			if !strings.HasPrefix(sent[4], earlier) || !strings.HasSuffix(sent[4], orchestratorv2.ResumeNote) || strings.Contains(sent[4], newest) || strings.Contains(sent[4], "Worker C") {
				t.Fatalf("then came %q, want the earlier request alone", sent[4])
			}
			r.started(t, 5)
			r.awaitTool(t, 5, domain.ActivityStatusRunning)
			r.send(t, "And tomorrow?", domain.MessageOriginHuman)
			if sent := r.awaitSent(t, 6); sent[5] != "And tomorrow?" {
				t.Fatalf("provider got %q, want the third message to stop the resumed request", sent)
			}
			r.started(t, 6)
			r.end(t, 6, domain.TurnStateCompleted)
			if sent := r.awaitSent(t, 7); strings.Count(sent[6], orchestratorv2.ResumeNote) != 1 || !strings.HasPrefix(sent[6], earlier) {
				t.Fatalf("then came %q, want the earlier request again with one note", sent[6])
			}
			r.started(t, 7)
			r.end(t, 7, domain.TurnStateCompleted)
			if sent := r.awaitSent(t, 8); sent[7] != "Worker C is done." {
				t.Fatalf("last came %q, want the report", sent[7])
			}
			r.started(t, 8)
			r.end(t, 8, domain.TurnStateCompleted)
			r.quiet(t)
			snapshot := r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return true })
			shown := 0
			for _, m := range snapshot.Messages {
				if strings.HasPrefix(m.Text, earlier) && !m.Continuation {
					shown++
				}
			}
			if sent := r.provider.sentTexts(); len(sent) != 8 || shown != 1 {
				t.Fatalf("provider got %d turns and the earlier request shows %d times, want 8 and once", len(sent), shown)
			}
		})
	}
}

func TestAStoppedWakeTheUserJoinedResumesInTheirSight(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.hold(t, 100*time.Millisecond)
	r.awaitTool(t, 1, domain.ActivityStatusRunning)
	r.send(t, questionText, domain.MessageOriginHuman)
	r.awaitTool(t, 1, domain.ActivityStatusCompleted)
	r.says(t, 1, "All green.")
	r.provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityStarted, ProviderTurnID: providerTurn(1), ProviderItemID: "tool-2",
		ActivityKind: domain.ActivityKindCommand, ActivityStatus: domain.ActivityStatusRunning, Summary: "sleep 60",
	})

	r.send(t, "And the tests?", domain.MessageOriginHuman)

	if sent := r.awaitSent(t, 2); sent[1] != "And the tests?" {
		t.Fatalf("provider got %q, want only the newest message next", sent)
	}
	r.started(t, 2)
	r.end(t, 2, domain.TurnStateCompleted)
	sent := r.awaitSent(t, 3)
	if !strings.Contains(sent[2], wakeText) || !strings.Contains(sent[2], questionText) || !strings.HasSuffix(sent[2], orchestratorv2.ResumeNote) || strings.Contains(sent[2], "And the tests?") {
		t.Fatalf("then came %q, want the wake with the message it had taken", sent[2])
	}
	r.started(t, 3)
	r.says(t, 3, "[digest] Merged.")
	r.end(t, 3, domain.TurnStateCompleted)
	snapshot := r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(r.provider.sentTexts()) == 4 })
	if !slices.ContainsFunc(snapshot.Messages, func(m domain.ConversationMessage) bool { return m.Continuation && m.Text == sent[2] }) {
		t.Fatal("the resumed wake is not marked as the user's to see")
	}
	endedIn, joined, said, err := r.st.WakeTurnUser(context.Background(), snapshot.Turns[0].ID)
	if err != nil || !joined || !slices.Equal(said, []string{"All green.", "[digest] Merged."}) || endedIn == snapshot.Turns[0].ID {
		t.Fatalf("wake ended in %q joined %v said %q (%v), want its answer kept across the stop", endedIn, joined, said, err)
	}
}

func TestAnOpenApprovalIsNotStoppedForTheUsersMessage(t *testing.T) {
	r := newUserFirstRig(t, false)
	r.hold(t, 100*time.Millisecond)
	r.asks(t)

	r.send(t, questionText, domain.MessageOriginHuman)
	time.Sleep(300 * time.Millisecond)
	if got := r.interrupts(); len(got) != 0 {
		t.Fatalf("interrupted %v, want the approval left open", got)
	}

	r.provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventApprovalResolved, ProviderTurnID: providerTurn(1), RequestID: "ask-1",
		ActivityKind: domain.ActivityKindApproval, ActivityStatus: domain.ActivityStatusResolved, Summary: "Run git push?",
	})
	if sent := r.awaitSent(t, 2); sent[1] != questionText {
		t.Fatalf("provider got %q, want the user's message once the approval is answered", sent)
	}
}

func TestAStopThatFailsIsTriedAgainAndNothingIsLostOrDoubled(t *testing.T) {
	for name, steers := range map[string]bool{"steered": true, "queued": false} {
		t.Run(name, func(t *testing.T) {
			r := newUserFirstRig(t, steers)
			r.provider.interruptErr = errors.New("connection reset")
			r.hold(t, 100*time.Millisecond)
			r.awaitTool(t, 1, domain.ActivityStatusRunning)

			r.send(t, questionText, domain.MessageOriginHuman)

			if sent := r.awaitSent(t, 2); sent[1] != questionText || len(r.interrupts()) != 1 {
				t.Fatalf("provider got %q with interrupts %v, want the user's message after the second stop", sent, r.interrupts())
			}
			r.started(t, 2)
			r.end(t, 2, domain.TurnStateCompleted)
			sent := r.awaitSent(t, 3)
			if strings.Count(sent[2], wakeText) != 1 || !strings.Contains(sent[2], reportText) || strings.Contains(sent[2], questionText) {
				t.Fatalf("last turn = %q, want the stopped wake once, with the report", sent[2])
			}
			r.started(t, 3)
			r.end(t, 3, domain.TurnStateCompleted)
			r.quiet(t)
			if sent := r.provider.sentTexts(); len(sent) != 3 {
				t.Fatalf("provider got %q, want nothing sent twice", sent)
			}
		})
	}
}

func await(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the turn was never about to be stopped")
	}
}

func TestAQuestionThatOpensAsTheTurnIsBeingStoppedIsLeftOpen(t *testing.T) {
	r := newUserFirstRig(t, false)
	r.hold(t, 100*time.Millisecond)
	var once sync.Once
	asked := make(chan struct{})
	r.provider.onWithdraw = func() { once.Do(func() { r.asks(t); close(asked) }) }

	r.send(t, questionText, domain.MessageOriginHuman)
	await(t, asked)
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return !slices.ContainsFunc(s.Turns, func(turn domain.ConversationTurn) bool { return turn.RetryOfTurnID != "" })
	})
	if got := r.interrupts(); len(got) != 0 {
		t.Fatalf("interrupted %v, want the question left open", got)
	}

	r.provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventApprovalResolved, ProviderTurnID: providerTurn(1), RequestID: "ask-1",
		ActivityKind: domain.ActivityKindApproval, ActivityStatus: domain.ActivityStatusResolved, Summary: "Run git push?",
	})
	if sent := r.awaitSent(t, 2); sent[1] != questionText || len(r.interrupts()) != 1 {
		t.Fatalf("provider got %q with interrupts %v, want the user's message once the question is answered", sent, r.interrupts())
	}
}

func TestAMessageTheAgentTakesAsTheTurnIsBeingStoppedIsNotSentAgain(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.hold(t, 100*time.Millisecond)
	r.awaitTool(t, 1, domain.ActivityStatusRunning)
	withdrawn := make(chan struct{})
	var once sync.Once
	r.provider.onWithdraw = func() {
		once.Do(func() {
			r.awaitTool(t, 1, domain.ActivityStatusCompleted)
			close(withdrawn)
		})
	}

	r.send(t, questionText, domain.MessageOriginHuman)
	await(t, withdrawn)
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return !slices.ContainsFunc(s.Activities, func(a domain.ConversationActivity) bool { return strings.Contains(string(a.Detail), `"held"`) })
	})
	r.end(t, 1, domain.TurnStateCompleted)

	if sent := r.awaitSent(t, 2); len(r.interrupts()) != 0 || sent[1] != reportText {
		t.Fatalf("provider got %q with interrupts %v, want the wake to finish and only the report after it", sent, r.interrupts())
	}
}

func TestARepeatedSteerNamesTheTurnThatTookIt(t *testing.T) {
	r := newUserFirstRig(t, true)
	msg := ports.ChatUserMessage{Text: questionText, ClientMessageID: "steer-1", Origin: domain.MessageOriginHuman}
	first, err := r.svc.Steer(context.Background(), testSession, msg)
	if err != nil || first.ProviderTurnID != providerTurn(1) || first.ActivityID == "" {
		t.Fatalf("steer = %+v %v, want it in the running turn", first, err)
	}
	first.Replayed = true

	again, err := r.svc.Steer(context.Background(), testSession, msg)
	if err != nil || again != first {
		t.Fatalf("repeated steer = %+v %v, want %+v", again, err, first)
	}
	recovered, err := r.svc.RecoverSteer(context.Background(), testSession, msg.ClientMessageID)
	if err != nil || recovered != first || len(r.provider.steers()) != 1 {
		t.Fatalf("recovered = %+v %v with %d steers, want %+v and one", recovered, err, len(r.provider.steers()), first)
	}
}

func TestASteerThatMayNotHaveArrivedIsReportedAsUncertain(t *testing.T) {
	r := newUserFirstRig(t, true)
	r.provider.failWith(errors.New("connection reset"))
	msg := ports.ChatUserMessage{Text: questionText, ClientMessageID: "steer-1", Origin: domain.MessageOriginHuman}

	for range 2 {
		if _, err := r.svc.Steer(context.Background(), testSession, msg); !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
			t.Fatalf("steer = %v, want it reported as uncertain", err)
		}
	}
	if _, err := r.svc.RecoverSteer(context.Background(), testSession, msg.ClientMessageID); !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("recover = %v, want it still uncertain", err)
	}
	r.end(t, 1, domain.TurnStateCompleted)
	if sent := r.awaitSent(t, 2); sent[1] != reportText || len(r.provider.steers()) != 1 {
		t.Fatalf("provider got %q and %d steers, want the message never sent again", sent, len(r.provider.steers()))
	}
}

func TestAMessageThatJoinsClosesTheQuestionItAnswersInstead(t *testing.T) {
	r := newUserFirstRig(t, true)
	answered := make(chan askuser.Response, 1)
	go func() {
		response, _ := r.svc.AskQuestions(context.Background(), testSession, []askuser.Question{{Question: "Which one?", Options: []askuser.Option{{Label: "A"}, {Label: "B"}}}})
		answered <- response
	}()
	r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Activities, func(a domain.ConversationActivity) bool { return a.Kind == domain.ActivityKindUserInput })
	})

	r.send(t, questionText, domain.MessageOriginHuman)

	select {
	case response := <-answered:
		if response.Status != askuser.StatusSkipped {
			t.Fatalf("response = %+v, want it skipped", response)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the question still waits for an answer the user gave another way")
	}
}

func (r *userFirstRig) switchModel(key string, turn domain.ConversationTurn) (chatsvc.SwitchAndContinueResult, error) {
	return r.svc.SwitchAndContinue(context.Background(), testSession, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID, IdempotencyKey: key, Model: "opus",
	})
}

func (r *userFirstRig) running(t *testing.T, n int) domain.ConversationTurn {
	t.Helper()
	snapshot := r.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Turns, func(turn domain.ConversationTurn) bool { return turn.ProviderTurnID == providerTurn(n) })
	})
	return snapshot.Turns[slices.IndexFunc(snapshot.Turns, func(turn domain.ConversationTurn) bool { return turn.ProviderTurnID == providerTurn(n) })]
}

func sentInput(msg ports.ChatUserMessage) string {
	text := msg.Text
	for _, content := range msg.Content {
		text += "\n" + content.Text
	}
	return text
}

func TestASwitchKeepsMessagesTheAgentHasNotRead(t *testing.T) {
	const secondText = "And the tests?"
	for name, stopping := range map[string]bool{"before the stop": false, "during the stop": true} {
		t.Run(name, func(t *testing.T) {
			r := newUserFirstRig(t, true)
			wake := r.running(t, 1)
			r.awaitTool(t, 1, domain.ActivityStatusRunning)
			r.send(t, questionText, domain.MessageOriginHuman)
			r.send(t, secondText, domain.MessageOriginHuman)
			if stopping {
				end, stopped := r.provider.onInterrupt, make(chan struct{})
				var once sync.Once
				r.provider.onInterrupt = func(id string) {
					first := false
					once.Do(func() { first = true; close(stopped) })
					if !first {
						end(id)
					}
				}
				r.hold(t, time.Millisecond)
				r.send(t, "Hurry.", domain.MessageOriginHuman)
				await(t, stopped)
			}

			result, err := r.switchModel("switch-1", wake)
			if err != nil || !result.Continued || result.Turn == nil {
				t.Fatalf("switch = %+v %v, want the work continued", result, err)
			}
			if again, err := r.switchModel("switch-1", wake); err != nil || !again.AlreadyApplied {
				t.Fatalf("second click = %+v %v, want the first switch reported", again, err)
			}
			first := r.awaitSent(t, 2)[1]
			if q, s := strings.Index(first, questionText), strings.Index(first, secondText); q < 0 || s < q || strings.Contains(first, wakeText) {
				t.Fatalf("first turn after the switch = %q, want the user's messages in order and nothing else", first)
			}
			r.started(t, 2)
			r.end(t, 2, domain.TurnStateCompleted)
			r.awaitSent(t, 3)
			r.started(t, 3)
			if work := sentInput(r.provider.sentMessages()[2]); !strings.Contains(work, wakeText) || strings.Contains(work, questionText) {
				t.Fatalf("second turn after the switch = %q, want the stopped wake alone", work)
			}

			for n := 4; n <= 5; n++ {
				if _, err := r.switchModel("switch-again-"+providerTurn(n), r.running(t, n-1)); err != nil {
					t.Fatal(err)
				}
				r.awaitSent(t, n)
				r.started(t, n)
				if work := sentInput(r.provider.sentMessages()[n-1]); !strings.Contains(work, wakeText) || strings.Contains(work, questionText) {
					t.Fatalf("work after another switch = %q, want the wake again and not the answered message", work)
				}
			}
			r.end(t, 5, domain.TurnStateCompleted)
			if sent := r.awaitSent(t, 6); sent[5] != reportText {
				t.Fatalf("last turn = %q, want the waiting report", sent[5])
			}
			r.started(t, 6)
			r.end(t, 6, domain.TurnStateCompleted)
			r.quiet(t)
			if sent := r.provider.sentTexts(); len(sent) != 6 {
				t.Fatalf("provider got %q, want nothing sent twice", sent)
			}
		})
	}
}

func TestASwitchDoesNotRepeatAMessageTheAgentHasRead(t *testing.T) {
	r := newUserFirstRig(t, true)
	wake := r.running(t, 1)
	r.awaitTool(t, 1, domain.ActivityStatusRunning)
	r.send(t, questionText, domain.MessageOriginHuman)
	r.awaitTool(t, 1, domain.ActivityStatusCompleted)

	if _, err := r.switchModel("switch-1", wake); err != nil {
		t.Fatal(err)
	}
	r.awaitSent(t, 2)
	r.started(t, 2)
	r.end(t, 2, domain.TurnStateCompleted)
	r.awaitSent(t, 3)
	r.started(t, 3)
	r.end(t, 3, domain.TurnStateCompleted)
	r.quiet(t)
	for _, msg := range r.provider.sentMessages() {
		if strings.Contains(sentInput(msg), questionText) {
			t.Fatalf("provider got %q, want the read message left alone", sentInput(msg))
		}
	}
}

func TestASwitchThatCannotStopTheTurnLeavesTheMessageInIt(t *testing.T) {
	r := newUserFirstRig(t, true)
	wake := r.running(t, 1)
	r.awaitTool(t, 1, domain.ActivityStatusRunning)
	r.provider.interruptErr = errors.New("connection reset")
	r.send(t, questionText, domain.MessageOriginHuman)

	if _, err := r.switchModel("switch-1", wake); err == nil {
		t.Fatal("the switch went through, want the failed stop reported")
	}
	r.awaitTool(t, 1, domain.ActivityStatusCompleted)
	r.end(t, 1, domain.TurnStateCompleted)
	if sent := r.awaitSent(t, 2); sent[1] != reportText {
		t.Fatalf("provider got %q, want the turn to go on with the message in it", sent)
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

func TestUserMessageDoesNotStopTheUsersOwnTurnWhileNoToolRuns(t *testing.T) {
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

func TestARelayedMessageWaitsForTheRunningTurn(t *testing.T) {
	const relayed = "[via claude-code on laptop] " + questionText
	ctx := context.Background()
	for name, tc := range map[string]struct {
		send  func(*chatsvc.Service) error
		joins bool
	}{
		"send": {send: func(svc *chatsvc.Service) error {
			_, err := svc.RelaySessionChatTurn(ctx, testSession, relayed, "", ports.MessageDeliveryOptions{AuthoredByUser: true, SenderName: "claude-code on laptop"})
			return err
		}},
		"steer": {joins: true, send: func(svc *chatsvc.Service) error {
			_, err := svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
				Text: relayed, ClientMessageID: "steer-1", Origin: domain.MessageOriginHuman, SenderDisplayName: "claude-code on laptop",
			}, false)
			return err
		}},
	} {
		for agent, refusal := range map[string]error{"steers": nil, "refuses the steer": ports.ErrChatTurnNotSteerable, "cannot steer": chatsvc.ErrSteerUnsupported} {
			steers := refusal == nil
			t.Run(name+"/agent "+agent, func(t *testing.T) {
				r := newUserFirstRig(t, !errors.Is(refusal, chatsvc.ErrSteerUnsupported))
				r.provider.failWith(refusal)
				r.hold(t, 40*time.Millisecond)
				r.tool(1, domain.ActivityStatusRunning)
				r.awaitTool(t, 1, domain.ActivityStatusRunning)

				if err := tc.send(r.svc); err != nil {
					t.Fatal(err)
				}
				time.Sleep(200 * time.Millisecond)
				if got := r.interrupts(); len(got) != 0 {
					t.Fatalf("interrupted %v, want the running turn left alone", got)
				}
				r.tool(1, domain.ActivityStatusCompleted)
				r.end(t, 1, domain.TurnStateCompleted)

				if tc.joins && steers {
					if calls := r.provider.steers(); len(calls) != 1 || !strings.Contains(calls[0].msg.Text, relayed) {
						t.Fatalf("steers = %+v, want the message once", calls)
					}
					return
				}
				if sent := r.awaitSent(t, 2); strings.Count(strings.Join(sent, "\n"), relayed) != 1 {
					t.Fatalf("provider got %q, want the message once after the turn", sent)
				}
			})
		}
	}
}

func TestTheUsersMessagePassesARelayedOne(t *testing.T) {
	r := newUserFirstRig(t, false)
	r.provider.onInterrupt = nil
	if _, err := r.svc.RelaySessionChatTurn(context.Background(), testSession, "from a bot", "", ports.MessageDeliveryOptions{AuthoredByUser: true, SenderName: "bot"}); err != nil {
		t.Fatal(err)
	}
	r.send(t, questionText, domain.MessageOriginHuman)
	r.end(t, 1, domain.TurnStateCompleted)

	if sent := r.awaitSent(t, 2); sent[1] != questionText {
		t.Fatalf("provider got %q, want only the user's message next", sent)
	}
}

func TestAMentionFromAnotherChatStillGoesFirst(t *testing.T) {
	r := newUserFirstRig(t, true)

	if err := r.svc.RelaySharedChatTurn(context.Background(), testSession, questionText, domain.BotMentionClientIDPrefix+"other:1", "Other bot"); err != nil {
		t.Fatal(err)
	}
	if calls := r.provider.steers(); len(calls) != 1 {
		t.Fatalf("steers = %+v, want the user's mention to join the running turn", calls)
	}
}
