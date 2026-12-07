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
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	attemptTimeout := fmt.Errorf("%w: %w after %v: %w",
		ports.ErrChatHistoryLoadFailed, errNativeHistoryLoadAttemptTimeout, nativeHistoryLoadAttemptLimit, errors.New("load"))
	if !wakeTimedOut(expired, attemptTimeout) {
		t.Fatal("a history load attempt timeout past the wake deadline was not retried")
	}
	if wakeTimedOut(expired, fmt.Errorf("load: %w", ports.ErrChatHistoryLoadFailed)) {
		t.Fatal("a history load the provider refused was retried")
	}
	if wakeTimedOut(context.Background(), attemptTimeout) {
		t.Fatal("a history load attempt timeout was retried while the wake was still live")
	}
}

type agentAnswer struct{ error }

func (agentAnswer) FailureCause() string { return "agent_error" }

func TestWakeTimedOutKeepsAnAgentAnswerPastTheDeadline(t *testing.T) {
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	answer := fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, agentAnswer{errors.New("invalid params")})
	if wakeTimedOut(expired, answer) {
		t.Fatal("an answer the agent sent back was retried once the wake deadline passed")
	}
	if !wakeTimedOut(expired, fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, errors.New("peer disconnected"))) {
		t.Fatal("a failure the agent did not answer was not retried past the wake deadline")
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
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	answer := fmt.Errorf("%w: %w", context.DeadlineExceeded, agentAnswer{errors.New("refused")})
	if wakeTimedOut(context.Background(), answer) || wakeTimedOut(expired, answer) {
		t.Fatal("an answer the agent sent back was retried because a deadline was also in the chain")
	}
	if !wakeTimedOut(context.Background(), fmt.Errorf("load: %w", context.DeadlineExceeded)) {
		t.Fatal("AO's own deadline was not retried")
	}
}
