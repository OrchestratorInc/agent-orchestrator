package daemon

import (
	"context"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

// reportActivityObserver is the report coordinator's session-stop hook.
type reportActivityObserver interface {
	SessionActivityChanged(domain.ActivityState, bool)
}

func startReportCoordinator(ctx context.Context, broadcaster *cdc.Broadcaster, coordinator interface {
	reportActivityObserver
	Start(context.Context) <-chan struct{}
}, startupComplete <-chan struct{}) (<-chan struct{}, func()) {
	// Start scans immediately, so worker stops must already reach the coordinator.
	unsubscribe := broadcaster.Subscribe(forwardReportActivity(coordinator))
	done := make(chan struct{})
	go func() {
		defer close(done)
		// Delivery can wake an orchestrator, and a woken Codex agent holds the
		// operation gate startup takes exclusively: none before startup ends.
		select {
		case <-startupComplete:
		case <-ctx.Done():
			return
		}
		if started := coordinator.Start(ctx); started != nil {
			<-started
		}
	}()
	return done, unsubscribe
}

// forwardReportActivity relays session activity and termination changes from
// the CDC feed to the report coordinator so a pending done batch can flush as
// soon as the project's last working worker stops.
func forwardReportActivity(observer reportActivityObserver) func(cdc.Event) {
	return forwardSessionActivity(func(_ domain.SessionID, state domain.ActivityState, terminated bool) {
		observer.SessionActivityChanged(state, terminated)
	})
}

func forwardWorkerQuestions(questions *orchestratorevent.WorkerQuestions) func(cdc.Event) {
	return forwardSessionActivity(func(id domain.SessionID, state domain.ActivityState, _ bool) { questions.Changed(id, state) })
}

func forwardSessionActivity(changed func(id domain.SessionID, state domain.ActivityState, terminated bool)) func(cdc.Event) {
	return func(e cdc.Event) {
		if e.Type != cdc.EventSessionUpdated {
			return
		}
		var payload struct {
			Activity     domain.ActivityState `json:"activity"`
			IsTerminated bool                 `json:"isTerminated"`
			ChatDelta    bool                 `json:"chatDelta"`
		}
		if err := json.Unmarshal(e.Payload, &payload); err != nil || payload.ChatDelta {
			return
		}
		changed(domain.SessionID(e.SessionID), payload.Activity, payload.IsTerminated)
	}
}
