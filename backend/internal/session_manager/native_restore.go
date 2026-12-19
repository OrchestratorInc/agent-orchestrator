package sessionmanager

import (
	"context"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionguard"
)

const nativeRestoreTimeout = 30 * time.Second

func (m *Manager) initializeNativeRestore(parent context.Context, original domain.SessionRecord, handle ports.RuntimeHandle, launchID string, plan ports.NativeRestoreInitialization) error {
	ctx, cancel := context.WithTimeout(parent, nativeRestoreTimeout)
	defer cancel()
	rendered, ok := m.runtime.(ports.StyledTerminalOutputReader)
	if !ok {
		return errors.New("native restore requires current rendered terminal output")
	}
	poll := func(check func(context.Context, string, string) (bool, error)) error {
		for {
			rec, err := m.getRecord(ctx, original.ID)
			if err != nil {
				return err
			}
			if rec.IsTerminated || rec.Metadata.RuntimeHandleID != handle.ID || rec.Metadata.RuntimeLaunchID != launchID {
				return errors.New("native restore generation lost")
			}
			alive, err := m.exactLaunchAlive(ctx, handle, original.ID, launchID)
			if err != nil {
				return err
			}
			if !alive {
				return errors.New("native restore process exited")
			}
			output, err := rendered.GetStyledOutput(ctx, handle, 200)
			if err != nil {
				return errors.Errorf("native restore terminal: %w", err)
			}
			ready, err := check(ctx, launchID, output)
			if err != nil {
				return err
			}
			if ready {
				return nil
			}
			if err := sleepContext(ctx, 100*time.Millisecond); err != nil {
				return err
			}
		}
	}
	if err := poll(plan.Ready); err != nil {
		return err
	}
	fence := m.exactLaunchPreWrite(original.ID, original.Harness, handle, launchID, errors.New("native restore generation lost before input"))
	outcome, err := m.messenger.DeliverUnderMutationChecked(ctx, original.ID, plan.ResumeInput(), func(writeCtx context.Context, current domain.SessionRecord) error {
		if err := fence(writeCtx, current); err != nil {
			return err
		}
		output, err := rendered.GetStyledOutput(writeCtx, handle, 200)
		if err != nil {
			return err
		}
		ready, err := plan.Ready(writeCtx, launchID, output)
		if err != nil {
			return err
		}
		if !ready {
			return errors.New("native readiness lost before resume input")
		}
		return nil
	})
	if err != nil {
		return err
	}
	if outcome != sessionguard.Sent {
		return errors.Errorf("native resume input suppressed: %v", outcome)
	}
	if err := poll(plan.Restored); err != nil {
		return err
	}
	target := strings.TrimSpace(plan.TargetID())
	if target == "" || target != plan.TargetID() {
		return errors.New("native restore did not identify its conversation")
	}
	if target != original.Metadata.AgentSessionID {
		return errors.New("native restore changed the requested conversation")
	}
	current, err := m.getRecord(ctx, original.ID)
	if err != nil {
		return err
	}
	if current.IsTerminated {
		return errors.New("native restore terminated before publication")
	}
	if err := m.exactLaunchPreWrite(original.ID, original.Harness, handle, launchID, errors.New("native restore generation lost before publication"))(ctx, current); err != nil {
		return err
	}
	if err := m.lcm.ApplyActivitySignal(ctx, original.ID, ports.ActivitySignal{ExpectedHarness: original.Harness, LaunchID: launchID, AgentSessionID: target, Event: "session-start", Valid: true, State: domain.ActivityIdle, Timestamp: m.clock()}); err != nil {
		return err
	}
	rec, err := m.getRecord(ctx, original.ID)
	if err != nil {
		return err
	}
	if rec.IsTerminated || rec.Metadata.RuntimeHandleID != handle.ID || rec.Metadata.RuntimeLaunchID != launchID || rec.Metadata.AgentSessionID != target || rec.Metadata.AgentSessionIDLaunchID != launchID {
		return errors.New("native restore identity publication not confirmed")
	}
	return nil
}

func (m *Manager) rollbackNativeInitialization(ctx context.Context, original domain.SessionRecord, handle ports.RuntimeHandle, launchID string) error {
	rec, err := m.getRecord(ctx, original.ID)
	if err != nil {
		return err
	}
	if rec.Metadata.RuntimeHandleID != handle.ID || rec.Metadata.RuntimeLaunchID != launchID {
		return errors.New("native restore cleanup ownership lost")
	}
	destroyErr := m.runtime.Destroy(ctx, handle)
	if destroyErr != nil {
		destroyErr = errors.Errorf("native restore cleanup: %w", destroyErr)
	}
	var rollbackErr error
	if original.IsTerminated {
		rollbackErr = m.lcm.MarkTerminated(ctx, original.ID)
	} else {
		rollbackErr = m.recordAgentExited(ctx, rec)
	}
	if rollbackErr != nil {
		rollbackErr = errors.Errorf("native restore quarantine: %w", rollbackErr)
	}
	return errors.Join(destroyErr, rollbackErr)
}

