package telemetrymeta

import "testing"

func TestSanitizeCLICloudEvent(t *testing.T) {
	got := SanitizeCLICloudEvent(CLICloudSessionCreatedEvent, map[string]any{
		"kind": "worker", "harness": "codex", "interface": "chat", "entry": "spawn_cloud", "client_context": "agent",
		"prompt": "never", "displayName": "never", "entry_extra": 1,
	})
	if len(got) != 5 || got["harness"] != "codex" || got["entry"] != "spawn_cloud" {
		t.Fatalf("sanitized = %#v", got)
	}
	for _, tc := range []struct {
		key   string
		value any
	}{
		{"command", "cloud session create --prompt hello"},
		{"command", "cloud /etc/passwd"},
		{"outcome", "great"},
		{"error_code", "connection refused: dial tcp"},
		{"duration_ms", -5},
		{"duration_ms", 1.5},
		{"client_version", "1.0 (with notes)"},
		{"auth_kind", "aok_secret"},
	} {
		if out := SanitizeCLICloudEvent(CLICloudCommandEvent, map[string]any{tc.key: tc.value}); len(out) != 0 {
			t.Errorf("%s=%v kept: %#v", tc.key, tc.value, out)
		}
	}
	if out := SanitizeCLICloudEvent("ao.sessions.spawned", map[string]any{"kind": "worker"}); out != nil {
		t.Fatalf("another event sanitized to %#v", out)
	}
}

func TestValidCLIDistinctID(t *testing.T) {
	for id, ok := range map[string]bool{
		"user_01HXYZ":                              true,
		"svckey_0123456789abcdef":                  true,
		"ins_0b9d6f3e-1b9e-4b8a-9f4e-0c1d2e3f4a5b": true,
		"me@example.com":                           false,
		"svckey_0123":                              false,
		"user_with spaces":                         false,
		"":                                         false,
		"aok_testkey0000000000000000000000000000000ab": false,
	} {
		if ValidCLIDistinctID(id) != ok {
			t.Errorf("ValidCLIDistinctID(%q) = %v", id, !ok)
		}
	}
}
