package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type hibernationConversation struct {
	*fakeConversation
	calls             atomic.Int32
	hostStops         atomic.Int32
	sessionReads      atomic.Int32
	started           chan struct{}
	release           <-chan struct{}
	onEligibilityRead func()
	keepOpen          bool
	markerErr         error
	rejectMarker      bool
	shutdownErr       error
	hostShutdownErr   error
	backgroundRunning bool
	idleTimeout       time.Duration
	backgroundErr     error
	backgroundChecks  atomic.Int32
	onBackgroundCheck func(context.Context)
	// afterNextRead runs once, after the next session read and before that
	// read's (now possibly stale) record is returned.
	afterNextRead atomic.Pointer[func()]
}

type hibernationSessionStore struct {
	*store.Store
	conversation *hibernationConversation
}

func (s *hibernationSessionStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	s.conversation.sessionReads.Add(1)
	rec, found, err := s.Store.GetSession(ctx, id)
	if hook := s.conversation.afterNextRead.Swap(nil); hook != nil {
		(*hook)()
	}
	return rec, found, err
}

func (s *hibernationSessionStore) SetSessionHibernated(ctx context.Context, id domain.SessionID, revision int64, at *time.Time) (bool, error) {
	if at != nil && (s.conversation.markerErr != nil || s.conversation.rejectMarker) {
		return false, s.conversation.markerErr
	}
	return s.Store.SetSessionHibernated(ctx, id, revision, at)
}

func (s *hibernationSessionStore) LatestVisibleUserTurnSettled(ctx context.Context, conversationID string, sessionID domain.SessionID) (bool, error) {
	settled, err := s.Store.LatestVisibleUserTurnSettled(ctx, conversationID, sessionID)
	if err == nil && s.conversation.onEligibilityRead != nil {
		s.conversation.onEligibilityRead()
	}
	return settled, err
}

func (c *hibernationConversation) IdleTimeout() time.Duration { return c.idleTimeout }

func TestProviderIdleTimeoutKeepsBusyChatAlive(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	rec.Activity.LastActivityAt = h.now().Add(-119 * time.Second)
	if err = h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	conv.idleTimeout = 2 * time.Minute
	if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || stopped || conv.backgroundChecks.Load() != 0 {
		t.Fatalf("early release: %v %v", stopped, err)
	}
	h.advance(time.Second)
	conv.backgroundRunning = true
	if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || stopped || conv.backgroundChecks.Load() != 1 {
		t.Fatalf("busy release: %v %v", stopped, err)
	}
	conv.backgroundRunning = false
	if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || !stopped {
		t.Fatalf("idle release: %v %v", stopped, err)
	}
}

func (c *hibernationConversation) CanHibernate(ctx context.Context) (bool, error) {
	c.backgroundChecks.Add(1)
	if c.onBackgroundCheck != nil {
		c.onBackgroundCheck(ctx)
	}
	return !c.backgroundRunning, c.backgroundErr
}

func (c *hibernationConversation) Hibernate() error {
	c.calls.Add(1)
	if c.shutdownErr != nil {
		return c.shutdownErr
	}
	if c.started != nil {
		close(c.started)
	}
	if c.release != nil {
		<-c.release
	}
	if c.keepOpen {
		return nil
	}
	return c.Close()
}

func (c *hibernationConversation) SetTitle(context.Context, string) error { return nil }

func (c *hibernationConversation) Compact(context.Context) (ports.ChatCompactionResult, error) {
	return ports.ChatCompactionResult{}, nil
}

func settledHibernationHarness(t *testing.T, state domain.TurnState, gate ...func() bool) (*harness, *hibernationConversation) {
	t.Helper()
	enabled := func() bool { return true }
	if len(gate) != 0 {
		enabled = gate[0]
	}
	return hibernationHarnessWith(t, state, func(opts *chatsvc.Options) { opts.HibernationEnabled = enabled })
}

func hibernationHarnessWith(t *testing.T, state domain.TurnState, configure func(*chatsvc.Options), imports ...*domain.SessionImportSource) (*harness, *hibernationConversation) {
	t.Helper()
	conv := &hibernationConversation{fakeConversation: newFakeConversation()}
	st := openStore(t, imports...)
	h := &harness{st: st, conv: conv.fakeConversation, activity: &recordingActivity{}, clock: time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)}
	var nextID atomic.Int32
	opts := chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: &hibernationSessionStore{Store: st, conversation: conv},
		Drivers:  fakeRegistry{driver: fakeDriver{conv: conv}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return fmt.Sprintf("hibernate-%d", nextID.Add(1)) },
		StopProviderHost: func(context.Context, domain.SessionID) error {
			conv.hostStops.Add(1)
			if conv.hostShutdownErr != nil {
				return conv.hostShutdownErr
			}
			return conv.Close()
		},
	}
	configure(&opts)
	h.svc = chatsvc.New(opts)
	ctx := context.Background()
	ctrl, err := h.svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	h.ctrl = ctrl
	t.Cleanup(func() { _ = h.svc.Stop(context.Background(), testSession) })
	if state != "" {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "do work", ClientMessageID: "hibernate-1"}); err != nil {
			t.Fatal(err)
		}
		conv.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: state},
		)
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == state
		})
		// The durable receipt precedes the projector releasing its dispatch lock.
		if err := h.svc.DrainQueued(ctx, testSession); err != nil {
			t.Fatal(err)
		}
	}
	rec, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("get session = %v, %v", found, err)
	}
	rec.Kind = domain.KindWorker
	// Back-date the activity rather than moving the clock: tests that parse a
	// usage-limit reset time rely on the harness clock staying where it started.
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: h.now().Add(-chatsvc.IdleBeforeHibernate)}
	rec.Metadata.ProviderConversationID = conv.ProviderConversationID()
	if err := h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	return h, conv
}

func TestHibernationGateKeepsCompletedIdleProviderWarmUntilEnabled(t *testing.T) {
	var enabled atomic.Bool
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted, enabled.Load)
	var eligibilityReads atomic.Int32
	conv.onEligibilityRead = func() { eligibilityReads.Add(1) }
	ctx := context.Background()
	if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || stopped || conv.calls.Load() != 0 || !h.svc.HasLiveChatController(testSession) {
		t.Fatalf("disabled hibernation: stopped=%v err=%v calls=%d live=%v", stopped, err, conv.calls.Load(), h.svc.HasLiveChatController(testSession))
	}
	if got := eligibilityReads.Load(); got != 0 {
		t.Fatalf("disabled hibernation read %d turn outcomes, want 0", got)
	}
	if got := conv.backgroundChecks.Load(); got != 0 {
		t.Fatalf("disabled hibernation checked provider background work %d times", got)
	}
	enabled.Store(true)
	if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || !stopped || conv.calls.Load() != 1 {
		t.Fatalf("enabled hibernation: stopped=%v err=%v calls=%d", stopped, err, conv.calls.Load())
	}
	if got := eligibilityReads.Load(); got != 1 {
		t.Fatalf("enabled hibernation read %d turn outcomes, want 1", got)
	}
}

func TestHibernateChatKeepsOrchestratorAwake(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	rec, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("get orchestrator = %v, %v", found, err)
	}
	rec.Kind = domain.KindOrchestrator
	if err := h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || slept || conv.calls.Load() != 0 || !h.svc.HasLiveChatController(testSession) {
		t.Fatalf("orchestrator hibernation: slept=%v err=%v stops=%d live=%v", slept, err, conv.calls.Load(), h.svc.HasLiveChatController(testSession))
	}
	if got := conv.backgroundChecks.Load(); got != 0 {
		t.Fatalf("orchestrator background inventory calls = %d, want 0", got)
	}
	rec, _, err = h.st.GetSession(ctx, testSession)
	if err != nil || rec.HibernatedAt != nil {
		t.Fatalf("orchestrator shutdown intent: at=%v err=%v", rec.HibernatedAt, err)
	}
}

func TestHibernateChatKeepsBackgroundWorkAlive(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprintf("inventory_error=%v", fail), func(t *testing.T) {
			h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
			conv.backgroundRunning = !fail
			if fail {
				conv.backgroundErr = errors.New("background inventory unavailable")
			}
			ctx := context.Background()
			stopped, err := h.svc.HibernateChat(ctx, testSession)
			if stopped || !errors.Is(err, conv.backgroundErr) || conv.calls.Load() != 0 || !h.svc.HasLiveChatController(testSession) {
				t.Fatalf("background work: stopped=%v err=%v calls=%d live=%v", stopped, err, conv.calls.Load(), h.svc.HasLiveChatController(testSession))
			}
			rec, _, err := h.st.GetSession(ctx, testSession)
			if err != nil || rec.HibernatedAt != nil {
				t.Fatalf("background work recorded shutdown intent: at=%v err=%v", rec.HibernatedAt, err)
			}
			conv.backgroundRunning, conv.backgroundErr = false, nil
			if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || !stopped || conv.calls.Load() != 1 {
				t.Fatalf("background work ended: stopped=%v err=%v calls=%d", stopped, err, conv.calls.Load())
			}
		})
	}
}

func TestChatViewLeaveStartsGracePeriod(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if err := h.svc.SetChatView(ctx, testSession, "viewer", true); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SetChatView(ctx, testSession, "viewer", false); err != nil {
		t.Fatal(err)
	}
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || slept || conv.calls.Load() != 0 {
		t.Fatalf("left Chat without grace: slept=%v err=%v stops=%d", slept, err, conv.calls.Load())
	}
	h.advance(29 * time.Second)
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || slept {
		t.Fatalf("slept before 30-second grace: slept=%v err=%v", slept, err)
	}
	h.advance(time.Second)
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
		t.Fatalf("did not sleep after grace: slept=%v err=%v", slept, err)
	}
}

func TestKillDoesNotWaitForProviderSend(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	started, release := make(chan struct{}), make(chan struct{})
	conv.onSend = func(string) { close(started); <-release }
	sent := make(chan error, 1)
	go func() {
		_, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "stuck", ClientMessageID: "stuck-send"})
		sent <- err
	}()
	<-started
	stopped := make(chan error, 1)
	go func() { stopped <- h.svc.Stop(context.Background(), testSession) }()
	select {
	case err := <-stopped:
		close(release)
		<-sent
		if err != nil {
			t.Fatalf("Kill during a provider call: %v", err)
		}
	case <-time.After(10 * time.Second):
		close(release)
		<-sent
		t.Fatal("Kill waited for the provider call")
	}
}

func TestHoldSendsDeliversOnceControllerStarts(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Reader: fullSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation()}},
		Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString})
	t.Cleanup(func() { _ = svc.Stop(ctx, testSession) })
	release := svc.HoldSends(testSession)
	sent := make(chan error, 1)
	go func() {
		_, err := svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "early", ClientMessageID: "early-send"})
		sent <- err
	}()
	select {
	case err := <-sent:
		t.Fatalf("held message returned early: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	if _, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	release()
	if err := <-sent; err != nil {
		t.Fatalf("held message: %v", err)
	}
}

func TestHibernateMarkerFailureKeepsProviderAlive(t *testing.T) {
	for _, conflict := range []bool{false, true} {
		t.Run(fmt.Sprint(conflict), func(t *testing.T) {
			h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
			conv.rejectMarker = conflict
			if !conflict {
				conv.markerErr = errors.New("database write failed")
			}
			_, _ = h.svc.HibernateChat(context.Background(), testSession)
			if conv.calls.Load() != 0 || !h.svc.HasLiveChatController(testSession) {
				t.Fatalf("provider stopped without a durable sleep marker: stops=%d live=%v", conv.calls.Load(), h.svc.HasLiveChatController(testSession))
			}
		})
	}
}

func TestHibernationGateRechecksAfterEligibilityRead(t *testing.T) {
	var enabled atomic.Bool
	enabled.Store(true)
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted, enabled.Load)
	conv.onEligibilityRead = func() { enabled.Store(false) }
	stopped, err := h.svc.HibernateChat(context.Background(), testSession)
	if err != nil || stopped || conv.calls.Load() != 0 || !h.svc.HasLiveChatController(testSession) {
		t.Fatalf("hibernation disabled during eligibility read: stopped=%v err=%v calls=%d live=%v", stopped, err, conv.calls.Load(), h.svc.HasLiveChatController(testSession))
	}
}

