package telemetry

import "testing"

func TestSanitizeRemotePayloadKeepsForeignKeyViolationCounts(t *testing.T) {
	got := sanitizeRemotePayload("ao.daemon.foreign_key_violations", map[string]any{
		"rows":       int64(7),
		"tables":     "pr_checks>pr",
		"session_id": "agent-orchestrator-1-374",
	})
	if got["rows"] != int64(7) || got["tables"] != "pr_checks>pr" {
		t.Fatalf("foreign key fields were dropped: %#v", got)
	}
	if _, ok := got["session_id"]; ok {
		t.Fatalf("session_id survived sanitization: %#v", got)
	}
}