// The handle remains unpublished and ordinary input remains fenced throughout
// this proof. A failed witness destroys only this replacement runtime.
func (m *Manager) verifyNativeRestore(ctx context.Context, verifier ports.NativeRestoreVerifier, cfg ports.RestoreConfig, generation string, handle ports.RuntimeHandle) error {
	reader, ok := m.runtime.(ports.StyledTerminalOutputReader)
	if !ok {
		return errors.New("native restore requires a current rendered terminal")
	}
	wait := m.nativeRestoreProofWait
	if wait <= 0 {
		wait = 60 * time.Second
	}
	proofCtx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	for {
		output, err := reader.GetStyledOutput(proofCtx, handle, 32)
		if err != nil {
			// A failed read of the replacement's screen is not evidence against
			// it: retry like an unready composer until the proof deadline, and
			// report the last read failure if the deadline ends the proof.
			if proofCtx.Err() != nil {
				return errors.Join(proofCtx.Err(), err)
			}
			if sleepErr := sleepContext(proofCtx, 250*time.Millisecond); sleepErr != nil {
				return errors.Join(sleepErr, err)
			}
			continue
		}
		ready, err := verifier.VerifyNativeRestore(proofCtx, cfg, generation, output)
		if err != nil {
			return err
		}
		if ready {
			// A receipt and retained viewport survive the child. Publish identity
			// only while the exact replacement generation is still observable.
			alive, err := m.exactLaunchAlive(proofCtx, handle, domain.SessionID(cfg.Session.ID), generation)
			if err != nil {
				return errors.Errorf("native restore process verification: %w", err)
			}
			if !alive {
				return errors.New("native restore process exited before identity publication")
			}
			return nil
		}
		if err := sleepContext(proofCtx, 250*time.Millisecond); err != nil {
			return err
		}
	}
}

// exactLaunchAlive reports whether the exact AO supervisor for launchID, and
// its managed agent child, are still alive in handle.
func (m *Manager) exactLaunchAlive(ctx context.Context, handle ports.RuntimeHandle, id domain.SessionID, launchID string) (bool, error) {
	if strings.TrimSpace(handle.ID) == "" || id == "" || launchID == "" {
		return false, errors.New("target runtime handle, session, and launch are required")
	}
	inspector, ok := m.runtime.(ports.ExactSupervisedProcessInspector)
	if !ok {
		return false, errors.New("runtime cannot inspect an exact supervised launch")
	}
	return inspector.IsExactSupervisedProcessAlive(ctx, handle, ports.SupervisedProcessRef{SessionID: id, LaunchID: launchID})
}

// launchPollInterval paces the checks for a supervised launch's liveness.
const launchPollInterval = 150 * time.Millisecond

// waitForExactLaunch waits, up to launchStartWait, for the supervisor of one
// exact launch to report its agent alive. Seeing the runtime accept the start
// only proves the supervisor was created.
func (m *Manager) waitForExactLaunch(ctx context.Context, handle ports.RuntimeHandle, id domain.SessionID, launchID string) (bool, error) {
	if strings.TrimSpace(handle.ID) == "" || launchID == "" {
		return false, errors.New("target runtime handle and launch are required")
	}
	deadline := time.NewTimer(max(m.launchStartWait, launchPollInterval))
	defer deadline.Stop()
	ticker := time.NewTicker(launchPollInterval)
	defer ticker.Stop()
	var lastErr error
	for {
		probe := m.runtime.ProbeFencedRuntime(ctx, ports.FencedRuntimeRef{Handle: handle, SessionID: id, Generation: launchID})
		if probe.Liveness == ports.FencedAlive {
			return true, nil
		}
		lastErr = nil
		if probe.Liveness == ports.FencedUnknown {
			lastErr = errors.Errorf("launch ownership probe is unknown: %s", probe.Reason)
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-deadline.C:
			return false, lastErr
		case <-ticker.C:
		}
	}
}

// exactLaunchPreWrite closes the final check-then-write gap: the guard calls
// it after its durable read and immediately before the runtime write, and a
// matching row is not enough, the exact launch must still be alive.
func (m *Manager) exactLaunchPreWrite(id domain.SessionID, harness domain.AgentHarness, handle ports.RuntimeHandle, launchID string, ownershipErr error) func(context.Context, domain.SessionRecord) error {
	return func(ctx context.Context, current domain.SessionRecord) error {
		if current.ID != id || current.Harness != harness || current.Metadata.RuntimeHandleID != handle.ID || current.Metadata.RuntimeLaunchID != launchID {
			return ownershipErr
		}
		alive, err := m.exactLaunchAlive(ctx, handle, id, launchID)
		if err == nil && !alive {
			err = ownershipErr
		}
		return err
	}
}