func TestHibernateChatKeepsCompletedIdleSessionResumable(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	hibernated, err := h.svc.HibernateChat(ctx, testSession)
	if err != nil || !hibernated {
		rec, _, _ := h.st.GetSession(ctx, testSession)
		t.Fatalf("HibernateChat = %v, %v; controller=%q activity=%q nativeID=%q", hibernated, err,
			h.ctrl.State(), rec.Activity.State, rec.Metadata.ProviderConversationID)
	}
	rec, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found || rec.HibernatedAt == nil || rec.Activity.State != domain.ActivityIdle || rec.IsTerminated {
		t.Fatalf("hibernated record = %+v, %v, %v", rec, found, err)
	}
	if conv.calls.Load() != 1 {
		t.Fatalf("provider hibernations = %d, want 1", conv.calls.Load())
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil || snapshot.Controller != ports.ChatControllerHibernated {
		t.Fatalf("cold snapshot controller = %q, %v", snapshot.Controller, err)
	}
}

func TestChatViewKeepsCompletedSessionWarmUntilReleasedOrExpired(t *testing.T) {
	t.Run("released", func(t *testing.T) {
		h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
		ctx := context.Background()
		if err := h.svc.SetChatView(ctx, testSession, "viewer-1", true); err != nil {
			t.Fatal(err)
		}
		if err := h.svc.SetChatView(ctx, testSession, "viewer-2", true); err != nil {
			t.Fatal(err)
		}
		if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || hibernated {
			t.Fatalf("hibernate viewed chat = %v, %v", hibernated, err)
		}
		if err := h.svc.SetChatView(ctx, testSession, "viewer-1", false); err != nil || conv.calls.Load() != 0 {
			t.Fatalf("release view = %v; provider hibernations = %d", err, conv.calls.Load())
		}
		if err := h.svc.SetChatView(ctx, testSession, "viewer-2", false); err != nil || conv.calls.Load() != 0 {
			t.Fatalf("release final view = %v; provider hibernations = %d", err, conv.calls.Load())
		}
		if err := h.svc.SetChatView(ctx, testSession, "viewer-1", false); err != nil {
			t.Fatalf("repeat release = %v", err)
		}
		h.advance(30 * time.Second)
		if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
			t.Fatalf("hibernate after view-close grace = %v, %v", slept, err)
		}
	})
	t.Run("expired", func(t *testing.T) {
		h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
		ctx := context.Background()
		if err := h.svc.SetChatView(ctx, testSession, "viewer-1", true); err != nil {
			t.Fatal(err)
		}
		h.advance(91 * time.Second)
		if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
			t.Fatalf("hibernate after expired lease = %v, %v", hibernated, err)
		}
	})
}

func TestChatViewRenewalDoesNotRetryFailedWake(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}
	wakeErr := errors.New("provider temporarily unavailable")
	var calls atomic.Int32
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		calls.Add(1)
		return wakeErr
	})
	if err := h.svc.SetChatView(ctx, testSession, "viewer-1", true); !errors.Is(err, wakeErr) {
		t.Fatalf("initial wake = %v, want %v", err, wakeErr)
	}
	if err := h.svc.SetChatView(ctx, testSession, "viewer-1", true); err != nil {
		t.Fatalf("view renewal = %v, want nil", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("wake calls after renewal = %d, want 1", calls.Load())
	}
	if err := h.svc.SetChatView(ctx, testSession, "viewer-1", false); err != nil {
		t.Fatalf("close view = %v", err)
	}
	if err := h.svc.SetChatView(ctx, testSession, "viewer-1", true); !errors.Is(err, wakeErr) {
		t.Fatalf("reopened view wake = %v, want %v", err, wakeErr)
	}
	if calls.Load() != 2 {
		t.Fatalf("wake calls after reopen = %d, want 2", calls.Load())
	}
}

func TestConcurrentFailedWakeSharesAttemptWithoutReadingStaleMarker(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
		t.Fatalf("hibernate = %v, %v", slept, err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	wakeErr := errors.New("resume failed")
	var calls atomic.Int32
	h.svc.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		calls.Add(1)
		close(started)
		<-release
		rec, _, err := h.st.GetSession(ctx, id)
		if err != nil {
			return err
		}
		if applied, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil); err != nil || !applied {
			return fmt.Errorf("clear failed wake marker: applied=%v: %w", applied, err)
		}
		return wakeErr
	})
	results := make(chan error, 2)
	go func() { results <- h.svc.SetChatView(ctx, testSession, "view-1", true) }()
	<-started
	conv.sessionReads.Store(0)
	go func() { results <- h.svc.SetChatView(ctx, testSession, "view-2", true) }()
	deadline := time.Now().Add(2 * time.Second)
	for conv.sessionReads.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(30 * time.Millisecond)
	reads := conv.sessionReads.Load()
	close(release)
	for range 2 {
		if err := <-results; !errors.Is(err, wakeErr) {
			t.Fatalf("shared wake = %v", err)
		}
	}
	if reads != 1 || calls.Load() != 1 {
		t.Fatalf("joined wake reads=%d attempts=%d; want one view read and one shared attempt", reads, calls.Load())
	}
}

func TestOpeningViewDoesNotResumeExplicitlyStoppedAgent(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	var wakeCalls atomic.Int32
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakeCalls.Add(1)
		return nil
	})
	if err := h.svc.SetChatView(ctx, testSession, "viewer-1", true); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "do not restart"}); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("Send after stop = %v, want no controller", err)
	}
	if _, err := h.svc.RelayChatTurnWithID(ctx, testSession, "do not restart", "stopped-relay"); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("Relay after stop = %v, want no controller", err)
	}
	if _, err := h.svc.SetTitle(ctx, testSession, "do not restart"); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("SetTitle after stop = %v, want no controller", err)
	}
	if got := wakeCalls.Load(); got != 0 {
		t.Fatalf("opening an exited agent triggered %d native wakes", got)
	}
}

func TestStopClearsHibernationEvenWhenHostStopFails(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
		t.Fatalf("HibernateChat = %v, %v", slept, err)
	}
	hostErr := errors.New("host stop failed")
	svc := chatsvc.New(chatsvc.Options{
		Sessions:         h.st,
		StopProviderHost: func(context.Context, domain.SessionID) error { return hostErr },
	})
	if err := svc.Stop(ctx, testSession); !errors.Is(err, hostErr) {
		t.Fatalf("Stop = %v, want host error", err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil || rec.HibernatedAt != nil {
		t.Fatalf("marker after failed stop = %v, err=%v", rec.HibernatedAt, err)
	}
}

func TestOpeningViewWakesNativeConversation(t *testing.T) {
	h, old := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}
	resumed := newFakeConversation()
	var resumeConfig ports.ChatResumeConfig
	wakeService := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers:  fakeRegistry{driver: fakeDriver{conv: resumed, resumeCfg: &resumeConfig}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return "view-wake" },
	})
	t.Cleanup(func() { _ = wakeService.Stop(context.Background(), testSession) })
	wakeService.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		rec, found, err := h.st.GetSession(ctx, id)
		if err != nil || !found || rec.HibernatedAt == nil {
			return fmt.Errorf("read hibernated session: found=%v marker=%v err=%w", found, rec.HibernatedAt, err)
		}
		cleared, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil)
		if err != nil || !cleared {
			return fmt.Errorf("clear hibernation: applied=%v err=%w", cleared, err)
		}
		_, err = wakeService.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: rec.Metadata.ProviderConversationID,
		})
		return err
	})
	if err := wakeService.SetChatView(ctx, testSession, "viewer-1", true); err != nil {
		t.Fatal(err)
	}
	if resumeConfig.ProviderConversationID != old.ProviderConversationID() || !wakeService.HasLiveChatController(testSession) {
		t.Fatalf("native wake = %q, live=%v", resumeConfig.ProviderConversationID, wakeService.HasLiveChatController(testSession))
	}
}

func TestOpeningViewDoesNotReportStoppedDuringNativeWake(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}
	wakeService := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Log: slog.New(slog.DiscardHandler), Now: h.now,
	})
	started := make(chan struct{})
	release := make(chan struct{})
	wakeService.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		rec, found, err := h.st.GetSession(ctx, id)
		if err != nil || !found || rec.HibernatedAt == nil {
			return fmt.Errorf("read sleeping session: found=%v err=%w", found, err)
		}
		if cleared, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil); err != nil || !cleared {
			return fmt.Errorf("clear sleeping marker: cleared=%v err=%w", cleared, err)
		}
		close(started)
		<-release
		return errors.New("provider unavailable")
	})
	result := make(chan error, 1)
	go func() { result <- wakeService.SetChatView(ctx, testSession, "viewer-1", true) }()
	select {
	case <-started:
	case err := <-result:
		t.Fatalf("wake returned before native startup: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("native wake did not start")
	}
	snapshot, err := wakeService.Snapshot(ctx, testSession)
	close(release)
	if err != nil || snapshot.Controller != ports.ChatControllerHibernated {
		t.Fatalf("snapshot during native wake = %q, %v", snapshot.Controller, err)
	}
	if err := <-result; err == nil {
		t.Fatal("wake unexpectedly succeeded")
	}
}

func TestOpeningViewWaitsForHibernationThenWakes(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	conv.started = make(chan struct{})
	release := make(chan struct{})
	conv.release = release
	hibernated := make(chan error, 1)
	go func() {
		_, err := h.svc.HibernateChat(ctx, testSession)
		hibernated <- err
	}()
	<-conv.started
	// A concurrent opportunistic sweep must skip the occupied gate, not block
	// explicit Exit/Kill behind a hibernation operation waiting on provider I/O.
	probeCtx, cancel := context.WithTimeout(ctx, 30*time.Millisecond)
	defer cancel()
	if slept, err := h.svc.HibernateChat(probeCtx, testSession); slept || err != nil {
		t.Fatalf("concurrent hibernation = %v, %v, want skipped", slept, err)
	}
	wakeCalled := make(chan struct{}, 1)
	h.svc.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		rec, found, err := h.st.GetSession(ctx, id)
		if err != nil || !found || rec.HibernatedAt == nil {
			return fmt.Errorf("wake saw unfinished hibernation: found=%v marker=%v err=%w", found, rec.HibernatedAt, err)
		}
		wakeCalled <- struct{}{}
		return errors.New("wake reached native provider")
	})
	viewResult := make(chan error, 1)
	go func() { viewResult <- h.svc.SetChatView(ctx, testSession, "viewer-1", true) }()
	select {
	case err := <-viewResult:
		t.Fatalf("view opened before hibernation finished: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	if err := <-hibernated; err != nil {
		t.Fatal(err)
	}
	if err := <-viewResult; err == nil {
		t.Fatal("opening view did not invoke native wake")
	}
	select {
	case <-wakeCalled:
	default:
		t.Fatal("native wake did not observe durable hibernation marker")
	}
}

func TestHibernatedCatalogReadsDoNotWakeProvider(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("HibernateChat = %v, %v", hibernated, err)
	}
	var wakeCalls atomic.Int32
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakeCalls.Add(1)
		return nil
	})
	if _, _, err := h.svc.Models(ctx, testSession); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("Models error = %v, want no controller", err)
	}
	if _, err := h.svc.ConfigOptions(ctx, testSession); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("ConfigOptions error = %v, want no controller", err)
	}
	rec, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found || rec.HibernatedAt == nil || wakeCalls.Load() != 0 {
		t.Fatalf("passive reads woke provider: session=%+v found=%v readsErr=%v wakeCalls=%d", rec, found, err, wakeCalls.Load())
	}
}

func TestRelayChatTurnWithIDWakesHibernatedSession(t *testing.T) {
	h, old := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("HibernateChat = %v, %v", hibernated, err)
	}

	resumed := newFakeConversation()
	resumed.turnSeq = 1 // Native resume must continue the original turn sequence.
	var resumeConfig ports.ChatResumeConfig
	var nextID atomic.Int32
	wakeService := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers:  fakeRegistry{driver: fakeDriver{conv: resumed, resumeCfg: &resumeConfig}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return fmt.Sprintf("relay-wake-%d", nextID.Add(1)) },
	})
	t.Cleanup(func() { _ = wakeService.Stop(context.Background(), testSession) })
	releaseWake := make(chan struct{})
	wakeService.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		select {
		case <-releaseWake:
		case <-ctx.Done():
			return ctx.Err()
		}
		rec, found, err := h.st.GetSession(ctx, id)
		if err != nil || !found || rec.HibernatedAt == nil {
			return fmt.Errorf("read hibernated session: found=%v, marker=%v, err=%w", found, rec.HibernatedAt, err)
		}
		cleared, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil)
		if err != nil || !cleared {
			return fmt.Errorf("clear hibernation: applied=%v, err=%w", cleared, err)
		}
		_, err = wakeService.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: rec.Metadata.ProviderConversationID,
		})
		return err
	})

	// The relay returns while the wake is still blocked: a caller holding the
	// session's input lease must not wait on the resume that needs it drained.
	turnID, err := wakeService.RelayChatTurnWithID(ctx, testSession, "CI failed; fix it", "ci-nudge-1")
	if err != nil || turnID == "" {
		t.Fatalf("RelayChatTurnWithID = %q, %v", turnID, err)
	}
	if got := resumed.sentTexts(); len(got) != 0 {
		t.Fatalf("relay reached the provider before the wake finished: %v", got)
	}
	close(releaseWake)
	deadline := time.Now().Add(2 * time.Second)
	for len(resumed.sentTexts()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if resumeConfig.ProviderConversationID != old.ProviderConversationID() {
		t.Fatalf("native resume id = %q, want %q", resumeConfig.ProviderConversationID, old.ProviderConversationID())
	}
	messages := resumed.sentMessages()
	if len(messages) != 1 || messages[0].Text != "CI failed; fix it" ||
		messages[0].ClientMessageID != "ci-nudge-1" || messages[0].Origin != domain.MessageOriginAutomation {
		t.Fatalf("resumed provider messages = %+v", messages)
	}
	rec, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found || rec.HibernatedAt != nil {
		t.Fatalf("session after relay wake: found=%v, marker=%v, err=%v", found, rec.HibernatedAt, err)
	}
}

