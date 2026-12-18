package sessionmanager

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

type agentOperationKind string

const (
	agentOperationExit              agentOperationKind = "exit"
	agentOperationResume            agentOperationKind = "resume"
	agentOperationHibernate         agentOperationKind = "hibernate"
	agentOperationKill              agentOperationKind = "kill"
	agentOperationRestore           agentOperationKind = "restore"
	agentOperationRetire            agentOperationKind = "retire"
	agentOperationReconcile         agentOperationKind = "reconcile"
	agentOperationInterfaceRecovery agentOperationKind = "interface_recovery"
	agentOperationProviderSwitch    agentOperationKind = "provider_switch"
)

var errAgentOperationInProgress = errors.New("session: another exclusive operation is in progress")

var _ sessionguard.InputLease = (*Manager)(nil)

// AcquireSessionInput atomically admits one pane write unless an exclusive
// operation already owns the AO session. The returned release is idempotent;
// callers hold it through the underlying pane write so a later mutation can
// close admission and wait for every already-admitted write to finish.
func (m *Manager) AcquireSessionInput(id domain.SessionID) (release func(), ok bool) {
	id = domain.SessionID(strings.TrimSpace(string(id)))
	m.agentOpMu.Lock()
	if m.serializedInput[id] && m.inputLeases[id] != 0 {
		m.agentOpMu.Unlock()
		return nil, false
	}
	if m.agentOperationActiveLocked(id) {
		m.agentOpMu.Unlock()
		return nil, false
	}
	if m.inputLeases[id] == 0 {
		m.inputDrained[id] = make(chan struct{})
		if m.inputLeaseSince == nil {
			m.inputLeaseSince = make(map[domain.SessionID]time.Time)
		}
		m.inputLeaseSince[id] = time.Now()
	}
	m.inputLeases[id]++
	m.agentOpMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() { m.releaseSessionInput(id) })
	}, true
}

// No durable reads belong in lease acquisition. Prepare sets this before
// launch; the first guarded paste also sets it after detached-host adoption.
// That paste fails closed if another already-admitted writer is still active.
func (m *Manager) enableSerializedInput(id domain.SessionID) bool {
	m.agentOpMu.Lock()
	defer m.agentOpMu.Unlock()
	if m.serializedInput == nil {
		m.serializedInput = make(map[domain.SessionID]bool)
	}
	m.serializedInput[id] = true
	return m.inputLeases[id] <= 1
}

func (m *Manager) forgetSerializedInput(id domain.SessionID) {
	m.agentOpMu.Lock()
	defer m.agentOpMu.Unlock()
	delete(m.serializedInput, id)
}

// ValidateSessionMessageInput runs while the shared input lease excludes native
// keystrokes and runtime replacement for an opted-in harness.
func (m *Manager) ValidateSessionMessageInput(ctx context.Context, rec domain.SessionRecord, message string) error {
	if m.agents == nil || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI {
		return nil
	}
	agent, found := m.agents.Agent(rec.Harness)
	if !found {
		return nil
	}
	guard, guarded := agent.(ports.TerminalMessageInputGuard)
	if !guarded {
		return nil
	}
	if !m.enableSerializedInput(rec.ID) {
		return errors.WithStack(ports.ErrTerminalMessageNotReady)
	}
	reader, available := m.runtime.(ports.StyledTerminalOutputReader)
	if !available {
		return errors.New("current rendered terminal is unavailable")
	}
	output, err := reader.GetStyledOutput(ctx, ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID}, 32)
	if err != nil {
		return err
	}
	return guard.ValidateTerminalMessage(output, message)
}

func (m *Manager) releaseSessionInput(id domain.SessionID) {
	m.agentOpMu.Lock()
	defer m.agentOpMu.Unlock()
	count := m.inputLeases[id]
	if count <= 1 {
		delete(m.inputLeases, id)
		delete(m.inputLeaseSince, id)
		if drained := m.inputDrained[id]; drained != nil {
			close(drained)
			delete(m.inputDrained, id)
		}
		return
	}
	m.inputLeases[id] = count - 1
}

// SessionMutationInProgress is consumed by observation-driven lifecycle paths
// that must not independently terminate a session while AO is replacing or
// relaunching its provider process. A live interface or account transition is
// one: between its source stop and the target's spawn the session's runtime is
// dead by design, and a same-mode move stays probeable all through it.
func (m *Manager) SessionMutationInProgress(id domain.SessionID) bool {
	id = domain.SessionID(strings.TrimSpace(string(id)))
	m.agentOpMu.Lock()
	active := m.agentOperationActiveLocked(id)
	m.agentOpMu.Unlock()
	if active {
		return true
	}
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	_, live := m.transitions[id]
	return live
}

