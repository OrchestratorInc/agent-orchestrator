package sessionmanager

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/processalive"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/procmem"
)

const (
	terminationReceiptsDirName = "terminations"
	workerRootStartSlack       = 2 * time.Second
	survivorPollTimeout        = 1 * time.Second
	survivorPollInterval       = 25 * time.Millisecond
)

// TerminationReceipt records the PIDs terminated for a session during forced daemon stop.
type TerminationReceipt struct {
	SessionID      domain.SessionID `json:"sessionId"`
	Reason         string           `json:"reason"`
	TerminatedPIDs []int            `json:"terminatedPids"`
	TerminatedAt   time.Time        `json:"terminatedAt"`
}

// TerminationReceiptPath returns the on-disk JSON path for a session's termination receipt.
func TerminationReceiptPath(dataDir string, sessionID domain.SessionID) string {
	return filepath.Join(dataDir, terminationReceiptsDirName, string(sessionID)+".json")
}

// WriteTerminationReceipt atomically persists a session's termination receipt under dataDir.
func WriteTerminationReceipt(dataDir string, receipt TerminationReceipt) error {
	if dataDir == "" || receipt.SessionID == "" {
		return nil
	}
	dir := filepath.Join(dataDir, terminationReceiptsDirName)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return errors.Errorf("create terminations dir: %w", err)
	}
	if receipt.TerminatedPIDs == nil {
		receipt.TerminatedPIDs = []int{}
	}
	payload, err := json.MarshalIndent(receipt, "", "  ")
	if err != nil {
		return errors.Errorf("marshal termination receipt for %s: %w", receipt.SessionID, err)
	}
	payload = append(payload, '\n')

	tmp, err := os.CreateTemp(dir, string(receipt.SessionID)+".*.tmp")
	if err != nil {
		return errors.Errorf("create temp termination receipt for %s: %w", receipt.SessionID, err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return errors.Errorf("write temp termination receipt for %s: %w", receipt.SessionID, err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return errors.Errorf("close temp termination receipt for %s: %w", receipt.SessionID, err)
	}
	target := TerminationReceiptPath(dataDir, receipt.SessionID)
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return errors.Errorf("install termination receipt for %s: %w", receipt.SessionID, err)
	}
	return nil
}

// ActiveWorkerIDs returns sorted IDs of active or blocked non-orchestrator worker sessions.
func (m *Manager) ActiveWorkerIDs(ctx context.Context) ([]domain.SessionID, error) {
	records, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("list active workers: %w", err)
	}
	var active []domain.SessionID
	for _, rec := range records {
		if rec.IsTerminated || rec.IsTaskPreparation || rec.HibernatedAt != nil {
			continue
		}
		if rec.Kind == domain.KindOrchestrator {
			continue
		}
		if rec.Activity.State == domain.ActivityActive || rec.Activity.State == domain.ActivityBlocked {
			active = append(active, rec.ID)
		}
	}
	slices.Sort(active)
	return active, nil
}