// A relay that read the session just before hibernation recorded its marker
// waits on the controller gate, then finds the session asleep. It must queue
// and return rather than wake inline: its caller may hold the session's input
// lease, which the resume waits to drain.
func TestRelayRacingHibernationQueuesInsteadOfWakingInline(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	stopping, releaseStop := make(chan struct{}), make(chan struct{})
	conv.started, conv.release = stopping, releaseStop
	wakeEntered, releaseWake := make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { close(releaseWake) })
	h.svc.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error {
		close(wakeEntered)
		select {
		case <-releaseWake:
			return errors.New("test finished")
		case <-ctx.Done():
			return ctx.Err()
		}
	})

	// The relay's first session read returns the pre-marker record; hibernation
	// then takes the gate, writes the marker and blocks stopping the provider.
	hibernated := make(chan error, 1)
	startHibernation := func() {
		go func() {
			slept, err := h.svc.HibernateChat(ctx, testSession)
			if err == nil && !slept {
				err = errors.New("hibernation declined")
			}
			hibernated <- err
		}()
		<-stopping
	}
	conv.afterNextRead.Store(&startHibernation)
	type relayResult struct {
		turnID string
		err    error
	}
	relayed := make(chan relayResult, 1)
	go func() {
		turnID, err := h.svc.RelayChatTurnWithID(ctx, testSession, "CI failed; fix it", "ci-race-1")
		relayed <- relayResult{turnID, err}
	}()
	select {
	case <-stopping:
	case <-time.After(2 * time.Second):
		t.Fatal("hibernation did not start during the relay's read")
	}
	close(releaseStop)
	if err := <-hibernated; err != nil {
		t.Fatalf("HibernateChat: %v", err)
	}

	select {
	case got := <-relayed:
		if got.err != nil || got.turnID == "" {
			t.Fatalf("RelayChatTurnWithID = %q, %v", got.turnID, got.err)
		}
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			for _, turn := range s.Turns {
				if turn.ID == got.turnID {
					return turn.State == domain.TurnStateQueued
				}
			}
			return false
		})
	case <-time.After(2 * time.Second):
		t.Fatal("relay waited on the wake instead of queueing")
	}
	select {
	case <-wakeEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("background wake did not start")
	}
}

func TestSendWhileHibernatedReturnsBeforeWakeAndDrainsQueue(t *testing.T) {
	testSendWhileHibernatedReturnsBeforeWakeAndDrainsQueue(t, false, false)
}

func TestSendSurvivesCancelledViewWake(t *testing.T) {
	testSendWhileHibernatedReturnsBeforeWakeAndDrainsQueue(t, true, false)
}

func TestSendAfterRecoveredHibernationDrainsQueueOnce(t *testing.T) {
	testSendWhileHibernatedReturnsBeforeWakeAndDrainsQueue(t, false, true)
}

func testSendWhileHibernatedReturnsBeforeWakeAndDrainsQueue(t *testing.T, cancelView, failedShutdown bool) {
	h, old := settledHibernationHarness(t, domain.TurnStateCompleted)
	if failedShutdown {
		old.shutdownErr = errors.New("shutdown acknowledgement lost")
	}
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}

	resumed := newFakeConversation()
	resumed.turnSeq = 1
	var resumeConfig ports.ChatResumeConfig
	wakeService := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers:  fakeRegistry{driver: fakeDriver{conv: resumed, resumeCfg: &resumeConfig}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return "background-wake" },
	})
	t.Cleanup(func() { _ = wakeService.Stop(context.Background(), testSession) })
	wakeEntered := make(chan struct{})
	releaseWake := make(chan struct{})
	wakeService.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		close(wakeEntered)
		select {
		case <-releaseWake:
		case <-ctx.Done():
			return ctx.Err()
		}
		rec, found, err := h.st.GetSession(ctx, id)
		if err != nil || !found || rec.HibernatedAt == nil {
			return fmt.Errorf("read hibernated session: found=%v marker=%v err=%w", found, rec.HibernatedAt, err)
		}
		cleared, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil)
		if err != nil || !cleared {
			return fmt.Errorf("clear hibernation: applied=%v err=%w", cleared, err)
		}
		_, err = wakeService.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: old.ProviderConversationID(),
		})
		return err
	})

	if cancelView {
		viewCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		go func() { _ = wakeService.SetChatView(viewCtx, testSession, "cancelled-view", true) }()
		select {
		case <-wakeEntered:
		case <-time.After(time.Second):
			t.Fatal("view wake did not start")
		}
		cancel()
	}
	started := time.Now()
	turn, err := wakeService.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "send while cold", ClientMessageID: "cold-send-1",
	})
	if err != nil || turn.State != domain.TurnStateQueued || time.Since(started) > 250*time.Millisecond {
		t.Fatalf("cold send = %+v, %v; elapsed=%s", turn, err, time.Since(started))
	}
	select {
	case <-wakeEntered:
	case <-time.After(time.Second):
		t.Fatal("background wake did not start")
	}
	if got := resumed.sentTexts(); len(got) != 0 {
		t.Fatalf("message reached provider before wake completed: %v", got)
	}
	close(releaseWake)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if got := resumed.sentTexts(); len(got) == 1 && got[0] == "send while cold" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("background queue was not drained: %v", resumed.sentTexts())
}

func TestFailedBackgroundWakeSettlesAllQueuedMessagesOnce(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}
	wakeErr := errors.New("provider conversation is unavailable")
	var wakeCalls atomic.Int32
	wakeStarted := make(chan struct{}, 2)
	releaseWake := make(chan struct{})
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakeCalls.Add(1)
		wakeStarted <- struct{}{}
		<-releaseWake
		return wakeErr
	})
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "first cold message", ClientMessageID: "cold-fail-0",
	})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("first cold send = %+v, %v", turn, err)
	}
	select {
	case <-wakeStarted:
	case <-time.After(time.Second):
		t.Fatal("background wake did not start")
	}
	turn, err = h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "second cold message", ClientMessageID: "cold-fail-1",
	})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("second cold send = %+v, %v", turn, err)
	}
	close(releaseWake)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		snapshot, err := h.svc.Snapshot(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		if len(snapshot.Turns) >= 3 && snapshot.Turns[len(snapshot.Turns)-2].State == domain.TurnStateFailed && snapshot.Turns[len(snapshot.Turns)-1].State == domain.TurnStateFailed {
			if wakeCalls.Load() != 1 {
				t.Fatalf("wake attempts = %d, want one shared attempt", wakeCalls.Load())
			}
			if snapshot.Turns[len(snapshot.Turns)-2].ErrorMessage == "" || snapshot.Turns[len(snapshot.Turns)-1].ErrorMessage == "" {
				t.Fatal("failed cold turns did not retain an error")
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("queued turns were not settled after wake failure; wake attempts=%d", wakeCalls.Load())
}

// A launch-change restart is not something the user asked for, so a failed
// start keeps what they queued for the chat's next start.
func TestFailedWakeAfterLaunchChangeKeepsQueuedMessages(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	wakeStarted := make(chan struct{}, 2)
	releaseWake := make(chan struct{})
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		wakeStarted <- struct{}{}
		<-releaseWake
		return errors.New("provider conversation is unavailable")
	})
	if stopped, err := h.svc.RestartForLaunchChange(ctx, testSession); err != nil || !stopped {
		t.Fatalf("restart = %v, %v", stopped, err)
	}
	select {
	case <-wakeStarted:
	case <-time.After(time.Second):
		t.Fatal("background start did not run")
	}
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "during restart", ClientMessageID: "launch-0"})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("send during restart = %+v, %v", turn, err)
	}
	close(releaseWake)
	// The failed start settles within milliseconds; watch well past it.
	for deadline := time.Now().Add(500 * time.Millisecond); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		snapshot, err := h.svc.Snapshot(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		if last := snapshot.Turns[len(snapshot.Turns)-1]; last.State != domain.TurnStateQueued {
			t.Fatalf("queued message became %q after a failed launch-change restart", last.State)
		}
	}
}

// promptRestartHarness is an idle chat whose restart runs attempt, numbered from 1, then starts the resumed conversation.
func promptRestartHarness(t *testing.T, attempt func(n int32) error) (*harness, *chatsvc.Service, *fakeConversation, *atomic.Int32) {
	t.Helper()
	resumed := newFakeConversation()
	resumed.turnSeq = 1
	h, old := hibernationHarnessWith(t, domain.TurnStateCompleted, func(opts *chatsvc.Options) {
		first := opts.Drivers.(fakeRegistry).driver.(fakeDriver).conv
		opts.Drivers = fakeRegistry{driver: &sequenceDriver{conversations: []ports.ChatConversation{first, resumed}}}
	})
	var calls atomic.Int32
	h.svc.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		if err := attempt(calls.Add(1)); err != nil {
			return err
		}
		rec, _, err := h.st.GetSession(ctx, id)
		if err != nil {
			return err
		}
		if _, err := h.st.SetSessionHibernated(ctx, id, rec.Revision, nil); err != nil {
			return err
		}
		_, err = h.svc.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: old.ProviderConversationID(),
		})
		return err
	})
	return h, h.svc, resumed, &calls
}

// A prompt restart is silent: a start that fails at first is tried again, and what arrived meanwhile is answered.
func TestSendDuringPromptRestartIsDeliveredAfterAFailedStart(t *testing.T) {
	restore := chatsvc.SetPromptWakeRetryDelaysForTest(10*time.Millisecond, 10*time.Millisecond)
	t.Cleanup(restore)
	exited := errors.New("the agent process exited")
	for name, tc := range map[string]struct {
		failures int32
		err      error
	}{
		"starts on the second try": {1, exited},
		"never starts":             {100, exited},
		"always times out":         {100, context.DeadlineExceeded},
	} {
		t.Run(name, func(t *testing.T) {
			failures := tc.failures
			release := make(chan struct{})
			started := make(chan struct{}, 200)
			h, svc, resumed, attempts := promptRestartHarness(t, func(n int32) error {
				started <- struct{}{}
				if n == 1 {
					<-release
				}
				if n <= failures {
					return tc.err
				}
				return nil
			})
			ctx := context.Background()
			if stopped, err := svc.RestartForNewPrompt(ctx, testSession); err != nil || !stopped {
				t.Fatalf("restart = %v, %v", stopped, err)
			}
			<-started
			turn, err := svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "during restart", ClientMessageID: "prompt-0"})
			if err != nil || turn.State != domain.TurnStateQueued {
				t.Fatalf("send during restart = %+v, %v", turn, err)
			}
			close(release)
			want := domain.TurnStateRunning
			if failures > 1 {
				want = domain.TurnStateFailed
			}
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				last := s.Turns[len(s.Turns)-1]
				return last.State == want && (failures > 1 || last.ProviderTurnID != "")
			})
			if failures > 1 {
				if got := attempts.Load(); got != 3 {
					t.Fatalf("start attempts = %d, want 3", got)
				}
				return
			}
			resumed.mu.Lock()
			defer resumed.mu.Unlock()
			if len(resumed.sent) != 1 || resumed.sent[0].Text != "during restart" {
				t.Fatalf("delivered %+v", resumed.sent)
			}
		})
	}
}

// errSlowWake is how the provider reports AO's own deadline cutting a history
// load short: a history-load failure, not a context error.
var errSlowWake = errors.New(`chat conversation history load failed: ACP session/load: {"code":-32603,"message":"Internal error","data":{"error":"context deadline exceeded"}}`)

// backgroundWakeHarness hibernates a chat and returns a service whose wake runs
// attempt, numbered from 1, then starts the resumed conversation.
func backgroundWakeHarness(t *testing.T, attempt func(ctx context.Context, n int32) error) (*harness, *chatsvc.Service, *fakeConversation, *atomic.Int32) {
	t.Helper()
	h, old := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate = %v, %v", hibernated, err)
	}
	resumed := newFakeConversation()
	resumed.turnSeq = 1
	var nextID atomic.Int32
	wakeService := chatsvc.New(chatsvc.Options{
		Store: h.st, Reader: fullSnapshotReader(h.st), Sessions: h.st,
		Drivers:  fakeRegistry{driver: fakeDriver{conv: resumed}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return fmt.Sprintf("wake-retry-%d", nextID.Add(1)) },
	})
	t.Cleanup(func() { _ = wakeService.Stop(context.Background(), testSession) })
	var calls atomic.Int32
	restart := func(ctx context.Context, id domain.SessionID) error {
		n := calls.Add(1)
		// A wake clears the hibernation marker before it launches the agent,
		// so a later attempt resumes a stopped agent. This bookkeeping runs
		// outside the attempt's deadline: on a slow runner a store call can
		// outlast the short test limit, and its deadline error would be a
		// timeout the wake rightly retries, not the answer attempt gives.
		storeCtx := context.WithoutCancel(ctx)
		rec, found, err := h.st.GetSession(storeCtx, id)
		if err != nil || !found {
			return fmt.Errorf("read session: found=%v err=%w", found, err)
		}
		if rec.HibernatedAt != nil {
			if cleared, err := h.st.SetSessionHibernated(storeCtx, id, rec.Revision, nil); err != nil || !cleared {
				return fmt.Errorf("clear hibernation: applied=%v err=%w", cleared, err)
			}
		}
		if err := attempt(ctx, n); err != nil {
			return err
		}
		_, err = wakeService.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: t.TempDir(), ProviderConversationID: old.ProviderConversationID(),
		})
		return err
	}
	wakeService.SetWakeCallback(restart)
	wakeService.SetResumeAgentCallback(restart)
	return h, wakeService, resumed, &calls
}