func (m *Manager) agentOperationActiveLocked(id domain.SessionID) bool {
	_, ok := m.agentOperations[id]
	_, deferred := m.deferredInterfaceRecovery[id]
	return ok || deferred
}

// beginAgentOperation closes input admission before waiting for already-issued
// leases. Because both actions share agentOpMu, a pane write is either fully
// admitted before the operation (and drained) or rejected after it; there is
// no interval in which it can pass a boolean check and write into the new
// provider generation.
func (m *Manager) beginAgentOperation(ctx context.Context, id domain.SessionID, kind agentOperationKind) error {
	return m.admitAgentOperation(ctx, id, kind, admissionWait{})
}

// beginKillOperation is Kill's admission. Unlike the workspace-cleanup and
// delete paths that share agentOperationKill, it also waits, bounded, for an
// in-flight resume. That resume is usually a wake started by the user opening
// the session they are now archiving.
func (m *Manager) beginKillOperation(ctx context.Context, id domain.SessionID) error {
	return m.admitAgentOperation(ctx, id, agentOperationKill, admissionWait{
		holders: []agentOperationKind{agentOperationResume},
		limit:   m.killResumeWaitLimit(),
	})
}

// beginExitOperation is ExitAgent's admission. Starting the agent (a wake on
// open, a resume, an update), restoring the session and checking it after a
// restart all end on their own, so the stop waits for them, bounded, and then
// stops whatever agent they left. An archive, a retirement, a provider switch
// or another exit still refuses at once.
func (m *Manager) beginExitOperation(ctx context.Context, id domain.SessionID) error {
	return m.admitAgentOperation(ctx, id, agentOperationExit, admissionWait{
		holders: []agentOperationKind{agentOperationResume, agentOperationRestore, agentOperationReconcile, agentOperationInterfaceRecovery},
		limit:   m.exitWaitLimit(),
	})
}

// beginQuitExitOperation is the stop of an app quit or daemon shutdown. It
// waits for a hibernation, as every operation does, but refuses anything else
// at once, so one held session cannot spend the shutdown budget the chat
// teardown after it still needs.
func (m *Manager) beginQuitExitOperation(ctx context.Context, id domain.SessionID) error {
	return m.beginAgentOperation(ctx, id, agentOperationExit)
}

// admissionWait names the operations an admission waits for instead of
// refusing, and how long it waits for them in all. Every operation also waits
// for a hibernation, which ends once its bounded shutdown does.
type admissionWait struct {
	holders []agentOperationKind
	limit   time.Duration
}

// agentOperationBusyError is an admission's refusal, naming the operation
// that held the session. It matches errAgentOperationInProgress.
type agentOperationBusyError struct {
	holder agentOperationKind
}

func (e *agentOperationBusyError) Error() string {
	return errAgentOperationInProgress.Error() + " (" + string(e.holder) + ")"
}

func (e *agentOperationBusyError) Unwrap() error { return errAgentOperationInProgress }

// agentOperationHolderLocked names the operation holding id's slot. A deferred
// interface recovery holds it with no operation recorded.
func (m *Manager) agentOperationHolderLocked(id domain.SessionID) agentOperationKind {
	if holder := m.agentOperations[id]; holder != "" {
		return holder
	}
	return agentOperationInterfaceRecovery
}

// agentSlotReleasedLocked returns a channel closed the next time id's slot is
// released. Taken under agentOpMu with the holder it waits on, so a release
// after the caller unlocks cannot be missed.
func (m *Manager) agentSlotReleasedLocked(id domain.SessionID) <-chan struct{} {
	if m.agentSlotReleased == nil {
		m.agentSlotReleased = make(map[domain.SessionID]chan struct{})
	}
	released := m.agentSlotReleased[id]
	if released == nil {
		released = make(chan struct{})
		m.agentSlotReleased[id] = released
	}
	return released
}

func (m *Manager) signalAgentSlotReleasedLocked(id domain.SessionID) {
	if released := m.agentSlotReleased[id]; released != nil {
		close(released)
		delete(m.agentSlotReleased, id)
	}
}

