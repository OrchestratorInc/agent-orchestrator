package chat

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type ctxRecordingBinder struct{ errs []error }

func (b *ctxRecordingBinder) BindLiveSession(ctx context.Context, _ domain.SessionID) error {
	b.errs = append(b.errs, ctx.Err())
	return nil
}

func TestBindSwitchedUsageOutlivesAnExpiredSwitchDeadline(t *testing.T) {
	binder := &ctxRecordingBinder{}
	svc := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	svc.SetSessionUsageBinder(binder)
	expired, cancel := context.WithTimeout(context.Background(), 0)
	defer cancel()
	<-expired.Done()

	svc.bindSwitchedUsage(expired, "session-1")

	if len(binder.errs) != 1 || binder.errs[0] != nil {
		t.Fatalf("bind context errors = %v, want one bind with a live context", binder.errs)
	}
}
