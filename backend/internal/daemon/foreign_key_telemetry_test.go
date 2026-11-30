package daemon

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func TestForeignKeyViolationsTelemetryCountsRowsAndNamesTables(t *testing.T) {
	at := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	ev := foreignKeyViolationsTelemetry([]sqlite.ForeignKeyViolation{
		{Table: "pr_checks", Parent: "pr", Rows: 2},
		{Table: "change_log", Parent: "sessions", Rows: 5},
	}, at)
	if ev.Name != "ao.daemon.foreign_key_violations" || ev.Level != ports.TelemetryLevelError || !ev.OccurredAt.Equal(at) {
		t.Fatalf("event = %+v", ev)
	}
	if ev.Payload["rows"] != int64(7) || ev.Payload["tables"] != "pr_checks>pr,change_log>sessions" || len(ev.Payload) != 2 {
		t.Fatalf("payload = %#v", ev.Payload)
	}
}
