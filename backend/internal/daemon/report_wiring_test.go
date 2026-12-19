package daemon

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/codexops"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type reportActivityRecorder struct {
	states     []domain.ActivityState
	terminated []bool
}

func (r *reportActivityRecorder) SessionActivityChanged(state domain.ActivityState, terminated bool) {
	r.states = append(r.states, state)
	r.terminated = append(r.terminated, terminated)
}

type startupReportCoordinator struct {
	reportActivityRecorder
	broadcaster *cdc.Broadcaster
}

func (c *startupReportCoordinator) Start(context.Context) <-chan struct{} {
	// Model a worker stopping after the first scan while Start is returning.
	c.broadcaster.Publish(cdc.Event{Type: cdc.EventSessionUpdated, Payload: json.RawMessage(`{"id":"w","activity":"idle"}`)})
	return nil
}

func TestStartReportCoordinatorForwardsActivityDuringStartup(t *testing.T) {
	broadcaster := cdc.NewBroadcaster()
	coordinator := &startupReportCoordinator{broadcaster: broadcaster}
	started := make(chan struct{})
	close(started)
	done, unsubscribe := startReportCoordinator(t.Context(), broadcaster, coordinator, started)
	defer unsubscribe()
	<-done
	if len(coordinator.states) != 1 || coordinator.states[0] != domain.ActivityIdle {
		t.Fatalf("relayed startup activity = %v, want [idle]", coordinator.states)
	}
}

func TestForwardReportActivityRelaysSessionUpdates(t *testing.T) {
	recorder := &reportActivityRecorder{}
	forward := forwardReportActivity(recorder)
	forward(cdc.Event{Type: cdc.EventSessionUpdated, Payload: json.RawMessage(`{"id":"w","activity":"idle","isTerminated":false}`)})
	forward(cdc.Event{Type: cdc.EventSessionUpdated, Payload: json.RawMessage(`{"id":"w","activity":"active","isTerminated":true}`)})
	forward(cdc.Event{Type: cdc.EventSessionCreated, Payload: json.RawMessage(`{"id":"w","activity":"idle"}`)})
	forward(cdc.Event{Type: cdc.EventSessionUpdated, Payload: json.RawMessage(`not json`)})
	if len(recorder.states) != 2 ||
		recorder.states[0] != domain.ActivityIdle || recorder.terminated[0] ||
		recorder.states[1] != domain.ActivityActive || !recorder.terminated[1] {
		t.Fatalf("relayed states=%v terminated=%v", recorder.states, recorder.terminated)
	}
}

// wakingReportCoordinator is a coordinator whose first pass finds reports for
// a sleeping orchestrator and wakes it, as reportSemanticDelivery does.
type wakingReportCoordinator struct {
	reportActivityRecorder
	waker   *orchestratorWaker
	started chan struct{}
}

func (c *wakingReportCoordinator) Start(ctx context.Context) <-chan struct{} {
	close(c.started)
	c.waker.start("immybot-434")
	done := make(chan struct{})
	go func() { <-ctx.Done(); close(done) }()
	return done
}

// The 12:41 relaunch never bound its port: immybot-434, a Codex orchestrator,
// had reports pending, and the coordinator, started before the listener, woke
// it. The resume held the Codex operation gate shared, so startup's
// account-switch reconcile, which takes it exclusively, waited until the wake
// timed out. Delivery now waits for startup to end.
func TestStartupWithPendingReportsForACodexOrchestratorBindsPromptly(t *testing.T) {
	gate := codexops.NewGate()
	woke := make(chan struct{})
	waker := &orchestratorWaker{now: time.Now, wake: func(ctx context.Context, _ domain.SessionID) error {
		release, err := gate.AcquireSharedWait(ctx) // a Codex resume's admission
		if err != nil {
			return err
		}
		defer release()
		close(woke)
		<-ctx.Done() // the resume does not finish during startup
		return ctx.Err()
	}}
	coordinator := &wakingReportCoordinator{waker: waker, started: make(chan struct{})}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	startupComplete := make(chan struct{})
	done, unsubscribe := startReportCoordinator(ctx, cdc.NewBroadcaster(), coordinator, startupComplete)
	defer unsubscribe()

	// Startup reaches its account-switch reconcile a moment after the
	// coordinator is wired, before the listener binds.
	select {
	case <-woke:
	case <-time.After(300 * time.Millisecond):
	}
	bindCtx, cancelBind := context.WithTimeout(ctx, 5*time.Second)
	defer cancelBind()
	lease, err := gate.AcquireExclusive(bindCtx)
	if err != nil {
		t.Fatalf("startup could not take the Codex gate within 5s, so the API would not bind: %v", err)
	}
	lease.Release()
	select {
	case <-coordinator.started:
		t.Fatal("report delivery ran before startup completed")
	default:
	}

	close(startupComplete)
	select {
	case <-woke:
	case <-time.After(5 * time.Second):
		t.Fatal("pending reports were not delivered once startup completed")
	}
	cancel()
	<-done
}
