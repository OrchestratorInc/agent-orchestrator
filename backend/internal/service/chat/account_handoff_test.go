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
	st       *sqlite.Store
	now      func() time.Time
	provider domain.AgentAccountProvider
	mu       sync.Mutex
	started  []domain.SessionInterfaceTransition
	err      error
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
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, hh.harness, timedUsageLimit)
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

func TestAccountHandoffLeavesEventTurnsOnTheirAccount(t *testing.T) {
	hh := newHandoffHarness(t, domain.HarnessClaudeCode)
	source := failUsageLimitedEvent(t, hh.harness, "CI is failing on PR 12", usageLimitMessage(domain.HarnessClaudeCode, true, hh.now()))
	hh.tick(t)
	hh.tick(t)
	if moves := hh.mover.moves(); len(moves) != 0 {
		t.Fatalf("moves = %+v, want none", moves)
	}
	if after, err := hh.st.TurnByID(context.Background(), source.ID); err != nil || after.UsageLimit.AutoResume {
		t.Fatalf("source limit = %+v, %v, want no consent the user did not give", after.UsageLimit, err)
	}
	resumed, err := hh.svc.RetryTurn(context.Background(), testSession, source.ID)
	if err != nil {
		t.Fatal(err)
	}
	hh.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: resumed.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(usageLimitMessage(domain.HarnessClaudeCode, true, hh.now()))})
	failedTurnSnapshot(t, hh.harness, resumed.ID)
	hh.tick(t)
	hh.tick(t)
	if moves := hh.mover.moves(); len(moves) != 0 {
		t.Fatalf("moves after a refused continue = %+v, want none", moves)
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

type harnessRegistry map[domain.AgentHarness]ports.ChatDriver

func (r harnessRegistry) Driver(agentHarness domain.AgentHarness) (ports.ChatDriver, error) {
	if driver, ok := r[agentHarness]; ok {
		return driver, nil
	}
	return nil, ports.ErrChatUnsupported
}

func (r harnessRegistry) SupportsChat(agentHarness domain.AgentHarness) bool {
	_, ok := r[agentHarness]
	return ok
}

// fallbackHarness is a Codex chat whose usage-limit fallback agent is Claude
// Code. No other Codex account has room unless a test says so.
type fallbackHarness struct {
	*handoffHarness
	t        *testing.T
	target   *fakeConversation
	fallback atomic.Value
	changed  time.Time
	pi       *fakeConversation
	piModes  []ports.PermissionMode
	piErr    error
	piStarts int

	mu       sync.Mutex
	startErr error
	probeErr error
	resumes  int
	failSave atomic.Bool
	onStart  func()
	started  ports.ChatStartConfig
	source   ports.ChatConversation
	returned *fakeConversation
}

// failingSaveStore fails to record one message when armed, as a crash between
// a committed switch and its message would.
type failingSaveStore struct {
	*sqlite.Store
	fail *atomic.Bool
}

func (s failingSaveStore) AppendUserMessage(ctx context.Context, conversationID string, id domain.SessionID, generation string, message domain.ConversationMessage, turnID string, now time.Time) (bool, error) {
	if s.fail.Swap(false) {
		return false, errors.New("the message was not saved")
	}
	return s.Store.AppendUserMessage(ctx, conversationID, id, generation, message, turnID, now)
}

func newFallbackHarness(t *testing.T) *fallbackHarness {
	t.Helper()
	fh := &fallbackHarness{t: t, target: newFakeConversation()}
	fh.target.providerConversationID = "fallback-thread"
	fh.pi = newFakeConversation()
	fh.pi.providerConversationID = "pi-thread"
	fh.target.turnSeq = 1000 // keep its turn ids apart from the source agent's
	h := newHarnessWithDrivers(t, nil, func(st *sqlite.Store) chatsvc.Store { return failingSaveStore{Store: st, fail: &fh.failSave} }, domain.HarnessCodex, t.TempDir(),
		func(conv ports.ChatConversation) ports.ChatDriverRegistry {
			fh.source = conv
			return harnessRegistry{
				domain.HarnessCodex:      fakeDriver{conv: conv, resume: fh.resumeSource, start: fh.startSource},
				domain.HarnessClaudeCode: fakeDriver{conv: fh.target, probe: fh.probe, start: fh.start},
				domain.HarnessPi:         fakeDriver{conv: fh.pi, start: fh.startPi, supports: fh.piSupports},
			}
		})
	// Record the source's provider conversation as the daemon's ready hook
	// does, so a failed switch can bring the source back.
	record, found, err := h.st.GetSession(context.Background(), testSession)
	if err != nil || !found {
		t.Fatalf("read session: found=%v err=%v", found, err)
	}
	record.Metadata.ProviderConversationID = h.conv.ProviderConversationID()
	record.Metadata.ControllerGeneration = h.ctrl.Generation()
	if err := h.st.UpdateSession(context.Background(), record); err != nil {
		t.Fatalf("record provider conversation: %v", err)
	}
	fh.handoffHarness = handoffHarnessFor(t, h, domain.HarnessCodex)
	fh.accounts.target = ""
	fh.fallback.Store([]domain.AgentHarness{domain.HarnessClaudeCode})
	fh.svc.SetLimitAgentFallbacks(func(context.Context) ([]domain.AgentHarness, time.Time) {
		return fh.fallback.Load().([]domain.AgentHarness), fh.changed
	})
	return fh
}

// resumeSource brings the source agent back after a failed switch closed it,
// as a new process on the same provider conversation.
func (fh *fallbackHarness) resumeSource(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	fh.mu.Lock()
	defer fh.mu.Unlock()
	fh.resumes++
	conv := newFakeConversation()
	conv.providerConversationID = cfg.ProviderConversationID
	conv.turnSeq = 2000 * fh.resumes
	return conv, nil
}

// startSource starts the source agent the first time, and as a new process on
// a new conversation when the fallback returns to it.
func (fh *fallbackHarness) startSource(ports.ChatStartConfig) (ports.ChatConversation, error) {
	fh.mu.Lock()
	defer fh.mu.Unlock()
	if fh.handoffHarness == nil {
		return fh.source, nil
	}
	fh.returned = newFakeConversation()
	fh.returned.providerConversationID = "returned-thread"
	fh.returned.turnSeq = 5000
	return fh.returned, nil
}

func (fh *fallbackHarness) start(cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	fh.mu.Lock()
	fh.started = cfg
	onStart := fh.onStart
	fh.mu.Unlock()
	if onStart != nil {
		onStart()
	}
	fh.mu.Lock()
	defer fh.mu.Unlock()
	if fh.startErr != nil {
		return nil, fh.startErr
	}
	return fh.target, nil
}

func (fh *fallbackHarness) piSupports(mode ports.PermissionMode) bool {
	return fh.piModes == nil || slices.Contains(fh.piModes, mode)
}

func (fh *fallbackHarness) startPi(ports.ChatStartConfig) (ports.ChatConversation, error) {
	fh.mu.Lock()
	defer fh.mu.Unlock()
	fh.piStarts++
	if fh.piErr != nil {
		return nil, fh.piErr
	}
	return fh.pi, nil
}

func (fh *fallbackHarness) probe() error {
	fh.mu.Lock()
	defer fh.mu.Unlock()
	return fh.probeErr
}

func (fh *fallbackHarness) failStarts(err error) {
	fh.mu.Lock()
	defer fh.mu.Unlock()
	fh.startErr = err
}

func (fh *fallbackHarness) failProbes(err error) {
	fh.mu.Lock()
	defer fh.mu.Unlock()
	fh.probeErr = err
}

// limit fails a Codex turn for a usage limit that resets in an hour.
func (fh *fallbackHarness) limit(t *testing.T) domain.ConversationTurn {
	t.Helper()
	return failUsageLimitedTurnAt(t, fh.harness, "You've hit your usage limit. Please try again later.", fh.now().Add(time.Hour))
}

// step runs one handoff pass and reports whether it returned an error.
func (fh *fallbackHarness) step() bool {
	err := fh.svc.HandoffUsageLimitedTurns(context.Background())
	if err != nil {
		fh.t.Logf("handoff pass: %v", err)
	}
	return err != nil
}

// afterBackoff moves past the retry backoff and runs another pass.
func (fh *fallbackHarness) afterBackoff() bool {
	fh.advance(16 * time.Second)
	return fh.step()
}

func (fh *fallbackHarness) agent(t *testing.T) domain.AgentHarness {
	t.Helper()
	record, found, err := fh.st.GetSession(context.Background(), testSession)
	if err != nil || !found {
		t.Fatalf("read session: found=%v err=%v", found, err)
	}
	return record.Harness
}

func (fh *fallbackHarness) autoResume(t *testing.T, turnID string) bool {
	t.Helper()
	turn, err := fh.st.TurnByID(context.Background(), turnID)
	if err != nil || turn.UsageLimit == nil {
		t.Fatalf("read limited turn: %+v %v", turn, err)
	}
	return turn.UsageLimit.AutoResume
}

// handedOver waits for the fallback agent to receive the unfinished request
// and returns how many times it did.
func (fh *fallbackHarness) handedOver(t *testing.T) int {
	t.Helper()
	count := func() int {
		n := 0
		for _, text := range fh.target.sentTexts() {
			if strings.Contains(text, "Full unfinished request:\nfinish this task") {
				n++
			}
		}
		return n
	}
	deadline := time.Now().Add(5 * time.Second)
	for count() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	return count()
}

func TestAgentFallbackSwitchesWhenNoAccountHasRoom(t *testing.T) {
	for _, accountHandoff := range []bool{true, false} {
		t.Run(fmt.Sprintf("account-handoff=%v", accountHandoff), func(t *testing.T) {
			fh := newFallbackHarness(t)
			fh.enabled.Store(accountHandoff)
			limited := fh.limit(t)

			if fh.step() {
				t.Fatal("the fallback switch failed")
			}
			if got := fh.agent(t); got != domain.HarnessClaudeCode {
				t.Fatalf("session agent = %s, want the fallback agent", got)
			}
			if got := fh.handedOver(t); got != 1 {
				t.Fatalf("unfinished request delivered %d times to the fallback agent, want once; sent %q", got, fh.target.sentTexts())
			}
			if len(fh.mover.moves()) != 0 {
				t.Fatal("moved account although no account had room")
			}
			if fh.autoResume(t, limited.ID) {
				t.Fatal("armed the reset resume although the request moved to another agent")
			}
			fh.afterBackoff()
			if got := fh.handedOver(t); got != 1 {
				t.Fatalf("a later pass delivered the request again: %d", got)
			}
		})
	}
}

func TestAgentFallbackRetriesAFailedStart(t *testing.T) {
	fh := newFallbackHarness(t)
	limited := fh.limit(t)
	fh.failStarts(errors.New("claude-agent-acp exited before initialize"))

	if !fh.step() {
		t.Fatal("a failed switch was not reported for another try")
	}
	if got := fh.agent(t); got != domain.HarnessCodex {
		t.Fatalf("session agent after a failed switch = %s", got)
	}
	if _, err := fh.svc.Controller(testSession); err != nil {
		t.Fatalf("source controller after a failed switch: %v", err)
	}
	if fh.autoResume(t, limited.ID) {
		t.Fatal("armed the reset resume while the switch is still being tried")
	}
	if fh.step(); len(fh.target.sentTexts()) != 0 {
		t.Fatalf("delivered before the backoff passed: %q", fh.target.sentTexts())
	}

	fh.failStarts(nil)
	if fh.afterBackoff() {
		t.Fatal("the retried switch failed")
	}
	if got := fh.agent(t); got != domain.HarnessClaudeCode {
		t.Fatalf("session agent after the retry = %s", got)
	}
	if got := fh.handedOver(t); got != 1 {
		t.Fatalf("unfinished request delivered %d times, want once", got)
	}
}

func TestAgentFallbackRetriesAFailedCapabilityCheck(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.enabled.Store(false)
	fh.limit(t)
	fh.failProbes(errors.New("capability probe timed out"))

	if !fh.step() {
		t.Fatal("a failed capability check ended the fallback")
	}
	if got := fh.agent(t); got != domain.HarnessCodex {
		t.Fatalf("session agent after a failed check = %s", got)
	}

	fh.failProbes(nil)
	if fh.afterBackoff() {
		t.Fatal("the retried switch failed")
	}
	if got := fh.handedOver(t); got != 1 || fh.agent(t) != domain.HarnessClaudeCode {
		t.Fatalf("after the retry: agent %s, deliveries %d", fh.agent(t), got)
	}
}

func TestAgentFallbackLeavesASendThatFailedAfterTheSwitchForTheUsersNextMessage(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.enabled.Store(false)
	limited := fh.limit(t)
	fh.target.mu.Lock()
	fh.target.sendErr = errors.New("connection reset before the prompt was accepted")
	fh.target.mu.Unlock()

	if fh.step() {
		t.Fatal("a send that failed after the switch was retried as a failed switch")
	}
	if got := fh.agent(t); got != domain.HarnessClaudeCode {
		t.Fatalf("session agent = %s, want the switch committed", got)
	}
	snapshot := fh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Turns) == 2 })
	failed := snapshot.Turns[len(snapshot.Turns)-1]
	if failed.State != domain.TurnStateFailed || !strings.Contains(failed.ProviderInputText, "Full unfinished request:\nfinish this task") {
		t.Fatalf("the unfinished request is not on the new agent as a failed message: %+v", failed)
	}

	fh.target.mu.Lock()
	fh.target.sendErr = nil
	fh.target.mu.Unlock()
	fh.afterBackoff()
	if got := fh.target.sentTexts(); len(got) != 0 {
		t.Fatalf("the handoff sent the request again on its own: %q", got)
	}
	if fh.autoResume(t, limited.ID) {
		t.Fatal("armed the reset resume although the request moved to another agent")
	}

	if _, err := fh.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "carry on", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("the user's next message was refused: %v", err)
	}
	if got := fh.target.sentTexts(); len(got) != 1 || !strings.Contains(got[0], "carry on") {
		t.Fatalf("the new agent received %q, want the user's next message", got)
	}
	fh.mu.Lock()
	defer fh.mu.Unlock()
	if !strings.Contains(fh.started.SystemPrompt, "finish this task") {
		t.Fatalf("the new agent was not given the unfinished request: %q", fh.started.SystemPrompt)
	}
}