// waitForDeadline stands in for an agent too slow to load its history before
// the wake's deadline.
func waitForDeadline(ctx context.Context) error {
	<-ctx.Done()
	return errSlowWake
}

// A wake that ran out of time is tried again before the queued message fails.
func TestBackgroundWakeRetriesAWakeThatRanOutOfTime(t *testing.T) {
	defer chatsvc.SetChatWakeLimit(200 * time.Millisecond)()
	_, svc, resumed, calls := backgroundWakeHarness(t, func(ctx context.Context, n int32) error {
		if n == 1 {
			return waitForDeadline(ctx)
		}
		return nil
	})
	turn, err := svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "send while cold", ClientMessageID: "cold-retry",
	})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("cold send = %+v, %v", turn, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if got := resumed.sentTexts(); len(got) == 1 && got[0] == "send while cold" {
			if calls.Load() != 2 {
				t.Fatalf("wake attempts = %d, want 2", calls.Load())
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("queued message was not delivered after the retry; wake attempts=%d", calls.Load())
}

// The history load has a shorter deadline than the wake attempt. When that
// deadline cuts the load short, the attempt's own context is still live, and
// the wake is tried again all the same.
func TestBackgroundWakeRetriesAWakeWhoseHistoryLoadRanOutOfTime(t *testing.T) {
	// Nothing waits for this limit: the first attempt ends when the load's
	// deadline does, and the second succeeds at once. It is generous so the
	// harness's store calls on a slow runner cannot use it up first.
	defer chatsvc.SetChatWakeLimit(10 * time.Second)()
	_, svc, resumed, calls := backgroundWakeHarness(t, func(ctx context.Context, n int32) error {
		if n > 1 {
			return nil
		}
		loadCtx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
		defer cancel()
		<-loadCtx.Done()
		if ctx.Err() != nil {
			t.Errorf("the attempt's own deadline expired; the test needs the load's to expire first")
		}
		return fmt.Errorf("resume agent: chat resume failed: ACP session/load: %w", loadCtx.Err())
	})
	turn, err := svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "send while cold", ClientMessageID: "cold-load-retry",
	})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("cold send = %+v, %v", turn, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if got := resumed.sentTexts(); len(got) == 1 && got[0] == "send while cold" {
			if calls.Load() != 2 {
				t.Fatalf("wake attempts = %d, want 2", calls.Load())
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("queued message was not delivered after the retry; wake attempts=%d", calls.Load())
}

// A sign-in demand or a refused history load that arrives as the attempt's
// deadline passes is the provider's answer, so the wake is not tried again.
func TestBackgroundWakeDoesNotRetryAProviderRefusalAtTheDeadline(t *testing.T) {
	for name, refusal := range map[string]error{

		"refused history load": ports.ErrChatHistoryLoadFailed,
	} {
		t.Run(name, func(t *testing.T) {
			defer chatsvc.SetChatWakeLimit(100 * time.Millisecond)()
			_, svc, resumed, calls := backgroundWakeHarness(t, func(ctx context.Context, _ int32) error {
				<-ctx.Done()
				return fmt.Errorf("resume agent: ACP session/load: %w", refusal)
			})
			ctx := context.Background()
			turn, err := svc.Send(ctx, testSession, ports.ChatUserMessage{
				Text: "send while cold", ClientMessageID: "cold-refusal",
			})
			if err != nil || turn.State != domain.TurnStateQueued {
				t.Fatalf("cold send = %+v, %v", turn, err)
			}
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				snapshot, err := svc.Snapshot(ctx, testSession)
				if err != nil {
					t.Fatal(err)
				}
				if last := snapshot.Turns[len(snapshot.Turns)-1]; last.State == domain.TurnStateFailed {
					if calls.Load() != 1 {
						t.Fatalf("wake attempts = %d, want 1", calls.Load())
					}
					if got := resumed.sentTexts(); len(got) != 0 {
						t.Fatalf("provider received %v after the wake failed", got)
					}
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
			t.Fatalf("queued message was not failed; wake attempts=%d", calls.Load())
		})
	}
}

// When every attempt runs out of time, the queued message fails with an error
// that says so, rather than blaming the agent's history.
func TestBackgroundWakeFailsQueuedMessageAfterEveryAttemptRanOutOfTime(t *testing.T) {
	defer chatsvc.SetChatWakeLimit(100 * time.Millisecond)()
	_, svc, resumed, calls := backgroundWakeHarness(t, func(ctx context.Context, _ int32) error {
		return waitForDeadline(ctx)
	})
	ctx := context.Background()
	turn, err := svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "send while cold", ClientMessageID: "cold-timeout",
	})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("cold send = %+v, %v", turn, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		snapshot, err := svc.Snapshot(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		last := snapshot.Turns[len(snapshot.Turns)-1]
		if last.State == domain.TurnStateFailed {
			if calls.Load() != 2 {
				t.Fatalf("wake attempts = %d, want 2", calls.Load())
			}
			if !strings.Contains(last.ErrorMessage, chatsvc.ErrChatWakeTimedOut.Error()) ||
				!strings.Contains(last.ErrorMessage, "tried 2 times") {
				t.Fatalf("failure reason = %q, want the wake timeout and attempt count", last.ErrorMessage)
			}
			if got := resumed.sentTexts(); len(got) != 0 {
				t.Fatalf("provider received %v after the wake failed", got)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("queued message was not failed; wake attempts=%d", calls.Load())
}

func TestSendAfterFailedHibernationCompletesShutdownBeforeWake(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	conv.keepOpen = true
	conv.hostShutdownErr = errors.New("host still unreachable")
	if hibernated, err := h.svc.HibernateChat(context.Background(), testSession); hibernated || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timed-out hibernation = %v, %v", hibernated, err)
	}
	wakeReached := make(chan struct{}, 1)
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		if h.svc.HasLiveChatController(testSession) {
			return errors.New("wake started before the old provider stopped")
		}
		wakeReached <- struct{}{}
		return errors.New("wake failed")
	})
	conv.hostShutdownErr = nil
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "wake", ClientMessageID: "wake-after-timeout"})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("optimistic send during delayed shutdown = %+v, %v", turn, err)
	}
	select {
	case <-wakeReached:
		if conv.hostStops.Load() != 2 {
			t.Fatalf("host shutdown attempts = %d, want recovery on new input", conv.hostStops.Load())
		}
	case <-ctx.Done():
		t.Fatal("new input did not recover the failed shutdown")
	}
}

func TestFailedHibernateCanBeKilledThroughHostShutdown(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	conv.shutdownErr = errors.New("shutdown acknowledgement lost")
	conv.hostShutdownErr = errors.New("host still unreachable")
	ctx := context.Background()
	if slept, err := h.svc.HibernateChat(ctx, testSession); slept || !errors.Is(err, conv.shutdownErr) {
		t.Fatalf("hibernate = %v, %v", slept, err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil || rec.HibernatedAt == nil {
		t.Fatalf("shutdown intent lost = %+v, %v", rec.HibernatedAt, err)
	}
	if turn, err := h.svc.QueueUserMessage(ctx, testSession, ports.ChatUserMessage{Text: "pending during shutdown"}); err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("queue during failed shutdown = %+v, %v", turn, err)
	}
	conv.hostShutdownErr = nil
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID()); !errors.Is(err, domain.ErrNoQueuedTurn) {
		t.Fatalf("explicit Kill left a queued message: %v", err)
	}
	rec, _, err = h.st.GetSession(ctx, testSession)
	if err != nil || rec.HibernatedAt != nil || h.svc.HasLiveChatController(testSession) || conv.hostStops.Load() != 2 {
		t.Fatalf("explicit Kill did not retire failed hibernation: %+v, %v", rec.HibernatedAt, err)
	}
}

func TestFailedHibernateConfirmsHostShutdownBeforeReturning(t *testing.T) {
	for _, timeout := range []bool{false, true} {
		t.Run(fmt.Sprintf("timeout=%v", timeout), func(t *testing.T) {
			h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
			if timeout {
				conv.keepOpen = true
			} else {
				conv.shutdownErr = errors.New("shutdown acknowledgement lost")
			}
			slept, err := h.svc.HibernateChat(context.Background(), testSession)
			if err != nil || !slept || conv.hostStops.Load() != 1 || h.svc.HasLiveChatController(testSession) {
				t.Fatalf("failed shutdown did not recover: slept=%v err=%v hostStops=%d live=%v", slept, err, conv.hostStops.Load(), h.svc.HasLiveChatController(testSession))
			}
			rec, _, err := h.st.GetSession(context.Background(), testSession)
			if err != nil || rec.HibernatedAt == nil {
				t.Fatalf("confirmed shutdown lost native resume intent: %+v, %v", rec.HibernatedAt, err)
			}
		})
	}
}

func TestBackgroundInventoryDoesNotBlockChatOperations(t *testing.T) {
	for _, operation := range []string{"open", "send", "kill"} {
		t.Run(operation, func(t *testing.T) {
			h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
			started := make(chan struct{})
			release := make(chan struct{})
			conv.onBackgroundCheck = func(context.Context) {
				close(started)
				<-release
			}
			done := make(chan error, 1)
			go func() {
				_, err := h.svc.HibernateChat(context.Background(), testSession)
				done <- err
			}()
			<-started
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			var err error
			switch operation {
			case "open":
				err = h.svc.SetChatView(ctx, testSession, "opened-during-inventory", true)
			case "send":
				_, err = h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "new work", ClientMessageID: "during-inventory"})
			case "kill":
				err = h.svc.Stop(ctx, testSession)
			}
			close(release)
			if shutdownErr := <-done; shutdownErr != nil {
				t.Fatal(shutdownErr)
			}
			if err != nil || conv.calls.Load() != 0 {
				t.Fatalf("operation blocked or invalidated check slept: operation=%s error=%v shutdowns=%d", operation, err, conv.calls.Load())
			}
		})
	}
}

func TestAcceptedRenameDoesNotRequireProviderNotification(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	const title = "Renamed session"
	if _, err := h.svc.SetTitle(ctx, testSession, title); err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.Snapshot(ctx, testSession)
	if err != nil || snapshot.Conversation.ProviderTitle != title {
		t.Fatalf("accepted title not persisted: %+v err=%v", snapshot.Conversation, err)
	}
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated || conv.calls.Load() != 1 {
		t.Fatalf("hibernate after accepted rename = %v, %v; stops=%d", hibernated, err, conv.calls.Load())
	}
}

func TestHibernateChatRechecksActivityBeforeStoppingProvider(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	conv.onEligibilityRead = func() {
		rec, found, err := h.st.GetSession(context.Background(), testSession)
		if err != nil || !found {
			t.Fatalf("get concurrent activity = %v, %v", found, err)
		}
		rec.Activity.State = domain.ActivityBlocked
		if err := h.st.UpdateSession(context.Background(), rec); err != nil {
			t.Fatal(err)
		}
	}
	hibernated, err := h.svc.HibernateChat(context.Background(), testSession)
	if err != nil || hibernated || conv.calls.Load() != 0 {
		t.Fatalf("HibernateChat after activity change = %v, %v; provider calls = %d", hibernated, err, conv.calls.Load())
	}
}

func TestHibernateChatWaitsForAcceptedCompaction(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	caps := conv.Capabilities()
	caps[ports.ChatCapabilityCompaction] = true
	conv.setCapabilities(caps)
	ctx := context.Background()
	if _, err := h.svc.Compact(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || hibernated || conv.calls.Load() != 0 {
		t.Fatalf("hibernate during accepted compaction = %v, %v; provider stops = %d", hibernated, err, conv.calls.Load())
	}
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "after compaction", ClientMessageID: "after-compaction"})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("send during accepted compaction = %+v, %v, want queued", turn, err)
	}
	if got := conv.sentTexts(); len(got) != 1 {
		t.Fatalf("provider sends during accepted compaction = %v", got)
	}
	conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "compact-turn"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "compact-turn", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(conv.sentTexts()) == 2 })
	if got := conv.sentTexts(); got[1] != "after compaction" {
		t.Fatalf("queued message after compaction = %v", got)
	}
}

