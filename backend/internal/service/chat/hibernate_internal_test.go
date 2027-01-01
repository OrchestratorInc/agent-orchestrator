package chat

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestClosedChatViewTimestampExpiresAfterGrace(t *testing.T) {
	now := time.Now()
	svc := New(Options{Now: func() time.Time { return now }})
	id := domain.SessionID("closed-chat")
	svc.setViewLease(id, "view", true)
	svc.setViewLease(id, "view", false)
	if !svc.HasChatView(id) {
		t.Fatal("closing a view skipped the warm grace period")
	}
	now = now.Add(chatHibernateGrace)
	if svc.HasChatView(id) || len(svc.viewClosedAt) != 0 {
		t.Fatalf("expired view retained: %v", svc.viewClosedAt)
	}
}

func TestOpenChatsSkipsClosedViews(t *testing.T) {
	now := time.Now()
	svc := New(Options{Now: func() time.Time { return now }})
	svc.setViewLease("closed", "a", true)
	svc.setViewLease("closed", "a", false)
	svc.setViewLease("expired", "b", true)
	svc.setViewLease("open", "c", true)
	now = now.Add(chatViewLease / 2)
	svc.setViewLease("open", "c", true)
	now = now.Add(chatViewLease / 2)
	if got := svc.OpenChats(); len(got) != 1 || got[0] != "open" {
		t.Fatalf("OpenChats() = %v, want [open]", got)
	}
}

func TestWakeTimedOutRetriesAHistoryLoadThatHitItsAttemptLimit(t *testing.T) {
	expired, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	// The ACP driver reports the attempt's own deadline as a context error.
	attemptTimeout := fmt.Errorf("%w: %w after %v: %w",
		ports.ErrChatHistoryLoadFailed, errNativeHistoryLoadAttemptTimeout, nativeHistoryLoadAttemptLimit,
		fmt.Errorf("refresh ACP session history: %w", context.DeadlineExceeded))
	if !wakeTimedOut(expired, attemptTimeout) {
		t.Fatal("a history load attempt timeout past the wake deadline was not retried")
	}
	if !wakeTimedOut(context.Background(), attemptTimeout) {
		t.Fatal("a history load that hit its attempt limit was not retried while the wake was still live")
	}
	// The attempt limit alone, with no context error under it, still reads as
	// a timeout once the wake's own deadline has passed.
	bareAttemptTimeout := fmt.Errorf("%w: %w after %v: %w",
		ports.ErrChatHistoryLoadFailed, errNativeHistoryLoadAttemptTimeout, nativeHistoryLoadAttemptLimit, errors.New("load"))
	if !wakeTimedOut(expired, bareAttemptTimeout) {
		t.Fatal("a history load attempt timeout with no context error past the wake deadline was not retried")
	}
	if wakeTimedOut(expired, fmt.Errorf("load: %w", ports.ErrChatHistoryLoadFailed)) {
		t.Fatal("a history load the provider refused was retried")
	}
}

type agentAnswer struct{ error }

func (agentAnswer) FailureCause() string { return "agent_error" }

func TestWakeTimedOutKeepsAnAgentAnswerPastTheDeadline(t *testing.T) {
	expired, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	answer := fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, agentAnswer{errors.New("invalid params")})
	if wakeTimedOut(expired, answer) {
		t.Fatal("an answer the agent sent back was retried once the wake deadline passed")
	}
	if !wakeTimedOut(expired, fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, errors.New("peer disconnected"))) {
		t.Fatal("a failure the agent did not answer was not retried past the wake deadline")
	}
}

func TestWakeTimedOutSkipsCancellation(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, expire := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer expire()
	if wakeTimedOut(expired, fmt.Errorf("initialize: %w", context.Canceled)) {
		t.Fatal("a canceled request was retried after the wake deadline passed")
	}
	if wakeTimedOut(cancelled, context.DeadlineExceeded) || wakeTimedOut(cancelled, errors.New("peer disconnected")) {
		t.Fatal("a canceled wake was retried")
	}
}