func TestAgentFallbackGivenUpArmsTheResetResumeOnlyWithAccountHandoff(t *testing.T) {
	for _, accountHandoff := range []bool{true, false} {
		t.Run(fmt.Sprintf("account-handoff=%v", accountHandoff), func(t *testing.T) {
			fh := newFallbackHarness(t)
			fh.enabled.Store(accountHandoff)
			limited := fh.limit(t)
			fh.failStarts(errors.New("claude-agent-acp exited before initialize"))

			if !fh.step() || !fh.afterBackoff() {
				t.Fatal("a failed start was not reported for another pass")
			}
			if fh.autoResume(t, limited.ID) {
				t.Fatal("armed the reset resume while the switch is still being tried")
			}
			for range 2 {
				if fh.afterBackoff() {
					t.Fatal("still retrying after three passes")
				}
			}
			if got := fh.agent(t); got != domain.HarnessCodex {
				t.Fatalf("session agent = %s", got)
			}
			if got := fh.autoResume(t, limited.ID); got != accountHandoff {
				t.Fatalf("auto-resume = %v, want %v: only account handoff arms it", got, accountHandoff)
			}
		})
	}
}

func TestAgentFallbackClearedMidRetryArmsTheResetResume(t *testing.T) {
	fh := newFallbackHarness(t)
	limited := fh.limit(t)
	fh.failStarts(errors.New("claude-agent-acp exited before initialize"))
	if !fh.step() {
		t.Fatal("a failed switch was not reported for another try")
	}

	fh.fallback.Store([]domain.AgentHarness(nil))
	if fh.afterBackoff() {
		t.Fatal("the pass after the fallback was cleared failed")
	}
	if got := fh.agent(t); got != domain.HarnessCodex {
		t.Fatalf("session agent = %s", got)
	}
	if !fh.autoResume(t, limited.ID) {
		t.Fatal("clearing the fallback left the request with no reset resume")
	}
}

