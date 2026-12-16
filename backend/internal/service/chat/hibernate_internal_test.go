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

func TestWakeTimedOutDistinguishesInitializeDeadlineFromCancellation(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, expire := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer expire()
	for _, tc := range []struct {
		name string
		ctx  context.Context
		err  error
		want bool
	}{
		{"inner deadline", context.Background(), context.DeadlineExceeded, true},
		{"inner cancellation with time left", context.Background(), context.Canceled, false},
		{"inner cancellation when wake deadline passes", expired, context.Canceled, false},
		{"cancelled wake", cancelled, errors.New("peer disconnected"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := fmt.Errorf("%w: initialize: %w", ports.ErrChatResumeFailed, tc.err)
			if got := wakeTimedOut(tc.ctx, err); got != tc.want {
				t.Fatalf("wakeTimedOut() = %v, want %v", got, tc.want)
			}
		})
	}
}
