package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

const (
	handoffSource = "acct-a"
	handoffTarget = "acct-b"
)

type fakeHandoffAccounts struct {
	st       *sqlite.Store
	provider domain.AgentAccountProvider
	mu       sync.Mutex
	target   string
	calls    int
	onTarget func()
}

func (a *fakeHandoffAccounts) SessionAccountID(ctx context.Context, id domain.SessionID, _ domain.AgentHarness) (string, error) {
	account, _, err := a.st.GetSessionAgentAccount(ctx, id, a.provider)
	return account, err
}

func (a *fakeHandoffAccounts) HandoffTarget(_ context.Context, _ domain.SessionID, _ domain.AgentHarness, _ string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.calls++
	if a.onTarget != nil {
		a.onTarget()
	}
	return a.target, nil
}

type fakeHandoffMover struct {
	resumeTurnID string
	st           *sqlite.Store
	now          func() time.Time
	provider     domain.AgentAccountProvider
	mu           sync.Mutex
	started      []domain.SessionInterfaceTransition
	err          error
}

func (m *fakeHandoffMover) StartAccountTransition(ctx context.Context, id domain.SessionID, accountID string, policy domain.SessionInterfaceTransitionPolicy) (domain.SessionInterfaceTransition, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return domain.SessionInterfaceTransition{}, m.err
	}
	source, _, err := m.st.GetSessionAgentAccount(ctx, id, m.provider)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	now := m.now()
	rec, created, err := m.st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: uuid.NewString(), SessionID: id, SourceMode: domain.SessionModeChat, TargetMode: domain.SessionModeChat,
		Policy: policy, HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict, Phase: domain.SessionInterfaceTransitionRequested,
		SourceAccountID: source, TargetAccountID: accountID, CreatedAt: now, UpdatedAt: now,
		ResumeTurnID: m.resumeTurnID, ResumeHarness: domain.HarnessClaudeCode,
	})
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !created {
		return rec, errors.New("transition in progress")
	}
	m.started = append(m.started, rec)
	return rec, nil
}

func (m *fakeHandoffMover) moves() []domain.SessionInterfaceTransition {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]domain.SessionInterfaceTransition(nil), m.started...)
}

func (m *fakeHandoffMover) finish(t *testing.T, phase domain.SessionInterfaceTransitionPhase) {
	t.Helper()
	ctx := context.Background()
	moves := m.moves()
	if len(moves) == 0 {
		t.Fatal("no account move was started")
	}
	last := moves[len(moves)-1]
	if phase == domain.SessionInterfaceTransitionCompleted {
		if err := m.st.BindSessionAgentAccount(ctx, last.SessionID, m.provider, last.TargetAccountID, m.now()); err != nil {
			t.Fatal(err)
		}
	}
	ok, err := m.st.AdvanceSessionInterfaceTransition(ctx, last.ID, domain.SessionInterfaceTransitionRequested, phase, "", "", "rolled back in test", m.now())
	if err != nil || !ok {
		t.Fatalf("finish move: %v %v", ok, err)
	}
}

type handoffHarness struct {
	*harness
	provider domain.AgentAccountProvider
	accounts *fakeHandoffAccounts
	mover    *fakeHandoffMover
	enabled  atomic.Bool
}

func newHandoffHarness(t *testing.T, agentHarness domain.AgentHarness) *handoffHarness {
	t.Helper()
	return handoffHarnessFor(t, newHarnessForHarness(t, agentHarness), agentHarness)
}

func handoffHarnessFor(t *testing.T, h *harness, agentHarness domain.AgentHarness) *handoffHarness {
	t.Helper()
	provider, _ := domain.AgentAccountProviderFor(agentHarness)
	if err := h.st.BindSessionAgentAccount(context.Background(), testSession, provider, handoffSource, h.now().Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	hh := &handoffHarness{
		harness: h, provider: provider,
		accounts: &fakeHandoffAccounts{st: h.st, provider: provider, target: handoffTarget},
		mover:    &fakeHandoffMover{st: h.st, now: h.now, provider: provider},
	}
	hh.enabled.Store(true)
	hh.wire(h.svc)
	return hh
}

func (hh *handoffHarness) wire(svc *chatsvc.Service) {
	svc.SetAccountHandoff(func(context.Context) bool { return hh.enabled.Load() }, hh.accounts, hh.mover)
}

func (hh *handoffHarness) limitOwnAccount(usedPercent float64) {
	hh.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		return handoffSource, domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{{UsedPercent: usedPercent}}}, nil
	}))
}

func (hh *handoffHarness) tick(t *testing.T) {
	t.Helper()
	if err := hh.svc.HandoffUsageLimitedTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func (hh *handoffHarness) boundAccount(t *testing.T) string {
	t.Helper()
	account, _, err := hh.st.GetSessionAgentAccount(context.Background(), testSession, hh.provider)
	if err != nil {
		t.Fatal(err)
	}
	return account
}

func usageLimitMessage(agentHarness domain.AgentHarness, knownReset bool, now time.Time) string {
	if !knownReset {
		if agentHarness == domain.HarnessAgy {
			return "You have exhausted your quota on this model."
		}
		return "You've hit your usage limit. Please try again later."
	}
	if agentHarness == domain.HarnessCodex {
		return fmt.Sprintf("Usage limit exceeded\n\nYou've hit your usage limit.\n\nResets at %s", now.Add(time.Minute).Format(time.RFC3339))
	}
	if agentHarness == domain.HarnessAgy {
		return fmt.Sprintf("You've reached your weekly quota limit. Resets %s.", now.Add(time.Minute).Format(time.RFC3339))
	}
	return timedUsageLimit
}

func handoffNotes(t *testing.T, h *harness, turnID string) (notes int, retry string) {
	t.Helper()
	conversation, err := h.st.ConversationForSession(context.Background(), testSession)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := h.st.LoadConversationSnapshot(context.Background(), conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, activity := range rows.Activities {
		if activity.ProviderItemID != "account-handoff:"+turnID {
			continue
		}
		var detail struct{ Event, AccountID, Retry string }
		if err := json.Unmarshal(activity.Detail, &detail); err != nil || detail.Event != chatsvc.AccountHandoffEvent || detail.AccountID != handoffTarget {
			t.Fatalf("handoff note detail = %s (%v)", activity.Detail, err)
		}
		notes, retry = notes+1, detail.Retry
	}
	return notes, retry
}

var bothAccountHarnesses = []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex, domain.HarnessAgy}

func TestAccountHandoffMovesAndRetriesExactlyOnce(t *testing.T) {
	for _, agentHarness := range bothAccountHarnesses {
		t.Run(string(agentHarness), func(t *testing.T) {
			hh := newHandoffHarness(t, agentHarness)
			ctx := context.Background()
			source := failUsageLimitedTurn(t, hh.harness, usageLimitMessage(agentHarness, true, hh.now()))

			hh.tick(t)
			if moves := hh.mover.moves(); len(moves) != 1 || moves[0].TargetAccountID != handoffTarget || moves[0].Policy != domain.SessionInterfaceTransitionDrain {
				t.Fatalf("moves = %+v", moves)
			}
			hh.tick(t)
			if got := len(hh.conv.sentMessages()); got != 1 {
				t.Fatalf("dispatches before commit = %d", got)
			}

			hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
			var ticks sync.WaitGroup
			for range 8 {
				ticks.Go(func() { _ = hh.svc.HandoffUsageLimitedTurns(ctx) })
			}
			ticks.Wait()
			hh.tick(t)
			hh.tick(t)

			if got := len(hh.conv.sentMessages()); got != 2 {
				t.Fatalf("dispatches = %d, want the original and one retry", got)
			}
			retryID, found, err := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID)
			if err != nil || !found {
				t.Fatalf("retry link: %v %v", found, err)
			}
			if notes, retry := handoffNotes(t, hh.harness, source.ID); notes != 1 || retry != "sent" {
				t.Fatalf("handoff notes = %d, retry = %q", notes, retry)
			}
			if len(hh.mover.moves()) != 1 || hh.boundAccount(t) != handoffTarget {
				t.Fatalf("moves=%d account=%s", len(hh.mover.moves()), hh.boundAccount(t))
			}
			retry, err := hh.st.TurnByID(ctx, retryID)
			if err != nil || retry.RetryOfTurnID != source.ID {
				t.Fatalf("retry lineage = %+v, %v", retry, err)
			}
		})
	}
}

func TestAccountHandoffNoCandidateKeepsAccount(t *testing.T) {
	for _, agentHarness := range bothAccountHarnesses {
		for _, knownReset := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/known-reset=%v", agentHarness, knownReset), func(t *testing.T) {
				hh := newHandoffHarness(t, agentHarness)
				hh.accounts.target = ""
				source := failUsageLimitedTurn(t, hh.harness, usageLimitMessage(agentHarness, knownReset, hh.now()))
				hh.tick(t)
				if len(hh.mover.moves()) != 0 || hh.boundAccount(t) != handoffSource {
					t.Fatal("moved without a candidate")
				}
				stored, err := hh.st.TurnByID(context.Background(), source.ID)
				if err != nil {
					t.Fatal(err)
				}
				if stored.UsageLimit.AutoResume != knownReset {
					t.Fatalf("auto-resume = %v, want %v (known reset)", stored.UsageLimit.AutoResume, knownReset)
				}
				if got := len(hh.conv.sentMessages()); got != 1 {
					t.Fatalf("dispatches = %d", got)
				}
			})
		}
	}
}