// manualResume presses Resume on Claude Code for the refused turn.
func (fh *fallbackHarness) manualResume(limited domain.ConversationTurn) (domain.ConversationTurn, error) {
	result, err := fh.svc.SwitchProviderAndSend(context.Background(), testSession,
		domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: uuid.NewString(), ResumeTurnID: limited.ID},
		ports.ChatUserMessage{Text: "Please carry on.", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman})
	return result.Turn, err
}

// requireSentOnce checks that the refused request reached the new agent once
// and that no second copy waits behind it.
func (fh *fallbackHarness) requireSentOnce(t *testing.T) {
	t.Helper()
	if got := fh.handedOver(t); got != 1 {
		t.Fatalf("unfinished request delivered %d times, want once", got)
	}
	snapshot := fh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Turns) >= 2 })
	if len(snapshot.Turns) != 2 {
		t.Fatalf("chat has %d turns, want the refused one and one resume: %+v", len(snapshot.Turns), snapshot.Turns)
	}
}

func TestAgentFallbackAndManualResumeSendARefusedRequestOnce(t *testing.T) {
	t.Run("fallback waits behind a manual resume whose turn stays open", func(t *testing.T) {
		fh := newFallbackHarness(t)
		fh.enabled.Store(false)
		limited := fh.limit(t)
		starting, release := make(chan struct{}), make(chan struct{})
		fh.mu.Lock()
		fh.onStart = sync.OnceFunc(func() {
			close(starting)
			<-release
		})
		fh.mu.Unlock()
		manual := make(chan error, 1)
		go func() { _, err := fh.manualResume(limited); manual <- err }()
		<-starting
		fallback := make(chan bool, 1)
		go func() { fallback <- fh.step() }()
		time.Sleep(200 * time.Millisecond) // let the fallback pick the refusal up and wait for the switch
		close(release)
		if err := <-manual; err != nil {
			t.Fatal(err)
		}
		if <-fallback {
			t.Fatal("the fallback failed instead of finding the request resumed")
		}
		fh.requireSentOnce(t)
	})
	t.Run("fallback and manual resume start together", func(t *testing.T) {
		fh := newFallbackHarness(t)
		fh.enabled.Store(false)
		limited := fh.limit(t)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); <-start; _, _ = fh.manualResume(limited) }()
		go func() { defer wg.Done(); <-start; fh.step() }()
		close(start)
		wg.Wait()
		fh.afterBackoff()
		fh.requireSentOnce(t)
	})
	t.Run("manual resume after the fallback", func(t *testing.T) {
		fh := newFallbackHarness(t)
		fh.enabled.Store(false)
		limited := fh.limit(t)
		if fh.step() {
			t.Fatal("the fallback switch failed")
		}
		turn, err := fh.manualResume(limited)
		if err != nil || turn.ID == "" || turn.ID == limited.ID {
			t.Fatalf("manual resume = turn %q, %v, want the turn the fallback sent", turn.ID, err)
		}
		fh.requireSentOnce(t)
	})
	t.Run("fallback finishes a manual switch that never sent", func(t *testing.T) {
		fh := newFallbackHarness(t)
		fh.enabled.Store(false)
		limited := fh.limit(t)
		fh.failSave.Store(true)
		if _, err := fh.manualResume(limited); err == nil || fh.agent(t) != domain.HarnessClaudeCode {
			t.Fatalf("manual resume = %v on %s, want a committed switch without its message", err, fh.agent(t))
		}
		if got := fh.target.sentTexts(); len(got) != 0 {
			t.Fatalf("sent %q before recovery", got)
		}
		fh.step()
		if _, err := fh.manualResume(limited); err != nil {
			t.Fatal(err)
		}
		fh.requireSentOnce(t)
	})
}