func (m *Manager) admitAgentOperation(ctx context.Context, id domain.SessionID, kind agentOperationKind, wait admissionWait) error {
	var drained <-chan struct{}
	var holder agentOperationKind
	var waitedSince time.Time
	var deadline *time.Timer
	expired := false
	defer func() {
		if deadline != nil {
			deadline.Stop()
		}
	}()
	for {
		m.agentOpMu.Lock()
		// Rechecked on every pass: a wait below can outlast the caller's
		// deadline, and a slot freed at that moment must not be claimed late.
		if err := ctx.Err(); err != nil {
			m.agentOpMu.Unlock()
			return err
		}
		if m.agentOperationActiveLocked(id) {
			holder = m.agentOperationHolderLocked(id)
			// Background cleanup yields to every explicit operation once its
			// bounded shutdown completes; it must not make Kill/Switch fail.
			yields := holder == agentOperationHibernate && kind != agentOperationHibernate
			// Opening a hibernated Chat session wakes it, and the wake holds
			// a resume for as long as the provider takes to reload the
			// conversation. An archive or a stop clicked meanwhile must not
			// fail for work the user did not start: wait for it, bounded so a
			// wedged holder still leaves the operation most of its budget.
			bounded := slices.Contains(wait.holders, holder)
			if bounded && expired {
				m.agentOpMu.Unlock()
				m.agentWaitLogger().Warn("agent operation gave up waiting for another operation to finish",
					"sessionID", id, "operation", kind, "holder", holder, "waited", wait.limit)
				return &agentOperationBusyError{holder: holder}
			}
			if !yields && !bounded {
				m.agentOpMu.Unlock()
				return &agentOperationBusyError{holder: holder}
			}
			released := m.agentSlotReleasedLocked(id)
			m.agentOpMu.Unlock()
			var expiry <-chan time.Time
			if bounded {
				if deadline == nil {
					deadline = time.NewTimer(wait.limit)
				}
				expiry = deadline.C
			}
			if waitedSince.IsZero() {
				waitedSince = time.Now()
			}
			select {
			case <-released:
			case <-expiry:
				expired = true
			case <-ctx.Done():
				m.agentWaitLogger().Warn("agent operation gave up waiting for another operation to finish",
					"sessionID", id, "operation", kind, "holder", holder, "error", ctx.Err())
				return ctx.Err()
			}
			continue
		}
		m.agentOperations[id] = kind
		drained = m.inputDrained[id]
		m.agentOpMu.Unlock()
		break
	}
	if !waitedSince.IsZero() {
		m.agentWaitLogger().Info("agent operation waited for another operation to finish",
			"sessionID", id, "operation", kind, "holder", holder, "waited", time.Since(waitedSince).Round(time.Millisecond))
	}
	if drained == nil {
		return nil
	}
	waitStarted := time.Now()
	select {
	case <-drained:
		return nil
	case <-ctx.Done():
		// A lease that outlives the whole wait usually belongs to a write that
		// is itself waiting on this operation, such as a relay into a sleeping
		// Chat session that has to wake it first.
		m.agentOpMu.Lock()
		leases := m.inputLeases[id]
		var heldFor time.Duration
		if since, ok := m.inputLeaseSince[id]; ok {
			heldFor = time.Since(since).Round(time.Millisecond)
		}
		m.agentOpMu.Unlock()
		m.endAgentOperation(id, kind)
		m.agentWaitLogger().Warn("agent operation gave up waiting for session input to drain",
			"sessionID", id, "operation", kind, "waited", time.Since(waitStarted).Round(time.Millisecond),
			"inputLeases", leases, "oldestLeaseHeldFor", heldFor, "error", ctx.Err())
		return ctx.Err()
	}
}

// killResumeWaitBudget bounds how long Kill waits for an in-flight resume (a wake)
// before reporting the session busy. A Chat wake normally finishes in seconds;
// 30s leaves Kill 60s of its 90s teardown budget and keeps the archive request
// inside the REST layer's 60s timeout.
const killResumeWaitBudget = 30 * time.Second

func (m *Manager) killResumeWaitLimit() time.Duration {
	if m.killResumeWait > 0 {
		return m.killResumeWait
	}
	return killResumeWaitBudget
}

// exitWaitBudget bounds how long ExitAgent waits for a wake, restore or
// startup check to finish before reporting what holds the session. Like Kill's,
// it keeps the stop inside the REST layer's 60s timeout.
const exitWaitBudget = 30 * time.Second