func TestHibernateChatFinalGateRejectsUnfinishedWork(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state domain.TurnState
		add   func(*testing.T, *harness, *hibernationConversation)
	}{
		{name: "no turn"},
		{name: "queued", state: domain.TurnStateCompleted, add: func(t *testing.T, h *harness, _ *hibernationConversation) {
			t.Helper()
			created, err := h.st.AppendUserMessage(context.Background(), h.ctrl.ConversationID(), testSession, h.ctrl.Generation(),
				domain.ConversationMessage{ID: "queued-message", Text: "more work", Origin: domain.MessageOriginDaemon}, "queued-turn", h.now())
			if err != nil || !created {
				t.Fatalf("append queued turn = %v, %v", created, err)
			}
		}},
		{name: "running", state: domain.TurnStateCompleted, add: func(t *testing.T, h *harness, _ *hibernationConversation) {
			t.Helper()
			if err := h.st.AdoptProviderTurn(context.Background(), h.ctrl.ConversationID(), testSession, h.ctrl.Generation(),
				"running-turn", "provider-running", h.now()); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "pending approval", state: domain.TurnStateCompleted, add: func(t *testing.T, h *harness, c *hibernationConversation) {
			t.Helper()
			c.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalRequested, ProviderTurnID: "provider-turn-1",
				ProviderItemID: "approval", RequestID: "approval", Summary: "Approve command",
				Decisions: []ports.ChatDecisionOption{{ID: "allow", Label: "Allow", Kind: ports.ChatDecisionAllowOnce}}})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Activities) != 0 && s.Activities[len(s.Activities)-1].Status == domain.ActivityStatusPending
			})
		}},
		{name: "pending input", state: domain.TurnStateCompleted, add: func(t *testing.T, h *harness, c *hibernationConversation) {
			t.Helper()
			c.emit(ports.ChatEvent{Kind: ports.ChatEventInputRequested, ProviderTurnID: "provider-turn-1",
				ProviderItemID: "input", RequestID: "input", Input: &ports.ChatInputRequest{Message: "Choose a value"}})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Activities) != 0 && s.Activities[len(s.Activities)-1].Status == domain.ActivityStatusPending
			})
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, conv := settledHibernationHarness(t, tc.state)
			if tc.add != nil {
				tc.add(t, h, conv)
			}
			hibernated, err := h.svc.HibernateChat(context.Background(), testSession)
			if err != nil || hibernated || conv.calls.Load() != 0 {
				t.Fatalf("HibernateChat = %v, %v; provider calls = %d", hibernated, err, conv.calls.Load())
			}
			rec, found, err := h.st.GetSession(context.Background(), testSession)
			if err != nil || !found || rec.HibernatedAt != nil {
				t.Fatalf("session marker after rejected hibernation = %+v, %v, %v", rec.HibernatedAt, found, err)
			}
		})
	}
}

func TestHibernateChatSettledTurn(t *testing.T) {
	for _, state := range []domain.TurnState{
		domain.TurnStateFailed,
		domain.TurnStateInterrupted,
		domain.TurnStateRecovered,
	} {
		t.Run(string(state), func(t *testing.T) {
			h, conv := settledHibernationHarness(t, state)
			hibernated, err := h.svc.HibernateChat(context.Background(), testSession)
			if err != nil || !hibernated || conv.calls.Load() != 1 {
				t.Fatalf("HibernateChat = %v, %v; provider calls = %d", hibernated, err, conv.calls.Load())
			}
			rec, found, err := h.st.GetSession(context.Background(), testSession)
			if err != nil || !found || rec.HibernatedAt == nil {
				t.Fatalf("session marker after hibernation = %+v, %v, %v", rec.HibernatedAt, found, err)
			}
		})
	}
}

func TestSendDuringHibernationAcceptsThenWakesNativeConversation(t *testing.T) {
	st := openStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := make(chan struct{})
	release := make(chan struct{})
	first := &hibernationConversation{fakeConversation: newFakeConversation(), started: started, release: release}
	resumed := newFakeConversation()
	resumed.turnSeq = 1 // Native resume continues the same provider turn-id sequence.
	h := &harness{st: st, activity: &recordingActivity{}, clock: time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)}
	var nextID atomic.Int32
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:  fakeRegistry{driver: &sequenceDriver{conversations: []ports.ChatConversation{first, resumed}}},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID:              func() string { return fmt.Sprintf("hibernate-race-%d", nextID.Add(1)) },
		HibernationEnabled: func() bool { return true },
	})
	h.svc = svc
	start := chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}
	ctrl, err := svc.Start(ctx, start)
	if err != nil {
		t.Fatal(err)
	}
	h.ctrl = ctrl
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer stopCancel()
		_ = svc.Stop(stopCtx, testSession)
	})
	if _, err := svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first", ClientMessageID: "first"}); err != nil {
		t.Fatal(err)
	}
	first.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	// Wait for projection to release the dispatch lock before testing shutdown.
	if err := svc.DrainQueued(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	h.advance(chatsvc.IdleBeforeHibernate + time.Minute)
	rec, found, err := st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("get session = %v, %v", found, err)
	}
	rec.Kind = domain.KindWorker
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: h.now().Add(-chatsvc.IdleBeforeHibernate - time.Minute)}
	rec.Metadata.ProviderConversationID = first.ProviderConversationID()
	if err := st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}

	svc.SetWakeCallback(func(ctx context.Context, id domain.SessionID) error {
		current, found, err := st.GetSession(ctx, id)
		if err != nil {
			return fmt.Errorf("read cold session: %w", err)
		}
		if !found {
			return fmt.Errorf("cold session %s not found", id)
		}
		if current.HibernatedAt == nil {
			return fmt.Errorf("wake called without durable hibernation marker")
		}
		cleared, err := st.SetSessionHibernated(ctx, id, current.Revision, nil)
		if err != nil {
			return fmt.Errorf("clear hibernation: %w", err)
		}
		if !cleared {
			return fmt.Errorf("clear hibernation for %s was not applied", id)
		}
		start.ProviderConversationID = current.Metadata.ProviderConversationID
		_, err = svc.Start(ctx, start)
		return err
	})
	result := make(chan error, 1)
	go func() {
		_, err := svc.HibernateChat(ctx, testSession)
		result <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	turn, err := svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "after sleep", ClientMessageID: "after-sleep"})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("optimistic send during hibernation = %+v, %v", turn, err)
	}
	if got := first.sentTexts(); len(got) != 1 || len(resumed.sentTexts()) != 0 {
		t.Fatalf("message dispatched before shutdown: old=%v new=%v", got, resumed.sentTexts())
	}
	first.emit(ports.ChatEvent{Kind: ports.ChatEventControllerState, ControllerState: ports.ChatControllerStopped})
	close(release)
	if err := <-result; err != nil {
		t.Fatalf("hibernate = %v", err)
	}
	h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(resumed.sentTexts()) == 1 })
	if got := resumed.sentTexts(); len(got) != 1 || got[0] != "after sleep" {
		t.Fatalf("resumed provider turns = %v", got)
	}
	rec, found, err = st.GetSession(ctx, testSession)
	if err != nil || !found || rec.HibernatedAt != nil {
		t.Fatalf("session after wake = %+v, %v, %v", rec.HibernatedAt, found, err)
	}
}

// A switch on a chat that went to sleep wakes it first, as a message would,
// instead of being refused because the source agent is not running.
func TestProviderSwitchWakesASleepingChatFirst(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("HibernateChat = %v, %v", hibernated, err)
	}
	woken := false
	h.svc.SetWakeCallback(func(context.Context, domain.SessionID) error {
		woken = true
		return errors.New("provider would not start")
	})
	err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex})
	if !woken || err == nil || !strings.Contains(err.Error(), "could not be woken") {
		t.Fatalf("woken=%v err=%v; want the switch to wake the chat first", woken, err)
	}
}

// A relay queued for a hibernated session keeps the sender facts the live
// controller path records: transcript attribution and the orchestrator's
// interaction with its worker.
func TestBotAutomationChatAdmission(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := t.Context()
	if ok, err := h.st.SetSessionOwner(ctx, testSession, "b", "Bot B", h.now()); err != nil || !ok {
		t.Fatalf("set owner: %v %v", ok, err)
	}
	send := func(owner, id string) error {
		_, err := h.svc.RelaySessionChatTurn(ctx, testSession, "check", id, ports.MessageDeliveryOptions{ExpectedOwnerID: owner})
		return err
	}
	if err := send("a", "claimed"); err == nil {
		t.Fatal("former owner sent to an active chat")
	}
	if ok, err := h.svc.HibernateChat(ctx, testSession); err != nil || !ok {
		t.Fatalf("hibernate: %v %v", ok, err)
	}
	h.svc.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error { <-ctx.Done(); return ctx.Err() })
	if err := send("b", "asleep"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := h.st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: "switch", SessionID: testSession, SourceMode: domain.SessionModeChat, TargetMode: domain.SessionModeTUI,
		Policy: domain.SessionInterfaceTransitionDrain, HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
		Phase: domain.SessionInterfaceTransitionRequested, CreatedAt: h.now(), UpdatedAt: h.now(),
	}); err != nil || !ok {
		t.Fatalf("switch: %v %v", ok, err)
	}
	if err := send("b", "switching"); err == nil {
		t.Fatal("bot queued a prompt after the interface switch started")
	}
	if err := send("", "regular"); err != nil {
		t.Fatal(err)
	}
}

func TestRelayWhileHibernatedKeepsSenderAndInteraction(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("HibernateChat = %v, %v", hibernated, err)
	}
	h.svc.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error {
		<-ctx.Done()
		return ctx.Err()
	})
	sender, err := h.st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex,
		Mode: domain.SessionModeChat, DisplayName: "Project orchestrator",
		CreatedAt: h.now(), UpdatedAt: h.now(),
	})
	if err != nil {
		t.Fatalf("create sender: %v", err)
	}
	interactionAt := h.now().Add(-time.Minute)

	turnID, err := h.svc.RelaySessionChatTurn(ctx, testSession, "please rebase", "relay-sender-1", ports.MessageDeliveryOptions{
		SenderSessionID: string(sender.ID), InteractionAt: interactionAt,
	})
	if err != nil || turnID == "" {
		t.Fatalf("cold relay = %q, %v", turnID, err)
	}
	conversation, err := h.st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	message, found, err := h.st.ConversationMessageByClientID(ctx, conversation.ID, "relay-sender-1")
	if err != nil || !found {
		t.Fatalf("queued message found=%v err=%v", found, err)
	}
	if message.SenderSessionID != string(sender.ID) || message.SenderProjectID != string(testProject) || message.SenderDisplayName != "Project orchestrator" {
		t.Fatalf("queued message sender = %q/%q/%q, want %s/%s/Project orchestrator",
			message.SenderSessionID, message.SenderProjectID, message.SenderDisplayName, sender.ID, testProject)
	}
	rec, found, err := h.st.GetSession(ctx, testSession)
	if err != nil || !found || !rec.Metadata.LatestInteractionAt.Equal(interactionAt) {
		t.Fatalf("worker latest interaction = %v (found=%v err=%v), want %v", rec.Metadata.LatestInteractionAt, found, err, interactionAt)
	}

	if _, err := h.svc.RelaySessionChatTurn(ctx, testSession, "/compact", "relay-sender-2", ports.MessageDeliveryOptions{
		SenderName: "ao send on mac-pro", AuthoredByUser: true,
	}); err != nil {
		t.Fatalf("cold relay from outside a session: %v", err)
	}
	outside, found, err := h.st.ConversationMessageByClientID(ctx, conversation.ID, "relay-sender-2")
	if err != nil || !found || outside.SenderDisplayName != "ao send on mac-pro" || outside.SenderSessionID != "" {
		t.Fatalf("outside message sender = %q/%q (found=%v err=%v), want the given name and no session",
			outside.SenderSessionID, outside.SenderDisplayName, found, err)
	}
}