func TestAgentFallbackTriesTheListInOrderPastAgentsThatCannotTakeTheChat(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.enabled.Store(false)
	// The chat's own agent first, then one with no Chat driver here: both are
	// passed over for the next on the list.
	fh.fallback.Store([]domain.AgentHarness{domain.HarnessCodex, domain.HarnessOpenCode, domain.HarnessClaudeCode})
	fh.limit(t)

	if fh.step() {
		t.Fatal("the fallback switch failed")
	}
	if got := fh.agent(t); got != domain.HarnessClaudeCode {
		t.Fatalf("session agent = %s, want the first agent on the list that can take the chat", got)
	}
	if got := fh.handedOver(t); got != 1 {
		t.Fatalf("unfinished request delivered %d times, want once", got)
	}
}

func TestAgentFallbackDoesNotSwitchBackToAnAgentItJustLeftForItsLimit(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.enabled.Store(false)
	fh.fallback.Store([]domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex})
	fh.limit(t)
	if fh.step() || fh.agent(t) != domain.HarnessClaudeCode {
		t.Fatalf("the first fallback did not switch to Claude Code: %s", fh.agent(t))
	}
	if got := fh.handedOver(t); got != 1 {
		t.Fatalf("unfinished request delivered %d times, want once", got)
	}

	// Claude Code refuses the handed-over request for its own limit. Codex is
	// on the list too, but the chat just left it for its limit.
	refusal := "You've hit your usage limit. Please try again later."
	fh.target.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1001",
		TurnState: domain.TurnStateFailed, Err: errors.New(refusal),
		UsageLimitResetsAt: fh.now().Add(time.Hour)})
	fh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		last := s.Turns[len(s.Turns)-1]
		return last.State == domain.TurnStateFailed && last.UsageLimit != nil
	})
	fh.step()
	fh.afterBackoff()
	if got := fh.agent(t); got != domain.HarnessClaudeCode {
		t.Fatalf("session agent = %s, want it left on Claude Code rather than back on the limited Codex", got)
	}
}

