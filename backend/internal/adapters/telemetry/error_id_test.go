package telemetry

import "testing"

func TestSpawnFailureEventsCarryOnlyValidErrorIDs(t *testing.T) {
	for _, name := range []string{"ao.sessions.spawn_failed", "ao.sessions.spawn_cancelled", "ao.session.relaunch_failed"} {
		got := sanitizeRemotePayload(name, map[string]any{"error_code": "WORKSPACE_CREATE_FAILED", "error_id": "1418000121"})
		if got["error_id"] != "1418000121" || got["error_code"] != "WORKSPACE_CREATE_FAILED" {
			t.Errorf("%s: payload = %v, want error_id kept", name, got)
		}
		for _, bad := range []any{"1-418-0001-21", "0418000121", "141800012", "WORKSPACE_CREATE_FAILED", "/Users/me/repo", "", 1418000121, int64(1418000121), true, nil} {
			got := sanitizeRemotePayload(name, map[string]any{"error_code": "WORKSPACE_CREATE_FAILED", "error_id": bad})
			if _, kept := got["error_id"]; kept {
				t.Errorf("%s: error_id %#v was sent: %v", name, bad, got)
			}
			if got["error_code"] != "WORKSPACE_CREATE_FAILED" {
				t.Errorf("%s: a bad error_id dropped the rest of the payload: %v", name, got)
			}
		}
	}
	// An event that is not allowed to carry the ID does not.
	if got := sanitizeRemotePayload("ao.sessions.spawned", map[string]any{"harness": "codex", "error_id": "1418000121"}); got["error_id"] != nil {
		t.Errorf("ao.sessions.spawned carried an error_id: %v", got)
	}
}
