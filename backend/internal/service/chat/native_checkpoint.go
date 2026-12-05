package chat

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var nativeCheckpointSettleWindow = 3 * time.Second

// The source has stopped, but Claude writes JSONL asynchronously to its hooks.
// Retry fresh provider observations for a bounded window before launching Chat.
func verifyNativeCheckpoint(ctx context.Context, verifier ports.NativeCheckpointVerifier, request ports.NativeCheckpointRequest) (ports.NativeCheckpointBoundary, error) {
	deadline := time.Now().Add(nativeCheckpointSettleWindow)
	for {
		readCtx, cancel := context.WithTimeout(ctx, nativeHistoryLoadAttemptLimit)
		boundary, err := verifier.VerifyNativeCheckpoint(readCtx, request)
		cancel()
		if err == nil {
			return boundary, nil
		}
		if !errors.Is(err, ports.ErrChatHistoryUnsettled) {
			return ports.NativeCheckpointBoundary{}, err
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ports.NativeCheckpointBoundary{}, errors.Errorf("wait for native checkpoint: %w: %w", err, ctx.Err())
		case <-timer.C:
		}
		if !time.Now().Before(deadline) {
			var unanswered *ports.UnansweredNativeTailError
			if errors.As(err, &unanswered) {
				return unanswered.Boundary, nil
			}
			return ports.NativeCheckpointBoundary{}, errors.Errorf("wait for native checkpoint: %w: %w", err, context.DeadlineExceeded)
		}
	}
}