func TestAgentFallbackReturnsToAnAgentOnceItsLimitReset(t *testing.T) {
	for _, tc := range []struct {
		name  string
		reset time.Duration
		wait  time.Duration
		want  domain.AgentHarness
	}{
		{name: "limit reset since", reset: time.Hour, wait: 2 * time.Hour, want: domain.HarnessCodex},
		{name: "limit still running", reset: 3 * time.Hour, wait: 2 * time.Hour, want: domain.HarnessClaudeCode},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fh := newFallbackHarness(t)
			fh.enabled.Store(false)
			fh.fallback.Store([]domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex})
			refusal := "You've hit your usage limit. Please try again later."
			failUsageLimitedTurnAt(t, fh.harness, refusal, fh.now().Add(tc.reset))
			if fh.step() || fh.agent(t) != domain.HarnessClaudeCode || fh.handedOver(t) != 1 {
				t.Fatalf("the first fallback did not move the request to Claude Code: %s", fh.agent(t))
			}
			fh.target.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1001", TurnState: domain.TurnStateCompleted})
			fh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return s.Turns[len(s.Turns)-1].State == domain.TurnStateCompleted
			})

			fh.advance(tc.wait)
			fresh, err := fh.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "a new request", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman})
			if err != nil {
				t.Fatal(err)
			}
			fh.target.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: fresh.ProviderTurnID,
				TurnState: domain.TurnStateFailed, Err: errors.New(refusal), UsageLimitResetsAt: fh.now().Add(5 * time.Hour)})
			fh.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return s.Turns[len(s.Turns)-1].UsageLimit != nil
			})
			if fh.step() {
				t.Fatal("the handoff pass failed")
			}
			if got := fh.agent(t); got != tc.want {
				t.Fatalf("session agent = %s, want %s", got, tc.want)
			}
			if tc.want != domain.HarnessCodex {
				return
			}
			if got := fh.returned.sentTexts(); len(got) != 1 || !strings.Contains(got[0], "Full unfinished request:\na new request") {
				t.Fatalf("Codex received %q, want the new request once", got)
			}
		})
	}
}