func TestRelayRetryWhileHibernatedReturnsTheQueuedTurn(t *testing.T) {
	h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
	ctx := context.Background()
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	h.svc.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error {
		select {
		case <-release:
			return errors.New("test finished")
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	if slept, err := h.svc.HibernateChat(ctx, testSession); err != nil || !slept {
		t.Fatalf("HibernateChat = %v, %v", slept, err)
	}
	first, err := h.svc.RelayChatTurnWithID(ctx, testSession, "reports", "report-batch-h1")
	if err != nil || first == "" {
		t.Fatalf("first relay = %q, %v", first, err)
	}
	again, err := h.svc.RelayChatTurnWithID(ctx, testSession, "reports", "report-batch-h1")
	if err != nil || again != first {
		t.Fatalf("retried relay = %q, %v; want the queued turn %q", again, err, first)
	}
}

type staleEndpointConversation struct {
	*hibernationConversation
	reconnected  bool
	needsRefresh atomic.Bool
	bgRunning    atomic.Bool
	acks         atomic.Int32
}

func (c *staleEndpointConversation) ReconnectedLive() bool      { return c.reconnected }
func (c *staleEndpointConversation) NeedsEndpointRefresh() bool { return c.needsRefresh.Load() }
func (c *staleEndpointConversation) CanHibernate(ctx context.Context) (bool, error) {
	c.backgroundChecks.Add(1)
	if c.onBackgroundCheck != nil {
		c.onBackgroundCheck(ctx)
	}
	return !c.bgRunning.Load(), c.backgroundErr
}

type staleACPEndpointConversation struct {
	*staleEndpointConversation
}

func (c *staleACPEndpointConversation) AcknowledgeProviderEvent(context.Context, string) error {
	c.acks.Add(1)
	return nil
}

func (c *staleACPEndpointConversation) StartDeferredTurn(string) error { return nil }
func (c *staleACPEndpointConversation) DiscardDeferredTurn(string)     {}

type reconnectingFakeDriver struct {
	fakeDriver
}

func (d reconnectingFakeDriver) Reconnect(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	return d.Resume(ctx, cfg)
}

func TestStaleEndpointRefreshCoordinatesQueuedFollowUp(t *testing.T) {
	for _, tc := range []struct {
		name     string
		acpStyle bool
		harness  domain.AgentHarness
		eventID  string
	}{
		{name: "acp_completion_ack", acpStyle: true, harness: domain.HarnessClaudeCode, eventID: "acp-host:1"},
		{name: "codex_completion_pump", acpStyle: false, harness: domain.HarnessCodex},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
			h := &harness{st: st, activity: &recordingActivity{}, clock: now}

			staleBase := &staleEndpointConversation{
				hibernationConversation: &hibernationConversation{fakeConversation: newFakeConversation()},
				reconnected:             true,
			}
			staleBase.needsRefresh.Store(true)
			var staleConv ports.ChatConversation = staleBase
			if tc.acpStyle {
				staleConv = &staleACPEndpointConversation{staleEndpointConversation: staleBase}
			}

			freshConv := newFakeConversation()
			freshConv.turnSeq = 1
			var resumeCalls atomic.Int32
			driver := reconnectingFakeDriver{fakeDriver: fakeDriver{
				resume: func(ports.ChatResumeConfig) (ports.ChatConversation, error) {
					if resumeCalls.Add(1) == 1 {
						return staleConv, nil
					}
					return freshConv, nil
				},
			}}
			var nextID atomic.Int32
			h.svc = chatsvc.New(chatsvc.Options{
				Store: st, Reader: fullSnapshotReader(st), Sessions: st,
				Drivers:  fakeRegistry{driver: driver},
				Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
				NewID: func() string { return fmt.Sprintf("stale-q-%d", nextID.Add(1)) },
			})
			t.Cleanup(func() { _ = h.svc.Stop(context.Background(), testSession) })

			// Seed durable active Turn 1 from before daemon restart.
			convRecord, err := st.CreateConversation(ctx, "conv-stale-q", domain.ConversationScopeSession, testProject, testSession, now)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := st.AppendUserMessage(ctx, convRecord.ID, testSession, "old-gen", domain.ConversationMessage{
				ID: "msg-1", Text: "first turn", Origin: domain.MessageOriginHuman, ClientMessageID: "c-1",
			}, "turn-1", now); err != nil {
				t.Fatal(err)
			}
			if err := st.BindTurnToProvider(ctx, "turn-1", "provider-turn-1", now); err != nil {
				t.Fatal(err)
			}
			rec, found, err := st.GetSession(ctx, testSession)
			if err != nil || !found {
				t.Fatalf("get session = %v, %v", found, err)
			}
			rec.Kind = domain.KindWorker
			rec.Harness = tc.harness
			rec.Metadata.ProviderConversationID = staleBase.ProviderConversationID()
			rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: now}
			if err := st.UpdateSession(ctx, rec); err != nil {
				t.Fatal(err)
			}

			workDir := t.TempDir()
			var wakeCalls atomic.Int32
			h.svc.SetWakeCallback(func(wakeCtx context.Context, id domain.SessionID) error {
				wakeCalls.Add(1)
				current, found, err := st.GetSession(wakeCtx, id)
				if err != nil || !found {
					return fmt.Errorf("read session: found=%v err=%w", found, err)
				}
				if current.HibernatedAt != nil {
					if cleared, err := st.SetSessionHibernated(wakeCtx, id, current.Revision, nil); err != nil || !cleared {
						return fmt.Errorf("clear hibernation: applied=%v err=%w", cleared, err)
					}
				}
				_, err = h.svc.Start(wakeCtx, chatsvc.StartConfig{
					SessionID: id, ProjectID: testProject, Harness: tc.harness,
					WorkspacePath: workDir, ProviderConversationID: staleBase.ProviderConversationID(),
				})
				return err
			})

			ctrl, err := h.svc.Start(ctx, chatsvc.StartConfig{
				SessionID: testSession, ProjectID: testProject, Harness: tc.harness,
				WorkspacePath: workDir, ProviderConversationID: staleBase.ProviderConversationID(),
				ReconnectOnly: true,
			})
			if err != nil {
				t.Fatalf("Start live reconnect: %v", err)
			}
			h.ctrl = ctrl

			// Queue Turn 2 while Turn 1 is still running on the stale host.
			queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
				Text: "queued follow-up", ClientMessageID: "c-2",
			})
			if err != nil || queued.State != domain.TurnStateQueued {
				t.Fatalf("queued Send = %+v, %v; want queued", queued, err)
			}

			// Finish Turn 1 on the stale host.
			staleBase.emit(ports.ChatEvent{
				Kind:            ports.ChatEventTurnCompleted,
				ProviderTurnID:  "provider-turn-1",
				ProviderEventID: tc.eventID,
				TurnState:       domain.TurnStateCompleted,
			})

			// Turn 2 must dispatch on freshConv (never staleConv, never failed).
			deadline := time.Now().Add(5 * time.Second)
			for len(freshConv.sentTexts()) == 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "queued follow-up" {
				t.Fatalf("freshConv sentTexts = %v, want [queued follow-up] (stale sent=%v, hibernates=%d, wakes=%d)",
					got, staleBase.sentTexts(), staleBase.calls.Load(), wakeCalls.Load())
			}
			if got := staleBase.sendCallCount(); got != 0 {
				t.Fatalf("stale provider received %d SendTurn calls, want 0", got)
			}
			if staleBase.calls.Load() != 1 {
				t.Fatalf("stale provider Hibernate calls = %d, want 1", staleBase.calls.Load())
			}
			if staleBase.backgroundChecks.Load() == 0 {
				t.Fatal("stale provider retirement bypassed CanHibernate")
			}
			if tc.acpStyle && staleBase.acks.Load() != 1 {
				t.Fatalf("ACP terminal event ACK calls = %d, want 1", staleBase.acks.Load())
			}

			freshConv.emit(
				ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
				ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
			)
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return len(s.Turns) == 2 && s.Turns[0].State == domain.TurnStateCompleted && s.Turns[1].State == domain.TurnStateCompleted
			})
		})
	}
}

