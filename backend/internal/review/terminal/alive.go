// Package terminal identifies the process serving a terminal reviewer.
package terminal

import (
	"context"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Runtime supplies the liveness probes used for terminal reviewer launches.
type Runtime interface {
	ports.RuntimeChildInspector
	ports.ExactSupervisedProcessInspector
	ports.SupervisedProcessRecordInspector
}

// MaintenanceRuntime provides exact-generation evidence and the fallback
// needed for terminal reviewers created before generations were recorded.
type MaintenanceRuntime interface {
	ports.RuntimeChildInspector
	ports.FencedRuntimeProber
}

type unsupervisedReviewerInspector interface {
	IsUnsupervisedReviewerAlive(context.Context, ports.RuntimeHandle) (bool, error)
}

// Alive asks whether a terminal launcher can continue a reviewer. A false
// result without an error can mean that the exact launch generation no longer
// matches, not that the pane is unused. Maintenance uses BlocksMaintenance.
func Alive(ctx context.Context, rt Runtime, handleID, launchID string) (bool, error) {
	if handleID == "" {
		return false, nil
	}
	handle := ports.RuntimeHandle{ID: handleID}
	if strings.TrimSpace(launchID) == "" {
		return unsupervisedReviewerAlive(ctx, rt, handle)
	}
	tracked, err := rt.HasSupervisedProcessRecord(ctx, handle)
	if err != nil {
		return false, err
	}
	if !tracked {
		return unsupervisedReviewerAlive(ctx, rt, handle)
	}
	return rt.IsExactSupervisedProcessAlive(ctx, handle, ports.SupervisedProcessRef{
		SessionID: domain.SessionID(handleID),
		LaunchID:  launchID,
	})
}

func unsupervisedReviewerAlive(ctx context.Context, rt ports.RuntimeChildInspector, handle ports.RuntimeHandle) (bool, error) {
	if probe, ok := rt.(unsupervisedReviewerInspector); ok {
		return probe.IsUnsupervisedReviewerAlive(ctx, handle)
	}
	return rt.IsChildAlive(ctx, handle)
}

// BlocksMaintenance retains the reviewer when its ownership is uncertain.
// Unlike the continuation probe, a generation mismatch is never proof of exit.
func BlocksMaintenance(ctx context.Context, rt MaintenanceRuntime, handleID, launchID string) bool {
	if handleID == "" {
		return true
	}
	handle := ports.RuntimeHandle{ID: handleID}
	if strings.TrimSpace(launchID) == "" {
		// No generation was recorded for some legacy panes. The runtime's
		// legacy probe distinguishes the actual workload from the preserved shell.
		alive, err := unsupervisedReviewerAlive(ctx, rt, handle)
		return err != nil || alive
	}
	result := rt.ProbeFencedRuntime(ctx, ports.FencedRuntimeRef{
		Handle: handle, SessionID: domain.SessionID(handleID), Generation: launchID,
	})
	if result.Liveness != ports.FencedDead {
		return true
	}
	// A dead exact workload doesn't rule out a separate manual workload in
	// a preserved pane. Adapters with a process-aware legacy probe can also
	// check that, without treating the preserved shell alone as live work.
	if probe, ok := rt.(unsupervisedReviewerInspector); ok {
		alive, err := probe.IsUnsupervisedReviewerAlive(ctx, handle)
		return err != nil || alive
	}
	return false
}