func TestAgentFallbackNeverLoosensPermissions(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.enabled.Store(false)
	fh.piModes = []ports.PermissionMode{ports.PermissionModeBypassPermissions}
	fh.fallback.Store([]domain.AgentHarness{domain.HarnessPi, domain.HarnessClaudeCode})
	fh.limit(t)

	if fh.step() {
		t.Fatal("the fallback switch failed")
	}
	if fh.piStarts != 0 {
		t.Fatal("started an agent that only runs with permissions bypassed in a chat that asks")
	}
	if got := fh.agent(t); got != domain.HarnessClaudeCode || fh.handedOver(t) != 1 {
		t.Fatalf("session agent = %s, want the next agent on the list", got)
	}
}

func TestAgentFallbackTriesTheNextAgentWhenOneFailsToStart(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.enabled.Store(false)
	fh.piErr = errors.New("pi exited before initialize")
	fh.fallback.Store([]domain.AgentHarness{domain.HarnessPi, domain.HarnessClaudeCode})
	fh.limit(t)

	if fh.step() {
		t.Fatal("one agent that failed to start held up the list")
	}
	if got := fh.agent(t); fh.piStarts != 1 || got != domain.HarnessClaudeCode || fh.handedOver(t) != 1 {
		t.Fatalf("after one pass: agent %s, %d Pi starts, want Claude Code after one", got, fh.piStarts)
	}
}