func TestAccountHandoffRollbackKeepsAccount(t *testing.T) {
	for _, agentHarness := range bothAccountHarnesses {
		for _, phase := range []domain.SessionInterfaceTransitionPhase{domain.SessionInterfaceTransitionFailed, domain.SessionInterfaceTransitionCancelled} {
			t.Run(fmt.Sprintf("%s/%s", agentHarness, phase), func(t *testing.T) {
				hh := newHandoffHarness(t, agentHarness)
				source := failUsageLimitedTurn(t, hh.harness, usageLimitMessage(agentHarness, true, hh.now()))
				hh.tick(t)
				hh.mover.finish(t, phase)
				hh.tick(t)
				hh.tick(t)
				if hh.boundAccount(t) != handoffSource {
					t.Fatalf("account = %s", hh.boundAccount(t))
				}
				if got := len(hh.conv.sentMessages()); got != 1 {
					t.Fatalf("dispatches after rollback = %d", got)
				}
				stored, _ := hh.st.TurnByID(context.Background(), source.ID)
				if want := phase == domain.SessionInterfaceTransitionFailed; stored.UsageLimit.AutoResume != want {
					t.Fatalf("auto-resume = %v, want %v", stored.UsageLimit.AutoResume, want)
				}
				if notes, _ := handoffNotes(t, hh.harness, source.ID); notes != 0 {
					t.Fatal("a rolled-back move wrote a note")
				}
			})
		}
	}
}

func TestAccountHandoffOffClaimsNothing(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessCodex)
	hh.enabled.Store(false)
	failUsageLimitedTurn(t, hh.harness, usageLimitMessage(domain.HarnessCodex, true, hh.now()))
	hh.tick(t)
	if hh.accounts.calls != 0 {
		t.Fatal("claimed with the setting off")
	}
	hh.enabled.Store(true)
	hh.advance(11 * time.Minute)
	hh.tick(t)
	if hh.accounts.calls != 0 || len(hh.mover.moves()) != 0 {
		t.Fatal("an old failure was handed off")
	}
}

func TestAccountHandoffTurnedOffDuringSelectionDoesNotMove(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessCodex)
	hh.accounts.onTarget = func() { hh.enabled.Store(false) }
	failUsageLimitedTurn(t, hh.harness, usageLimitMessage(domain.HarnessCodex, true, hh.now()))
	hh.tick(t)
	if hh.accounts.calls != 1 || len(hh.mover.moves()) != 0 {
		t.Fatal("moved after the setting was turned off")
	}
}

func TestAccountHandoffDoesNotPingPong(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessCodex)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, hh.harness, usageLimitMessage(domain.HarnessCodex, true, hh.now()))
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	hh.tick(t)
	retryID, found, err := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID)
	if err != nil || !found {
		t.Fatalf("retry: %v %v", found, err)
	}
	retry, err := hh.st.TurnByID(ctx, retryID)
	if err != nil {
		t.Fatal(err)
	}
	hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(usageLimitMessage(domain.HarnessCodex, true, hh.now()))})
	failedTurnSnapshot(t, hh.harness, retryID)
	hh.accounts.target = handoffSource
	hh.tick(t)
	if moves := hh.mover.moves(); len(moves) != 1 {
		t.Fatalf("moves = %d, want the first only", len(moves))
	}
	if got := len(hh.conv.sentMessages()); got != 2 {
		t.Fatalf("dispatches = %d", got)
	}
}

func TestAccountHandoffWithdrawsRetryForNewerPrompt(t *testing.T) {
	t.Run("human", func(t *testing.T) { checkHandoffWithdrawnForNewerPrompt(t, failUsageLimitedTurn) })
	t.Run("event", func(t *testing.T) {
		checkHandoffWithdrawnForNewerPrompt(t, func(t *testing.T, h *harness, message string) domain.ConversationTurn {
			return failUsageLimitedEvent(t, h, "CI is failing on PR 12", message)
		})
	})
}

func checkHandoffWithdrawnForNewerPrompt(t *testing.T, fail func(*testing.T, *harness, string) domain.ConversationTurn) {
	t.Helper()
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	source := fail(t, hh.harness, timedUsageLimit)
	hh.tick(t)
	if _, err := hh.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "never mind", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	hh.tick(t)
	if _, found, _ := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); found {
		t.Fatal("retried a superseded prompt")
	}
	if got := len(hh.conv.sentMessages()); got != 2 {
		t.Fatalf("dispatches = %d", got)
	}
	if _, got := handoffNotes(t, hh.harness, source.ID); got != "skipped" {
		t.Fatalf("handoff note retry = %q", got)
	}
}

func TestAccountHandoffRestartLeavesThePromptToThePerson(t *testing.T) {
	for _, agentHarness := range bothAccountHarnesses {
		t.Run(string(agentHarness), func(t *testing.T) {
			hh := newHandoffHarness(t, agentHarness)
			ctx := context.Background()
			source := failUsageLimitedTurn(t, hh.harness, usageLimitMessage(agentHarness, true, hh.now()))
			hh.tick(t)
			if err := hh.svc.Stop(ctx, testSession); err != nil {
				t.Fatal(err)
			}
			hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)

			hh.advance(time.Second)
			provider := newFakeConversation()
			provider.turnSeq = 100
			svc := chatsvc.New(chatsvc.Options{
				Store: hh.st, Reader: fullSnapshotReader(hh.st), PageReader: boundedSnapshotReader(hh.st), Sessions: hh.st,
				Drivers: fakeRegistry{driver: fakeDriver{conv: provider}}, NewID: uuid.NewString, Now: hh.now,
			})
			if _, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject,
				Harness: agentHarness, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1"}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = svc.Stop(ctx, testSession) })
			hh.wire(svc)
			for range 3 {
				if err := svc.HandoffUsageLimitedTurns(ctx); err != nil {
					t.Fatal(err)
				}
			}
			if got := len(provider.sentMessages()); got != 0 {
				t.Fatalf("retries after restart = %d", got)
			}
			if len(hh.mover.moves()) != 1 || hh.boundAccount(t) != handoffTarget {
				t.Fatalf("moves=%d account=%s", len(hh.mover.moves()), hh.boundAccount(t))
			}
			if _, found, _ := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); found {
				t.Fatal("retried a turn from before the restart")
			}
		})
	}
}

func TestAccountHandoffSkipsRetryWhenTheSessionLeftTheTarget(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessCodex)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, hh.harness, usageLimitMessage(domain.HarnessCodex, true, hh.now()))
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if err := hh.st.BindSessionAgentAccount(ctx, testSession, hh.provider, "acct-c", hh.now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	hh.tick(t)
	if _, found, _ := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); found {
		t.Fatal("retried after the session left the target account")
	}
}

func TestAccountHandoffDeferredRetrySkipsAfterTheSessionLeftTheTarget(t *testing.T) {
	h, _ := hibernationHarnessWith(t, "", func(opts *chatsvc.Options) { opts.HibernationEnabled = func() bool { return true } })
	hh := handoffHarnessFor(t, h, domain.HarnessCodex)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, usageLimitMessage(domain.HarnessCodex, true, h.now()))
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
		t.Fatalf("hibernate = %v, %v", slept, err)
	}
	var wakes atomic.Int32
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakes.Add(1)
		return errors.New("native resume refused")
	})
	if err := h.svc.HandoffUsageLimitedTurns(ctx); err == nil {
		t.Fatal("a failed wake reported success")
	}
	if err := hh.st.BindSessionAgentAccount(ctx, testSession, hh.provider, "acct-c", h.now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	h.advance(time.Minute)
	hh.tick(t)
	if wakes.Load() != 1 {
		t.Fatalf("wakes = %d, want no retry attempt after the session left the target", wakes.Load())
	}
	if _, retry := handoffNotes(t, h, source.ID); retry != "skipped" {
		t.Fatalf("handoff note retry = %q", retry)
	}
}

func TestAccountHandoffPendingRetrySurvivesHibernation(t *testing.T) {
	resumed := newFakeConversation()
	resumed.turnSeq = 100
	h, old := hibernationHarnessWith(t, "", func(opts *chatsvc.Options) {
		opts.HibernationEnabled = func() bool { return true }
		driver := opts.Drivers.(fakeRegistry).driver.(fakeDriver)
		driver.resume = func(ports.ChatResumeConfig) (ports.ChatConversation, error) { return resumed, nil }
		opts.Drivers = fakeRegistry{driver: driver}
	})
	hh := handoffHarnessFor(t, h, domain.HarnessCodex)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, usageLimitMessage(domain.HarnessCodex, true, h.now()))
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
		t.Fatalf("hibernate = %v, %v", slept, err)
	}
	var wakes atomic.Int32
	h.svc.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		if wakes.Add(1) == 1 {
			return errors.New("native resume refused")
		}
		record, _, err := hh.st.GetSession(ctx, id)
		if err != nil {
			return err
		}
		if applied, err := hh.st.SetSessionHibernated(ctx, id, record.Revision, nil); err != nil || !applied {
			return errors.New("could not clear hibernation marker")
		}
		_, err = h.svc.Start(ctx, chatsvc.StartConfig{SessionID: id, ProjectID: testProject,
			Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: old.ProviderConversationID()})
		return err
	})

	if err := h.svc.HandoffUsageLimitedTurns(ctx); err == nil {
		t.Fatal("a failed wake reported success")
	}
	if notes, _ := handoffNotes(t, h, source.ID); notes != 1 {
		t.Fatalf("handoff notes = %d", notes)
	}
	hh.tick(t)
	if wakes.Load() != 1 {
		t.Fatalf("wakes inside backoff = %d", wakes.Load())
	}
	h.advance(time.Minute)
	hh.tick(t)
	hh.tick(t)
	if wakes.Load() != 2 || len(resumed.sentMessages()) != 1 {
		t.Fatalf("wakes=%d sends=%d, want one retry after the second wake", wakes.Load(), len(resumed.sentMessages()))
	}
	if _, found, err := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); err != nil || !found {
		t.Fatalf("retry link: %v %v", found, err)
	}
	if notes, _ := handoffNotes(t, h, source.ID); notes != 1 {
		t.Fatalf("handoff notes after retry = %d", notes)
	}
}

