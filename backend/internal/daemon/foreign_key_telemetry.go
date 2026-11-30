package daemon

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

const foreignKeyViolationsEvent = "ao.daemon.foreign_key_violations"

// recordForeignKeyViolations reports rows that a migration left pointing at a
// missing parent. The store still opens; this makes the damage visible. Only
// schema table names and a row count leave the machine, never row contents.
func recordForeignKeyViolations(store *sqlite.Store, sink ports.EventSink) {
	store.SetForeignKeyViolationObserver(func(found []sqlite.ForeignKeyViolation) {
		sink.Emit(context.Background(), foreignKeyViolationsTelemetry(found, time.Now().UTC()))
	})
}

func foreignKeyViolationsTelemetry(found []sqlite.ForeignKeyViolation, at time.Time) ports.TelemetryEvent {
	var rows int64
	tables := make([]string, 0, len(found))
	for _, v := range found {
		rows += v.Rows
		tables = append(tables, v.Table+">"+v.Parent)
	}
	return ports.TelemetryEvent{
		Name:       foreignKeyViolationsEvent,
		Source:     "daemon",
		OccurredAt: at,
		Level:      ports.TelemetryLevelError,
		Payload:    map[string]any{"rows": rows, "tables": strings.Join(tables, ",")},
	}
}
