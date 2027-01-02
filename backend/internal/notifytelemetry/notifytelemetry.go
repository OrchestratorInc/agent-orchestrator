// Package notifytelemetry emits ao.notifications.sent, once per notification
// per channel, and decides the notification holdout. The payload carries the
// type, the channel and a SHA-256 of the notification ID (the same hash the
// desktop and mobile opened events send, so the two join): never a title,
// body, session, PR URL or path.
package notifytelemetry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Event is the exported event name.
const Event = "ao.notifications.sent"

// Channels.
const (
	ChannelInApp      = "in_app"
	ChannelDesktopOS  = "desktop_os"
	ChannelMobilePush = "mobile_push"
)

// The held-out cohort range, inclusive: installs whose experiment_cohort
// (0-99) falls in it do not get the OS notification or the push for a type
// whose holdout is on. The desktop mirrors both values in
// frontend/src/shared/notification-holdout.ts.
const (
	HoldoutCohortMin = 0
	HoldoutCohortMax = 9
)

// holdoutTypes turns the holdout on per type. Every type is off.
// ponytail: compiled-in table, a release turns one on; move to remote config
// if experiments need to start without a release.
var holdoutTypes = map[domain.NotificationType]bool{}

// Recorder emits the event and answers the holdout.
type Recorder struct {
	sink      ports.EventSink
	cohort    int
	hasCohort bool
}

// New builds a recorder. hasCohort false (no bucket assigned) never holds out.
func New(sink ports.EventSink, cohort int, hasCohort bool) *Recorder {
	return &Recorder{sink: sink, cohort: cohort, hasCohort: hasCohort}
}

// HeldOut reports whether this install is held out of t's OS notification
// and push. In-app notifications are never held out.
func (r *Recorder) HeldOut(t domain.NotificationType) bool {
	return r != nil && heldOut(holdoutTypes, t, r.cohort, r.hasCohort)
}

func heldOut(types map[domain.NotificationType]bool, t domain.NotificationType, cohort int, hasCohort bool) bool {
	return hasCohort && types[t] && cohort >= HoldoutCohortMin && cohort <= HoldoutCohortMax
}

// Sent emits ao.notifications.sent for one notification on one channel. The
// exporter stamps experiment_cohort on every event.
func (r *Recorder) Sent(ctx context.Context, rec domain.NotificationRecord, channel string, held bool) {
	if r == nil || r.sink == nil || !rec.Type.Valid() || rec.ID == "" {
		return
	}
	payload := map[string]any{
		"type":                 string(rec.Type),
		"channel":              channel,
		"notification_id_hash": HashID(rec.ID),
		"held_out":             held,
	}
	r.sink.Emit(ctx, ports.TelemetryEvent{
		Name: Event, Source: "notifications", OccurredAt: time.Now().UTC(), Level: ports.TelemetryLevelInfo, Payload: payload,
	})
}

// HashID is the notification_id_hash: hex SHA-256 of the ID.
func HashID(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:])
}