func failUsageLimitedTurnBehindQueue(t *testing.T, h *harness, queued string, content ...ports.ChatContent) domain.ConversationTurn {
	t.Helper()
	ctx := context.Background()
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "finish this task", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman, Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: queued, ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginAutomation,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
	failed, _ := turnByID(failedTurnSnapshot(t, h, turn.ID), turn.ID)
	return failed
}

func TestAccountHandoffMoveKeepsTheHeldQueueOffTheLimitedAccount(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note")
	hh.tick(t)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := hh.svc.PrepareChatHandoff(ctx, testSession, domain.SessionInterfaceTransitionDrain); err != nil {
		t.Fatalf("prepare handoff: %v", err)
	}
	if err := hh.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if got := hh.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("provider received %v, want only the limited prompt", got)
	}
	assertTurnStaysQueued(t, hh.harness, "queued note")
}

// An orchestrator's request stores no queue hold, and a hold ends with the limit.
func TestAccountMoveKeepsTheQueueBehindALimitedRequestOffTheOldAccount(t *testing.T) {
	for _, tc := range []struct {
		name   string
		origin domain.MessageOrigin
		wait   time.Duration
		quit   bool
	}{
		{"an orchestrator's request", domain.MessageOriginAutomation, 0, false},
		{"an orchestrator's request when the app quits", domain.MessageOriginAutomation, 0, true},
		{"a person's request after the limit reset", domain.MessageOriginHuman, 48 * time.Hour, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hh := newHandoffHarness(t, domain.HarnessClaudeCode)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var first domain.ConversationTurn
			for i, text := range []string{"finish this task", "queued note"} {
				turn, err := hh.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, ClientMessageID: text, Origin: tc.origin})
				if err != nil {
					t.Fatal(err)
				}
				if i == 0 {
					first = turn
				}
			}
			hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: first.ProviderTurnID,
				TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
			failedTurnSnapshot(t, hh.harness, first.ID)
			hh.advance(tc.wait + time.Second)
			before := hh.now()

			if _, err := hh.mover.StartAccountTransition(ctx, testSession, handoffTarget, domain.SessionInterfaceTransitionDrain); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := hh.svc.PrepareChatHandoff(ctx, testSession, domain.SessionInterfaceTransitionDrain); err != nil {
					t.Fatalf("prepare handoff: %v", err)
				}
				hh.svc.AbortChatHandoff(testSession)
				time.Sleep(100 * time.Millisecond)
			}
			if got := hh.conv.sentTexts(); len(got) != 1 {
				t.Fatalf("the old account received %v, want only the limited request", got)
			}
			if err := hh.svc.PrepareChatHandoff(ctx, testSession, domain.SessionInterfaceTransitionDrain); err != nil {
				t.Fatalf("prepare handoff: %v", err)
			}
			stop := func() error { return hh.svc.Stop(ctx, testSession) }
			if tc.quit {
				stop = func() error { return hh.svc.TerminateAll(ctx) }
			}
			if err := stop(); err != nil {
				t.Fatal(err)
			}
			assertTurnStaysQueued(t, hh.harness, "queued note")
			if waits, err := hh.svc.QueueWaitsForResume(ctx, testSession, before); err != nil || !waits {
				t.Fatalf("queue waits = %v, %v", waits, err)
			}
			if waits, err := hh.svc.QueueWaitsForResume(ctx, testSession, before.Add(-72*time.Hour)); err != nil || waits {
				t.Fatalf("a message sent during the move waits = %v, %v", waits, err)
			}
		})
	}
}

// Failing the queue would make it the latest request, and the stopped one could
// never be resumed.
func TestAStopAfterAnAccountMoveKeepsTheRequestAndItsQueue(t *testing.T) {
	restart := func(ctx context.Context, hh *handoffHarness, conversationID string) error {
		return hh.st.SettleOrphanedTurns(ctx, testSession, conversationID, hh.now())
	}
	for _, tc := range []struct {
		name    string
		resumes bool
		stop    func(context.Context, *handoffHarness, string) error
		want    domain.TurnState
	}{
		{"the daemon restarts", true, restart, domain.TurnStateQueued},
		{"the daemon restarts, without a resume", false, restart, domain.TurnStateQueued},
		{"the app quits", true, func(ctx context.Context, hh *handoffHarness, _ string) error {
			return hh.svc.TerminateAll(ctx)
		}, domain.TurnStateQueued},
		{"the agent stops", true, func(ctx context.Context, hh *handoffHarness, _ string) error {
			return hh.svc.ExitChat(ctx, testSession)
		}, domain.TurnStateQueued},
		{"the session ends", true, func(ctx context.Context, hh *handoffHarness, _ string) error {
			return hh.svc.StopChat(ctx, testSession)
		}, domain.TurnStateFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hh := newHandoffHarness(t, domain.HarnessClaudeCode)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			send := func(text string) domain.ConversationTurn {
				turn, err := hh.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, ClientMessageID: text, Origin: domain.MessageOriginAutomation})
				if err != nil {
					t.Fatal(err)
				}
				return turn
			}
			first := send("finish this task")
			send("queued note")
			hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: first.ProviderTurnID,
				TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
			failedTurnSnapshot(t, hh.harness, first.ID)
			if tc.resumes {
				hh.mover.resumeTurnID = first.ID
			}
			if _, err := hh.mover.StartAccountTransition(ctx, testSession, handoffTarget, domain.SessionInterfaceTransitionDrain); err != nil {
				t.Fatal(err)
			}
			hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
			if tc.resumes {
				send("later note")
				if got := hh.conv.sentTexts(); len(got) != 1 {
					t.Fatalf("the agent received %v ahead of the request the move resumes", got)
				}
			}

			if err := tc.stop(ctx, hh, first.ConversationID); err != nil {
				t.Fatal(err)
			}
			snapshot, err := hh.st.LoadConversationSnapshot(ctx, first.ConversationID)
			if err != nil {
				t.Fatal(err)
			}
			if got := turnStateByText(t, snapshot)["queued note"]; got != tc.want {
				t.Fatalf("the queued message is %s, want %s", got, tc.want)
			}
			turn, err := hh.svc.UsageLimitedTurn(ctx, testSession)
			if resumable := err == nil && turn.ID == first.ID; resumable != (tc.want == domain.TurnStateQueued) {
				t.Fatalf("the stopped request can be resumed = %v, %v", resumable, err)
			}
		})
	}
}

func TestAccountHandoffMoveDrainsAQueueNothingHolds(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for i, text := range []string{"finish this task", "note 1", "note 2"} {
		if _, err := hh.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: text, ClientMessageID: fmt.Sprintf("c%d", i), Origin: domain.MessageOriginHuman}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := hh.mover.StartAccountTransition(ctx, testSession, handoffTarget, domain.SessionInterfaceTransitionDrain); err != nil {
		t.Fatal(err)
	}
	prepared := make(chan error, 1)
	go func() {
		prepared <- hh.svc.PrepareChatHandoff(ctx, testSession, domain.SessionInterfaceTransitionDrain)
	}()
	// The two notes drain as one turn, led by "note 1".
	for _, text := range []string{"finish this task", "note 1"} {
		var running string
		hh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			running = ""
			for _, turn := range s.Turns {
				if turn.State == domain.TurnStateRunning {
					running = turn.ProviderTurnID
				}
			}
			return running != "" && turnStateByText(t, s)[text] == domain.TurnStateRunning
		})
		hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: running,
			TurnState: domain.TurnStateFailed, Err: errors.New("API Error: 529 overloaded")})
	}
	if err := <-prepared; err != nil {
		t.Fatalf("prepare handoff: %v", err)
	}
}

func TestAccountHandoffRetriesThePromptBeforeTheHeldQueue(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	source := failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note")
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if err := hh.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	hh.tick(t)

	if got := hh.conv.sentTexts(); len(got) != 2 || got[1] != "finish this task" {
		t.Fatalf("provider received %v, want the limited prompt again before the queue", got)
	}
	if _, retry := handoffNotes(t, hh.harness, source.ID); retry != "sent" {
		t.Fatalf("handoff note retry = %q", retry)
	}
	assertTurnStaysQueued(t, hh.harness, "queued note")
	if held, err := hh.st.ConversationQueueHeld(ctx, source.ConversationID, hh.now()); err != nil || !held {
		t.Fatalf("queue held = %v, %v while the retry runs", held, err)
	}

	retryID, found, err := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID)
	if err != nil || !found {
		t.Fatalf("retry link: %v %v", found, err)
	}
	retry, err := hh.st.TurnByID(ctx, retryID)
	if err != nil {
		t.Fatal(err)
	}
	hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	hh.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(hh.conv.sentTexts()) == 3 })
	if got := hh.conv.sentTexts(); got[2] != "queued note" {
		t.Fatalf("provider received %v, want the queue after the retry", got)
	}
}

