package sessionmanager

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

func newInputLeaseTestManager() *Manager {
	return &Manager{
		agentOperations: make(map[domain.SessionID]agentOperationKind),
		inputLeases:     make(map[domain.SessionID]int),
		inputDrained:    make(map[domain.SessionID]chan struct{}),
	}
}

func TestAgentOperationDrainHonorsContextAndReopensAdmission(t *testing.T) {
	m := newInputLeaseTestManager()
	release, ok := m.AcquireSessionInput("worker-1")
	if !ok {
		t.Fatal("initial input lease was refused")
	}

	ctx, cancel := context.WithCancel(context.Background())
	beginDone := make(chan error, 1)
	go func() {
		beginDone <- m.beginAgentOperation(ctx, "worker-1", agentOperationRestore)
	}()
	eventuallySessionInput(t, time.Second, func() bool { return m.SessionMutationInProgress("worker-1") })
	cancel()
	if err := <-beginDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("begin operation error = %v, want context.Canceled", err)
	}
	if m.SessionMutationInProgress("worker-1") {
		t.Fatal("cancelled operation left input admission closed")
	}
	release()
}

func TestAgentOperationAndInputLeaseAreScopedPerSession(t *testing.T) {
	m := newInputLeaseTestManager()
	if err := m.beginAgentOperation(context.Background(), "worker-1", agentOperationKill); err != nil {
		t.Fatalf("begin worker-1 operation: %v", err)
	}
	defer m.endAgentOperation("worker-1", agentOperationKill)

	if _, ok := m.AcquireSessionInput("worker-1"); ok {
		t.Fatal("worker-1 input admitted during its mutation")
	}
	release, ok := m.AcquireSessionInput("worker-2")
	if !ok {
		t.Fatal("worker-2 input was incorrectly gated by worker-1 mutation")
	}
	release()
	if err := m.beginAgentOperation(context.Background(), "worker-2", agentOperationRestore); err != nil {
		t.Fatalf("worker-2 operation was incorrectly blocked: %v", err)
	}
	m.endAgentOperation("worker-2", agentOperationRestore)
}

func TestResumeWaitsForHibernation(t *testing.T) {
	m := newInputLeaseTestManager()
	id := domain.SessionID("worker-1")
	if err := m.beginAgentOperation(context.Background(), id, agentOperationHibernate); err != nil {
		t.Fatal(err)
	}
	resumed := make(chan error, 1)
	go func() { resumed <- m.beginAgentResume(context.Background(), id) }()
	select {
	case err := <-resumed:
		t.Fatalf("resume overtook hibernation: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	m.endAgentOperation(id, agentOperationHibernate)
	if err := <-resumed; err != nil {
		t.Fatal(err)
	}
	m.endAgentResume(id)
}

func TestExplicitOperationsWaitForHibernation(t *testing.T) {
	for _, kind := range []agentOperationKind{agentOperationKill, agentOperationExit, agentOperationProviderSwitch, agentOperationRestore} {
		t.Run(string(kind), func(t *testing.T) {
			m := newInputLeaseTestManager()
			id := domain.SessionID("worker-1")
			if err := m.beginAgentOperation(context.Background(), id, agentOperationHibernate); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			acquired := make(chan error, 1)
			go func() { acquired <- m.beginAgentOperation(ctx, id, kind) }()
			select {
			case err := <-acquired:
				t.Fatalf("explicit operation failed/overtook hibernation: %v", err)
			case <-time.After(30 * time.Millisecond):
			}
			m.endAgentOperation(id, agentOperationHibernate)
			if err := <-acquired; err != nil {
				t.Fatal(err)
			}
			m.endAgentOperation(id, kind)
		})
	}
}

// Opening a hibernated Chat session wakes it under a resume. An archive
// clicked during that wake must wait for it rather than fail (#8645).
func TestKillWaitsForInFlightResume(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := newInputLeaseTestManager()
		id := domain.SessionID("worker-1")
		if err := m.beginAgentResume(context.Background(), id); err != nil {
			t.Fatal(err)
		}
		killed := make(chan error, 1)
		go func() { killed <- m.beginKillOperation(context.Background(), id) }()
		// Kill has either returned or is parked in its poll for the resume.
		synctest.Wait()
		select {
		case err := <-killed:
			t.Fatalf("kill failed/overtook the in-flight resume: %v", err)
		default:
		}
		m.endAgentResume(id)
		if err := <-killed; err != nil {
			t.Fatalf("kill after resume finished: %v", err)
		}
		m.endAgentOperation(id, agentOperationKill)
	})
}