// ForceStopWorkersForShutdown terminates active worker process trees and writes termination receipts.
func (m *Manager) ForceStopWorkersForShutdown(
	ctx context.Context,
	dataDir string,
	hostRoot func(domain.SessionID) (ports.ProcessRoot, bool),
) ([]TerminationReceipt, error) {
	records, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("force stop workers for shutdown: %w", err)
	}
	type target struct {
		rec        domain.SessionRecord
		pids       []int
		inspectErr error
	}
	var targets []target
	var inspectFailures []error
	for _, rec := range records {
		if err := ctx.Err(); err != nil {
			inspectFailures = append(inspectFailures, errors.Errorf("force stop workers for shutdown: %w", err))
			break
		}
		if rec.IsTerminated || rec.IsTaskPreparation {
			continue
		}
		if rec.Kind == domain.KindOrchestrator {
			continue
		}
		isActive := rec.HibernatedAt == nil &&
			(rec.Activity.State == domain.ActivityActive || rec.Activity.State == domain.ActivityBlocked)
		pids, inspectErr := m.collectWorkerPIDs(ctx, rec, hostRoot)
		if !isActive && len(pids) == 0 {
			if inspectErr != nil {
				inspectFailures = append(inspectFailures, errors.Errorf("force stop worker %s: %w", rec.ID, inspectErr))
			}
			continue
		}
		targets = append(targets, target{rec: rec, pids: pids, inspectErr: inspectErr})
	}

	var mu sync.Mutex
	receipts := make([]TerminationReceipt, 0, len(targets))
	errs := make(chan error, len(targets))
	var workers sync.WaitGroup

	for _, t := range targets {
		workers.Go(func() {
			rec := t.rec
			release, shellErr := m.suspendShellTerminals(ctx, rec.ID)
			if release != nil {
				defer release()
			}
			reviewErr := m.teardownReviewerTerminal(ctx, rec.ID)
			m.clearResumeAfterQuit(rec.ID)

			var stopErr error
			if rec.Activity.State == domain.ActivityExited {
				if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat || rec.Metadata.RuntimeHandleID != "" {
					stopErr = m.releaseTerminalRuntime(ctx, rec)
					if stopErr == nil {
						stopErr = m.stopAgentController(ctx, rec)
					}
				}
			} else {
				_, stopErr = m.exitAgent(ctx, rec.ID, true, true)
				if errors.Is(stopErr, ErrAgentExited) {
					stopErr = nil
				}
			}

			terminatedPIDs, survivingPIDs := waitForPIDsExit(ctx, t.pids, survivorPollTimeout)

			cleanupErr := errors.Join(t.inspectErr, shellErr, reviewErr, stopErr)
			if cleanupErr != nil || len(survivingPIDs) > 0 {
				var receiptErr error
				if len(terminatedPIDs) > 0 {
					partial := TerminationReceipt{
						SessionID:      rec.ID,
						Reason:         "daemon_force_stop",
						TerminatedPIDs: terminatedPIDs,
						TerminatedAt:   time.Now().UTC(),
					}
					receiptErr = WriteTerminationReceipt(dataDir, partial)
					if receiptErr == nil {
						mu.Lock()
						receipts = append(receipts, partial)
						mu.Unlock()
					}
				}
				if m.logger != nil {
					m.logger.Warn("session_termination_incomplete",
						"session_id", rec.ID,
						"terminated_pids", terminatedPIDs,
						"surviving_pids", survivingPIDs,
						"error", errors.Join(cleanupErr, receiptErr),
					)
				}
				if combined := errors.Join(cleanupErr, receiptErr); combined != nil {
					if len(survivingPIDs) > 0 {
						errs <- errors.Errorf("force stop worker %s: surviving pids %v: %w", rec.ID, survivingPIDs, combined)
					} else {
						errs <- errors.Errorf("force stop worker %s: %w", rec.ID, combined)
					}
				} else {
					errs <- errors.Errorf("force stop worker %s: surviving pids %v", rec.ID, survivingPIDs)
				}
				return
			}

			receipt := TerminationReceipt{
				SessionID:      rec.ID,
				Reason:         "daemon_force_stop",
				TerminatedPIDs: terminatedPIDs,
				TerminatedAt:   time.Now().UTC(),
			}
			receiptErr := WriteTerminationReceipt(dataDir, receipt)
			if receiptErr != nil {
				errs <- errors.Errorf("force stop worker %s: %w", rec.ID, receiptErr)
				return
			}
			if m.logger != nil {
				m.logger.Info("session_terminated",
					"session_id", rec.ID,
					"reason", receipt.Reason,
					"terminated_pids", receipt.TerminatedPIDs,
				)
			}

			mu.Lock()
			receipts = append(receipts, receipt)
			mu.Unlock()
		})
	}
	workers.Wait()
	close(errs)

	slices.SortFunc(receipts, func(a, b TerminationReceipt) int {
		if a.SessionID < b.SessionID {
			return -1
		}
		if a.SessionID > b.SessionID {
			return 1
		}
		return 0
	})

	failures := inspectFailures
	for err := range errs {
		failures = append(failures, err)
	}
	return receipts, errors.Join(failures...)
}