type failingHoldReleaseStore struct {
	*store.Store
	failures atomic.Int32
}

func (s *failingHoldReleaseStore) ReleaseConversationQueueHeldBy(ctx context.Context, conversationID, turnID string) error {
	if s.failures.Add(-1) >= 0 {
		return errors.New("database is locked")
	}
	return s.Store.ReleaseConversationQueueHeldBy(ctx, conversationID, turnID)
}

func TestAccountHandoffSkippedRetryReleasesTheHeldQueue(t *testing.T) {
	failing := &failingHoldReleaseStore{}
	failing.failures.Store(1)
	hh := handoffHarnessFor(t, newHarnessWithConversationAndStoreForHarness(t, nil, func(st *store.Store) chatsvc.Store {
		failing.Store = st
		return failing
	}, domain.HarnessClaudeCode), domain.HarnessClaudeCode)
	ctx := context.Background()
	source := failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note")
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if err := hh.st.BindSessionAgentAccount(ctx, testSession, hh.provider, "acct-c", hh.now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := hh.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	assertTurnStaysQueued(t, hh.harness, "queued note")
	if err := hh.svc.HandoffUsageLimitedTurns(ctx); err == nil {
		t.Fatal("handoff finished although its queue release failed")
	}
	assertTurnStaysQueued(t, hh.harness, "queued note")
	if err := hh.st.BindSessionAgentAccount(ctx, testSession, hh.provider, handoffTarget, hh.now().Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	hh.advance(16 * time.Second)
	hh.tick(t)

	if _, found, _ := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); found {
		t.Fatal("retried a prompt the handoff had already skipped")
	}
	hh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["queued note"] == domain.TurnStateRunning
	})
}

func TestAccountHandoffGivingUpTheRetryReleasesTheHeldQueue(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	source := failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note")
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if err := hh.st.EnqueueSessionInterfaceTransitionMessage(ctx, hh.mover.moves()[0].ID, "client-during-move", "sent during the move",
		hh.now(), ports.MessageDeliveryOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := hh.svc.HandoffUsageLimitedTurns(ctx); err == nil {
		t.Fatal("retried while a message sent during the move was still pending")
	}
	assertTurnStaysQueued(t, hh.harness, "queued note")

	hh.advance(11 * time.Minute)
	hh.tick(t)
	if _, retry := handoffNotes(t, hh.harness, source.ID); retry != "skipped" {
		t.Fatalf("handoff note retry = %q", retry)
	}
	hh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["queued note"] == domain.TurnStateRunning
	})
}

func TestAccountHandoffRetryAfterTheSessionLeftTheTargetReleasesTheHeldQueue(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	source := failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note")
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	if err := hh.st.EnqueueSessionInterfaceTransitionMessage(ctx, hh.mover.moves()[0].ID, "client-during-move", "sent during the move",
		hh.now(), ports.MessageDeliveryOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := hh.svc.HandoffUsageLimitedTurns(ctx); err == nil {
		t.Fatal("retried while a message sent during the move was still pending")
	}
	if err := hh.st.BindSessionAgentAccount(ctx, testSession, hh.provider, "acct-c", hh.now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	hh.advance(time.Minute)
	hh.tick(t)

	if _, retry := handoffNotes(t, hh.harness, source.ID); retry != "skipped" {
		t.Fatalf("handoff note retry = %q", retry)
	}
	hh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["queued note"] == domain.TurnStateRunning
	})
}

func TestAccountHandoffWithdrawnRetryReleasesTheHeldQueue(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	caps := productionCaps()
	caps[ports.ChatCapabilityImages] = true
	hh.conv.setCapabilities(caps)
	source := failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note",
		ports.ChatContent{Type: "image", Data: "aW1hZ2U=", MIMEType: "image/png"})
	hh.tick(t)
	hh.conv.setCapabilities(productionCaps())
	hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	hh.tick(t)

	if _, found, _ := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); found {
		t.Fatal("retried an image prompt the new account cannot take")
	}
	if _, retry := handoffNotes(t, hh.harness, source.ID); retry != "skipped" {
		t.Fatalf("handoff note retry = %q", retry)
	}
	hh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["queued note"] == domain.TurnStateRunning
	})
}

func TestAccountHandoffCancelledMoveKeepsTheQueueHeld(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	failUsageLimitedTurnBehindQueue(t, hh.harness, "queued note")
	hh.tick(t)
	hh.mover.finish(t, domain.SessionInterfaceTransitionCancelled)

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := hh.svc.PrepareChatHandoff(ctx, testSession, domain.SessionInterfaceTransitionDrain); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("prepare handoff after the move was cancelled = %v", err)
	}
	assertTurnStaysQueued(t, hh.harness, "queued note")
	if got := hh.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("provider received %v, want nothing more on the limited account", got)
	}
}

func TestAccountHandoffContinuesAnEventTurnOnce(t *testing.T) {
	for _, agentHarness := range bothAccountHarnesses {
		t.Run(string(agentHarness), func(t *testing.T) {
			hh := newHandoffHarness(t, agentHarness)
			ctx := context.Background()
			source := failUsageLimitedEvent(t, hh.harness, "CI is failing on PR 12", usageLimitMessage(agentHarness, true, hh.now()))
			hh.tick(t)
			hh.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
			hh.tick(t)
			hh.tick(t)
			sent := hh.conv.sentMessages()
			if hh.boundAccount(t) != handoffTarget || len(sent) != 2 {
				t.Fatalf("account = %s, dispatches = %d, want the event and one continue on the new account", hh.boundAccount(t), len(sent))
			}
			if !sent[1].Continuation || sent[1].Origin != domain.MessageOriginAutomation || !strings.Contains(sent[1].Text, "CI is failing on PR 12") {
				t.Fatalf("sent = %+v, want a continue message quoting the event", sent[1])
			}
			if _, retry := handoffNotes(t, hh.harness, source.ID); retry != "sent" {
				t.Fatalf("handoff note retry = %q", retry)
			}

			retryID, found, err := hh.st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID)
			if err != nil || !found {
				t.Fatalf("retry: %v %v", found, err)
			}
			retry, err := hh.st.TurnByID(ctx, retryID)
			if err != nil {
				t.Fatal(err)
			}
			hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID,
				TurnState: domain.TurnStateFailed, Err: errors.New(usageLimitMessage(agentHarness, true, hh.now()))})
			failedTurnSnapshot(t, hh.harness, retryID)
			hh.accounts.target = handoffSource
			hh.tick(t)
			after, err := hh.st.TurnByID(ctx, retryID)
			if err != nil || after.UsageLimit.AutoResume || len(hh.mover.moves()) != 1 || len(hh.conv.sentMessages()) != 2 {
				t.Fatalf("refused continue: limit = %+v, moves = %d, dispatches = %d, err = %v", after.UsageLimit, len(hh.mover.moves()), len(hh.conv.sentMessages()), err)
			}
		})
	}
}

func TestAccountHandoffEventTurnWithoutRoomKeepsConsentOff(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	hh.accounts.target = ""
	source := failUsageLimitedEvent(t, hh.harness, "CI is failing on PR 12", usageLimitMessage(domain.HarnessClaudeCode, true, hh.now()))
	hh.tick(t)
	if after, err := hh.st.TurnByID(context.Background(), source.ID); err != nil || after.UsageLimit.AutoResume || hh.accounts.calls != 1 {
		t.Fatalf("source limit = %+v, lookups = %d, %v, want no consent the user did not give", after.UsageLimit, hh.accounts.calls, err)
	}
}

func TestUsageLimitedResumeMovesToAnotherAccount(t *testing.T) {
	ctx := context.Background()
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)

	hh.limitOwnAccount(100)
	hh.enabled.Store(false)
	if hh.svc.MoveUsageLimitedSession(ctx, testSession) || hh.accounts.calls != 0 {
		t.Fatal("moved with the setting off")
	}
	hh.enabled.Store(true)
	hh.accounts.target = ""
	if hh.svc.MoveUsageLimitedSession(ctx, testSession) || len(hh.mover.moves()) != 0 {
		t.Fatal("moved without a candidate")
	}
	hh.accounts.target = handoffTarget
	hh.limitOwnAccount(20)
	if hh.svc.MoveUsageLimitedSession(ctx, testSession) || len(hh.mover.moves()) != 0 {
		t.Fatal("moved an account that has room")
	}
	hh.limitOwnAccount(100)
	hh.mover.err = errors.New("account is signed out")
	if hh.svc.MoveUsageLimitedSession(ctx, testSession) {
		t.Fatal("reported a move that did not start")
	}
	hh.mover.err = nil
	if !hh.svc.MoveUsageLimitedSession(ctx, testSession) {
		t.Fatal("did not move to the candidate")
	}
	hh.mover.finish(t, domain.SessionInterfaceTransitionFailed)
	hh.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		return handoffSource, domain.AgentAccountLimits{}, errors.New("could not fetch usage limits")
	}))
	if !hh.svc.MoveUsageLimitedSession(ctx, testSession) {
		t.Fatal("an unreadable meter kept the chat on its account")
	}
	if moves := hh.mover.moves(); len(moves) != 2 || moves[0].TargetAccountID != handoffTarget || moves[0].Policy != domain.SessionInterfaceTransitionDrain {
		t.Fatalf("moves = %+v", moves)
	}
}

