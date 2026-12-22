package lifecycle

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// DeliveryTelemetry returns the shared delivery recorder, so the services that
// end sessions or observe PRs report through the same one. Nil when unwired.
func (m *Manager) DeliveryTelemetry() *deliverytelemetry.Recorder { return m.delivery }

// liveBeforeEnd returns the record of a session about to be ended, or
// ok=false when no ended event should follow (unwired, unknown, or already
// terminated).
func (m *Manager) liveBeforeEnd(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool) {
	if m.delivery == nil {
		return domain.SessionRecord{}, false
	}
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok || rec.IsTerminated {
		return domain.SessionRecord{}, false
	}
	return rec, true
}

// reportEndIfTerminated reports a lifecycle-driven end of a session that was
// live before the call. An error can follow the durable terminal write, so the
// row, not the error, decides; before keeps the activity the session ended in.
func (m *Manager) reportEndIfTerminated(ctx context.Context, before domain.SessionRecord, live bool, endErr error, reason deliverytelemetry.EndReason) {
	if !live {
		return
	}
	if endErr != nil {
		after, ok, err := m.store.GetSession(context.WithoutCancel(ctx), before.ID)
		if err != nil || !ok || !after.IsTerminated {
			return
		}
	}
	m.delivery.SessionEnded(ctx, before, reason)
}
