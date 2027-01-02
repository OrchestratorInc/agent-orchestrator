package domain

import (
	"encoding/json"
	"testing"
)

func TestAgentConfigDistinguishesDefaultAndInheritedModel(t *testing.T) {
	for _, raw := range []string{`{}`, `{"model":""}`, `{"model":"chosen"}`} {
		var config AgentConfig
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			t.Fatal(err)
		}
		if config.DefaultModel != (raw == `{"model":""}`) {
			t.Fatalf("default marker for %s: %+v", raw, config)
		}
		encoded, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		if string(encoded) != raw {
			t.Fatalf("round trip: %s => %s", raw, encoded)
		}
	}
}

func TestAgentConfigAcceptsFieldsFromOtherVersions(t *testing.T) {
	for _, model := range []string{"", "chosen-model"} {
		raw := `{"model":"` + model + `","effort":"high","permissions":"auto","futureSetting":{"enabled":true}}`
		var config AgentConfig
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			t.Fatal(err)
		}
		if config.Model != model || config.DefaultModel != (model == "") || config.Effort != "high" || config.Permissions != PermissionModeAuto {
			t.Fatalf("known settings lost: %+v", config)
		}
	}
}

func TestPortablePermissionMode(t *testing.T) {
	for _, tc := range []struct {
		harness AgentHarness
		mode    PermissionMode
		want    PermissionMode
	}{
		{HarnessAgy, PermissionModeAuto, PermissionModeAuto},
		{HarnessAgy, PermissionModeDefault, PermissionModeDefault},
		{HarnessAgy, PermissionModeAcceptEdits, PermissionModeAcceptEdits},
		{HarnessAgy, PermissionModeBypassPermissions, PermissionModeBypassPermissions},
		{HarnessCodex, PermissionModeDefault, PermissionModeBypassPermissions},
		{HarnessCodex, PermissionModeAuto, PermissionModeAuto},
		{HarnessClaudeCode, PermissionModeAuto, PermissionModeAuto},
		{HarnessClaudeCode, PermissionModeDefault, PermissionModeDefault},
		{HarnessClaudeCode, PermissionModeAsk, PermissionModeDefault},
	} {
		if got := PortablePermissionMode(tc.harness, tc.mode); got != tc.want {
			t.Errorf("PortablePermissionMode(%q, %q) = %q, want %q", tc.harness, tc.mode, got, tc.want)
		}
	}
}

func TestSessionStartedInAskModeKeepsCodexReadOnly(t *testing.T) {
	const ask, auto, bypass = PermissionModeAsk, PermissionModeAuto, PermissionModeBypassPermissions
	for _, tc := range []struct {
		started    PermissionMode
		harness    AgentHarness
		mode, want PermissionMode
	}{
		{ask, HarnessCodex, "", ask},
		{ask, HarnessCodex, PermissionModeDefault, ask},
		{ask, HarnessCodex, PermissionModeAcceptEdits, ask},
		{ask, HarnessCodex, auto, ask},
		{ask, HarnessCodex, bypass, ask},
		{ask, HarnessClaudeCode, bypass, bypass},
		{auto, HarnessCodex, bypass, bypass},
		{"", HarnessCodex, "", ""},
	} {
		if got := (SessionMetadata{Permissions: tc.started}).LimitPermission(tc.harness, tc.mode); got != tc.want {
			t.Errorf("%+v: got %q", tc, got)
		}
	}
}