func TestWakeKnowsWhetherTheChatIsOpen(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}
	open := make(chan bool, 2)
	h.svc.SetWakeCallback(func(_ context.Context, id domain.SessionID) error {
		open <- h.svc.HasChatView(id)
		return ports.ErrChatUsageLimited
	})
	if _, err := h.svc.RelayChatTurn(ctx, testSession, "CI is failing on PR 12"); err != nil {
		t.Fatal(err)
	}
	if <-open {
		t.Fatal("an event's wake found the chat open")
	}
	if err := h.svc.WaitForWake(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SetChatView(ctx, testSession, "view", true); !errors.Is(err, ports.ErrChatUsageLimited) {
		t.Fatalf("open = %v", err)
	}
	if !<-open {
		t.Fatal("opening the chat did not count as open")
	}
}

func TestAccountHandoffAgyFallbackResolvesResetFromAccountLimits(t *testing.T) {
	for _, tc := range []struct {
		name      string
		model     string
		windows   func(now time.Time) ([]domain.AgentAccountLimitWindow, *time.Time)
		wantReset func(now time.Time) *time.Time
	}{
		{
			name: "single saturated group without model",
			windows: func(now time.Time) ([]domain.AgentAccountLimitWindow, *time.Time) {
				gemini := now.Add(2 * time.Hour)
				return []domain.AgentAccountLimitWindow{
					{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &gemini},
					{ID: "3p-weekly", UsedPercent: 0, Scope: "Claude and GPT"},
				}, &gemini
			},
			wantReset: func(now time.Time) *time.Time {
				r := now.Add(2 * time.Hour)
				return &r
			},
		},
		{
			name:  "both groups saturated picks active model group",
			model: "claude-opus-5-5-high",
			windows: func(now time.Time) ([]domain.AgentAccountLimitWindow, *time.Time) {
				gemini := now.Add(48 * time.Hour)
				thirdParty := now.Add(3 * time.Hour)
				return []domain.AgentAccountLimitWindow{
					{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &gemini},
					{ID: "3p-5h", UsedPercent: 100, Scope: "Claude and GPT", ResetsAt: &thirdParty},
				}, nil
			},
			wantReset: func(now time.Time) *time.Time {
				r := now.Add(3 * time.Hour)
				return &r
			},
		},
		{
			name:  "other group saturated does not leak its reset",
			model: "claude-opus-5-5-high",
			windows: func(now time.Time) ([]domain.AgentAccountLimitWindow, *time.Time) {
				gemini := now.Add(48 * time.Hour)
				return []domain.AgentAccountLimitWindow{
					{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &gemini},
					{ID: "3p-weekly", UsedPercent: 5, Scope: "Claude and GPT"},
				}, &gemini
			},
			wantReset: func(time.Time) *time.Time { return nil },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hh := newHandoffHarness(t, domain.HarnessAgy)
			ctx := context.Background()
			hh.accounts.target = ""
			if tc.model != "" {
				if _, err := hh.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: tc.model}); err != nil {
					t.Fatal(err)
				}
			}
			windows, autoReset := tc.windows(hh.now())
			hh.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(_ context.Context, id domain.SessionID, harness domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error) {
				if id != testSession || harness != domain.HarnessAgy || !refresh {
					t.Fatalf("unexpected SessionLimits call: %s %s refresh=%v", id, harness, refresh)
				}
				return handoffSource, domain.AgentAccountLimits{
					FetchedAt:          hh.now(),
					Windows:            windows,
					AutoResumeResetsAt: autoReset,
				}, nil
			}))
			source := failUsageLimitedTurn(t, hh.harness, "You have exhausted your quota on this model.")
			hh.tick(t)

			stored, err := hh.st.TurnByID(ctx, source.ID)
			if err != nil {
				t.Fatal(err)
			}
			want := tc.wantReset(hh.now())
			if want == nil {
				if stored.UsageLimit != nil && (stored.UsageLimit.AutoResume || stored.UsageLimit.ResetsAt != nil) {
					t.Fatalf("stored usageLimit = %+v, want unknown reset without auto-resume", stored.UsageLimit)
				}
				return
			}
			if stored.UsageLimit == nil || !stored.UsageLimit.AutoResume || stored.UsageLimit.ResetsAt == nil || !stored.UsageLimit.ResetsAt.Equal(*want) {
				t.Fatalf("stored usageLimit = %+v, want auto-resume armed at %s", stored.UsageLimit, want)
			}
		})
	}
}

func TestAccountHandoffAgyFallbackRetriesTransientResetLookup(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessAgy)
	ctx := context.Background()
	hh.accounts.target = ""
	var failLookup atomic.Bool
	failLookup.Store(true)
	reset := hh.now().Add(2 * time.Hour)
	hh.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		if failLookup.Load() {
			return "", domain.AgentAccountLimits{}, context.DeadlineExceeded
		}
		return handoffSource, domain.AgentAccountLimits{
			FetchedAt: hh.now(),
			Windows: []domain.AgentAccountLimitWindow{
				{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &reset},
			},
			AutoResumeResetsAt: &reset,
		}, nil
	}))
	source := failUsageLimitedTurn(t, hh.harness, "You have exhausted your quota on this model.")
	if err := hh.svc.HandoffUsageLimitedTurns(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("first tick err = %v, want context.DeadlineExceeded", err)
	}
	stored, err := hh.st.TurnByID(ctx, source.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.UsageLimit == nil || stored.UsageLimit.AutoResume || stored.UsageLimit.ResetsAt != nil {
		t.Fatalf("after transient failure usageLimit = %+v, want unarmed unknown reset", stored.UsageLimit)
	}
	failLookup.Store(false)
	hh.advance(time.Minute)
	hh.tick(t)

	stored, err = hh.st.TurnByID(ctx, source.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.UsageLimit == nil || !stored.UsageLimit.AutoResume || stored.UsageLimit.ResetsAt == nil || !stored.UsageLimit.ResetsAt.Equal(reset) {
		t.Fatalf("after retry usageLimit = %+v, want auto-resume armed at %s", stored.UsageLimit, reset)
	}
}

func TestResumeUsageLimitedTurnRunsTheRequestOnceAheadOfTheQueue(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessCodex)
	ctx := context.Background()
	if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{}); !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
		t.Fatalf("resume without a usage limit = %v", err)
	}
	failUsageLimitedTurnBehindQueue(t, h, "queued note")
	first, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{})
	if err != nil {
		t.Fatal(err)
	}
	if got := h.conv.sentTexts(); len(got) != 2 || got[1] != "finish this task" {
		t.Fatalf("provider received %v, want the limited prompt again before the queue", got)
	}
	assertTurnStaysQueued(t, h, "queued note")
	if again, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{}); err == nil && again.ID != first.ID {
		t.Fatalf("a repeated resume started turn %s besides %s", again.ID, first.ID)
	}
	if got := h.conv.sentTexts(); len(got) != 2 {
		t.Fatalf("a repeated resume sent the prompt again: %v", got)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: first.ProviderTurnID, TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 3 })
	if got := h.conv.sentTexts(); !strings.Contains(got[2], "queued note") {
		t.Fatalf("provider received %v, want the queue after the resumed request", got)
	}
}