func TestStaleEndpointRefreshDefersWhileBackgroundWorkRemains(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
	h := &harness{st: st, activity: &recordingActivity{}, clock: now}

	staleConv := &staleEndpointConversation{
		hibernationConversation: &hibernationConversation{fakeConversation: newFakeConversation()},
		reconnected:             true,
	}
	staleConv.needsRefresh.Store(true)
	staleConv.bgRunning.Store(true)
	staleConv.turnSeq = 1

	freshConv := newFakeConversation()
	freshConv.turnSeq = 2
	var resumeCalls atomic.Int32
	driver := reconnectingFakeDriver{fakeDriver: fakeDriver{
		resume: func(ports.ChatResumeConfig) (ports.ChatConversation, error) {
			if resumeCalls.Add(1) == 1 {
				return staleConv, nil
			}
			return freshConv, nil
		},
	}}
	var nextID atomic.Int32
	h.svc = chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers:  fakeRegistry{driver: driver},
		Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
		NewID: func() string { return fmt.Sprintf("stale-bg-%d", nextID.Add(1)) },
	})
	t.Cleanup(func() { _ = h.svc.Stop(context.Background(), testSession) })

	convRecord, err := st.CreateConversation(ctx, "conv-stale-bg", domain.ConversationScopeSession, testProject, testSession, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendUserMessage(ctx, convRecord.ID, testSession, "old-gen", domain.ConversationMessage{
		ID: "msg-1", Text: "first turn", Origin: domain.MessageOriginHuman, ClientMessageID: "bg-1",
	}, "turn-1", now); err != nil {
		t.Fatal(err)
	}
	if err := st.BindTurnToProvider(ctx, "turn-1", "provider-turn-1", now); err != nil {
		t.Fatal(err)
	}
	rec, found, err := st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("get session = %v, %v", found, err)
	}
	rec.Kind = domain.KindWorker
	rec.Harness = domain.HarnessCodex
	rec.Metadata.ProviderConversationID = staleConv.ProviderConversationID()
	rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: now}
	if err := st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}

	workDir := t.TempDir()
	h.svc.SetWakeCallback(func(wakeCtx context.Context, id domain.SessionID) error {
		current, found, err := st.GetSession(wakeCtx, id)
		if err != nil || !found {
			return fmt.Errorf("read session: found=%v err=%w", found, err)
		}
		if current.HibernatedAt != nil {
			if cleared, err := st.SetSessionHibernated(wakeCtx, id, current.Revision, nil); err != nil || !cleared {
				return fmt.Errorf("clear hibernation: applied=%v err=%w", cleared, err)
			}
		}
		_, err = h.svc.Start(wakeCtx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: workDir, ProviderConversationID: staleConv.ProviderConversationID(),
		})
		return err
	})

	ctrl, err := h.svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
		WorkspacePath: workDir, ProviderConversationID: staleConv.ProviderConversationID(),
		ReconnectOnly: true,
	})
	if err != nil {
		t.Fatalf("Start live reconnect: %v", err)
	}
	h.ctrl = ctrl

	// Queue Turn 2 while Turn 1 runs and a native background terminal is active.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "while background terminal runs", ClientMessageID: "bg-2",
	}); err != nil {
		t.Fatalf("Send turn 2: %v", err)
	}
	staleConv.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted,
	})

	// Because CanHibernate is false, stale host stays live and drains Turn 2.
	deadline := time.Now().Add(5 * time.Second)
	for len(staleConv.sentTexts()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := staleConv.sentTexts(); len(got) != 1 || got[0] != "while background terminal runs" {
		t.Fatalf("staleConv sentTexts = %v, want Turn 2 dispatched while background work keeps host live", got)
	}
	if staleConv.calls.Load() != 0 {
		t.Fatalf("stale host hibernated %d times while background work remained", staleConv.calls.Load())
	}

	// Finish Turn 2 while background terminal still runs: host still must stay live.
	checksBefore := staleConv.backgroundChecks.Load()
	staleConv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateCompleted
	})
	deadline = time.Now().Add(2 * time.Second)
	for staleConv.backgroundChecks.Load() <= checksBefore && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if staleConv.backgroundChecks.Load() <= checksBefore {
		t.Fatalf("CanHibernate was not rechecked after Turn 2 completion (checks=%d)", staleConv.backgroundChecks.Load())
	}
	if staleConv.calls.Load() != 0 {
		t.Fatalf("stale host hibernated %d times after Turn 2 while background work remained", staleConv.calls.Load())
	}

	// Background terminal finishes; Turn 3 now retires the stale host and runs on freshConv.
	staleConv.bgRunning.Store(false)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "after background terminal ends", ClientMessageID: "bg-3",
	}); err != nil {
		t.Fatalf("Send turn 3: %v", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for len(freshConv.sentTexts()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "after background terminal ends" {
		t.Fatalf("freshConv sentTexts = %v, want [after background terminal ends] (stale sent=%v, hibernates=%d)",
			got, staleConv.sentTexts(), staleConv.calls.Load())
	}
	if staleConv.calls.Load() != 1 {
		t.Fatalf("stale host Hibernate calls = %d, want 1", staleConv.calls.Load())
	}
}

func TestStaleEndpointRefreshPreservesQueueHoldAfterFailure(t *testing.T) {
	setup := func(t *testing.T, bgRunning bool, onWake func(context.Context)) (*harness, *staleEndpointConversation, *fakeConversation, *atomic.Int32) {
		t.Helper()
		ctx := context.Background()
		st := openStore(t)
		now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
		h := &harness{st: st, activity: &recordingActivity{}, clock: now}

		staleConv := &staleEndpointConversation{
			hibernationConversation: &hibernationConversation{fakeConversation: newFakeConversation()},
			reconnected:             true,
		}
		staleConv.needsRefresh.Store(true)
		staleConv.bgRunning.Store(bgRunning)

		freshConv := newFakeConversation()
		freshConv.turnSeq = 1
		var resumeCalls atomic.Int32
		driver := reconnectingFakeDriver{fakeDriver: fakeDriver{
			resume: func(ports.ChatResumeConfig) (ports.ChatConversation, error) {
				if resumeCalls.Add(1) == 1 {
					return staleConv, nil
				}
				return freshConv, nil
			},
		}}
		var nextID atomic.Int32
		h.svc = chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers:  fakeRegistry{driver: driver},
			Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
			NewID: func() string { return fmt.Sprintf("stale-hold-%d", nextID.Add(1)) },
		})
		t.Cleanup(func() { _ = h.svc.Stop(context.Background(), testSession) })

		convRecord, err := st.CreateConversation(ctx, "conv-stale-hold", domain.ConversationScopeSession, testProject, testSession, now)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.AppendUserMessage(ctx, convRecord.ID, testSession, "old-gen", domain.ConversationMessage{
			ID: "msg-1", Text: "first turn", Origin: domain.MessageOriginHuman, ClientMessageID: "hold-1",
		}, "turn-1", now); err != nil {
			t.Fatal(err)
		}
		if err := st.BindTurnToProvider(ctx, "turn-1", "provider-turn-1", now); err != nil {
			t.Fatal(err)
		}
		rec, found, err := st.GetSession(ctx, testSession)
		if err != nil || !found {
			t.Fatalf("get session = %v, %v", found, err)
		}
		rec.Kind = domain.KindWorker
		rec.Harness = domain.HarnessCodex
		rec.Metadata.ProviderConversationID = staleConv.ProviderConversationID()
		rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: now}
		if err := st.UpdateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}

		workDir := t.TempDir()
		var wakeCalls atomic.Int32
		h.svc.SetWakeCallback(func(wakeCtx context.Context, id domain.SessionID) error {
			wakeCalls.Add(1)
			if onWake != nil {
				onWake(wakeCtx)
			}
			current, found, err := st.GetSession(wakeCtx, id)
			if err != nil || !found {
				return fmt.Errorf("read session: found=%v err=%w", found, err)
			}
			if current.HibernatedAt != nil {
				if cleared, err := st.SetSessionHibernated(wakeCtx, id, current.Revision, nil); err != nil || !cleared {
					return fmt.Errorf("clear hibernation: applied=%v err=%w", cleared, err)
				}
			}
			_, err = h.svc.Start(wakeCtx, chatsvc.StartConfig{
				SessionID: id, ProjectID: testProject, Harness: domain.HarnessCodex,
				WorkspacePath: workDir, ProviderConversationID: staleConv.ProviderConversationID(),
			})
			return err
		})

		ctrl, err := h.svc.Start(ctx, chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: workDir, ProviderConversationID: staleConv.ProviderConversationID(),
			ReconnectOnly: true,
		})
		if err != nil {
			t.Fatalf("Start live reconnect: %v", err)
		}
		h.ctrl = ctrl

		queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "queued follow-up", ClientMessageID: "hold-2", Origin: domain.MessageOriginHuman,
		})
		if err != nil || queued.State != domain.TurnStateQueued {
			t.Fatalf("queued Send = %+v, %v; want queued", queued, err)
		}
		return h, staleConv, freshConv, &wakeCalls
	}

	awaitRefreshed := func(t *testing.T, h *harness, staleCtrl *chatsvc.Controller, staleConv *staleEndpointConversation, wakeCalls *atomic.Int32) {
		t.Helper()
		ctx := context.Background()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if staleConv.calls.Load() == 1 && wakeCalls.Load() == 1 {
				if current, err := h.svc.Controller(testSession); err == nil && current != staleCtrl {
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if err := h.svc.WaitForWake(ctx, testSession); err != nil {
			t.Fatalf("WaitForWake: %v", err)
		}
		current, err := h.svc.Controller(testSession)
		if err != nil || current == staleCtrl {
			t.Fatalf("controller after refresh = %v, %v; want fresh controller (hibernates=%d, wakes=%d)",
				current, err, staleConv.calls.Load(), wakeCalls.Load())
		}
		if staleConv.sendCallCount() != 0 {
			t.Fatalf("stale provider received %d SendTurn calls, want 0", staleConv.sendCallCount())
		}
	}

	t.Run("send_now_is_accepted_while_the_refresh_runs", func(t *testing.T) {
		ctx := context.Background()
		h, staleConv, freshConv, wakeCalls := setup(t, false, nil)
		staleCtrl := h.ctrl
		staleConv.needsRefresh.Store(false)
		staleConv.emit(ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
			TurnState: domain.TurnStateFailed, Err: errors.New("provider unavailable"),
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["first turn"] == domain.TurnStateFailed
		})
		next, err := h.st.NextQueuedTurn(ctx, "conv-stale-hold")
		if err != nil {
			t.Fatal(err)
		}

		staleConv.needsRefresh.Store(true)
		if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, next.TurnID); err != nil {
			t.Fatalf("PromoteQueuedTurn: %v", err)
		}
		awaitRefreshed(t, h, staleCtrl, staleConv, wakeCalls)
		h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(freshConv.sentTexts()) > 0 })
		if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "queued follow-up" {
			t.Fatalf("refreshed agent received %q, want the message once", got)
		}
	})

	t.Run("failure_holds_queue_across_refresh_until_retry", func(t *testing.T) {
		ctx := context.Background()
		h, staleConv, freshConv, wakeCalls := setup(t, false, nil)
		staleCtrl := h.ctrl

		staleConv.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateFailed,
			Err:            errors.New("provider unavailable"),
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["first turn"] == domain.TurnStateFailed
		})

		awaitRefreshed(t, h, staleCtrl, staleConv, wakeCalls)
		assertTurnStaysQueued(t, h, "queued follow-up")
		if got := freshConv.sentTexts(); len(got) != 0 {
			t.Fatalf("freshConv sentTexts = %v, want empty while queue is held", got)
		}

		retried, err := h.svc.RetryTurn(ctx, testSession, "turn-1")
		if err != nil {
			t.Fatalf("RetryTurn: %v", err)
		}
		if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "first turn" {
			t.Fatalf("freshConv sentTexts after RetryTurn = %v, want [first turn]", got)
		}
		assertTurnStaysQueued(t, h, "queued follow-up")

		freshConv.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: retried.ProviderTurnID},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retried.ProviderTurnID, TurnState: domain.TurnStateCompleted},
		)
		deadline := time.Now().Add(5 * time.Second)
		for len(freshConv.sentTexts()) < 2 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := freshConv.sentTexts(); len(got) != 2 || got[1] != "queued follow-up" {
			t.Fatalf("freshConv sentTexts after retry completion = %v, want [first turn, queued follow-up]", got)
		}
	})

	t.Run("failure_holds_queue_across_refresh_until_send", func(t *testing.T) {
		ctx := context.Background()
		h, staleConv, freshConv, wakeCalls := setup(t, false, nil)
		staleCtrl := h.ctrl

		staleConv.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateFailed,
			Err:            errors.New("provider unavailable"),
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["first turn"] == domain.TurnStateFailed
		})

		awaitRefreshed(t, h, staleCtrl, staleConv, wakeCalls)
		assertTurnStaysQueued(t, h, "queued follow-up")
		if got := freshConv.sentTexts(); len(got) != 0 {
			t.Fatalf("freshConv sentTexts = %v, want empty while queue is held", got)
		}

		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "after outage", ClientMessageID: "hold-3", Origin: domain.MessageOriginHuman,
		}); err != nil {
			t.Fatalf("Send after refresh: %v", err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for len(freshConv.sentTexts()) == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := freshConv.sentTexts(); len(got) != 1 {
			t.Fatalf("freshConv sentTexts = %v, want 1 dispatched batch", got)
		}
		items := parseDeliveredBatch(t, freshConv.sentTexts()[0])
		if len(items) != 2 || items[0].Text != "queued follow-up" || items[1].Text != "after outage" {
			t.Fatalf("delivered batch = %+v, want [queued follow-up, after outage]", items)
		}
	})

	t.Run("send_during_non_dispatch_wake_drains_on_fresh_provider", func(t *testing.T) {
		ctx := context.Background()
		wakeStarted := make(chan struct{})
		releaseWake := make(chan struct{})
		h, staleConv, freshConv, wakeCalls := setup(t, false, func(wakeCtx context.Context) {
			close(wakeStarted)
			select {
			case <-releaseWake:
			case <-wakeCtx.Done():
			}
		})
		staleCtrl := h.ctrl

		staleConv.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateFailed,
			Err:            errors.New("provider unavailable"),
		})
		select {
		case <-wakeStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("background wake did not start")
		}

		queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "send during wake", ClientMessageID: "hold-during-wake", Origin: domain.MessageOriginHuman,
		})
		if err != nil || queued.State != domain.TurnStateQueued {
			t.Fatalf("Send during wake = %+v, %v; want queued", queued, err)
		}
		close(releaseWake)

		awaitRefreshed(t, h, staleCtrl, staleConv, wakeCalls)
		deadline := time.Now().Add(5 * time.Second)
		for len(freshConv.sentTexts()) == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := freshConv.sentTexts(); len(got) != 1 {
			t.Fatalf("freshConv sentTexts = %v, want 1 dispatched batch", got)
		}
		items := parseDeliveredBatch(t, freshConv.sentTexts()[0])
		if len(items) != 2 || items[0].Text != "queued follow-up" || items[1].Text != "send during wake" {
			t.Fatalf("delivered batch = %+v, want [queued follow-up, send during wake]", items)
		}
	})

	t.Run("periodic_sweep_preserves_held_queue_after_earlier_failure", func(t *testing.T) {
		ctx := context.Background()
		h, staleConv, freshConv, wakeCalls := setup(t, true, nil)
		staleCtrl := h.ctrl

		staleConv.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateFailed,
			Err:            errors.New("provider unavailable"),
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["first turn"] == domain.TurnStateFailed
		})
		deadline := time.Now().Add(2 * time.Second)
		for staleConv.backgroundChecks.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		assertTurnStaysQueued(t, h, "queued follow-up")
		if staleConv.calls.Load() != 0 || staleConv.sendCallCount() != 0 {
			t.Fatalf("stale host hibernates=%d sends=%d while background work ran, want 0/0",
				staleConv.calls.Load(), staleConv.sendCallCount())
		}

		staleConv.bgRunning.Store(false)
		h.svc.RefreshStaleEndpoints(ctx)

		awaitRefreshed(t, h, staleCtrl, staleConv, wakeCalls)
		assertTurnStaysQueued(t, h, "queued follow-up")
		if got := freshConv.sentTexts(); len(got) != 0 {
			t.Fatalf("freshConv sentTexts = %v, want empty after periodic sweep", got)
		}

		if err := h.svc.ReleaseQueued(ctx, testSession); err != nil {
			t.Fatalf("ReleaseQueued: %v", err)
		}
		deadline = time.Now().Add(5 * time.Second)
		for len(freshConv.sentTexts()) == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := freshConv.sentTexts(); len(got) != 1 || got[0] != "queued follow-up" {
			t.Fatalf("freshConv sentTexts after ReleaseQueued = %v, want [queued follow-up]", got)
		}
	})

	t.Run("timed_out_refresh_drains_queued_send_with_live_context", func(t *testing.T) {
		t.Cleanup(chatsvc.SetEndpointRefreshTimeout(60 * time.Millisecond))
		h, staleConv, _, _ := setup(t, false, nil)
		staleConv.onBackgroundCheck = func(checkCtx context.Context) {
			<-checkCtx.Done()
		}
		staleConv.backgroundErr = context.DeadlineExceeded

		staleConv.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateCompleted,
		})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return turnStateByText(t, s)["first turn"] == domain.TurnStateCompleted
		})

		deadline := time.Now().Add(3 * time.Second)
		for len(staleConv.sentTexts()) == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := staleConv.sentTexts(); len(got) != 1 || got[0] != "queued follow-up" {
			t.Fatalf("staleConv sentTexts after timed-out refresh = %v, want [queued follow-up]", got)
		}
	})
}

type blockingMergeSendConv struct {
	*hibernationConversation
	sendEntered chan struct{}
	sendRelease chan struct{}
	sendOnce    sync.Once
}

func (c *blockingMergeSendConv) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	if c.sendEntered != nil {
		c.sendOnce.Do(func() { close(c.sendEntered) })
	}
	if c.sendRelease != nil {
		select {
		case <-c.sendRelease:
		case <-ctx.Done():
			return ports.ChatTurnRef{}, ctx.Err()
		}
	}
	return c.hibernationConversation.SendTurn(ctx, msg)
}