func TestAgentFallbackLeavesChatsRefusedBeforeTheListChanged(t *testing.T) {
	for _, accountHandoff := range []bool{true, false} {
		t.Run(fmt.Sprintf("account-handoff=%v", accountHandoff), func(t *testing.T) {
			fh := newFallbackHarness(t)
			fh.enabled.Store(accountHandoff)
			fh.limit(t)
			fh.advance(time.Second)
			fh.changed = fh.now()
			if fh.step() || fh.agent(t) != domain.HarnessCodex {
				t.Fatalf("saving the list moved a chat that had already stopped: %s", fh.agent(t))
			}

			fh.advance(time.Second)
			fh.limit(t)
			if fh.step() || fh.agent(t) != domain.HarnessClaudeCode {
				t.Fatalf("a refusal after the list changed did not fall back: %s", fh.agent(t))
			}
		})
	}
}

func TestAgentFallbackRunsWhenTheAccountMoveFails(t *testing.T) {
	fh := newFallbackHarness(t)
	fh.accounts.target = handoffTarget
	limited := fh.limit(t)
	fh.tick(t)
	if len(fh.mover.moves()) != 1 || fh.agent(t) != domain.HarnessCodex {
		t.Fatalf("moves = %+v on %s, want the account tried first", fh.mover.moves(), fh.agent(t))
	}
	fh.mover.finish(t, domain.SessionInterfaceTransitionFailed)
	fh.tick(t)
	if got := fh.agent(t); got != domain.HarnessClaudeCode || fh.handedOver(t) != 1 {
		t.Fatalf("session agent = %s, want the fallback after a failed move", got)
	}
	if fh.autoResume(t, limited.ID) {
		t.Fatal("armed the reset resume although the request moved to another agent")
	}
}