func TestResumeWithPicksRunsTheRequestOnTheNewModelOrChangesNothing(t *testing.T) {
	ctx := t.Context()
	pick := func(turn domain.ConversationTurn, model string) domain.ProviderSwitchRequest {
		return domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Model: model, Effort: "high", ResumeTurnID: turn.ID}
	}
	settings := func(t *testing.T, h *harness) domain.ConversationSettings {
		t.Helper()
		controller, err := h.svc.ControllerForOwner(domain.SessionConversationOwner(testSession))
		if err != nil {
			t.Fatal(err)
		}
		return controller.Settings()
	}

	t.Run("ahead of the queue, once", func(t *testing.T) {
		h := newHarnessForHarness(t, domain.HarnessCodex)
		source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
		approval := settings(t, h).ApprovalMode
		var wg sync.WaitGroup
		var changed atomic.Int32
		for _, model := range []string{"model-b", "model-c"} {
			wg.Go(func() {
				if _, same, err := h.svc.ResumeWithPicks(ctx, testSession, pick(source, model), nil); !same {
					t.Errorf("%s: treated as another agent", model)
				} else if err == nil {
					changed.Add(1)
				} else if !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
					t.Errorf("%s: %v", model, err)
				}
			})
		}
		wg.Wait()
		retry, err := h.st.LatestAutoResumeTurn(ctx, source.ConversationID)
		if err != nil {
			t.Fatal(err)
		}
		if got := settings(t, h); changed.Load() != 1 || retry.RetryOfTurnID != source.ID || retry.Model != got.Model || got.ReasoningEffort != "high" || got.ApprovalMode != approval {
			t.Fatalf("%d switches went through: retry %+v, settings %+v", changed.Load(), retry, got)
		}
		if got := h.conv.sentTexts(); len(got) != 2 || got[1] != "finish this task" {
			t.Fatalf("provider received %v, want the limited prompt again before the queue", got)
		}
		assertTurnStaysQueued(t, h, "queued note")
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(h.conv.sentTexts()) == 3 })
		before := settings(t, h)
		if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, pick(source, "model-d"), nil); !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
			t.Fatalf("a late retry = %v", err)
		}
		if got := h.conv.sentTexts(); settings(t, h) != before || len(got) != 3 || !strings.Contains(got[2], "queued note") {
			t.Fatalf("a late retry changed %+v to %+v, provider received %v", before, settings(t, h), got)
		}
	})

	t.Run("a refused resume keeps the settings", func(t *testing.T) {
		h := newHarnessForHarness(t, domain.HarnessCodex)
		source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
		before := settings(t, h)
		var refusal *domain.ProviderSwitchError
		if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, pick(source, "model-x"), []string{"model-x is not listed"}); !errors.As(err, &refusal) || settings(t, h) != before || len(h.conv.sentTexts()) != 1 {
			t.Fatalf("an unlisted model: %v, settings %+v", err, settings(t, h))
		}
		if err := h.svc.ArmChatHandoff(ctx, testSession, domain.SessionInterfaceTransitionDrain); err != nil {
			t.Fatal(err)
		}
		if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, pick(source, "model-b"), nil); err == nil {
			t.Fatal("resumed while the chat was being handed over")
		}
		if settings(t, h) != before || len(h.conv.sentTexts()) != 1 {
			t.Fatalf("settings %+v, want %+v; provider received %v", settings(t, h), before, h.conv.sentTexts())
		}
		h.svc.AbortChatHandoff(testSession)
		assertTurnStaysQueued(t, h, "queued note")
		if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, pick(source, "model-b"), nil); err != nil {
			t.Fatalf("resume after the refusal: %v", err)
		}
	})

	t.Run("the change alone leaves the request waiting for its reset", func(t *testing.T) {
		h := newHarnessForHarness(t, domain.HarnessCodex)
		source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
		request := pick(source, "model-b")
		request.ResumeTurnID = ""
		if result, err := h.svc.SwitchProviderReport(ctx, testSession, request); err != nil || !result.SettingsUpdated {
			t.Fatalf("change = %+v %v", result, err)
		}
		after, err := h.st.TurnByID(ctx, source.ID)
		if err != nil || after.UsageLimit == nil || after.UsageLimit.AutoResume != source.UsageLimit.AutoResume || len(h.conv.sentTexts()) != 1 {
			t.Fatalf("limited turn = %+v %v, provider received %v", after.UsageLimit, err, h.conv.sentTexts())
		}
		assertTurnStaysQueued(t, h, "queued note")
	})

	t.Run("another agent is left to the switch", func(t *testing.T) {
		h := newHarnessForHarness(t, domain.HarnessCodex)
		source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
		request := pick(source, "model-b")
		request.TargetHarness = domain.HarnessClaudeCode
		if _, same, err := h.svc.ResumeWithPicks(ctx, testSession, request, nil); same || err != nil || len(h.conv.sentTexts()) != 1 {
			t.Fatalf("another agent = %v %v, provider received %v", same, err, h.conv.sentTexts())
		}
	})
}

func TestAccountHandoffAgyFallbackWaitsForVerifiedLimits(t *testing.T) {
	for _, tc := range []struct {
		name, account string
		rebind        bool
		probeErr      error
	}{
		{"original login recovers", handoffSource, false, ports.ErrAgentAccountLimitsUnverified},
		{"wrong account reading", handoffTarget, false, ports.ErrAgentAccountLimitsUnverified},
		{"binding changes during recovery", handoffSource, true, ports.ErrAgentAccountLimitsUnverified},
		{"login changed", handoffSource, false, ports.ErrAgentAccountChanged},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			hh := newHandoffHarness(t, domain.HarnessAgy)
			hh.accounts.target = ""
			svc := chatsvc.New(chatsvc.Options{Store: hh.st, Sessions: hh.st, Now: hh.now})
			hh.wire(svc)
			source := failUsageLimitedTurn(t, hh.harness, "You have exhausted your quota on this model.")
			reset := hh.now().Add(2 * time.Hour)
			wrong := reset.Add(time.Hour)
			verified := false
			svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(ctx context.Context, id domain.SessionID, _ domain.AgentHarness, _ bool) (string, domain.AgentAccountLimits, error) {
				if !verified {
					return handoffSource, domain.AgentAccountLimits{AutoResumeResetsAt: &wrong}, fmt.Errorf("probe: %w", tc.probeErr)
				}
				if tc.rebind {
					if err := hh.st.BindSessionAgentAccount(ctx, id, hh.provider, handoffTarget, hh.now()); err != nil {
						return "", domain.AgentAccountLimits{}, err
					}
				}
				return tc.account, domain.AgentAccountLimits{AutoResumeResetsAt: &reset}, nil
			}))
			check := func(armed bool) {
				t.Helper()
				got, err := hh.st.TurnByID(ctx, source.ID)
				if err != nil || got.UsageLimit == nil || got.UsageLimit.AutoResume != armed ||
					armed && (got.UsageLimit.ResetsAt == nil || !got.UsageLimit.ResetsAt.Equal(reset)) ||
					!armed && got.UsageLimit.ResetsAt != nil || len(hh.mover.moves()) != 0 {
					t.Fatalf("want armed=%t, got %+v, moves=%v, err=%v", armed, got.UsageLimit, hh.mover.moves(), err)
				}
			}
			err := svc.HandoffUsageLimitedTurns(ctx)
			if !errors.Is(tc.probeErr, ports.ErrAgentAccountLimitsUnverified) {
				if err != nil || !svc.AccountHandoffIdle() {
					t.Fatalf("changed login kept fallback pending: %v", err)
				}
				check(false)
				return
			}
			if !errors.Is(err, ports.ErrAgentAccountLimitsUnverified) || svc.AccountHandoffIdle() {
				t.Fatalf("lost pending fallback: %v", err)
			}
			check(false)
			verified = true
			hh.accounts.target = handoffTarget
			if err := svc.HandoffUsageLimitedTurns(ctx); err != nil {
				t.Fatal(err)
			}
			check(false)
			hh.advance(time.Minute)
			if err := svc.HandoffUsageLimitedTurns(ctx); err != nil || !svc.AccountHandoffIdle() {
				t.Fatalf("fallback did not settle: %v", err)
			}
			check(tc.account == handoffSource && !tc.rebind)
		})
	}
}

// A resume asked for one request on one account never runs another request, or
// the same one on an account a later move chose.
func TestResumeStaysWithItsTurnAndAccount(t *testing.T) {
	ctx := t.Context()
	h := newHandoffHarness(t, domain.HarnessCodex)
	source := failUsageLimitedTurnBehindQueue(t, h.harness, "queued note")
	move := func(accountID string) {
		t.Helper()
		if _, err := h.mover.StartAccountTransition(ctx, testSession, accountID, domain.SessionInterfaceTransitionDrain); err != nil {
			t.Fatal(err)
		}
	}
	refused := func(want chatsvc.UsageLimitResume, reason error) {
		t.Helper()
		if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, want); !errors.Is(err, reason) {
			t.Fatalf("resume %+v = %v, want %v", want, err, reason)
		}
		if got := h.conv.sentTexts(); len(got) != 1 {
			t.Fatalf("resume %+v sent %v", want, got)
		}
	}
	first := chatsvc.UsageLimitResume{TurnID: source.ID, AccountID: handoffTarget}

	move(handoffTarget)
	refused(first, chatsvc.ErrControllerHandoff)
	h.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	move("acct-c")
	refused(first, chatsvc.ErrControllerHandoff)
	h.mover.finish(t, domain.SessionInterfaceTransitionCompleted)
	refused(first, chatsvc.ErrResumeMoved)
	if err := h.svc.DrainQueuedOnAccount(ctx, testSession, handoffTarget); !errors.Is(err, chatsvc.ErrResumeMoved) {
		t.Fatalf("delivering the queue for the earlier move = %v", err)
	}
	refused(chatsvc.UsageLimitResume{AccountID: handoffTarget}, chatsvc.ErrResumeMoved)
	refused(chatsvc.UsageLimitResume{Harness: domain.HarnessClaudeCode}, chatsvc.ErrResumeMoved)
	refused(chatsvc.UsageLimitResume{TurnID: "another-turn", AccountID: "acct-c"}, chatsvc.ErrNoUsageLimitedTurn)
	if pending, err := h.svc.ResumePending(ctx, testSession, source.ID); err != nil || !pending {
		t.Fatalf("pending = %v, %v", pending, err)
	}

	want := chatsvc.UsageLimitResume{TurnID: source.ID, AccountID: "acct-c", Harness: domain.HarnessCodex}
	retry, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, want)
	if err != nil {
		t.Fatalf("resume on the account it names: %v", err)
	}
	if stored, err := h.st.TurnByID(ctx, retry.ID); err != nil || stored.RetryOfTurnID != source.ID {
		t.Fatalf("resumed turn = %+v, %v", stored, err)
	}
	if again, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, want); err != nil || again.ID != retry.ID {
		t.Fatalf("resume of a request that runs again = %+v, %v; want its one retry", again, err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
	failedTurnSnapshot(t, h.harness, retry.ID)
	if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, want); !errors.Is(err, chatsvc.ErrResumeStopped) {
		t.Fatalf("resume of a request whose retry hit the limit too = %v", err)
	}
	if pending, err := h.svc.ResumePending(ctx, testSession, source.ID); err != nil || pending {
		t.Fatalf("pending after its retry = %v, %v", pending, err)
	}
	if got := h.conv.sentTexts(); len(got) != 2 {
		t.Fatalf("provider received %v, want one retry", got)
	}
}