// Kill waits on the slot's release and a deadline timer, so on fake time it
// gives up exactly at its limit. The later context deadline turns a wait that
// never ends into the wrong error instead of a hung test.
func TestKillGivesUpOnAWedgedResume(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := newInputLeaseTestManager()
		m.killResumeWait = 50 * time.Millisecond
		id := domain.SessionID("worker-1")
		if err := m.beginAgentResume(context.Background(), id); err != nil {
			t.Fatal(err)
		}
		defer m.endAgentResume(id)
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		started := time.Now()
		err := m.beginKillOperation(ctx, id)
		if !errors.Is(err, errAgentOperationInProgress) {
			t.Fatalf("kill error = %v, want errAgentOperationInProgress", err)
		}
		if waited := time.Since(started); waited != m.killResumeWait {
			t.Fatalf("kill gave up after %v, want its %v limit", waited, m.killResumeWait)
		}
		if !m.SessionMutationInProgress(id) {
			t.Fatal("giving up released the resume's operation")
		}
	})
}

func TestKillWaitingForResumeHonorsContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := newInputLeaseTestManager()
		id := domain.SessionID("worker-1")
		if err := m.beginAgentResume(context.Background(), id); err != nil {
			t.Fatal(err)
		}
		defer m.endAgentResume(id)
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer cancel()
		if err := m.beginKillOperation(ctx, id); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("kill error = %v, want context.DeadlineExceeded", err)
		}
	})
}

// expiringContext reports an error from Err once expired but never closes
// Done. It stands in for the moment a real deadline and the slot's release are
// ready together and select picks the release: the only guard left is the
// context check admission repeats under agentOpMu.
type expiringContext struct {
	context.Context
	err atomic.Pointer[error]
}

func (c *expiringContext) Done() <-chan struct{} { return nil }

func (c *expiringContext) Err() error {
	if err := c.err.Load(); err != nil {
		return *err
	}
	return nil
}

func (c *expiringContext) expire(err error) { c.err.Store(&err) }

// A deadline that passes while Kill waits must not let it claim the slot the
// resume frees at that same moment.
func TestKillDoesNotClaimAFreedSlotPastItsDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := newInputLeaseTestManager()
		id := domain.SessionID("worker-1")
		if err := m.beginAgentResume(context.Background(), id); err != nil {
			t.Fatal(err)
		}
		ctx := &expiringContext{Context: context.Background()}
		killed := make(chan error, 1)
		go func() { killed <- m.beginKillOperation(ctx, id) }()
		// Kill is parked on the slot's release; Done never fires, so the
		// release is the branch it wakes on, after both changes below.
		synctest.Wait()
		ctx.expire(context.DeadlineExceeded)
		m.endAgentResume(id)
		if err := <-killed; !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("kill error = %v, want context.DeadlineExceeded", err)
		}
		if m.SessionMutationInProgress(id) {
			t.Fatal("a kill past its deadline claimed the session")
		}
	})
}

// Only Kill's and ExitAgent's own admissions wait for a resume. Other
// operations, and the workspace-cleanup and delete paths that also take
// agentOperationKill through beginAgentOperation, keep refusing at once. On
// fake time that means no time passes before the refusal.
func TestOtherOperationsStillRefuseAnInFlightResume(t *testing.T) {
	for _, kind := range []agentOperationKind{agentOperationKill, agentOperationResume, agentOperationExit, agentOperationRestore, agentOperationProviderSwitch, agentOperationHibernate} {
		t.Run(string(kind), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := newInputLeaseTestManager()
				id := domain.SessionID("worker-1")
				if err := m.beginAgentResume(context.Background(), id); err != nil {
					t.Fatal(err)
				}
				defer m.endAgentResume(id)
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				started := time.Now()
				if err := m.beginAgentOperation(ctx, id, kind); !errors.Is(err, errAgentOperationInProgress) {
					t.Fatalf("%s error = %v, want errAgentOperationInProgress", kind, err)
				}
				if waited := time.Since(started); waited != 0 {
					t.Fatalf("%s waited %v for the resume; want an immediate refusal", kind, waited)
				}
			})
		})
	}
}