func TestBeginMergeArchiveFencesAndRefusesInFlightSends(t *testing.T) {
	t.Run("refuses_while_send_in_flight_before_turn_started", func(t *testing.T) {
		base := &hibernationConversation{fakeConversation: newFakeConversation()}
		conv := &blockingMergeSendConv{
			hibernationConversation: base,
			sendEntered:             make(chan struct{}),
			sendRelease:             make(chan struct{}),
		}
		st := openStore(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		h := &harness{st: st, conv: conv.fakeConversation, activity: &recordingActivity{}, clock: time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)}
		var nextID atomic.Int32
		svc := chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers:  fakeRegistry{driver: fakeDriver{conv: conv}},
			Activity: h.activity, Log: slog.New(slog.DiscardHandler), Now: h.now,
			NewID: func() string { return fmt.Sprintf("merge-fence-%d", nextID.Add(1)) },
		})
		var releaseOnce sync.Once
		releaseSend := func() { releaseOnce.Do(func() { close(conv.sendRelease) }) }
		t.Cleanup(func() {
			releaseSend()
			svc.StopAll(context.Background())
		})
		if _, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}); err != nil {
			t.Fatal(err)
		}

		sendDone := make(chan error, 1)
		go func() {
			_, err := svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "keep working", ClientMessageID: "c-inflight", Origin: domain.MessageOriginHuman})
			sendDone <- err
		}()
		select {
		case <-conv.sendEntered:
		case <-ctx.Done():
			t.Fatal("send never entered provider")
		}
		if settled, err := svc.ChatSettled(ctx, testSession); err != nil || settled {
			t.Fatalf("ChatSettled during in-flight send = %v, %v; want false, nil", settled, err)
		}
		release, ok, err := svc.BeginMergeArchive(ctx, testSession, nil)
		release()
		if err != nil || ok {
			t.Fatalf("BeginMergeArchive during in-flight send = %v, %v; want false, nil", ok, err)
		}
		releaseSend()
		if err := <-sendDone; err != nil {
			t.Fatalf("in-flight Send failed: %v", err)
		}
	})

	t.Run("waits_then_returns_err_no_controller_after_stop", func(t *testing.T) {
		h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		release, ok, err := h.svc.BeginMergeArchive(ctx, testSession, nil)
		if err != nil || !ok {
			t.Fatalf("BeginMergeArchive = %v, %v; want true, nil", ok, err)
		}
		sendErr := make(chan error, 1)
		go func() {
			_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "too late", ClientMessageID: "c-late", Origin: domain.MessageOriginHuman})
			sendErr <- err
		}()
		select {
		case err := <-sendErr:
			t.Fatalf("Send finished while merge fence was held: %v", err)
		case <-time.After(50 * time.Millisecond):
		}
		if err := h.svc.StopChat(ctx, testSession); err != nil {
			t.Fatalf("StopChat: %v", err)
		}
		release()
		if err := <-sendErr; !errors.Is(err, chatsvc.ErrNoController) {
			t.Fatalf("Send after stop = %v, want ErrNoController", err)
		}
		if _, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), "c-late"); err != nil || found {
			t.Fatalf("refused message recorded: found=%v err=%v", found, err)
		}
	})

	t.Run("waits_then_succeeds_after_abort", func(t *testing.T) {
		h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		release, ok, err := h.svc.BeginMergeArchive(ctx, testSession, nil)
		if err != nil || !ok {
			t.Fatalf("BeginMergeArchive = %v, %v; want true, nil", ok, err)
		}
		sendDone := make(chan error, 1)
		go func() {
			_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "carry on", ClientMessageID: "c-abort", Origin: domain.MessageOriginHuman})
			sendDone <- err
		}()
		select {
		case err := <-sendDone:
			t.Fatalf("Send finished while merge fence was held: %v", err)
		case <-time.After(50 * time.Millisecond):
		}
		release()
		if err := <-sendDone; err != nil {
			t.Fatalf("Send after aborted fence failed: %v", err)
		}
		if _, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), "c-abort"); err != nil || !found {
			t.Fatalf("message after aborted fence missing: found=%v err=%v", found, err)
		}
	})

	t.Run("hibernated_session_holds_send_until_release", func(t *testing.T) {
		h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := h.svc.StopChat(ctx, testSession); err != nil {
			t.Fatalf("StopChat: %v", err)
		}
		rec, _, err := h.st.GetSession(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		at := h.now()
		if ok, err := h.st.SetSessionHibernated(ctx, testSession, rec.Revision, &at); err != nil || !ok {
			t.Fatalf("SetSessionHibernated = %v, %v", ok, err)
		}
		release, ok, err := h.svc.BeginMergeArchive(ctx, testSession, nil)
		if err != nil || !ok {
			t.Fatalf("BeginMergeArchive hibernated = %v, %v; want true, nil", ok, err)
		}
		sendErr := make(chan error, 1)
		go func() {
			_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "wake me", ClientMessageID: "c-hib", Origin: domain.MessageOriginHuman})
			sendErr <- err
		}()
		select {
		case err := <-sendErr:
			t.Fatalf("hibernated Send bypassed merge fence: %v", err)
		case <-time.After(50 * time.Millisecond):
		}
		rec, _, err = h.st.GetSession(ctx, testSession)
		if err != nil {
			t.Fatal(err)
		}
		rec.IsTerminated = true
		if err := h.st.UpdateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
		release()
		if err := <-sendErr; !errors.Is(err, chatsvc.ErrNoController) {
			t.Fatalf("hibernated Send after terminate = %v, want ErrNoController", err)
		}
		if _, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), "c-hib"); err != nil || found {
			t.Fatalf("hibernated refused message recorded: found=%v err=%v", found, err)
		}
	})

	t.Run("excerpt_retry_waits_for_stop_then_returns_err_no_controller", func(t *testing.T) {
		h, _ := settledHibernationHarness(t, domain.TurnStateCompleted)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		seed, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "seed", ClientMessageID: "c-excerpt-seed", Origin: domain.MessageOriginHuman,
		})
		if err != nil {
			t.Fatalf("send seed: %v", err)
		}
		h.conv.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: seed.ProviderTurnID},
			ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: seed.ProviderTurnID,
				ProviderItemID: "excerpt-source", Text: "Keep this exact sentence."},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: seed.ProviderTurnID,
				TurnState: domain.TurnStateCompleted},
		)
		snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateCompleted
		})
		source := snapshot.Messages[len(snapshot.Messages)-1]
		retryMsg := ports.ChatUserMessage{
			Text: "Use it", ClientMessageID: "c-excerpt-retry", Origin: domain.MessageOriginHuman,
			Excerpts: []ports.ChatExcerptReference{{
				ConversationID: h.ctrl.ConversationID(), MessageID: source.ID,
				Revision: source.Revision, Text: "exact sentence",
			}},
		}
		retryTurn, err := h.svc.Send(ctx, testSession, retryMsg)
		if err != nil {
			t.Fatalf("initial excerpt send: %v", err)
		}
		h.conv.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: retryTurn.ProviderTurnID},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retryTurn.ProviderTurnID,
				TurnState: domain.TurnStateCompleted},
		)
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 3 && s.Turns[2].State == domain.TurnStateCompleted
		})
		if err := h.svc.DrainQueued(ctx, testSession); err != nil {
			t.Fatalf("wait for turn release: %v", err)
		}
		release, ok, err := h.svc.BeginMergeArchive(ctx, testSession, nil)
		if err != nil || !ok {
			t.Fatalf("BeginMergeArchive = %v, %v; want true, nil", ok, err)
		}
		retryErr := make(chan error, 1)
		go func() {
			_, err := h.svc.Send(ctx, testSession, retryMsg)
			retryErr <- err
		}()
		select {
		case err := <-retryErr:
			t.Fatalf("excerpt retry bypassed merge fence: %v", err)
		case <-time.After(50 * time.Millisecond):
		}
		if err := h.svc.StopChat(ctx, testSession); err != nil {
			t.Fatalf("StopChat: %v", err)
		}
		release()
		if err := <-retryErr; !errors.Is(err, chatsvc.ErrNoController) {
			t.Fatalf("excerpt retry after stop = %v, want ErrNoController", err)
		}
	})
}

func TestBackgroundWakeWaitsForLogin(t *testing.T) {
	h, svc, resumed, calls := backgroundWakeHarness(t, func(_ context.Context, n int32) error {
		if n == 1 {
			return ports.ErrChatAuthRequired
		}
		return nil
	})
	ctx := t.Context()
	turn, err := svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "keep me", ClientMessageID: "sleeping"})
	if err != nil || turn.State != domain.TurnStateQueued {
		t.Fatalf("send: %v %v", turn.State, err)
	}
	for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond * 10) {
		waiting, err := h.st.ConversationsAwaitingLogin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(waiting) == 0 {
			continue
		}
		at := h.now().Add(time.Second)
		if cleared, err := h.st.ConfirmConversationLogin(ctx, waiting[0].ConversationID, at, at); err != nil || !cleared {
			t.Fatalf("confirm %v %v", cleared, err)
		}
		if err := svc.ReleaseQueued(ctx, testSession); err != nil {
			t.Fatal(err)
		}
		for time.Now().Before(deadline) && len(resumed.sentTexts()) == 0 {
			time.Sleep(time.Millisecond * 10)
		}
		if calls.Load() != 2 || len(resumed.sentTexts()) != 1 {
			t.Fatalf("wakes %d messages %v", calls.Load(), resumed.sentTexts())
		}
		return
	}
	t.Fatal("wake did not wait for login")
}

func TestQueuedDrainWaitsForLogin(t *testing.T) {
	var signedOut atomic.Bool
	h, conv := hibernationHarnessWith(t, "", func(opts *chatsvc.Options) {
		opts.LoginRequired = func(context.Context, domain.SessionID, domain.AgentHarness) bool { return signedOut.Load() }
	})
	ctx := t.Context()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "active", ClientMessageID: "active"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "next", ClientMessageID: "next"}); err != nil {
		t.Fatal(err)
	}
	signedOut.Store(true)
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond * 10) {
		waiting, err := h.st.ConversationsAwaitingLogin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(waiting) == 0 {
			continue
		}
		found := false
		for _, signal := range h.activity.snapshot() {
			if signal.Event == "chat.account.reauth" && signal.ControllerGeneration == h.ctrl.Generation() && signal.State == domain.ActivityWaitingInput {
				found = true
			}
		}
		if !found {
			continue
		}
		if len(conv.sentTexts()) != 1 {
			t.Fatal("sent before login")
		}
		signedOut.Store(false)
		at := h.now().Add(time.Second)
		if cleared, err := h.st.ConfirmConversationLogin(ctx, waiting[0].ConversationID, at, at); err != nil || !cleared {
			t.Fatal("confirm", err)
		}
		for range 2 {
			if err := h.svc.ReleaseQueued(ctx, testSession); err != nil {
				t.Fatal(err)
			}
		}
		if len(conv.sentTexts()) != 2 {
			t.Fatalf("sent %v", conv.sentTexts())
		}
		return
	}
	t.Fatal("queue did not wait")
}

func queueBeforeLoginRestart(t *testing.T, h *harness, svc *chatsvc.Service) domain.ConversationTurn {
	t.Helper()
	ctx := t.Context()
	turn, err := svc.QueueUserMessage(ctx, testSession, ports.ChatUserMessage{Text: "keep me", ClientMessageID: "restart"})
	if err != nil {
		t.Fatal(err)
	}
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := h.st.SetSessionHibernated(ctx, testSession, rec.Revision, nil); err != nil || !ok {
		t.Fatal("clear sleep", err)
	}
	return turn
}

func TestReleaseAfterLoginReportsRestartFailure(t *testing.T) {
	failure := errors.New("provider unavailable")
	h, svc, _, _ := backgroundWakeHarness(t, func(context.Context, int32) error { return failure })
	turn := queueBeforeLoginRestart(t, h, svc)
	if err := svc.ReleaseAfterLogin(t.Context(), testSession); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	got, err := h.st.TurnByID(t.Context(), turn.ID)
	if err != nil || got.State != domain.TurnStateFailed || !strings.Contains(got.ErrorMessage, failure.Error()) {
		t.Fatalf("restart failure: %v %q %v", got.State, got.ErrorMessage, err)
	}
}

func TestReleaseAfterLoginPreservesQueueOnRestart(t *testing.T) {
	h, svc, resumed, calls := backgroundWakeHarness(t, func(context.Context, int32) error { return nil })
	turn := queueBeforeLoginRestart(t, h, svc)
	ctx := t.Context()
	if err := h.st.RequireSessionLogin(ctx, testSession, domain.NeedsSignIn, h.now()); err != nil {
		t.Fatal(err)
	}
	at := h.now().Add(time.Second)
	if cleared, err := h.st.ConfirmConversationLogin(ctx, h.ctrl.ConversationID(), at, at); err != nil || !cleared {
		t.Fatal("login", err)
	}
	if err := h.st.SettleOrphanedTurns(ctx, testSession, "", at); err != nil {
		t.Fatal(err)
	}
	waiting, err := h.st.ConversationsAwaitingLogin(ctx)
	if err != nil || len(waiting) != 1 {
		t.Fatalf("interrupted release for %s: %v %v", turn.ID, waiting, err)
	}
	if cleared, err := h.st.ConfirmConversationLogin(ctx, waiting[0].ConversationID, at, at); err != nil || !cleared {
		t.Fatal("recover", err)
	}
	for range 2 {
		if err := svc.ReleaseAfterLogin(ctx, testSession); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 || len(resumed.sentTexts()) != 1 {
		t.Fatalf("restarts %d sends %v", calls.Load(), resumed.sentTexts())
	}
	if waiting, err := h.st.ConversationsAwaitingLogin(ctx); err != nil || len(waiting) != 0 {
		t.Fatal("still pending", waiting, err)
	}
}

func TestCancelQueuedTurnWhileSleepingForLogin(t *testing.T) {
	h, svc, resumed, calls := backgroundWakeHarness(t, func(context.Context, int32) error { return nil })
	ctx := t.Context()
	turn, err := svc.QueueUserMessage(ctx, testSession, ports.ChatUserMessage{Text: "cancel me", ClientMessageID: "cancel"})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.RequireSessionLogin(ctx, testSession, domain.NeedsSignIn, h.now()); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.QueueUserMessage(ctx, testSession, ports.ChatUserMessage{Text: "keep me", ClientMessageID: "keep"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.CancelQueuedTurn(ctx, testSession, turn.ID); err != nil {
		t.Fatal(err)
	}
	got, err := h.st.TurnByID(ctx, turn.ID)
	if err != nil || got.State != domain.TurnStateCancelled || calls.Load() != 0 {
		t.Fatalf("turn %v, wakes %d, err %v", got.State, calls.Load(), err)
	}
	at := h.now().Add(time.Second)
	if cleared, err := h.st.ConfirmConversationLogin(ctx, h.ctrl.ConversationID(), at, at); err != nil || !cleared {
		t.Fatal("login", err)
	}
	if err := svc.ReleaseAfterLogin(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline) && len(resumed.sentTexts()) == 0; {
		time.Sleep(10 * time.Millisecond)
	}
	if sent := resumed.sentTexts(); len(sent) != 1 || sent[0] != "keep me" {
		t.Fatalf("sent after login: %v", sent)
	}
}