type editedDuringResume struct {
	*fakeConversation
	onSend func() error
}

func (c *editedDuringResume) SendBlocked() error {
	if c.onSend == nil {
		return nil
	}
	return c.onSend()
}

func TestResumeWithPicksKeepsANewerSettingsChange(t *testing.T) {
	for _, tc := range []struct {
		name    string
		blocked error
	}{{"the replay runs on its picks", nil}, {"undoing the picks keeps the newer change", errors.New("the agent cannot take a prompt")}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			conv := &editedDuringResume{fakeConversation: newFakeConversation()}
			h := newHarnessWithConversationAndStoreForHarness(t, conv, func(st *sqlite.Store) chatsvc.Store { return st }, domain.HarnessCodex)
			h.conv = conv.fakeConversation
			source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
			edited := make(chan error, 1)
			conv.onSend = func() error {
				conv.onSend = nil
				go func() {
					_, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "newer"})
					edited <- err
				}()
				select {
				case err := <-edited:
					edited <- err
				case <-time.After(200 * time.Millisecond):
				}
				return tc.blocked
			}
			_, same, err := h.svc.ResumeWithPicks(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Model: "picked", ResumeTurnID: source.ID}, nil)
			if !same || (err != nil) != (tc.blocked != nil) {
				t.Fatalf("resume = %v, %v", same, err)
			}
			if err := <-edited; err != nil {
				t.Fatal(err)
			}
			controller, err := h.svc.ControllerForOwner(domain.SessionConversationOwner(testSession))
			if err != nil {
				t.Fatal(err)
			}
			if got := controller.Settings().Model; got != "newer" {
				t.Fatalf("model = %q, want the newer change", got)
			}
			if retry, err := h.st.LatestAutoResumeTurn(ctx, source.ConversationID); err != nil || (tc.blocked == nil && retry.Model != "picked") {
				t.Fatalf("replay ran on %q, %v", retry.Model, err)
			}
		})
	}
}

func makeReadOnly(t *testing.T, h *harness) *chatsvc.Controller {
	t.Helper()
	ctx := t.Context()
	project, _, err := h.st.GetProject(ctx, string(testProject))
	if err != nil {
		t.Fatal(err)
	}
	project.Config.AgentConfig.Permissions = domain.PermissionModeAsk
	if err := h.st.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.st.SetProjectPermissions(ctx, string(testProject), ""); err != nil {
		t.Fatal(err)
	}
	controller, err := h.svc.ControllerForOwner(domain.SessionConversationOwner(testSession))
	if err != nil {
		t.Fatal(err)
	}
	settings := controller.Settings()
	settings.ApprovalMode = domain.PermissionModeAsk
	if err := controller.SetSettings(ctx, settings); err != nil {
		t.Fatal(err)
	}
	return controller
}

func TestResumeWithPicksRaisesAReadOnlySessionOnlyForAPerson(t *testing.T) {
	ctx := t.Context()
	conv := &editedDuringResume{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversationAndStoreForHarness(t, conv, func(st *sqlite.Store) chatsvc.Store { return st }, domain.HarnessCodex)
	h.conv = conv.fakeConversation
	controller := makeReadOnly(t, h)
	source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
	request := domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessCodex, PermissionMode: domain.PermissionModeBypassPermissions, ResumeTurnID: source.ID,
	}
	assertMode := func(step string, mode, raised domain.PermissionMode) {
		t.Helper()
		saved, _, err := h.st.GetSession(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		if got := controller.Settings().ApprovalMode; got != mode || saved.Metadata.RaisedPermissions != raised {
			t.Fatalf("%s: mode = %q, saved raise = %q; want %q and %q", step, got, saved.Metadata.RaisedPermissions, mode, raised)
		}
	}

	if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, request, nil); !errors.Is(err, chatsvc.ErrOnlyPersonRaisesMode) {
		t.Fatalf("an agent's raise = %v", err)
	}
	assertMode("an agent's raise", domain.PermissionModeAsk, "")

	request.PickedByPerson = true
	blocked := errors.New("the agent cannot take a prompt")
	conv.onSend = func() error {
		conv.onSend = nil
		return blocked
	}
	if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, request, nil); !errors.Is(err, blocked) || errors.Is(err, chatsvc.ErrAskModeNotCurrent) {
		t.Fatalf("a resume that was not sent = %v", err)
	}
	assertMode("a resume that was not sent", domain.PermissionModeAsk, "")

	if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, request, nil); err != nil {
		t.Fatal(err)
	}
	assertMode("a person's raise", domain.PermissionModeBypassPermissions, domain.PermissionModeBypassPermissions)
}

func TestARaiseSentWithAMessageIsSavedOnceThatMessageIsSent(t *testing.T) {
	person := access.WithCaller(t.Context(), access.Caller{Kind: access.CallerUser})
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, PermissionMode: domain.PermissionModeBypassPermissions, PickedByPerson: true, QueueWhenBusy: true}
	message := ports.ChatUserMessage{Text: "with full access", ClientMessageID: "raise", Origin: domain.MessageOriginHuman}
	limit := func(t *testing.T, h *harness) domain.PermissionMode {
		t.Helper()
		saved, _, err := h.st.GetSession(person, testSession)
		if err != nil {
			t.Fatal(err)
		}
		return saved.Metadata.RaisedPermissions
	}
	pick := func(h *harness, mode domain.PermissionMode) error {
		settings := h.ctrl.Settings()
		settings.ApprovalMode = mode
		_, err := h.svc.SetTurnSettings(person, testSession, settings)
		return err
	}
	for _, tc := range []struct {
		name  string
		while func(*harness, domain.ConversationTurn) error
		want  domain.PermissionMode
		sent  int
	}{
		{"queued, then sent", func(*harness, domain.ConversationTurn) error { return nil }, domain.PermissionModeBypassPermissions, 2},
		{"queued, then cancelled", func(h *harness, queued domain.ConversationTurn) error {
			return h.svc.CancelQueuedTurn(person, testSession, queued.ID)
		}, "", 1},
		{"queued, then another mode is picked", func(h *harness, _ domain.ConversationTurn) error {
			return pick(h, domain.PermissionModeAcceptEdits)
		}, domain.PermissionModeAcceptEdits, 2},
		{"queued, then the chat moves to Terminal", func(h *harness, _ domain.ConversationTurn) error {
			return h.svc.ArmChatHandoff(person, testSession, domain.SessionInterfaceTransitionDrain)
		}, "", 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarnessForHarness(t, domain.HarnessCodex)
			makeReadOnly(t, h)
			running, err := h.svc.Send(person, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman})
			if err != nil {
				t.Fatal(err)
			}
			result, err := h.svc.SwitchProviderAndSend(person, testSession, request, message)
			if err != nil || result.Turn.State != domain.TurnStateQueued || limit(t, h) != "" || h.ctrl.Settings().ApprovalMode != domain.PermissionModeAsk {
				t.Fatalf("queued send = %+v, %v; limit %q, mode %q", result.Turn, err, limit(t, h), h.ctrl.Settings().ApprovalMode)
			}
			if err := tc.while(h, result.Turn); err != nil {
				t.Fatal(err)
			}
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: running.ProviderTurnID, TurnState: domain.TurnStateCompleted})
			h.awaitSnapshot(t, func(store.ConversationSnapshot) bool {
				return len(h.conv.sentTexts()) == tc.sent && limit(t, h) == tc.want
			})
			time.Sleep(50 * time.Millisecond)
			if got := limit(t, h); got != tc.want {
				t.Fatalf("limit = %q, want %q", got, tc.want)
			}
			h.conv.mu.Lock()
			defer h.conv.mu.Unlock()
			if last := h.conv.sent[len(h.conv.sent)-1]; last.Settings.Approval == domain.PermissionModeBypassPermissions {
				t.Fatalf("%q ran with full access before the raise was saved", last.Text)
			}
		})
	}
	t.Run("the newest of several picks wins", func(t *testing.T) {
		h := newHarnessForHarness(t, domain.HarnessCodex)
		makeReadOnly(t, h)
		running, err := h.svc.Send(person, testSession, ports.ChatUserMessage{Text: "long task", Origin: domain.MessageOriginHuman})
		if err != nil {
			t.Fatal(err)
		}
		edits := request
		edits.PermissionMode = domain.PermissionModeAcceptEdits
		for _, sent := range []struct {
			request domain.ProviderSwitchRequest
			text    string
		}{{edits, "with edits"}, {request, "with full access"}} {
			if _, err := h.svc.SwitchProviderAndSend(person, testSession, sent.request, ports.ChatUserMessage{Text: sent.text, ClientMessageID: sent.text, Origin: domain.MessageOriginHuman}); err != nil {
				t.Fatal(err)
			}
		}
		for i, want := range []domain.PermissionMode{domain.PermissionModeAcceptEdits, domain.PermissionModeBypassPermissions} {
			h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: running.ProviderTurnID, TurnState: domain.TurnStateCompleted})
			h.awaitSnapshot(t, func(store.ConversationSnapshot) bool {
				return len(h.conv.sentTexts()) == i+2 && limit(t, h) == want
			})
			running.ProviderTurnID = fmt.Sprintf("provider-turn-%d", i+2)
		}
	})
	t.Run("another mode is picked while it is sent", func(t *testing.T) {
		h := newHarnessForHarness(t, domain.HarnessCodex)
		makeReadOnly(t, h)
		var pickErr error
		h.conv.onSend = func(string) { pickErr = pick(h, domain.PermissionModeAcceptEdits) }
		if _, err := h.svc.SwitchProviderAndSend(person, testSession, request, message); err != nil || pickErr != nil {
			t.Fatal(err, pickErr)
		}
		if got := h.ctrl.Settings().ApprovalMode; got != domain.PermissionModeAcceptEdits || limit(t, h) != domain.PermissionModeAcceptEdits {
			t.Fatalf("mode = %q, limit = %q; want the newer pick", got, limit(t, h))
		}
	})
}