// A stop asked for while AO starts the agent, restores the session or checks
// it after a restart waits for that to end, and takes the slot the moment it
// is released: on fake time, no time passes between the release and the stop.
func TestExitWaitsForOperationsThatEndOnTheirOwn(t *testing.T) {
	for _, holder := range []agentOperationKind{agentOperationResume, agentOperationRestore, agentOperationReconcile, agentOperationInterfaceRecovery} {
		t.Run(string(holder), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := newInputLeaseTestManager()
				id := domain.SessionID("worker-1")
				if err := m.beginAgentOperation(context.Background(), id, holder); err != nil {
					t.Fatal(err)
				}
				exited := make(chan error, 1)
				go func() { exited <- m.beginExitOperation(context.Background(), id) }()
				synctest.Wait()
				select {
				case err := <-exited:
					t.Fatalf("exit returned while %s held the session: %v", holder, err)
				default:
				}
				time.Sleep(time.Second)
				released := time.Now()
				m.endAgentOperation(id, holder)
				if err := <-exited; err != nil {
					t.Fatalf("exit after %s ended: %v", holder, err)
				}
				if lag := time.Since(released); lag != 0 {
					t.Fatalf("exit took the slot %v after its release, want at once", lag)
				}
				m.endAgentOperation(id, agentOperationExit)
			})
		})
	}
}

// A holder that never ends leaves the stop refused at its limit, naming the
// holder, and the holder's slot untouched. A deferred interface recovery
// holds the slot with no operation recorded and is named as one.
func TestExitGivesUpOnAWedgedHolder(t *testing.T) {
	for _, holder := range []agentOperationKind{agentOperationResume, agentOperationRestore, agentOperationReconcile, ""} {
		name := string(holder)
		if holder == "" {
			name = "deferred_interface_recovery"
		}
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := newInputLeaseTestManager()
				m.exitWait = 50 * time.Millisecond
				id := domain.SessionID("worker-1")
				want := holder
				if holder == "" {
					m.deferredInterfaceRecovery = map[domain.SessionID]string{id: "transition-1"}
					want = agentOperationInterfaceRecovery
				} else if err := m.beginAgentOperation(context.Background(), id, holder); err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				started := time.Now()
				err := m.beginExitOperation(ctx, id)
				var busy *agentOperationBusyError
				if !errors.As(err, &busy) || busy.holder != want || !errors.Is(err, errAgentOperationInProgress) {
					t.Fatalf("exit error = %v, want a refusal naming %s", err, want)
				}
				if waited := time.Since(started); waited != m.exitWait {
					t.Fatalf("exit gave up after %v, want its %v limit", waited, m.exitWait)
				}
				if !m.SessionMutationInProgress(id) {
					t.Fatal("giving up released the holder's slot")
				}
			})
		})
	}
}

// An archive, a retirement, a provider switch or another exit is not waited
// for: the stop is refused at once, naming it.
func TestExitRefusesAtOnceWhatItMustNotWaitFor(t *testing.T) {
	for _, holder := range []agentOperationKind{agentOperationKill, agentOperationRetire, agentOperationProviderSwitch, agentOperationExit} {
		t.Run(string(holder), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := newInputLeaseTestManager()
				id := domain.SessionID("worker-1")
				if err := m.beginAgentOperation(context.Background(), id, holder); err != nil {
					t.Fatal(err)
				}
				started := time.Now()
				var busy *agentOperationBusyError
				if err := m.beginExitOperation(context.Background(), id); !errors.As(err, &busy) || busy.holder != holder {
					t.Fatalf("exit error = %v, want a refusal naming %s", err, holder)
				}
				if waited := time.Since(started); waited != 0 {
					t.Fatalf("exit waited %v for %s; want an immediate refusal", waited, holder)
				}
			})
		})
	}
}

func TestExitWaitingForAWakeHonorsContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := newInputLeaseTestManager()
		id := domain.SessionID("worker-1")
		if err := m.beginAgentResume(context.Background(), id); err != nil {
			t.Fatal(err)
		}
		defer m.endAgentResume(id)
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer cancel()
		started := time.Now()
		if err := m.beginExitOperation(ctx, id); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("exit error = %v, want context.DeadlineExceeded", err)
		}
		if waited := time.Since(started); waited != 40*time.Millisecond {
			t.Fatalf("exit gave up after %v, want the context's 40ms", waited)
		}
	})
}