// An initialize that ran out its own handshake limit while the wake attempt
// still had time is retried, as the agent never answered it.
func TestWakeTimedOutRetriesAnInitializeThatHitItsOwnDeadline(t *testing.T) {
	err := fmt.Errorf("ACP initialize did not respond: %w: %w", context.DeadlineExceeded, errors.New("internal error"))
	if !wakeTimedOut(context.Background(), err) {
		t.Fatal("an initialize that hit its own deadline was not retried")
	}
	if wakeTimedOut(context.Background(), fmt.Errorf("%w: ACP initialize: %w", ports.ErrChatDriverIncompatible, agentAnswer{errors.New("method not found")})) {
		t.Fatal("an initialize the agent refused was retried")
	}
}

// An answer the agent sent back keeps its meaning even when a deadline error
// also ended up in the chain, so the wake does not ask the agent again.
func TestWakeTimedOutKeepsAnAgentAnswerThatArrivedWithADeadline(t *testing.T) {
	expired, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	answer := fmt.Errorf("%w: %w", context.DeadlineExceeded, agentAnswer{errors.New("refused")})
	if wakeTimedOut(context.Background(), answer) || wakeTimedOut(expired, answer) {
		t.Fatal("an answer the agent sent back was retried because a deadline was also in the chain")
	}
	stale := fmt.Errorf("%w: %w", context.DeadlineExceeded, ports.ErrModelLoginChanged)
	if wakeTimedOut(expired, stale) || promptWakeRetryable(stale) {
		t.Fatal("a login change must wait for a new selection")
	}
	if !wakeTimedOut(context.Background(), fmt.Errorf("load: %w", context.DeadlineExceeded)) {
		t.Fatal("AO's own deadline was not retried")
	}
}

type answeringRefresher struct {
	ports.ChatHistoryReader
	err error
}

// RefreshHistory replies only once the attempt's own limit has passed.
func (r answeringRefresher) RefreshHistory(ctx context.Context) ([]ports.ChatEvent, error) {
	<-ctx.Done()
	return nil, r.err
}

// A history refusal that arrives after the refresh attempt's limit is still
// the agent's answer: it is not turned into an attempt timeout, so the wake
// does not load the history again. A refresh with no answer still is.
func TestRefreshAttemptKeepsAnAgentAnswerThatArrivedAfterItsLimit(t *testing.T) {
	defer SetNativeHistoryLoadAttemptLimit(10 * time.Millisecond)()
	expired, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()

	refusal := agentAnswer{errors.New("history refused")}
	_, err := refreshNativeHistoryAttempt(context.Background(), answeringRefresher{err: refusal})
	if !errors.Is(err, refusal) {
		t.Fatalf("refresh error = %v, want the agent's refusal %v", err, refusal)
	}
	if errors.Is(err, errNativeHistoryLoadAttemptTimeout) || wakeTimedOut(expired, err) {
		t.Fatalf("refresh error = %v, an answer after the attempt limit must not be retried as a timeout", err)
	}

	_, err = refreshNativeHistoryAttempt(context.Background(), answeringRefresher{err: errors.New("no reply")})
	if !errors.Is(err, errNativeHistoryLoadAttemptTimeout) || !wakeTimedOut(expired, err) {
		t.Fatalf("refresh error = %v, a refresh that hit its attempt limit must still be retried", err)
	}
}

func TestPromptRefreshStopsIdleOrchestratorsOnly(t *testing.T) {
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	s := &Service{now: func() time.Time { return now }}
	idle := domain.SessionRecord{
		ID: "orch", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)},
		Metadata: domain.SessionMetadata{ProviderConversationID: "thread"},
	}
	refresh := hibernateOptions{promptRefresh: true, ignoreViews: true, minIdle: chatHibernateGrace}

	if !refresh.enabled(s, idle) {
		t.Fatal("a prompt refresh must run whatever the hibernation setting")
	}
	if !refresh.eligible(s, idle) {
		t.Fatal("an idle orchestrator should restart for a new prompt")
	}
	if (hibernateOptions{}).eligible(s, idle) {
		t.Fatal("idle hibernation must still keep orchestrators running")
	}

	busy := idle
	busy.Activity.State = domain.ActivityActive
	if refresh.eligible(s, busy) {
		t.Fatal("a turn in progress must keep the provider")
	}
	recent := idle
	recent.Activity.LastActivityAt = now.Add(-time.Second)
	if refresh.eligible(s, recent) {
		t.Fatal("a session active seconds ago is not quiet yet")
	}
}
