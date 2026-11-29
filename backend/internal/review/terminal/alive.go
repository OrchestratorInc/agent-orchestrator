// Package terminal identifies the process serving a terminal reviewer.
package terminal

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Runtime supplies the liveness probes used for terminal reviewer launches.
type Runtime interface {
	ports.RuntimeChildInspector
	ports.ExactSupervisedProcessInspector
	ports.SupervisedProcessRecordInspector
}

// Alive probes the recorded reviewer launch. Errors are inconclusive.
func Alive(ctx context.Context, rt Runtime, handleID, launchID string) (bool, error) {
	if handleID == "" {
		return false, nil
	}
	if strings.TrimSpace(launchID) != "" {
		handle := ports.RuntimeHandle{ID: handleID}
		ref := ports.SupervisedProcessRef{
			SessionID: domain.SessionID(handleID),
			LaunchID:  launchID,
		}
		tracked, err := rt.HasSupervisedProcessRecord(ctx, handle)
		if err != nil {
			return false, err
		}
		if !tracked {
			if probe, ok := rt.(interface {
				IsUnsupervisedReviewerAlive(context.Context, ports.RuntimeHandle) (bool, error)
			}); ok {
				return probe.IsUnsupervisedReviewerAlive(ctx, handle)
			}
			return rt.IsChildAlive(ctx, handle)
		}
		return rt.IsExactSupervisedProcessAlive(ctx, handle, ref)
	}
	return rt.IsChildAlive(ctx, ports.RuntimeHandle{ID: handleID})
}