// A release racing the waiter's registration must still wake it: a lost
// wake-up would leave the stop parked until its 30s limit.
func TestExitWaitLosesNoWakeUpToARacingRelease(t *testing.T) {
	m := newInputLeaseTestManager()
	id := domain.SessionID("worker-1")
	for range 200 {
		if err := m.beginAgentResume(context.Background(), id); err != nil {
			t.Fatal(err)
		}
		exited := make(chan error, 1)
		go func() { exited <- m.beginExitOperation(context.Background(), id) }()
		go m.endAgentResume(id)
		select {
		case err := <-exited:
			if err != nil {
				t.Fatalf("exit after a racing release: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("exit missed the release that freed the session")
		}
		m.endAgentOperation(id, agentOperationExit)
	}
}

// Opening a session that is hibernating or already waking waits for that to
// end and goes on the moment it does: on fake time, no time passes between
// the release and the wake's next step.
func TestWakeHibernatedChatGoesOnTheMomentTheSlotIsReleased(t *testing.T) {
	for _, holder := range []agentOperationKind{agentOperationHibernate, agentOperationResume} {
		t.Run(string(holder), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				mgr, store, _ := newChatManager(t, &recordingLauncher{live: true})
				seedChatResumeSession(store, domain.ActivityIdle)
				if err := mgr.beginAgentOperation(context.Background(), "mer-1", holder); err != nil {
					t.Fatal(err)
				}
				woke := make(chan error, 1)
				go func() { woke <- mgr.WakeHibernatedChat(context.Background(), "mer-1") }()
				synctest.Wait()
				select {
				case err := <-woke:
					t.Fatalf("wake returned while %s held the session: %v", holder, err)
				default:
				}
				released := time.Now()
				mgr.endAgentOperation("mer-1", holder)
				if err := <-woke; err != nil {
					t.Fatalf("wake after %s ended: %v", holder, err)
				}
				if lag := time.Since(released); lag != 0 {
					t.Fatalf("wake went on %v after the release, want at once", lag)
				}
			})
		})
	}
}

func eventuallySessionInput(t *testing.T, timeout time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}

func TestOptedInInputIsSerializedAndAdoptionFailsClosed(t *testing.T) {
	m := newInputLeaseTestManager()
	first, ok := m.AcquireSessionInput("mastra-1")
	if !ok {
		t.Fatal("first lease refused")
	}
	second, ok := m.AcquireSessionInput("mastra-1")
	if !ok {
		t.Fatal("legacy lease refused before opt-in")
	}
	if m.enableSerializedInput("mastra-1") {
		t.Fatal("adoption admitted a paste alongside existing input")
	}
	second()
	if !m.enableSerializedInput("mastra-1") {
		t.Fatal("single holder not admitted")
	}
	if _, ok := m.AcquireSessionInput("mastra-1"); ok {
		t.Fatal("concurrent raw input admitted")
	}
	first()
	release, ok := m.AcquireSessionInput("mastra-1")
	if !ok {
		t.Fatal("admission did not reopen after release")
	}
	release()
}

// Lifecycle's guard holds no input lease of its own. Its nudge to a TUI
// session reaches the pane through Session Manager's send, whose guard holds
// the lease, so an exclusive operation still keeps the write out. The refusal
// must come back as an error, which makes the observer retry the nudge,
// rather than as a silent drop.
func TestLifecycleNudgeDuringExclusiveOperationIsRetryable(t *testing.T) {
	st := newFakeStore()
	st.sessions["s1"] = pastStartupGate(domain.SessionRecord{ID: "s1", Harness: "claude-code"})
	pane := &fakeMessenger{}
	m := New(Deps{Store: st, Messenger: pane})
	lifecycleGuard := sessionguard.New(st, managerMessenger{m}, nil)

	if err := m.beginAgentOperation(context.Background(), "s1", agentOperationKill); err != nil {
		t.Fatal(err)
	}
	if _, err := lifecycleGuard.Nudge(context.Background(), "s1", "There are merge conflicts on your PR"); !errors.Is(err, ErrOperationInProgress) {
		t.Fatalf("nudge during an exclusive operation = %v, want ErrOperationInProgress", err)
	}
	if len(pane.msgs) != 0 {
		t.Fatalf("pane written during an exclusive operation: %v", pane.msgs)
	}
	m.endAgentOperation("s1", agentOperationKill)
	if _, err := lifecycleGuard.Nudge(context.Background(), "s1", "There are merge conflicts on your PR"); err != nil {
		t.Fatalf("retried nudge: %v", err)
	}
	if len(pane.msgs) != 1 {
		t.Fatalf("retried nudge pane writes = %v, want one", pane.msgs)
	}
}