func (m *Manager) collectWorkerPIDs(ctx context.Context, rec domain.SessionRecord, hostRoot func(domain.SessionID) (ports.ProcessRoot, bool)) ([]int, error) {
	seen := make(map[int]struct{})
	addTree := func(rootPID int) {
		if rootPID <= 0 {
			return
		}
		tree := aoprocess.Descendants(ctx, rootPID)
		if len(tree) == 0 {
			tree = []int{rootPID}
		}
		for _, pid := range tree {
			if pid > 0 {
				seen[pid] = struct{}{}
			}
		}
	}
	var boundedRoots []ports.ProcessRoot
	if hostRoot != nil {
		if root, ok := hostRoot(rec.ID); ok && root.PID > 0 {
			boundedRoots = append(boundedRoots, root)
		}
	}
	var inspectErr error
	if handleID := strings.TrimSpace(rec.Metadata.RuntimeHandleID); handleID != "" && m.runtime != nil {
		handle := ports.RuntimeHandle{ID: handleID}
		switch inspector := m.runtime.(type) {
		case ports.RuntimeProcessRootBoundInspector:
			roots, err := inspector.BoundedProcessRoots(ctx, handle)
			if err != nil {
				inspectErr = errors.Errorf("inspect bounded runtime roots: %w", err)
			} else {
				boundedRoots = append(boundedRoots, roots...)
			}
		case ports.RuntimeProcessRootInspector:
			roots, err := inspector.ProcessRootPIDs(ctx, handle)
			if err != nil {
				inspectErr = errors.Errorf("inspect runtime roots: %w", err)
			} else {
				for _, pid := range roots {
					addTree(pid)
				}
			}
		}
	}
	if len(boundedRoots) > 0 {
		needsCheck := false
		for _, root := range boundedRoots {
			if root.PID > 0 && !root.StartedBy.IsZero() {
				needsCheck = true
				break
			}
		}
		var identities map[int]procmem.Identity
		var identErr error
		if needsCheck {
			identities, identErr = procmem.Identities(ctx)
			if identErr != nil {
				inspectErr = errors.Join(inspectErr, errors.Errorf("read process identities: %w", identErr))
			}
		}
		if identErr == nil {
			for _, root := range boundedRoots {
				if root.PID <= 0 {
					continue
				}
				if !root.StartedBy.IsZero() {
					ident, ok := identities[root.PID]
					if !ok {
						continue
					}
					if ident.StartedAt.IsZero() {
						inspectErr = errors.Join(inspectErr, errors.Errorf("cannot read start time for runtime root %d", root.PID))
						continue
					}
					if ident.StartedAt.After(root.StartedBy.Add(workerRootStartSlack)) {
						continue
					}
				}
				addTree(root.PID)
			}
		}
	}
	if len(seen) == 0 {
		return nil, inspectErr
	}
	pids := make([]int, 0, len(seen))
	for pid := range seen {
		pids = append(pids, pid)
	}
	slices.Sort(pids)
	return pids, inspectErr
}

func waitForPIDsExit(ctx context.Context, pids []int, timeout time.Duration) (terminated, surviving []int) {
	terminated = make([]int, 0, len(pids))
	surviving = make([]int, 0, len(pids))
	for _, pid := range pids {
		if processalive.Alive(pid) {
			surviving = append(surviving, pid)
		} else {
			terminated = append(terminated, pid)
		}
	}
	if len(surviving) == 0 || timeout <= 0 {
		return terminated, surviving
	}
	deadline := time.Now().Add(timeout)
	ticker := time.NewTicker(survivorPollInterval)
	defer ticker.Stop()
	for len(surviving) > 0 && time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return terminated, surviving
		case <-ticker.C:
		}
		stillAlive := surviving[:0]
		for _, pid := range surviving {
			if processalive.Alive(pid) {
				stillAlive = append(stillAlive, pid)
			} else {
				terminated = append(terminated, pid)
			}
		}
		surviving = stillAlive
	}
	slices.Sort(terminated)
	return terminated, surviving
}
