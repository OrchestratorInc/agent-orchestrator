package daemon

import (
	"context"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// reportInboxStore is what the report inboxes read to route reports.
type reportInboxStore interface {
	reportsvc.ProjectSessions
	reportsvc.BotStore
}

// reportInboxes routes each report recipient kind: a project's reports go to
// its orchestrator, a bot's to its home session, which is restored first when
// it was stopped.
func reportInboxes(store reportInboxStore, bots interface {
	Restore(context.Context, domain.SessionID) error
	Kill(context.Context, domain.SessionID) (bool, error)
}, deleting func(domain.BotID) bool) reportsvc.Inboxes {
	kill := func(ctx context.Context, id domain.SessionID) error {
		_, err := bots.Kill(ctx, id)
		return err
	}
	return reportsvc.Inboxes{
		domain.ReportRecipientProject: reportsvc.ProjectInbox{Sessions: store},
		domain.ReportRecipientBot:     reportsvc.BotInbox{Store: store, Restore: bots.Restore, Kill: kill, Deleting: deleting},
	}
}

// reportActivityObserver is the report coordinator's session-stop hook.
type reportActivityObserver interface {
	SessionActivityChanged(domain.ActivityState, bool)
}

func startReportCoordinator(ctx context.Context, broadcaster *cdc.Broadcaster, coordinator interface {
	reportActivityObserver
	Start(context.Context) <-chan struct{}
}) (<-chan struct{}, func()) {
	// Start scans immediately, so worker stops must already reach the coordinator.
	unsubscribe := broadcaster.Subscribe(forwardReportActivity(coordinator))
	return coordinator.Start(ctx), unsubscribe
}

// forwardReportActivity relays session activity and termination changes from
// the CDC feed to the report coordinator so a pending done batch can flush as
// soon as the recipient's last working worker stops.
func forwardReportActivity(observer reportActivityObserver) func(cdc.Event) {
	return func(e cdc.Event) {
		if e.Type != cdc.EventSessionUpdated {
			return
		}
		var payload struct {
			Activity     domain.ActivityState `json:"activity"`
			IsTerminated bool                 `json:"isTerminated"`
		}
		if err := json.Unmarshal(e.Payload, &payload); err != nil {
			return
		}
		observer.SessionActivityChanged(payload.Activity, payload.IsTerminated)
	}
}