func TestAResumeThatWasNotSentRunsNextTime(t *testing.T) {
	for _, tc := range []struct {
		name string
		run  func(context.Context, *chatsvc.Service, *undispatchedStore, domain.ConversationTurn) error
		sent bool
	}{
		{"on another resume", func(ctx context.Context, svc *chatsvc.Service, _ *undispatchedStore, source domain.ConversationTurn) error {
			_, err := svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{TurnID: source.ID})
			return err
		}, true},
		{"on another model", func(ctx context.Context, svc *chatsvc.Service, _ *undispatchedStore, source domain.ConversationTurn) error {
			_, _, err := svc.ResumeWithPicks(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Model: "picked", ResumeTurnID: source.ID}, nil)
			return err
		}, true},
		{"never once cancelled", func(ctx context.Context, svc *chatsvc.Service, st *undispatchedStore, source domain.ConversationTurn) error {
			retryID, _, err := st.RetryTurnIDForSource(ctx, source.ConversationID, source.ID)
			if err == nil {
				err = svc.CancelQueuedTurn(ctx, testSession, retryID)
			}
			if err != nil {
				return err
			}
			_, err = svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{TurnID: source.ID})
			return err
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) { testUnsentResume(t, tc.run, tc.sent) })
	}
}

func testUnsentResume(t *testing.T, run func(context.Context, *chatsvc.Service, *undispatchedStore, domain.ConversationTurn) error, sent bool) {
	ctx := t.Context()
	var broken *undispatchedStore
	h := newHarnessWithConversationAndStoreForHarness(t, nil, func(st *sqlite.Store) chatsvc.Store {
		broken = &undispatchedStore{Store: st}
		return broken
	}, domain.HarnessCodex)
	source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
	broken.fail.Store(true)
	if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{}); err == nil {
		t.Fatal("a resume that could not be dispatched succeeded")
	}
	if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{}); !errors.Is(err, chatsvc.ErrResumeQueued) {
		t.Fatalf("resume of a queued retry that still cannot be dispatched = %v", err)
	}
	if err := h.svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if pending, err := h.svc.ResumePending(ctx, testSession, source.ID); err != nil || !pending {
		t.Fatalf("pending with a queued retry = %v, %v", pending, err)
	}
	broken.fail.Store(false)
	if err := run(ctx, h.svc, broken, source); (err == nil) != sent || (!sent && !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn)) {
		t.Fatalf("resume of a queued retry = %v", err)
	}
	want := []string{"finish this task"}
	if sent {
		want = append(want, "finish this task")
		assertTurnStaysQueued(t, h, "queued note")
	}
	if got := h.conv.sentTexts(); !slices.Equal(got, want) {
		t.Fatalf("provider received %v, want %v", got, want)
	}
	if pending, err := h.svc.ResumePending(ctx, testSession, source.ID); err != nil || pending {
		t.Fatalf("still pending = %v, %v", pending, err)
	}
}

func TestAQueuedResumeKeepsThePicksItWasAskedFor(t *testing.T) {
	ctx := t.Context()
	var broken *undispatchedStore
	h := newHarnessWithConversationAndStoreForHarness(t, nil, func(st *sqlite.Store) chatsvc.Store {
		broken = &undispatchedStore{Store: st}
		return broken
	}, domain.HarnessCodex)
	source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
	broken.fail.Store(true)
	if _, _, err := h.svc.ResumeWithPicks(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Model: "picked", ResumeTurnID: source.ID}, nil); !errors.Is(err, chatsvc.ErrResumeQueued) {
		t.Fatalf("resume that could not be dispatched = %v", err)
	}
	broken.fail.Store(false)
	if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{}); err != nil {
		t.Fatal(err)
	}
	if retry, err := h.st.LatestAutoResumeTurn(ctx, source.ConversationID); err != nil || retry.Model != "picked" {
		t.Fatalf("the queued request ran on %q, %v; want the model it was asked for", retry.Model, err)
	}
}

// The limit's resume is allowed to callers an ordinary retry is not.
func TestResumeLeavesAnOrdinaryRetryAlone(t *testing.T) {
	ctx := t.Context()
	var broken *undispatchedStore
	h := newHarnessWithConversationAndStoreForHarness(t, nil, func(st *sqlite.Store) chatsvc.Store {
		broken = &undispatchedStore{Store: st}
		return broken
	}, domain.HarnessCodex)
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "finish this task", ClientMessageID: "c1", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New("the agent stopped")})
	failedTurnSnapshot(t, h, turn.ID)
	broken.fail.Store(true)
	if _, err := h.svc.RetryTurn(ctx, testSession, turn.ID); err == nil {
		t.Fatal("a retry that could not be dispatched succeeded")
	}
	broken.fail.Store(false)
	if _, err := h.svc.ResumeUsageLimitedTurn(ctx, testSession, chatsvc.UsageLimitResume{TurnID: turn.ID}); !errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
		t.Fatalf("resume of an ordinary retry = %v", err)
	}
	if got := h.conv.sentTexts(); len(got) != 1 {
		t.Fatalf("provider received %v, want the request once", got)
	}
}

type undispatchedStore struct {
	*sqlite.Store
	fail     atomic.Bool
	failBind atomic.Bool
}

func (s *undispatchedStore) BindTurnToProvider(ctx context.Context, turnID, providerTurnID string, now time.Time) error {
	if s.failBind.Load() {
		return errors.New("disk full")
	}
	return s.Store.BindTurnToProvider(ctx, turnID, providerTurnID, now)
}

func (s *undispatchedStore) MarkTurnDispatching(ctx context.Context, turnID string) error {
	if s.fail.Load() {
		return errors.New("database is locked")
	}
	return s.Store.MarkTurnDispatching(ctx, turnID)
}

type editedWhileListingModels struct {
	*fakeConversation
	onList func()
}

func (c *editedWhileListingModels) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	if edit := c.onList; edit != nil {
		c.onList = nil
		edit()
	}
	return nil, nil
}

func (c *editedWhileListingModels) SetConfigOption(context.Context, string, ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	return nil, nil
}

func TestSwitchOnOneAgentKeepsANewerSettingsChange(t *testing.T) {
	ctx := t.Context()
	conv := &editedWhileListingModels{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversationAndStoreForHarness(t, conv, func(st *sqlite.Store) chatsvc.Store { return st }, domain.HarnessCodex)
	edited := make(chan error, 1)
	conv.onList = func() {
		go func() {
			_, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{ReasoningEffort: "high"})
			edited <- err
		}()
		time.Sleep(200 * time.Millisecond)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Model: "picked", IdempotencyKey: "k"}); err != nil {
		t.Fatal(err)
	}
	if err := <-edited; err != nil {
		t.Fatal(err)
	}
	controller, err := h.svc.ControllerForOwner(domain.SessionConversationOwner(testSession))
	if err != nil {
		t.Fatal(err)
	}
	if got := controller.Settings(); got.ReasoningEffort != "high" {
		t.Fatalf("settings = %+v, want the newer effort", got)
	}
}

func TestQueueWaitIsUnknownWhenItCannotBeRead(t *testing.T) {
	ctx := t.Context()
	var broken *unreadableLimitStore
	h := newHarnessWithConversationAndStoreForHarness(t, nil, func(st *sqlite.Store) chatsvc.Store {
		broken = &unreadableLimitStore{Store: st}
		return broken
	}, domain.HarnessCodex)
	source := failUsageLimitedTurnBehindQueue(t, h, "queued note")
	broken.fail.Store(true)
	if waits, err := h.svc.QueueWaitsForResume(ctx, testSession, h.now()); err == nil {
		t.Fatalf("queue waits = %v with an unreadable limit, want an error", waits)
	}
	if pending, err := h.svc.ResumePending(ctx, testSession, source.ID); err == nil {
		t.Fatalf("pending = %v with an unreadable limit, want an error", pending)
	}
	if _, err := h.svc.UsageLimitedTurn(ctx, testSession); err == nil || errors.Is(err, chatsvc.ErrNoUsageLimitedTurn) {
		t.Fatalf("limited turn = %v, want the read error", err)
	}
}

type unreadableLimitStore struct {
	*sqlite.Store
	fail atomic.Bool
}

func (s *unreadableLimitStore) LatestAutoResumeTurn(ctx context.Context, conversationID string) (domain.ConversationTurn, error) {
	if s.fail.Load() {
		return domain.ConversationTurn{}, errUsageLimitTemporaryRead
	}
	return s.Store.LatestAutoResumeTurn(ctx, conversationID)
}