func (m *Manager) exitWaitLimit() time.Duration {
	if m.exitWait > 0 {
		return m.exitWait
	}
	return exitWaitBudget
}

// Some tests build a Manager without New, so the logger may be unset.
func (m *Manager) agentWaitLogger() *slog.Logger {
	if m.logger == nil {
		return slog.Default()
	}
	return m.logger
}

// beginAgentOperations reserves every currently-unowned session before waiting
// for any admitted input to drain. Startup reconciliation uses this batch form
// so candidates queued behind its worker limit are fenced just as early as the
// candidates already being probed.
func (m *Manager) beginAgentOperations(ctx context.Context, ids []domain.SessionID, kind agentOperationKind) ([]domain.SessionID, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	type reservation struct {
		id      domain.SessionID
		drained <-chan struct{}
	}
	reservations := make([]reservation, 0, len(ids))
	m.agentOpMu.Lock()
	for _, id := range ids {
		id = domain.SessionID(strings.TrimSpace(string(id)))
		if id == "" || m.agentOperationActiveLocked(id) {
			continue
		}
		m.agentOperations[id] = kind
		reservations = append(reservations, reservation{id: id, drained: m.inputDrained[id]})
	}
	m.agentOpMu.Unlock()

	for _, reservation := range reservations {
		if reservation.drained == nil {
			continue
		}
		select {
		case <-reservation.drained:
		case <-ctx.Done():
			for _, reserved := range reservations {
				m.endAgentOperation(reserved.id, kind)
			}
			return nil, ctx.Err()
		}
	}
	acquired := make([]domain.SessionID, 0, len(reservations))
	for _, reservation := range reservations {
		acquired = append(acquired, reservation.id)
	}
	return acquired, nil
}

func (m *Manager) endAgentOperation(id domain.SessionID, kind agentOperationKind) {
	m.agentOpMu.Lock()
	defer m.agentOpMu.Unlock()
	if current, ok := m.agentOperations[id]; ok && current == kind {
		delete(m.agentOperations, id)
		m.resumeDeferredInterfaceRecoveryLocked(id)
		m.signalAgentSlotReleasedLocked(id)
	}
}

// The deferred fence survives the foreign operation's release. Recovery, not
// that operation, is responsible for reopening input after its durable commit.
func (m *Manager) resumeDeferredInterfaceRecoveryLocked(id domain.SessionID) {
	transitionID, deferred := m.deferredInterfaceRecovery[id]
	if !deferred {
		return
	}
	if err := m.beginAgentSwitchAttempt(); err != nil {
		return // Preserve the fence for the next boot after shutdown admission closes.
	}
	go func() {
		defer m.agentSwitchWorkers.Done()
		recovered, err := m.recoverInterfaceTransitions(m.backgroundContext, transitionID)
		if err != nil {
			m.logger.Error("interface transition: deferred recovery failed", "sessionID", id, "error", err)
		} else if len(recovered) == 0 {
			// The exact obligation was cancelled/settled before the worker read it.
			m.agentOpMu.Lock()
			if m.deferredInterfaceRecovery[id] == transitionID {
				delete(m.deferredInterfaceRecovery, id)
				m.signalAgentSlotReleasedLocked(id)
			}
			m.agentOpMu.Unlock()
		}
	}()
}

func (m *Manager) waitForResumeToEnd(ctx context.Context, id domain.SessionID) error {
	deadline := time.NewTimer(m.killResumeWaitLimit())
	defer deadline.Stop()
	expired := false
	for {
		m.agentOpMu.Lock()
		resuming := m.agentOperations[id] == agentOperationResume
		var released <-chan struct{}
		if resuming {
			released = m.agentSlotReleasedLocked(id)
		}
		m.agentOpMu.Unlock()
		if !resuming {
			return nil
		}
		if expired {
			return ErrResumeInProgress
		}
		select {
		case <-released:
		case <-deadline.C:
			expired = true
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (m *Manager) beginAgentResume(ctx context.Context, id domain.SessionID) error {
	waitCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	err := m.beginAgentOperation(waitCtx, id, agentOperationResume)
	if errors.Is(err, errAgentOperationInProgress) {
		return ErrResumeInProgress
	}
	return err
}

func (m *Manager) endAgentResume(id domain.SessionID) {
	m.endAgentOperation(id, agentOperationResume)
}
